import AppKit
import ImageIO
import SwiftUI

struct ReplyPicture: View {
    let path: String, caption: String
    @State private var image: NSImage?
    @State private var missing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let image = image ?? Self.kept.object(forKey: path as NSString) {
                // In Preview, not whatever opens it by default: an agent chose the file.
                Button { open() } label: {
                    let scale = min(1, 374 / image.size.width, 190 / image.size.height)
                    Image(nsImage: image).resizable().frame(width: image.size.width * scale, height: image.size.height * scale)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(.white.opacity(0.15)))
                }.buttonStyle(.plain).help("Open in Preview")
                if !caption.isEmpty { Text(caption).font(Ink.font(11.5)).foregroundStyle(Ink.quiet).fixedSize(horizontal: false, vertical: true) }
            } else {
                Text(missing ? "(A picture that isn’t there any more\(caption.isEmpty ? "" : ": \(caption)").)" : "Loading the picture…").font(Ink.font(13)).foregroundStyle(Ink.quiet)
            }
        }
        .task(id: path) {
            guard Self.kept.object(forKey: path as NSString) == nil else { return }
            let path = path
            image = await Task.detached { Self.load(path) }.value
            missing = image == nil
        }
    }

    private func open() {
        guard let preview = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Preview") else { return }
        NSWorkspace.shared.open([URL(fileURLWithPath: path)], withApplicationAt: preview, configuration: NSWorkspace.OpenConfiguration())
    }

    nonisolated(unsafe) private static let kept: NSCache<NSString, NSImage> = { let c = NSCache<NSString, NSImage>(); c.countLimit = 12; return c }()

    @discardableResult nonisolated static func load(_ path: String) -> NSImage? {
        let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        guard let about = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), about.isRegularFile == true, about.fileSize ?? .max <= 40_000_000,
              let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let small = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 1100] as CFDictionary) else { return nil }
        let image = NSImage(cgImage: small, size: NSSize(width: Double(small.width) / 2, height: Double(small.height) / 2))
        kept.setObject(image, forKey: path as NSString)
        return image
    }
}
