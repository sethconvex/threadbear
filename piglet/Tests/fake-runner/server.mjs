import { createRequire } from 'node:module';
import { authProof, isNonce, newNonce } from '../../../runner/src/rpc-auth.ts';
const { WebSocketServer } = createRequire(new URL('../../../package.json', import.meta.url))('ws');
import fs from 'node:fs';
const KEY = 'made-up-test-key';
// node server.mjs <port> <empty folder>
if (process.argv[3]) {
  fs.mkdirSync(`${process.argv[3]}/secrets`, { recursive: true });
  fs.writeFileSync(`${process.argv[3]}/secrets/runner-token`, KEY + '\n', { mode: 0o600 });
  fs.writeFileSync(`${process.argv[3]}/runner.json`, JSON.stringify({ port: Number(process.argv[2]) }));
}
const wss = new WebSocketServer({ host: '127.0.0.1', port: Number(process.argv[2]) });
const channel = { server: 'primary', port: Number(process.argv[2]) };
wss.on('connection', (ws) => {
  const nonce = newNonce();
  let authed = false;
  const thread = { id: 't1', title: 'Pick a look', status: 'idle', waitState: 'needsYou', needs: 'you', asksSeq: 7,
    asks: [{ action: 'Which layout should I land?', options: ['Grid', 'List'], suggested: 0 }] };
  const read = { id: 't4', title: 'Tidy up', status: 'idle', waitState: 'needsYou', needsYou: true, needs: 'nothing', lastSeq: 9, preview: 'Done' };
  const answer = [
    { seq: 7, type: 'assistant.text', turnId: 'a', itemId: 'i', text: 'Working on it' },
    { seq: 8, type: 'assistant.text', turnId: 'a', itemId: 'j', text: 'All **tidy**.', final: true },
    { seq: 9, type: 'turn.completed', turnId: 'a', outcome: 'completed', needs: 'nothing', next: ['Tidy the rest'] },
  ];
  const carded = { id: 't2', title: 'Clean up', status: 'waiting', waitState: 'card' };
  const log = [
    { seq: 1, type: 'approval.requested', approvalId: 'old', name: 'Bash', title: 'Run', input: { command: 'ls' }, options: ['allow', 'deny'] },
    { seq: 2, type: 'approval.resolved', approvalId: 'old', decision: 'allow' },
    { seq: 3, type: 'approval.requested', approvalId: 'a1', name: 'Bash', title: 'Run', input: { command: 'rm -rf build' }, options: ['allow', 'allowAlways', 'deny'] },
    { seq: 4, type: 'question.requested', approvalId: 'q1', questions: [{ question: 'Which one?', multiSelect: false, options: [{ label: 'Left' }, { label: 'Right' }] }] },
  ];
  const open = new Set(['a1', 'q1']);
  const send = (o) => ws.send(JSON.stringify({ jsonrpc: '2.0', ...o }));
  send({ method: 'auth.challenge', params: { version: 1, nonce, port: channel.port } });
  ws.on('message', (raw) => {
    const { id, method, params: p } = JSON.parse(raw);
    if (!authed) {
      if (method !== 'auth.prove' || !isNonce(p.nonce) || p.proof !== authProof(KEY, 'client', nonce, p.nonce, channel)) return ws.close(4401);
      authed = true;
      return send({ id, result: { proof: authProof(KEY, 'runner', nonce, p.nonce, channel) } });
    }
    if (method === 'threads.list') return send({ id, result: { threads: [thread, carded, read] } });
    if (method === 'threads.create') return send(p.text ? { id, result: { thread: { id: 't3', title: p.text, status: 'running', waitState: 'working' } } } : { id, error: { code: -32602, message: 'text is required' } });
    if (method === 'threads.events' && p.threadId === 't4') return send({ id, result: { events: answer } });
    if (method === 'threads.markSeen') {
      send({ id, result: { thread: read } });
      return send({ method: 'thread.updated', params: { thread: p.seq >= read.lastSeq ? { ...read, waitState: 'done', needsYou: false } : read } });
    }
    if (method === 'threads.events') return send({ id, result: { events: log.filter((e) => e.seq > (p.afterSeq ?? 0) && e.seq < (p.beforeSeq ?? Infinity)).slice(-(p.limit ?? 500)) } });
    if (method === 'approvals.respond') {
      if (!open.delete(p.approvalId)) return send({ id, error: { code: -32602, message: 'No such card' } });
      log.push({ seq: log.length + 1, type: 'approval.resolved', approvalId: p.approvalId, decision: p.decision, message: p.message, answers: p.answers });
      send({ id, result: {} });
      return send({ method: 'thread.updated', params: { thread: open.size ? carded : { ...carded, status: 'running', waitState: 'working' } } });
    }
    if (method === 'threads.send') {
      if (p.threadId !== 't1' || p.text !== 'Which layout should I land?\nGrid' || p.answers?.[0]?.answer !== 'Grid') return send({ id, error: { code: -32602, message: 'No such thread' } });
      send({ id, result: { turnId: 'turn_1' } });
      return send({ method: 'thread.updated', params: { thread: { ...thread, status: 'running', waitState: 'working', asks: undefined, asksSeq: undefined } } });
    }
    send({ id, result: {} });
  });
});
// Next port up: the first two connections stall, one before the challenge and one after the proof, as a busy runner's do.
let stalled = 0;
const slow = new WebSocketServer({ host: '127.0.0.1', port: channel.port + 1 });
slow.on('connection', (ws) => {
  const nth = ++stalled, nonce = newNonce(), there = { ...channel, port: channel.port + 1 };
  if (nth === 1) return;
  ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'auth.challenge', params: { version: 1, nonce, port: there.port } }));
  ws.once('message', (raw) => {
    const { id, params: p } = JSON.parse(raw);
    if (nth > 2) ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: { proof: authProof(KEY, 'runner', nonce, p.nonce, there) } }));
  });
});
console.log('ready');
