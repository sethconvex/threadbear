// Reviews drawn in the thread (review-inline.feature, the inlineReviews
// experiment): the options' ticks are controls in the transcript, by their
// tooltips, and the picks show as chips over the message box
// (`composer.reviewPicks`).
import assert from 'node:assert/strict';
import { Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';
import { clickInTranscript } from './cards.steps.ts';

When('I tick {string} on the review in the thread', async function (this: ThreadbearWorld, id: string) {
  const before = (await this.app.dump()).composer.reviewPicks ?? [];
  await clickInTranscript(this, { tip: `Pick ${id}` });
  await this.until(`the picks changing from ${JSON.stringify(before)}`, (d) => JSON.stringify(d.composer.reviewPicks ?? []) !== JSON.stringify(before));
});

Then('the message box holds the pick {string}', async function (this: ThreadbearWorld, pick: string) {
  await this.until(`the pick "${pick}" over the message box`, (d) => JSON.stringify(d.composer.reviewPicks ?? []) === JSON.stringify([pick]));
});

Then('the message box holds the picks {string} and {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until(`the picks "${first}" and "${second}" over the message box`, (d) => JSON.stringify(d.composer.reviewPicks ?? []) === JSON.stringify([first, second]));
});

Then('the message box holds no picks', async function (this: ThreadbearWorld) {
  await this.until('no picks over the message box', (d) => (d.composer.reviewPicks ?? []).length === 0);
});

Then('{string} can\'t be ticked on the review in the thread', async function (this: ThreadbearWorld, id: string) {
  // The others' ticks are there, so the card has been drawn.
  await clickInTranscript(this, { tip: 'Pick A' });
  await this.until('A ticked', (d) => (d.composer.reviewPicks ?? []).length === 1);
  await assert.rejects(this.app.do({ cmd: 'click', tip: `Pick ${id}` }), `${id} has a tick to press`);
});

Then('the review in the thread has no ticks', async function (this: ThreadbearWorld) {
  await this.until('the review\'s card', (d) => d.transcript.rows.some((r) => r.kind === 'review'));
  await assert.rejects(this.app.do({ cmd: 'click', tip: 'Pick A' }), 'the small card has a tick to press');
});

// The last review's row and how tall it's drawn: a picture made bigger has
// its row to itself, so the card grows.
const heights = new WeakMap<ThreadbearWorld, number>();
const lastReviewHeight = (d: Dump): number => d.transcript.rows.filter((r) => r.kind === 'review').at(-1)?.height ?? 0;

When('I click a picture on the review in the thread', async function (this: ThreadbearWorld) {
  heights.set(this, lastReviewHeight(await this.app.dump()));
  await clickInTranscript(this, { tip: 'Make it bigger' });
});

Then('the review in the thread is taller', async function (this: ThreadbearWorld) {
  const before = heights.get(this) ?? 0;
  await this.until(`the review taller than ${before}`, (d) => lastReviewHeight(d) > before);
});

When('I click the bigger picture on the review in the thread', async function (this: ThreadbearWorld) {
  await clickInTranscript(this, { tip: 'Make it smaller' });
});

Then('the review in the thread is back to its height', async function (this: ThreadbearWorld) {
  const before = heights.get(this) ?? 0;
  await this.until(`the review back to ${before}`, (d) => lastReviewHeight(d) === before);
});
