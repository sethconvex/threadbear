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
  const send = (o) => ws.send(JSON.stringify({ jsonrpc: '2.0', ...o }));
  send({ method: 'auth.challenge', params: { version: 1, nonce, port: channel.port } });
  ws.on('message', (raw) => {
    const { id, method, params: p } = JSON.parse(raw);
    if (!authed) {
      if (method !== 'auth.prove' || !isNonce(p.nonce) || p.proof !== authProof(KEY, 'client', nonce, p.nonce, channel)) return ws.close(4401);
      authed = true;
      return send({ id, result: { proof: authProof(KEY, 'runner', nonce, p.nonce, channel) } });
    }
    if (method === 'threads.list') return send({ id, result: { threads: [thread] } });
    if (method === 'threads.send') {
      if (p.threadId !== 't1' || p.text !== 'Which layout should I land?\nGrid' || p.answers?.[0]?.answer !== 'Grid') return send({ id, error: { code: -32602, message: 'No such thread' } });
      send({ id, result: { turnId: 'turn_1' } });
      return send({ method: 'thread.updated', params: { thread: { ...thread, status: 'running', waitState: 'working', asks: undefined, asksSeq: undefined } } });
    }
    send({ id, result: {} });
  });
});
console.log('ready');
