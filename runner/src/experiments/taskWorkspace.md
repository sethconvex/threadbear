---
id: taskWorkspace
name: Tasks
title: Capture work across projects and see its history inside each thread
added: 2026-12-15
on: false
reminder: 8ef58477
---

## What it does

Tasks opens on work grouped by status. Save an idea for later with Shift-Command-N on Mac. It can belong to several projects or none. Comments and changes stay with the task, and a thread shows which tasks it changed and which are still open. Filter projects by open work or sort them by name, activity or open count. Agents track substantial work and independent follow-ups. You can save suggestions from the Done card to Backlog. The librarian links work it recognises. On a connected runner the phone and website can save tasks while the Mac sleeps.

## Lives in

The project task store and task-activity.ts in runner/src, the task tools and librarian, the desktop Tasks view, thread and drawer, the iPhone and web task lists and the Convex projectTasks and taskActivity tables. See docs/protocol/task-workspace.md. Also enables Project tasks.

## Taking it out

Turn this switch off. Leave Project tasks on to keep the project lists. Activity and unfiled tasks stay stored for when you turn Tasks back on. Keep the optional fields and backend endpoints for existing clients.
