# Piglet

A thread stops and asks which layout to land. Piglet, a small strip that floats over your other windows on the Mac, shows the question. Tap an answer, or hold the mic and say one, without opening Threadbear. Hover over the bear and hold the mic beside it to start a new thread with what you say, in Threadbear's default folder and model. Piglet also shows the day's next meeting, with a Join button when it starts.

Run `./update.sh`. It builds Piglet from the repo's main, puts it in `~/Applications` and opens it. It needs macOS 14, Xcode, and a Threadbear runner on the same Mac. It signs in with the runner's key, as the desktop app does. Speech is turned into text on the Mac, and calendar events stay there.

A thread that has finished, with a reply you haven't read, gets a blue row below the ones that need you. Click it to read the reply, tap one of the follow-ups it suggests, or hold the mic to write back. "Got it" marks it read, as opening it in Threadbear does.

An answer waits two seconds before it sends, with an Undo button. Later and Archive take effect at once. A message to a thread stopped on a permission card declines the card, so Piglet gives those threads no mic, only Open.

## Updates

Piglet looks at `piglet/` on the repo's local main once a minute. When the folder has changed, Piglet builds it in `~/Library/Caches/Piglet`, starts the new build with made-up threads to check it runs, and switches to it once you aren't using the strip. If the build fails, the running copy stays, and its right-click menu opens the log.

`./build.sh` makes a copy beside the code that never updates itself, for trying a change.

## Testing

Never test against the real runner. `--smoke` uses made-up threads, or the runner whose data folder `PIGLET_TEST_HOME` names:

```sh
home=$(mktemp -d)
node Tests/fake-runner/server.mjs 8899 "$home" &
FAKE_RUNNER_PORT=8899 swift test
PIGLET_TEST_HOME="$home" Piglet.app/Contents/MacOS/Piglet --smoke
```

`Piglet.app/Contents/MacOS/Piglet --pictures <folder>` draws each state of the strip to a PNG.
