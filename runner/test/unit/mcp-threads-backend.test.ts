// What a connected agent (claude.ai, Claude Code) does to threads through the
// backend's MCP server (convex/mcp.ts): the tools' internal functions in
// convex/mcpThreads.ts, against the in-memory database. The tools only pass
// their arguments to these, after the MCP component has checked the
// connection's token and scope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { MCP_MESSAGE_PREFIX } from '../../src/protocol.ts';

const OWNER = 'owner-key';
const LAPTOP = 'laptop000001';
const AT = Date.parse('2026-12-01T10:00:00.000Z');

const sync = load('sync');
const mcpThreads = load('mcpThreads');

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  // The browser sign-in the connection was allowed with (mcp.ts authorize).
  const tokenId = await b.ctx.db.insert('tokens', { hash: 'h', name: 'Chrome', kind: 'browser', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  await b.ctx.db.insert('runners', { runnerId: LAPTOP, name: 'Laptop', version: 'v', startedAt: 'x', draining: false, threadCount: 3, lastSeenAt: Date.now(), byOwner: true });
  const thread = (threadId: string, title: string, minutes: number, more: Record<string, unknown> = {}) => ({
    ...THREAD_BASICS,
    threadId,
    runnerId: LAPTOP,
    title,
    view: 'inbox',
    needsYou: false,
    lastActivityAt: new Date(AT + minutes * 60_000).toISOString(),
    lastActivityMs: AT + minutes * 60_000,
    ...more,
  });
  const upsert = (...threads: Record<string, unknown>[]) => call(b.ctx, sync.upsertThreads, { key: OWNER, threads });
  await upsert(
    thread('older', 'Fix the billing export', 1, { preview: 'Exported 40 rows' }),
    thread('newer', 'Plan the offsite', 2, { needsYou: true, status: 'waiting', asks: [{ action: 'Book the venue?', options: ['Book it', 'Wait'] }], keywords: 'hotel travel', costUsd: 1.5 }),
    thread('filed', 'Old billing audit', 3, { view: 'den', archivedAt: new Date(AT).toISOString() }),
  );
  const say = (threadId: string, seq: number, role: string, text: string, more: Record<string, unknown> = {}) =>
    call(b.ctx, sync.appendMessages, { key: OWNER, messages: [{ threadId, seq, role, text, at: new Date(AT + seq * 1000).toISOString(), ...more }] });
  return { ...b, upsert, thread, say, tokenId };
}

test('list_threads gives the inbox newest first, only the fields an agent needs, and can search and read the archive', async () => {
  const s = await setup();
  const inbox = await call(s.ctx, mcpThreads.list, { tokenId: s.tokenId });
  assert.deepEqual(inbox.threads.map((t: { id: string }) => t.id), ['newer', 'older']);
  assert.deepEqual(inbox.threads[0], {
    id: 'newer',
    title: 'Plan the offsite',
    list: 'inbox',
    status: 'waiting',
    needs_you: true,
    unread: false,
    folder: '/Users/m/x',
    last_activity_at: '2026-12-01T10:02:00.000Z',
    url: 'https://site.example/t/newer',
  });
  assert.equal(inbox.more, false);
  // One at a time says there are more.
  const first = await call(s.ctx, mcpThreads.list, { tokenId: s.tokenId, limit: 1 });
  assert.deepEqual([first.threads.map((t: { id: string }) => t.id), first.more], [['newer'], true]);
  // A search reads titles, previews and the librarian's keywords, in any case.
  const find = async (query: string, list?: string) => (await call(s.ctx, mcpThreads.list, { tokenId: s.tokenId, query, ...(list ? { list } : {}) })).threads.map((t: { id: string }) => t.id);
  assert.deepEqual(await find('BILLING'), ['older']);
  assert.deepEqual(await find('40 rows'), ['older']);
  assert.deepEqual(await find('hotel'), ['newer']);
  assert.deepEqual(await find('billing', 'archived'), ['filed']);
});

test('read_thread gives the thread, its open questions and its newest text messages oldest first, never tool rows', async () => {
  const s = await setup();
  await s.say('newer', 1, 'user', 'Where should we go?');
  await s.say('newer', 2, 'tool', 'Searched the web', { toolKind: 'search' });
  await s.say('newer', 3, 'assistant', 'Looking at venues.');
  await s.say('newer', 4, 'assistant', 'Lisbon fits. Book the venue?', { summary: true });
  const all = await call(s.ctx, mcpThreads.read, { tokenId: s.tokenId, threadId: 'newer' });
  assert.equal(all.thread.title, 'Plan the offsite');
  assert.deepEqual(all.thread.questions, [{ question: 'Book the venue?', options: ['Book it', 'Wait'] }]);
  assert.deepEqual(
    all.messages.map((m: { seq: number; role: string; text: string; final_reply?: boolean }) => [m.seq, m.role, m.text, m.final_reply ?? false]),
    [
      [1, 'user', 'Where should we go?', false],
      [3, 'assistant', 'Looking at venues.', false],
      [4, 'assistant', 'Lisbon fits. Book the venue?', true],
    ],
  );
  assert.equal(all.has_more, false);
  // The newest two, then the page before them.
  const last = await call(s.ctx, mcpThreads.read, { tokenId: s.tokenId, threadId: 'newer', limit: 2 });
  assert.deepEqual([last.messages.map((m: { seq: number }) => m.seq), last.has_more], [[3, 4], true]);
  const before = await call(s.ctx, mcpThreads.read, { tokenId: s.tokenId, threadId: 'newer', limit: 2, beforeSeq: 3 });
  assert.deepEqual([before.messages.map((m: { seq: number }) => m.seq), before.has_more], [[1], false]);
  await assert.rejects(call(s.ctx, mcpThreads.read, { tokenId: s.tokenId, threadId: 'gone' }), /No thread with id "gone"/);
});

test('read_thread stops at about 60,000 characters of text and says there is more', async () => {
  const s = await setup();
  for (let seq = 1; seq <= 12; seq++) await s.say('older', seq, 'assistant', 'x'.repeat(8000));
  const page = await call(s.ctx, mcpThreads.read, { tokenId: s.tokenId, threadId: 'older', limit: 12 });
  assert.deepEqual([page.messages.map((m: { seq: number }) => m.seq), page.has_more], [[6, 7, 8, 9, 10, 11, 12], true]);
});

test('send_message queues the text for the thread\'s runner, marked as an agent\'s, and its reply can be waited for', async () => {
  const s = await setup();
  await s.say('older', 1, 'assistant', 'Exported 40 rows');
  const { commandId, afterSeq } = await call(s.ctx, mcpThreads.send, { tokenId: s.tokenId, threadId: 'older', text: '  Run it again for November  ' });
  assert.equal(afterSeq, 1);
  const c = s.rows('commands').find((r) => r._id === commandId)!;
  assert.deepEqual({ runnerId: c.runnerId, threadId: c.threadId, kind: c.kind, args: c.args }, { runnerId: LAPTOP, threadId: 'older', kind: 'send', args: { text: '[Sent by an agent connected to Threadbear over MCP]\n\nRun it again for November' } });
  // Issued by that sign-in, so the runner runs it only while it is good.
  assert.equal(c.issuerTokenId, s.tokenId);
  // Waiting on the Mac, which is asleep.
  assert.deepEqual(await call(s.ctx, mcpThreads.sent, { tokenId: s.tokenId, threadId: 'older', commandId, afterSeq }), { delivery: 'pending', status: 'idle', replied: false, messages: [] });
  // The runner takes it and starts the turn: delivered, no reply yet.
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: true });
  await s.upsert(s.thread('older', 'Fix the billing export', 5, { status: 'running' }));
  await s.say('older', 2, 'user', '[Sent by an agent connected to Threadbear over MCP]\n\nRun it again for November');
  await s.say('older', 3, 'assistant', 'Running the export.');
  const during = await call(s.ctx, mcpThreads.sent, { tokenId: s.tokenId, threadId: 'older', commandId, afterSeq });
  assert.deepEqual([during.delivery, during.status, during.replied], ['delivered', 'running', false]);
  // The turn ends: the thread's words since the send, the sent message left out.
  await s.say('older', 4, 'assistant', 'November has 52 rows.', { summary: true });
  await s.upsert(s.thread('older', 'Fix the billing export', 6, { status: 'idle' }));
  const done = await call(s.ctx, mcpThreads.sent, { tokenId: s.tokenId, threadId: 'older', commandId, afterSeq });
  assert.deepEqual([done.delivery, done.status, done.replied], ['delivered', 'idle', true]);
  assert.deepEqual(done.messages.map((m: { seq: number; text: string }) => [m.seq, m.text]), [[3, 'Running the export.'], [4, 'November has 52 rows.']]);
});

