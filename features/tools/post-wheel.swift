// Posts mouse-wheel notches through the window server at a screen point, as a
// notched mouse wheel sends them (line units: no phase, no precise deltas).
// Moves the real pointer, so run it on Tinker Desk's desktop, never Mike's
// (AGENTS.md, "Tests that need the real screen").
//
// usage: post-wheel <x> <y> <notches> [cmd]
//   notches  positive scrolls up (away from you), negative down
//   cmd      hold Command for the notches
import CoreGraphics
import Foundation

let args = CommandLine.arguments
guard args.count >= 4, let x = Double(args[1]), let y = Double(args[2]), let notches = Int32(args[3]) else {
    FileHandle.standardError.write("usage: post-wheel <x> <y> <notches> [cmd]\n".data(using: .utf8)!)
    exit(2)
}
let cmd = args.count > 4 && args[4] == "cmd"
let p = CGPoint(x: x, y: y)
CGWarpMouseCursorPosition(p)
CGAssociateMouseAndMouseCursorPosition(1)
// A warp alone sends no move, and WebKit hit-tests the wheel where it last saw the pointer.
CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
usleep(300_000)
let step: Int32 = notches > 0 ? 1 : -1
for _ in 0..<abs(notches) {
    guard let e = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: step, wheel2: 0, wheel3: 0) else { exit(1) }
    e.location = p
    if cmd { e.flags = .maskCommand }
    e.post(tap: .cghidEventTap)
    usleep(60_000)
}
