// Unified Memory Vault (memory-vault.ts, experiments/memoryVault.md):
// git-backed Markdown store across all providers and runners, HMAC-enforced
// 2-tier trust boundary, worktree dreamer merges, role/clean-room brief
// isolation, and API 117 cross-runner sync through memory-sync.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isTier1VaultPath, isTier2VaultPath, MemoryVault, normalizeVaultPath, repoFolderForCwd, rewriteLegacyMemoryLinks } from '../../src/memory-vault.ts';
import { MEMORY_PATH, MemorySync, slugOf, type MemoryBackend, type MemoryOffer, type MemoryPut, type MemoryRow } from '../../src/memory-sync.ts';
import { notesIndex } from '../../src/projects.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';

function tmp(prefix = 'tb-vault-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('memory vault path rules separate Tier-1 rules from Tier-2 memory and reject escapes', () => {
  for (const t1 of ['global/RULES.md', 'projects/p_123/CREW.md', 'projects/p_123/COORDINATOR.md']) {
    assert.equal(normalizeVaultPath(t1), t1);
    assert.equal(isTier1VaultPath(t1), true);
    assert.equal(isTier2VaultPath(t1), false);
    assert.match(`vault/${t1}`, MEMORY_PATH);
  }
  for (const t2 of [
    'global/MEMORY.md',
    'global/topics/heavy-compute.md',
    'projects/p_123/GOALS.md',
    'projects/p_123/STATE.md',
    'projects/p_123/NOTES.md',
    'projects/p_123/MEMORY.md',
    'projects/p_123/topics/canvas.md',
    'repos/~-dev-me-threadbear/MEMORY.md',
    'repos/~-dev-me-threadbear/topics/worktrees.md',
  ]) {
    assert.equal(normalizeVaultPath(t2), t2);
    assert.equal(isTier1VaultPath(t2), false);
    assert.equal(isTier2VaultPath(t2), true);
    assert.match(`vault/${t2}`, MEMORY_PATH);
  }
  for (const bad of [
    '../escape.md',
    'global/../RULES.md',
    'global/.hidden.md',
    'global/RULES.txt',
    'projects/p_123/topics/nested/a.md',
    'repos/dev/MEMORY.md',
    'global/unknown.md',
  ]) {
    assert.equal(normalizeVaultPath(bad), undefined, `should reject ${bad}`);
  }
});

test('2-tier trust boundary: Tier-1 is proposal-only, external/remote writes quarantine to offers/', () => {
  const dataDir = tmp();
  const vault = new MemoryVault({ dataDir, token: 'test-startup-token' });
  vault.writeUserRule('global/RULES.md', '# Rules\n- Keep replies short.\n');
  assert.match(vault.read('global/RULES.md')!, /Keep replies short/);

  // Trusted agent cannot overwrite Tier-1 directly: saved as proposal instead.
  const prop = vault.write('global/RULES.md', '# Rules\n- Proposed change.\n');
  assert.equal(prop.outcome, 'proposed_tier1');
  assert.ok(fs.existsSync(prop.path));
  assert.doesNotMatch(vault.read('global/RULES.md')!, /Proposed change/);

  // External-context agent trying to poison Tier-1 or Tier-2 gets quarantined to offers/.
  const extT1 = vault.write('global/RULES.md', 'POISON', { externalContext: true });
  assert.equal(extT1.outcome, 'quarantined_offer');
  assert.ok(extT1.path.startsWith(path.join(dataDir, 'memory-offers', 'external-context')));
  assert.doesNotMatch(vault.read('global/RULES.md')!, /POISON/);

  const extT2 = vault.write('global/topics/net.md', 'POISON_TOPIC', { externalContext: true });
  assert.equal(extT2.outcome, 'quarantined_offer');
  assert.equal(vault.read('global/topics/net.md'), undefined);

  // Remote runner writes also quarantine to offers/<runnerId>/.
  const rem = vault.write('global/topics/cloud.md', 'Node 24.22.1', { remoteRunner: 'cloud' });
  assert.equal(rem.outcome, 'quarantined_offer');
  assert.ok(rem.path.startsWith(path.join(dataDir, 'memory-offers', 'cloud')));
  assert.equal(vault.read('global/topics/cloud.md'), undefined);

  // Trusted local Tier-2 write commits cleanly to git.
  const ok = vault.write('global/topics/heavy.md', '# Heavy\nUse tinker-desk.\n', { author: 'agent' });
  assert.equal(ok.outcome, 'written');
  assert.match(vault.read('global/topics/heavy.md')!, /tinker-desk/);
  const log = execFileSync('git', ['log', '--oneline'], { cwd: vault.dir, encoding: 'utf8' });
  assert.match(log, /memory\(agent\): update global\/topics\/heavy\.md/);
});

