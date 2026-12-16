// Connectors, as Settings › Connectors shows them (settings_window/connectors.rs),
// from the Swift app's ConnectorsPanel.swift and ConnectorsModel.swift: each
// of the Connectors gateway's services with its state, and Connect for one
// that's signed out, which opens its sign-in page in the browser. The
// gateway's row opens its admin page and a signed-in row's arrow opens that
// service's page, where it can be signed out (30 Oct: Mike wanted to edit
// connectors from here, and the gateway already has the pages for it). The
// runner asks the gateway; the app only asks the runner, which also looks
// every few minutes by itself. The words are threadbear_core::connectors.
//
// It was a panel under the threads with a plug on the activity bar until 11
// Dec 2026, when Mike moved it into Settings as he rarely opened it. A
// service that needs signing in puts its dot on the Settings gear instead
// (rails.rs).
use crate::activity_panels::{dot, icon_button, system_green, system_orange, text_line};
use crate::app::Threadbear;
use crate::push_button::PushButton;
use crate::settings_window::Tab;
use crate::{call, style};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use serde_json::{json, Value};
use threadbear_core::connectors::{self as rules, ConnectorService, ConnectorsStatus};

/// What the app knows of the Connectors (`Threadbear::connectors_panel`).
#[derive(Default)]
pub(crate) struct ConnectorsPanelState {
    /// What the runner last said, once it has (`connectors.status`, then
    /// `connectors.updated`). None from a runner before Connectors.
    pub(crate) status: Option<ConnectorsStatus>,
    /// The refresh button's look at the gateway is on its way.
    pub(crate) refreshing: bool,
    pub(crate) shared: Option<Value>,
    expanded: bool,
    pending: Option<String>,
}

impl Threadbear {
    /// After hello (`loadConnectors`); `connectors.updated` keeps it current.
    pub(crate) fn load_connectors(&mut self, cx: &mut Context<Self>) {
        self.fetch_connectors(false, false, cx);
    }

    /// A fresh look at the gateway: Settings › Connectors coming on show, or
    /// its refresh button (`shown`), whose icon spins and which says if the gateway's
    /// state couldn't be read. The runner skips the ask if it made one a
    /// moment ago.
    pub(crate) fn refresh_connectors(&mut self, shown: bool, cx: &mut Context<Self>) {
        if shown {
            if self.connectors_panel.refreshing {
                return;
            }
            self.connectors_panel.refreshing = true;
            cx.notify();
        }
        self.fetch_connectors(true, shown, cx);
    }

