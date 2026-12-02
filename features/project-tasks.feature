Feature: A project's own tasks and open questions
  As someone keeping a body of work moving across threads
  I want each project's tasks and open questions on its page and beside its threads
  So I can see what needs me, tick things off and add what comes up

  # The projectTasks experiment, which the mock has on, with 7 canned tasks on
  # the Threadbear project. GPUI only: the Swift app is frozen.

  Background:
    Given the app is connected to a runner with the demo threads

  @projects.tasks @swift-pending
  Scenario: The project page groups its tasks, with the open question first and Done folded
    When I open the project "Threadbear"
    Then the project's Tasks say 5 open
    And the first Tasks group is "Needs you"
    And the Tasks group "Needs you" lists "Pick a sidebar layout for tasks"
    And the Tasks group "Waiting" lists "Relay keys"
    And the Tasks group "Done" is folded with 1
    When I press the control "Show the closed ones"
    Then the Tasks group "Done" lists "Ship the release notes"

  @projects.tasks @swift-pending
  Scenario: Ticking a task's circle moves it to Done at once
    When I open the project "Threadbear"
    And I tick the task "Relay keys"
    Then the Tasks group "Done" is folded with 2
    And there's no Tasks group "Waiting"
    And the project's Tasks say 4 open

  @projects.tasks @swift-pending
  Scenario: A task typed in New task is added to To do
    When I open the project "Threadbear"
    And I add the task "Write the tasks spec"
    Then the Tasks group "To do" lists "Write the tasks spec"
    And the project's Tasks say 6 open

  @projects.tasks @highlights.projects @swift-pending
  Scenario: A thread in the project shows its questions and tasks in Highlights, and All opens the page
    When I open the thread "Rename the Settings tabs"
    Then the project brief for "Threadbear" lists the question "Pick a sidebar layout for tasks" first
    And the project brief for "Threadbear" lists the task "Relay keys"
    And the project brief for "Threadbear" counts 5 open tasks
    When I press the control "Open Threadbear's tasks"
    Then the project page "Threadbear" is open
    And the project's Tasks say 5 open

  @projects.tasks @project-tasks-off @swift-pending
  Scenario: With the experiment off, the project page has no Tasks
    When I open the project "Threadbear"
    Then the project page "Threadbear" is open
    And the project page has no Tasks
