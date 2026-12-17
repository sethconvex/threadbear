// What the MCP server's tools (mcp.ts) do to threads: list_threads calls
// `list`, read_thread calls `read`, send_message calls `send` and then polls
// `sent`, create_thread calls `create` and then polls `created`, list_logins
// calls `logins`, switch_login calls `switchLogin` and then polls `switched`,
// and get_standing_instructions and set_standing_instructions call `instructions`
// and then poll `instructionsNow`. All internal, so only mcp.ts reaches them, after the MCP
// component has checked the caller's token and scope. Each takes `tokenId`,
// the browser sign-in that allowed the connection (mcp.ts, "Who a connection
// acts for"), and refuses once that sign-in is revoked or has expired. They read and write
// what the phone's API does (phone.ts): the mirror's thread and message rows,
// and a `send`, `create`, `update` or `instructions` row in `commands` for a runner to apply.
//
// Results are shaped for a model to read: few fields, snake_case, and a cap
// on how much text one call returns.
import { ConvexError, v } from 'convex/values';
import { internalMutation, internalQuery, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { checkPhoneToken, pageLimit } from './lib';
import { mainMac, mainRunner, messagePage, projectOwners, queue, stripThread } from './phone';

// The tools' names for the mirror's three views (schema.ts `views`).
const LISTS = { inbox: 'inbox', hibernating: 'hibernating', archived: 'den' } as const;
type ListName = keyof typeof LISTS;
const listName = v.union(v.literal('inbox'), v.literal('hibernating'), v.literal('archived'));

const LIST_DEFAULT = 20;
const LIST_MAX = 100;
// How many of a list's rows a search reads before it stops and says there
// may be more: a query has a read limit, and thread rows run to a few KB.
const LIST_SCAN = 1000;
const READ_DEFAULT = 10;
const READ_MAX = 50;
// The most message text one read_thread or send_message answer carries. A
// mirrored message is up to 8,000 characters, so READ_MAX of them would be
// 400,000: more than a model should be handed in one tool result.
const TEXT_BUDGET = 60_000;
const SEND_MAX = 20_000;

// The first line of every message send_message and create_thread deliver. The runner applies
// it as it does a message from the phone, so without this line the thread's
// agent, and anyone reading the transcript later, would take it for words
// the user typed.
export const MCP_PREFIX = '[Sent by an agent connected to Threadbear over MCP]';

const threadSummary = v.object({
  id: v.string(),
  title: v.string(),
  list: listName,
  // The runner's word for it: running, starting, idle, waiting (for an
  // approval or answer), error or stopped.
  status: v.string(),
  needs_you: v.boolean(),
  unread: v.boolean(),
  folder: v.string(),
  last_activity_at: v.string(),
  preview: v.optional(v.string()),
  last_asked: v.optional(v.string()),
  projects: v.optional(v.array(v.string())),
  url: v.optional(v.string()),
});

const threadMessage = v.object({
  seq: v.number(),
  role: v.union(v.literal('user'), v.literal('assistant')),
  text: v.string(),
  at: v.string(),
  // The turn's reply, as end_turn wrote it (a `summary` row), rather than
  // something the agent said along the way.
  final_reply: v.optional(v.boolean()),
});

function threadUrl(threadId: string): { url?: string } {
  const site = process.env.CONVEX_SITE_URL;
  return site ? { url: `${site}/t/${encodeURIComponent(threadId)}` } : {};
}

function marked(words: string, empty: string): string {
  const text = words.trim();
  if (!text) throw new ConvexError(empty);
  if (text.length > SEND_MAX) throw new ConvexError('text is too long: at most 20,000 characters.');
  return `${MCP_PREFIX}\n\n${text}`;
}

async function summaryOf(doc: Doc<'threads'>, owners: ReturnType<typeof projectOwners>) {
  // stripThread first, so a thread shows here exactly the fields and
  // projects the phone is allowed to see.
  const t = await stripThread(doc, owners);
  const list = (Object.keys(LISTS) as ListName[]).find((name) => LISTS[name] === t.view) ?? 'inbox';
  return {
    id: t.threadId,
    title: t.title,
    list,
    status: t.status,
    needs_you: t.needsYou,
    unread: t.unread,
    folder: t.cwd,
    last_activity_at: t.lastActivityAt,
    ...(t.preview ? { preview: t.preview } : {}),
    ...(t.asked ? { last_asked: t.asked } : {}),
    ...(t.projects?.length ? { projects: t.projects.map((p) => p.title) } : {}),
    ...threadUrl(t.threadId),
  };
}

// The id of a good phone or browser token, for mcp.ts's actions: the user id
// a connection allowed with it acts for.
export const tokenId = internalQuery({
  args: { token: v.string() },
  returns: v.id('tokens'),
  handler: async (ctx, { token }) => (await checkPhoneToken(ctx, token)).id,
});

// The sign-in a connection was allowed with, while it is still good. A
// connection outlives nothing: revoking that browser in Settings, or its
// token expiring, stops the connection's tools here.
async function liveToken(ctx: QueryCtx, tokenId: string): Promise<Id<'tokens'>> {
  const id = ctx.db.normalizeId('tokens', tokenId);
  const row = id ? await ctx.db.get('tokens', id) : null;
  if (!row || row.revokedAt || row.expiresAt < Date.now()) throw new ConvexError("The Threadbear sign-in this connection was allowed with has ended. Connect again from the Threadbear website's Connected agents page.");
  return row._id;
}

async function threadById(ctx: QueryCtx, threadId: string): Promise<Doc<'threads'>> {
  const t = await ctx.db
    .query('threads')
    .withIndex('by_threadId', (q) => q.eq('threadId', threadId))
    .unique();
  if (!t) throw new ConvexError(`No thread with id "${threadId.slice(0, 80)}". Call list_threads to get thread ids.`);
  return t;
}

// The words a search looks through: what the row shows, and the librarian's keywords.
const searchable = (t: Doc<'threads'>) => [t.title, t.preview, t.asked ?? '', t.keywords ?? '', t.cwd].join('\n').toLowerCase();

// The tools' results, which mcp.ts also gives the MCP component as each
// tool's `returns`: it publishes them as the tool's output schema and refuses
// a result that has any other field.
export const threadList = v.object({ threads: v.array(threadSummary), more: v.boolean() });

export const list = internalQuery({
  args: { tokenId: v.string(), list: v.optional(listName), query: v.optional(v.string()), limit: v.optional(v.number()) },
  returns: threadList,
  handler: async (ctx, args) => {
    await liveToken(ctx, args.tokenId);
    const want = pageLimit(args.limit, LIST_DEFAULT, LIST_MAX);
    const words = args.query?.trim().toLowerCase();
    const view = LISTS[args.list ?? 'inbox'];
    const owners = projectOwners(ctx);
    const threads = [];
    let read = 0;
    let more = false;
    for await (const t of ctx.db.query('threads').withIndex('by_view_activity', (q) => q.eq('view', view)).order('desc')) {
      if (++read > LIST_SCAN) {
        more = true;
        break;
      }
      if (words && !searchable(t).includes(words)) continue;
      if (threads.length >= want) {
        more = true;
        break;
      }
      threads.push(await summaryOf(t, owners));
    }
    return { threads, more };
  },
});

// The newest of `rows` (oldest first) whose text fits TEXT_BUDGET, always at
// least one, and whether any were left out.
function withinBudget<T extends { text: string }>(rows: T[]): { kept: T[]; cut: boolean } {
  let chars = 0;
  let from = rows.length;
  while (from > 0 && (from === rows.length || chars + rows[from - 1]!.text.length <= TEXT_BUDGET)) chars += rows[--from]!.text.length;
  return { kept: rows.slice(from), cut: from > 0 };
}

type TextRow = { seq: number; role: 'user' | 'assistant'; text: string; at: string; final_reply?: boolean };

// A thread's user and assistant rows from messagePage (phone.ts), which
// already looks past tool rows and login notes.
async function textRows(ctx: QueryCtx, threadId: string, limit: number, beforeSeq?: number): Promise<{ rows: TextRow[]; hasMore: boolean }> {
  const page = await messagePage(ctx, { threadId, limit, noImages: true, ...(beforeSeq !== undefined ? { beforeSeq } : {}) });
  const rows: TextRow[] = [];
  for (const m of page.messages) if (m.role === 'user' || m.role === 'assistant') rows.push({ seq: m.seq, role: m.role, text: m.text, at: m.at, ...(m.summary ? { final_reply: true } : {}) });
  return { rows, hasMore: page.hasMore };
}

export const readResult = v.object({
  thread: v.object({
    ...threadSummary.fields,
    // The open card of asks from the agent's end_turn: what it is waiting
    // for the user to decide.
    questions: v.optional(v.array(v.object({ question: v.string(), options: v.optional(v.array(v.string())) }))),
  }),
  messages: v.array(threadMessage),
  has_more: v.boolean(),
});

export const read = internalQuery({
  args: { tokenId: v.string(), threadId: v.string(), limit: v.optional(v.number()), beforeSeq: v.optional(v.number()) },
  returns: readResult,
  handler: async (ctx, { tokenId, threadId, limit, beforeSeq }) => {
    await liveToken(ctx, tokenId);
    const t = await threadById(ctx, threadId);
    if (beforeSeq !== undefined && !Number.isFinite(beforeSeq)) throw new ConvexError('before_seq must be a number.');
    const { rows, hasMore } = await textRows(ctx, threadId, pageLimit(limit, READ_DEFAULT, READ_MAX), beforeSeq);
    const { kept, cut } = withinBudget(rows);
    const questions = (t.asks ?? []).filter((a) => !a.ticked).map((a) => ({ question: a.action, ...(a.options?.length ? { options: a.options } : {}) }));
    return {
      thread: { ...(await summaryOf(t, projectOwners(ctx))), ...(questions.length ? { questions } : {}) },
      messages: kept,
      has_more: hasMore || cut,
    };
  },
});

export const send = internalMutation({
  args: { tokenId: v.string(), threadId: v.string(), text: v.string() },
  // afterSeq: the thread's newest message when this was queued, so `sent`
  // can tell what the thread said afterwards.
  returns: v.object({ commandId: v.id('commands'), afterSeq: v.number() }),
  handler: async (ctx, args) => {
    // The command's issuer (phone.ts queue): it counts against that sign-in's
    // send limits, and its runner runs it only while the sign-in is good.
    const issuer = await liveToken(ctx, args.tokenId);
    const t = await threadById(ctx, args.threadId);
    const text = marked(args.text, 'text is empty: say what to tell the thread.');
    const newest = await ctx.db
      .query('messages')
      .withIndex('by_thread_seq', (q) => q.eq('threadId', args.threadId))
      .order('desc')
      .first();
    const commandId = await queue(ctx, issuer, t.runnerId, 'send', args.threadId, { text });
    return { commandId, afterSeq: newest?.seq ?? 0 };
  },
});

// How many of the thread's newest text rows `sent` looks at for the reply.
const SENT_ROWS = 30;
const BUSY = new Set(['running', 'starting']);

// Where a send_message has got to. `delivery` is the command's: pending
// until the thread's runner has applied it (a Mac that is asleep takes it
// when it wakes), then delivered, or failed with the runner's reason.
// `replied` is true once the thread has answered and its turn is over;
// `messages` are the agent's words since the sent message.
export const sentResult = v.object({
  delivery: v.union(v.literal('pending'), v.literal('delivered'), v.literal('failed')),
  note: v.optional(v.string()),
  status: v.string(),
  replied: v.boolean(),
  messages: v.array(threadMessage),
});

export const sent = internalQuery({
  args: { tokenId: v.string(), threadId: v.string(), commandId: v.id('commands'), afterSeq: v.number() },
  returns: sentResult,
  handler: async (ctx, { tokenId, threadId, commandId, afterSeq }) => {
    await liveToken(ctx, tokenId);
    const t = await threadById(ctx, threadId);
    const c = await ctx.db.get('commands', commandId);
    // A command is deleted some time after it finishes (sync:pruneFiles).
    const delivery: 'pending' | 'delivered' | 'failed' = !c || c.state === 'done' ? 'delivered' : c.state === 'failed' ? 'failed' : 'pending';
    const { rows } = await textRows(ctx, threadId, SENT_ROWS);
    const since = rows.filter((m) => m.seq > afterSeq);
    // The sent message as the runner mirrored it back, when it has: replies
    // are what the agent said after it, not the end of a turn that was
    // still running when it arrived.
    const mine = since.find((m) => m.role === 'user' && m.text.startsWith(MCP_PREFIX));
    const replies = since.filter((m) => m.role === 'assistant' && m.seq > (mine?.seq ?? afterSeq));
    return {
      delivery,
      ...(c?.note && delivery === 'failed' ? { note: c.note } : {}),
      status: t.status,
      replied: delivery === 'delivered' && replies.length > 0 && !BUSY.has(t.status),
      messages: withinBudget(replies).kept,
    };
  },
});

export const effort = v.union(v.literal('low'), v.literal('medium'), v.literal('high'), v.literal('xhigh'), v.literal('max'), v.literal('ultra'));

// A virtual runner's box is left out: it runs one thread and takes no others.
async function computers(ctx: QueryCtx): Promise<Doc<'runners'>[]> {
  const runners: Doc<'runners'>[] = [];
  for await (const r of ctx.db.query('runners')) if (!r.box) runners.push(r);
  return runners.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

async function runnerNamed(ctx: QueryCtx, name: string): Promise<string> {
  const wanted = name.trim().toLowerCase();
  const runners = await computers(ctx);
  const found = runners.find((r) => r.name.toLowerCase() === wanted);
  if (!found) throw new ConvexError(`No computer called "${name}". There are: ${[...new Set(runners.map((r) => r.name))].join(', ') || 'none yet'}.`);
  return found.runnerId;
}

const LOGINS_MAX = 100;
const loginsOn = (ctx: QueryCtx, runnerId: string) =>
  ctx.db
    .query('accounts')
    .withIndex('by_runnerId', (q) => q.eq('runnerId', runnerId))
    .take(LOGINS_MAX);

async function loginNamed(ctx: QueryCtx, runnerId: string, name: string): Promise<Doc<'accounts'>> {
  const wanted = name.trim().toLowerCase();
  const all = await loginsOn(ctx, runnerId);
  const found = all.find((a) => a.id.toLowerCase() === wanted);
  if (!found) throw new ConvexError(`No login called "${name.slice(0, 80)}" on that computer. There are: ${all.map((a) => a.id).join(', ') || 'none yet'}.`);
  if (found.signedOut) throw new ConvexError(`${found.id} is signed out on that computer. The user has to sign in to it there first.`);
  if (found.planEnded) throw new ConvexError(`${found.id}'s plan has ended, so it can't run threads.`);
  return found;
}

export const create = internalMutation({
  args: { tokenId: v.string(), text: v.string(), folder: v.optional(v.string()), computer: v.optional(v.string()), login: v.optional(v.string()), model: v.optional(v.string()), effort: v.optional(effort) },
  returns: v.object({ commandId: v.id('commands') }),
  handler: async (ctx, args) => {
    const issuer = await liveToken(ctx, args.tokenId);
    const text = marked(args.text, 'text is empty: say what the new thread should do.');
    const runnerId = args.computer?.trim() ? await runnerNamed(ctx, args.computer) : await mainRunner(ctx);
    const cwd = args.folder?.trim();
    const model = args.model?.trim();
    // 'any' means no computer is online to pick, so there are no logins to look the name up in.
    if (args.login?.trim() && runnerId === 'any') throw new ConvexError('None of the computers is online to check that login on. Name one with `computer`, or leave `login` out.');
    const login = args.login?.trim() ? await loginNamed(ctx, runnerId, args.login) : undefined;
    const commandId = await queue(ctx, issuer, runnerId, 'create', undefined, { text, ...(cwd ? { cwd } : {}), ...(login ? { accountId: login.id } : {}), ...(model ? { model } : {}), ...(args.effort ? { effort: args.effort } : {}) });
    return { commandId };
  },
});

export const createdResult = v.object({
  state: v.union(v.literal('pending'), v.literal('started'), v.literal('failed')),
  note: v.optional(v.string()),
  thread_id: v.optional(v.string()),
  url: v.optional(v.string()),
});

export const created = internalQuery({
  args: { tokenId: v.string(), commandId: v.id('commands') },
  returns: createdResult,
  handler: async (ctx, { tokenId, commandId }) => {
    const issuer = await liveToken(ctx, tokenId);
    const c = await ctx.db.get('commands', commandId);
    if (!c || c.kind !== 'create' || c.issuerTokenId !== issuer) throw new ConvexError('No such request to start a thread.');
    if (c.state === 'failed') return { state: 'failed' as const, ...(c.note ? { note: c.note } : {}) };
    if (c.state !== 'done') return { state: 'pending' as const };
    return { state: 'started' as const, ...(c.resultThreadId ? { thread_id: c.resultThreadId, ...threadUrl(c.resultThreadId) } : {}) };
  },
});

// Kept on the main Mac alone, so they're read and changed through its runner,
// whose InstructionsStore signs them as Settings does.
export const instructions = internalMutation({
  args: { tokenId: v.string(), text: v.optional(v.string()) },
  returns: v.object({ commandId: v.id('commands') }),
  handler: async (ctx, { tokenId, text }) => {
    const issuer = await liveToken(ctx, tokenId);
    if (text !== undefined && text.length > SEND_MAX) throw new ConvexError('Standing instructions are at most 20,000 characters.');
    const runnerId = await mainMac(ctx);
    if (!runnerId) throw new ConvexError("Threadbear can't find the main Mac, where the standing instructions are kept.");
    return { commandId: await queue(ctx, issuer, runnerId, 'instructions', undefined, text === undefined ? { action: 'get' } : { action: 'set', text }) };
  },
});

export const instructionsResult = v.object({
  state: v.union(v.literal('pending'), v.literal('done'), v.literal('failed')),
  note: v.optional(v.string()),
  text: v.optional(v.string()),
  // The file isn't what was last saved, so no agent is given it.
  changed_outside: v.optional(v.boolean()),
});

export const instructionsNow = internalQuery({
  args: { tokenId: v.string(), commandId: v.id('commands') },
  returns: instructionsResult,
  handler: async (ctx, { tokenId, commandId }) => {
    const issuer = await liveToken(ctx, tokenId);
    const c = await ctx.db.get('commands', commandId);
    if (!c || c.kind !== 'instructions' || c.issuerTokenId !== issuer) throw new ConvexError('No such request for the standing instructions.');
    if (c.state === 'failed') return { state: 'failed' as const, ...(c.note ? { note: c.note } : {}) };
    if (c.state !== 'done') return { state: 'pending' as const };
    let now: { instructions?: { text?: unknown; outside?: unknown } } | null = null;
    try {
      now = c.result ? JSON.parse(c.result) : null;
    } catch {
      now = null;
    }
    const text = now?.instructions?.text;
    if (typeof text !== 'string') return { state: 'failed' as const, note: "The main Mac's runner didn't say what the standing instructions are." };
    return { state: 'done' as const, text, changed_outside: now?.instructions?.outside === true };
  },
});

const LOGIN_THREADS = 10;
// Below this a runner won't start a turn on a login (MIN_ROOM_PERCENT in runner/src/usage.ts).
const LEAST_ROOM_PERCENT = 1;

export const loginList = v.object({
  logins: v.array(
    v.object({
      name: v.string(),
      title: v.string(),
      provider: v.string(),
      computer: v.string(),
      state: v.union(v.literal('ok'), v.literal('limited'), v.literal('signed_out'), v.literal('plan_ended'), v.literal('unknown')),
      limited_until: v.optional(v.string()),
      usage: v.array(v.object({ window: v.string(), remaining_percent: v.number(), resets_at: v.optional(v.string()) })),
      usage_read_at: v.optional(v.string()),
      note: v.optional(v.string()),
      inbox_threads: v.number(),
      threads: v.array(v.object({ id: v.string(), title: v.string() })),
    }),
  ),
  // The inbox was too long to read whole, so inbox_threads may be short.
  more_threads: v.boolean(),
});

function loginState(a: Doc<'accounts'>, now: number): { state: 'ok' | 'limited' | 'signed_out' | 'plan_ended' | 'unknown'; limited_until?: string } {
  if (a.signedOut) return { state: 'signed_out' };
  if (a.planEnded) return { state: 'plan_ended' };
  if (!a.usage) return { state: 'unknown' };
  const passed = (at?: string) => at !== undefined && Date.parse(at) <= now;
  const main = a.usage.windows.filter((w) => w.kind === 'five_hour' || w.kind === 'weekly');
  const out = main.filter((w) => w.remainingPercent < LEAST_ROOM_PERCENT && !passed(w.resetsAt));
  const spend = a.usage.spendLimitUntil;
  if (out.length || (a.usage.blocked && !passed(spend))) {
    const until = [spend, ...out.map((w) => w.resetsAt)].filter((at): at is string => at !== undefined && !passed(at)).sort((x, y) => Date.parse(y) - Date.parse(x))[0];
    return { state: 'limited', ...(until ? { limited_until: until } : {}) };
  }
  return { state: main.length || a.usage.blocked !== undefined ? 'ok' : 'unknown' };
}

export const logins = internalQuery({
  args: { tokenId: v.string(), now: v.number(), computer: v.optional(v.string()) },
  returns: loginList,
  handler: async (ctx, { tokenId, now, computer }) => {
    await liveToken(ctx, tokenId);
    const only = computer?.trim() ? await runnerNamed(ctx, computer) : undefined;
    const using = new Map<string, { count: number; threads: { id: string; title: string }[] }>();
    const keyOf = (runnerId: string, accountId: string) => JSON.stringify([runnerId, accountId]);
    let read = 0;
    let more = false;
    for await (const t of ctx.db.query('threads').withIndex('by_view_activity', (q) => q.eq('view', 'inbox')).order('desc')) {
      if (++read > LIST_SCAN) {
        more = true;
        break;
      }
      const key = keyOf(t.runnerId, t.accountId);
      const entry = using.get(key) ?? { count: 0, threads: [] };
      entry.count++;
      if (entry.threads.length < LOGIN_THREADS) entry.threads.push({ id: t.threadId, title: t.title });
      using.set(key, entry);
    }
    const out = [];
    for (const r of await computers(ctx)) {
      if (only && r.runnerId !== only) continue;
      for (const a of await loginsOn(ctx, r.runnerId)) {
        const entry = using.get(keyOf(r.runnerId, a.id));
        out.push({
          name: a.id,
          title: a.title,
          provider: a.provider,
          computer: r.name,
          ...loginState(a, now),
          usage: (a.usage?.windows ?? []).map((w) => ({ window: w.title, remaining_percent: w.remainingPercent, ...(w.resetsAt ? { resets_at: w.resetsAt } : {}) })),
          ...(a.usage ? { usage_read_at: a.usage.readAt } : {}),
          ...(a.note ? { note: a.note } : {}),
          inbox_threads: entry?.count ?? 0,
          threads: entry?.threads ?? [],
        });
      }
    }
    return { logins: out, more_threads: more };
  },
});

export const switchLogin = internalMutation({
  args: { tokenId: v.string(), threadId: v.string(), login: v.string() },
  returns: v.object({ commandId: v.id('commands') }),
  handler: async (ctx, args) => {
    const issuer = await liveToken(ctx, args.tokenId);
    const t = await threadById(ctx, args.threadId);
    const login = await loginNamed(ctx, t.runnerId, args.login);
    return { commandId: await queue(ctx, issuer, t.runnerId, 'update', args.threadId, { accountId: login.id }) };
  },
});

export const switchedResult = v.object({
  state: v.union(v.literal('pending'), v.literal('switched'), v.literal('failed')),
  note: v.optional(v.string()),
  login: v.optional(v.string()),
  // Absent when the thread is on the login's own default.
  model: v.optional(v.string()),
});

export const switched = internalQuery({
  args: { tokenId: v.string(), commandId: v.id('commands') },
  returns: switchedResult,
  handler: async (ctx, { tokenId, commandId }) => {
    const issuer = await liveToken(ctx, tokenId);
    const c = await ctx.db.get('commands', commandId);
    if (!c || c.kind !== 'update' || c.issuerTokenId !== issuer) throw new ConvexError('No such request to switch a login.');
    if (c.state === 'failed') return { state: 'failed' as const, ...(c.note ? { note: c.note } : {}) };
    if (c.state !== 'done') return { state: 'pending' as const };
    let applied: { accountId?: unknown; model?: unknown } | null = null;
    try {
      applied = c.result ? JSON.parse(c.result) : null;
    } catch {
      applied = null;
    }
    return {
      state: 'switched' as const,
      ...(typeof applied?.accountId === 'string' ? { login: applied.accountId } : {}),
      ...(typeof applied?.model === 'string' ? { model: applied.model } : {}),
    };
  },
});
