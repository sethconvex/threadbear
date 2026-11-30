import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { UNKNOWN_WAIT_MS, loginOk } from '../../src/pools.ts';
import { poolsPart } from '../../src/runner/pools.ts';
import type { Runner } from '../../src/runner.ts';
import type { Account } from '../../src/protocol.ts';
import { UsageStore, accountRoom, type UsageReading } from '../../src/usage.ts';

function fakeRunner(accounts: unknown[], now: number) {
  let reading: UsageReading | undefined;
  let armed = 0;
  const warnings: string[] = [];
  const runner = {
    safeAccounts: () => accounts,
    clock: { now: () => now },
    ranDry: new Map<string, number>(),
    dryRoom: new Map<string, number>(),
    readBack: new Set<string>(),
    usage: { record: (_id: string, r: UsageReading) => { reading = r; } },
    log: { warn: (msg: string) => warnings.push(msg) },
    armRoomTimer: () => { armed++; },
    markRanDry: poolsPart.markRanDry,
  };
  return { runner, reading: () => reading, armed: () => armed, warnings };
}

test('a Claude 5-hour small-job limit uses the 5-hour reset even when weekly room is lower', () => {
  const now = Date.parse('2026-11-26T16:13:40Z');
  const shortReset = '2026-11-26T19:50:00Z';
  const f = fakeRunner([{
    id: 'claude-main',
    provider: 'claude',
    usage: {
      windows: [
        { kind: 'five_hour', title: '5-hour', remainingPercent: 87, resetsAt: shortReset },
        { kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: '2026-11-29T16:00:00Z' },
      ],
    },
  }], now);
  poolsPart.noteRanDry.call(f.runner as unknown as Runner, 'claude-main', "claude: You've hit your 5-hour limit");
  assert.equal(f.runner.ranDry.get('claude-main'), Date.parse(shortReset));
  assert.equal(f.runner.dryRoom.get('claude-main'), 57);
  assert.equal(f.reading()?.blocked, true);
  assert.equal(f.reading()?.windows[0]?.kind, 'five_hour');
  assert.equal(f.reading()?.windows[0]?.remainingPercent, 0);
  assert.equal(f.reading()?.windows[0]?.resetsAt, shortReset);
  assert.equal(f.armed(), 1);
});

test('a Claude 5-hour small-job limit without a known reset records a temporary block that recovers cleanly in UsageStore', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-short-limit-'));
  try {
    const start = Date.parse('2026-11-26T16:13:40Z');
    const clock = new FakeClock(start);
    const store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock, log: nullLogger });
    const baseAccount = { id: 'claude-main', provider: 'claude' as const, title: 'Claude', configDir: '/x' };
    store.record('claude-main', {
      windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: '2026-11-29T16:00:00Z' }],
      blocked: false,
    });
    const current = (): Account => ({ ...baseAccount, usage: store.usageFor(baseAccount) });
    const runner = {
      safeAccounts: () => [current()],
      clock,
      ranDry: new Map<string, number>(),
      dryRoom: new Map<string, number>(),
      readBack: new Set<string>(),
      usage: store,
      log: nullLogger,
      armRoomTimer: () => {},
      markRanDry: poolsPart.markRanDry,
    };

    poolsPart.noteRanDry.call(runner as unknown as Runner, 'claude-main', "claude: You've hit your 5-hour limit");
    assert.equal(runner.ranDry.get('claude-main'), start + UNKNOWN_WAIT_MS);
    assert.equal(current().usage?.blocked, true);
    assert.equal(loginOk(current()), false);

    // Advance past UNKNOWN_WAIT_MS and record a weekly-only reading: no sticky
    // 0% five-hour window without resetsAt should keep the login excluded.
    clock.advance(UNKNOWN_WAIT_MS + 1_000);
    store.record('claude-main', {
      windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: '2026-11-29T16:00:00Z' }],
    });
    const after = current();
    assert.equal(after.usage?.blocked, undefined);
    assert.equal(accountRoom(after), 57);
    assert.equal(loginOk(after), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Claude 5-hour small-job limit does not shorten an existing longer block', () => {
  const now = Date.parse('2026-11-26T16:13:40Z');
  const weeklyReset = Date.parse('2026-11-29T16:00:00Z');
  const shortReset = '2026-11-26T19:50:00Z';
  const f = fakeRunner([{
    id: 'claude-main',
    provider: 'claude',
    usage: {
      blocked: true,
      windows: [
        { kind: 'five_hour', title: '5-hour', remainingPercent: 87, resetsAt: shortReset },
        { kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: '2026-11-29T16:00:00Z' },
      ],
    },
  }], now);
  f.runner.ranDry.set('claude-main', weeklyReset);
  f.runner.dryRoom.set('claude-main', 0);
  poolsPart.noteRanDry.call(f.runner as unknown as Runner, 'claude-main', "claude: You've hit your 5-hour limit");
  assert.equal(f.runner.ranDry.get('claude-main'), weeklyReset);
  assert.equal(f.reading(), undefined, 'already-blocked usage is not overwritten with a shorter block');
});
