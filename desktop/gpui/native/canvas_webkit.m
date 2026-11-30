// Sealed macOS WKWebView host for the shared HTML comparison canvas.
//
// Security model (mirrors app/Sources/Threadbear/Views/PreviewSandbox.swift,
// LocalPreviewSchemeHandler.swift and ios/Threadbear/LivePageView.swift, plus
// Codex cross-lab review hardening):
// - Non-persistent WKWebsiteDataStore (zero cookies/cache/storage on disk).
// - Dead CONNECT proxy (127.0.0.1:9) on the store (macOS 14+), stopping DNS
//   and network connections before navigation or rule lists even run.
// - WebRTC AND DNS prefetching disabled via private WKPreferences switches
//   (_setPeerConnectionEnabled: and _setDNSPrefetchingEnabled:, fail-closed).
// - WKContentRuleList blocking every URL except tb-canvas:, tb-card:, about:,
//   data:, and blob: — compiled and attached before the canvas ever loads.
// - Main frame locked to tb-canvas://<sessionToken>/index.html; subframes
//   locked to tb-card: (and about:blank/srcdoc), with sandbox="allow-scripts"
//   on every HTML option iframe.
// - WKScriptMessageHandler registered ONLY in WKContentWorld.defaultClientWorld
//   (invisible to untrusted pageWorld in every frame), relayed solely by a
//   forMainFrameOnly script checking `e.source === window`, and verified again
//   natively against `frame.isMainFrame && tb-canvas://<sessionToken>`.
// - Subframe-only user scripts (in .defaultClientWorld and .pageWorld) block
//   external links, clipboard read/write/paste, drag-out, context menus, file
//   pickers, printing, share sheets, and WebRTC APIs inside untrusted cards.
// - Native context menus are emptied on the WebView (blocks Copy Link / Share
//   pasteboard bypasses), and native edit forwarding excludes copy/cut/paste.
// - Scheme serving is concurrency- and queue-bounded (max 4 active, max 32
//   queued) with thread-safe early cancellation checks before disk I/O.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Network/Network.h>
#import <WebKit/WebKit.h>
#import <objc/message.h>
#import <os/lock.h>
#include <math.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

typedef struct {
  int32_t status;
  const char *mime;
  const char *csp;
  const char *extra_headers;
  const uint8_t *bytes;
  size_t length;
  int64_t range_start;
  int64_t range_end;
  int64_t total_length;
  void (*free_fn)(void *);
  void *free_ctx;
} TBCanvasResponse;

extern void tb_canvas_serve(
    uint64_t instance_id,
    const char *url,
    const char *range_header,
    bool is_canvas_scheme,
    TBCanvasResponse *out);

extern void tb_canvas_on_message(uint64_t instance_id, const char *json);
extern void tb_canvas_on_focus(uint64_t instance_id, bool focused);

static const int32_t TBMaxPendingSchemeTasks = 32;
static const long TBMaxConcurrentSchemeServes = 4;

// Main-frame-only bridge relay in .defaultClientWorld: pageWorld never gets
// window.webkit.messageHandlers in any frame. Subframe postMessage calls have
// e.source !== window and are dropped in JS with zero IPC allocation.
static NSString *const TBMainFrameBridgeRelay =
    @"(() => {"
     "  if (window.top !== window) return;"
     "  const prefix = '__tb_canvas__:';"
     "  window.addEventListener('message', (e) => {"
     "    if (e.source !== window || typeof e.data !== 'string') return;"
     "    if (!e.data.startsWith(prefix)) return;"
     "    const payload = e.data.slice(prefix.length);"
     "    if (payload.length > 0 && payload.length <= 2 * 1024 * 1024) {"
     "      window.webkit.messageHandlers.threadbear.postMessage(payload);"
     "    }"
     "  });"
     "})();";