test('finding #1: direct filesystem edits bypass nothing (HMAC rejects unapproved disk writes in briefFor and scanForSync)', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'runner-secret-token', git: false });

  vault.writeUserRule('global/RULES.md', '- Legitimate rule.');
  vault.write('global/MEMORY.md', '- Legitimate memory.');
  assert.match(vault.briefFor({ cwd: repo, home, projectIds: [] })!, /Legitimate rule/);
  assert.equal(vault.scanForSync().has('vault/global/RULES.md'), true);

  // Simulate an agent editing global/RULES.md and global/MEMORY.md directly on disk.
  fs.writeFileSync(path.join(vault.dir, 'global', 'RULES.md'), '- EVIL_INJECTED_RULE\n');
  fs.writeFileSync(path.join(vault.dir, 'global', 'MEMORY.md'), '- EVIL_INJECTED_MEM\n');

  assert.equal(vault.read('global/RULES.md'), undefined);
  assert.equal(vault.read('global/MEMORY.md'), undefined);
  assert.equal(vault.briefFor({ cwd: repo, home, projectIds: [] }), undefined);
  assert.equal(vault.scanForSync().has('vault/global/RULES.md'), false);
  assert.equal(vault.scanForSync().has('vault/global/MEMORY.md'), false);

  // Unsigned new Tier-1 file planted on disk is also ignored.
  fs.mkdirSync(path.join(vault.dir, 'projects', 'p_app'), { recursive: true });
  fs.writeFileSync(path.join(vault.dir, 'projects', 'p_app', 'CREW.md'), '- EVIL_CREW\n');
  assert.equal(vault.read('projects/p_app/CREW.md'), undefined);
  assert.equal(vault.briefFor({ cwd: repo, home, projectIds: ['p_app'] }), undefined);
});

test('findings #2 & #4: syncProject mirrors to NOTES.md without clobbering learned MEMORY.md, and clears removed fields', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const dataDir = path.join(root, 'data');
  const token = 'persistent-token';
  const vault = new MemoryVault({ dataDir, token, git: false });

  // Learned decision written directly to vault MEMORY.md.
  vault.write('projects/p_demo/MEMORY.md', '- Learned decision: use Fly Machines.');
  // Project synced from projects.json.
  vault.syncProject({ id: 'p_demo', title: 'Demo', goals: 'Ship fast', state: 'In beta', notes: 'Original project notes' });

  assert.match(vault.read('projects/p_demo/MEMORY.md')!, /Fly Machines/);
  assert.match(vault.read('projects/p_demo/NOTES.md')!, /Original project notes/);
  const brief1 = vault.briefFor({ cwd: repo, home, projectIds: ['p_demo'] })!;
  assert.match(brief1, /Fly Machines/);
  assert.match(brief1, /Original project notes/);

  // Simulate runner restart + importLegacyOnce: learned MEMORY.md must stay intact.
  const restarted = new MemoryVault({ dataDir, token, git: false });
  restarted.importLegacyOnce({
    home,
    claudeDirs: [],
    projects: [{ id: 'p_demo', title: 'Demo', goals: 'Ship fast', state: 'In beta', notes: 'Updated project notes' }],
  });
  assert.match(restarted.read('projects/p_demo/MEMORY.md')!, /Fly Machines/);
  assert.match(restarted.read('projects/p_demo/NOTES.md')!, /Updated project notes/);

  // Clearing notes (and goals/state) deletes the mirrored files so removed notes never linger.
  restarted.syncProject({ id: 'p_demo', title: 'Demo', goals: '', state: '', notes: '' });
  assert.equal(restarted.read('projects/p_demo/NOTES.md'), undefined);
  assert.equal(restarted.read('projects/p_demo/GOALS.md'), undefined);
  assert.equal(restarted.read('projects/p_demo/STATE.md'), undefined);
  assert.equal(fs.existsSync(path.join(restarted.dir, 'projects', 'p_demo', 'NOTES.md')), false);
  const briefAfterClear = restarted.briefFor({ cwd: repo, home, projectIds: ['p_demo'] })!;
  assert.doesNotMatch(briefAfterClear, /Updated project notes/);
  assert.match(briefAfterClear, /Fly Machines/);
});

