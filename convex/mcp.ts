// Threadbear as an MCP server, so an agent outside it (claude.ai, Claude
// Code in a terminal, Claude Desktop) can list threads, read them, send
// them messages, start new ones, choose the login each runs on, and read or
// change the standing instructions. The server is `https://<deployment>.convex.site/mcp`;
// http.ts registers its routes. docs/convex-backend.md, "The MCP server".
//
// @convex-dev/mcp does the protocol and the OAuth 2.1 sign-in that claude.ai
// connectors use: it sends the browser to the website's /connect page
// (web/src/connect.tsx), which shows who is asking and calls `authorize`
// below. The tools themselves are the internal functions in mcpThreads.ts.
//
// Who a connection acts for: this deployment has one owner and no user
// accounts. A phone or browser proves it is the owner's with a token
// (tokens.ts), and any good token sees every thread. The functions here
// that approve, list or revoke connections take a browser token and check
// it first. A connection's user id is the `tokens` row id of the browser
// that allowed it. A message it sends is queued as issued by that token
// (phone.ts `queue`), so the runner runs it only while that sign-in is good,
// and revoking the browser in Settings stops the connection too.
import { McpServer, tool, type ToolCtx } from '@convex-dev/mcp';
import { ConvexError, v } from 'convex/values';
import { components, internal } from './_generated/api';
import { action, mutation, query, type ActionCtx } from './_generated/server';
import { checkPhoneToken } from './lib';
import { listTokens } from './tokens';
import { createdResult, effort, instructionsResult, loginList, readResult, sentResult, switchedResult, threadList } from './mcpThreads';

const READ = 'threads:read';
const WRITE = 'threads:write';
// What each scope lets a connection do, as the /connect page words it.
const SCOPES = {
  [READ]: 'See your threads, read their messages, read your standing instructions, and see your Claude and Codex logins and how much each has left',
  [WRITE]: 'Send messages to your threads and start new ones, which their agents act on, change the standing instructions every thread is given, and change which login a thread uses',
} as const;

const CREATE_WAIT_SECONDS = 20;
const INSTRUCTIONS_WAIT_SECONDS = 20;
const SWITCH_WAIT_SECONDS = 20;
// send_message waits this long for the thread's reply unless told otherwise,
// and never longer than WAIT_MAX_SECONDS: the whole wait is one HTTP action,
// and an MCP client gives up on a tool call that takes too long.
const WAIT_DEFAULT_SECONDS = 20;
const WAIT_MAX_SECONDS = 45;
const POLL_MS = 1500;