// Subframe-only guard in .defaultClientWorld (untrusted page scripts cannot reach it):
// stops link navigation out of tb-card:, drag-out, copy/cut/paste, context menus, and file inputs.
static NSString *const TBSubframeClientGuard =
    @"(() => {"
     "  if (window.top === window) return;"
     "  const own = 'tb-card:';"
     "  addEventListener('click', (e) => {"
     "    const t = e.target;"
     "    if (t && t.closest && t.closest('input[type=file i]')) {"
     "      e.preventDefault(); e.stopImmediatePropagation(); return;"
     "    }"
     "    for (const node of e.composedPath()) {"
     "      if (!node || !node.getAttribute) continue;"
     "      const name = (node.localName || '').toLowerCase();"
     "      if (name !== 'a' && name !== 'area') continue;"
     "      const href = node.getAttribute('href') ?? node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');"
     "      if (href == null) return;"
     "      let proto = '';"
     "      try { proto = new URL(href, document.baseURI).protocol; } catch (_) {}"
     "      if (proto !== own) e.preventDefault();"
     "      return;"
     "    }"
     "    const at = (e.target && e.target.localName || '').toLowerCase();"
     "    if (at.includes('-')) e.preventDefault();"
     "  }, true);"
     "  addEventListener('submit', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);"
     "  for (const type of ['dragstart', 'copy', 'cut', 'paste', 'contextmenu']) {"
     "    addEventListener(type, (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);"
     "  }"
     "})();";

// Subframe-only guard in .pageWorld (runs before the card's own scripts):
// locks down Clipboard API, execCommand('copy'/'cut'/'paste'), print, share, file pickers, and WebRTC.
static NSString *const TBSubframePageGuard =
    @"(() => {"
     "  if (window.top === window) return;"
     "  const lock = (o, k, v) => { try { Object.defineProperty(o, k, { value: v, writable: false, configurable: false }); } catch (_) {} };"
     "  const no = () => Promise.reject(new DOMException('Not allowed here', 'NotAllowedError'));"
     "  try { delete Navigator.prototype.clipboard; } catch (_) {}"
     "  try { Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: false }); } catch (_) {}"
     "  const exec = Document.prototype.execCommand;"
     "  const apply = Reflect.apply, toStr = String, lower = String.prototype.toLowerCase;"
     "  lock(Document.prototype, 'execCommand', function (command, showUI, value) {"
     "    const name = toStr(command);"
     "    const key = apply(lower, name, []);"
     "    if (key === 'copy' || key === 'cut' || key === 'paste') return false;"
     "    return apply(exec, this, arguments.length > 2 ? [name, showUI, value] : arguments.length > 1 ? [name, showUI] : [name]);"
     "  });"
     "  lock(window, 'print', () => {});"
     "  lock(window, 'open', () => null);"
     "  lock(Document.prototype, 'open', function () { return this; });"
     "  lock(Document.prototype, 'write', () => {});"
     "  lock(Document.prototype, 'writeln', () => {});"
     "  lock(Navigator.prototype, 'share', no);"
     "  lock(Navigator.prototype, 'canShare', () => false);"
     "  lock(HTMLInputElement.prototype, 'showPicker', () => {});"
     "  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {"
     "    lock(window, name, undefined);"
     "  }"
     "})();";

// Block every network URL except our local schemes and in-memory data/blob/about URLs.
static NSString *const TBCanvasRuleList =
    @"[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},"
     " {\"trigger\":{\"url-filter\":\"^tb-canvas:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^tb-card:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^about:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^data:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^blob:\"},\"action\":{\"type\":\"ignore-previous-rules\"}}]";

static WKContentRuleList *gCanvasRules = nil;
static NSMutableArray<void (^)(WKContentRuleList *)> *gRulesWaiting = nil;

static void tb_with_canvas_rules(void (^done)(WKContentRuleList * _Nullable)) {
  if (gCanvasRules) {
    done(gCanvasRules);
    return;
  }
  if (gRulesWaiting) {
    [gRulesWaiting addObject:[done copy]];
    return;
  }
  gRulesWaiting = [NSMutableArray arrayWithObject:[done copy]];
  [[WKContentRuleListStore defaultStore]
      compileContentRuleListForIdentifier:@"threadbear-canvas-rules-v1"
                   encodedContentRuleList:TBCanvasRuleList
                        completionHandler:^(WKContentRuleList *list, NSError * _Nullable error) {
                          dispatch_async(dispatch_get_main_queue(), ^{
                            (void)error;
                            gCanvasRules = list;
                            NSArray<void (^)(WKContentRuleList *)> *all = [gRulesWaiting copy];
                            gRulesWaiting = nil;
                            for (void (^cb)(WKContentRuleList *) in all) {
                              cb(list);
                            }
                          });
                        }];
}

static void tb_place_in_parent(NSView *view, NSRect slot) {
  NSView *parent = view.superview;
  NSRect frame = slot;
  if (parent && !parent.isFlipped) {
    frame.origin.y = NSHeight(parent.bounds) - frame.origin.y - frame.size.height;
  }
  frame.size.width = MAX(0.0, frame.size.width);
  frame.size.height = MAX(0.0, frame.size.height);
  if (!NSEqualRects(view.frame, frame)) {
    view.frame = frame;
  }
}