    fn fetch_connectors(&mut self, refresh: bool, shown: bool, cx: &mut Context<Self>) {
        self.shared_request("refresh", "", cx);
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "connectors.status", json!({ "refresh": refresh })).await;
            this.update(cx, |t, cx| {
                if shown {
                    t.connectors_panel.refreshing = false;
                }
                match res {
                    Ok(v) => {
                        t.connectors_panel.status = Some(ConnectorsStatus::decode(&v["connectors"]))
                    }
                    // A runner from before Connectors.
                    Err(e) if e.code == -32601 => t.connectors_panel.status = None,
                    Err(e) if shown => t.show_error(e.message, cx),
                    Err(_) => {}
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// `connectors.updated`.
    pub(crate) fn connectors_updated(&mut self, params: &Value) {
        self.connectors_panel.status = Some(ConnectorsStatus::decode(&params["connectors"]));
    }

    /// A service's page on the gateway in the browser: its sign-in when it's
    /// signed out, else where it can be signed out or retried.
    fn open_connect(&mut self, service: &ConnectorService, cx: &mut Context<Self>) {
        if let Some(url) = rules::service_url(self.connectors_panel.status.as_ref(), service) {
            crate::open_gate::open_web(&url, cx);
        }
    }

    /// The gateway's admin page, with every service on it.
    fn open_connectors_admin(&mut self, cx: &mut Context<Self>) {
        if let Some(url) = rules::manage_url(self.connectors_panel.status.as_ref()) {
            crate::open_gate::open_web(&url, cx);
        }
    }

    /// Settings › Connectors' rows, each what it is and its control: the
    /// gateway first (where it lives or why there's nothing to list, its
    /// page and refresh), then a row per service.
    pub(crate) fn connector_rows(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Vec<(AnyElement, AnyElement)> {
        let status = self.connectors_panel.status.clone();
        let host = rules::host(status.as_ref());
        let (fg, secondary) = (style::label_text(cx), style::secondary_text(cx));
        // Under its name: why there are no services, else when it was last
        // asked.
        let nothing = status
            .as_ref()
            .is_none_or(|s| s.services.is_empty())
            .then(|| rules::empty_line(status.as_ref()))
            .flatten();
        let checked = status.as_ref().and_then(|s| s.checked_ms).and_then(|at| {
            use threadbear_core::chrono::TimeZone as _;
            threadbear_core::chrono::Local
                .timestamp_millis_opt(at)
                .single()
                .map(|d| {
                    format!(
                        "Last checked {}.",
                        threadbear_core::schedules::time_of_day(&d)
                    )
                })
        });
        let mut gateway = v_flex().gap(px(1.)).child(text_line(
            host.clone().unwrap_or_else(|| "Gateway".to_owned()),
            13.,
            fg,
        ));
        if let Some(line) = nothing.or(checked) {
            gateway = gateway.child(text_line(line, 12., secondary));
        }
        let mut buttons = h_flex().flex_none().gap(px(10.)).items_center();
        if rules::manage_url(status.as_ref()).is_some() {
            let tip = format!(
                "Manage connectors on {}",
                host.as_deref().unwrap_or("the gateway")
            );
            buttons = buttons.child(icon_button(
                "connectors-manage",
                "arrow.up.forward.square",
                tip,
                false,
                cx,
                |t, _, cx| t.open_connectors_admin(cx),
            ));
        }
        buttons = buttons.child(icon_button(
            "connectors-refresh",
            "arrow.clockwise",
            "Check the gateway again now",
            self.connectors_panel.refreshing,
            cx,
            |t, _, cx| t.refresh_connectors(true, cx),
        ));
        let mut rows = vec![(gateway.into_any_element(), buttons.into_any_element())];
        for service in status.iter().flat_map(|s| s.services.iter()) {
            rows.push(self.connector_row(service, cx));
        }
        rows
    }

    /// `ConnectorRow`: a mark for its state (green when signed in, matching
    /// Runners; the accent where Mike has something to do), its name and its
    /// message, then its state and Connect, or an arrow to its page.
    fn connector_row(
        &mut self,
        service: &ConnectorService,
        cx: &mut Context<Self>,
    ) -> (AnyElement, AnyElement) {
        let (fg, secondary) = (style::label_text(cx), style::secondary_text(cx));
        let signed_out = service.state == "signed_out";
        let mark = match service.state.as_str() {
            "signed_out" => style::accent(cx),
            "connected" => system_green(cx).opacity(0.85),
            "error" => system_orange(cx),
            _ => secondary.opacity(0.3),
        };
        let mut words = v_flex().flex_1().min_w_0().gap(px(1.)).child(
            text_line(service.title.clone(), 13., fg)
                .font_weight(if signed_out {
                    FontWeight::MEDIUM
                } else {
                    FontWeight::NORMAL
                })
                .truncate(),
        );
        if let Some(message) = service
            .message
            .clone()
            .filter(|_| service.state != "connected")
        {
            words = words.child(text_line(message, 12., secondary).line_clamp(3));
        }
        let label = h_flex()
            .id(SharedString::from(format!("connector-row-{}", service.id)))
            .items_start()
            .gap(px(8.))
            // The dot on the name's line.
            .child(
                div()
                    .flex_none()
                    .h(px(17.))
                    .flex()
                    .items_center()
                    .child(dot(mark)),
            )
            .child(words);
        let mut control = h_flex()
            .flex_none()
            .gap(px(10.))
            .items_center()
            .child(text_line(rules::state_line(service), 13., secondary));
        if let Some(title) = rules::button_title(service) {
            let (me, s) = (cx.entity().downgrade(), service.clone());
            control = control.child(
                PushButton::new(
                    SharedString::from(format!("connector-connect-{}", service.id)),
                    title,
                    format!("Open {}'s sign-in page in your browser", service.title),
                )
                .render(cx, move |_, _, cx| {
                    me.update(cx, |t, cx| t.open_connect(&s, cx)).ok();
                }),
            );
        } else if rules::service_url(self.connectors_panel.status.as_ref(), service).is_some() {
            // A signed-in service has nothing to press, but Mike may want to
            // sign it out or switch accounts: its page on the gateway has
            // Disconnect.
            let s = service.clone();
            let tip = format!(
                "Open {}'s page on {} to sign out or reconnect",
                service.title,
                rules::host(self.connectors_panel.status.as_ref())
                    .as_deref()
                    .unwrap_or("the gateway")
            );
            control = control.child(icon_button(
                SharedString::from(format!("connector-page-{}", service.id)),
                "arrow.up.forward",
                tip,
                false,
                cx,
                move |t, _, cx| t.open_connect(&s, cx),
            ));
        }
        (label.into_any_element(), control.into_any_element())
    }

    // For scripts and the specs.

    /// What Settings › Connectors says, a line each, in the Swift app's dump
    /// shape.
    pub(crate) fn connectors_dump(&self, cx: &App) -> Value {
        let status = self.connectors_panel.status.as_ref();
        let mut lines = vec![rules::host(status).unwrap_or_else(|| "Gateway".to_owned())];
        if status.is_none_or(|s| s.services.is_empty()) {
            lines.extend(rules::empty_line(status));
        }
        for s in status.iter().flat_map(|s| s.services.iter()) {
            lines.push(format!(
                "{}: {}{}",
                s.title,
                rules::state_line(s),
                rules::button_title(s).map_or_else(String::new, |b| format!(" [{b}]"))
            ));
            if let Some(message) = s.message.as_ref().filter(|_| s.state != "connected") {
                lines.push(format!("  {message}"));
            }
        }
        if let Some(shared) = &self.connectors_panel.shared {
            lines.push("Shared connections".to_owned());
            for s in items(shared, "services")
                .filter(|s| s["enabled"] == true || self.connectors_panel.expanded)
            {
                lines.push(field(s, "title").to_owned());
            }
            for m in items(shared, "matches") {
                lines.push(format!(
                    "{} · Same account in Codex [{}]",
                    field(m, "service"),
                    match_button(m).0
                ));
                lines.push(field(m, "action").to_owned());
            }
        }
        json!({
            "shown": self.settings_showing(Tab::Connectors, cx),
            "lines": lines
        })
    }
}

/// The automation's `connectors` (the Swift app's): `show` opens Settings on
/// Connectors, or closes Settings; `click` presses a service's Connect
/// (which opens its page in the browser); with neither, the dots and
/// tooltip and each service's line.
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Value, String> {
    if let Some(show) = cmd["show"].as_bool() {
        app.update(cx, |t, cx| {
            t.show_settings_section(Tab::Connectors, show, cx)
        });
        return Ok(json!(if show { "ok shown" } else { "ok closed" }));
    }
    let status = app.read(cx).connectors_panel.status.clone();
    if let Some(id) = cmd["click"].as_str() {
        let service = status
            .as_ref()
            .and_then(|s| s.services.iter().find(|x| x.id == id))
            .cloned()
            .ok_or_else(|| format!("no service {id}"))?;
        if rules::button_title(&service).is_none() {
            return Err(format!("{id} has no button"));
        }
        app.update(cx, |t, cx| t.open_connect(&service, cx));
        return Ok(json!(format!(
            "ok opened {}",
            service.connect_url.unwrap_or_default()
        )));
    }
    let Some(s) = status else {
        return Err("the runner has no connectors".into());
    };
    let mut lines = vec![
        format!("state: {}", s.state),
        format!("dot: {}", rules::needs_you(Some(&s))),
        format!("quietDot: {}", rules::quiet(Some(&s))),
        format!("tip: {}", rules::tooltip(Some(&s)).replace('\n', " / ")),
    ];
    lines.extend(rules::empty_line(Some(&s)));
    lines.extend(s.services.iter().map(|x| {
        format!(
            "{}: {}{}",
            x.id,
            rules::state_line(x),
            rules::button_title(x).map_or_else(String::new, |b| format!(" [{b}]"))
        )
    }));
    Ok(json!(format!(
        "ok {}",
        serde_json::to_string(&lines).unwrap_or_default()
    )))
}

fn items<'a>(v: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    v[key].as_array().into_iter().flatten()
}
fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}
fn match_button(m: &Value) -> (&'static str, &'static str) {
    if m["applied"] == true {
        ("Undo", "undo")
    } else {
        ("Apply", "apply")
    }
}

impl Threadbear {
    fn shared_request(&mut self, action: &str, id: &str, cx: &mut Context<Self>) {
        if self.connectors_panel.pending.is_some() {
            return;
        }
        let read = action == "refresh";
        let method = if read {
            "connectors.shared"
        } else {
            "connectors.configure"
        };
        let params = if read {
            json!({})
        } else {
            json!({"action":action,"id":id})
        };
        let client = self.client.clone();
        self.connectors_panel.pending = Some(format!("{action}-{id}"));
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(client, method, params).await;
            this.update(cx, |t, cx| {
                t.connectors_panel.pending = None;
                match result {
                    Ok(v) if v["state"] == "unavailable" => t.connectors_panel.shared = None,
                    Ok(v) => t.connectors_panel.shared = Some(v),
                    Err(e) if e.code == -32601 => t.connectors_panel.shared = None,
                    Err(e) if !read => t.show_error(e.message, cx),
                    Err(_) => {}
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn shared_button(
        &self,
        action: &'static str,
        id: &str,
        title: &'static str,
        tip: &'static str,
        cx: &Context<Self>,
    ) -> AnyElement {
        let key = format!("{action}-{id}");
        let me = cx.entity().downgrade();
        let id = id.to_owned();
        PushButton::new(SharedString::from(format!("shared-{key}")), title, tip)
            .busy(self.connectors_panel.pending.as_ref() == Some(&key))
            .render(cx, move |_, _, cx| {
                me.update(cx, |t, cx| match action {
                    "expand" => {
                        t.connectors_panel.expanded = !t.connectors_panel.expanded;
                        cx.notify();
                    }
                    "choose" => {
                        t.connectors_panel.expanded = true;
                        t.shared_request("dismiss", "", cx);
                        t.open_settings(Some(Tab::Connectors), cx);
                    }
                    _ => t.shared_request(action, &id, cx),
                })
                .ok();
            })
    }

    pub(crate) fn shared_offer(&self, cx: &Context<Self>) -> Option<AnyElement> {
        if self.connectors_panel.shared.as_ref()?["offered"] != true {
            return None;
        }
        let title = text_line(
            "Use the same tools across agents",
            13.,
            style::label_text(cx),
        );
        let info = "Connect once in Threadbear. Switch agents and keep using the same account. Existing PlugBear connections keep working.";
        let controls = h_flex()
            .gap(px(8.))
            .child(self.shared_button(
                "choose",
                "",
                "Choose services",
                "Open Settings › Connectors",
                cx,
            ))
            .child(self.shared_button(
                "dismiss",
                "",
                "Skip",
                "Hide this suggestion. You can connect later in Settings.",
                cx,
            ));
        Some(
            v_flex()
                .gap(px(7.))
                .child(title)
                .child(text_line(info, 12., style::secondary_text(cx)))
                .child(controls)
                .into_any_element(),
        )
    }

    pub(crate) fn shared_rows(&self, cx: &Context<Self>) -> Option<Vec<(AnyElement, AnyElement)>> {
        let shared = self.connectors_panel.shared.as_ref()?;
        let expanded = self.connectors_panel.expanded;
        let words = |title: String, detail: String| {
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(text_line(title, 13., style::label_text(cx)))
                .child(text_line(detail, 12., style::secondary_text(cx)))
                .into_any_element()
        };
        if shared["state"] == "remote" {
            return Some(vec![(
                words("Shared host".into(), field(shared, "origin").to_owned()),
                self.shared_button("refresh", "", "Refresh", "Check the configured host", cx),
            )]);
        }
        let buttons = || h_flex().gap(px(8.)).items_center();
        let mut rows = vec![(
            words(
                "Use the same account across agents".into(),
                shared["error"]
                    .as_str()
                    .unwrap_or("Available to Claude and Codex on this runner.")
                    .into(),
            ),
            buttons()
                .child(self.shared_button(
                    "expand",
                    "",
                    if expanded { "Done" } else { "Add service" },
                    "Show or hide available services",
                    cx,
                ))
                .child(self.shared_button(
                    "refresh",
                    "",
                    "Refresh",
                    "Check sign-ins and matching tools",
                    cx,
                ))
                .into_any_element(),
        )];
        for s in items(shared, "services") {
            let enabled = s["enabled"] == true;
            if !enabled && !expanded {
                continue;
            }
            let id = field(s, "id");
            let mut controls = buttons();
            if enabled {
                if shared["state"] == "running" {
                    controls = controls.child(self.shared_button(
                        "open",
                        id,
                        if s["state"] == "connected" {
                            "Manage"
                        } else {
                            "Connect"
                        },
                        "Open this service in your browser",
                        cx,
                    ));
                }
                controls = controls.child(self.shared_button(
                    "disable",
                    id,
                    "Remove",
                    "Stop sharing this service with agents",
                    cx,
                ));
            } else {
                controls = controls.child(self.shared_button(
                    "enable",
                    id,
                    "Add",
                    "Make this service available to agents on this runner",
                    cx,
                ));
            }
            rows.push((
                words(field(s, "title").into(), field(s, "message").into()),
                controls.into_any_element(),
            ));
        }
        for m in items(shared, "matches") {
            let (title, action) = match_button(m);
            let effect = if action == "undo" {
                "New sessions use the Codex label list."
            } else {
                "Apply to keep the Codex list and hide the shared copy in new sessions."
            };
            rows.push((
                words(
                    format!("{} · Same account in Codex", field(m, "service")),
                    effect.to_owned(),
                ),
                self.shared_button(
                    action,
                    field(m, "id"),
                    title,
                    "Change which tools new sessions see for this account",
                    cx,
                ),
            ));
            rows.push((
                words(field(m, "action").into(), field(m, "evidence").into()),
                text_line(
                    if action == "undo" { "Codex" } else { "Both" },
                    12.,
                    style::secondary_text(cx),
                )
                .into_any_element(),
            ));
            rows.push((
                words(
                    "All other tools".into(),
                    "Attachment, draft and new mail tools stay as they are.".into(),
                ),
                text_line("Unchanged", 12., style::secondary_text(cx)).into_any_element(),
            ));
        }
        Some(rows)
    }
}
