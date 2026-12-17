// /connect: where an agent outside Threadbear (claude.ai, Claude Code) is
// let in to the backend's MCP server (convex/mcp.ts), and where the ones
// let in are listed.
//
// With ?request=<id> it's the consent page. An agent that starts connecting
// is sent here by the MCP server's /mcp/oauth/authorize, and Allow or Deny
// calls mcp:authorize, which answers with the address to send the browser
// back to. Without a request it lists the connected agents and API keys
// (mcp:connections), with Disconnect and a form that makes an API key.
//
// Those need a signed-in browser, since the functions take its token. An
// app's own built-in browser isn't signed in, and the app's sign-in only
// completes if that same browser is sent back to it. So signed out, a
// request's page is ConnectSignedOut: it gives a link to open in a signed-in
// browser, where Allow saves the way back (convex/mcpHandoff.ts) instead of
// following it, and this page follows it when it appears.
import { useEffect, useState, type ReactNode } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { api } from '../../convex/_generated/api';
import { go } from './route';
import { day } from './format';

const SCOPE_WORDS: Record<string, string> = { 'threads:read': 'read', 'threads:write': 'send messages, start threads, switch logins and change your standing instructions' };

function Page({ children }: { children: ReactNode }) {
  return (
    <main className="signin connect">
      <img src="/icon.png" alt="" width={72} height={72} />
      {children}
    </main>
  );
}

// What a failed call says: the backend's own words when it refused, else
// that it couldn't be reached.
function problem(e: unknown): string {
  if (e instanceof ConvexError) {
    const data = e.data as { message?: string } | string;
    return typeof data === 'string' ? data : (data.message ?? 'Threadbear refused that.');
  }
  return 'Threadbear couldn’t be reached. Check the connection and try again.';
}

/** The request a /connect address is about, if it names one. */
export function connectRequestId(): string | null {
  return new URLSearchParams(location.search).get('request');
}

// In the address ConnectSignedOut hands to the signed-in browser: Allow
// there saves the way back for the browser that started, and stays put.
const ELSEWHERE = 'elsewhere';

export function ConnectSignedOut({ requestId }: { requestId: string }) {
  const back = useQuery(api.mcpHandoff.ready, { requestId });
  useEffect(() => {
    if (back) window.location.assign(back);
  }, [back]);
  const link = `${location.origin}/connect?request=${encodeURIComponent(requestId)}&${ELSEWHERE}=1`;
  return (
    <Page>
      <h1>Approve this in your own browser</h1>
      {back ? (
        <p>Approved. Going back…</p>
      ) : (
        <>
          <p>This browser isn’t signed in to Threadbear, so it can’t approve the connection. Open this link in a browser that is, such as the one you use for the Threadbear website, and press Allow there.</p>
          <Copyable text={link} what="the link" />
          <p className="muted small">
            <span className="spinner" /> Waiting. This page carries on by itself once you’ve allowed it. The link lasts ten minutes.
          </p>
        </>
      )}
    </Page>
  );
}

export function ConnectPage({ token }: { token: string }) {
  const requestId = connectRequestId();
  return requestId ? <Consent token={token} requestId={requestId} /> : <Connections token={token} />;
}

function Consent({ token, requestId }: { token: string; requestId: string }) {
  const request = useQuery(api.mcp.authRequest, { token, requestId });
  const authorize = useAction(api.mcp.authorize);
  // Which button was pressed, while its answer is on its way: both are
  // disabled until then, and the page leaves for the agent when it lands.
  const [deciding, setDeciding] = useState<'allow' | 'deny' | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const elsewhere = new URLSearchParams(location.search).has(ELSEWHERE);
  // Decided here for a request another browser started: what was chosen.
  const [handedBack, setHandedBack] = useState<'allowed' | 'denied' | null>(null);
  if (handedBack)
    return (
      <Page>
        <h1>{handedBack === 'allowed' ? 'Allowed' : 'Denied'}</h1>
        <p className="muted">Go back to the app you were connecting. It carries on by itself.</p>
      </Page>
    );
  if (request === undefined)
    return (
      <Page>
        <h1>Threadbear</h1>
        <p>Loading…</p>
      </Page>
    );
  if (request === null || request.status !== 'pending')
    return (
      <Page>
        <h1>This request has ended</h1>
        <p className="muted">A request to connect lasts ten minutes and can be answered once. Start connecting again from your agent.</p>
      </Page>
    );
  const decide = async (approve: boolean) => {
    setDeciding(approve ? 'allow' : 'deny');
    setFailed(null);
    try {
      const { redirectUrl } = await authorize({ token, requestId, approve, ...(elsewhere ? { elsewhere: true } : {}) });
      if (redirectUrl) window.location.assign(redirectUrl);
      else setHandedBack(approve ? 'allowed' : 'denied');
    } catch (e) {
      setFailed(problem(e));
      setDeciding(null);
    }
  };
  const canSend = request.scopes.some((s) => s.name === 'threads:write');
  return (
    <Page>
      <h1>Connect an agent to Threadbear?</h1>
      <p>
        <b>{request.clientName ?? 'An agent'}</b> is asking to:
      </p>
      <ul className="connect-scopes">
        {request.scopes.map((s) => (
          <li key={s.name}>{s.description}</li>
        ))}
      </ul>
      {canSend ? <p className="muted small">A message it sends is acted on by that thread’s agent, with that thread’s access to your computer. A thread it starts has the access your new threads normally get. Standing instructions it saves are given to every thread.</p> : null}
      <p className="muted small">
        The name is the agent’s own word for itself. {request.redirectHost ? <>Allowing sends you back to <b>{request.redirectHost}</b>. </> : null}
        Only allow this if you started connecting an agent yourself just now.
      </p>
      {request.redirectHost && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(request.redirectHost) ? <p className="muted small">That address is a program on the computer this browser is on, such as Claude Code in a terminal there.</p> : null}
      {failed ? <p className="connect-failed">{failed}</p> : null}
      <div className="connect-buttons">
        <button className="btn" disabled={deciding !== null} title="Refuse, and go back to the agent" onClick={() => void decide(false)}>
          {deciding === 'deny' ? <span className="spinner" /> : null}
          Deny
        </button>
        <button className="btn primary" disabled={deciding !== null} title="Let this agent use your threads, and go back to it" onClick={() => void decide(true)}>
          {deciding === 'allow' ? <span className="spinner" /> : null}
          Allow
        </button>
      </div>
    </Page>
  );
}