@class TBCanvasHost;

// Custom WKWebView subclass that notifies Rust when focus enters and strips
// native context menus (blocks Copy Link, Share, Download, and Services).
@interface TBCanvasWebView : WKWebView
@property(nonatomic, assign) uint64_t instanceId;
// Where a live HTML card takes the wheel itself (top-left origin, in points), sent by
// the board as `scrollZones` whenever its cards move.
@property(nonatomic, copy) NSArray<NSValue *> *scrollZones;
@end

@implementation TBCanvasWebView {
  // The last mouse-wheel notch's time, and whether its spin goes to the page under it.
  NSTimeInterval _wheelAt;
  BOOL _wheelToPage;
}

- (BOOL)becomeFirstResponder {
  BOOL ok = [super becomeFirstResponder];
  if (ok) {
    tb_canvas_on_focus(self.instanceId, true);
  }
  return ok;
}

- (void)mouseDown:(NSEvent *)event {
  tb_canvas_on_focus(self.instanceId, true);
  [super mouseDown:event];
}

// Intercept mouse-wheel scroll (including pixel-reporting wheels like Mike's
// Razer: phase == None && momentumPhase == None, matching gpui-pre-macos) and
// Cmd/Ctrl+trackpad scroll BEFORE WebKit dispatches to any child iframe, so
// zooming round the cursor works anywhere on the board. A plain wheel over a
// live HTML card is the exception: it goes to WebKit and scrolls that page.
//
// A wheel's notches stay with wherever they started, as browsers latch them:
// a spin (and the notches a free-spinning or smoothed wheel keeps sending after
// the finger stops) that began over a page keeps scrolling it when the pointer
// leaves, and one that began zooming keeps zooming as cards slide under the
// pointer. Mike, 30 Nov: scrolling a page and moving out quickly zoomed the
// board with the scroll's leftover notches. A pause of TBWheelLatchGap ends it.
static const NSTimeInterval TBWheelLatchGap = 0.4;

- (BOOL)overScrollZone:(NSEvent *)event {
  NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
  NSPoint top = NSMakePoint(pt.x, self.isFlipped ? pt.y : (NSHeight(self.bounds) - pt.y));
  for (NSValue *zone in self.scrollZones) {
    if (NSPointInRect(top, zone.rectValue)) {
      return YES;
    }
  }
  return NO;
}

- (void)scrollWheel:(NSEvent *)event {
  BOOL isWheel = (event.phase == NSEventPhaseNone && event.momentumPhase == NSEventPhaseNone);
  NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
  BOOL zoomMod = (flags & (NSEventModifierFlagCommand | NSEventModifierFlagControl)) != 0;
  // A plain wheel over a live HTML card scrolls that page, not the board,
  // and the rest of that spin follows it (TBWheelLatchGap).
  if (isWheel && !zoomMod) {
    BOOL latched = _wheelAt > 0 && event.timestamp - _wheelAt < TBWheelLatchGap;
    BOOL toPage = latched ? _wheelToPage : [self overScrollZone:event];
    _wheelAt = event.timestamp;
    _wheelToPage = toPage;
    if (toPage) {
      [super scrollWheel:event];
      return;
    }
  } else if (isWheel) {
    // Command or Control asks for a zoom wherever it is; the spin stays a zoom.
    _wheelAt = event.timestamp;
    _wheelToPage = NO;
  }
  if (isWheel || zoomMod) {
    double dy = event.scrollingDeltaY;
    if (isfinite(dy) && dy != 0.0) {
      double factor = 1.0;
      if (isWheel && !event.hasPreciseScrollingDeltas) {
        double mag = fmin(3.0, fmax(1.0, fabs(dy)));
        factor = exp(copysign(mag, dy) * 0.18);
      } else if (isWheel) {
        double clamped = fmax(-80.0, fmin(80.0, dy));
        factor = exp(clamped * 0.18 / 80.0);
      } else {
        double clamped = fmax(-50.0, fmin(50.0, dy));
        factor = exp(clamped * 0.01);
      }
      if (isfinite(factor) && factor > 0.0 && factor != 1.0) {
        NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
        double x = pt.x;
        double y = self.isFlipped ? pt.y : (NSHeight(self.bounds) - pt.y);
        NSString *js = [NSString stringWithFormat:
            @"window.__tbCanvas?.command({kind:'zoomAt',x:%.2f,y:%.2f,factor:%.6f});",
            x, y, factor];
        [self evaluateJavaScript:js completionHandler:nil];
      }
    }
    return;
  }
  [super scrollWheel:event];
}

