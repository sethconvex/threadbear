// A council (experiment `council`, docs/council-plan.md): the runner's
// half. `/council <question>` in a thread starts up to three seats on three
// labs, each a thread of its own in its own copy of the thread's folder
// (folder-copy.ts), then a chair that reads their answers by letter and
// picks one design. The asking thread sits under Running, waiting on those
// threads, and ends with "Council's answer" as a message the runner writes.
// council.ts has the record, the briefs and the rules; this file starts and
// stops threads and moves the record along.
//
// The record is on the asking thread (`council`), each seat's and the
// chair's thread is marked with it (`councilOf`), and what happens next is
// worked out from those records every time something could have changed
// (reconcileCouncil): a seat's turn ending, the time running out, a start,
// a thread coming across from a runner handing over. Mike's runner moves to
// a new release many times a day, so a council that needed the runner it
// started on would rarely finish. Only the timers are kept in memory, and
// they are set again from the record's deadline.
//
// The asking thread's agent takes no part and hears nothing while it runs:
// today's waitOn would hand it each seat's answer as it came, and it may
// have a favourite. It is told the answer with the user's next message.
//
// Each method's `this` is the Runner; runner.ts puts them on its prototype.
import crypto from 'node:crypto';
import type { Runner, ThreadState } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { TimerHandle } from '../clock.ts';
import type { Account, TurnOutcome } from '../protocol.ts';
import { LIMITS, sentByAgent } from '../protocol.ts';
import type { QueuedSend, ThreadRecord } from '../store.ts';
import { experimentOn } from '../experiments.ts';
import { peekRunnerJson } from '../config.ts';
import { providerName } from '../providers.ts';
import { cutSafely } from '../safe-cut.ts';
import { parseLabReviewers, type LabReviewer } from '../lab-reviewers.ts';
import { createFolderCopy, deleteFolderCopy, deleteUnwantedFolderCopies, folderCopiesRoot, type FolderCopyResult } from '../folder-copy.ts';
import { placeOf } from '../place.ts';
import { oneLine } from './messages.ts';
import { heldMode } from './outside.ts';
import { labOfModel, paidPerToken, reviewMode, reviewPicker } from './lab-review.ts';
import {
  COUNCIL_ANSWER_CHARS, COUNCIL_ANSWER_REASON, COUNCIL_CHAIR_MS, COUNCIL_EXPERIMENT, COUNCIL_LABEL, COUNCIL_ROUND_MS, COUNCIL_SEATS, COUNCIL_USAGE,
  chairBrief, councilAnswer, councilNotice, councilRunning, councilStatus, joinNames, moveCouncil, nextCouncilStep, parseCouncilCommand, pickSeats,
  seatAfterReply, seatBrief, seatLetter, seatName, seatReminder,
  type CouncilChair, type CouncilRecord, type CouncilSeat, type CouncilSeatPick,
} from '../council.ts';

// What the runner keeps in memory for a council going on here: the timer
// for its deadline, and that its seats are still being started (so one
// that answers at once doesn't end it before the rest exist).
export type CouncilRun = { timer?: TimerHandle; starting?: true; busy?: true; threads: string[] };

// How long past its deadline the asking thread's own sleep runs: the
// deadline's timer ends the council first, and this is only what it wakes
// by if that never fires.
const PARK_SLACK_MS = 10 * 60_000;
// A copy this young is never swept at a start: the runner that made it may
// still be handing over, with its council's thread not here yet.
const SWEEP_SPARES_MS = 6 * 60 * 60_000;
// Who sits when runner.json has no `councilSeats`, after the review
// panel's own list, which is the user's pick of models already.
const DEFAULT_SEATS: readonly LabReviewer[] = [{ provider: 'codex' }, { provider: 'claude' }, { provider: 'grok' }, { provider: 'antigravity' }, { provider: 'cursor' }];
const DEFAULT_CHAIRS: readonly LabReviewer[] = [{ provider: 'claude' }, { provider: 'codex' }, { provider: 'antigravity' }, { provider: 'grok' }];

// The lab a seat counts as: a front end to several labs' models (OpenCode,
// Cursor) goes by its model's, the rest by their own.
function labOf(r: LabReviewer): string {
  const through = r.provider === 'opencode' || r.provider === 'cursor';
  return (through && r.model ? labOfModel(r.model) : undefined) ?? providerName(r.provider);
}

function nameOf(r: LabReviewer, account: Account, running?: string): string {
  return seatName(labOf(r), account.title, r.model && running ? running : r.model);
}

function listFrom(home: string, key: 'councilSeats' | 'councilChair'): LabReviewer[] | undefined {
  const said = (peekRunnerJson(home) as Record<string, unknown>)[key];
  return parseLabReviewers(Array.isArray(said) ? said : said && typeof said === 'object' ? [said] : undefined);
}

