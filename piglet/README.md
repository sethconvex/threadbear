# Piglet

A thread stops and asks which layout to land. Piglet, a small strip that floats over your other windows on the Mac, shows the question. Tap an answer, or hold the mic and say one, without opening Threadbear. Hover over the bear and hold the mic beside it to start a new thread with what you say, in Threadbear's default folder and model. Piglet also shows the day's next meeting, with a Join button when it starts.

Run `./update.sh`. It builds Piglet from the repo's main, puts it in `~/Applications` and opens it. It needs macOS 14, Xcode, and a Threadbear runner on the same Mac. It signs in with the runner's key, as the desktop app does. Speech is turned into text on the Mac, and calendar events stay there.

A thread that has finished with something you haven't read gets a blue row that says what came of it. Open it to see every answer since you last spoke, each under the message of yours it answers, so a later reply never buries an earlier one. When you send several messages while an agent works, Threadbear has it quote and answer each one, and Piglet pairs them up. A reply that doesn't is shown once, under all of them. A thread with several questions takes your pick for each, sent together; hold the mic to add words. Tick the follow-ups you want and send them together, or type under them or hold the mic to write back. Return sends, and Shift-Return starts a new line. The ? beside a follow-up or an answer asks the thread what it means. Asking about an answer leaves the question open.

Pictures in a finished reply show in the card. Click one to open it in Preview.

Music, and video in Chrome, Brave, Edge or Safari, pauses while you hold a mic and starts again when you let go. macOS asks once for each app. A browser also needs "Allow JavaScript from Apple Events" in its developer menu. Sound from a call is left alone.

Join opens a meeting in the Chrome profile signed in to that event's calendar account, when Chrome is your default browser.

Open the day with the arrow on the meeting row to see Decline beside each invitation. The organizer is told after two seconds, unless you press Undo. For a repeating meeting it declines that one only. macOS has no public way to answer an invitation, so Piglet sets the same value Calendar does; if a macOS update removes it, Decline opens the event in Calendar instead.

An answer waits two seconds before it sends, with an Undo button.

The next meeting's time sits in the top pill. Click it to open or put away the calendar row, which shows by itself from ten minutes before a meeting.

Press ✕ on a meeting you're not going to, and the next one takes its place. It stays in your calendar.

At rest Piglet is only the bear, with a count of the threads that need you or have an answer to read. A thread that starts needing you pops out beside it for a few seconds. If it asks you to choose, its choices are buttons right on that line. Point at a row to see which thread it's from. Click the bear for the list, and a row for its card, which grows down from that same line and takes the list's place. Click the bear again to put it all away. Right-click and choose Look, then Bubbles, to see every thread at once instead.

Once you leave a finished thread you opened, its answers count as read, in Threadbear too. Next time they're folded under "you've read", and only newer ones show.

Pull requests waiting for your review, and reviews of your own, sit behind one line in the list. They never count on the bear, and Set all aside clears them until there's a new request or review. One you archived in Threadbear stays away until you're asked again. Opening a row lets you start a thread that reviews it and posts nothing, or open it on GitHub.

Threadbear's runner opens Piglet when it starts, if it's in `~/Applications`. If you quit Piglet from its menu, it stays shut until you open it. Open it yourself the first time rather than from a thread: macOS passes a thread's environment on to the app, and Threadbear would then take your answers for that thread's.

The ✕ means "not now", and sends nothing to the thread. One that needs you goes away until 9:00am tomorrow, in Threadbear too; the note that says so has an Undo button. A finished one is marked read. One under Earlier leaves the list until it has something new.

"Earlier" holds the rest of the inbox: threads you have already read. Click one to read its last reply, or hold its mic to carry on with it.

A message to a thread stopped on a permission card declines the card, so Piglet gives those threads no mic, only Open.

## Calls

When Zoom, Slack, FaceTime, Teams, Webex or a meeting page in a browser starts using the microphone, Piglet offers to take notes. Nothing is recorded before you press "Take notes". The arrow on the card shrinks it to one line while it records. Then Piglet records your microphone and that app's sound in half-minute pieces, turns each into words on the Mac, and deletes the piece. Without the Screen Recording permission it hears only your side.

When the call ends, or you press Stop, Piglet starts a thread that reads the transcript, writes notes, and starts up to five threads for work you took on. The words on a call aren't all yours, so that thread runs on Auto, never Full access, and is told to check with you before anything other people would see. Transcripts stay in `~/Library/Application Support/Piglet/Calls` until you delete them.

Right-click Piglet to turn off the offer, or the pausing.

## Updates

Piglet looks at `piglet/` on the repo's local main once a minute. When the folder has changed, Piglet builds it in `~/Library/Caches/Piglet`, starts the new build with made-up threads to check it runs, and switches to it once you aren't using the strip. Replies you haven't sent and choices you've ticked come back after the switch. A call, a message on its way or something you can still undo holds it up, and the log says which. If the build fails, the running copy stays, and its right-click menu opens the log.

`./build.sh` makes a copy beside the code that never updates itself, for trying a change.

## Testing

Never test against the real runner. `--smoke` uses made-up threads, or the runner whose data folder `PIGLET_TEST_HOME` names:

```sh
home=$(mktemp -d)
node Tests/fake-runner/server.mjs 8899 "$home" &
FAKE_RUNNER_PORT=8899 swift test
PIGLET_TEST_HOME="$home" Piglet.app/Contents/MacOS/Piglet --smoke
```

`Piglet.app/Contents/MacOS/Piglet --hear <sound file>` prints the words a call's recording would give.

`Piglet.app/Contents/MacOS/Piglet --pictures <folder>` draws each state of the strip to a PNG.
