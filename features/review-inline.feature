Feature: Design reviews in the thread
  As someone an agent shows design options to (its show_options)
  I want them in the thread itself, one under the other
  So I can read down them, tick what I like and answer from the message box, without another window

  # The inlineReviews experiment (runner/src/experiments/inlineReviews.md): the
  # GPUI app only. The demo thread's review has four options: A, B and C to
  # pick from, and D for reference only.
  Background:
    Given the app is connected to a runner with the demo threads
    When I open the thread "Compare account picker designs"

  @review.inline
  Scenario: Ticking an option in the thread puts it over the message box
    When I tick "C" on the review in the thread
    Then the message box holds the pick "C · Account pools"
    When I tick "B" on the review in the thread
    Then the message box holds the picks "B · One picker" and "C · Account pools"

  @review.inline
  Scenario: Ticking it again takes it back
    When I tick "C" on the review in the thread
    And I tick "C" on the review in the thread
    Then the message box holds no picks

  @review.inline
  Scenario: An option there for reference has no tick in the thread
    Then "D" can't be ticked on the review in the thread

  @review.inline
  Scenario: Return sends the picks as the review's answer
    When I tick "C" on the review in the thread
    And I type "C, please." in the composer
    And I press Return
    Then the transcript shows my message "Review: Account picker"
    And a review card says "images · answered"
    And the message box holds no picks

  @review.inline
  Scenario: The window is still there, on the same picks
    When I tick "B" on the review in the thread
    And I press "Open in a window"
    Then the review has "B" ticked and the reply ""

  @review.inline
  Scenario: A picture clicked gets bigger, and clicked again goes back
    Given the agent shows options with several shots each
    When I click a picture on the review in the thread
    Then the review in the thread is taller
    When I click the bigger picture on the review in the thread
    Then the review in the thread is back to its height

  # Without the experiment the card is the small one, and its button opens the window.
  @transcript.review
  Scenario: With the experiment off, the card opens the window
    Then the review in the thread has no ticks
    When I press "Compare 4 images"
    Then the review window is open on option "A"