test('send_message refuses a thread that is not there, empty text and text too long to mirror', async () => {
  const s = await setup();
  await assert.rejects(call(s.ctx, mcpThreads.send, { tokenId: s.tokenId, threadId: 'gone', text: 'hi' }), /No thread with id "gone"/);
  await assert.rejects(call(s.ctx, mcpThreads.send, { tokenId: s.tokenId, threadId: 'older', text: '   ' }), /text is empty/);
  await assert.rejects(call(s.ctx, mcpThreads.send, { tokenId: s.tokenId, threadId: 'older', text: 'x'.repeat(20_001) }), /at most 20,000 characters/);
  assert.equal(s.rows('commands').length, 0);
});

test('a runner that refuses the message is reported as failed, with its reason', async () => {
  const s = await setup();
  const { commandId, afterSeq } = await call(s.ctx, mcpThreads.send, { tokenId: s.tokenId, threadId: 'older', text: 'hello' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: false, note: 'The thread was deleted.' });
  const failed = await call(s.ctx, mcpThreads.sent, { tokenId: s.tokenId, threadId: 'older', commandId, afterSeq });
  assert.deepEqual([failed.delivery, failed.note], ['failed', 'The thread was deleted.']);
});

test('create_thread queues a new thread marked as an agent\'s, and gives its id once the runner has made it', async () => {
  const s = await setup();
  const { commandId } = await call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: '  Fix the flaky test  ', folder: ' ~/dev/app ', model: 'opus', effort: 'high' });
  const c = s.rows('commands').find((r) => r._id === commandId)!;
  assert.deepEqual(
    { runnerId: c.runnerId, threadId: c.threadId, kind: c.kind, args: c.args, issuerTokenId: c.issuerTokenId },
    { runnerId: LAPTOP, threadId: undefined, kind: 'create', args: { text: `${MCP_MESSAGE_PREFIX}\n\nFix the flaky test`, cwd: '~/dev/app', model: 'opus', effort: 'high' }, issuerTokenId: s.tokenId },
  );
  const created = () => call(s.ctx, mcpThreads.created, { tokenId: s.tokenId, commandId });
  assert.deepEqual(await created(), { state: 'pending' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  assert.deepEqual(await created(), { state: 'pending' });
  await s.upsert(s.thread('made', 'Fix the flaky test', 5, { status: 'running' }));
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: true, resultThreadId: 'made' });
  assert.deepEqual(await created(), { state: 'started', thread_id: 'made', url: 'https://site.example/t/made' });
});

