import Foundation
import Testing
@testable import ThreadbearKit

/// Notes, wakes and a schedule's folded message as pills on a line, as the
/// Mac draws them (desktop/core/src/reducer/note_view.rs).
@Suite struct NotePillTests {
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    func note(_ text: String, card: NoteCard? = nil) -> PhoneMessage {
        PhoneMessage(seq: 5, role: .note, text: text, noteCard: card, at: t0)
    }

    @Test func aRunnersCardSaysWhatThePillShows() throws {
        let card = NoteCard(kind: "hibernate", headline: "Hibernating", detail: "until 11:37 am",
                            facts: [NoteFact(label: "At the latest", value: "Fri 18 Dec, 11:37 am"), NoteFact(label: "Empty", value: " ")])
        let pill = NotePill(note: note("Hibernating until 11:37 am.", card: card))
        #expect(pill.kind == .hibernate)
        #expect(!pill.warning)
        #expect(pill.headline == "Hibernating")
        #expect(pill.detail == "until 11:37 am")
        #expect(pill.facts == [NoteFact(label: "At the latest", value: "Fri 18 Dec, 11:37 am")])
        #expect(pill.opens)
        // A kind the phone doesn't know yet draws as other.
        #expect(NotePill(note: note("x", card: NoteCard(kind: "worktree", headline: "Worktree"))).kind == .other)
        #expect(NotePill(note: note("x", card: NoteCard(kind: "login", warning: true, headline: "Out of room"))).warning)
    }

    @Test func theCardDecodesWhenThereAndIsLeftOutWhenNot() throws {
        let json = #"{"seq": 5, "role": "note", "text": "Archived by Quiet inbox: nothing for you.", "at": 1800000000000,"#
            + #""noteCard": {"kind": "archive", "headline": "Archived by Quiet inbox", "detail": "nothing for you", "facts": [{"label": "Judged by", "value": "Opus"}]}}"#
        let message = try JSONDecoder().decode(PhoneMessage.self, from: Data(json.utf8))
        #expect(message.noteCard?.kind == "archive")
        #expect(message.noteCard?.facts?.first?.value == "Opus")
        // A card that doesn't parse leaves the row whole.
        let broken = #"{"seq": 5, "role": "note", "text": "Hi.", "at": 1800000000000, "noteCard": {"kind": 3}}"#
        let plain = try JSONDecoder().decode(PhoneMessage.self, from: Data(broken.utf8))
        #expect(plain.noteCard == nil)
        #expect(plain.text == "Hi.")
    }

    @Test func withoutACardTheSentenceGivesTheHeadline() {
        // A short first clause is the headline, the rest its detail.
        let moved = NotePill(note: note("Moved to claude-3: claude-1 hit its 5-hour limit, back at 6:10 pm."))
        #expect(moved.kind == .other)
        #expect(moved.headline == "Moved to claude-3")
        #expect(moved.detail == "claude-1 hit its 5-hour limit, back at 6:10 pm")
        #expect(moved.full == "Moved to claude-3: claude-1 hit its 5-hour limit, back at 6:10 pm.")
        #expect(moved.opens)
        // Short enough on its own: nothing more to open.
        let short = NotePill(note: note("Session restarted"))
        #expect(short.headline == "Session restarted")
        #expect(short.detail == nil)
        #expect(!short.opens)
        // Long, with no short clause: its first words, cut at a word.
        let long = NotePill(note: note("Something happened to this thread that nobody planned for and it took a while to sort out."))
        #expect(long.headline == "Something happened to this thread that nobody planned…")
        #expect(long.opens)
        // A quote in the first clause isn't a headline.
        #expect(NotePill(note: note("Ran \"npm ci\": done")).headline == "Ran \"npm ci\": done")
    }

    @Test func aNoteThatCouldntWarns() {
        for text in ["Couldn't resume the earlier session.", "Didn't run the worktree's setup (npm ci): its patch changed.",
                     "Can't reach the runner.", "Won't wake: the schedule was deleted."] {
            #expect(NotePill(note: note(text)).warning, "\(text)")
        }
        #expect(!NotePill(note: note("Woke at 9:00.")).warning)
    }

    @Test func aWaitIsAClockPill() {
        let one = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(360), wokeBy: [WokeTask(kind: "agent", description: "Mine the repo")])
        let pill = NotePill(gap: one)
        #expect(pill.kind == .later)
        #expect(pill.headline == "6 min later")
        #expect(pill.detail == "Mine the repo finished")
        #expect(!pill.opens)

        let two = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(44), wokeBy: [
            WokeTask(kind: "agent", description: "Mine the repo"),
            WokeTask(kind: "shell", description: "npm test\nand more"),
        ])
        let both = NotePill(gap: two)
        #expect(both.headline == "44s later")
        #expect(both.opens)
        #expect(both.facts == [NoteFact(label: "Sub-agent", value: "Mine the repo"), NoteFact(label: "Background job", value: "npm test")])

        // A cause cut short opens to show it whole.
        let long = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(60), wokeBy: [WokeTask(kind: "shell", description: "git commit -m \"Fix the thing\"\n\nWith a body")])
        #expect(NotePill(gap: long).opens)

        // The runner's own reason: never opens.
        let runner = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(480), wokeBy: two.wokeBy, runnerWake: "Codex answered")
        let woke = NotePill(gap: runner)
        #expect(woke.headline == "8 min later")
        #expect(woke.detail == "Codex answered")
        #expect(!woke.opens)
    }

    @Test func aSchedulesFoldedMessageIsACalendarPill() {
        let pill = NotePill(schedule: "Watch the docs PR for changes to the review state", gist: "PR #65178 changed: OPEN")
        #expect(pill.kind == .schedule)
        #expect(pill.headline == "Watch the docs PR for changes to…")
        #expect(pill.detail == "PR #65178 changed: OPEN")
        #expect(!pill.opens)
        #expect(NotePill(schedule: " ", gist: "x").headline == "Untitled")
    }

    @Test func thePillsTimeIsShortForToday() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        let locale = Locale(identifier: "en_GB")
        let now = t0
        #expect(NotePill.time(now.addingTimeInterval(-60), now: now, calendar: calendar, locale: locale).contains(":"))
        let lastWeek = NotePill.time(now.addingTimeInterval(-3 * 86400), now: now, calendar: calendar, locale: locale)
        #expect(lastWeek.contains(":") && lastWeek.count > 6)
        let longAgo = NotePill.time(now.addingTimeInterval(-30 * 86400), now: now, calendar: calendar, locale: locale)
        #expect(!longAgo.contains(":"))
    }
}