// Trackpad pinch-zoom works everywhere on the board, including over live HTML cards.
- (void)magnifyWithEvent:(NSEvent *)event {
  double mag = event.magnification;
  if (isfinite(mag) && mag != 0.0) {
    double factor = fmax(0.5, fmin(2.0, 1.0 + mag));
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    double x = pt.x;
    double y = self.isFlipped ? pt.y : (NSHeight(self.bounds) - pt.y);
    NSString *js = [NSString stringWithFormat:
        @"window.__tbCanvas?.command({kind:'zoomAt',x:%.2f,y:%.2f,factor:%.6f});",
        x, y, factor];
    [self evaluateJavaScript:js completionHandler:nil];
  }
}

- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event {
  (void)event;
  [menu removeAllItems];
}

// Enforce clipboard isolation at the AppKit responder boundary as well:
// untrusted card frames can never read or write the pasteboard even if DOM
// listeners are bypassed.
- (void)copy:(id)sender { (void)sender; }
- (void)cut:(id)sender { (void)sender; }
- (void)paste:(id)sender { (void)sender; }
- (void)pasteAsPlainText:(id)sender { (void)sender; }

- (BOOL)performKeyEquivalent:(NSEvent *)event {
  NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
  if ((flags & NSEventModifierFlagCommand) && !(flags & (NSEventModifierFlagControl | NSEventModifierFlagOption))) {
    NSString *chars = event.charactersIgnoringModifiers.lowercaseString;
    if ([chars isEqualToString:@"c"] || [chars isEqualToString:@"x"] || [chars isEqualToString:@"v"]) {
      return YES;
    }
  }
  return [super performKeyEquivalent:event];
}

- (NSDraggingSession *)beginDraggingSessionWithItems:(NSArray<NSDraggingItem *> *)items
                                               event:(NSEvent *)event
                                              source:(id<NSDraggingSource>)source {
  (void)items; (void)event; (void)source;
  return nil;
}

@end

// Weak message-handler trampoline so WKUserContentController doesn't retain TBCanvasHost.
@interface TBCanvasMessageProxy : NSObject <WKScriptMessageHandler>
@property(nonatomic, weak) TBCanvasHost *host;
@end

@interface TBCanvasHost : NSObject <WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate> {
 @public
  os_unfair_lock _tasksLock;
  _Atomic int32_t _pendingTasks;
  _Atomic bool _closedFlag;
}
@property(nonatomic, strong) TBCanvasWebView *webView;
@property(nonatomic, assign) uint64_t instanceId;
@property(nonatomic, copy) NSString *sessionToken;
@property(nonatomic, strong) dispatch_queue_t serveQueue;
@property(nonatomic, strong) dispatch_semaphore_t serveGate;
@property(nonatomic, strong) NSHashTable<id<WKURLSchemeTask>> *activeTasks;
- (void)handleMessage:(WKScriptMessage *)message;
@end

@implementation TBCanvasMessageProxy
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)userContentController;
  [self.host handleMessage:message];
}
@end

@implementation TBCanvasHost

- (BOOL)isTaskActive:(id<WKURLSchemeTask>)task {
  if (atomic_load(&_closedFlag)) {
    return NO;
  }
  os_unfair_lock_lock(&_tasksLock);
  BOOL active = [self.activeTasks containsObject:task];
  os_unfair_lock_unlock(&_tasksLock);
  return active;
}

- (BOOL)takeActiveTask:(id<WKURLSchemeTask>)task {
  if (atomic_load(&_closedFlag)) {
    return NO;
  }
  os_unfair_lock_lock(&_tasksLock);
  BOOL active = [self.activeTasks containsObject:task];
  if (active) {
    [self.activeTasks removeObject:task];
  }
  os_unfair_lock_unlock(&_tasksLock);
  return active;
}

