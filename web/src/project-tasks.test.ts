// node --test web/src/project-tasks.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { grouped, nextState, ownerLabel, statusOf, threadLive, withTicks, type ProjectTask, type ThreadLive } from './project-tasks.ts';
import type { ThreadRow } from './sections.ts';

let n = 0;
const task = (over: Partial<ProjectTask> = {}): ProjectTask => {
  n += 1;
  return { id: `k${n}`, number: n, type: 'task', title: `Task ${n}`, state: 'todo', threadIds: [], order: n, rev: 1, ...over };
};
const quiet = () => undefined;
const shape = (tasks: ProjectTask[], live: (id: string) => ThreadLive | undefined = quiet) => grouped(tasks, live).map((g) => [g.status, g.rows.map((r) => `${r.task.id}@${r.depth}`)]);

test('groups go Needs you, In progress, Waiting, To do, then the closed ones', () => {
  const done = task({ state: 'done' });
  const todo = task();
  const question = task({ type: 'question' });
  const waiting = task({ state: 'waiting' });
  const doing = task({ state: 'doing' });
  const mine = task({ owner: { kind: 'you' } });
  const dropped = task({ state: 'dropped' });
  assert.deepEqual(shape([done, todo, question, waiting, doing, mine, dropped]), [
    ['needsYou', [`${question.id}@0`, `${mine.id}@0`]],
    ['doing', [`${doing.id}@0`]],
    ['waiting', [`${waiting.id}@0`]],
    ['todo', [`${todo.id}@0`]],
    ['done', [`${done.id}@0`]],
    ['dropped', [`${dropped.id}@0`]],
  ]);
});

test('subtasks nest under their task in order, whatever their own status', () => {
  const parent = task({ order: 5 });
  const second = task({ parentId: parent.id, order: 2, type: 'question' });
  const first = task({ parentId: parent.id, order: 1, state: 'done' });
  const grandchild = task({ parentId: first.id });
  const orphan = task({ parentId: 'gone', order: 0 });
  assert.deepEqual(shape([second, grandchild, parent, first, orphan]), [['todo', [`${orphan.id}@0`, `${parent.id}@0`, `${first.id}@1`, `${grandchild.id}@2`, `${second.id}@1`]]]);
  const rows = grouped([parent, second], quiet)[0].rows;
  assert.equal(rows[1].status, 'needsYou');
});

test('a loop in parents does not hang', () => {
  const a = task({ id: 'a', parentId: 'b' });
  const b = task({ id: 'b', parentId: 'a' });
  assert.deepEqual(shape([a, b]), []);
});

test("a task's threads raise its status", () => {
  const t = task({ threadIds: ['t1'] });
  assert.equal(statusOf(t, () => 'running'), 'doing');
  assert.equal(statusOf(t, () => 'needsYou'), 'needsYou');
  assert.equal(statusOf(t, () => 'idle'), 'todo');
  assert.equal(statusOf({ ...t, state: 'done' }, () => 'needsYou'), 'done');
});

test('a thread row says whether it runs or needs Mike', () => {
  const row = (over: Partial<ThreadRow>): ThreadRow => ({ threadId: 't', title: '', preview: '', cwd: '/', status: 'idle', needsYou: false, unread: false, lastActivityMs: 0, ...over });
  assert.equal(threadLive(row({ waitState: 'card' })), 'needsYou');
  assert.equal(threadLive(row({ waitState: 'needsYou' })), 'needsYou');
  assert.equal(threadLive(row({ waitState: 'working', status: 'running' })), 'running');
  assert.equal(threadLive(row({ waitState: 'done' })), 'idle');
  assert.equal(threadLive(row({ status: 'running' })), 'running');
});

test('owners read as the Mac labels them', () => {
  assert.equal(ownerLabel({ kind: 'you' }), 'You');
  assert.equal(ownerLabel({ kind: 'agent' }), 'Agent');
  assert.equal(ownerLabel({ kind: 'person', name: 'Sam' }), 'Sam');
  assert.equal(ownerLabel(undefined), undefined);
});

test('a tick shows at once and is spent once the task moves on', () => {
  const t = task({ rev: 3 });
  assert.equal(nextState(t), 'done');
  assert.equal(nextState({ ...t, state: 'dropped' }), 'todo');
  const ticks = new Map([[t.id, { rev: 3, state: 'done' as const }]]);
  assert.equal(withTicks([t], ticks)[0].state, 'done');
  // Landed, or changed elsewhere: the live row wins.
  assert.equal(withTicks([{ ...t, rev: 4, state: 'doing' }], ticks)[0].state, 'doing');
});
