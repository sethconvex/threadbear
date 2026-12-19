// node --test web/src/note-card.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clip, gapView, noteTime, noteView, scheduleTitle } from './note-card.ts';

test('a note with a card draws what the runner read', () => {
  const v = noteView('Hibernating until the "Stanley interview recording ready" check fires, or 11:37 am at the latest.', {
    kind: 'hibernate',
    headline: 'Hibernating',
    detail: 'until 11:37 am or the recording check',
    facts: [
      { label: 'Waiting on', value: 'Stanley interview recording ready' },
      { label: 'Asked by', value: ' ' },
    ],
  });
  assert.equal(v.kind, 'hibernate');
  assert.equal(v.warning, false);
  assert.equal(v.headline, 'Hibernating');
  assert.deepEqual(v.facts, [{ label: 'Waiting on', value: 'Stanley interview recording ready' }], 'an empty fact drops');
  assert.ok(v.opens);

  const unknown = noteView('Something new.', { kind: 'teleport' as never, headline: 'Teleported' });
  assert.equal(unknown.kind, 'other', "a kind this page doesn't know draws as other");
  assert.equal(noteView('Setup not run.', { kind: 'folder', warning: true, headline: 'Setup not run' }).warning, true);
  assert.equal(noteView('Compacted the conversation', { kind: 'other', headline: 'Compacted the conversation' }).opens, false, 'nothing more to show');
});

// The Mac's cases (note_view.rs `unknown_sentences_still_get_a_pill`).
test('a note without a card still gets a pill', () => {
  const v = noteView('Closed with this thread: #12 notes look.');
  assert.deepEqual([v.kind, v.headline, v.detail], ['other', 'Closed with this thread', '#12 notes look']);
  assert.equal(v.full, 'Closed with this thread: #12 notes look.');

  const short = noteView('Compacted the conversation.');
  assert.deepEqual([short.headline, short.detail, short.opens], ['Compacted the conversation', undefined, false]);

  const long = noteView('Threadbear updated while this waited 12 minutes for an answer, so the request lapsed and the agent was told.');
  assert.ok(long.headline.endsWith('…'));
  assert.ok(Array.from(long.headline).length <= 57);
  assert.ok(long.opens, 'the box holds the whole sentence');

  const quoted = noteView('Hibernating until "a very long schedule name": wakes later on.');
  assert.ok(quoted.headline.endsWith('…'), 'a clause with a quote in it is no headline');

  assert.equal(noteView("Couldn't do the thing because of a long reason that goes on for a while longer.").warning, true);
  assert.equal(noteView('Didn’t run the hook.').warning, true, 'curly apostrophes too');
  assert.equal(noteView("Won't wake: it was archived.").warning, true);
  assert.equal(noteView('Woke up for the check.').warning, false);
});

test('the wait between turns is a wake pill', () => {
  const from = '2026-12-18T09:00:00.000Z';
  const to = '2026-12-18T09:06:00.000Z';
  const one = gapView({ seq: 1, from, to, wokeBy: [{ kind: 'agent', description: 'Mine the repo' }] });
  assert.deepEqual([one.kind, one.headline, one.detail, one.opens], ['later', '6 min later', 'Mine the repo finished', false]);

  const many = gapView({
    seq: 1,
    from,
    to,
    wokeBy: [
      { kind: 'agent', description: 'Mine the repo' },
      { kind: 'shell', description: 'npm test\n--watch' },
    ],
  });
  assert.equal(many.detail, 'Mine the repo finished', 'sub-agents are named over jobs');
  assert.deepEqual(many.facts, [
    { label: 'Sub-agent', value: 'Mine the repo' },
    { label: 'Background job', value: 'npm test' },
  ], 'each one, its first line');
  assert.ok(many.opens);

  const cut = gapView({ seq: 1, from, to, wokeBy: [], runnerWake: 'The review of your change came back with three findings to look at' });
  assert.ok(cut.detail?.endsWith('…'));
  assert.ok(cut.opens, 'a cause that was cut opens to its whole');
  assert.equal(cut.full, 'The review of your change came back with three findings to look at.');

  const bare = gapView({ seq: 1, from, to, wokeBy: [] });
  assert.deepEqual([bare.headline, bare.detail, bare.opens], ['6 min later', undefined, false]);
});

test("a pill's time", () => {
  const now = new Date(2026, 11, 18, 14, 0);
  const at = (d: Date) => d.toISOString();
  assert.equal(noteTime(at(new Date(2026, 11, 18, 9, 2)), now, true), '9:02 am');
  assert.equal(noteTime(at(new Date(2026, 11, 18, 0, 5)), now, true), '12:05 am');
  assert.equal(noteTime(at(new Date(2026, 11, 18, 13, 30)), now, false), '13:30');
  assert.equal(noteTime(at(new Date(2026, 11, 17, 21, 15)), now, true), 'Thu 9:15 pm');
  assert.equal(noteTime(at(new Date(2026, 11, 2, 9, 0)), now, true), '2 Dec');
  assert.equal(noteTime(at(new Date(2025, 11, 2, 9, 0)), now, true), '2 Dec 2025');
  assert.equal(noteTime('not a time', now), undefined);
  assert.equal(noteTime(undefined, now), undefined);
});

test('titles and details clip on a word', () => {
  assert.equal(clip('Short.', 36), 'Short');
  assert.equal(clip('Watch the docs PR for the Convex components launch', 36), 'Watch the docs PR for the Convex…');
  assert.equal(scheduleTitle(''), 'Scheduled');
  assert.equal(scheduleTitle('Email doorbell'), 'Email doorbell');
});
