// Settings › Connectors (features/connectors.feature). Its lines are what it
// draws: the gateway's machine first, then "<service>: <state>" with its
// button in brackets, and its message under it, indented.
import { Then } from '@cucumber/cucumber';
import type { ThreadbearWorld } from '../support/world.ts';

Then("Settings › Connectors' heading is {string}", async function (this: ThreadbearWorld, heading: string) {
  await this.until(`Connectors headed "${heading}"`, (d) => d.connectors?.lines[0] === heading);
});

Then('Settings › Connectors lists {string}', async function (this: ThreadbearWorld, line: string) {
  await this.until(`"${line}" in Connectors`, (d) => d.connectors?.lines.includes(line));
});

Then("Settings › Connectors doesn't list {string}", async function (this: ThreadbearWorld, line: string) {
  await this.until(`no "${line}" in Connectors`, (d) => d.connectors !== undefined && !d.connectors.lines.includes(line));
});
