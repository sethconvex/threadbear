Feature: Task activity inside a thread
  A task a reply names (#6) is a pill in its words: its status, its number and
  the first few words of its title. One the reply changed without naming has
  its pill on a line under the reply. The thread title lists work still open
  now. A completed task has a green checkmark in the reply, the task list and
  the details drawer.
  In the header menu, a long title shortens to fit beside its status.
  The whole title and status remain available to screen readers.

  Background:
    Given the app is connected to a runner with the demo threads

  @projects.tasks @task-workspace
  Scenario: Open work is reachable from the thread title
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Show open tasks in this thread"
    When I press the control "Show open tasks in this thread"
    Then exactly one context menu offers "#6  Compare SQLite and plain files  ·  To do"
    When I choose "#6  Compare SQLite and plain files" in the menu
    Then the thread has 1 task control named "Close task details (Esc)"

  @projects.tasks @task-workspace
  Scenario: A task a reply changed without naming it opens from the line under it
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · To do"
    When I press the control "Open #6 Compare SQLite and plain files · To do"
    Then the thread has 1 task control named "Close task details (Esc)"
    When I comment "Keep the files readable" in the task drawer
    Then the comparison task has one comment from me saying "Keep the files readable"

  @projects.tasks @task-workspace
  Scenario: A task named in a reply is a pill in its words, and a pull request's number is not
    When I open the thread "Compare SQLite and plain files for the runner"
    And I send "Carry on with #6, not PR #6"
    Then the thread has 2 task controls named "Open #6 Compare SQLite and plain files · To do"

  @projects.tasks
  Scenario: Project tasks alone do not add a badge or inline changes
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 0 task controls named "Open #6 Compare SQLite and plain files · To do"
    And the thread has 0 task controls named "Show open tasks in this thread"
