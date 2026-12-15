Feature: The runners' cards in Settings › Runners
  As someone whose threads run on more than one machine
  I want to see which machines are up, what they run and what's running on each
  So I can tell where my threads are and whether a machine needs a look

  Background:
    Given the app is connected to a runner with the demo threads

  @runners.panel
  Scenario: Each runner says it's up, for how long, and the commit it runs
    When I open Settings on "runners"
    Then Settings › Runners says "All online"
    And Settings › Runners shows "laptop" online on "c4d90ca"
    And Settings › Runners shows "mac-mini" online on "51ae514"

  @runners.panel
  Scenario: A runner's details show its CPU, memory and disk
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    And the runners send their figures
    Then Settings › Runners shows "Memory 7.4 of 8 GB (high)" under "mac-mini"
    And Settings › Runners shows "Disk 41 GB free" under "mac-mini"
    And Settings › Runners shows "Apple M1, macOS 27.1" under "mac-mini"
    When I close mac-mini's details in Settings › Runners
    Then Settings › Runners shows no figures under "mac-mini"

  @runners.panel @remote-threads
  Scenario: A runner lists the threads running on it, and one opens from there
    When I open Settings on "runners"
    Then Settings › Runners shows "> Render the shed walkthrough" under "mac-mini"
    When I press "Open Render the shed walkthrough" in Settings › Runners
    Then the open thread is "Render the shed walkthrough"

  # Experiment runnerScreens: a runner given a screen address in runner.json
  # (the mock gives mac-mini one) has a screen icon that opens it in the
  # browser, without opening or closing the runner's details. The address
  # comes whole, sign-in and all, from screen.open: runners.list leaves the
  # sign-in out, as threads can read it.
  @runners.panel
  Scenario: A runner's screen icon opens its screen in the browser
    When I open Settings on "runners"
    And I press "Open mac-mini's screen in your browser" in Settings › Runners
    Then the app opened "https://mac-mini.example.ts.net:6901/?token=handwritten"
    And Settings › Runners shows no figures under "mac-mini"

  # Experiment runnerScreens: a runner shares its own screen from its card.
  # The switch shows at once, and the runner answers Setting up while it
  # fetches and starts Voxl. The mock has this Mac's off and mac-mini's
  # waiting for macOS's permission.
  @runners.panel
  Scenario: Sharing this Mac's screen from its card
    When I open Settings on "runners"
    And I open laptop's details in Settings › Runners
    Then Settings › Runners shows "Share its screen: off" under "laptop"
    When I press "Lets you see and use this Mac's screen in your browser" in Settings › Runners
    Then Settings › Runners shows "Share its screen: on" under "laptop"
    And Settings › Runners shows "  Setting up" under "laptop"

  # macOS asks a person to let it see the screen. For another runner, Turn on
  # permission starts a thread here that turns it on over Screen Sharing, and
  # that thread opens.
  @runners.panel
  Scenario: Turn on permission starts a thread for another runner's screen
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners shows "  macOS hasn't let it see the screen yet" under "mac-mini"
    And Settings › Runners shows "  [Turn on permission]" under "mac-mini"
    When I press "Starts a thread that turns it on for mac-mini over Screen Sharing" in Settings › Runners
    Then the open thread is "Rename the Settings tabs"

  # A runner whose own screen is up, with no hand-written address, opens
  # signed in: its runner answers the address with the password in it.
  @runners.panel
  Scenario: A runner's own shared screen opens signed in from its icon
    Given laptop's screen is on
    When I open Settings on "runners"
    And I open laptop's details in Settings › Runners
    Then Settings › Runners shows "Share its screen: on" under "laptop"
    When I press "Open laptop's screen in your browser" in Settings › Runners
    Then the app opened "https://laptop.example.ts.net:6901/?token=mock-screen-password"

  # Another runner's Claude logins get a year-long token from here: that
  # runner runs claude setup-token, the page opens in the browser, and the
  # code it ends on comes back from the clipboard. The Swift app is frozen
  # and never had it. The login's buttons can be below the window's fold,
  # so a press scrolls to them as a person would.
  @runners.panel
  Scenario: A year-long token for another runner's login
    Given the window is 1024 by 675 points
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners offers a year-long token for "alex@example.com" under "mac-mini"
    When I press "Make a year-long token for alex@example.com on mac-mini" in Settings › Runners
    Then Settings › Runners shows "  Approve it in your browser, press Copy code on the page it ends on, then Paste code." under "mac-mini"
    And the app opened the claude.ai page for that token
    When I copy "abcdefgh123#SomeoneElsesState0000"
    And I press "Send the code you copied from the page to that runner" in Settings › Runners
    Then Settings › Runners shows "  That isn't the code from this page." under "mac-mini"
    When I copy "abcdefgh123#MockState0123456789abcdef"
    And I press "Send the code you copied from the page to that runner" in Settings › Runners
    Then Settings › Runners shows "  Year-long token made." under "mac-mini"

  # Another runner can use this Mac's Claude logins: the switch sends the ones
  # with year-long tokens there, sealed to that runner's key, and keeps them
  # up to date; off takes them back off. The click shows at once and takes no
  # more clicks until this Mac's runner says how it went. The Swift app is
  # frozen and never had it.
  @runners.panel
  Scenario: Using this Mac's Claude logins on another runner
    Given the window is 1024 by 675 points
    And the runner holds shared logins
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners shows "Use this Mac's Claude logins: off" under "mac-mini"
    When I press "Send this Mac's Claude logins with year-long tokens to mac-mini" in Settings › Runners
    Then Settings › Runners shows "Use this Mac's Claude logins: on (busy)" under "mac-mini"
    And Settings › Runners shows "  Sending this Mac's logins…" under "mac-mini"
    When the runner lets the shared logins through
    Then Settings › Runners shows "Use this Mac's Claude logins: on" under "mac-mini"
    And Settings › Runners shows "  From this Mac: me@example.com" under "mac-mini"
    And Settings › Runners shows "  Signed in there already: alex@example.com" under "mac-mini"
    When I press "Take this Mac's Claude logins off mac-mini" in Settings › Runners
    Then Settings › Runners shows "Use this Mac's Claude logins: off" under "mac-mini"
