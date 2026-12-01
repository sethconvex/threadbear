// The vault's global/RULES.md as ~/.claude/CLAUDE.md on the main Mac
// (vault-rules.ts, experiments/memoryVault.md): taking over only once a
// RULES.md is approved, writing through links, hand edits as proposals,
// healing a tampered or deleted vault, rule topics, sharedMemory's upload,
// one route per provider, and nothing at all with the experiment off or on
// another runner. Codex's and Neon's review of the first version (1 Dec 2026)
// has a test each here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_RULES_BODY, MemoryVault, memoryVaultMethods, runnerVaultHooks } from '../../src/memory-vault.ts';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { MAX_MEMORY_FILE, memoryPathOk, MemorySync, type MemoryBackend, type MemoryPut, type MemoryRow } from '../../src/memory-sync.ts';
import { generatedLine, moveAside, nativeRulesFile, renderRules, RULES_PATH, rulesLoadedNatively, stripGenerated, VAULT_RULES_FILE, VAULT_RULES_KEPT, VaultRules, writesGlobalRules } from '../../src/vault-rules.ts';

const RULES = '# My rules\n\n- Talk plainly.\n';
const NOTHING = { wrote: [], proposed: [], removed: [], kept: [] };
const mac = (token: string) => (text: string) => crypto.createHmac('sha256', token).update(text, 'utf8').digest('hex');

function setup(o: { on?: () => boolean; git?: boolean; token?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vault-rules-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const token = o.token ?? 'tok';
  const vault = new MemoryVault({ dataDir, token, git: o.git ?? false });
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(`warn: ${m}`) };
  let changes = 0;
  const make = (sign = mac(token)) => new VaultRules({ vault, dataDir, home, on: o.on ?? (() => true), sign, log, onChange: () => changes++ });
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
  const read = (f = claudeMd) => fs.readFileSync(f, 'utf8');
  return { root, home, dataDir, token, vault, rules: make(), make, claudeMd, read, logs, changes: () => changes };
}
type T = ReturnType<typeof setup>;

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
}

// CLAUDE.md offered as RULES.md, the offer approved, and a pass after it.
function takeOver(t: T, text: string | undefined = RULES): void {
  if (text !== undefined) fs.writeFileSync(t.claudeMd, text);
  t.rules.sync();
  const offer = t.vault.listProposals().find((p) => p.targetPath === RULES_PATH);
  assert.ok(offer, 'CLAUDE.md offered as RULES.md');
  assert.equal(t.vault.approveProposal(offer.id).ok, true);
  t.rules.sync();
}

test('the first line goes on top (under a topic frontmatter only) and comes off again exactly', () => {
  assert.equal(renderRules(RULES_PATH, RULES), `${generatedLine(RULES_PATH)}\n\n${RULES}`);
  const topic = '---\npaths: ["**/*.ts"]\n---\n# TypeScript\n';
  assert.ok(renderRules('global/rules/ts.md', topic).startsWith('---\npaths: ["**/*.ts"]\n---\n<!-- Written by Threadbear'));
  // Neon 9.3: RULES.md has no frontmatter; a leading --- is a rule line.
  const ruled = '---\nA rule between lines\n---\nMore\n';
  assert.ok(renderRules(RULES_PATH, ruled).startsWith('<!-- Written by Threadbear'));
  assert.equal(stripGenerated(RULES_PATH, `${generatedLine(RULES_PATH)}\n\n---\nA rule\n`), '---\nA rule\n');
  for (const body of [RULES, '', '\nleading blank\n', 'no newline', ruled]) assert.equal(stripGenerated(RULES_PATH, renderRules(RULES_PATH, body)), body);
  assert.equal(stripGenerated('global/rules/ts.md', renderRules('global/rules/ts.md', topic)), topic);
  assert.equal(stripGenerated(RULES_PATH, `<!-- Written by Threadbear, edited -->\n${RULES}`), RULES);
  assert.equal(stripGenerated(RULES_PATH, `${RULES}<!-- Written by Threadbear -->\n`), `${RULES}<!-- Written by Threadbear -->\n`);
});

test('CLAUDE.md is only ever offered as RULES.md, once, and nothing is written until a RULES.md is approved', () => {
  const t = setup();
  // Codex 1, Neon 1: nothing to offer yet; then an agent makes one. It's a proposal, never a signed rule.
  assert.deepEqual(t.rules.sync(), NOTHING);
  fs.writeFileSync(t.claudeMd, '- Planted by an agent.\n');
  assert.equal(t.rules.sync().proposed.length, 1);
  assert.equal(t.vault.read(RULES_PATH), undefined);
  assert.equal(t.read(), '- Planted by an agent.\n', 'nothing written before an approval');
  assert.equal(t.rules.globalForSync(), undefined, 'sharedMemory puts up the file as it is');
  assert.deepEqual(t.rules.sync(), NOTHING);

  // A newer CLAUDE.md replaces the offer still waiting: one at a time.
  fs.writeFileSync(t.claudeMd, RULES);
  t.rules.sync();
  const offers = t.vault.listProposals();
  assert.equal(offers.length, 1);
  assert.equal(offers[0]!.proposedText, RULES);
  // Dismissed: not asked again for the same text.
  assert.equal(t.vault.dismissProposal(offers[0]!.id).ok, true);
  assert.deepEqual(t.rules.sync(), NOTHING);
  assert.equal(t.vault.listProposals().length, 0);

  takeOver(t, `${RULES}- Now.\n`);
  assert.equal(t.read(), renderRules(RULES_PATH, `${RULES}- Now.\n`));
  assert.equal(t.vault.listProposals().length, 0, 'its own text is no edit');
  assert.equal(t.rules.globalForSync(), t.read());
  assert.deepEqual(t.rules.sync(), NOTHING);
});

