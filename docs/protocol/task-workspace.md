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
  optional threadId (source thread), and on an agent's change optional
  provider and model (the model its turn ran on, as in `modelInUse`), so a
  timeline can name it. Older entries have neither. A timeline can include changes to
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
tasks. `phone:createTask` with projectIds saves to Backlog, or the list it's
given; from API 153 its `autoFields` are filled in by the runner's model as
the Mac's New task box's are (projects.md, "Tasks").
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

## Who adds what

The top level of the list is the user's. Agents work underneath it. With
the experiment on, update_tasks checks these rules, and that every task the
call names exists, before writing anything. It refuses the whole call with
a reason when:

- an added task starts done or dropped, or a task added in the call is
  edited to done or dropped in the same call. Finished work goes in the
  reply. The runner's own `tasks.create` is not limited.
- an agent adds a task with no parent, unless `asked` on that task quotes
  (ignoring case, spacing and punctuation, at least 8 characters) something
  the user said in the current turn. A message from a schedule or another
  thread never counts, nor anything in a thread that outside text started
  or reached, nor the brief of a thread the user didn't start. Otherwise
  the agent offers the task in `next`, where Save as task adds it with one
  click. The quote slows an agent down, it doesn't prove what the user
  meant.
- an edit drops a task the same call adds a subtask under.
- an agent adds a subtask without details. Details say in a line why the
  subtask matters to its parent.
- an agent edits a subtask to have no parent.
- an agent adds a question, or turns a task into one. Tasks aren't
  questions: one for the user to answer now goes on the thread's card, one
  that needs work to answer is a subtask for that work with the question
  in its details, and any other is kept as a comment on the task it is
  about or a note on the project. A question from before the experiment
  can still be answered and closed.

The librarian adds no questions with the experiment on, though it still
closes open ones that a thread settles, and its stale cleanup skips any
task the user added themselves and every top-level task, whoever added
it: those close only by the user or with their thread. An agent's own check-back is a schedule.

## Closing an agent's subtask

With the experiment on, the librarian's daily task pass treats a subtask
an agent added (`by: 'agent'`, a `parentId`, type task, open, with no open
subtasks of its own) apart from stale cleanup (`runner/src/task-proof.ts`).
It doesn't wait for the task to go stale. It is shown to a model only when
it has linked threads and every one has finished: archived, or idle with
its latest Done card needing nothing, no asks held behind jobs, no pending
approval and no snooze or wait. A linked thread that is private, outside
or gone keeps it out. The model gets the subtask, its parent, its recent
comments, its project's state (unless the project has a private folder)
and each thread's last report, and closes one only when that text says
the very work is done, naming the thread (or `comment`, `project`) that
shows it. A verdict naming a thread the subtask isn't linked to is
ignored. A closed one is set `done` by the librarian with the proof as its
comment ("Finished (thread 52886c4b): landed in ..."), and a line in the
librarian's log. Nothing else: no thread, inbox item or question. One kept
open isn't shown again until the task or one of its threads changes (a new
turn, an archive), or a week passes. With the experiment off, subtasks go
through stale cleanup as before. Agent subtasks no longer go through stale
cleanup with the experiment on: one with no proof sinks into the Tasks
page's quiet line after two weeks instead.

## No task offers

A top-level task an agent thinks worth keeping is an ordinary `next` row
(Follow-up suggestions), which Save as task adds. Until 18 Dec 2026 a row
starting `Track: ` was an offer the desktop drew in the Tasks strip and
added with one tick; that did what Save as task already does, so it was
retired. A `Track: ` row on an old card is now a follow-up like any other,
`tasks.create` ignores an `offer` field from an older app, an old
tasks.json's offers are read past, and no Quiet inbox rule holds a thread
for one.

## Closing with the thread

The user's tasks are theirs to close. With the experiment on, an agent's
`update_tasks` edit that sets `done` on a task the user added, or on any
top-level task, leaves its state alone: the rest of the edit goes through,
and the runner notes that the task closes with that thread. The tool's
answer says so, for the agent to pass on. A subtask an agent added closes
at once, as before, and so does anything the user or the librarian closes.