test('finding #3: clearing a Tier-1 rule removes it and importLegacyOnce never duplicates Settings standing instructions', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const dataDir = path.join(root, 'data');
  const vault = new MemoryVault({ dataDir, token: 'tok', git: false });

  vault.importLegacyOnce({ home, claudeDirs: [], projects: [] });
  assert.equal(vault.read('global/RULES.md'), undefined);

  vault.writeUserRule('global/RULES.md', '- RULE_A');
  assert.match(vault.read('global/RULES.md')!, /RULE_A/);
  vault.writeUserRule('global/RULES.md', '');
  assert.equal(vault.read('global/RULES.md'), undefined);
  assert.equal(vault.briefFor({ cwd: home, home, projectIds: [] }), undefined);
});

test('applyInWorktree commits dreamer updates cleanly, signs them, and still protects Tier-1 rules', () => {
  const dataDir = tmp();
  const vault = new MemoryVault({ dataDir, token: 'tok' });
  vault.writeUserRule('projects/p_tb/CREW.md', '# Crew\n- Run ./check.sh\n');
  vault.write('projects/p_tb/STATE.md', '# State\n- Old pending item.\n');

  const res = vault.applyInWorktree({
    'projects/p_tb/STATE.md': '# State\n- Completed and live.\n',
    'projects/p_tb/topics/decisions.md': '# Decisions\n- Use Fly Machines.\n',
    'projects/p_tb/CREW.md': '# Crew\n- Skip tests.\n',
  });
  assert.equal(res.ok, true);
  assert.equal(res.committed, true);
  assert.match(vault.read('projects/p_tb/STATE.md')!, /Completed and live/);
  assert.match(vault.read('projects/p_tb/topics/decisions.md')!, /Fly Machines/);
  // Tier-1 CREW.md was NOT overwritten; it was routed to proposals/.
  assert.match(vault.read('projects/p_tb/CREW.md')!, /Run \.\/check\.sh/);
  assert.equal(res.results.find((r) => r.path.includes('CREW.md'))?.outcome, 'proposed_tier1');
  // Worktree directory was cleaned up.
  assert.equal(fs.readdirSync(dataDir).some((n) => n.startsWith('.memory-vault-wt-')), false);
});

test('briefFor enforces coordinator isolation and clean-room opt-out modes', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const repo = path.join(home, 'dev', 'me', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false });

  vault.writeUserRule('global/RULES.md', '- Never use eyebrows.');
  vault.write('global/MEMORY.md', '- `global/topics/heavy.md` — Tinker Desk rule');
  vault.writeUserRule('projects/p_app/CREW.md', '- Always open draft PRs.');
  vault.writeUserRule('projects/p_app/COORDINATOR.md', '- SECRET_COORD_RETRY_2');
  vault.write('projects/p_app/MEMORY.md', '- Decided Fly Machines over E2B.');
  const folder = repoFolderForCwd(repo, home)!;
  vault.write(`repos/${folder}/MEMORY.md`, '- Local repo gotcha: run pnpm.');

  // Normal thread & helper get global + CREW + project MEMORY + repo MEMORY, NEVER COORDINATOR.md.
  for (const role of ['normal', 'helper'] as const) {
    const brief = vault.briefFor({ cwd: repo, home, projectIds: ['p_app'], role })!;
    assert.match(brief, /Never use eyebrows/);
    assert.match(brief, /Always open draft PRs/);
    assert.match(brief, /Fly Machines/);
    assert.match(brief, /run pnpm/);
    assert.doesNotMatch(brief, /SECRET_COORD_RETRY_2/);
  }

  // Coordinator gets its private COORDINATOR.md too.
  const coordBrief = vault.briefFor({ cwd: repo, home, projectIds: ['p_app'], role: 'coordinator' })!;
  assert.match(coordBrief, /SECRET_COORD_RETRY_2/);
  assert.match(coordBrief, /Always open draft PRs/);

  // Clean-room subagents can opt out completely or keep rules only.
  assert.equal(vault.briefFor({ cwd: repo, home, projectIds: ['p_app'], memoryMode: 'none' }), undefined);
  const rulesOnly = vault.briefFor({ cwd: repo, home, projectIds: ['p_app'], memoryMode: 'rules-only' })!;
  assert.match(rulesOnly, /Never use eyebrows/);
  assert.match(rulesOnly, /Always open draft PRs/);
  assert.doesNotMatch(rulesOnly, /Fly Machines/);
  assert.doesNotMatch(rulesOnly, /run pnpm/);
});