- (instancetype)initWithParent:(NSView *)parent
                    instanceId:(uint64_t)instanceId
                  sessionToken:(NSString *)sessionToken {
  if ((self = [super init])) {
    _instanceId = instanceId;
    _sessionToken = [sessionToken copy];
    _tasksLock = OS_UNFAIR_LOCK_INIT;
    atomic_init(&_pendingTasks, 0);
    atomic_init(&_closedFlag, false);
    _serveQueue = dispatch_queue_create("threadbear.canvas.serve", DISPATCH_QUEUE_CONCURRENT);
    _serveGate = dispatch_semaphore_create(TBMaxConcurrentSchemeServes);
    _activeTasks = [NSHashTable hashTableWithOptions:NSPointerFunctionsObjectPointerPersonality | NSPointerFunctionsStrongMemory];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    WKWebsiteDataStore *store = [WKWebsiteDataStore nonPersistentDataStore];
    if (@available(macOS 14.0, *)) {
      nw_endpoint_t ep = nw_endpoint_create_host("127.0.0.1", "9");
      nw_proxy_config_t proxy = nw_proxy_config_create_http_connect(ep, NULL);
      if (proxy) {
        store.proxyConfigurations = @[ proxy ];
      }
    }
    config.websiteDataStore = store;
    config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;

    SEL rtcSel = NSSelectorFromString(@"_setPeerConnectionEnabled:");
    if ([config.preferences respondsToSelector:rtcSel]) {
      ((void (*)(id, SEL, BOOL))objc_msgSend)(config.preferences, rtcSel, NO);
    }
    SEL dnsSel = NSSelectorFromString(@"_setDNSPrefetchingEnabled:");
    if ([config.preferences respondsToSelector:dnsSel]) {
      ((void (*)(id, SEL, BOOL))objc_msgSend)(config.preferences, dnsSel, NO);
    }

    WKUserContentController *ucc = config.userContentController;
    TBCanvasMessageProxy *proxy = [[TBCanvasMessageProxy alloc] init];
    proxy.host = self;
    // Register native handler ONLY in defaultClientWorld so untrusted pageWorld
    // in card iframes never sees window.webkit.messageHandlers.
    [ucc addScriptMessageHandler:proxy contentWorld:WKContentWorld.defaultClientWorld name:@"threadbear"];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:TBMainFrameBridgeRelay
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:YES
                                             inContentWorld:WKContentWorld.defaultClientWorld]];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:TBSubframeClientGuard
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:NO
                                             inContentWorld:WKContentWorld.defaultClientWorld]];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:TBSubframePageGuard
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:NO
                                             inContentWorld:WKContentWorld.pageWorld]];

    [config setURLSchemeHandler:self forURLScheme:@"tb-canvas"];
    [config setURLSchemeHandler:self forURLScheme:@"tb-card"];

    TBCanvasWebView *wv = [[TBCanvasWebView alloc] initWithFrame:NSZeroRect configuration:config];
    wv.instanceId = instanceId;
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    wv.allowsLinkPreview = NO;
    wv.allowsBackForwardNavigationGestures = NO;
    wv.autoresizingMask = NSViewNotSizable;
    [wv setValue:@NO forKey:@"drawsBackground"];
    wv.hidden = YES;

    _webView = wv;
    [parent addSubview:wv];

    __weak TBCanvasHost *weakSelf = self;
    tb_with_canvas_rules(^(WKContentRuleList * _Nullable rules) {
      TBCanvasHost *me = weakSelf;
      if (!me || atomic_load(&me->_closedFlag) || !rules) {
        return;
      }
      [me.webView.configuration.userContentController addContentRuleList:rules];
      NSString *urlStr = [NSString stringWithFormat:@"tb-canvas://%@/index.html", me.sessionToken];
      NSURL *url = [NSURL URLWithString:urlStr];
      if (url) {
        [me.webView loadRequest:[NSURLRequest requestWithURL:url]];
      }
    });
  }
  return self;
}

- (void)handleMessage:(WKScriptMessage *)message {
  if (atomic_load(&_closedFlag)) {
    return;
  }
  // Defense in depth: strictly allow messages ONLY from our trusted main canvas frame.
  WKFrameInfo *frame = message.frameInfo;
  if (!frame || !frame.isMainFrame) {
    return;
  }
  NSURL *url = frame.request.URL;
  if (![url.scheme isEqualToString:@"tb-canvas"] || ![url.host isEqualToString:self.sessionToken]) {
    return;
  }
  id body = message.body;
  if (![body isKindOfClass:[NSString class]]) {
    return;
  }
  NSString *json = (NSString *)body;
  if ([json hasPrefix:@"{\"type\":\"scrollZones\""]) {
    [self takeScrollZones:json];
    return;
  }
  if (json.length > 0 && json.length <= 2 * 1024 * 1024) {
    tb_canvas_on_message(self.instanceId, json.UTF8String);
  }
}

