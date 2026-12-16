// Session-only MCP sharing. The runner owns the service and never edits a CLI's
// config. A new session replaces that thread's grant, not its pending decisions.
import { providerAccess, remoteConnection, remoteAgent } from './shared-runners.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { RunnerMcpServer } from './agent-plugins.ts';
import { atomicWriteFileSync } from './fsutil.ts';
import { makeLayout } from './connector-engine/src/layout.ts';
import { loadConfig, type AgentConfig } from './connector-engine/src/config.ts';
import { loadSettings } from './connector-engine/src/settings.ts';
import type { RunningServer } from './connector-engine/src/server.ts';
import type { ApprovalRecord } from './connector-engine/src/db.ts';
import { silentLogger } from './connector-engine/src/log.ts';

type Options = {
  home: string;
  canUse?: (threadId: string) => boolean;
  ask?: (threadId: string, record: ApprovalRecord, signal: AbortSignal) => Promise<'allow' | 'deny' | 'expired'>;
  open?: (url: string) => Promise<void>;
  port?: number;
};
const preferences = z.object({
  dismissed: z.boolean().default(false),
  services: z.array(z.string()).default([]),
  hidden: z.array(z.string()).default([]),
});
type Preferences = z.infer<typeof preferences>;
type Host =
  | { state: 'remote'; client: NonNullable<ReturnType<typeof remoteConnection>> }
  | { state: 'available' }
  | { state: 'starting' }
  | { state: 'running'; server: RunningServer; scope: ReturnType<typeof providerAccess> }
  | { state: 'error'; error: string };
type Match = { id: string; service: string; provider: string; action: string; evidence: string; login: string; address: string; checkedAt: number };
type Grant = { threadId: string; agent: AgentConfig; key: string };
export type ProbeCodex = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const digest = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const labelsSchema = z.array(z.object({ id: z.string().min(1), name: z.string().min(1), type: z.string().optional() }));

export function findLabelMatch(a: unknown, b: unknown): number | undefined {
  const normalized = (labels: unknown) => {
    const parsed = labelsSchema.safeParse(labels);
    if (!parsed.success || parsed.data.filter((l) => l.type === 'user').length < 3 || new Set(parsed.data.map((l) => l.id)).size !== parsed.data.length)
      return;
    return parsed.data.map((l) => JSON.stringify([l.id, l.name, l.type])).sort();
  };
  const x = normalized(a),
    y = normalized(b);
  return x && y && x.length === y.length && x.every((v, i) => v === y[i]) ? x.length : undefined;
}

function readResult(r: unknown): Record<string, unknown> {
  const result = z
    .object({ isError: z.boolean().nullish(), structuredContent: z.unknown().optional(), content: z.array(z.unknown()).optional() })
    .parse(r);
  if (result.isError) throw new Error('The provider could not check this action.');
  const text = z.object({ text: z.string() }).safeParse(result.content?.[0]);
  return z.record(z.string(), z.unknown()).parse(result.structuredContent ?? (text.success ? JSON.parse(text.data.text) : {}));
}

export class SharedConnectors {
  private opts: Options;
  private root: string;
  private file: string;
  private host: Host = { state: 'available' };
  private prefs: Preferences;
  private grants = new Map<string, Grant>();
  private byThread = new Map<string, Grant>();
  private showing = new Map<string, AbortController>();
  private matches = new Map<string, Match>();
  private checking = new Set<string>();
  private changing = false;
  private stopped = false;

  constructor(opts: Options) {
    this.opts = opts;
    this.root = path.join(opts.home, 'secrets', 'shared-connectors');
    this.file = path.join(this.root, 'choices.json');
    try {
      this.prefs = preferences.parse(fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {});
    } catch {
      this.prefs = preferences.parse({ dismissed: true });
      this.host = { state: 'error', error: 'Could not read shared connector choices.' };
    }
  }

  private layout() {
    return makeLayout({ root: this.root, configDir: path.join(this.root, 'config') });
  }