function Connections({ token }: { token: string }) {
  const data = useQuery(api.mcp.connections, { token });
  const revoke = useMutation(api.mcp.revokeConnection);
  const createApiKey = useAction(api.mcp.createApiKey);
  // The connection whose Disconnect is on its way.
  const [revoking, setRevoking] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [making, setMaking] = useState(false);
  // A key just made: shown once, as the backend keeps only its hash.
  const [made, setMade] = useState<{ apiKey: string; url: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (!data)
    return (
      <Page>
        <h1>Connected agents</h1>
        <p>Loading…</p>
      </Page>
    );
  const disconnect = async (id: string) => {
    setRevoking(id);
    setFailed(null);
    try {
      await revoke({ token, id });
    } catch (e) {
      setFailed(problem(e));
    }
    setRevoking(null);
  };
  const make = async () => {
    setMaking(true);
    setFailed(null);
    try {
      setMade(await createApiKey({ token, name: name.trim() || 'API key', readOnly }));
      setName('');
    } catch (e) {
      setFailed(problem(e));
    }
    setMaking(false);
  };
  return (
    <Page>
      <h1>Connected agents</h1>
      <p className="muted">Agents outside Threadbear, such as Claude, can list your threads, read them, send them messages, start new ones and change which login a thread uses through this address. Add it to the agent as a custom connector or MCP server, and it will bring you back here to allow it.</p>
      <Copyable text={data.url} what="the address" />
      {data.connections.length ? (
        <ul className="connect-list">
          {data.connections.map((c) => (
            <li key={c.id}>
              <span className="connect-name">
                <b>{c.name}</b>
                <span className="muted small">
                  {c.kind === 'apiKey' ? 'API key' : 'Signed in'} · can {c.scopes.map((s) => SCOPE_WORDS[s] ?? s).join(' and ')} · added {day(new Date(c.createdAt).toISOString())}
                  {c.lastUsedAt ? ` · last used ${day(new Date(c.lastUsedAt).toISOString())}` : ' · never used'}
                </span>
              </span>
              <button className="btn danger" disabled={revoking !== null} title="Stop this agent using your threads" onClick={() => void disconnect(c.id)}>
                {revoking === c.id ? <span className="spinner" /> : null}
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing is connected yet.</p>
      )}
      <h2>API key</h2>
      <p className="muted small">For an agent that takes a key instead of signing in through the browser, such as Claude Code in a terminal.</p>
      <form
        className="connect-key"
        onSubmit={(e) => {
          e.preventDefault();
          void make();
        }}
      >
        <input value={name} maxLength={100} placeholder="What it’s for, e.g. Claude Code on my laptop" title="A name for this key, shown in the list above" aria-label="A name for this key" onChange={(e) => setName(e.target.value)} />
        <label title="A key that can list and read threads but not send them messages, start new ones or switch logins">
          <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} /> Read only
        </label>
        <button className="btn" disabled={making} title="Make a new API key">
          {making ? <span className="spinner" /> : null}
          Make a key
        </button>
      </form>
      {failed ? <p className="connect-failed">{failed}</p> : null}
      {made ? (
        <div className="connect-made">
          <p>This key is shown once. Copy it now.</p>
          <Copyable text={made.apiKey} what="the key" />
          <p className="muted small">In a terminal:</p>
          <Copyable text={`claude mcp add --transport http threadbear ${made.url} --header "Authorization: Bearer ${made.apiKey}"`} what="the command" />
        </div>
      ) : null}
      <p>
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            go('/');
          }}
        >
          Back to the threads
        </a>
      </p>
    </Page>
  );
}

// A line of text to copy, with the button that copies it and says so.
function Copyable({ text, what }: { text: string; what: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="connect-copy">
      <code>{text}</code>
      <button
        className="btn"
        title={`Copy ${what}`}
        // eslint-disable-next-line mikecann-lint/click-shows-progress -- copying to the clipboard is instant, and the button then says Copied
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