test('create_thread starts on the named computer, and an unknown name is refused with the names there are', async () => {
  const s = await setup();
  const runner = (runnerId: string, name: string, more: Record<string, unknown> = {}) => s.ctx.db.insert('runners', { runnerId, name, version: 'v', startedAt: 'x', draining: false, threadCount: 0, lastSeenAt: Date.now(), ...more });
  await runner('studio000001', 'Studio', { lastSeenAt: Date.now() - 86_400_000 });
  await runner('box000000001', 'Box', { box: true });
  const { commandId } = await call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi', computer: 'studio' });
  assert.equal(s.rows('commands').find((r) => r._id === commandId)!.runnerId, 'studio000001');
  await assert.rejects(call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi', computer: 'Box' }), /No computer called "Box"\. There are: Laptop, Studio\./);
  assert.equal(s.rows('commands').length, 1);
});

test('create_thread refuses empty and too long text, and reports the runner\'s reason when it fails', async () => {
  const s = await setup();
  await assert.rejects(call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: '   ' }), /text is empty/);
  await assert.rejects(call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'x'.repeat(20_001) }), /at most 20,000 characters/);
  assert.equal(s.rows('commands').length, 0);
  const { commandId } = await call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi', folder: '/nope' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: false, note: 'Folder not found: /nope' });
  assert.deepEqual(await call(s.ctx, mcpThreads.created, { tokenId: s.tokenId, commandId }), { state: 'failed', note: 'Folder not found: /nope' });
  const other = await s.ctx.db.insert('tokens', { hash: 'h2', name: 'Safari', kind: 'browser', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  await assert.rejects(call(s.ctx, mcpThreads.created, { tokenId: other, commandId }), /No such request/);
});