// The type is written out because TypeScript otherwise goes round in a
// circle: the tools call internal.mcpThreads, whose type comes from the
// generated api, which includes this file's exports.
export const mcp: McpServer = new McpServer(components.mcp, {
  name: 'threadbear',
  title: 'Threadbear',
  version: '1.0.0',
  instructions:
    "Threadbear runs the user's coding-agent threads on their own computers. Each thread is a conversation with an agent working in a folder there. Use list_threads to find a thread and get its id, read_thread to see what it said, and send_message to tell its agent something. Use create_thread to start a new one for work that no existing thread is doing. Use list_logins to see the logins threads can run on and which are at a limit, and switch_login to move a thread to another. get_standing_instructions and set_standing_instructions read and replace the instructions every thread is given. A message is acted on by that agent with the user's own access to that computer, so send only what the user asked you to. A thread's computer can be asleep: the message then waits and is delivered when it wakes.",
  consentUrl: `${process.env.CONVEX_SITE_URL}/connect`,
  // Only the redirect flow, which claude.ai and Claude Code use. The device
  // flow (an agent that can only make HTTP requests showing the user a
  // code) needs a second kind of consent page, and nothing here needs it.
  deviceFlow: false,
  scopes: SCOPES,
  tools: {
    list_threads: tool({
      description:
        "List the user's Threadbear threads, most recently active first. `list` picks which: inbox (the default: threads in use), hibernating (snoozed until later) or archived. `query` keeps only threads whose title, last reply, last request, folder or keywords contain those words. Returns each thread's id, title, status (running, starting, idle, waiting, error or stopped), whether it needs the user, and its folder. `more` is true when there are further matches: narrow the query or raise `limit` (at most 100).",
      args: {
        list: v.optional(v.union(v.literal('inbox'), v.literal('hibernating'), v.literal('archived'))),
        query: v.optional(v.string()),
        limit: v.optional(v.number()),
      },
      returns: threadList,
      annotations: { title: 'List threads', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      scope: READ,
      handler: (ctx, args, user) => ctx.runQuery(internal.mcpThreads.list, { tokenId: user.userId, ...args }),
    }),
    read_thread: tool({
      description:
        "Read one thread: its title and status, any questions its agent is waiting for the user to answer, and its newest messages, oldest first. Only what the user and the agent wrote, not tool output. `limit` is how many messages (default 10, at most 50); long threads are also cut at about 60,000 characters. When `has_more` is true, call again with `before_seq` set to the first returned message's seq for the ones before it. A message with `final_reply` is the agent's answer at the end of a turn.",
      args: { thread_id: v.string(), limit: v.optional(v.number()), before_seq: v.optional(v.number()) },
      returns: readResult,
      annotations: { title: 'Read a thread', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      scope: READ,
      handler: (ctx, args, user) => ctx.runQuery(internal.mcpThreads.read, { tokenId: user.userId, threadId: args.thread_id, ...(args.limit !== undefined ? { limit: args.limit } : {}), ...(args.before_seq !== undefined ? { beforeSeq: args.before_seq } : {}) }),
    }),
    send_message: tool({
      description:
        "Send a message to a thread's agent, as the user would type it, and wait for the reply. The agent acts on it with the user's access to their computer, so only send what the user asked for. Waits up to `wait_seconds` (default 20, at most 45). If `replied` is true, `messages` holds the agent's reply. If not, the agent is still working or the computer is asleep (`delivery` is pending): call read_thread later to get the reply, and do not send the message again.",
      args: { thread_id: v.string(), text: v.string(), wait_seconds: v.optional(v.number()) },
      returns: sentResult,
      annotations: { title: 'Message a thread', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      scope: WRITE,
      handler: async (ctx, args, user) => {
        const wait = args.wait_seconds === undefined || !Number.isFinite(args.wait_seconds) ? WAIT_DEFAULT_SECONDS : Math.max(0, Math.min(WAIT_MAX_SECONDS, args.wait_seconds));
        const { commandId, afterSeq } = await ctx.runMutation(internal.mcpThreads.send, { tokenId: user.userId, threadId: args.thread_id, text: args.text });
        const until = Date.now() + wait * 1000;
        for (;;) {
          const now = await ctx.runQuery(internal.mcpThreads.sent, { tokenId: user.userId, threadId: args.thread_id, commandId, afterSeq });
          if (now.replied || now.delivery === 'failed' || Date.now() + POLL_MS > until) return now;
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
      },
    }),
    create_thread: tool({
      description:
        "Start a new thread: an agent on the user's computer begins work on `text` at once, with the user's access to that computer, so only start what the user asked for. `text` is its whole brief: it knows nothing of this conversation. `folder` is where it works, as an absolute path or starting with ~ (list_threads shows the folders other threads use); left out, the computer's default folder. `computer` is the name of one of the user's computers, only needed to choose between several. `login` is a name from list_logins to run it on; left out, Threadbear picks one with room. `model` and `effort` are the user's defaults unless they asked for something else. When `state` is started, use read_thread with `thread_id` later to see how it went: this doesn't wait for the agent's reply. When it is pending, the computer is asleep or busy and starts the thread when it can: do not call create_thread again for it, but find it later with list_threads. When it is failed, `note` says why.",
      args: { text: v.string(), folder: v.optional(v.string()), computer: v.optional(v.string()), login: v.optional(v.string()), model: v.optional(v.string()), effort: v.optional(effort) },
      returns: createdResult,
      annotations: { title: 'Start a thread', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      scope: WRITE,
      handler: async (ctx, args, user) => {
        const { commandId } = await ctx.runMutation(internal.mcpThreads.create, { tokenId: user.userId, ...args });
        const until = Date.now() + CREATE_WAIT_SECONDS * 1000;
        for (;;) {
          const now = await ctx.runQuery(internal.mcpThreads.created, { tokenId: user.userId, commandId });
          if (now.state !== 'pending' || Date.now() + POLL_MS > until) return now;
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
      },
    }),
    get_standing_instructions: tool({
      description:
        "Read the user's standing instructions: the text Threadbear gives every agent in every thread, on every login, set in Settings > Instructions on their main Mac. `text` is \"\" when there are none. When `changed_outside` is true, the file was changed by something other than Settings or set_standing_instructions, so no agent is being given it, and `text` is what the file holds now. When `state` is pending, the Mac is asleep: try again later. When it is failed, `note` says why.",
      args: {},
      returns: instructionsResult,
      annotations: { title: 'Read the standing instructions', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      scope: READ,
      handler: (ctx, _args, user) => standingInstructions(ctx, user.userId, undefined),
    }),
    set_standing_instructions: tool({
      description:
        "Replace the user's standing instructions with `text`, only when the user asked. Every new session in every thread gets them, and running threads are told of the change before their next message, so this steers every agent the user has. It replaces the whole text: read it with get_standing_instructions first and send it back with your change. \"\" clears them. At most 20,000 characters. The answer is the text now saved. When `state` is pending, the Mac is asleep and saves it when it wakes: do not call this again for it. When it is failed, `note` says why.",
      args: { text: v.string() },
      returns: instructionsResult,
      annotations: { title: 'Change the standing instructions', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      scope: WRITE,
      handler: (ctx, args, user) => standingInstructions(ctx, user.userId, args.text),
    }),
    list_logins: tool({
      description:
        "List the Claude, Codex and other logins already set up on the user's computers, which threads run on. `name` is what switch_login and create_thread take as `login`. `state` is ok, limited (at a usage or spend limit, until `limited_until` when known), signed_out, plan_ended or unknown (no usage reading). `usage` is how much of each limit is left, as of `usage_read_at`. `inbox_threads` counts the inbox threads using it and `threads` names the newest 10. `computer` keeps only that computer's.",
      args: { computer: v.optional(v.string()) },
      returns: loginList,
      annotations: { title: 'List logins', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      scope: READ,
      handler: (ctx, args, user) => ctx.runQuery(internal.mcpThreads.logins, { tokenId: user.userId, now: Date.now(), ...args }),
    }),
    switch_login: tool({
      description:
        "Move a thread to another login on its computer, only when the user asked. `login` is a `name` from list_logins: check there first that it isn't limited. The thread stays on that login, even at a limit, until it is changed again. It takes effect from the thread's next turn and starts nothing: use send_message to have the thread carry on. Moving between providers, such as Claude to Codex, also changes the thread's model, which `model` gives. When `state` is pending, the computer is asleep or busy and switches when it can: do not call this again for it. When it is failed, `note` says why.",
      args: { thread_id: v.string(), login: v.string() },
      returns: switchedResult,
      annotations: { title: "Switch a thread's login", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scope: WRITE,
      handler: async (ctx, args, user) => {
        const { commandId } = await ctx.runMutation(internal.mcpThreads.switchLogin, { tokenId: user.userId, threadId: args.thread_id, login: args.login });
        const until = Date.now() + SWITCH_WAIT_SECONDS * 1000;
        for (;;) {
          const now = await ctx.runQuery(internal.mcpThreads.switched, { tokenId: user.userId, commandId });
          if (now.state !== 'pending' || Date.now() + POLL_MS > until) return now;
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
      },
    }),
  },
});

async function standingInstructions(ctx: ToolCtx, tokenId: string, text: string | undefined) {
  const { commandId } = await ctx.runMutation(internal.mcpThreads.instructions, { tokenId, ...(text !== undefined ? { text } : {}) });
  const until = Date.now() + INSTRUCTIONS_WAIT_SECONDS * 1000;
  for (;;) {
    const now = await ctx.runQuery(internal.mcpThreads.instructionsNow, { tokenId, commandId });
    if (now.state !== 'pending' || Date.now() + POLL_MS > until) return now;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

// The component's own consent functions (McpServer.api) find the signed-in
// user through ctx.auth, which this deployment doesn't use. So none of them
// is exported. The functions below check the caller's browser token first,
// then ask the component directly for the requests and connections.

// What the /connect page shows before the owner decides: who is asking (the
// name is the client's own claim, so the page says where it will be sent
// back to as well), and what for. Null for a request that isn't there or is
// more than ten minutes old.
export const authRequest = query({
  args: { token: v.string(), requestId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      clientName: v.optional(v.string()),
      redirectHost: v.optional(v.string()),
      status: v.union(v.literal('pending'), v.literal('approved'), v.literal('denied')),
      scopes: v.array(v.object({ name: v.string(), description: v.string() })),
    }),
  ),
  handler: async (ctx, { token, requestId }) => {
    await checkPhoneToken(ctx, token);
    const r = await ctx.runQuery(components.mcp.oauth.getAuthRequest, { requestId });
    // A device-flow request can't exist while deviceFlow is off; if one
    // ever does, this page has no way to confirm its code, so it isn't shown.
    if (!r || r.kind !== 'redirect') return null;
    let redirectHost: string | undefined;
    try {
      redirectHost = r.redirectUri ? new URL(r.redirectUri).host : undefined;
    } catch {
      redirectHost = undefined;
    }
    return {
      ...(r.clientName ? { clientName: r.clientName } : {}),
      ...(redirectHost ? { redirectHost } : {}),
      status: r.status,
      scopes: r.scopes.map((name) => ({ name, description: SCOPES[name as keyof typeof SCOPES] ?? name })),
    };
  },
});

// McpServer.api's `authorize` makes the one-use code, records the decision
// and builds the address that takes the browser back to the agent. It's the
// one consent function with no component function to call in its place, so
// `authorize` below runs its handler (`_handler` is the function a
// registered Convex function was made from; http.ts wraps static-hosting's
// routes the same way) after checking the token. getUserId answers the
// given token id without looking at ctx.auth, which is why the function
// itself must never be exported.
type Authorize = (ctx: ActionCtx, args: { requestId: string; approve: boolean }) => Promise<{ redirectUrl: string | null }>;
function componentAuthorize(tokenId: string): Authorize {
  const run = (mcp.api({ getUserId: async () => tokenId }).authorize as unknown as { _handler?: Authorize })._handler;
  if (typeof run !== 'function') throw new Error("@convex-dev/mcp's authorize can't be run after a token check: its handler isn't exposed");
  return run;
}
// A newer Convex without _handler fails the deploy here, rather than leaving
// a consent page that can't approve.
componentAuthorize('');

// Allow or Deny on the /connect page. Returns where to send the browser:
// back to the agent, with a one-use code when it was allowed.
export const authorize = action({
  // elsewhere: this browser isn't the one the agent's sign-in started in
  // (mcpHandoff.ts), so the address is saved for that one and not returned.
  args: { token: v.string(), requestId: v.string(), approve: v.boolean(), elsewhere: v.optional(v.boolean()) },
  returns: v.object({ redirectUrl: v.union(v.string(), v.null()) }),
  handler: async (ctx, { token, requestId, approve, elsewhere }): Promise<{ redirectUrl: string | null }> => {
    const tokenId: string = await ctx.runQuery(internal.mcpThreads.tokenId, { token });
    const { redirectUrl } = await componentAuthorize(tokenId)(ctx, { requestId, approve });
    // Null only for a device-flow request, and deviceFlow is off.
    if (!redirectUrl) throw new ConvexError({ kind: 'invalid', message: 'This kind of connection request is not supported.' });
    if (!elsewhere) return { redirectUrl };
    await ctx.runMutation(internal.mcpHandoff.save, { requestId, redirectUrl });
    return { redirectUrl: null };
  },
});

// The agents connected now and the API keys made, for the website's
// Connected agents page, and this server's address to give an agent. Every
// signed-in browser sees the connections any of them allowed: the component
// keeps them per token id, so this asks it once per token that isn't revoked.
export const connections = query({
  args: { token: v.string() },
  returns: v.object({
    url: v.string(),
    connections: v.array(v.object({ id: v.string(), kind: v.union(v.literal('oauth'), v.literal('apiKey')), name: v.string(), scopes: v.array(v.string()), createdAt: v.number(), lastUsedAt: v.optional(v.number()) })),
  }),
  handler: async (ctx, { token }) => {
    await checkPhoneToken(ctx, token);
    const grants = [];
    for (const t of await listTokens(ctx)) {
      if (!t.expired) grants.push(...(await ctx.runQuery(components.mcp.grants.list, { userId: t.id })));
    }
    grants.sort((a, b) => b._creationTime - a._creationTime);
    return {
      url: mcp.resource,
      connections: grants.map((g) => ({ id: g._id, kind: g.kind, name: g.name, scopes: g.scopes, createdAt: g._creationTime, ...(g.lastUsedAt !== undefined ? { lastUsedAt: g.lastUsedAt } : {}) })),
    };
  },
});

// Disconnect on that page: the connection's tokens stop working at once.
export const revokeConnection = mutation({
  args: { token: v.string(), id: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, id }) => {
    await checkPhoneToken(ctx, token);
    // grants.revoke wants the user id the connection acts for, which is the
    // token that allowed it and may not be this browser's.
    for (const t of await listTokens(ctx)) {
      const grants = await ctx.runQuery(components.mcp.grants.list, { userId: t.id });
      if (grants.some((g) => g._id === id)) await ctx.runMutation(components.mcp.grants.revoke, { userId: t.id, grantId: id });
    }
    return null;
  },
});

// The component's own way to make an API key for a user id: internal, so
// only `createApiKey` below and `npx convex run` reach it.
export const { createApiKeyForUser } = mcp.internalApi();

// An API key for an agent that takes a bearer token instead of signing in
// through the browser (`claude mcp add --header "Authorization: Bearer …"`).
// The key is in this reply and nowhere else: only its hash is stored.
export const createApiKey = action({
  args: { token: v.string(), name: v.string(), readOnly: v.optional(v.boolean()) },
  returns: v.object({ apiKey: v.string(), url: v.string() }),
  handler: async (ctx, { token, name, readOnly }): Promise<{ apiKey: string; url: string }> => {
    const tokenId: string = await ctx.runQuery(internal.mcpThreads.tokenId, { token });
    const made: { apiKey: string; url: string } = await ctx.runAction(internal.mcp.createApiKeyForUser, { userId: tokenId, name, ...(readOnly ? { scopes: [READ] } : {}) });
    return { apiKey: made.apiKey, url: made.url };
  },
});