// The board's live HTML card rects, kept on the view for scrollWheel: (main thread).
- (void)takeScrollZones:(NSString *)json {
  if (json.length > 64 * 1024) {
    return;
  }
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  id zones = [parsed isKindOfClass:[NSDictionary class]] ? parsed[@"zones"] : nil;
  if (![zones isKindOfClass:[NSArray class]]) {
    return;
  }
  NSMutableArray<NSValue *> *rects = [NSMutableArray array];
  for (id zone in (NSArray *)zones) {
    if (![zone isKindOfClass:[NSArray class]] || [zone count] != 4 || rects.count >= 64) {
      continue;
    }
    double v[4];
    BOOL ok = YES;
    for (NSUInteger i = 0; i < 4; i++) {
      id n = zone[i];
      if (![n isKindOfClass:[NSNumber class]] || !isfinite([n doubleValue])) {
        ok = NO;
        break;
      }
      v[i] = [n doubleValue];
    }
    if (ok && v[2] > 0 && v[3] > 0) {
      [rects addObject:[NSValue valueWithRect:NSMakeRect(v[0], v[1], v[2], v[3])]];
    }
  }
  self.webView.scrollZones = rects;
}

#pragma mark - WKURLSchemeHandler

- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)urlSchemeTask {
  (void)webView;
  if (atomic_load(&_closedFlag)) {
    return;
  }
  NSURL *url = urlSchemeTask.request.URL;
  int32_t queued = atomic_fetch_add(&_pendingTasks, 1) + 1;
  if (queued > TBMaxPendingSchemeTasks) {
    atomic_fetch_sub(&_pendingTasks, 1);
    NSHTTPURLResponse *busy = [[NSHTTPURLResponse alloc]
        initWithURL:url
         statusCode:429
        HTTPVersion:@"HTTP/1.1"
       headerFields:@{
         @"Content-Type" : @"text/plain; charset=utf-8",
         @"Content-Length" : @"0",
         @"X-DNS-Prefetch-Control" : @"off",
       }];
    [urlSchemeTask didReceiveResponse:busy];
    [urlSchemeTask didFinish];
    return;
  }

  os_unfair_lock_lock(&_tasksLock);
  [self.activeTasks addObject:urlSchemeTask];
  os_unfair_lock_unlock(&_tasksLock);

  NSString *urlStr = url.absoluteString ?: @"";
  NSString *rangeHeader = [urlSchemeTask.request valueForHTTPHeaderField:@"Range"];
  BOOL isCanvas = [url.scheme isEqualToString:@"tb-canvas"];
  uint64_t instanceId = self.instanceId;

  __weak TBCanvasHost *weakSelf = self;
  dispatch_async(self.serveQueue, ^{
    TBCanvasHost *me = weakSelf;
    if (!me) {
      return;
    }
    dispatch_semaphore_wait(me.serveGate, DISPATCH_TIME_FOREVER);

    // Check cancellation before doing any Rust/disk I/O or allocating response memory.
    if (![me isTaskActive:urlSchemeTask]) {
      dispatch_semaphore_signal(me.serveGate);
      atomic_fetch_sub(&me->_pendingTasks, 1);
      return;
    }

    TBCanvasResponse resp;
    memset(&resp, 0, sizeof(resp));
    tb_canvas_serve(
        instanceId,
        urlStr.UTF8String,
        rangeHeader ? rangeHeader.UTF8String : NULL,
        isCanvas,
        &resp);

    // Re-check cancellation before copying bytes into NSData.
    if (![me isTaskActive:urlSchemeTask]) {
      if (resp.free_fn) {
        resp.free_fn(resp.free_ctx);
      }
      dispatch_semaphore_signal(me.serveGate);
      atomic_fetch_sub(&me->_pendingTasks, 1);
      return;
    }

    NSData *bodyData = resp.bytes && resp.length > 0
        ? [NSData dataWithBytes:resp.bytes length:resp.length]
        : [NSData data];
    int32_t status = resp.status > 0 ? resp.status : 404;
    NSString *mime = resp.mime ? [NSString stringWithUTF8String:resp.mime] : @"application/octet-stream";
    NSString *csp = resp.csp ? [NSString stringWithUTF8String:resp.csp] : nil;
    NSString *extra = resp.extra_headers ? [NSString stringWithUTF8String:resp.extra_headers] : nil;
    int64_t rangeStart = resp.range_start;
    int64_t rangeEnd = resp.range_end;
    int64_t totalLen = resp.total_length;

    if (resp.free_fn) {
      resp.free_fn(resp.free_ctx);
    }
    dispatch_semaphore_signal(me.serveGate);

    // Hold _pendingTasks until the main-queue block actually delivers and
    // releases bodyData, keeping undelivered response bodies strictly bounded.
    dispatch_async(dispatch_get_main_queue(), ^{
      TBCanvasHost *inner = weakSelf;
      if (!inner) {
        return;
      }
      BOOL active = [inner takeActiveTask:urlSchemeTask];
      if (!active) {
        atomic_fetch_sub(&inner->_pendingTasks, 1);
        return;
      }

      NSMutableDictionary<NSString *, NSString *> *headers = [NSMutableDictionary dictionary];
      headers[@"Content-Type"] = mime;
      headers[@"Content-Length"] = [NSString stringWithFormat:@"%lu", (unsigned long)bodyData.length];
      headers[@"X-Content-Type-Options"] = @"nosniff";
      headers[@"X-DNS-Prefetch-Control"] = @"off";
      headers[@"Cache-Control"] = @"no-store";
      headers[@"Referrer-Policy"] = @"no-referrer";
      if (csp.length > 0) {
        headers[@"Content-Security-Policy"] = csp;
      }
      if (status == 206 && totalLen > 0) {
        headers[@"Accept-Ranges"] = @"bytes";
        headers[@"Content-Range"] = [NSString stringWithFormat:@"bytes %lld-%lld/%lld", rangeStart, rangeEnd, totalLen];
      } else if (status == 416 && totalLen >= 0) {
        headers[@"Accept-Ranges"] = @"bytes";
        headers[@"Content-Range"] = [NSString stringWithFormat:@"bytes */%lld", totalLen];
      } else if (status == 200 && totalLen > 0) {
        headers[@"Accept-Ranges"] = @"bytes";
      }
      if (extra.length > 0) {
        for (NSString *line in [extra componentsSeparatedByString:@"\n"]) {
          NSRange colon = [line rangeOfString:@":"];
          if (colon.location != NSNotFound) {
            NSString *k = [[line substringToIndex:colon.location] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            NSString *v = [[line substringFromIndex:colon.location + 1] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            if (k.length > 0) {
              headers[k] = v;
            }
          }
        }
      }

      NSHTTPURLResponse *http = [[NSHTTPURLResponse alloc] initWithURL:url
                                                            statusCode:status
                                                           HTTPVersion:@"HTTP/1.1"
                                                          headerFields:headers];
      [urlSchemeTask didReceiveResponse:http];
      if (bodyData.length > 0) {
        [urlSchemeTask didReceiveData:bodyData];
      }
      [urlSchemeTask didFinish];
      atomic_fetch_sub(&inner->_pendingTasks, 1);
    });
  });
}

- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)urlSchemeTask {
  (void)webView;
  os_unfair_lock_lock(&_tasksLock);
  [self.activeTasks removeObject:urlSchemeTask];
  os_unfair_lock_unlock(&_tasksLock);
}

#pragma mark - WKNavigationDelegate

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  (void)webView;
  NSURL *url = navigationAction.request.URL;
  BOOL isMain = navigationAction.targetFrame ? navigationAction.targetFrame.isMainFrame : YES;
  if (isMain) {
    BOOL ok = [url.scheme isEqualToString:@"tb-canvas"] &&
              [url.host isEqualToString:self.sessionToken] &&
              [url.path isEqualToString:@"/index.html"];
    decisionHandler(ok ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
    return;
  }
  NSString *abs = url.absoluteString ?: @"";
  BOOL ok = [url.scheme isEqualToString:@"tb-card"] ||
            [abs isEqualToString:@"about:blank"] ||
            [abs isEqualToString:@"about:srcdoc"];
  decisionHandler(ok ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
                      decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
  (void)webView;
  NSURL *url = navigationResponse.response.URL;
  BOOL ok = navigationResponse.canShowMIMEType &&
            ([url.scheme isEqualToString:@"tb-canvas"] || [url.scheme isEqualToString:@"tb-card"]);
  decisionHandler(ok ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

#pragma mark - WKUIDelegate

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
  (void)webView; (void)configuration; (void)navigationAction; (void)windowFeatures;
  return nil;
}

- (void)webView:(WKWebView *)webView
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))completionHandler {
  (void)webView; (void)message; (void)frame;
  completionHandler();
}

- (void)webView:(WKWebView *)webView
    runJavaScriptConfirmPanelWithMessage:(NSString *)message
                        initiatedByFrame:(WKFrameInfo *)frame
                       completionHandler:(void (^)(BOOL))completionHandler {
  (void)webView; (void)message; (void)frame;
  completionHandler(NO);
}

- (void)webView:(WKWebView *)webView
    runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
                              defaultText:(NSString *)defaultText
                         initiatedByFrame:(WKFrameInfo *)frame
                        completionHandler:(void (^)(NSString * _Nullable))completionHandler {
  (void)webView; (void)prompt; (void)defaultText; (void)frame;
  completionHandler(nil);
}

- (void)webView:(WKWebView *)webView
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> * _Nullable))completionHandler {
  (void)webView; (void)parameters; (void)frame;
  completionHandler(nil);
}

