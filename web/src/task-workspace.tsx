// A runner opts in on its heartbeat. Everything here talks to Convex, even
// while the runner is asleep. Saving a thought never queues an agent turn.
import { useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { useInbox } from './inbox';
import { errorText } from './command';
import { TaskList } from './project-tasks-view';
import { cleanTitle, isClosed, TASK_TITLE_MAX, type ProjectTask } from './project-tasks';
import { threadPath } from './route';
import * as Icon from './icons';

type Runner = { token: string; runnerId: string };
type Projects = Map<string, string>;
type HistoryPage = FunctionReturnType<typeof api.phone.taskActivity>;

function memberships(task: ProjectTask): string[] {
  return task.projectIds ?? (task.projectId && task.projectId !== 'unfiled' ? [task.projectId] : []);
}

function labels(task: ProjectTask, projects: Projects): string {
  const names = memberships(task).map((id) => projects.get(id) ?? 'Archived project');
  return [...(names.length ? names : ['No project']), ...(task.tags ?? [])].join(' · ');
}

export function TaskWorkspace({ token }: { token: string }) {
  const enabled = useLiveQuery(api.phone.runners, { token })?.filter((r) => r.taskWorkspace);
  const [chosen, choose] = useState('');
  if (!enabled) return <div className="muted pad">Loading…</div>;
  const runner = enabled.find((r) => r.runnerId === chosen) ?? enabled.find((r) => r.main) ?? enabled[0];
  if (!runner) return <div className="muted pad">Turn on the Tasks experiment on your Mac to use this page.</div>;
  return (
    <main className="workspace">
      {enabled.length > 1 ? (
        <select title="Whose tasks to show" aria-label="Runner" value={runner.runnerId} onChange={(e) => choose(e.target.value)}>
          {enabled.map((r) => <option key={r.runnerId} value={r.runnerId}>{r.name}</option>)}
        </select>
      ) : null}
      <RunnerTasks key={runner.runnerId} token={token} runnerId={runner.runnerId} />
    </main>
  );
}

function RunnerTasks({ token, runnerId }: Runner) {
  const live = useLiveQuery(api.phone.allTasks, { token, runnerId });
  const projects = useLiveQuery(api.phone.projects, { token });
  const threads = (useInbox() ?? []).filter((t) => t.runnerId === runnerId);
  const [selected, select] = useState<string>();
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  if (!live || !projects) return <div className="muted pad">Loading…</div>;
  const names = new Map(projects.filter((p) => p.runnerId === runnerId).map((p) => [p.id, p.title]));
  const tags = [...new Set(live.flatMap((t) => t.tags ?? []))].sort();
  const task = live.find((t) => t.id === selected);
  const query = search.trim().toLowerCase();
  const shown = live.filter((t) => {
    if (query && ![t.title, t.details, labels(t, names), '#' + t.number].join(' ').toLowerCase().includes(query)) return false;
    if (!filter) return true;
    if (filter === 'unfiled') return !memberships(t).length;
    if (filter.startsWith('tag:')) return t.tags?.includes(filter.slice(4));
    return memberships(t).includes(filter);
  });
  const open = shown.filter((t) => !isClosed(t.state)).length;
  return (
    <div className={'workspace-panes' + (task ? ' has-detail' : '')}>
      <section className="workspace-list">
        <header>
          <h1>Tasks</h1>
          <span className="muted">{open} open</span>
          <select title="Filter by project or tag" aria-label="Filter tasks" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All tasks</option>
            <option value="unfiled">No project</option>
            <optgroup label="Projects">{[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
            <optgroup label="Tags">{tags.map((tag) => <option key={tag} value={'tag:' + tag}>{tag}</option>)}</optgroup>
          </select>
          <input type="search" title="Search by title, number, details, project or tag" aria-label="Search tasks" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tasks" />
        </header>
        <Capture token={token} runnerId={runnerId} projects={names} saved={(id) => { setFilter(''); setSearch(''); select(id); }} />
        {shown.length ? (
          <TaskList token={token} runnerId={runnerId} projectId="unfiled" threads={threads} live={shown} workspace={{ selected, select, labels: (t) => labels(t, names) }} />
        ) : <p className="muted">{live.length ? 'No matching tasks.' : 'Add a task to come back to later.'}</p>}
      </section>
      {task ? <TaskHistory key={task.id} token={token} runnerId={runnerId} task={task} projects={names} close={() => select(undefined)} /> : null}
    </div>
  );
}

function Capture({ token, runnerId, projects, saved }: Runner & { projects: Projects; saved: (id: string) => void }) {
  const create = useMutation(api.phone.createTask);
  const [draft, setDraft] = useState('');
  const [projectIds, setProjects] = useState<string[]>([]);
  const [rawTags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const title = cleanTitle(draft);
  const add = async () => {
    if (!title || busy) return;
    setBusy(true);
    setProblem('');
    const tags = [...new Set(rawTags.split(',').map((s) => s.trim()).filter(Boolean))];
    try {
      const made = await create({ token, runnerId, projectId: projectIds[0] ?? 'unfiled', projectIds, tags, title });
      setDraft('');
      setTags('');
      setProjects([]);
      saved(made.id);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="capture-task" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <div>
        <Icon.Plus />
        <input title="Save to Backlog without starting a thread" aria-label="New task" placeholder="Add a task for later…" disabled={busy} value={draft} maxLength={TASK_TITLE_MAX} onChange={(e) => setDraft(e.target.value)} />
        <button className="save-task" title="Add to Backlog" disabled={!title || busy}>{busy ? <span className="spinner" /> : 'Save'}</button>
      </div>
      {draft || rawTags || projectIds.length ? (
        <div>
          <select title="Add up to 12 projects" aria-label="Add a project" value="" disabled={busy || projectIds.length >= 12} onChange={(e) => setProjects([...projectIds, e.target.value])}>
            <option value="" disabled>{projectIds.length ? 'Add project' : 'No project'}</option>
            {[...projects].filter(([id]) => !projectIds.includes(id)).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          {projectIds.map((id) => <button key={id} type="button" disabled={busy} title={'Remove ' + projects.get(id)} onClick={() => setProjects(projectIds.filter((p) => p !== id))}>{projects.get(id)} ×</button>)}
          <input title="Separate tags with commas" aria-label="Tags" placeholder="Tags, separated by commas" disabled={busy} value={rawTags} onChange={(e) => setTags(e.target.value)} />
        </div>
      ) : null}
      {problem ? <p className="tasks-problem" role="alert">{problem}</p> : null}
    </form>
  );
}

function TaskHistory({ token, runnerId, task, projects, close }: Runner & { task: ProjectTask; projects: Projects; close: () => void }) {
  const args = { token, runnerId, taskId: task.id };
  const latest = useLiveQuery(api.phone.taskActivity, args);
  const convex = useConvex();
  const comment = useMutation(api.phone.commentTask);
  const [earlier, setEarlier] = useState<HistoryPage[]>([]);
  const [busy, setBusy] = useState<'loading' | 'saving'>();
  const [problem, setProblem] = useState('');
  const [body, setBody] = useState('');
  const [comments, showComments] = useState(false);
  const before = (earlier[0] ?? latest)?.before;
  // Once the user pages back, keep the first live page too. New changes
  // push rows off the head page while older pages keep their original cursor.
  const all = [...earlier.flatMap((p) => p.items), ...(latest?.items ?? [])];
  const items = [...new Map(all.map((item) => [item.id, item])).values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const save = async () => {
    if (!body.trim() || busy) return;
    setBusy('saving');
    setProblem('');
    try {
      await comment({ ...args, body: body.trim() });
      setBody('');
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const load = async () => {
    if (!before || busy) return;
    setBusy('loading');
    setProblem('');
    try {
      const page = await convex.query(api.phone.taskActivity, { ...args, before });
      setEarlier([page, ...(earlier.length || !latest ? earlier : [latest])]);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <aside className="task-history">
      <header>
        <span className="muted">#{task.number} · {labels(task, projects)}</span>
        <button title="Close task" aria-label="Close task" onClick={close}><Icon.Close /></button>
      </header>
      <h2>{task.title}</h2>
      {task.details ? <p>{task.details}</p> : null}
      {task.answer ? <p>{task.answer}</p> : null}
      {task.threadIds.map((id, i) => <a key={id} title="Open linked thread" href={threadPath(id)}>Thread {i + 1} ↗ </a>)}
      <header className="history-filter">
        <button title="Show comments and changes" aria-pressed={!comments} onClick={() => showComments(false)}>Activity</button>
        <button title="Only show comments" aria-pressed={comments} onClick={() => showComments(true)}>Comments</button>
      </header>
      {before ? <button title="Load older activity" disabled={!!busy} onClick={() => void load()}>{busy === 'loading' ? <span className="spinner" /> : 'Show older'}</button> : null}
      {!latest ? <span className="spinner" /> : null}
      {items.filter((item) => !comments || item.kind === 'comment').map((item) => (
        <article key={item.id} className={item.kind}>
          <strong>{item.by === 'you' ? 'You' : item.by === 'agent' ? 'Agent' : 'Librarian'}</strong>
          <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
          {item.threadId ? <a href={threadPath(item.threadId)} title="Open the source thread"> ↗</a> : null}
          <p>{item.body}</p>
        </article>
      ))}
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <textarea rows={3} maxLength={2000} disabled={busy === 'saving'} title="Leave a comment without starting a thread" aria-label="Comment" placeholder="Write a comment…" value={body} onChange={(e) => setBody(e.target.value)} />
        <button className="save-task" disabled={!body.trim() || !!busy} title="Add comment">{busy === 'saving' ? <span className="spinner" /> : 'Comment'}</button>
      </form>
      {problem ? <p role="alert" className="tasks-problem">{problem}</p> : null}
    </aside>
  );
}
