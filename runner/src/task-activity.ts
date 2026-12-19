// A change and its explanation are separate, so comments can be read on
// their own. The id survives retries and joins local and cloud pages.
import { randomUUID } from 'node:crypto';
import type { ProjectTask, TaskEdit } from './project-tasks-store.ts';

export type TaskActivity = {
  id: string;
  taskId: string;
  kind: 'created' | 'updated' | 'comment';
  body: string;
  by: ProjectTask['by'];
  createdAt: string;
  threadId?: string;
  // Which agent made it (`by: 'agent'` only): its provider and the model
  // its turn was running, so the timeline can say "Opus 5.5" not "Agent".
  provider?: string;
  model?: string;
};

export type ActivityQuery = { taskId?: string; threadId?: string; before?: string };
export type ActivityPage = { items: TaskActivity[]; before?: string };
const labels = { todo: 'To do', doing: 'In progress', waiting: 'Waiting', done: 'Done', dropped: 'Dropped' };

export function listMemberships(t: Pick<ProjectTask, 'projectId' | 'projectIds'>): string[] {
  return t.projectIds ?? (t.projectId === 'unfiled' ? [] : [t.projectId]);
}

function listTaskChanges(t: ProjectTask, before?: ProjectTask): string[] {
  if (!before) return ['Created ' + t.title];
  const changes: string[] = [];
  if (before.state !== t.state) changes.push(labels[before.state] + ' → ' + labels[t.state]);
  if (before.title !== t.title) changes.push('Renamed “' + before.title + '” to “' + t.title + '”');
  if (before.threadIds.some((id) => !t.threadIds.includes(id))) changes.push('Unlinked thread');
  if (t.threadIds.some((id) => !before.threadIds.includes(id))) changes.push('Linked thread');
  for (const key of ['priority', 'list', 'due', 'kind', 'type'] as const) {
    if (t[key] !== before[key]) changes.push(key + ' ' + (before[key] ?? 'none') + ' → ' + (t[key] ?? 'none'));
  }
  const owner = (task: ProjectTask) => (task.owner?.kind === 'person' ? task.owner.name : (task.owner?.kind ?? 'unassigned'));
  if (owner(t) !== owner(before)) changes.push('Owner ' + owner(before) + ' → ' + owner(t));
  for (const [key, label] of [
    ['projectIds', 'projects'],
    ['tags', 'tags'],
    ['details', 'description'],
    ['parentId', 'parent'],
    ['answer', 'answer'],
    ['options', 'options'],
    ['links', 'links'],
    ['order', 'order'],
  ] as const) {
    if (JSON.stringify(t[key]) !== JSON.stringify(before[key])) changes.push('Changed ' + label);
  }
  return changes;
}

export function createActivity(t: ProjectTask, before: ProjectTask | undefined, edit: Pick<TaskEdit, 'by' | 'addThread' | 'comment' | 'agent'>): TaskActivity[] {
  const threadId = edit.addThread;
  const by = edit.by ?? 'you';
  const agent = by === 'agent' && edit.agent?.provider ? { provider: edit.agent.provider.slice(0, 40), ...(edit.agent.model ? { model: edit.agent.model.slice(0, 100) } : {}) } : {};
  const base = { taskId: t.id, createdAt: t.updatedAt, by, ...(threadId ? { threadId } : {}), ...agent };
  const result: TaskActivity[] = [];
  const changes = listTaskChanges(t, before);
  if (changes.length) result.push({ ...base, id: randomUUID(), kind: before ? 'updated' : 'created', body: changes.join(' · ').slice(0, 2000) });
  if (edit.comment) result.push({ ...base, id: randomUUID(), kind: 'comment', body: edit.comment.trim() });
  return result;
}