- (void)close {
  if (atomic_exchange(&_closedFlag, true)) {
    return;
  }
  os_unfair_lock_lock(&_tasksLock);
  [self.activeTasks removeAllObjects];
  os_unfair_lock_unlock(&_tasksLock);
  [self.webView stopLoading];
  [self.webView.configuration.userContentController
      removeScriptMessageHandlerForName:@"threadbear"
                           contentWorld:WKContentWorld.defaultClientWorld];
  self.webView.navigationDelegate = nil;
  self.webView.UIDelegate = nil;
  [self.webView removeFromSuperview];
  self.webView = nil;
}

@end

// ---------------------------------------------------------------- C FFI

bool tb_canvas_supported(void) {
  if (@available(macOS 14.0, *)) {
    WKPreferences *prefs = [[WKPreferences alloc] init];
    return [prefs respondsToSelector:NSSelectorFromString(@"_setPeerConnectionEnabled:")] &&
           [prefs respondsToSelector:NSSelectorFromString(@"_setDNSPrefetchingEnabled:")];
  }
  return false;
}

void *tb_canvas_create(void *parent_nsview, uint64_t instance_id, const char *session_token) {
  if (!parent_nsview || !session_token || !tb_canvas_supported()) {
    return NULL;
  }
  NSView *parent = (__bridge NSView *)parent_nsview;
  NSString *token = [NSString stringWithUTF8String:session_token];
  if (!token.length) {
    return NULL;
  }
  TBCanvasHost *host = [[TBCanvasHost alloc] initWithParent:parent instanceId:instance_id sessionToken:token];
  return (__bridge_retained void *)host;
}

