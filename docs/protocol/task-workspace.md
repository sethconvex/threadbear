# Tasks experiment

With the `taskWorkspace` experiment on, the existing project task store also
serves Tasks. It implies projectTasks. The new fields are optional. A task's
id is stable, its number is a display label scoped to its original project.
A string `projectId` is retained for legacy grouping, with `unfiled` for a
standalone task. `projectIds?: string[]` gives all current memberships when
present (including the primary if still associated). When absent, use
projectId except for unfiled. `tags?: string[]` are labels. Both allow up to
12 entries, tags up to 40 characters. Backlog and Up next are todo tasks
in lists named Backlog and Up next. Saving or commenting never starts work.

- `tasks.list` also returns `workspace: true` when enabled. With no project
  filter it returns each row once. `tasks.updated` continues to replace one
  storage group, keyed by the original projectId.
- `tasks.create` also takes projectIds and tags. Omit projectId to use
  the first projectIds entry or unfiled. `tasks.update` also takes
  projectIds and tags (empty clears), or comment (a nonempty string, up
  to 2,000 characters). A user can removeThread by id to detach a match.
  The last 20 unlinkedThreadIds prevent automatic relinking until the user
  explicitly adds one back. It returns the task as before.
- `tasks.activity` takes taskId or threadId and returns `{items: TaskActivity[]}`
  oldest first. Each item has id, taskId, kind (created, updated or comment),
  body (plain text), by (you, agent or librarian), createdAt (ISO string),
  optional threadId (source thread). A timeline can include changes to
  subtasks. The desktop groups a thread's activity by reply. Historical
  changes keep their original wording and current status comes from tasks.list.
- API 141 adds optional projectIds and tags on projectTasks. Each entry in
  sync:putProjectTasks.tasks can also carry `activity?: TaskActivity[]`.
  Insert activity once alongside accepted changes, never on conflict.
  `sync:taskActivity` takes key, runnerId, taskId or threadId and returns
  `{items: TaskActivity[]}`. Local mode keeps history on disk.
- Phone and web use the signed-in backend directly when a runner has
  opted in, even when it sleeps. Older clients keep their project views.

The first page contains the newest 200 cloud activity records, ordered oldest
first. Pass the response's optional `before` string back for the previous
page. The runner also merges pending changes into the first page by id.
The runner advertises `taskWorkspace: true` from API 141 in its heartbeat.
A sleeping runner retains its last setting. `phone:runners` exposes the flag.
On the signed-in phone and website, `phone:allTasks` reads that runner's
tasks. `phone:createTask` with projectIds saves to Backlog.
`phone:taskActivity` takes runnerId, taskId and optional before.
`phone:commentTask` takes runnerId, taskId and body and writes an activity
without changing the task revision. These calls require the phone token.

## Ready tasks (taskReady experiment, desktop)

With Tasks and Ready tasks on, the local runner can include
`ready: { id, why, inlineThreadId?, expiresAt }` on a task in `tasks.list`
and `tasks.updated`. The id names one suggestion. Only the owner's message
sets inlineThreadId. An agent report surfaces only in Tasks. These are
local display hints. They never change a task's list, revision, links or
state and never go through Convex. Ignore unknown fields and expired hints.
`tasks.update { taskId, dismissReady: id }` dismisses that suggestion alone,
returning the unchanged task. A stale id is refused. A dismissal survives
restarts. Editing the condition can make the task eligible again.

The librarian checks new owner messages and completed turns against open
todo tasks with a condition in their title. A model must confirm that the
condition holds. Plans and work already completed do not qualify. A chat
suggestion and its Tasks entry refer to one match. Opening an existing
thread or preparing a new draft does not send a message.

## Task management by agents

With the experiment enabled, agents can pass a task id to list_tasks for
recent activity, choose project "unfiled", and use projectIds and tags on
add or edit and comment on edit in update_tasks. Edits link the current thread.

The librarian skips unstarted Backlog and Up next tasks in stale cleanup.
Its automatic closures have the librarian as author and include the reason
as a comment. A task removed from its original project is never judged
against that project's later history.

## Follow-up suggestions

An optional idea goes in the Done card's existing `next` list. It has no
task id and doesn't count as open work. On desktop, Save as task opens the
editable capture form. Only Save calls `tasks.create` with list Backlog,
the chosen projectIds and tags. The source thread stays unassigned so its
activity cannot start the saved task. Long suggestions keep their original
text in details. No message is sent.
For an existing task agents link to it and record outcomes in its history.
New tasks are for substantial work and independent follow-ups, or work
the user explicitly asks to save. Keep routine steps and current Needs you
requests in the thread.