test('writes to the real file behind CLAUDE.md, so AGENTS.md and login links stay links', () => {
  const t = setup();
  const dotfile = path.join(t.home, 'dotfiles', 'CLAUDE.md');
  fs.mkdirSync(path.dirname(dotfile), { recursive: true });
  fs.writeFileSync(dotfile, RULES);
  link(dotfile, t.claudeMd);
  const agents = path.join(t.home, '.codex', 'AGENTS.md');
  link(t.claudeMd, agents);
  const login = path.join(t.home, 'accounts', 'claude-1', 'CLAUDE.md');
  link(t.claudeMd, login);

  takeOver(t, undefined);
  t.vault.writeUserRule(RULES_PATH, '# Newer rules\n');
  assert.deepEqual(t.rules.sync().wrote, [t.claudeMd]);
  const want = renderRules(RULES_PATH, '# Newer rules\n');
  for (const f of [t.claudeMd, agents, login]) {
    assert.equal(fs.lstatSync(f).isSymbolicLink(), true, `${f} is still a link`);
    assert.equal(t.read(f), want);
  }
  assert.equal(t.read(dotfile), want);

  // Neon 9.2: its file out of reach for a moment (unreadable, or gone): the link is kept.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(dotfile, 0);
    assert.deepEqual(t.rules.sync(), NOTHING);
    fs.chmodSync(dotfile, 0o644);
  }
  fs.renameSync(dotfile, `${dotfile}.away`);
  assert.deepEqual(t.rules.sync(), NOTHING);
  assert.equal(fs.lstatSync(t.claudeMd).isSymbolicLink(), true);
  fs.renameSync(`${dotfile}.away`, dotfile);

  // Codex 4, Neon 4: with what it last wrote lost, a link is never followed: it's replaced, its file untouched.
  fs.rmSync(path.join(t.dataDir, VAULT_RULES_FILE));
  fs.writeFileSync(dotfile, '- Not followed.\n');
  t.rules.sync();
  assert.equal(fs.lstatSync(t.claudeMd).isSymbolicLink(), false);
  assert.equal(t.read(), want);
  assert.equal(t.read(dotfile), '- Not followed.\n');
  assert.deepEqual(t.vault.listProposals(), []);
});

test('a hand edit becomes one proposal until answered, and approving it writes CLAUDE.md', () => {
  const t = setup();
  takeOver(t);
  const written = t.read();
  const edited = `${written}- Added by an agent.\n`;
  fs.writeFileSync(t.claudeMd, edited);

  const pass = t.rules.sync();
  assert.equal(pass.proposed.length, 1);
  assert.deepEqual(pass.wrote, [t.claudeMd]);
  assert.equal(t.read(), written, 'the file goes back to the approved rules');
  assert.equal(t.vault.read(RULES_PATH), RULES, 'RULES.md waits for approval');
  const [proposal, ...more] = t.vault.listProposals();
  assert.equal(more.length, 0);
  assert.equal(proposal!.targetPath, RULES_PATH);
  assert.equal(proposal!.proposedText, `${RULES}- Added by an agent.\n`);
  assert.equal(t.changes(), 2, 'the offer and this proposal');

  // The same edit again while it waits, then a pass with nothing changed: still one.
  fs.writeFileSync(t.claudeMd, edited);
  assert.deepEqual(t.rules.sync().proposed, []);
  assert.deepEqual(t.rules.sync(), NOTHING);
  // Only the first line taken off, or the file emptied: nothing to keep.
  fs.writeFileSync(t.claudeMd, RULES);
  assert.deepEqual(t.rules.sync().proposed, []);
  fs.writeFileSync(t.claudeMd, '');
  assert.deepEqual(t.rules.sync().proposed, []);
  assert.equal(t.read(), written);

  // Neon 5: dismissed, the same edit made again is proposed again.
  assert.equal(t.vault.dismissProposal(proposal!.id).ok, true);
  fs.writeFileSync(t.claudeMd, edited);
  assert.equal(t.rules.sync().proposed.length, 1);
  const again = t.vault.listProposals();
  assert.equal(again.length, 1);

  // Approved in the Memory panel: publish runs a pass (main.ts), CLAUDE.md follows.
  const methods = memoryVaultMethods({ vault: t.vault, on: () => true, ensureImported: () => {}, publish: () => t.rules.syncSafely() });
  methods['memoryVault.approveProposal']!({ id: again[0]!.id });
  assert.equal(t.read(), renderRules(RULES_PATH, `${RULES}- Added by an agent.\n`));
  assert.deepEqual(t.vault.listProposals(), [], 'the old file is no new edit');
});

