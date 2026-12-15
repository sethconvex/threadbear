// An MCP connection approved in a second browser (convex/mcpHandoff.ts): the
// browser that started it reads the address back to the agent for a minute.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend } from '../helpers/convex-memory.ts';

const handoff = load('mcpHandoff');

test('the starting browser gets the address once another browser has decided, for a minute, and only for its own request', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const b = memoryBackend();
  assert.equal(await call(b.ctx, handoff.ready, { requestId: 'mcp_req_one' }), null);
  await call(b.ctx, handoff.save, { requestId: 'mcp_req_one', redirectUrl: 'https://agent.example/cb?code=c1' });
  assert.equal(await call(b.ctx, handoff.ready, { requestId: 'mcp_req_one' }), 'https://agent.example/cb?code=c1');
  assert.equal(await call(b.ctx, handoff.ready, { requestId: 'mcp_req_two' }), null);
  // The request id itself isn't stored.
  assert.ok(!JSON.stringify(b.rows('mcpHandoffs')).includes('mcp_req_one'));
  t.mock.timers.tick(61_000);
  assert.equal(await call(b.ctx, handoff.ready, { requestId: 'mcp_req_one' }), null);
  // The next save sweeps the expired row.
  await call(b.ctx, handoff.save, { requestId: 'mcp_req_two', redirectUrl: 'https://agent.example/cb?code=c2' });
  assert.equal(b.rows('mcpHandoffs').length, 1);
});
