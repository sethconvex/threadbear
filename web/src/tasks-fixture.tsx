// The Tasks page on sample tasks with no backend (web/tasks-fixture.html), for
// checking its list, menus and folds with no runner. Ticks and saves go
// nowhere. ?dark=1 for the dark look. Dev only.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConvexProvider, ConvexReactClient } from 'convex/react';
import { TasksPage } from './task-workspace';
import type { ProjectTask } from './project-tasks';
import './styles.css';

const HOUR = 3_600_000;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
let n = 0;
const task = (title: string, hoursAgo: number, over: Partial<ProjectTask> = {}): ProjectTask => {
  n += 1;
  return { id: `t${n}`, number: n, type: 'task', title, state: 'todo', projectId: 'p_app', threadIds: [], order: n, rev: 1, by: 'you', createdAt: iso(hoursAgo), updatedAt: iso(hoursAgo), ...over };
};

const tasks: ProjectTask[] = [
  task('Make uploads resume after a crash', 8, { owner: { kind: 'you' }, threadIds: ['th1'], details: 'Resume chunked uploads from the last good chunk.' }),
  task('Retry with backoff', 7, { parentId: 't1', state: 'done', by: 'agent' }),
  task('Keep the chunk map on disk', 6, { parentId: 't1', by: 'agent', details: 'Why: a crash loses the map today.' }),
  task('Log every retry', 600, { parentId: 't1', by: 'agent' }),
  task('Compare SQLite and plain files', 4, { list: 'Backlog', priority: 'high', threadIds: ['th2'] }),
  task('Relay keys', 5, { state: 'waiting', due: '2026-12-22' }),
  task('Pick a sidebar layout for tasks', 9, { type: 'question', projectIds: ['p_app', 'p_site'] }),
  task('Write the release notes', 30, { state: 'done', projectId: 'p_site' }),
  task('Order more compost', 2, { projectId: 'unfiled', tags: ['garden'] }),
];

if (new URLSearchParams(location.search).get('dark') === '1') document.documentElement.dataset.theme = 'dark';

// A client that never connects: the page's ticks and saves need one to exist.
const client = new ConvexReactClient('https://fixture.invalid', { skipConvexDeploymentUrlCheck: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConvexProvider client={client}>
      <main className="workspace">
        <TasksPage token="fixture" runnerId="mac" live={tasks} names={new Map([['p_app', 'Uploader'], ['p_site', 'Website']])} threads={[]} />
      </main>
    </ConvexProvider>
  </StrictMode>,
);
