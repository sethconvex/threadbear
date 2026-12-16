import { Then } from '@cucumber/cucumber';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Label = { label: string };

Then('the thread has {int} task control(s) named {string}', async function (this: ThreadbearWorld, count: number, name: string) {
  await this.until(`${count} task controls named "${name}"`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    return labels.filter((item) => item.label === name).length === count;
  });
});

Then('the activity bar has no Tasks button', async function (this: ThreadbearWorld) {
  await this.until('the activity bar without Tasks', (d) => {
    const activity = d.rails?.activity ?? [];
    return activity.length > 0 && !activity.some((button) => button.title === 'Tasks');
  });
});

Then('the task {string} is {word} with {int} linked thread(s)', async function (this: ThreadbearWorld, title: string, state: string, count: number) {
  await this.until(`"${title}" saved as ${state} with ${count} threads`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    const { task } = JSON.parse(okValue(response)) as { task?: { state: string; threadIds: string[] } };
    return task?.state === state && task.threadIds.length === count;
  });
});

Then('the project {string} appears before {string} in the Tasks sidebar', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until('project order in Tasks', async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as Label[];
    const index = (name: string) => labels.findIndex(item => item.label === `Show ${name} in Tasks`);
    return index(first) >= 0 && index(first) < index(second);
  });
});
