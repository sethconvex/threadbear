import AppKit
import CoreAudio
import StripCore

enum AudioUse {
    enum Way { case input, output }

    static func now(_ way: Way) -> [Call.App] {
        guard #available(macOS 14.2, *) else { return [] }
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.compactMap { a in
            a.bundleIdentifier.map { Call.App(pid: a.processIdentifier, bundleId: $0, path: a.bundleURL?.path) }
        }
        var out: [Call.App] = []
        for p in processes() where number(p, way == .input ? kAudioProcessPropertyIsRunningInput : kAudioProcessPropertyIsRunningOutput) == 1 {
            guard let raw = number(p, kAudioProcessPropertyPID) else { continue }
            let pid = pid_t(bitPattern: raw)
            if let app = Call.owner(pid: pid, bundleId: bundleId(p), path: path(pid), responsible: responsible(pid), apps: apps), !out.contains(app) { out.append(app) }
        }
        return out
    }

    @available(macOS 14.2, *)
    static func processes() -> [AudioObjectID] {
        var address = at(kAudioHardwarePropertyProcessObjectList), size: UInt32 = 0
        let system = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
        var found = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &found) == noErr else { return [] }
        return Array(found.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }

    static func at(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    }
    private static func number(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var address = at(selector), value: UInt32 = 0, size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr ? value : nil
    }
    @available(macOS 14.2, *)
    private static func bundleId(_ object: AudioObjectID) -> String? {
        var address = at(kAudioProcessPropertyBundleID), value: Unmanaged<CFString>?, size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr else { return nil }
        return (value?.takeRetainedValue() as String?).flatMap { $0.isEmpty ? nil : $0 }
    }
    private static func path(_ pid: pid_t) -> String? {
        var buffer = [CChar](repeating: 0, count: 4096)
        return proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
    }
    private typealias Responsible = @convention(c) (pid_t) -> pid_t
    private static let responsibleFor = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid").map { unsafeBitCast($0, to: Responsible.self) }
    private static func responsible(_ pid: pid_t) -> pid_t? { responsibleFor.map { $0(pid) }.flatMap { $0 > 0 ? $0 : nil } }
}

final class MicListener: @unchecked Sendable {
    private let changed: @Sendable ([Call.App]) -> Void
    private let queue = DispatchQueue(label: "piglet.mic-listener", qos: .utility)
    private var blocks: [AudioObjectID: AudioObjectPropertyListenerBlock] = [:]

    init(changed: @escaping @Sendable ([Call.App]) -> Void) {
        self.changed = changed
        guard #available(macOS 14.2, *) else { return }
        var list = AudioUse.at(kAudioHardwarePropertyProcessObjectList)
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &list, queue) { [weak self] _, _ in self?.follow(); self?.look() }
        queue.async { self.follow() }
        recheck()
    }

    func recheck() { queue.async { self.look() } }
    private func look() { changed(AudioUse.now(.input)) }

    @available(macOS 14.2, *)
    private func follow() {
        let now = Set(AudioUse.processes())
        var running = AudioUse.at(kAudioProcessPropertyIsRunningInput)
        for (id, block) in blocks where !now.contains(id) { AudioObjectRemovePropertyListenerBlock(id, &running, queue, block); blocks[id] = nil }
        for id in now where blocks[id] == nil {
            let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in self?.look() }
            if AudioObjectAddPropertyListenerBlock(id, &running, queue, block) == noErr { blocks[id] = block }
        }
    }
}