const login = (id: string, more: Record<string, unknown> = {}) => ({ runnerId: LAPTOP, id, provider: 'claude', title: 'me@example.com', ...more });
const usage = (windows: [string, string, number, string?][], more: Record<string, unknown> = {}) => ({
  windows: windows.map(([kind, title, remainingPercent, resetsAt]) => ({ kind, title, remainingPercent, ...(resetsAt ? { resetsAt } : {}) })),
  readAt: '2026-12-01T09:59:00.000Z',
  source: 'live',
  ...more,
});

test('list_logins says which logins are limited and until when, and which inbox threads use each', async () => {
  const s = await setup();
  const later = '2026-12-01T15:00:00.000Z';
  const latest = '2026-12-03T00:00:00.000Z';
  const past = '2026-12-01T09:00:00.000Z';
  await s.ctx.db.insert('accounts', login('claude-main', { email: 'me@example.com', usage: usage([['five_hour', '5-hour', 40, later], ['weekly', 'Weekly', 26], ['weekly_model', 'Weekly Fable', 0, latest]]) }));
  await s.ctx.db.insert('accounts', login('spend', { note: 'Work only', usage: usage([['weekly', 'Weekly', 80]], { blocked: true, spendLimitUntil: later }) }));
  await s.ctx.db.insert('accounts', login('both-out', { usage: usage([['five_hour', '5-hour', 0, later], ['weekly', 'Weekly', 0.5, latest]]) }));
  await s.ctx.db.insert('accounts', login('reset', { usage: usage([['five_hour', '5-hour', 0, past]]) }));
  await s.ctx.db.insert('accounts', login('spend-over', { usage: usage([['weekly', 'Weekly', 80]], { blocked: true, spendLimitUntil: past }) }));
  await s.ctx.db.insert('accounts', login('gone', { signedOut: true }));
  await s.ctx.db.insert('accounts', login('lapsed', { planEnded: true }));
  await s.ctx.db.insert('accounts', login('cursor-main', { provider: 'cursor' }));
  const { logins, more_threads } = await call(s.ctx, mcpThreads.logins, { tokenId: s.tokenId, now: AT });
  assert.equal(more_threads, false);
  assert.deepEqual(logins.map((l: { name: string; state: string; limited_until?: string }) => [l.name, l.state, l.limited_until]), [
    ['claude-main', 'ok', undefined],
    ['spend', 'limited', later],
    ['both-out', 'limited', latest],
    ['reset', 'ok', undefined],
    ['spend-over', 'ok', undefined],
    ['gone', 'signed_out', undefined],
    ['lapsed', 'plan_ended', undefined],
    ['cursor-main', 'unknown', undefined],
  ]);
  assert.deepEqual(logins[0], {
    name: 'claude-main',
    title: 'me@example.com',
    provider: 'claude',
    computer: 'Laptop',
    state: 'ok',
    usage: [{ window: '5-hour', remaining_percent: 40, resets_at: later }, { window: 'Weekly', remaining_percent: 26 }, { window: 'Weekly Fable', remaining_percent: 0, resets_at: latest }],
    usage_read_at: '2026-12-01T09:59:00.000Z',
    inbox_threads: 2,
    threads: [{ id: 'newer', title: 'Plan the offsite' }, { id: 'older', title: 'Fix the billing export' }],
  });
  assert.equal(logins[1].note, 'Work only');
});

test('list_logins keeps the same login on two computers apart, and can show one computer', async () => {
  const s = await setup();
  await s.ctx.db.insert('runners', { runnerId: 'studio000001', name: 'Studio', version: 'v', startedAt: 'x', draining: false, threadCount: 0, lastSeenAt: Date.now() - 1000 });
  await s.ctx.db.insert('accounts', login('claude-main'));
  await s.ctx.db.insert('accounts', login('claude-main', { runnerId: 'studio000001' }));
  const list = async (computer?: string) => (await call(s.ctx, mcpThreads.logins, { tokenId: s.tokenId, now: AT, ...(computer ? { computer } : {}) })).logins.map((l: { computer: string; inbox_threads: number }) => [l.computer, l.inbox_threads]);
  assert.deepEqual(await list(), [['Laptop', 2], ['Studio', 0]]);
  assert.deepEqual(await list('studio'), [['Studio', 0]]);
  await assert.rejects(list('Nope'), /No computer called "Nope"/);
});