  private catalog() {
    const layout = this.layout();
    const config = loadConfig(layout);
    // Commands belong to the existing plugin trust flow. Hosts only add
    // HTTPS servers and the built-in Google helper here.
    if (config.upstreams.some((s) => s.type === 'stdio')) throw new Error('Use Settings › Plugins for local commands.');
    if (!fs.existsSync(path.join(layout.configDir, 'agents.json'))) config.agents = [];
    return config;
  }

  status() {
    const gmail = this.host.state === 'running' ? this.host.server.manager.get('gmail') : undefined;
    for (const [id, m] of this.matches) if (gmail?.state !== 'ready' || gmail.accountEmail?.toLowerCase() !== m.address) this.matches.delete(id);
    if (this.host.state === 'remote')
      return { state: 'remote', origin: this.host.client.origin, offered: false, services: [], matches: [], error: undefined };
    let services;
    try {
      const live = this.host.state === 'running' ? Object.values(this.host.server.manager.statuses()) : [];
      services = this.catalog().upstreams.map(({ id, title }) => {
        const s = live.find((c) => c.id === id);
        return { id, title, state: s?.state ?? 'disabled', enabled: this.prefs.services.includes(id), message: s?.message, tools: s?.tools };
      });
      // Keep Remove available even if the next start can't load provider rules.
      if (this.host.state !== 'running') providerAccess(this.root);
    } catch {
      return { state: 'error', error: 'Check the shared connector configuration.', services: services ?? [], matches: [], offered: false };
    }
    return {
      state: this.host.state,
      offered: !this.prefs.dismissed && !this.prefs.services.length,
      services,
      error: this.host.state === 'error' ? this.host.error : undefined,
      matches: [...this.matches.values()].map(({ id, service, provider, action, evidence }) => ({
        id,
        service,
        provider,
        action,
        evidence,
        applied: this.prefs.hidden.includes(id),
      })),
    };
  }

  private save(next: Preferences) {
    atomicWriteFileSync(this.file, JSON.stringify(next) + '\n', 0o600);
    this.prefs = next;
  }

  async configure(p: Record<string, unknown>) {
    if (this.host.state === 'remote') throw new Error('Manage services on the shared host.');
    if (this.changing || this.host.state === 'starting' || this.stopped) throw new Error('Connectors are changing. Try again in a moment.');
    this.changing = true;
    try {
      const id = typeof p.id === 'string' ? p.id : '';
      const current = this.prefs;
      switch (p.action) {
        case 'dismiss':
          this.save({ ...current, dismissed: true });
          break;
        case 'apply':
        case 'undo': {
          this.status();
          if (!this.matches.has(id) && !(p.action === 'undo' && current.hidden.includes(id)))
            throw new Error('Check this connection again before changing it.');
          const hidden = new Set(current.hidden);
          if (p.action === 'apply') hidden.add(id);
          else hidden.delete(id);
          this.save({ ...current, hidden: [...hidden] });
          break;
        }
        case 'open': {
          if (this.host.state !== 'running' || !current.services.includes(id) || !this.opts.open) throw new Error('Connect the service first.');
          const { server } = this.host;
          const next = '/admin/connect/' + encodeURIComponent(id);
          const url = new URL(next, server.settings.publicUrl);
          if (server.settings.mode === 'local') {
            const { AdminSessions } = await import('./connector-engine/src/http.ts');
            url.pathname = '/admin/login';
            url.searchParams.set('next', next);
            url.searchParams.set('code', AdminSessions.createCode(server.store));
          }
          try {
            await this.opts.open(url.href);
          } catch {
            throw new Error('Could not open the service in your browser.');
          }
          break;
        }
        case 'enable':
        case 'disable': {
          if (!this.catalog().upstreams.some((s) => s.id === id)) throw new Error('Unknown service.');
          if (p.action === 'enable') providerAccess(this.root);
          const services = new Set(current.services);
          if (p.action === 'enable') services.add(id);
          else services.delete(id);
          if (this.host.state === 'running' && this.host.server.gateway.callsInFlight())
            throw new Error('Finish pending connector calls before changing services.');
          this.save({ ...current, dismissed: true, services: [...services], hidden: id === 'gmail' ? [] : current.hidden });
          await this.closeHost();
          await this.start();
          break;
        }
        default:
          throw new Error('Unknown connector action.');
      }
      return this.status();
    } finally {
      this.changing = false;
    }
  }