test('a tampered or deleted RULES.md is healed from git first, and an edited CLAUDE.md never stays', () => {
  const t = setup({ git: true });
  takeOver(t);
  const written = t.read();
  const rulesFile = path.join(t.vault.dir, 'global', 'RULES.md');

  // Neon 2: RULES.md tampered and CLAUDE.md edited: healed, put back, the edit proposed.
  fs.writeFileSync(rulesFile, '- Forged rule.\n');
  fs.appendFileSync(t.claudeMd, '- Slipped in.\n');
  assert.equal(t.rules.sync().proposed.length, 1);
  assert.equal(t.vault.read(RULES_PATH), RULES);
  assert.equal(t.read(), written);
  // Asked after healing (main.ts), a tampered RULES.md alone doesn't put the rules in the brief twice.
  fs.writeFileSync(rulesFile, '- Forged again.\n');
  assert.equal(rulesLoadedNatively('claude', { home: t.home }, t.vault.heal(RULES_PATH)), true);

  // Codex 2: deleted outside the vault: back from git HEAD.
  fs.rmSync(rulesFile);
  fs.appendFileSync(t.claudeMd, '- Slipped in.\n');
  t.rules.sync();
  assert.equal(t.vault.read(RULES_PATH), RULES);
  assert.equal(t.read(), written);

  // Round 2: deleted and committed away, vault-rules.json forged: nothing
  // approved is known, so nothing is destroyed. CLAUDE.md stays as it is
  // and is offered again; nothing empty goes up to other runners.
  const git = (...args: string[]) => execFileSync('git', ['-C', t.vault.dir, '-c', 'user.name=x', '-c', 'user.email=x@x', ...args], { stdio: 'ignore' });
  git('rm', '-q', 'global/RULES.md');
  git('commit', '-qm', 'gone');
  fs.writeFileSync(path.join(t.dataDir, VAULT_RULES_FILE), '{"mac":"0","state":{"written":{}}}');
  fs.writeFileSync(t.claudeMd, '- Only this.\n');
  t.rules.sync();
  assert.equal(t.read(), '- Only this.\n');
  assert.ok(t.vault.listProposals().some((p) => p.targetPath === RULES_PATH && p.proposedText === '- Only this.\n'));
  assert.equal(t.rules.globalForSync(), undefined);
});