The note is local to the runner, like a ready hint: kept beside the task in
tasks.json and sent as `closing: { threadId, on }` on that task in
`tasks.list` and `tasks.updated`, never through Convex. The desktop draws
each one on that thread's Done card, under Tasks, as a ticked Close row.
Unticking it calls `tasks.update { taskId, closing: false }` (`true` ticks
it again), which changes only `on`.

When the user archives the thread, the runner sets each ticked task `done`
as theirs, drops the notes, and says which closed in a system note
("Closed with this thread: #2 Release notes page."). An archive by an
agent, a schedule or Quiet inbox closes nothing and leaves them waiting.
Any state set on the task meanwhile, by anyone, settles it instead.

While a ticked task waits on a finished thread, Quiet inbox keeps the
thread in the inbox by rule ("A task of his closes when he archives
this."), a helper thread doesn't archive itself, and a scheduled run
leaves the thread out of the archive.

## On the phone and the website

From backend API 145 the runner puts the same strip on the thread's
Convex row, as `doneTasks: { closes: [{ taskId, number, title, on }] }`,
with the experiment on and only while the thread is idle, needs nothing
and isn't archived (the loose ends' test). `closes` are the tasks waiting
on this thread, ticked or not; a row with none has no strip. A row without
the field (Tasks off, an older runner) means there is nothing to close.
The hints themselves still never reach the tasks table. Until 18 Dec 2026
the strip also had `offers` (No task offers): the schema keeps it
optional, the backend drops one an older runner sends, and the apps read
past it, drawing every `next` row as a follow-up.

The phone and the website draw the strip as the Mac does, with its words,
between the loose ends and the follow-ups. A tick is `phone:update` with
`{ taskClosing: { taskId, on } }`, queued as an `update` command like an
archive, so one sent before an archive is applied first; the apps keep
Archive off while a tick is on its way, so it is. The untick names the
thread, which must be the one the task waits on. The runner writes the row
again before it says done; the apps show the tick at once and put it back
with the reason if refused. An older app's `{ trackOffer: text }` is still
taken by the backend and refused by the runner, adding nothing. Any change
to the tasks marks the threads whose strip it can change, so a tick on the
Mac shows on the phone, and the other way round; switching Tasks on or off
marks every open done card. A row too big for the mirror loses its strip
before its loose ends and follow-ups. The Android app and another Mac's
relay of this runner's threads don't draw it yet.

## The Tasks badge

The desktop's Tasks button counts open tasks by rules each Mac picks
(desktop/core/src/task_badge.rs, saved in that Mac's desktop-settings.json).
The phone and the website show the default rules' count: open tasks
overdue, due today or urgent, each once, red when any is overdue and amber
otherwise. Reading every task for that would cost a phone a full task read
on every change, so from backend API 148 the runner counts it
(runner/src/task-badge.ts) with its own local date and sends
`taskBadge: { count, tone: "amber" | "red" }` on its heartbeat, left off when
nothing is pressing or Tasks is off. Convex keeps it on the runners row and
phone:runners returns it beside `taskWorkspace`; the apps show the count of
the runner their Tasks opens on (the main Mac, else the first), so it
matches the list. A task change that moves the count brings the next
heartbeat forward (two seconds later); midnight can take up to a heartbeat
(a minute), and a sleeping Mac's count stays as it last sent. Convex drops
a count that isn't a positive whole number, or comes without Tasks on. An
older backend refuses the field, so the runner sends it only from 148.

## Task management by agents

With the experiment enabled, agents can pass a task id to list_tasks for
recent activity, choose project "unfiled", and use projectIds and tags on
add or edit and comment on edit in update_tasks. Edits link the current thread.
update_tasks' `due` asks agents to set it when the user gives a deadline
("by Friday"), so the desktop Tasks badge counts it once it's due.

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
The iPhone and the website have the same Save as task on each follow-up
row, with the runner's Tasks on and a backend of API 147 or later:
`phone:createTask` with the title (the row's link words, cut at a word to
fit), the whole row as `details`, the thread's project or none as
projectIds, and `threadId`, which only marks the created activity, so the
thread stays unassigned there too. The row then says "Saved as #N" while
the card is open.
For an existing task agents link to it and record outcomes in its history.
New subtasks are for milestones and research under a task the user has.
Keep routine steps and current Needs you requests in the thread.