test('switch_login queues the change for the thread\'s runner, and gives the login and model it applied', async () => {
  const s = await setup();
  await s.ctx.db.insert('accounts', login('claude-1'));
  const { commandId } = await call(s.ctx, mcpThreads.switchLogin, { tokenId: s.tokenId, threadId: 'older', login: ' Claude-1 ' });
  const c = s.rows('commands').find((r) => r._id === commandId)!;
  assert.deepEqual(
    { runnerId: c.runnerId, threadId: c.threadId, kind: c.kind, args: c.args, issuerTokenId: c.issuerTokenId },
    { runnerId: LAPTOP, threadId: 'older', kind: 'update', args: { accountId: 'claude-1' }, issuerTokenId: s.tokenId },
  );
  const switched = (tokenId: unknown = s.tokenId) => call(s.ctx, mcpThreads.switched, { tokenId, commandId });
  assert.deepEqual(await switched(), { state: 'pending' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: true, result: JSON.stringify({ accountId: 'claude-1', model: 'opus' }) });
  assert.deepEqual(await switched(), { state: 'switched', login: 'claude-1', model: 'opus' });
  const other = await s.ctx.db.insert('tokens', { hash: 'h2', name: 'Safari', kind: 'browser', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  await assert.rejects(switched(other), /No such request/);
});

test('switch_login refuses a login that is not there or cannot run, and reports the runner\'s reason when it fails', async () => {
  const s = await setup();
  await s.ctx.db.insert('accounts', login('claude-1'));
  await s.ctx.db.insert('accounts', login('gone', { signedOut: true }));
  await s.ctx.db.insert('accounts', login('lapsed', { planEnded: true }));
  await s.ctx.db.insert('accounts', login('elsewhere', { runnerId: 'studio000001' }));
  const to = (name: string, threadId = 'older') => call(s.ctx, mcpThreads.switchLogin, { tokenId: s.tokenId, threadId, login: name });
  await assert.rejects(to('elsewhere'), /No login called "elsewhere" on that computer\. There are: claude-1, gone, lapsed\./);
  await assert.rejects(to('gone'), /gone is signed out/);
  await assert.rejects(to('lapsed'), /plan has ended/);
  await assert.rejects(to('claude-1', 'nope'), /No thread with id "nope"/);
  assert.equal(s.rows('commands').length, 0);
  const { commandId } = await to('claude-1');
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: false, note: 'No account called claude-1' });
  assert.deepEqual(await call(s.ctx, mcpThreads.switched, { tokenId: s.tokenId, commandId }), { state: 'failed', note: 'No account called claude-1' });
});