export const councilPart = {
  councilOn(this: Runner): boolean {
    return experimentOn(this.cfg.home, COUNCIL_EXPERIMENT);
  },

  // Who could sit for this thread, one per lab, in order: runner.json
  // `councilSeats` if it has one, else the review panel's list and then
  // every other lab. Each on a login with room that the thread's folder
  // allows (reviewPicker), so a folder kept for a pool stays on that pool's
  // logins. A login billed per token sits only when `councilSeats` names it.
  councilCandidates(this: Runner, rec: ThreadRecord): CouncilSeatPick[] {
    const named = listFrom(this.cfg.home, 'councilSeats');
    const list = named ?? [...(this.cfg.labPanel ?? []), ...DEFAULT_SEATS];
    const pick = reviewPicker(this, rec);
    const out: CouncilSeatPick[] = [];
    for (const r of list) {
      const account = pick(r.provider);
      if (!account) continue;
      if (!named && paidPerToken({ account })) continue;
      out.push({ provider: r.provider, accountId: account.id, who: nameOf(r, account), lab: labOf(r), ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}) });
    }
    return pickSeats(out, out.length);
  },

  // Why a council can't start in this thread now, in words for it.
  councilRefusal(this: Runner, st: ThreadState): string | undefined {
    const { rec, rt } = st;
    if (rec.councilOf) return "This thread is a council's own seat, so it can't start a council.";
    if (rec.reviewOf) return "This thread is reviewing another thread's change, so it can't start a council.";
    if (councilRunning(rec.council)) return 'A council is already working in this thread. /council stop ends it.';
    if (rec.sample) return "This is one of the tour's sample threads. Start a new thread to try a council.";
    if (rec.outside) return 'An email is holding this thread back, and a council would hand its text to other models. Write to the thread first, then /council again.';
    if (rec.confined) return "This thread runs shut in a sandbox, so it can't start a council.";
    if (this.draining || this.refusing || this.stopping || rt.holds?.has('handover')) return 'The runner is restarting. Type /council again in a moment.';
    return undefined;
  },

  // `/council ...` from the message box, as the turn that message started
  // (runLocalCommand). Asking makes the copies first, which takes seconds,
  // so the turn stays open until the seats are going.
  councilCommand(this: Runner, st: ThreadState, args: string): true | Promise<true> {
    const { rec, rt } = st;
    const turn = rt.turn!;
    turn.local = true;
    const say = (text: string) => this.emit(st, { type: 'system.note', text }, turn.turnId);
    const done = (): true => {
      this.markDirty(st);
      if (rt.turn === turn) this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
      return true;
    };
    const cmd = parseCouncilCommand(args);
    if (cmd.kind === 'usage') {
      say(COUNCIL_USAGE);
      return done();
    }
    if (cmd.kind === 'stop') {
      if (councilRunning(rec.council)) this.stopCouncil(st, 'you stopped it');
      else say('No council is running in this thread.');
      return done();
    }
    const refusal = this.councilRefusal(st);
    if (refusal) {
      say(refusal);
      return done();
    }
    const candidates = this.councilCandidates(rec);
    if (candidates.length < 2) {
      say(`A council needs logins with room on at least two labs, and this folder has ${candidates.length ? `only ${candidates[0].lab}` : 'none'}. Usage shows each login's limits.`);
      return done();
    }
    say('Council · starting: each seat gets its own copy of this folder.');
    const started = this.clock.now();
    return this.startCouncil(st, cmd.question, candidates).then(
      (note) => {
        if (rt.turn !== turn) return true;
        if (note) say(note);
        this.markDirty(st);
        this.completeTurn(st, { outcome: 'completed', durationMs: this.clock.now() - started });
        this.parkOnCouncil(st);
        return true;
      },
      (e: unknown) => {
        this.log.warn('a council failed to start', { threadId: rec.id, error: e instanceof Error ? e.message : String(e) });
        this.dropCouncil(st, 'it could not start');
        if (rt.turn === turn) this.failTurn(st, `The council couldn't start: ${e instanceof Error ? e.message : String(e)}`);
        return true;
      },
    );
  },

  // Makes the copies and starts the seats, one lab after another until
  // COUNCIL_SEATS are going: a lab that won't start (its model list still
  // loading) leaves its copy to the next. Resolves to the note for the
  // thread. The record is on the thread before the first seat starts, so a
  // seat that ends at once is still heard.
  async startCouncil(this: Runner, st: ThreadState, question: string, candidates: CouncilSeatPick[]): Promise<string> {
    const { rec, rt } = st;
    const turn = rt.turn;
    // An earlier council's copies go: this one's replace them.
    this.deleteCouncilCopies(rec.council);
    const run: CouncilRun = { starting: true, threads: [] };
    this.councilRuns.set(rec.id, run);
    const now = this.clock.now();
    const c: CouncilRecord = { id: crypto.randomUUID().slice(0, 8), question, startedAt: new Date(now).toISOString(), phase: 'round1', seats: [], deadline: new Date(now + COUNCIL_ROUND_MS).toISOString() };
    rec.council = c;
    this.markDirty(st);
    const root = folderCopiesRoot(this.cfg.home);
    const gone = () => rt.deleted || rt.turn !== turn || Boolean(turn?.interruptRequested) || rec.council !== c || !councilRunning(c);
    let spare: FolderCopyResult | undefined;
    let none: FolderCopyResult | undefined;
    try {
      for (const pick of candidates) {
        if (c.seats.length >= COUNCIL_SEATS) break;
        const made = spare ?? none ?? (await createFolderCopy({ root, source: rec.cwd, owner: rec.id }));
        spare = undefined;
        if (made.kind === 'none') none = made;
        if (gone()) {
          spare = made;
          break;
        }
        try {
          const seat = this.startCouncilSeat(st, pick, seatLetter(c.seats.length), made);
          c.seats.push(seat);
          run.threads.push(seat.threadId);
          this.markDirty(st);
        } catch (e) {
          spare = made;
          this.log.warn('a council seat failed to start', { threadId: rec.id, account: pick.accountId, error: e instanceof Error ? e.message : String(e) });
        }
      }
    } finally {
      delete run.starting;
      if (spare?.kind === 'copy') void deleteFolderCopy(root, spare.copy.id).catch(() => undefined);
    }
    if (gone()) {
      if (rec.council === c && councilRunning(c)) this.dropCouncil(st, 'it was stopped as it started');
      return '';
    }
    if (c.seats.length < 2) {
      this.dropCouncil(st, 'fewer than two labs could start');
      return `The council didn't start: ${c.seats.length ? 'only one lab' : 'no lab'} could start a seat. Usage shows each login's limits.`;
    }
    // The limit counts from when the seats were going, not from before
    // the copies were made.
    c.deadline = new Date(this.clock.now() + COUNCIL_ROUND_MS).toISOString();
    this.markDirty(st);
    this.armCouncilTimer(st);
    const where = none ? `reading this folder where it is, as no copy could be made (${none.kind === 'none' ? none.detail : ''})` : 'each in its own copy of this folder';
    this.log.info('council started', { threadId: rec.id, council: c.id, seats: c.seats.map((s) => s.threadId) });
    // A seat may have ended while the others were being started.
    queueMicrotask(() => this.reconcileCouncilSafely(rec.id));
    return `${councilStatus(c)}: ${joinNames(c.seats.map((s) => s.who))} are working on it alone, ${where}. They have up to ${Math.round(COUNCIL_ROUND_MS / 60_000)} minutes, then a fresh chair picks one design. Their threads are listed under this one. /council stop ends it.`;
  },

  // One seat: a thread of its own on `pick`'s login, in its copy (or the
  // folder itself, read only, when none could be made), with no more access
  // than the asking thread has (as a reviewer's, lab-review.ts). Throws
  // when it won't start.
  startCouncilSeat(this: Runner, st: ThreadState, pick: CouncilSeatPick, letter: string, made: FolderCopyResult): CouncilSeat {
    const { rec } = st;
    const copy = made.kind === 'copy' ? made.copy : undefined;
    const { thread } = this.create({
      text: seatBrief({ question: rec.council!.question, copy: Boolean(copy), source: rec.cwd, minutes: Math.round(COUNCIL_ROUND_MS / 60_000), seats: COUNCIL_SEATS, lean: paidPerToken({ account: { provider: pick.provider } }) }),
      cwd: copy?.folder ?? rec.cwd,
      accountId: pick.accountId,
      model: pick.model ?? this.defaultModelFor(pick.provider),
      effort: pick.effort ?? 'high',
      permissionMode: reviewMode(heldMode(rec)),
      title: cutSafely(`Council · seat ${letter} · ${pick.lab}`, 120),
      worktree: false,
      startedBy: { kind: 'thread', label: COUNCIL_LABEL, threadId: rec.id, threadTitle: rec.title, why: 'works a design question alone, for the council' },
    });
    const seat = this.threads.get(thread.id);
    if (seat) {
      seat.rec.councilOf = rec.id;
      this.markDirty(seat);
    }
    const account = this.accounts.get(pick.accountId);
    return { letter, who: account ? nameOf(pick, account, thread.model) : pick.who, lab: pick.lab, threadId: thread.id, ...(copy ? { copyId: copy.id } : {}), state: 'working' };
  },

  // The chair: a fresh session that reads the answers by letter, in the
  // asking thread's folder and told to change nothing. runner.json
  // `councilChair` names its login's lab and model; else the folder's
  // Claude login on its default model, then any other lab with room.
  startCouncilChair(this: Runner, st: ThreadState, answers: CouncilSeat[]): CouncilChair | undefined {
    const { rec } = st;
    const c = rec.council!;
    const pick = reviewPicker(this, rec);
    const short = c.seats.filter((s) => s.state !== 'answered').map((s) => `Seat ${s.letter} gave no answer (${s.why ?? 'it dropped out'}).`);
    for (const r of [...(listFrom(this.cfg.home, 'councilChair') ?? []), ...DEFAULT_CHAIRS]) {
      const account = pick(r.provider);
      if (!account) continue;
      try {
        const { thread } = this.create({
          text: chairBrief({ question: c.question, answers: answers.map((s) => ({ letter: s.letter, text: s.answer ?? '' })), missing: short, minutes: Math.round(COUNCIL_CHAIR_MS / 60_000) }),
          cwd: rec.cwd,
          accountId: account.id,
          model: r.model ?? this.defaultModelFor(r.provider),
          effort: r.effort ?? 'high',
          permissionMode: reviewMode(heldMode(rec)),
          title: 'Council · chair',
          worktree: false,
          startedBy: { kind: 'thread', label: COUNCIL_LABEL, threadId: rec.id, threadTitle: rec.title, why: "picks one design from the council's answers" },
        });
        const chair = this.threads.get(thread.id);
        if (chair) {
          chair.rec.councilOf = rec.id;
          this.markDirty(chair);
        }
        return { who: nameOf(r, account, thread.model), threadId: thread.id, state: 'working' };
      } catch (e) {
        this.log.warn('a council chair failed to start', { threadId: rec.id, account: account.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return undefined;
  },

  // The asking thread goes under Running, waiting on the council's threads
  // (place.ts waitOn, marked `council` so their replies wake nobody:
  // reconcileWaitsOf). Not while it has a turn or a message of its own to
  // get on with.
  parkOnCouncil(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    const c = rec.council;
    if (!c || !councilRunning(c) || rt.deleted || rec.archivedAt || rt.turn || rec.queue.length) return;
    const on = c.phase === 'chair' ? (c.chair ? [c.chair] : []) : c.seats.filter((s) => s.state === 'working');
    if (!on.length) return;
    const waits = on.map((x) => ({ threadId: x.threadId, title: this.threads.get(x.threadId)?.rec.title ?? x.who, council: true as const }));
    const until = new Date(Math.max(this.clock.now(), Date.parse(c.deadline)) + PARK_SLACK_MS).toISOString();
    this.update({ threadId: rec.id, snoozedUntil: until, noted: true }, { thenPark: [{ kind: 'waitOn', waits }] });
    this.markDirty(st);
  },

  parkedOnCouncil(this: Runner, rec: ThreadRecord): boolean {
    return placeOf(rec).kind === 'snoozed' && Boolean(rec.waitingOn?.length) && rec.waitingOn!.every((w) => w.council);
  },

  armCouncilTimer(this: Runner, st: ThreadState): void {
    const id = st.rec.id;
    const c = st.rec.council;
    if (!c || !councilRunning(c)) return;
    const run = this.councilRuns.get(id) ?? { threads: [] };
    this.councilRuns.set(id, run);
    run.threads = [...c.seats.map((s) => s.threadId), ...(c.chair ? [c.chair.threadId] : [])];
    run.timer?.cancel();
    run.timer = this.clock.setTimeout(() => {
      run.timer = undefined;
      const owner = this.threads.get(id);
      // Gone to a new runner, which has its own timer: what is still
      // working here stops at the same time.
      if (!owner || owner.rt.deleted) {
        this.councilRuns.delete(id);
        for (const t of run.threads) this.stopCouncilThread(t);
        return;
      }
      this.reconcileCouncilSafely(id);
    }, Math.max(0, Date.parse(c.deadline) - this.clock.now()) + 250);
  },

  reconcileCouncilSafely(this: Runner, threadId: string): void {
    const st = this.threads.get(threadId);
    if (!st) return;
    try {
      this.reconcileCouncil(st);
    } catch (e) {
      this.recoveryFailed(st, e);
    }
  },

  // A turn ended (completeTurn): in a seat or the chair, its council looks
  // again; in the asking thread, an answer that came while it was busy
  // goes in now. `local`: a command the runner answered itself, which is no
  // reply of a seat's.
  councilTurnEnded(this: Runner, st: ThreadState, outcome: TurnOutcome, lastText: string | undefined, local: boolean): void {
    const { rec } = st;
    if (rec.council) return this.reconcileCouncil(st);
    if (!rec.councilOf) return;
    const owner = this.threads.get(rec.councilOf);
    if (owner && !local) this.reconcileCouncil(owner, { threadId: rec.id, outcome, lastText });
    this.reconcileCouncil(st);
  },

  // A thread is being deleted: its council stops, or its council goes on
  // without it.
  councilThreadDeleted(this: Runner, st: ThreadState): void {
    const { rec } = st;
    if (rec.council) {
      if (councilRunning(rec.council)) this.endCouncil(st, 'stopped', 'this thread was deleted');
      this.deleteCouncilCopies(rec.council);
      return;
    }
    const owner = rec.councilOf ? this.threads.get(rec.councilOf) : undefined;
    const c = owner?.rec.council;
    if (!owner || !c || !councilRunning(c)) return;
    const who = c.seats.find((s) => s.threadId === rec.id) ?? (c.chair?.threadId === rec.id ? c.chair : undefined);
    if (who?.state !== 'working') return;
    Object.assign(who, { state: 'gone', why: 'its thread was deleted' });
    this.markDirty(owner);
    this.reconcileCouncilSafely(owner.rec.id);
  },

  // Where a council stands, from the records: called whenever that could
  // have changed (a turn ending, a finish, an archive, a delete, the
  // deadline, a start, a thread coming across from a runner handing over).
  // `ended`: the thread whose turn has just ended, with its reply.
  reconcileCouncil(this: Runner, st: ThreadState, ended?: CouncilTurnEnd): void {
    const { rec, rt } = st;
    if (rt.deleted) return;
    if (rec.councilOf && !rec.council) {
      // A seat or chair whose council has moved on without it.
      const owner = this.threads.get(rec.councilOf);
      const c = owner?.rec.council;
      const wanted = c && councilRunning(c) && (c.seats.some((s) => s.threadId === rec.id && s.state === 'working') || (c.chair?.threadId === rec.id && c.chair.state === 'working'));
      if (owner && !wanted) this.retireCouncilThread(st);
      return;
    }
    const c = rec.council;
    if (!c) return;
    if (!councilRunning(c)) {
      // Over: its copies go with the thread, and an answer that couldn't
      // go in before (a turn was running, the runner was handing over)
      // goes in now.
      if (rec.archivedAt) {
        if (c.seats.some((s) => s.copyId)) {
          this.deleteCouncilCopies(c);
          this.markDirty(st);
        }
      } else if (!c.delivered) this.deliverCouncil(st);
      return;
    }
    let run = this.councilRuns.get(rec.id);
    if (run?.starting || run?.busy) return;
    if (rec.archivedAt) return this.stopCouncil(st, 'this thread was archived');
    // Started on a runner that has gone (a new release, a restart): it
    // carries on here, with its deadline's timer set again.
    if (!run?.timer) {
      this.armCouncilTimer(st);
      run = this.councilRuns.get(rec.id)!;
    }
    run.busy = true;
    try {
      this.stepCouncil(st, ended);
    } finally {
      delete run.busy;
    }
  },

  stepCouncil(this: Runner, st: ThreadState, ended?: CouncilTurnEnd): void {
    const { rec } = st;
    const c = rec.council!;
    for (let i = 0; i < 6 && councilRunning(c); i++) {
      this.settleCouncilThreads(st, ended);
      const step = nextCouncilStep(c, this.clock.now());
      if (step.kind === 'wait') return;
      if (step.kind === 'timeUp') {
        for (const id of step.threadIds) {
          const who = c.seats.find((s) => s.threadId === id) ?? (c.chair?.threadId === id ? c.chair : undefined);
          if (!who || who.state !== 'working') continue;
          // What it had written so far counts if it is a whole answer.
          const partial = this.councilReply(id);
          const kept = 'letter' in who ? seatAfterReply({ ...who, reminded: true }, partial) : undefined;
          if (kept?.state === 'answered') Object.assign(who, { state: 'answered', answer: kept.answer });
          else Object.assign(who, { state: 'gone', why: 'it ran out of time' });
          this.stopCouncilThread(id);
        }
        this.markDirty(st);
        continue;
      }
      if (step.kind === 'startChair') {
        const chair = this.startCouncilChair(st, step.answers);
        if (!chair) {
          this.endCouncil(st, 'short', 'no login had room to chair it');
          return;
        }
        c.chair = chair;
        moveCouncil(c, 'chair', this.isoNow());
        c.deadline = new Date(this.clock.now() + COUNCIL_CHAIR_MS).toISOString();
        this.markDirty(st);
        this.armCouncilTimer(st);
        const dropped = c.seats.filter((s) => s.state !== 'answered');
        this.emit(st, { type: 'system.note', text: `${councilStatus(c)}: ${chair.who} is picking one design from ${step.answers.length} answers.${dropped.length ? ` ${joinNames(dropped.map((s) => s.who))} gave no answer.` : ''}` });
        // The seats are done with: their threads go, and the thread waits
        // on the chair's instead, if it was still waiting (the user may
        // have written to it since).
        const parked = this.parkedOnCouncil(rec);
        for (const s of c.seats) this.retireCouncilThread(this.threads.get(s.threadId));
        if (parked) this.parkOnCouncil(st);
        return;
      }
      this.endCouncil(st, step.phase, step.why);
      return;
    }
  },

  // Each working seat's (or the chair's) state, read from its thread: its
  // reply once its turn is over and nothing of its is still going. One not
  // here is on a runner handing over; the deadline settles it.
  settleCouncilThreads(this: Runner, st: ThreadState, ended?: CouncilTurnEnd): void {
    const c = st.rec.council!;
    const working: (CouncilSeat | CouncilChair)[] = c.phase === 'chair' ? (c.chair?.state === 'working' ? [c.chair] : []) : c.seats.filter((s) => s.state === 'working');
    for (const who of working) {
      const t = this.threads.get(who.threadId);
      if (!t || t.rt.deleted) continue;
      const tr = t.rec;
      if (t.rt.turn || tr.queue.length > 0 || t.rt.tasks.length > 0 || tr.subagents?.some((a) => a.status === 'running')) continue;
      const heard = ended?.threadId === who.threadId ? ended : undefined;
      // Waiting for its login's limit to reset, the network or room: it
      // carries on by itself, and the deadline is what gives up on it.
      const stalled = tr.limitHitTurn !== undefined || Boolean(tr.waitingForNetwork) || Boolean(tr.waitingForRoom);
      const gone = (why: string) => {
        Object.assign(who, { state: 'gone', why });
        this.markDirty(st);
      };
      if (!heard && !tr.finished) {
        if (tr.archivedAt) {
          gone('its thread was put away');
          continue;
        }
        // Not begun yet, or stalled.
        if (stalled || !tr.lastTurnCompletedSeq) continue;
      }
      const how = heard?.outcome ?? (tr.finished ? 'completed' : this.councilTurnOutcome(t));
      if (how !== 'completed') {
        if (!stalled) gone(how === 'interrupted' ? 'it was stopped' : how === 'failed' ? 'its turn failed' : 'its turn never ended');
        continue;
      }
      const reply = heard?.lastText ?? tr.finished?.reply ?? this.councilReply(who.threadId);
      if (!('letter' in who)) {
        // The chair: any reply is its answer.
        if (reply?.trim()) Object.assign(who, { state: 'answered', answer: cutSafely(reply.trim(), COUNCIL_ANSWER_CHARS, '…') });
        else gone('it gave no reply');
        this.markDirty(st);
        continue;
      }
      const next = seatAfterReply(who, reply);
      if (next.remind) {
        who.reminded = true;
        this.markDirty(st);
        try {
          this.sendTo(t, seatReminder(next.remind), [], { origin: 'runner', queue: true, wakeReason: 'Its reply had no answer in it' });
        } catch (e) {
          Object.assign(who, { state: 'short', why: `it couldn't be asked again (${e instanceof Error ? e.message : String(e)})` });
        }
        continue;
      }
      Object.assign(who, { state: next.state, ...(next.answer ? { answer: cutSafely(next.answer, COUNCIL_ANSWER_CHARS, '…') } : {}), ...(next.why ? { why: next.why } : {}) });
      this.markDirty(st);
    }
  },

  // How a thread's last turn ended, from its log.
  councilTurnOutcome(this: Runner, t: ThreadState): 'completed' | 'failed' | 'interrupted' | undefined {
    try {
      const log = this.store.log(t.rec.id);
      for (let to = log.lastSeq; to >= 1; to -= 200) {
        for (const e of log.read(Math.max(1, to - 199), to).reverse()) {
          if (e.type === 'turn.completed') return (e as unknown as { outcome: 'completed' | 'failed' | 'interrupted' }).outcome;
        }
      }
    } catch {
      // Unreadable: said as unknown.
    }
    return undefined;
  },

  // The last thing a thread's agent said.
  councilReply(this: Runner, threadId: string): string | undefined {
    try {
      return this.threadGist(threadId, { recent: 4, chars: COUNCIL_ANSWER_CHARS }).recent.filter((x) => x.who === 'assistant').at(-1)?.text;
    } catch {
      return undefined;
    }
  },

  // Stops a seat's or chair's turn, if it is here and in one.
  stopCouncilThread(this: Runner, threadId: string): void {
    const t = this.threads.get(threadId);
    if (!t || t.rt.deleted || !t.rt.turn || t.rt.turn.interruptRequested) return;
    try {
      this.interrupt(threadId);
    } catch (e) {
      this.log.warn("couldn't stop a council's thread", { threadId, error: e instanceof Error ? e.message : String(e) });
    }
  },

  // A seat's or chair's thread, its part over, is put away, as a review's
  // is: unless the user took it over (wrote in it, starred it, brought it
  // back out), and not mid-turn (its turn's end comes back here).
  retireCouncilThread(this: Runner, t: ThreadState | undefined): void {
    if (!t || t.rt.deleted || t.rec.archivedAt || t.rt.turn || t.rec.queue.length || !t.rec.councilOf) return;
    if (t.rec.starredAt || t.rec.keptOut || t.rec.interruptedMessages?.length) return;
    try {
      const log = this.store.log(t.rec.id);
      const said = log.read(1, log.lastSeq).filter((e) => e.type === 'user.message');
      if (said.slice(1).some((m) => (!m.origin || m.origin === 'phone') && !m.notOwner && !sentByAgent(m.text))) return;
    } catch {
      return;
    }
    this.update({ threadId: t.rec.id, archived: true, archivedBy: 'threadbear', why: 'its answer went back to the council' });
  },

  // A council ends: its timer goes, its threads stop and are put away, and
  // what it found goes to the thread that asked (deliverCouncil). The
  // copies stay while the thread does, so a seat's thread still opens on
  // what it built; they go when the thread is archived, or asks again.
  endCouncil(this: Runner, st: ThreadState, phase: 'answered' | 'short' | 'failed' | 'stopped', why?: string): void {
    const { rec } = st;
    const c = rec.council;
    if (!c || !councilRunning(c)) return;
    moveCouncil(c, phase, this.isoNow(), why);
    // Nothing to deliver for one that was stopped.
    if (phase === 'stopped') c.delivered = true;
    this.markDirty(st);
    const run = this.councilRuns.get(rec.id);
    run?.timer?.cancel();
    this.councilRuns.delete(rec.id);
    for (const x of [...c.seats, ...(c.chair ? [c.chair] : [])]) {
      if (x.state === 'working') Object.assign(x, { state: 'gone', why: phase === 'stopped' ? 'the council was stopped' : 'the council ended first' });
      this.stopCouncilThread(x.threadId);
      this.retireCouncilThread(this.threads.get(x.threadId));
    }
    this.log.info('council ended', { threadId: rec.id, council: c.id, phase, why });
    // Nothing worth keeping a copy for.
    if (phase === 'stopped' || phase === 'failed') this.deleteCouncilCopies(c);
    if (phase === 'stopped') {
      if (!st.rt.deleted && !rec.archivedAt) {
        this.emit(st, { type: 'system.note', text: `The council stopped: ${why ?? 'it was stopped'}.` });
        if (this.parkedOnCouncil(rec)) {
          this.park(st, { kind: 'unsnooze' });
          this.armSnoozeTimer();
          this.markDirty(st);
        }
      }
      return;
    }
    this.deliverCouncil(st);
  },

  // /council stop, Stop, the thread archived or deleted.
  stopCouncil(this: Runner, st: ThreadState, why: string): void {
    if (councilRunning(st.rec.council)) this.endCouncil(st, 'stopped', why);
  },

  // One that never got going: its record goes too, as there is nothing to
  // show for it.
  dropCouncil(this: Runner, st: ThreadState, why: string): void {
    const c = st.rec.council;
    if (!c) return;
    if (councilRunning(c)) {
      moveCouncil(c, 'stopped', this.isoNow(), why);
      c.delivered = true;
    }
    this.councilRuns.get(st.rec.id)?.timer?.cancel();
    this.councilRuns.delete(st.rec.id);
    for (const s of c.seats) {
      this.stopCouncilThread(s.threadId);
      this.retireCouncilThread(this.threads.get(s.threadId));
    }
    this.deleteCouncilCopies(c);
    this.markDirty(st);
  },

  deleteCouncilCopies(this: Runner, c: CouncilRecord | undefined): void {
    const root = folderCopiesRoot(this.cfg.home);
    for (const s of c?.seats ?? []) {
      if (!s.copyId) continue;
      const id = s.copyId;
      delete s.copyId;
      void deleteFolderCopy(root, id).catch((e: unknown) => this.log.warn("couldn't delete a council seat's copy", { copy: id, error: e instanceof Error ? e.message : String(e) }));
    }
  },

  // The answer goes to the thread that asked, as a message the runner
  // sends itself and answers itself (councilAnswerTurn), so it lands as a
  // turn like any other: after whatever the thread is doing now.
  deliverCouncil(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    const c = rec.council;
    if (!c || c.delivered || councilRunning(c) || c.phase === 'stopped' || rt.deleted || rec.archivedAt) return;
    if (rt.turn || rec.queue.length || this.stopping || this.draining || rt.holds?.has('handover')) return;
    c.delivered = true;
    this.markDirty(st);
    try {
      this.sendTo(st, c.phase === 'answered' ? 'The council has answered.' : c.phase === 'short' ? 'The council ran short.' : 'The council gave no answer.', [], { origin: 'runner', queue: true, wakeReason: COUNCIL_ANSWER_REASON });
    } catch (e) {
      delete c.delivered;
      this.log.warn("couldn't deliver a council's answer", { threadId: rec.id, error: e instanceof Error ? e.message : String(e) });
    }
  },

  // Whether a queued message is the runner's own for a council's answer.
  isCouncilAnswer(this: Runner, msg: Pick<QueuedSend, 'origin' | 'wakeReason'>): boolean {
    return msg.origin === 'runner' && msg.wakeReason === COUNCIL_ANSWER_REASON;
  },

  // The turn that message starts: the runner writes the answer as the
  // reply and ends the turn, with nothing sent to the thread's agent. The
  // agent hears it with the user's next message (agentNotice), unless a
  // seat had less access than this thread has now: then it's the user's to
  // read and pass on, as any thread's words are (hibernation.ts, mayHear).
  councilAnswerTurn(this: Runner, st: ThreadState): true {
    const { rec, rt } = st;
    const turn = rt.turn!;
    turn.local = true;
    const c = rec.council;
    if (c && !councilRunning(c) && c.phase !== 'stopped') {
      const answer = councilAnswer(c);
      const from = [...c.seats.filter((s) => s.state === 'answered'), ...(c.chair?.state === 'answered' ? [c.chair] : [])];
      const me = this.authorityNow(rec.id);
      const tellAgent = c.phase !== 'failed' && from.every((x) => this.mayTellOf(me, x.threadId) && !this.threads.get(x.threadId)?.rec.outside);
      const held = c.phase !== 'failed' && !tellAgent ? "\n\nThis thread's agent hasn't been told: a seat had less access than this thread has now. Paste in what you want it to use." : '';
      this.emit(st, { type: 'assistant.text', itemId: crypto.randomUUID(), text: `${answer}${held}`, final: true }, turn.turnId);
      rec.preview = oneLine(answer.replace(/^#+\s*/, ''), LIMITS.previewChars);
      if (tellAgent) {
        const notice = councilNotice(c, answer);
        rec.agentNotice = rec.agentNotice ? `${rec.agentNotice}\n\n${notice}` : notice;
      }
      rec.forceUnread = true;
    }
    this.markDirty(st);
    this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
    return true;
  },

  // The user wrote to a thread whose council is still working: it goes on,
  // and they are told where its answer will turn up.
  councilHeardUser(this: Runner, st: ThreadState): void {
    const c = st.rec.council;
    if (!c || !councilRunning(c) || this.councilRuns.get(st.rec.id)?.starting) return;
    this.emit(st, { type: 'system.note', text: `${councilStatus(c)} is still going, and its answer will arrive here when it's done. Your message went to this thread's agent, not to the council. /council stop ends it.` });
  },

  // Copies nobody wants any more, at a start: a thread's council's copies
  // stay while the thread is here and not archived.
  sweepCouncilCopies(this: Runner): void {
    const wanted = new Set<string>();
    for (const st of this.threads.values()) {
      if (st.rt.deleted || st.rec.archivedAt) continue;
      for (const s of st.rec.council?.seats ?? []) if (s.copyId) wanted.add(s.copyId);
    }
    const now = this.clock.now();
    void deleteUnwantedFolderCopies(folderCopiesRoot(this.cfg.home), (copy) => wanted.has(copy.id) || now - copy.createdAt < SWEEP_SPARES_MS)
      .then((r) => {
        if (r.deleted.length || r.failed.length) this.log.info('swept folder copies', { deleted: r.deleted.length, failed: r.failed.length });
      })
      .catch((e: unknown) => this.log.warn("couldn't sweep folder copies", { error: e instanceof Error ? e.message : String(e) }));
  },
};

export type CouncilPart = RunnerPart<typeof councilPart>;

// A seat's or chair's turn as it ended, for the council's look.
export type CouncilTurnEnd = { threadId: string; outcome: TurnOutcome; lastText?: string };
