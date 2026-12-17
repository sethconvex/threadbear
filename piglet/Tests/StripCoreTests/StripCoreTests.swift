import AVFoundation
import XCTest
@testable import StripCore

final class StripCoreTests: XCTestCase {
    private func row(_ extra: [String: Any]) -> ThreadRow {
        ThreadRow(["id": "t", "title": "T"].merging(extra) { $1 })!
    }

    func testWhatNeedsYou() {
        for s in ["card", "review", "needsYou", "limit"] { XCTAssertTrue(row(["waitState": s]).wantsYou(), s) }
        for s in ["working", "job", "done", "hibernating", "landing", "archived"] { XCTAssertFalse(row(["waitState": s, "needsYou": true]).wantsYou(), s) }
        XCTAssertFalse(row(["waitState": "needsYou", "archivedAt": "2026-12-16T00:00:00Z"]).wantsYou())
        XCTAssertTrue(row(["status": "waiting"]).wantsYou())
        XCTAssertFalse(row(["status": "running", "needsYou": true]).wantsYou())
        XCTAssertFalse(row(["status": "idle", "needsYou": true, "snoozedUntil": "2999-01-01T00:00:00.000Z"]).wantsYou())
    }

    func testNeverTalksToAThreadStoppedOnACard() {
        let r = row(["status": "waiting", "asksSeq": 4])
        XCTAssertFalse(r.canTalk)
        XCTAssertEqual(Answer(row: row(["status": "idle", "asksSeq": 4]), words: "yes").check(against: r), .onCard)
    }

    func testAnAnswerToAnOldQuestionIsCaught() {
        let a = Answer(row: row(["status": "idle", "needs": "you", "asksSeq": 4, "asks": [["action": "Ship it?", "options": ["Yes", "No"]]]]), words: "Yes")
        XCTAssertEqual(a.check(against: row(["status": "idle", "asksSeq": 4])), .ok)
        XCTAssertEqual(a.check(against: row(["status": "idle", "asksSeq": 9])), .movedOn)
        XCTAssertEqual(a.check(against: row(["status": "running"])), .movedOn)
        XCTAssertEqual(a.check(against: nil), .movedOn)
        XCTAssertEqual(a.params["text"] as? String, "Ship it?\nYes")
        XCTAssertEqual(a.params["answers"] as? [[String: String]], [["action": "Ship it?", "answer": "Yes"]])
    }

    func testSeveralQuestionsHaveNoOneTapAnswer() {
        let r = row(["status": "idle", "needs": "you", "asks": [["action": "A?", "options": ["Yes", "No"]], ["action": "B?", "options": ["Yes", "No"]]]])
        XCTAssertEqual(r.tapOptions, [])
        XCTAssertNil(Answer(row: r, words: "yes to both").ask)
        let both = Answer(row: r, picks: [1: "No", 0: "Yes"], extra: "and hurry").params
        XCTAssertEqual(both["text"] as? String, "1. A?\n   Yes\n\n2. B?\n   No\n\nand hurry")
        XCTAssertEqual(both["answers"] as? [[String: String]], [["action": "A?", "answer": "Yes"], ["action": "B?", "answer": "No"]])
        XCTAssertEqual(Answer(row: r, picks: [1: "No"]).params["text"] as? String, "2. B?\n   No")
    }

    func testRowsHoldStillUnderThePointer() {
        let a = ThreadRow(id: "a", title: "a"), b = ThreadRow(id: "b", title: "b"), c = ThreadRow(id: "c", title: "c")
        XCTAssertEqual(Order.merge(shown: [a, b], target: [c, b, a], hold: true).map(\.id), ["a", "b", "c"])
        XCTAssertEqual(Order.merge(shown: [a, b], target: [c, b], hold: true).map(\.id), ["b", "c"])
        XCTAssertEqual(Order.merge(shown: [a, b], target: [c, b, a], hold: false).map(\.id), ["c", "b", "a"])
    }

