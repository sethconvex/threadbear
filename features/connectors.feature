Feature: Settings › Connectors
  As someone whose agents use services through my Connectors gateway
  I want to see which services are signed in, and sign one back in from there
  So an agent never stalls on a service I didn't know had signed out

  Background:
    Given the app is connected to a runner with the demo threads

  @connectors.panel
  Scenario: Each service says whether it's signed in, and a signed-out one has Connect
    When I open Settings on "connectors"
    Then Settings › Connectors' heading is "mac-mini"
    And Settings › Connectors lists "Notion: Signed in"
    And Settings › Connectors lists "Sentry: Signed out [Connect]"
    And Settings › Connectors lists "  The sign-in expired."

  @connectors.panel
  Scenario: It says when the gateway can't be reached, and catches up once it's back
    When I open Settings on "connectors"
    And the gateway can't be reached
    Then Settings › Connectors lists "Can't reach mac-mini: timed out."
    When every service on the gateway is signed in
    Then Settings › Connectors lists "Sentry: Signed in"
    And Settings › Connectors doesn't list "Can't reach mac-mini: timed out."

  @connectors.panel
  Scenario: Shared tools sit alongside the existing gateway
    When I open Settings on "connectors"
    Then Settings › Connectors lists "Shared connections"
    And Settings › Connectors lists "Gmail · Personal"
    And Settings › Connectors lists "Gmail · Personal · Same account in Codex [Apply]"
    And Settings › Connectors lists "List labels"
    And Settings › Connectors lists "Notion: Signed in"