test('create_thread starts on the named login, and refuses one that computer does not have', async () => {
  const s = await setup();
  await s.ctx.db.insert('accounts', login('claude-1'));
  const { commandId } = await call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi', computer: 'Laptop', login: 'claude-1', model: 'opus' });
  assert.deepEqual(s.rows('commands').find((r) => r._id === commandId)!.args, { text: `${MCP_MESSAGE_PREFIX}\n\nhi`, accountId: 'claude-1', model: 'opus' });
  await assert.rejects(call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi', computer: 'Laptop', login: 'claude-2' }), /No login called "claude-2"/);
  await s.ctx.db.patch(s.rows('runners')[0]!._id, { lastSeenAt: Date.now() - 86_400_000 });
  await assert.rejects(call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi', login: 'claude-1' }), /None of the computers is online/);
  assert.equal(s.rows('commands').length, 1);
});

test('the runner and the backend mark a connected agent\'s message with the same line', () => {
  assert.equal(mcpThreads.MCP_PREFIX, MCP_MESSAGE_PREFIX);
});

test('a connection stops working when the browser sign-in that allowed it is revoked or has expired', async () => {
  const s = await setup();
  const ended = /sign-in this connection was allowed with has ended/;
  await s.ctx.db.patch(s.tokenId, { expiresAt: Date.now() - 1 });
  await assert.rejects(call(s.ctx, mcpThreads.list, { tokenId: s.tokenId }), ended);
  await s.ctx.db.patch(s.tokenId, { expiresAt: Date.now() + 60_000, revokedAt: Date.now() });
  await assert.rejects(call(s.ctx, mcpThreads.read, { tokenId: s.tokenId, threadId: 'newer' }), ended);
  await assert.rejects(call(s.ctx, mcpThreads.send, { tokenId: s.tokenId, threadId: 'older', text: 'hi' }), ended);
  await assert.rejects(call(s.ctx, mcpThreads.create, { tokenId: s.tokenId, text: 'hi' }), ended);
  await assert.rejects(call(s.ctx, mcpThreads.logins, { tokenId: s.tokenId, now: AT }), ended);
  await assert.rejects(call(s.ctx, mcpThreads.switchLogin, { tokenId: s.tokenId, threadId: 'older', login: 'claude-1' }), ended);
  assert.equal(s.rows('commands').length, 0);
  // An id that was never a token, as an API key made for some other user id would carry.
  await assert.rejects(call(s.ctx, mcpThreads.list, { tokenId: 'owner' }), ended);
});

test('the standing instructions are read and replaced through the main Mac, and the answer is what its runner saved', async () => {
  const s = await setup();
  // A runner with its own key isn't the main Mac, even when it was seen last.
  await s.ctx.db.insert('runners', { runnerId: 'bruce0000001', name: 'Bruce', version: 'v', startedAt: 'x', draining: false, threadCount: 9, lastSeenAt: Date.now(), byOwner: false });
  const { commandId } = await call(s.ctx, mcpThreads.instructions, { tokenId: s.tokenId, text: 'Write plainly.' });
  const c = s.rows('commands').find((r) => r._id === commandId)!;
  assert.deepEqual(
    { runnerId: c.runnerId, threadId: c.threadId, kind: c.kind, args: c.args, issuerTokenId: c.issuerTokenId },
    { runnerId: LAPTOP, threadId: undefined, kind: 'instructions', args: { action: 'set', text: 'Write plainly.' }, issuerTokenId: s.tokenId },
  );
  const now = () => call(s.ctx, mcpThreads.instructionsNow, { tokenId: s.tokenId, commandId });
  assert.deepEqual(await now(), { state: 'pending' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: true, result: JSON.stringify({ instructions: { text: 'Write plainly.\n' } }) });
  assert.deepEqual(await now(), { state: 'done', text: 'Write plainly.\n', changed_outside: false });
  // The text it was sent isn't kept once it's done.
  assert.equal(s.rows('commands').find((r) => r._id === commandId)!.args.text, undefined);

  const read = await call(s.ctx, mcpThreads.instructions, { tokenId: s.tokenId });
  assert.deepEqual(s.rows('commands').find((r) => r._id === read.commandId)!.args, { action: 'get' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: read.commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: read.commandId, ok: true, result: JSON.stringify({ instructions: { text: 'edited', outside: true } }) });
  assert.deepEqual(await call(s.ctx, mcpThreads.instructionsNow, { tokenId: s.tokenId, commandId: read.commandId }), { state: 'done', text: 'edited', changed_outside: true });

  await assert.rejects(call(s.ctx, mcpThreads.instructions, { tokenId: s.tokenId, text: 'x'.repeat(20_001) }), /at most 20,000 characters/);
  const other = await s.ctx.db.insert('tokens', { hash: 'h2', name: 'Safari', kind: 'browser', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  await assert.rejects(call(s.ctx, mcpThreads.instructionsNow, { tokenId: other, commandId }), /No such request/);
  await s.ctx.db.patch(s.tokenId, { revokedAt: Date.now() });
  await assert.rejects(call(s.ctx, mcpThreads.instructions, { tokenId: s.tokenId, text: 'hi' }), /has ended/);
});

test('changing the standing instructions is refused when there is no main Mac, and a runner\'s refusal is passed on', async () => {
  const s = await setup();
  const laptop = s.rows('runners').find((r) => r.runnerId === LAPTOP)!;
  const { commandId } = await call(s.ctx, mcpThreads.instructions, { tokenId: s.tokenId, text: '' });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: false, note: "This runner doesn't keep standing instructions." });
  assert.deepEqual(await call(s.ctx, mcpThreads.instructionsNow, { tokenId: s.tokenId, commandId }), { state: 'failed', note: "This runner doesn't keep standing instructions." });
  await s.ctx.db.patch(laptop._id, { byOwner: false });
  await assert.rejects(call(s.ctx, mcpThreads.instructions, { tokenId: s.tokenId }), /can't find the main Mac/);
});
