package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject

/** A note's pill and box (the Mac's note_view.rs tests), the wait line's and a schedule's. */
class NotesTest {
    private fun row(json: String) = PhoneMessage.read(parseJson(json) as JsonObject)

    @Test fun readsTheRunnersCardAndKeepsTheRowWhenItsBad() {
        val m = row(
            """{"seq":4,"role":"note","text":"Hibernating until the \"Recording ready\" check fires, or 11:37 am at the latest.","at":"2026-12-18T01:02:00.000Z",
               "noteCard":{"kind":"hibernate","headline":"Hibernating","detail":"until 11:37 am or the recording check","later":"a field from a newer runner",
                 "facts":[{"label":"Waiting on","value":"Recording ready (every 5 min)"},{"label":"At the latest","value":"Fri 18 Dec, 11:37 am"},{"label":"No value"}]}}""",
        )
        val v = NoteView.of(m)
        assertEquals(NoteKind.HIBERNATE, v.kind)
        assertFalse(v.warning)
        assertEquals("Hibernating", v.headline)
        assertEquals("until 11:37 am or the recording check", v.detail)
        assertEquals(m.text, v.full)
        assertEquals(listOf("Waiting on", "At the latest"), v.facts.map { it.label }, "a fact with no value is left out")
        assertTrue(v.opens)

        val odd = row("""{"seq":5,"role":"note","text":"Woke.","at":"2026-12-18T01:02:00.000Z","noteCard":{"kind":"teleport","warning":true,"headline":"Woke"}}""")
        assertEquals(NoteKind.OTHER, odd.noteCard?.kind, "a kind this app doesn't know yet")
        assertTrue(NoteView.of(odd).warning)
        assertFalse(NoteView.of(odd).opens, "nothing more than the pill")

        val bad = row("""{"seq":6,"role":"note","text":"Saved.","at":"2026-12-18T01:02:00.000Z","noteCard":{"kind":"saved","facts":"not a list"}}""")
        assertNull(bad.noteCard, "no headline: read from the sentence instead")
        assertEquals("Saved", NoteView.of(bad).headline)
        val notObject = row("""{"seq":7,"role":"note","text":"Saved.","at":"2026-12-18T01:02:00.000Z","noteCard":"hibernate"}""")
        assertNull(notObject.noteCard)
    }

    @Test fun aNoteWithNoCardIsReadFromItsSentence() {
        val moved = NoteView.sentence("Moved to alex@example.org: alex@example.net hit its 5-hour limit, back at 11:30 am.")
        assertEquals(NoteKind.OTHER, moved.kind)
        assertEquals("Moved to alex@example.org", moved.headline)
        assertEquals("alex@example.net hit its 5-hour limit, back at 11:30 am", moved.detail)
        assertTrue(moved.opens, "the box has the whole sentence")

        val short = NoteView.sentence("Woke for mail.")
        assertEquals("Woke for mail", short.headline)
        assertNull(short.detail)
        assertEquals("Woke for mail.", short.full)
        assertFalse(short.opens, "the box would only add a full stop")

        val long = NoteView.sentence("Your stopped message and pictures are saved for your next message, so nothing is lost.")
        assertTrue(long.headline.endsWith("…"))
        assertTrue(long.headline.length <= NoteView.DETAIL_CHARS + 1)
        assertEquals("Your stopped message and pictures are saved for your…", long.headline)
        assertTrue(long.opens)

        val quoted = NoteView.sentence("Hibernating until \"Check: recording\" fires: or 11:37 am.")
        assertNull(quoted.detail, "a clause with a quote in it isn't a headline")
        assertEquals("Hibernating until \"Check: recording\" fires: or 11:37 am", quoted.headline)

        assertTrue(NoteView.sentence("Couldn't make a worktree for this thread: git said no.").warning)
        assertTrue(NoteView.sentence("Didn't run the hook \"x\".").warning)
        assertTrue(NoteView.sentence("Can't reach the API.").warning)
        assertTrue(NoteView.sentence("Won't carry on by itself.").warning)
        assertFalse(NoteView.sentence("Moved to Hibernating on Fri: nothing needs you.").warning)
    }

    @Test fun theWaitLineIsAClockPill() {
        val t0 = Instant.ofEpochSecond(0)
        val restart = TurnGap(1, t0, t0.plusSeconds(480), runnerWake = "The Threadbear app restarted onto f49286a47")
        val v = NoteView.gap(restart)
        assertEquals(NoteKind.LATER, v.kind)
        assertEquals("8 min later", v.headline)
        assertEquals("The Threadbear app restarted onto f49286a47", v.detail)
        assertFalse(v.opens)

        val one = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(360), listOf(WokeTask("agent", "Mine the repo"))))
        assertEquals("Mine the repo finished", one.detail)
        assertFalse(one.opens, "one thing, and it fits")

        val two = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(44), listOf(WokeTask("agent", "Mine the repo"), WokeTask("agent", "Check the docs\nand more"))))
        assertEquals("44s later", two.headline)
        assertEquals("Mine the repo and Check the docs", two.detail)
        assertTrue(two.opens)
        assertEquals(listOf(NoteFact("Sub-agent", "Mine the repo"), NoteFact("Sub-agent", "Check the docs")), two.facts)

        val long = "Run the whole test suite on the check host and report what failed"
        val cut = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(60), listOf(WokeTask("command", long))))
        assertTrue(cut.detail!!.endsWith("…"))
        assertTrue(cut.opens, "the cause didn't fit")
        assertEquals("Background job", cut.facts.single().label)

        val quiet = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(1)))
        assertEquals("Moments later", quiet.headline)
        assertNull(quiet.detail)
        assertFalse(quiet.opens)
    }

    @Test fun aSchedulesFoldedMessageIsACalendarPill() {
        val v = NoteView.schedule("Watch the docs PR until it merges or someone comments on it", "PR #65178 changed: OPEN")
        assertEquals(NoteKind.SCHEDULE, v.kind)
        assertEquals("Watch the docs PR until it merges…", v.headline)
        assertEquals("PR #65178 changed: OPEN", v.detail)
        assertFalse(v.opens, "the whole message opens, not a box")
        assertEquals("Untitled", NoteView.schedule(" ", "").headline)
        assertNull(NoteView.schedule("T", "").detail)
    }

    @Test fun thePillsTimeSaysTheDayOnlyWhenItIsntToday() {
        val zone = java.time.ZoneId.of("Asia/Singapore")
        val now = Instant.parse("2026-12-18T06:00:00Z") // Fri 2 pm there
        assertEquals("9:02 am", NoteTime.label(Instant.parse("2026-12-18T01:02:00Z"), now, zone))
        assertEquals("09:02", NoteTime.label(Instant.parse("2026-12-18T01:02:00Z"), now, zone, clock24 = true))
        assertEquals("12:30 pm", NoteTime.label(Instant.parse("2026-12-18T04:30:00Z"), now, zone))
        assertEquals("Thu 9:02 pm", NoteTime.label(Instant.parse("2026-12-17T13:02:00Z"), now, zone))
        assertEquals("2 Dec", NoteTime.label(Instant.parse("2026-12-02T01:00:00Z"), now, zone))
        assertEquals("2 Dec 2025", NoteTime.label(Instant.parse("2025-12-02T01:00:00Z"), now, zone))
    }
}
