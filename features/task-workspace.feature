Feature: Tasks across projects
  Background:
    Given the app is connected to a runner with the demo threads

  @projects.tasks @task-workspace @task-ready
  Scenario: Confirmed work can be dismissed without changing the task
    Then the activity bar's "Tasks" button has the accent dot
    When I click "Tasks" in the activity bar
    Then the activity bar's "Tasks" button has no accent dot
    And the thread has 1 task control named "Open the linked thread for task #8"
    When I press the control "Dismiss this suggestion for task #8"
    Then the thread has 0 task controls named "Open the linked thread for task #8"
    And the task "Verify the watcher after Bruce switches hosts" is todo with 1 linked thread

  @projects.tasks @task-workspace @task-ready
  Scenario: An inline suggestion prepares a draft and does not send it
    When I open the thread "Compare SQLite and plain files for the runner"
    And I press the control "Prepare a draft for task #9"
    Then the composer says "Message the tea room when on the bus"
    And the task "Message the tea room when on the bus" is todo with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: The Tasks rail opens on all work grouped by status
    When I click "Tasks" in the activity bar
    Then the sidebar shows the "tasks" view
    And the activity bar's "Tasks" button is lit
    And the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    When I press the control "Show Needs you in Tasks"
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    And the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Show task columns"
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    When I press the control "Show recently changed tasks first"
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"

  @projects.tasks @task-workspace
  Scenario: A new task can be saved, planned and drafted without sending anything
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Try out the new mailbox" where the cursor is
    And I press Return
    Then the thread has 0 task controls named "Choose projects for this task"
    When I press the control "Show No project in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Open task Try out the new mailbox"
    And I press the control "Move to Up next without starting a thread"
    And I press the control "Show Up next in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Draft a thread for #1"
    Then the composer says "Try out the new mailbox"
    And the thread has 1 task control named "Remove this task from the draft"
    And the task "Try out the new mailbox" is todo with 0 linked threads
    When I press Return
    Then the task "Try out the new mailbox" is doing with 1 linked thread

  @projects.tasks
  Scenario: Project tasks alone leave the global Tasks rail hidden
    When I open the project "Threadbear"
    Then the project's Tasks say 5 open
    And the activity bar has no Tasks button

  @projects.tasks @task-workspace
  Scenario: A mistaken thread link can be removed
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Open task Compare SQLite and plain files"
    Then the thread has 1 task control named "Unlink Compare SQLite and plain files for the runner from this task"
    When I press the control "Unlink Compare SQLite and plain files for the runner from this task"
    Then the thread has 0 task controls named "Unlink Compare SQLite and plain files for the runner from this task"
    And the task "Compare SQLite and plain files" is todo with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: One tagged task appears in two projects and once in All tasks
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Decide on an offline format" where the cursor is
    And I press the control "Choose projects for this task"
    And I press the control "Toggle Threadbear"
    And I press the control "Toggle Photo sync"
    And I press the control "Separate tags with commas"
    And I type "Offline, Design" where the cursor is
    And I press Return
    Then the task "Decide on an offline format" is todo with 0 linked threads
    When I press the control "Show Threadbear in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"
    When I press the control "Show Photo sync in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"
    When I press the control "Show Offline in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"
    When I press the control "Show All tasks in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"

  @projects.tasks @task-workspace
  Scenario: Order and narrow the list of projects without changing the selected task view
    When I click "Tasks" in the activity bar
    And I press the control "Sort projects in Tasks"
    And I choose "Name" in the menu
    Then the project "Photo sync" appears before "Threadbear" in the Tasks sidebar
    When I press the control "Filter projects in Tasks"
    And I choose "With open tasks" in the menu
    Then the thread has 0 task controls named "Show Photo sync in Tasks"
    And the thread has 1 task control named "Show Threadbear in Tasks"
    When I press the control "Filter projects in Tasks"
    And I choose "All projects" in the menu
    Then the thread has 1 task control named "Show Photo sync in Tasks"

  @projects.tasks @task-workspace
  Scenario: Save a suggested follow-up without sending or starting it
    When I open the thread "Tidy the imports in the uploader"
    And I press the control "Save as task: Turn on the lint rule that sorts imports"
    Then the thread has 1 task control named "Choose projects for this task"
    When I press the control "Save to Backlog without starting a thread"
    Then the card in the composer says "Done"
    And the task "Turn on the lint rule that sorts imports" is todo with 0 linked threads
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 1 task control named "Open task Turn on the lint rule that sorts imports"