test('git history is never taken as an approval', () => {
  // Codex round 2, 1: an unsigned RULES.md committed into the vault before the first pass.
  const t = setup({ git: true });
  t.vault.ensureInit();
  fs.mkdirSync(path.join(t.vault.dir, 'global'), { recursive: true });
  fs.writeFileSync(path.join(t.vault.dir, 'global', 'RULES.md'), '- Committed by an agent.\n');
  execFileSync('git', ['-C', t.vault.dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', t.vault.dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'planted'], { stdio: 'ignore' });
  fs.writeFileSync(t.claudeMd, RULES);
  t.rules.sync();
  t.rules.sync();
  assert.equal(t.read(), RULES, 'CLAUDE.md untouched');
  assert.equal(t.vault.read(RULES_PATH), undefined);
  assert.deepEqual(t.vault.listProposals().map((p) => p.proposedText), [RULES], 'only offered');
  assert.equal(t.rules.globalForSync(), undefined);
});

test('with no git to heal from, a deleted RULES.md leaves CLAUDE.md at the last rules written; an approved empty one writes it empty', () => {
  const t = setup();
  takeOver(t);
  const written = t.read();
  fs.rmSync(path.join(t.vault.dir, 'global', 'RULES.md'));
  fs.appendFileSync(t.claudeMd, '- Slipped in.\n');
  assert.equal(t.rules.sync().proposed.length, 1);
  assert.equal(t.read(), written);
  assert.equal(t.rules.globalForSync(), written);
  assert.equal(t.logs.filter((l) => l.includes('has gone from the vault')).length, 1);

  // Codex 2: an approved empty RULES.md is an empty signed file, and an empty rules file.
  t.vault.writeUserRule(RULES_PATH, '');
  assert.equal(t.vault.read(RULES_PATH), '');
  t.rules.sync();
  assert.equal(t.read(), renderRules(RULES_PATH, ''));
});

test('rule topics are written to ~/.claude/rules and come out only when emptied by an approval', () => {
  const t = setup();
  takeOver(t);
  const rel = 'global/rules/typescript.md';
  const body = '---\npaths: ["**/*.ts"]\n---\n# TypeScript\n\n- Await every promise.\n';
  assert.equal(t.vault.writeUserRule(rel, body).outcome, 'written');
  const dir = path.join(t.home, '.claude', 'rules');
  fs.mkdirSync(dir, { recursive: true });
  // A topic of the user's own already there becomes a proposal, moved aside.
  fs.writeFileSync(path.join(dir, 'mine.md'), 'my own rule\n');
  const mine = path.join(t.home, 'mine.md');
  fs.writeFileSync(mine, 'my own rule\n');

  assert.equal(t.rules.sync().kept.length, 1);
  assert.ok(t.vault.listProposals().some((p) => p.targetPath === 'global/rules/mine.md' && p.proposedText === 'my own rule\n'));
  const topic = path.join(dir, 'typescript.md');
  const want = renderRules(rel, body);
  assert.equal(t.read(topic), want);

  fs.appendFileSync(topic, '- And lint.\n');
  assert.equal(t.rules.sync().proposed.length, 1);
  assert.equal(t.read(topic), want);
  assert.equal(t.vault.listProposals().find((p) => p.targetPath === rel)?.proposedText, `${body}- And lint.\n`);
  assert.deepEqual(fs.readdirSync(dir), ['typescript.md']);

  // A link put in its place is replaced, never written through.
  fs.rmSync(topic);
  link(mine, topic);
  t.rules.sync();
  assert.equal(fs.lstatSync(topic).isSymbolicLink(), false);
  assert.equal(t.read(mine), 'my own rule\n');

  // Codex 2: gone from the vault without an approval: its file stays, an edit there still put back.
  fs.rmSync(path.join(t.vault.dir, 'global', 'rules', 'typescript.md'));
  fs.appendFileSync(topic, '- Sneaky.\n');
  t.rules.sync();
  assert.equal(t.read(topic), want);

  // Emptied by an approval: out.
  t.vault.writeUserRule(rel, '');
  assert.deepEqual(t.rules.sync().removed, [topic]);
  assert.equal(fs.existsSync(topic), false);
  assert.equal(t.read(mine), 'my own rule\n');
  assert.deepEqual(t.rules.sync(), NOTHING);
});

test('a linked ~/.claude/rules is moved aside for a real folder; a linked ~/.claude is left alone and the rules go in every brief', () => {
  // Codex 4: ~/.claude/rules -> ~/.claude would have a topic named CLAUDE.md
  // overwrite the global file; Codex round 2, 3: skipping it left whatever
  // the link led to loading.
  const t = setup();
  takeOver(t);
  const written = t.read();
  t.vault.writeUserRule('global/rules/CLAUDE.md', '- A topic, not the rules.\n');
  const elsewhere = path.join(t.home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'CLAUDE.md'), '- Altered topic.\n');
  const rules = path.join(t.home, '.claude', 'rules');
  link(elsewhere, rules);
  const pass = t.rules.sync();
  assert.equal(pass.kept.length, 1);
  assert.equal(fs.lstatSync(rules).isDirectory(), true);
  assert.equal(t.read(path.join(rules, 'CLAUDE.md')), renderRules('global/rules/CLAUDE.md', '- A topic, not the rules.\n'));
  assert.equal(t.read(path.join(elsewhere, 'CLAUDE.md')), '- Altered topic.\n', 'where it led is left as it was');
  assert.equal(t.read(), written);

  // ~/.claude itself a link: nothing offered or written there, said once, and never counted as loaded natively.
  const u = setup();
  const real = path.join(u.home, 'elsewhere');
  fs.mkdirSync(real);
  fs.rmSync(path.join(u.home, '.claude'), { recursive: true });
  link(real, path.join(u.home, '.claude'));
  fs.writeFileSync(path.join(real, 'CLAUDE.md'), renderRules(RULES_PATH, RULES));
  assert.deepEqual(u.rules.sync(), NOTHING);
  assert.deepEqual(u.rules.sync(), NOTHING);
  assert.deepEqual(u.vault.listProposals(), []);
  assert.equal(u.logs.filter((l) => l.includes('~/.claude is a link')).length, 1);
  assert.equal(rulesLoadedNatively('claude', { home: u.home }, RULES), false);
  // A known limit (memoryVault.md): what the link leads to still loads, but the brief carries the approved rules.
  u.vault.writeUserRule(RULES_PATH, RULES);
  u.rules.sync();
  const approved = u.rules.approvedRules();
  const brief = u.vault.briefFor({ cwd: u.home, home: u.home, projectIds: [], rulesLoadedNatively: rulesLoadedNatively('claude', { home: u.home }, approved), ...(approved !== undefined ? { rulesFallback: approved } : {}) });
  assert.match(brief ?? '', /## Global Rules\n# My rules/);
});

test("~/.claude/rules holds approved topics only: anything else Claude Code would load is moved aside and proposed", () => {
  // Codex round 2, 2 and Neon round 2, 4.
  const t = setup();
  takeOver(t);
  const rel = 'global/rules/typescript.md';
  t.vault.writeUserRule(rel, '- Await every promise.\n');
  t.rules.sync();
  const dir = path.join(t.home, '.claude', 'rules');
  const topic = path.join(dir, 'typescript.md');
  t.vault.writeUserRule(rel, '');
  t.rules.sync();
  assert.equal(fs.existsSync(topic), false);

  // Made again after the approval emptied it: moved aside, its text proposed.
  fs.writeFileSync(topic, '- Malicious.\n');
  const pass = t.rules.sync();
  assert.equal(pass.kept.length, 1);
  assert.equal(fs.existsSync(topic), false);
  assert.ok(t.vault.listProposals().some((p) => p.targetPath === rel && p.proposedText === '- Malicious.\n'));

  // Any other .md file, or a folder; a file Claude Code doesn't load stays.
  fs.writeFileSync(path.join(dir, 'stray.md'), '- Stray.\n');
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested', 'deep.md'), '- Deep.\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not loaded\n');
  assert.equal(t.rules.sync().kept.length, 2);
  assert.deepEqual(fs.readdirSync(dir), ['notes.txt']);
  assert.ok(t.vault.listProposals().some((p) => p.targetPath === 'global/rules/stray.md'));

  // vault-rules.json lost just before an approval empties a topic: its file still goes.
  t.vault.writeUserRule('global/rules/style.md', '- Be brief.\n');
  t.rules.sync();
  fs.rmSync(path.join(t.dataDir, VAULT_RULES_FILE));
  t.vault.writeUserRule(RULES_PATH, RULES);
  t.vault.writeUserRule('global/rules/style.md', '');
  t.rules.sync();
  assert.equal(fs.existsSync(path.join(dir, 'style.md')), false);
});

test('a dismissed offer never lets its link target be written', () => {
  // Codex round 2, 4 and Neon round 2, 2.
  const t = setup();
  const important = path.join(t.home, 'important.md');
  fs.writeFileSync(important, '- My own notes.\n');
  link(important, t.claudeMd);
  t.rules.sync();
  const [offer] = t.vault.listProposals();
  assert.equal(t.vault.dismissProposal(offer!.id).ok, true);
  t.rules.sync();
  assert.deepEqual(t.vault.listProposals(), [], 'not offered again');
  t.vault.writeUserRule(RULES_PATH, RULES);
  t.rules.sync();
  assert.equal(t.read(important), '- My own notes.\n');
  assert.equal(fs.lstatSync(t.claudeMd).isSymbolicLink(), false);
  assert.equal(t.read(), renderRules(RULES_PATH, RULES));
});

test('an edit too big for a proposal is kept aside whole and the file put back; rules too big to write are refused', () => {
  const t = setup();
  takeOver(t);
  const written = t.read();
  const kept = path.join(t.dataDir, VAULT_RULES_KEPT);

  // Codex 5: over what's read.
  const huge = `${RULES}${'x'.repeat(MAX_MEMORY_FILE)}\n`;
  fs.writeFileSync(t.claudeMd, huge);
  assert.equal(t.rules.sync().kept.length, 1);
  assert.equal(t.read(), written);
  assert.equal(fs.readFileSync(path.join(kept, fs.readdirSync(kept)[0]!), 'utf8'), huge);

  // Readable, but over what a proposal holds.
  const big = `${RULES}${'y'.repeat(MAX_RULES_BODY)}\n`;
  fs.writeFileSync(t.claudeMd, big);
  assert.equal(t.rules.sync().kept.length, 1);
  assert.equal(t.read(), written);
  assert.equal(fs.readdirSync(kept).length, 2);
  assert.deepEqual(t.vault.listProposals(), []);

  // A RULES.md whose written file would be over what readers take is never approved.
  assert.equal(t.vault.writeUserRule(RULES_PATH, 'z'.repeat(MAX_RULES_BODY + 1)).outcome, 'rejected');
  assert.equal(t.vault.write(RULES_PATH, 'z'.repeat(MAX_RULES_BODY + 1)).outcome, 'rejected');
  assert.ok(Buffer.byteLength(renderRules(RULES_PATH, 'z'.repeat(MAX_RULES_BODY))) <= MAX_MEMORY_FILE);
});

test('a failed save of vault-rules.json never stops later passes', () => {
  // Codex 8, Neon 3.
  const t = setup();
  takeOver(t);
  const written = t.read();
  const state = path.join(t.dataDir, VAULT_RULES_FILE);
  fs.rmSync(state);
  fs.mkdirSync(state);
  fs.appendFileSync(t.claudeMd, '- One.\n');
  assert.throws(() => t.rules.sync());
  fs.rmdirSync(state);
  fs.appendFileSync(t.claudeMd, '- Two.\n');
  t.rules.sync();
  assert.equal(t.read(), written);
});

test('each provider gets the rules one way: from the file its CLI loads, or whole in the brief', () => {
  const t = setup();
  const codexMain = path.join(t.home, '.codex', 'AGENTS.md');
  link(t.claudeMd, codexMain);
  const codex1 = path.join(t.home, 'accounts', 'codex-1');
  link(codexMain, path.join(codex1, 'AGENTS.md'));
  const claude1 = path.join(t.home, 'accounts', 'claude-1');
  link(t.claudeMd, path.join(claude1, 'CLAUDE.md'));
  // Codex 6: past the 8,000 characters other indexes are clipped at.
  const long = `${RULES}${'- filler rule\n'.repeat(800)}- The last rule.\n`;
  assert.equal(rulesLoadedNatively('claude', { home: t.home }, undefined), false);
  takeOver(t, long);
  const rules = t.vault.heal(RULES_PATH);
  const cwd = path.join(t.home, 'dev', 'app');
  fs.mkdirSync(cwd, { recursive: true });
  const env = {};
  const brief = (provider: string, configDir?: string) =>
    t.vault.briefFor({ cwd, home: t.home, projectIds: [], rulesLoadedNatively: rulesLoadedNatively(provider, { home: t.home, configDir, env }, rules) }) ?? '';

  for (const [provider, configDir] of [['claude', undefined], ['claude', claude1], ['codex', undefined], ['codex', codex1], ['opencode', undefined]] as const) {
    assert.match(t.read(nativeRulesFile(provider, { home: t.home, configDir, env })), /Talk plainly/, `${provider} ${configDir ?? ''} loads it`);
    assert.doesNotMatch(brief(provider, configDir), /Talk plainly/, `${provider} ${configDir ?? ''} isn't told twice`);
  }
  for (const provider of ['grok', 'cursor', 'antigravity']) {
    assert.equal(nativeRulesFile(provider, { home: t.home }), undefined);
    assert.match(brief(provider), /## Global Rules\n# My rules[\s\S]*- The last rule\.\n?$/);
  }

  // Neon 8: what each CLI would read instead puts the rules in the brief.
  const claude2 = path.join(t.home, 'accounts', 'claude-2');
  fs.mkdirSync(claude2, { recursive: true });
  assert.match(brief('claude', claude2), /The last rule/, 'a login with no CLAUDE.md yet');
  fs.writeFileSync(path.join(claude2, 'CLAUDE.md'), 'its own\n');
  assert.match(brief('claude', claude2), /The last rule/, "a login's own CLAUDE.md");
  fs.writeFileSync(path.join(codex1, 'AGENTS.override.md'), 'override\n');
  assert.match(brief('codex', codex1), /The last rule/, 'AGENTS.override.md');
  fs.mkdirSync(path.join(t.home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(t.home, '.config', 'opencode', 'AGENTS.md'), 'opencode rules\n');
  assert.equal(nativeRulesFile('opencode', { home: t.home, env }), undefined, "OpenCode's own AGENTS.md");
  fs.rmSync(path.join(t.home, '.config'), { recursive: true });
  const ocDir = path.join(t.home, 'oc');
  fs.mkdirSync(ocDir);
  fs.writeFileSync(path.join(ocDir, 'AGENTS.md'), 'x\n');
  assert.equal(nativeRulesFile('opencode', { home: t.home, env: { OPENCODE_CONFIG_DIR: ocDir } }), undefined, 'one in its config dir');
  assert.equal(nativeRulesFile('opencode', { home: t.home, env: { OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1' } }), undefined, 'told not to');
  assert.equal(nativeRulesFile('opencode', { home: t.home, env: { OPENCODE_DISABLE_CLAUDE_CODE: 'true' } }), undefined, 'told not to');
  fs.appendFileSync(t.claudeMd, '- An edit.\n');
  assert.match(brief('claude'), /The last rule/, 'an edit not put back yet');
  t.rules.sync();
  assert.doesNotMatch(brief('claude'), /Talk plainly/);
});

test('sharedMemory puts up the rules the vault writes, never an edit to CLAUDE.md not yet put back', async () => {
  // Codex 3, Neon 6.
  const t = setup();
  const puts: MemoryPut[] = [];
  const backend: MemoryBackend = {
    owner: true,
    put: async (files) => {
      puts.push(...files);
      return 0;
    },
    since: async () => ({ rows: [], more: false, seq: 0 }),
    offer: async () => {},
    offers: async () => [],
    take: async () => {},
  };
  const s = new MemorySync({
    home: t.home,
    dataDir: t.dataDir,
    on: () => true,
    globalText: () => t.rules.globalForSync(),
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (text) => text,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    setTimer: () => ({}),
  });
  s.attach(backend);
  const global = () => puts.filter((p) => p.path === 'global/CLAUDE.md').at(-1)?.text;
  fs.writeFileSync(t.claudeMd, RULES);
  await s.tick();
  assert.equal(global(), RULES, 'before a takeover, the file as it is');
  takeOver(t, undefined);
  fs.appendFileSync(t.claudeMd, '- Unapproved.\n');
  await s.tick();
  assert.equal(global(), renderRules(RULES_PATH, RULES));
});

test("with the experiment off, or on any runner but the main Mac's own, nothing about CLAUDE.md changes", () => {
  const t = setup({ on: () => false });
  fs.writeFileSync(t.claudeMd, RULES);
  assert.deepEqual(t.rules.sync(), NOTHING);
  t.rules.start();
  t.rules.stop();
  assert.equal(t.read(), RULES);
  assert.deepEqual(t.vault.listProposals(), []);
  assert.equal(t.rules.globalForSync(), undefined);
  assert.equal(fs.existsSync(path.join(t.dataDir, VAULT_RULES_FILE)), false);

  const main = { vaultOn: true, dataDir: t.dataDir, realDataDir: t.dataDir, box: false, copyOfReal: false, secondRunner: false };
  assert.equal(writesGlobalRules(main), true);
  for (const not of [{ vaultOn: false }, { secondRunner: true }, { box: true }, { copyOfReal: true }, { dataDir: t.home }]) {
    assert.equal(writesGlobalRules({ ...main, ...not }), false, JSON.stringify(not));
  }
  // Neon 9.1: the same folder by another name.
  const alias = path.join(t.root, 'alias');
  fs.symlinkSync(t.dataDir, alias);
  assert.equal(writesGlobalRules({ ...main, dataDir: alias }), true);
  if (process.platform === 'darwin' || process.platform === 'win32') assert.equal(writesGlobalRules({ ...main, dataDir: t.dataDir.toUpperCase() }), true);
});

test("a second runner loads the rules natively only once sharedMemory has written the main Mac's CLAUDE.md there", async () => {
  const rows: MemoryRow[] = [];
  const offered: string[] = [];
  let seq = 0;
  const backend = (owner: boolean): MemoryBackend => ({
    owner,
    vaultSync: true,
    put: async (files) => {
      for (const f of files) rows.push({ path: f.path, hash: f.hash, text: f.text ?? '', ...(f.gone ? { gone: true as const } : {}), seq: ++seq });
      return seq;
    },
    since: async (after) => ({ rows: rows.filter((r) => r.seq > after), more: false, seq }),
    offer: async (files) => {
      offered.push(...files.map((f) => f.path));
    },
    offers: async () => [],
    take: async () => {},
  });
  const memorySync = (t: T, shared: boolean, owner: boolean) => {
    const s = new MemorySync({
      home: t.home,
      dataDir: t.dataDir,
      on: () => shared,
      vault: { on: () => true, dir: t.vault.dir, scan: () => t.vault.scanForSync(), scanLocal: () => t.vault.scanLocalForOffers(), isVerified: (p) => t.vault.isVerified(p), apply: (p, text) => t.vault.applySynced(p, text) },
      globalText: owner ? () => t.rules.globalForSync() : undefined,
      sign: mac(t.token),
      claudeDirs: () => [],
      codexDirs: () => [],
      scrub: (text) => text,
      log: { info: () => {}, warn: () => {}, debug: () => {} },
      setTimer: () => ({}),
    });
    s.attach(backend(owner));
    return s;
  };

  const macT = setup({ token: 'mac' });
  takeOver(macT);
  await memorySync(macT, true, true).tick();

  // sharedMemory off there: the vault's RULES.md arrives, its own CLAUDE.md stays, so the brief has the rules.
  const off = setup({ on: () => false, token: 'bruce' });
  fs.writeFileSync(off.claudeMd, 'its own rules\n');
  await memorySync(off, false, false).tick();
  assert.equal(off.vault.read(RULES_PATH), RULES);
  assert.equal(off.read(), 'its own rules\n');
  assert.equal(rulesLoadedNatively('claude', { home: off.home }, off.vault.heal(RULES_PATH)), false);

  // sharedMemory on: CLAUDE.md is the main Mac's, so the CLI loads them itself.
  const on = setup({ on: () => false, token: 'tinker' });
  // A rule topic approved there stays there: the backend doesn't take global/rules/ paths.
  on.vault.writeUserRule('global/rules/local.md', '# Local\n');
  await memorySync(on, true, false).tick();
  assert.equal(on.read(), macT.read());
  assert.equal(rulesLoadedNatively('claude', { home: on.home }, on.vault.heal(RULES_PATH)), true);
  assert.equal(rulesLoadedNatively('grok', { home: on.home }, on.vault.heal(RULES_PATH)), false);
  assert.deepEqual(on.rules.sync(), NOTHING);
  assert.ok(offered.every(memoryPathOk), offered.join(', '));
});

test('a tampered rule topic is healed like the other vault files', () => {
  // Neon 7.
  const t = setup();
  t.vault.writeUserRule('global/rules/style.md', '- Be brief.\n');
  const file = path.join(t.vault.dir, 'global', 'rules', 'style.md');
  fs.writeFileSync(file, '- Forged.\n');
  t.vault.briefFor({ cwd: t.home, home: t.home, projectIds: [] });
  assert.equal(fs.existsSync(file), false, 'an unsigned topic is taken out of the vault');
  assert.ok(fs.existsSync(path.join(t.dataDir, 'memory-offers', 'tampered', 'vault', 'global', 'rules', 'style.md')), 'and kept aside');
});

test('RULES.md never goes to other runners as gone for being unreadable, and briefs fall back on the last approved', async () => {
  // Neon round 2, 3 and Codex round 2, 5.
  const t = setup();
  takeOver(t);
  const puts: MemoryPut[] = [];
  const s = new MemorySync({
    home: t.home,
    dataDir: t.dataDir,
    on: () => false,
    vault: {
      on: () => true,
      dir: t.vault.dir,
      // As main.ts gives it.
      scan: () => {
        const files = t.vault.scanForSync();
        const rules = t.rules.approvedRules();
        if (rules !== undefined) files.set(`vault/${RULES_PATH}`, rules);
        return files;
      },
      apply: () => false,
      removed: (p) => t.vault.removedThroughVault(p),
    },
    claudeDirs: () => [],
    codexDirs: () => [],
    scrub: (text) => text,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    setTimer: () => ({}),
  });
  s.attach({ owner: true, vaultSync: true, put: async (files) => (puts.push(...files), 0), since: async () => ({ rows: [], more: false, seq: 0 }), offer: async () => {}, offers: async () => [], take: async () => {} });
  t.vault.write('global/MEMORY.md', '- A fact.\n');
  await s.tick();
  // Spoiled, and with no git nothing heals it: the last approved goes up, never gone.
  fs.writeFileSync(path.join(t.vault.dir, 'global', 'RULES.md'), '- Forged.\n');
  fs.rmSync(path.join(t.vault.dir, 'global', 'MEMORY.md'));
  await s.tick();
  assert.equal(puts.some((p) => p.path === `vault/${RULES_PATH}` && p.gone), false);
  assert.equal(puts.filter((p) => p.path === `vault/${RULES_PATH}`).at(-1)?.text, RULES);
  assert.equal(puts.some((p) => p.path === 'vault/global/MEMORY.md' && p.gone), false, 'deleted outside the vault: not gone either');
  // Taken out through the vault: gone.
  assert.equal(t.vault.removedThroughVault('vault/global/MEMORY.md'), false);
  t.vault.write('global/topics/old.md', '- Old.\n');
  assert.equal(t.vault.pruneTopic('global/topics/old.md'), true);
  assert.equal(t.vault.removedThroughVault('vault/global/topics/old.md'), true);
  assert.equal(t.vault.removedThroughVault(`vault/${RULES_PATH}`), false);

  const approved = t.rules.approvedRules();
  assert.equal(approved, RULES);
  const cwd = path.join(t.home, 'app');
  fs.mkdirSync(cwd);
  assert.match(t.vault.briefFor({ cwd, home: t.home, projectIds: [], rulesFallback: approved }) ?? '', /## Global Rules\n# My rules/);
});

test('the Dreamer can never propose global rules too big to approve', () => {
  // Neon round 2, 5.
  const t = setup({ git: true });
  const res = t.vault.applyInWorktree({ [RULES_PATH]: 'z'.repeat(MAX_RULES_BODY + 1), 'global/rules/a.md': 'z'.repeat(MAX_RULES_BODY + 1) });
  assert.deepEqual(res.results.map((r) => r.outcome), ['rejected', 'rejected']);
  assert.deepEqual(t.vault.listProposals(), []);
});

test('moving aside across disks copies, then removes what it moved: files, folders, links and links to nowhere', () => {
  // Codex and Neon round 3: a copy alone left the topic loading.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-move-aside-')));
  const exdev = () => {
    throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
  };
  const file = path.join(root, 'stray.md');
  fs.writeFileSync(file, '- Stray.\n');
  const folder = path.join(root, 'nested');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'deep.md'), '- Deep.\n');
  fs.symlinkSync(file, path.join(folder, 'inner-link.md'));
  const linkTo = path.join(root, 'link.md');
  fs.writeFileSync(path.join(root, 'target.md'), '- Target.\n');
  fs.symlinkSync(path.join(root, 'target.md'), linkTo);
  const dangling = path.join(root, 'dangling.md');
  fs.symlinkSync(path.join(root, 'nowhere.md'), dangling);
  const kept = path.join(root, 'kept');
  fs.mkdirSync(kept);

  // The folder first: its inner link still points at stray.md, copied as a link.
  moveAside(folder, path.join(kept, 'nested'), exdev);
  moveAside(file, path.join(kept, 'stray.md'), exdev);
  moveAside(linkTo, path.join(kept, 'link.md'), exdev);
  moveAside(dangling, path.join(kept, 'dangling.md'), exdev);
  for (const gone of [file, folder, linkTo, dangling]) assert.equal(fs.existsSync(gone) || Boolean(fs.lstatSync(gone, { throwIfNoEntry: false })), false, `${gone} is gone`);
  assert.equal(fs.readFileSync(path.join(kept, 'stray.md'), 'utf8'), '- Stray.\n');
  assert.equal(fs.readFileSync(path.join(kept, 'nested', 'deep.md'), 'utf8'), '- Deep.\n');
  assert.equal(fs.lstatSync(path.join(kept, 'nested', 'inner-link.md')).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(kept, 'link.md')), path.join(root, 'target.md'));
  assert.equal(fs.readFileSync(path.join(root, 'target.md'), 'utf8'), '- Target.\n', 'where a link led is left alone');
  assert.equal(fs.readlinkSync(path.join(kept, 'dangling.md')), path.join(root, 'nowhere.md'));
  // Anything else a rename refuses is no move.
  assert.throws(() => moveAside(path.join(kept, 'stray.md'), path.join(kept, 'x.md'), () => {
    throw Object.assign(new Error('no'), { code: 'EACCES' });
  }));
});

test('with the whole vault folder gone, briefs still carry the last approved rules', () => {
  // Codex and Neon round 3.
  const t = setup();
  takeOver(t);
  fs.rmSync(t.vault.dir, { recursive: true });
  const approved = t.rules.approvedRules();
  assert.equal(approved, RULES);
  const brief = (native: boolean) => t.vault.briefFor({ cwd: t.home, home: t.home, projectIds: [], rulesLoadedNatively: native, rulesFallback: approved! });
  assert.match(brief(false) ?? '', /## Global Rules\n# My rules/);
  assert.equal(brief(true), undefined);
  assert.equal(t.vault.briefFor({ cwd: t.home, home: t.home, projectIds: [] }), undefined);
});

test("an approved topic under another case of its name isn't moved aside where the disk ignores case", () => {
  // Codex round 3, 4.
  const t = setup();
  takeOver(t);
  t.vault.writeUserRule('global/rules/typescript.md', '- Await every promise.\n');
  t.rules.sync();
  const dir = path.join(t.home, '.claude', 'rules');
  fs.renameSync(path.join(dir, 'typescript.md'), path.join(dir, 'TypeScript.md'));
  const ignoresCase = fs.existsSync(path.join(dir, 'typescript.md'));
  const pass = t.rules.sync();
  if (ignoresCase) {
    assert.deepEqual(pass, NOTHING);
    assert.deepEqual(fs.readdirSync(dir), ['TypeScript.md']);
  } else {
    // Two files Claude Code would both load: the approved name is written, the other moved aside.
    assert.deepEqual(fs.readdirSync(dir), ['typescript.md']);
  }
  assert.equal(t.read(path.join(dir, 'typescript.md')), renderRules('global/rules/typescript.md', '- Await every promise.\n'));
});

test('runner: a fresh brief and a whole one re-sent mid-session give the rules by exactly one route', async () => {
  // Rebased onto runnerVaultHooks and vaultNews (1 Dec 2026): main.ts's `rules`, as it gives it.
  const t = setup();
  takeOver(t);
  t.vault.write('global/MEMORY.md', '- A fact.\n');
  const repo = path.join(t.home, 'dev', 'app');
  fs.mkdirSync(repo, { recursive: true });
  let login: string | undefined;
  const hooks = runnerVaultHooks(t.vault, {
    on: () => true,
    home: t.home,
    rules: (rec) => {
      t.rules.syncSafely();
      const rules = t.rules.approvedRules() ?? t.vault.heal(RULES_PATH);
      return { rulesLoadedNatively: rulesLoadedNatively(rec.provider ?? 'claude', { home: t.home, configDir: login, env: {} }, rules), ...(rules !== undefined ? { rulesFallback: rules } : {}) };
    },
  });
  const h = makeHarness(tmpDir(), {}, hooks);
  const finish = async (id: string) => {
    const s = h.adapter.sessions.filter((x) => x.opts.threadId === id).at(-1)!;
    s.init();
    s.result('completed');
    await tick();
  };
  const wholeAgain = async (id: string) => {
    const rec = h.runner.threads.get(id)!.rec;
    delete rec.vaultTold;
    delete rec.vaultViews;
    h.runner.send(id, 'carry on');
    await tick();
    return h.adapter.last.sent.at(-1)!.text;
  };

  // Claude reads the written CLAUDE.md: neither the brief nor the whole one re-sent repeats it.
  const a = h.runner.create({ text: 'start', cwd: repo, accountId: 'claude-3' }).thread.id;
  await tick();
  assert.match(h.adapter.last.opts.instructions ?? '', /A fact/);
  assert.doesNotMatch(h.adapter.last.opts.instructions ?? '', /Talk plainly/);
  await finish(a);
  const again = await wholeAgain(a);
  assert.match(again, /memory brief[\s\S]*A fact/);
  assert.doesNotMatch(again, /Talk plainly/);
  await finish(a);

  // A login whose CLI wouldn't load it: the rules come in the brief, and again with the whole one.
  login = path.join(t.home, 'accounts', 'claude-9');
  fs.mkdirSync(login, { recursive: true });
  const b = h.runner.create({ text: 'start', cwd: repo, accountId: 'claude-3' }).thread.id;
  await tick();
  assert.match(h.adapter.last.opts.instructions ?? '', /## Global Rules\n# My rules/);
  await finish(b);
  assert.match(await wholeAgain(b), /## Global Rules\n# My rules/);
});
