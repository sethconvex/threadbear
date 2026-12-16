import { Then, When } from '@cucumber/cucumber';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Label = { label: string };

When('I comment {string} in the task drawer', async function (this: ThreadbearWorld, text: string) {
  await this.until('the comment box at the bottom of the task', async () => {
    await this.app.do({ cmd: 'project', scrollTaskToEnd: true });
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    return labels.some((item) => item.label === 'Post a task comment');
  });
  await this.app.do({ cmd: 'click', tip: 'Write a task comment' });
  await this.app.do({ cmd: 'type', here: true, text });
  await this.app.do({ cmd: 'click', tip: 'Post a task comment' });
});

Then('the comparison task has one comment from me saying {string}', async function (this: ThreadbearWorld, text: string) {
  await this.until('one saved comment', async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskActivity', params: { taskId: 't_demo0006' } });
    const { items } = JSON.parse(okValue(response)) as { items: { kind: string; by: string; body: string }[] };
    return items.filter((i) => i.kind === 'comment' && i.by === 'you' && i.body === text).length === 1;
  });
});
