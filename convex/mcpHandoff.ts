// Approving an MCP connection from a second browser. An app such as Duet
// opens the /connect page in its own built-in browser, which isn't signed in
// to Threadbear, and its sign-in only completes if that same browser is the
// one sent back to it. So the signed-out page (web/src/connect.tsx) shows a
// link to open in a signed-in browser. Allow there calls mcp:authorize with
// `elsewhere`, which saves the address back to the agent here with `save`
// instead of going to it. The signed-out page watches `ready` for that
// address and goes there itself.
//
// The address holds the agent's one-use code, good for a minute. Anyone who
// has the request id can read it, which is no more than the request id
// already allows: the code only works with the secret the agent kept when it
// started (PKCE), and the request id is 16 random bytes that last ten minutes.
import { v } from 'convex/values';
import { internalMutation, query } from './_generated/server';
import { sha256 } from './lib';

// As long as the component keeps the code in the address (CODE_TTL_MS in @convex-dev/mcp).
const HANDOFF_MS = 60_000;
const SWEEP = 20;

export const save = internalMutation({
  args: { requestId: v.string(), redirectUrl: v.string() },
  returns: v.null(),
  handler: async (ctx, { requestId, redirectUrl }) => {
    const now = Date.now();
    for (const old of await ctx.db.query('mcpHandoffs').withIndex('by_expiresAt', (q) => q.lt('expiresAt', now)).take(SWEEP)) await ctx.db.delete('mcpHandoffs', old._id);
    await ctx.db.insert('mcpHandoffs', { requestHash: await sha256(requestId), redirectUrl, expiresAt: now + HANDOFF_MS });
    return null;
  },
});

// The address to go to once the request was decided in another browser, or
// null while it hasn't been, or after its minute. No token: the page that
// asks isn't signed in.
export const ready = query({
  args: { requestId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { requestId }) => {
    if (requestId.length > 200) return null;
    const hash = await sha256(requestId);
    const row = await ctx.db.query('mcpHandoffs').withIndex('by_request', (q) => q.eq('requestHash', hash)).first();
    return row && row.expiresAt > Date.now() ? row.redirectUrl : null;
  },
});
