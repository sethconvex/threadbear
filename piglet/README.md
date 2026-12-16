# Piglet

A thread stops and asks which layout to land. Piglet, a small strip that floats over your other windows on the Mac, shows the question. Tap an answer, or hold the mic and say one, without opening Threadbear. Piglet also shows the day's next meeting, with a Join button when it starts.

Run `./build.sh`, then open `Piglet.app`. It needs macOS 14, Xcode, and a Threadbear runner on the same Mac. It signs in with the runner's key, as the desktop app does. Speech is turned into text on the Mac, and calendar events stay there.

An answer waits two seconds before it sends, with an Undo button. Later and Archive take effect at once. A message to a thread stopped on a permission card declines the card, so Piglet gives those threads no mic, only Open.

## Testing

Never test against the real runner. `--smoke` uses made-up threads, or the runner whose data folder `PIGLET_TEST_HOME` names:

```sh
home=$(mktemp -d)
node Tests/fake-runner/server.mjs 8899 "$home" &
FAKE_RUNNER_PORT=8899 swift test
PIGLET_TEST_HOME="$home" Piglet.app/Contents/MacOS/Piglet --smoke
```

`Piglet.app/Contents/MacOS/Piglet --pictures <folder>` draws each state of the strip to a PNG.