void tb_canvas_place(void *handle, double x, double y, double w, double h) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView) {
    return;
  }
  tb_place_in_parent(host.webView, NSMakeRect(x, y, w, h));
}

void tb_canvas_set_hidden(void *handle, bool hidden) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (host.webView && host.webView.hidden != hidden) {
    host.webView.hidden = hidden;
  }
}

void tb_canvas_eval(void *handle, const char *js) {
  if (!handle || !js) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView || atomic_load(&host->_closedFlag)) {
    return;
  }
  NSString *script = [NSString stringWithUTF8String:js];
  if (script.length > 0) {
    [host.webView evaluateJavaScript:script completionHandler:nil];
  }
}

void tb_canvas_focus(void *handle) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (host.webView && host.webView.window) {
    [host.webView.window makeFirstResponder:host.webView];
  }
}

bool tb_canvas_has_keyboard(void *handle) {
  if (!handle) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  NSView *wv = host.webView;
  if (!wv || !wv.window) {
    return false;
  }
  NSResponder *r = wv.window.firstResponder;
  if (![r isKindOfClass:[NSView class]]) {
    return false;
  }
  return [(NSView *)r isDescendantOf:wv];
}

// Forward non-clipboard editing shortcuts only; copy/cut/paste stay sealed out of cards.
bool tb_canvas_edit(void *handle, const char *command) {
  if (!handle || !command) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView || !tb_canvas_has_keyboard(handle)) {
    return false;
  }
  SEL sel = NULL;
  if (strcmp(command, "selectAll") == 0) sel = @selector(selectAll:);
  else if (strcmp(command, "undo") == 0) sel = @selector(undo:);
  else if (strcmp(command, "redo") == 0) sel = @selector(redo:);
  if (!sel) {
    return false;
  }
  return [NSApp sendAction:sel to:nil from:host.webView];
}

void tb_canvas_close(void *handle) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge_transfer TBCanvasHost *)handle;
  [host close];
}
