// A design review beside its thread (review-pane.feature, the reviewPane
// experiment): the pane's strip and bar are controls by their tooltips, the
// dump's `reviewPane` says what it shows, and the message box's chips are
// `composer.reviewPicks` and `composer.reviewAt`.
import assert from 'node:assert/strict';
import { Then, When } from '@cucumber/cucumber';
import type { Dump } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Pane = { review: string; status: string; option?: string | null; shot: number; marks: boolean; picked: string[]; none?: boolean; showing: boolean; page: boolean; error?: string | null };
const pane = (d: Dump) => (d as { reviewPane?: Pane | null }).reviewPane ?? null;
const box = (d: Dump) => d.composer as { reviewPicks?: string[]; reviewAt?: string };

// The bar's tooltips (review_window/pane.rs).
const MARKS_ON = "Hide the agent's marks. One still shows while you point at its note";
const MARKS_OFF = "Show the agent's marks on the pictures";
const WINDOW = 'Open in the comparison window, to see them side by side or mark them up';

Then('the review is beside the thread on option {string}', async function (this: ThreadbearWorld, id: string) {
  await this.until(`the review beside the thread on ${id}, its page in sight`, (d) => pane(d)?.option === id && pane(d)?.showing === true, 20_000);
});

When('I show {string} in the review beside the thread', async function (this: ThreadbearWorld, name: string) {
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  await this.app.do({ cmd: 'click', tip: `Show ${name}` });
});

When('I tick {string} in the review beside the thread', async function (this: ThreadbearWorld, name: string) {
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  const before = JSON.stringify(pane(await this.app.dump())?.picked ?? []);
  // Its tick's tooltip says what the press does.
  const id = name.split(' ')[0]!;
  const ticked = JSON.parse(before).includes(id);
  await this.app.do({ cmd: 'click', tip: `${ticked ? 'Take back' : 'Pick'} ${name}` });
  await this.until(`the ticks changing from ${before}`, (d) => JSON.stringify(pane(d)?.picked ?? []) !== before);
});

When('I press None of them in the review beside the thread', async function (this: ThreadbearWorld) {
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  const was = pane(await this.app.dump())?.none === true;
  // The tile's tooltip, the window's None of them button's (review_window/pane.rs).
  await this.app.do({ cmd: 'click', tip: was ? 'Take back none of them' : 'None of them will do' });
  await this.until(`None of them ${was ? 'taken back' : 'chosen'}`, (d) => (pane(d)?.none === true) !== was);
});

Then('{string} can\'t be ticked in the review beside the thread', async function (this: ThreadbearWorld, name: string) {
  // The others' ticks are there, so the strip has been drawn.
  await this.until('the review beside the thread', (d) => pane(d) !== null);
  await this.app.do({ cmd: 'click', tip: 'Pick A · Auto account' });
  await this.until('A ticked', (d) => (pane(d)?.picked ?? []).includes('A'));
  await assert.rejects(this.app.do({ cmd: 'click', tip: `Pick ${name}` }), `${name} has a tick to press`);
});

Then('the message box says I\'m looking at {string}', async function (this: ThreadbearWorld, words: string) {
  let seen: string | undefined;
  try {
    await this.until(`the chip "${words}"`, (d) => (seen = box(d).reviewAt) === words, 20_000);
  } catch (error) {
    assert.fail(`${(error as Error).message.split('\n')[0]}; the chip said ${JSON.stringify(seen)}`);
  }
});

Then('the message box doesn\'t say what I\'m looking at', async function (this: ThreadbearWorld) {
  await this.until('no chip for what\'s on show', (d) => box(d).reviewAt === undefined);
});

Then('the message box holds the pick {string}', async function (this: ThreadbearWorld, pick: string) {
  await this.until(`the pick "${pick}" over the message box`, (d) => JSON.stringify(box(d).reviewPicks ?? []) === JSON.stringify([pick]));
});

Then('the message box holds no picks', async function (this: ThreadbearWorld) {
  await this.until('no picks over the message box', (d) => (box(d).reviewPicks ?? []).length === 0);
});

Then('the agent\'s marks are showing in the review beside the thread', async function (this: ThreadbearWorld) {
  await this.until('the marks showing', (d) => pane(d)?.marks === true);
});

Then('the agent\'s marks are hidden in the review beside the thread', async function (this: ThreadbearWorld) {
  await this.until('the marks hidden', (d) => pane(d)?.marks === false);
});

When('I press the pen on the review\'s bar', async function (this: ThreadbearWorld) {
  const on = pane(await this.app.dump())?.marks;
  await this.app.do({ cmd: 'click', tip: on ? MARKS_ON : MARKS_OFF });
});

When('I open the comparison window from the review\'s bar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tip: WINDOW });
});