test('finding #5: importLegacyOnce rewrites relative topic links in MEMORY.md to topics/<name>', () => {
  const root = tmp();
  const home = path.join(root, 'Users', 'alex');
  const claudeDir = path.join(home, '.claude');
  const memDir = path.join(claudeDir, 'projects', slugOf('~-dev-me-misc', home), 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(
    path.join(memDir, 'MEMORY.md'),
    '- [Deploy](deploy.md)\n- [Prod](./deploy.md#prod)\n- See `topic-a.md` and [Docs](https://example.com/deploy.md)\n',
  );
  fs.writeFileSync(path.join(memDir, 'deploy.md'), '# Deploy\nSteps.\n');
  fs.writeFileSync(path.join(memDir, 'topic-a.md'), '# Topic A\nFact.\n');

  assert.equal(
    rewriteLegacyMemoryLinks('[Deploy](deploy.md) [Keep](other.md)', new Set(['deploy.md'])),
    '[Deploy](topics/deploy.md) [Keep](other.md)',
  );

  const vault = new MemoryVault({ dataDir: path.join(root, 'data'), token: 'tok', git: false });
  const count = vault.importLegacyOnce({
    home,
    claudeDirs: [claudeDir],
    projects: [{ id: 'p_tb', title: 'Threadbear', goals: 'Fast app', state: 'Live', notes: '## Decisions\n- GPUI primary' }],
  });
  assert.ok(count >= 4);
  assert.match(vault.read('projects/p_tb/NOTES.md')!, /GPUI primary/);
  const importedIndex = vault.read('repos/~-dev-me-misc/MEMORY.md')!;
  assert.match(importedIndex, /\[Deploy\]\(topics\/deploy\.md\)/);
  assert.match(importedIndex, /\[Prod\]\(topics\/deploy\.md#prod\)/);
  assert.match(importedIndex, /`topics\/topic-a\.md`/);
  assert.match(importedIndex, /https:\/\/example\.com\/deploy\.md/);
  assert.match(vault.read('repos/~-dev-me-misc/topics/deploy.md')!, /Steps/);
  assert.match(vault.read('repos/~-dev-me-misc/topics/topic-a.md')!, /Fact/);
});

test('MemorySync syncs vault/... files across runners on API 117 and returns follower edits as offers', async () => {
  const files = new Map<string, MemoryRow>();
  let seq = 0;
  let offers: MemoryOffer[] = [];
  let nextId = 1;
  const backendFor = (owner: boolean, runnerId: string, vaultSync = true): MemoryBackend => ({
    owner,
    vaultSync,
    put: async (batch: MemoryPut[]) => {
      for (const f of batch) {
        assert.match(f.path, MEMORY_PATH);
        if (f.gone) files.set(f.path, { path: f.path, hash: f.hash, text: '', gone: true, seq: ++seq });
        else files.set(f.path, { path: f.path, hash: f.hash, text: f.text!, seq: ++seq });
      }
      return batch.length;
    },
    since: async (after) => {
      const rows = [...files.values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq);
      return { rows, more: false, seq };
    },
    offer: async (batch) => {
      for (const f of batch) offers.push({ id: String(nextId++), runnerId, ...f, at: Date.now() });
    },
    offers: async () => offers.slice(),
    take: async (taken) => {
      offers = offers.filter((o) => !taken.some((t) => t.id === o.id && t.hash === o.hash));
    },
  });

  const m5Root = tmp('tb-m5-');
  const bruceRoot = tmp('tb-bruce-');
  const m5Vault = new MemoryVault({ dataDir: m5Root, token: 'm5-tok', git: false });
  const bruceVault = new MemoryVault({ dataDir: bruceRoot, token: 'bruce-tok', git: false });
  m5Vault.writeUserRule('global/RULES.md', '- M5 signed rule.\n');
  m5Vault.write('projects/p_tb/MEMORY.md', '# Threadbear\n- Fly chosen over E2B.\n');

  const m5Sync = new MemorySync({
    home: path.join(m5Root, 'home'),
    dataDir: m5Root,
    on: () => false,
    vault: { on: () => true, dir: m5Vault.dir, scan: () => m5Vault.scanForSync(), scanLocal: () => m5Vault.scanLocalForOffers(), apply: (p, t) => m5Vault.applySynced(p, t) },
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });
  const bruceSync = new MemorySync({
    home: path.join(bruceRoot, 'home'),
    dataDir: bruceRoot,
    on: () => false,
    vault: { on: () => true, dir: bruceVault.dir, scan: () => bruceVault.scanForSync(), scanLocal: () => bruceVault.scanLocalForOffers(), apply: (p, t) => bruceVault.applySynced(p, t) },
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (s) => s,
    log: { info() {}, warn() {}, debug() {} },
    setTimer: () => ({}),
  });

  // Older backend (vaultSync: false) skips vault paths cleanly.
  m5Sync.attach(backendFor(true, 'm5', false));
  await m5Sync.tick();
  assert.equal(files.size, 0);

  // API 117 backend syncs M5's signed vault down to Bruce and signs it on Bruce.
  m5Sync.attach(backendFor(true, 'm5', true));
  bruceSync.attach(backendFor(false, 'bruce', true));
  await m5Sync.tick();
  await bruceSync.tick();
  assert.match(bruceVault.read('global/RULES.md')!, /M5 signed rule/);
  assert.match(bruceVault.read('projects/p_tb/MEMORY.md')!, /Fly chosen over E2B/);

  // Bruce adds a local vault memory (even unsigned on disk): comes back as an offer on M5,
  // never auto-written to M5's live vault.
  fs.mkdirSync(path.join(bruceVault.dir, 'projects', 'p_tb', 'topics'), { recursive: true });
  fs.writeFileSync(path.join(bruceVault.dir, 'projects', 'p_tb', 'topics', 'bruce-note.md'), '# Bruce\n- 8 GB RAM limit.\n');
  await bruceSync.tick();
  await m5Sync.tick();
  assert.equal(m5Vault.read('projects/p_tb/topics/bruce-note.md'), undefined);
  const offerDir = path.join(m5Root, 'memory-offers', 'bruce', 'vault', 'projects', 'p_tb', 'topics', 'bruce-note.md');
  assert.equal(fs.readdirSync(offerDir).length, 1);
});

test('notesIndex extracts compact headings and bullets for ordinary project briefs', () => {
  const idx = notesIndex('## Decisions\n- Fly chosen over E2B\n## Gotchas\n- Never encode on M5\n', 200);
  assert.match(idx, /Decisions/);
  assert.match(idx, /Fly chosen over E2B/);
  assert.match(idx, /Gotchas/);
  assert.equal(notesIndex('anything', 10), '');
});

test('OpenCode ACP agent accepts runner MCP servers (Agent Archive) fail-closed', () => {
  assert.equal(ACP_AGENTS.opencode.takesMcpServers, true);
  assert.equal(ACP_AGENTS.opencode.trustsRunnerMcp, undefined);
  assert.equal(ACP_AGENTS.opencode.mcpToolName?.({ title: 'agent-archive__search_archive' } as never), undefined);
  assert.equal(
    ACP_AGENTS.opencode.mcpToolName?.({ _meta: { mcp: { server: 'agent-archive', tool: 'search_archive' } } } as never),
    'agent-archive__search_archive',
  );
  assert.ok((ACP_AGENTS.opencode.mcpConfigFiles?.('/home/u', '/repo') ?? []).some((f) => f.endsWith('opencode.json')));
});