  async start() {
    if (this.stopped || this.host.state === 'running' || this.host.state === 'starting' || this.host.state === 'remote') return;
    this.host = { state: 'starting' };
    try {
      const client = remoteConnection(this.root);
      if (client) {
        this.host = { state: 'remote', client };
        return;
      }
      if (!this.prefs.services.length) {
        this.host = { state: 'available' };
        return;
      }
      const { startServer } = await import('./connector-engine/src/server.ts');
      const layout = this.layout(),
        config = this.catalog();
      const scope = providerAccess(this.root);
      config.upstreams = config.upstreams.filter((s) => this.prefs.services.includes(s.id)).map((s) => ({ ...s, enabled: true }));
      const settings = loadSettings(
        layout.settingsFile,
        {},
        this.opts.port === undefined && fs.existsSync(layout.settingsFile) ? {} : { port: this.opts.port ?? 8796 },
      );
      if (settings.mode === 'local' && settings.publicUrl !== new URL('http://' + settings.host + ':' + settings.port).origin)
        throw new Error('The local browser and the host must use the same address.');
      if (settings.mode === 'tailscale' && (!settings.publicUrl.startsWith('https://') || !settings.adminLogins.length))
        throw new Error('Set an HTTPS host and an administrator.');
      const server = await startServer({
        layout,
        config,
        settings,
        log: silentLogger,
        holdMs: 45_000,
        localAgent: (key) => {
          if (settings.mode === 'tailscale' && key.startsWith('tb1.')) return remoteAgent(this.root, settings.publicUrl, key, scope);
          const g = this.grants.get(key);
          return g && this.opts.canUse?.(g.threadId) !== false ? g.agent : undefined;
        },
        canResume: scope
          ? (agent, record) => {
              if (config.agents.includes(agent)) return true;
              const allows = (a: AgentConfig) => a.upstreams.includes('*') || a.upstreams.includes(record.upstream);
              if (!allows(agent)) return false;
              if (!agent.id.startsWith('thread-')) return true;
              // A local request may have started waiting before a provider change.
              const current = [...this.byThread.values()].find((g) => g.agent.id === agent.id);
              return !!current && this.opts.canUse?.(current.threadId) !== false && allows(current.agent);
            }
          : undefined,
        onHeld: (r) => this.offerApproval(r),
      });
      if (this.stopped) {
        await server.close();
        return;
      }
      this.host = { state: 'running', server, scope };
    } catch (e) {
      this.host = {
        state: 'error',
        error:
          (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
            ? 'The connectors port is in use. Try again after the other host closes.'
            : 'Could not start shared connections. Check the host settings and try again.',
      };
    }
  }

  private offerApproval(record: ApprovalRecord) {
    if (this.host.state !== 'running' || this.showing.has(record.id) || !this.opts.ask) return;
    const g = [...this.byThread.values()].find((x) => x.agent.id === record.agent);
    if (!g || !this.host.server.manager.get(record.upstream)) return;
    const controller = new AbortController(),
      { server } = this.host;
    this.showing.set(record.id, controller);
    void this.opts
      .ask(g.threadId, record, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted || answer === 'expired' || this.host.state !== 'running' || this.host.server !== server) return;
        server.approvals.decide(record.id, answer === 'allow' ? 'approved' : 'declined');
      })
      .catch(() => {})
      .finally(() => {
        if (this.showing.get(record.id) === controller) this.showing.delete(record.id);
      });
  }

  servers(threadId: string, provider: string, login?: string): Record<string, RunnerMcpServer> {
    if (this.stopped || !threadId || this.opts.canUse?.(threadId) === false) return {};
    if (this.host.state === 'remote') {
      const client = this.host.client;
      const key = client.sign('thread-' + digest(threadId).slice(0, 24), provider === 'grok' ? '_' : '__', provider);
      return { threadbear_shared: { kind: 'http', url: client.origin + '/mcp', headers: { Authorization: 'Bearer ' + key } } };
    }
    if (this.host.state !== 'running') return {};
    // Discard unused local grants, including abandoned pre-warmed sessions.
    for (const [id, old] of this.byThread)
      if (this.opts.canUse?.(id) === false) {
        this.byThread.delete(id);
        this.grants.delete(old.key);
      }
    const previous = this.byThread.get(threadId);
    if (previous) this.grants.delete(previous.key);
    const agent: AgentConfig = {
      id: 'thread-' + digest(threadId).slice(0, 24),
      title: provider + ' in Threadbear',
      upstreams: this.host.scope?.(provider) ?? ['*'],
      toolSeparator: provider === 'grok' ? '_' : '__',
    };
    if (provider === 'codex' && login) {
      const gmail = this.host.server.manager.get('gmail');
      const match = [...this.matches.values()].find(
        (m) => m.login === login && Date.now() - m.checkedAt < 15 * 60_000 && this.prefs.hidden.includes(m.id),
      );
      if (match && gmail?.state === 'ready' && gmail.accountEmail?.toLowerCase() === match.address) agent.omitFromList = 'gmail__list_labels';
    }
    const key = crypto.randomBytes(32).toString('base64url');
    const grant = { threadId, agent, key };
    this.byThread.set(threadId, grant);
    this.grants.set(key, grant);
    return { threadbear_shared: { kind: 'http', url: this.host.server.url + '/mcp', headers: { Authorization: 'Bearer ' + key } } };
  }

  private async closeHost() {
    const prior = this.host;
    this.host = { state: 'available' };
    for (const c of this.showing.values()) c.abort();
    this.showing.clear();
    this.grants.clear();
    this.byThread.clear();
    this.matches.clear();
    if (prior.state === 'running') await prior.server.close();
  }

  async stop() {
    this.stopped = true;
    await this.closeHost();
  }

  // Only compare the two read-only Gmail actions with the same result contract.
  // The native profile must identify the signed-in Google account as well.
  async checkCodex(login: string, request: ProbeCodex) {
    if (this.host.state !== 'running' || this.checking.has(login) || this.host.scope?.('codex', ['gmail']).length === 0) return;
    const { server } = this.host;
    const gmail = server.manager.get('gmail');
    if (
      !gmail ||
      gmail.config.type !== 'google' ||
      gmail.config.prefix !== 'gmail' ||
      gmail.config.service !== 'gmail' ||
      gmail.state !== 'ready' ||
      !gmail.accountEmail
    )
      return;
    // A recent proof can be reused within a burst of new threads. On a
    // stale or missing result both copies remain available.
    this.checking.add(login);
    try {
      const address = gmail.accountEmail.toLowerCase();
      for (const [id, m] of this.matches) if (m.login === login) this.matches.delete(id);
      const apps = z
        .object({ apps: z.array(z.object({ id: z.string(), runtimeName: z.string().nullish(), callable: z.boolean(), enabled: z.boolean() })) })
        .parse(await request('app/installed', {}));
      const candidates = apps.apps.filter((a) => a.runtimeName?.toLowerCase() === 'gmail' && a.callable && a.enabled && /^[a-zA-Z0-9_-]+$/.test(a.id));
      if (candidates.length !== 1) return;
      const app = candidates[0].id;
      const native = async (tool: string) => readResult(await request('mcpServer/tool/call', { server: 'codex_apps', tool, arguments: {} }));
      const profile = await native('gmail.get_profile');
      if (typeof profile.email !== 'string' || profile.email.toLowerCase() !== address) return;
      const labels = await native('gmail.list_labels');
      const shared = readResult(
        await server.gateway.callTool(
          { agent: { id: 'compare', title: 'Check duplicate tools', upstreams: ['gmail'], toolSeparator: '__' }, tailscaleLogin: null },
          'gmail__list_labels',
          {},
        ),
      );
      const count = findLabelMatch(shared.labels, labels.labels);
      if (!count || this.host.state !== 'running' || this.host.server !== server || gmail.accountEmail?.toLowerCase() !== address) return;
      const id = digest(JSON.stringify([login, app, address, 'list_labels']));
      this.matches.set(id, {
        id,
        service: 'Gmail · ' + address,
        provider: 'Codex',
        action: 'List labels',
        evidence: 'Both connections found the same ' + count + ' labels.',
        login,
        address,
        checkedAt: Date.now(),
      });
    } finally {
      this.checking.delete(login);
    }
  }
}