    func testMeetings() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let m = { (mins: Double) in Meeting(id: "\(mins)", title: "x", start: now.addingTimeInterval(mins * 60), end: now.addingTimeInterval((mins + 45) * 60), link: URL(string: "https://meet.google.com/abc-defg-hij")) }
        XCTAssertTrue(m(5).canJoin(now: now)); XCTAssertFalse(m(6).canJoin(now: now))
        XCTAssertTrue(m(-14).canJoin(now: now)); XCTAssertFalse(m(-15).canJoin(now: now))
        XCTAssertEqual(Meeting.today([m(60), m(-31), m(-1)], now: now, dayEnd: .distantFuture).map(\.id), ["-1.0", "60.0"])
        XCTAssertEqual(Meeting.away(-60), "started 1 min ago"); XCTAssertEqual(Meeting.away(125 * 60), "in 2h 5m"); XCTAssertEqual(Meeting.away(0), "now")
    }

    func testJoinLinks() {
        let z = Meeting(id: "z", title: "", start: .now, end: .now, link: Meeting.link(in: "Join: https://us02web.zoom.us/j/12345678901?pwd=abc and more"))
        XCTAssertEqual(z.joinURL(hasZoom: true)?.absoluteString, "zoommtg://zoom.us/join?action=join&confno=12345678901&pwd=abc")
        XCTAssertEqual(z.joinURL(hasZoom: false)?.host, "us02web.zoom.us")
        let g = Meeting(id: "g", title: "", start: .now, end: .now, link: URL(string: "https://meet.google.com/abc"), account: "a@b.co")
        XCTAssertEqual(g.joinURL(hasZoom: true)?.absoluteString, "https://meet.google.com/abc?authuser=a@b.co")
        XCTAssertNil(Meeting.link(in: "https://evilzoom.us/j/12345678901"))
    }

    private func fakePort() throws -> Int {
        guard let p = ProcessInfo.processInfo.environment["FAKE_RUNNER_PORT"].flatMap(Int.init) else { throw XCTSkip("start Tests/fake-runner/server.mjs and set FAKE_RUNNER_PORT") }
        return p
    }

    @MainActor
    func testSignsInListsAndAnswers() async throws {
        let client = RunnerClient(port: try fakePort()) { "made-up-test-key" }
        var updated: [ThreadRow] = []
        client.onNotification = { if $0 == "thread.updated", let t = $1["thread"], let r = ThreadRow(t) { updated.append(r) } }
        client.start()
        for _ in 0..<50 where client.state != .connected { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertEqual(client.state, .connected)
        let rows = (try await client.call("threads.list")["threads"] as? [Any] ?? []).compactMap(ThreadRow.init)
        let pick = try XCTUnwrap(rows.first)
        XCTAssertTrue(pick.wantsYou())
        try await client.call("threads.send", Answer(row: pick, words: pick.tapOptions[0]).params)
        for _ in 0..<30 where updated.isEmpty { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertEqual(updated.last?.wantsYou(), false)
        do { try await client.call("threads.send", ["threadId": "nope", "text": "x"]); XCTFail("should refuse") } catch {
            XCTAssertEqual(error as? RunnerError, .refused("No such thread"))
        }
        client.stop()
    }

    @MainActor
    func testTheWrongKeyNeverConnects() async throws {
        let client = RunnerClient(port: try fakePort()) { "wrong" }
        client.start()
        try await Task.sleep(for: .seconds(1))
        XCTAssertNotEqual(client.state, .connected)
        client.stop()
    }

    @MainActor
    func testTriesAgainAfterARunnerThatStalls() async throws {
        let client = RunnerClient(port: try fakePort() + 1, patience: 1) { "made-up-test-key" }
        client.start()
        defer { client.stop() }
        for _ in 0..<50 { if case .down = client.state { break }; try await Task.sleep(for: .milliseconds(50)) }
        do { try await client.call("threads.list"); XCTFail("the stalled server has no answers") } catch { XCTAssertEqual(error as? RunnerError, .noAnswer) }
        XCTAssertEqual(client.state, .connected)
    }

    private func approval(_ name: String, _ input: [String: Any], options: [String] = ["allow", "deny"]) throws -> Approval {
        let card = try XCTUnwrap(Card(event: ["type": "approval.requested", "approvalId": "a", "name": name, "title": "t", "input": input, "options": options]))
        guard case .approval(let a) = card.kind else { XCTFail("not an approval"); throw XCTSkip() }
        return a
    }

    func testACardShowsEveryArgument() throws {
        let edit = try approval("Edit", ["file_path": "/a/b.ts", "old_string": "x", "new_string": "y\n", "replace_all": true])
        XCTAssertEqual(edit.title, "Edit b.ts?")
        XCTAssertEqual(edit.lines.map(\.text), ["/a/b.ts", "- x", "+ y", "+ ", "replace_all: true"])
        let run = try approval("Bash", ["command": "ls", "description": "List files", "timeout": 5])
        XCTAssertEqual(run.lines.map(\.text), ["ls", "description: List files", "timeout: 5"])
        XCTAssertEqual(try approval("mcp__github__merge_pull", ["path": "/x", "n": 1]).lines.map(\.text), ["n: 1", "path: /x"])
    }

    func testHiddenCharactersAreNamed() throws {
        XCTAssertEqual(try approval("Bash", ["command": "ls\u{202E}x\u{2028}rm\u{00A0}\ta  "]).lines.map(\.text), ["ls⟨U+202E⟩x⟨U+2028⟩rm⟨U+00A0⟩⇥   a··"])
        XCTAssertEqual(Shown.exactly("a\r\nb"), "a⟨U+000D⟩\nb")
    }

    func testLongCardsFold() throws {
        XCTAssertFalse(try approval("Bash", ["command": "ls"]).folds)
        let long = try approval("Bash", ["command": (1...20).map(String.init).joined(separator: "\n")])
        XCTAssertTrue(long.folds); XCTAssertFalse(long.tooLong)
        XCTAssertEqual(long.folded.count, Approval.foldedRows)
        XCTAssertTrue(try approval("Bash", ["command": String(repeating: "x", count: 3000)]).tooLong)
    }

    func testPlansSecretsAndStartsOpenInThreadbear() {
        for e in [["type": "approval.requested", "approvalId": "a", "name": "ExitPlanMode"], ["type": "approval.requested", "approvalId": "a", "name": "threadbear.start_thread"], ["type": "secret.requested", "approvalId": "a", "label": "Key"]] {
            guard case .elsewhere = Card(event: e)?.kind else { return XCTFail("\(e)") }
        }
    }

    @MainActor
    func testAnswersCardsOneAfterAnother() async throws {
        let client = RunnerClient(port: try fakePort()) { "made-up-test-key" }
        client.start()
        defer { client.stop() }
        for _ in 0..<50 where client.state != .connected { try await Task.sleep(for: .milliseconds(100)) }
        func more(_ log: inout CardLog) async throws {
            log.take(try await client.call("threads.events", ["threadId": "t2", "afterSeq": log.lastSeq])["events"] as? [[String: Any]] ?? [])
        }
        var log = CardLog()
        try await more(&log)
        XCTAssertEqual(log.open.map(\.id), ["a1", "q1"])
        try await client.call("approvals.respond", CardReply(threadId: "t2", cardId: "a1", decision: "allow", words: "Allow").params)
        try await more(&log)
        XCTAssertEqual(log.open.map(\.id), ["q1"])
        guard case .questions(let q) = log.open[0].kind else { return XCTFail("not a question") }
        let reply = CardReply(threadId: "t2", cardId: "q1", questions: q, picks: [0: ["Right"]])
        XCTAssertEqual(reply.params["answers"] as? [String: String], ["Which one?": "Right"])
        try await client.call("approvals.respond", reply.params)
        try await more(&log)
        XCTAssertEqual(log.open, [])
        do { try await client.call("approvals.respond", reply.params); XCTFail("should refuse") } catch {}
    }

    @MainActor
    func testStartsAThread() async throws {
        let client = RunnerClient(port: try fakePort()) { "made-up-test-key" }
        client.start()
        defer { client.stop() }
        for _ in 0..<50 where client.state != .connected { try await Task.sleep(for: .milliseconds(100)) }
        let made = try await client.call("threads.create", ["text": "Fix the uploader"])["thread"] as? [String: Any]
        XCTAssertEqual(made?["id"] as? String, "t3")
    }

    func testAnAskKeepsItsLinksAndNotes() throws {
        let row = try XCTUnwrap(ThreadRow(["id": "t", "asks": [["action": "See them?", "options": ["Yes", "No"], "optionNotes": ["Finishes it", ""],
            "links": [["title": "Logs", "url": "https://vercel.com/x"], ["title": "", "url": "https://x.y"]]]]]))
        let ask = row.asks[0]
        XCTAssertEqual(ask.note(0), "Finishes it"); XCTAssertNil(ask.note(1)); XCTAssertNil(ask.note(2))
        XCTAssertEqual(ask.links, [AskLink(title: "Logs", url: "https://vercel.com/x")])
    }

    func testWhereALinkGoes() {
        func goes(_ s: String) -> AskLink.Goes { AskLink(title: "x", url: s).goes }
        XCTAssertEqual(goes("https://vercel.com/a?b=c"), .web(URL(string: "https://vercel.com/a?b=c")!))
        XCTAssertEqual(goes("thread:abc"), .thread("abc"))
        XCTAssertEqual(goes("/tmp/a b.png"), .file(URL(fileURLWithPath: "/tmp/a b.png")))
        for odd in ["review:1", "file:///x.app", "javascript:1", "ssh://x", "https:"] { XCTAssertEqual(goes(odd), .threadbear, odd) }
    }

    func testFinishedThreadsComeAfterOnesThatNeedYou() throws {
        func row(_ id: String, _ more: [String: Any]) throws -> ThreadRow { try XCTUnwrap(ThreadRow(["id": id, "status": "idle", "waitState": "needsYou", "needsYou": true].merging(more) { $1 })) }
        let done = try row("a", ["needs": "nothing", "lastActivityAt": "9"]), asks = try row("b", ["needs": "you", "lastActivityAt": "1"]), broke = try row("c", ["status": "error", "lastActivityAt": "0"])
        XCTAssertEqual(done.kind, .finished); XCTAssertEqual(asks.kind, .plain); XCTAssertEqual(broke.kind, .plain)
        XCTAssertEqual([done, broke, asks].sorted(by: ThreadRow.inOrder).map(\.id), ["b", "c", "a"])
        XCTAssertFalse(try row("d", ["waitState": "done", "needsYou": false]).wantsYou())
    }

    func testReadsTheLastTurnsReply() throws {
        func said(_ text: String, _ turn: String, _ more: [String: Any] = [:]) -> [String: Any] { ["type": "assistant.text", "text": text, "turnId": turn].merging(more) { $1 } }
        let end: [String: Any] = ["type": "turn.completed", "turnId": "2", "next": ["Go on"]]
        let r = try XCTUnwrap(Reply(events: [said("old", "1", ["final": true]), said("thinking", "2"), said("answer", "2", ["final": true]), said("sum", "2", ["summary": true, "givesWay": true]), end]))
        XCTAssertEqual(r.blocks.map(\.text), ["answer"]); XCTAssertEqual(r.next, ["Go on"])
        XCTAssertEqual(Reply(events: [said("words", "2"), said("sum", "2", ["summary": true, "givesWay": true]), end])?.blocks.map(\.text), ["words"])
        XCTAssertNil(Reply(events: [end]))
    }

    func testReplyMarkdown() {
        let b = Reply.parse("# Top\n\nOne\ntwo\n\n- a\n  more\n2. b\n\n```sh\nls\n\nrm\n```\n| x | y |\n|---|---|\n![Shot](/a.png)\n```html\n<p>\n```")
        XCTAssertEqual(b.map(\.text), ["Top", "One two", "a more", "b", "ls\n\nrm", "x · y", "Shot", "(A drawing: open the thread to see it.)"])
        XCTAssertEqual(b[3].look, .bullet("2."))
    }

    @MainActor
    func testMarksAReplyRead() async throws {
        let client = RunnerClient(port: try fakePort()) { "made-up-test-key" }
        var last: ThreadRow?
        client.onNotification = { if $0 == "thread.updated", let t = $1["thread"] { last = ThreadRow(t) } }
        client.start()
        defer { client.stop() }
        for _ in 0..<50 where client.state != .connected { try await Task.sleep(for: .milliseconds(100)) }
        let events = try await client.call("threads.events", ["threadId": "t4", "limit": 300])["events"] as? [[String: Any]] ?? []
        XCTAssertEqual(Reply(events: events)?.blocks.map(\.text), ["All **tidy**."])
        try await client.call("threads.markSeen", ["threadId": "t4", "seq": 9])
        for _ in 0..<30 where last == nil { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertEqual(last?.wantsYou(), false)
    }

    func testPicturesInAReply() {
        let blocks = Reply.parse("Here it is.\n\n![Before](/tmp/a.png) ![After](</tmp/b c.jpg>)\n\n![Run it](/tmp/page.html)\n![Far](https://example.com/x.png)\n![Enc](file:///tmp/d%20e.png)")
        XCTAssertEqual(blocks.map(\.look), [.text, .picture(path: "/tmp/a.png"), .picture(path: "/tmp/b c.jpg"), .text, .text, .picture(path: "/tmp/d e.png")])
        XCTAssertEqual(blocks[3].text, "(A picture: Run it.)")
        let reply = Reply(events: [["type": "assistant.text", "text": "Done.\n\n![One](/tmp/a.png)\n\n![Two](/tmp/b.png)\n\nMore."]])!
        XCTAssertEqual(reply.shown(open: false).count, 2)
        XCTAssertTrue(reply.folds)
        XCTAssertEqual(reply.shown(open: true).count, 4)
        XCTAssertFalse(reply.isTooLong)
    }

    func testPicksTheChromeProfile() {
        let state = #"{"profile":{"info_cache":{"Default":{"user_name":"me@home.example"},"Profile 1":{"user_name":"Me@Work.example"},"Profile 2":{"user_name":""},"../x":{"user_name":"a@b.example"}}}}"#
        let all = Chrome.profiles(localState: Data(state.utf8))
        XCTAssertEqual(all.map(\.folder), ["Default", "Profile 1"])
        XCTAssertEqual(Chrome.profile(for: "ME@work.example", in: all)?.folder, "Profile 1")
        XCTAssertEqual(Chrome.profile(for: "team@work.example", in: all)?.folder, "Profile 1")
        XCTAssertNil(Chrome.profile(for: "team@elsewhere.example", in: all))
        XCTAssertNil(Chrome.profile(for: "team@work.example", in: all + [.init(folder: "Profile 3", account: "other@work.example")]))
        XCTAssertEqual(Chrome.profiles(localState: Data("{".utf8)), [])
    }

    func testWhatIsACall() {
        XCTAssertEqual(Call.service(URL(string: "https://meet.google.com/abc-defg-hij?authuser=0")!), "Google Meet")
        XCTAssertNil(Call.service(URL(string: "https://meet.google.com/landing")!))
        XCTAssertEqual(Call.service(URL(string: "https://us02web.zoom.us/wc/123/join")!), "Zoom")
        XCTAssertNil(Call.service(URL(string: "https://notzoom.us/j/123")!))
        let apps = [Call.App(pid: 5, bundleId: "com.google.Chrome", path: "/Applications/Google Chrome.app"), Call.App(pid: 6, bundleId: "com.google.Chrome.beta", path: nil)]
        XCTAssertEqual(Call.owner(pid: 9, bundleId: "com.google.Chrome.helper", path: nil, responsible: nil, apps: apps)?.pid, 5)
        XCTAssertEqual(Call.owner(pid: 9, bundleId: "com.google.Chrome.beta.helper", path: nil, responsible: nil, apps: apps)?.pid, 6)
        XCTAssertEqual(Call.owner(pid: 9, bundleId: nil, path: nil, responsible: 5, apps: apps)?.pid, 5)
        XCTAssertNil(Call.owner(pid: 9, bundleId: "org.other", path: nil, responsible: nil, apps: apps))
    }

    func testTranscript() {
        let began = Date(timeIntervalSince1970: 0)
        var t = Transcript(call: Call(pid: 1, bundleId: "us.zoom.xos", app: "Zoom", since: began), began: began)
        XCTAssertFalse(Transcript.hasWords(t.text()))
        t.add([.init(start: 0, length: 0.4, text: "I"), .init(start: 0.5, length: 0.4, text: "will"), .init(start: 1, length: 0.3, text: "fix it"), .init(start: 1.3, length: 0, text: "."), .init(start: 9, length: 1, text: "Today.")], from: began.addingTimeInterval(30), .me)
        t.add([.init(start: 0, length: 3, text: "Can you fix the login page today please")], from: began.addingTimeInterval(20), .them)
        t.add([.init(start: 0, length: 3, text: "can you fix the login page today please")], from: began.addingTimeInterval(21), .me)
        t.missing = ["half a minute"]
        XCTAssertEqual(t.text(timeZone: TimeZone(identifier: "UTC")!), "Zoom call\nZoom, Thursday 1 January 1970, 00:00\nMissing: half a minute\n\n[00:00:20] Them: Can you fix the login page today please\n[00:00:30] Me: I will fix it.\n[00:00:39] Me: Today.\n")
        XCTAssertTrue(Transcript.hasWords(t.text()))
        XCTAssertEqual(Transcript.title(of: t.text()), "Zoom call")
    }

    func testTheRestOfTheInbox() throws {
        func row(_ id: String, _ more: [String: Any]) throws -> ThreadRow { try XCTUnwrap(ThreadRow(["id": id, "title": "T", "status": "idle", "waitState": "done", "needs": "nothing", "lastSeq": 9].merging(more) { $1 })) }
        let news = try row("n", ["lastSeenSeq": 4, "preview": "The uploader works again", "lastActivityAt": "1"])
        let read = try row("r", ["lastSeenSeq": 9, "preview": "Old", "lastActivityAt": "9"])
        XCTAssertTrue(news.hasNews); XCTAssertFalse(news.isQuiet); XCTAssertEqual(news.news, "The uploader works again")
        XCTAssertTrue(read.isQuiet); XCTAssertNil(read.news); XCTAssertEqual(read.kind, .finished)
        XCTAssertNil(try row("c", ["lastSeenSeq": 4, "preview": "Cut in the mid…"]).news)
        XCTAssertFalse(try row("a", ["lastSeenSeq": 4, "archivedAt": "2026-12-16T00:00:00Z"]).inInbox)
        XCTAssertFalse(try row("w", ["waitState": "working", "lastSeenSeq": 4]).inInbox)
        XCTAssertEqual([read, news].sorted(by: ThreadRow.inOrder).map(\.id), ["n", "r"])
    }

    func testEachQuestionKeepsItsAnswer() {
        func ask(_ seq: Int, _ text: String, _ more: [String: Any] = [:]) -> [String: Any] { ["type": "user.message", "seq": seq, "text": text].merging(more) { $1 } }
        func said(_ seq: Int, _ text: String) -> [[String: Any]] { [["type": "assistant.text", "turnId": "\(seq)", "text": text, "final": true], ["type": "turn.completed", "seq": seq, "turnId": "\(seq)"]] }
        let failed: [String: Any] = ["type": "turn.completed", "seq": 5, "turnId": "x", "outcome": "failed"]
        let log = [ask(1, "old", ["turnId": "2"])] + said(2, "Old.") + [ask(3, "one [Picture 1]", ["turnId": "x"]), ask(4, "two", ["turnId": "8"]), ["type": "assistant.text", "turnId": "x", "text": "You’ve hit your limit"], failed, ask(6, "Carry on", ["origin": "runner"])] + said(8, "Both done. More.") + said(10, "Landed.")
        let all = Exchange.waiting(in: log, seenSeq: 10)
        XCTAssertEqual(all.map(\.asked), [["one", "two"], []])
        XCTAssertEqual(all.map(\.gist), ["Both done. More.", "Landed."])
        XCTAssertEqual(Exchange.waiting(in: log, seenSeq: 0).count, 3)
        let queued = [ask(1, "a", ["turnId": "4"]), ask(2, "b", ["turnId": "6"]), ask(3, "c", ["turnId": "8"])] + said(4, "A.") + said(6, "B.") + said(8, "C.")
        XCTAssertEqual(Exchange.waiting(in: queued, seenSeq: 8).map { $0.asked + [$0.gist] }, [["a", "A."], ["b", "B."], ["c", "C."]])
        XCTAssertEqual(Exchange.waiting(in: log + [ask(11, "next")], seenSeq: 10).map(\.gist), ["Landed."])
        XCTAssertEqual(Exchange.waiting(in: log + [ask(11, "next")], seenSeq: 2).map(\.gist), ["Both done. More.", "Landed."])
    }

    func testAQuotedAnswerGoesUnderItsMessage() {
        func split(_ text: String, _ asked: [String]) -> [[String]] { Exchange.split(Reply(text: text), asked: asked, seq: 1).map { $0.asked + [$0.reply.text] } }
        let asked = ["Is it done?", "ship it", "to both stores", "what broke?"]
        XCTAssertEqual(split("> Is it done?\nYes.\n\n> ship it\n> to both stores\n\nShipped.\n```\n> ship it\n```\n> somebody else\nsaid so", asked),
                       [["what broke?", "No separate answer to this."], ["Is it done?", "Yes."], ["ship it", "to both stores", "Shipped.\n```\n> ship it\n```\n> somebody else\nsaid so"]])
        XCTAssertEqual(split("All done.", asked), [asked + ["All done."]])
        XCTAssertEqual(split("> Is it done?\nYes.", ["Is it done?"]), [["Is it done?", "> Is it done?\nYes."]])
        let e: [String: Any] = ["type": "user.message", "seq": 1, "turnId": "a", "text": "1. Ship?\n   Yes\n\nand why?", "answers": [["action": "Ship?", "answer": "Yes"]]]
        let end: [[String: Any]] = [["type": "assistant.text", "turnId": "a", "text": "Because.", "final": true], ["type": "turn.completed", "seq": 2, "turnId": "a"]]
        XCTAssertEqual(Exchange.waiting(in: [e] + end, seenSeq: 0).map(\.asked), [["and why?"]])
    }

    func testPullRequests() throws {
        let all = PullRequest.list(["requests": [["url": "https://github.com/a/b/pull/1", "repo": "b", "title": "One", "author": "ann", "requestedAt": "2026-01-01T00:00:00Z"],
                                                 ["url": "https://github.com/a/b/pull/2", "repo": "b", "draft": true], ["url": "file:///x", "repo": "b"]],
                                    "reviewed": [["url": "https://github.com/a/b/pull/3", "repo": "b", "title": "", "verdict": "changes", "by": ["bo", "cy"], "reviewedAt": "2026-02-01T00:00:00Z"]]])
        XCTAssertEqual(all.map(\.verdict), ["Changes asked for by bo, cy", "ann wants your review"])
        XCTAssertEqual(all.map(\.title), ["A pull request in b", "One"])
        func aside(_ kept: [String: Any], _ own: [String: String] = [:]) throws -> Bool {
            all[1].isAside(own, appSettings: try JSONSerialization.data(withJSONObject: ["reviewHidden": [all[1].id: kept]]), now: Date(timeIntervalSince1970: 100))
        }
        XCTAssertTrue(try aside(["stamp": "2026-01-01T00:00:00Z", "untilMs": NSNull()]))
        XCTAssertFalse(try aside(["stamp": "2025-01-01T00:00:00Z", "untilMs": NSNull()]))
        XCTAssertTrue(try aside(["stamp": "x", "untilMs": 100_001])); XCTAssertFalse(try aside(["stamp": "x", "untilMs": 99_999]))
        XCTAssertTrue(all[1].isAside([all[1].id: all[1].stamp], appSettings: nil, now: Date()))
    }

    func testDictationKeepsWhatCameBeforeAPause() async throws {
        guard #available(macOS 26.0, *), await Dictation.prepare() else { throw XCTSkip("no speech model on this Mac") }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).aiff")
        defer { try? FileManager.default.removeItem(at: url) }
        let say = try Process.run(URL(fileURLWithPath: "/usr/bin/say"), arguments: ["-o", url.path, "Write a brief note for the team. [[slnc 3500]] But don't send it yet. [[slnc 2500]] Ask me first."])
        say.waitUntilExit()
        let file = try AVAudioFile(forReading: url)
        let shown = Heard()
        let d = Dictation { shown.add($0) }
        while file.framePosition < file.length {
            let b = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 1024))
            try file.read(into: b)
            d.hear(b)
        }
        let words = await d.finish()
        for part in ["brief note for the team", "send it yet", "Ask me first"] {
            XCTAssertEqual(words.components(separatedBy: part).count, 2, words)
            XCTAssertTrue(shown.all.allSatisfy { $0.components(separatedBy: part).count <= 2 }, "\(shown.all)")
        }
        XCTAssertEqual(shown.all.last, words)
    }

    private final class Heard: @unchecked Sendable {
        private let lock = NSLock()
        private var said: [String] = []
        var all: [String] { lock.withLock { said } }
        func add(_ s: String) { lock.withLock { said.append(s) } }
    }

    func testFollowUpsReadAsTheAppWritesThem() throws {
        XCTAssertEqual(FollowUp.message(ticked: ["Fix the logo"]), "Fix the logo")
        XCTAssertEqual(FollowUp.message(ticked: ["A", "B"], explain: ["C"], extra: "and hurry"), "- A\n- B\n\nWhat do you mean by \"C\"? Please explain.\n\nand hurry")
        XCTAssertEqual(FollowUp.message(ticked: [], explain: ["A", "B"]), "What do you mean by these? Please explain.\n- A\n- B")
        XCTAssertEqual(FollowUp.undecided([], extra: "go"), "go")
        XCTAssertTrue(FollowUp.undecided(["Grid"]).hasSuffix("I haven’t decided that yet. Ask me again once you’ve explained."))
        let row = try XCTUnwrap(ThreadRow(["id": "t", "needs": "you", "waitState": "needsYou", "asksSeq": 3, "asks": [["action": "Which?", "options": ["Grid", "List"]]]]))
        XCTAssertNil(Answer(row: row, aside: FollowUp.undecided(["Grid"])).params["answers"])
        let reply = try XCTUnwrap(Reply(events: [["type": "assistant.text", "text": "Done."], ["type": "turn.completed", "next": ["A", "B"], "nextPick": "one", "nextSuggested": 1]]))
        XCTAssertTrue(reply.nextIsOne); XCTAssertEqual(reply.nextSuggested, 1)
    }
}
