// The nightly retro for every person (retro.ts): one task with the nightly job, made once, adopted when the person
// made one by hand, off for good once its workflow ends; GET /api/retro/episodes reads the own tasks. No Claude Code runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-retro-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });

const store = await import('./store.ts');
const { ensureRetro, retroEpisodes, retroHome, isRetroJob, RETRO_CRON, nightWork, nightSignals, sonnetFix, NIGHTLY_MAX_GAP } = await import('./retro.ts');
const retroTasks = () => store.listTasks().filter((t) => t.workflow?.jobs?.some((j) => isRetroJob(j.prompt)));

test('one retro task with the nightly job, made once', () => {
  const made = ensureRetro();
  assert.equal(made.length, 1);
  const t = store.getTask(made[0])!;
  assert.equal(t.title, 'Nightly care');
  assert.equal(t.workflow?.jobs?.[0].cron, RETRO_CRON);
  assert.ok(t.workflow!.jobs![0].nextRunAt > Date.now());
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'done'), 'the intro shows as a card');
  assert.equal(t.quiet, true, 'its idle row stays out of the task lists');
  assert.deepEqual(ensureRetro(), []);
  assert.equal(retroTasks().length, 1);
});

test('nightly care turned off for the whole install: the job of an existing chat does not run', async () => {
  const { tick } = await import('./runner.ts');
  const [t] = retroTasks();
  store.updateTask(t.id, { workflow: { jobs: [{ ...t.workflow!.jobs[0], nextRunAt: Date.now() - 1000 }] } });
  process.env.TASKDESK_RETRO = 'off';
  try { tick(); } finally { delete process.env.TASKDESK_RETRO; }
  const [job] = store.getTask(t.id)!.workflow!.jobs;
  assert.equal(job.skips, 1);
  assert.equal(job.tally?.runs ?? 0, 0);
});

test('the nightly care job is no forgotten monitor; a monitor next to it still is', async () => {
  const { activeNonBotJobs, nonBotScheduleNote } = await import('./straycron.ts');
  ensureRetro();
  const [t] = retroTasks();
  assert.ok(t, 'the nightly care task');
  // No note in the agent's instructions, no ask_user reminder, no turned-back report_done for it (#1572).
  assert.deepEqual(activeNonBotJobs(t), []);
  assert.equal(nonBotScheduleNote(t, 'Alice'), '');
  const watch = { id: 'w1', cron: '*/10 * * * *', prompt: 'Check master CI.', nextRunAt: Date.now() + 60_000, gate: 'exit 1' };
  assert.deepEqual(activeNonBotJobs({ ...t, workflow: { jobs: [...t.workflow!.jobs, watch] } }).map((j) => j.id), ['w1']);
  // Only on the nightly care task: the same job on another task still counts.
  assert.equal(activeNonBotJobs({ ...t, quiet: undefined }).length, 1);
});

test('a retro task from before the quiet flag gets it', () => {
  const [t] = retroTasks();
  store.updateTask(t.id, { quiet: undefined });
  assert.equal(store.getTask(t.id)!.quiet, undefined);
  ensureRetro();
  assert.equal(store.getTask(t.id)!.quiet, true);
});

test('archived: the retro goes on', () => {
  const [t] = retroTasks();
  store.updateTask(t.id, { status: 'archived' });
  assert.deepEqual(ensureRetro(), []);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'retro.json'), 'utf8'));
  assert.notEqual(state._.off, true);
});

test('workflow ended by the person: off for good', () => {
  const [t] = retroTasks();
  store.updateTask(t.id, { workflow: null });
  assert.deepEqual(ensureRetro(), []);
  assert.deepEqual(ensureRetro(), []);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'retro.json'), 'utf8'));
  assert.equal(state._.off, true);
});

test('a retro scheduled by hand is taken over, not doubled', () => {
  fs.rmSync(path.join(dir, 'data', 'retro.json'));
  const own = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', title: 'My retro' });
  store.updateTask(own.id, { status: 'input', pending: 'done', workflow: { jobs: [{ id: 'j', cron: '0 4 * * *', prompt: 'Follow /opt/taskdesk/kit/retro/NIGHTLY.md', nextRunAt: Date.now() + 1e6 }] } });
  assert.deepEqual(ensureRetro(), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'retro.json'), 'utf8'))._.taskId, own.id);
});

test('episodes: a card and the answer', () => {
  const t = store.createTask({ prompt: 'Fix it', cwd: dir, model: 'opus', title: 'Fix it' });
  store.addEvent(t.id, { kind: 'user', text: 'Fix it', by: 'person', mode: 'continue' });
  store.addEvent(t.id, { kind: 'ask', question: 'Merge PR #1?', options: [{ label: 'Merge' }], links: [], commands: [] });
  store.addEvent(t.id, { kind: 'user', text: 'Merge it.', by: 'person', mode: 'continue' });
  const r = retroEpisodes(null, Date.now() - 60_000);
  const ep = r.episodes.find((e) => e.task === t.id);
  assert.equal(ep?.type, 'ask');
  assert.equal(ep?.reply, 'Merge it.');
  assert.ok((r.metrics.asks as number) >= 1);
});

test('a retro from single-user days, owned by a person now, moves into their home (the wrapper refuses any other folder)', () => {
  const alice = { linuxUser: 'td-alice' };
  const home = path.join(process.env.TASKDESK_PEOPLE_HOME ?? '/home', 'td-alice');
  assert.equal(retroHome({ cwd: '/home/taskdesk' }, alice), home);
  assert.equal(retroHome({ cwd: '/home/td-alicex' }, alice), home);
  assert.equal(retroHome({ cwd: home }, alice), null);
  assert.equal(retroHome({ cwd: path.join(home, 'Source') }, alice), null);
  assert.equal(retroHome({ cwd: '/home/taskdesk' }, undefined), null, 'single-user: the service home is right');
});

test('nightly care: Settings › Maintenance pauses and resumes only the own nightly job; an old "Nightly retro" gets the new name', async () => {
  const { setNightly, nightlyStatus } = await import('./retro.ts');
  fs.rmSync(path.join(dir, 'data', 'retro.json'));
  // Only this one has a retro job now, so it is the one taken over.
  for (const o of retroTasks()) store.updateTask(o.id, { workflow: null });
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', title: 'Nightly retro' });
  store.updateTask(t.id, { workflow: { jobs: [
    { id: 'mine', cron: '30 3 * * *', prompt: 'Nightly retro run. Follow /opt/taskdesk/kit/retro/NIGHTLY.md', nextRunAt: Date.now() + 1e6 },
    { id: 'other', cron: '50 3 * * *', prompt: 'Nightly retro run for person id "bob". Follow /opt/taskdesk/kit/retro/NIGHTLY.md', nextRunAt: Date.now() + 1e6 },
  ] } });
  assert.deepEqual(ensureRetro(), [], 'taken over, not doubled');
  assert.equal(store.getTask(t.id)!.title, 'Nightly care');
  assert.equal(nightlyStatus(null).on, true);
  assert.equal(setNightly(null, false).on, false);
  const jobs = store.getTask(t.id)!.workflow!.jobs;
  assert.ok(jobs.find((j) => j.id === 'mine')!.paused, 'own job paused');
  assert.ok(!jobs.find((j) => j.id === 'other')!.paused, "a colleague's retro job stays");
  assert.equal(setNightly(null, true).on, true);
  assert.ok(!store.getTask(t.id)!.workflow!.jobs.find((j) => j.id === 'mine')!.paused);
  assert.equal(retroTasks().length, 1, 'no second task');
  // A stale off flag in retro.json does not hide an active job, and setNightly(true) clears it (and unpauses).
  fs.writeFileSync(path.join(dir, 'data', 'retro.json'), JSON.stringify({ _: { taskId: t.id, off: true } }));
  assert.equal(nightlyStatus(null).on, true);
  assert.equal(setNightly(null, false).on, false);
  assert.equal(setNightly(null, true).on, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'retro.json'), 'utf8'))._.off, undefined);
});

test('nightly care turned back on: a next run that passed goes to the job\'s own time and zone, not 03:30', async () => {
  const { setNightly } = await import('./retro.ts');
  const { nextCron } = await import('./cronzone.ts');
  const id = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'retro.json'), 'utf8'))._.taskId as string;
  const mine = () => store.getTask(id)!.workflow!.jobs.find((j) => j.id === 'mine')!;
  const before = mine();
  // The person moved it to 23:00 Tokyo (Scheduled › Edit schedule), turned care off, and the run passed meanwhile.
  const edit = (patch: object) => store.updateTask(id, { workflow: { jobs: store.getTask(id)!.workflow!.jobs.map((j) => (j.id === 'mine' ? { ...j, ...patch } : j)) } });
  edit({ cron: '0 23 * * *', tz: 'Asia/Tokyo' });
  assert.equal(setNightly(null, false).on, false);
  edit({ nextRunAt: Date.now() - 3_600_000 });
  assert.equal(setNightly(null, true).on, true);
  assert.equal(mine().nextRunAt, nextCron('0 23 * * *', Date.now(), 'Asia/Tokyo'));
  // A next run still ahead stays as it is.
  assert.equal(setNightly(null, false).on, false);
  edit({ nextRunAt: Date.now() + 3_600_000 });
  const ahead = mine().nextRunAt;
  assert.equal(setNightly(null, true).on, true);
  assert.equal(mine().nextRunAt, ahead);
  edit({ cron: before.cron, tz: before.tz, nextRunAt: before.nextRunAt });
});

test('a quiet night costs no model call; anything new, a failure, an update problem or a week without a run does', () => {
  const now = Date.now();
  const quiet = { episodes: 0, messages: 0, openFailures: 0, updateProblem: false, lastRunAt: now - 864e5 };
  assert.equal(nightWork(quiet, now), null);
  assert.ok(nightWork({ ...quiet, episodes: 2 }, now));
  assert.ok(nightWork({ ...quiet, messages: 1 }, now));
  assert.ok(nightWork({ ...quiet, openFailures: 1 }, now));
  assert.ok(nightWork({ ...quiet, updateProblem: true }, now));
  assert.ok(nightWork({ ...quiet, lastRunAt: now - NIGHTLY_MAX_GAP }, now), 'once a week anyway');
  assert.ok(nightWork({ ...quiet, lastRunAt: undefined }, now), 'never ran');
});

test('nightly care runs on Sonnet; a task on Opus moves once', () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', provider: 'claude', title: 'Old nightly' });
  assert.equal(sonnetFix(store.getTask(t.id)), true);
  assert.equal(store.getTask(t.id)!.model, 'sonnet');
  assert.equal(sonnetFix(store.getTask(t.id)), false);
});

test('a night whose only news is nightly care\'s own morning card, open or answered, is quiet', () => {
  const id = retroTasks()[0].id;
  const lastRun = Date.now();
  store.addEvent(id, { kind: 'ask', question: 'Nightly care: 3 interruptions. Apply the proposed changes?', options: [{ label: 'Apply all (Recommended)' }, { label: 'Review one by one' }], links: [], commands: [] });
  assert.equal(nightWork(nightSignals(null, lastRun, Date.now(), id)), null, 'its own open card');
  store.addEvent(id, { kind: 'user', text: 'Apply all (Recommended)', by: 'person', mode: 'continue' });
  assert.equal(nightWork(nightSignals(null, lastRun, Date.now(), id)), null, 'the answer to it');
});

test('a quiet-night check leaves chats whose newest event is older than the last run unread', () => {
  const data = process.env.TASKDESK_DATA!;
  const eventsFile = (id: string) => path.join(data, 'events', `${id}.jsonl`);
  const old = store.createTask({ prompt: 'old', cwd: dir, model: 'm', title: 'Old chat' });
  store.updateTask(old.id, { status: 'archived', plan: null });
  const oldAt = Date.now() - 3 * 864e5;
  fs.writeFileSync(eventsFile(old.id), `${JSON.stringify({ id: 'old1', at: oldAt, kind: 'user', text: 'last week', by: 'person', mode: 'continue' })}\n`);
  const live = store.createTask({ prompt: 'today', cwd: dir, model: 'm', title: 'Today' });
  store.addEvent(live.id, { kind: 'user', text: 'please look at this', by: 'person', mode: 'continue' });
  store.sweepEvents(0);
  const lastRun = Date.now() - 864e5;
  const signals = nightSignals(null, lastRun, Date.now());
  assert.equal(store.eventsLoaded(old.id), false, 'an archived chat with nothing new stays out of memory');
  assert.ok(signals.messages >= 1, 'a message since the last run still counts');
  store.sweepEvents(0);
  retroEpisodes(null, lastRun);
  assert.equal(store.eventsLoaded(old.id), false, 'the episode list skips the same chat');
});

test('newest event time for the quiet-night skip: missing, empty, torn, CRLF, bad JSON, huge last line, out of order, append', () => {
  const data = process.env.TASKDESK_DATA!;
  const eventsFile = (id: string) => path.join(data, 'events', `${id}.jsonl`);
  const archived = (title: string) => {
    const t = store.createTask({ prompt: title, cwd: dir, model: 'm', title });
    store.updateTask(t.id, { status: 'archived', plan: null });
    return t;
  };
  const lastRun = Date.now() - 864e5;

  const missing = archived('missing');
  assert.equal(store.newestEventAt(missing.id), 0);
  assert.equal(store.eventsLoaded(missing.id), false);

  const empty = archived('empty');
  fs.writeFileSync(eventsFile(empty.id), '');
  assert.equal(store.newestEventAt(empty.id), 0);

  const torn = archived('torn');
  fs.writeFileSync(eventsFile(torn.id), `${JSON.stringify({ id: 'a', at: lastRun - 10, kind: 'assistant', text: 'old' })}\n{"id":"b","at":${lastRun + 10}`);
  assert.equal(store.newestEventAt(torn.id), lastRun - 10, 'a half-written last line is ignored');

  const crlf = archived('crlf');
  fs.writeFileSync(eventsFile(crlf.id), `${JSON.stringify({ id: 'a', at: lastRun + 5, kind: 'assistant', text: 'ok' })}\r\n`);
  assert.equal(store.newestEventAt(crlf.id), lastRun + 5);

  const bad = archived('bad');
  fs.writeFileSync(eventsFile(bad.id), `${JSON.stringify({ id: 'a', at: lastRun + 7, kind: 'assistant', text: 'ok' })}\nnot-json\n`);
  assert.equal(store.newestEventAt(bad.id), lastRun + 7);

  const huge = archived('huge');
  fs.writeFileSync(eventsFile(huge.id), `${JSON.stringify({ id: 'a', at: lastRun - 50, kind: 'assistant', text: 'old' })}\n${JSON.stringify({ id: 'b', at: lastRun + 50, kind: 'assistant', text: 'x'.repeat(70_000) })}\n`);
  assert.equal(store.newestEventAt(huge.id), lastRun + 50, 'a last line past the tail falls back to a full read');

  const ooo = archived('ooo');
  fs.writeFileSync(eventsFile(ooo.id), [
    JSON.stringify({ id: 'a', at: lastRun + 20, kind: 'user', text: 'new', by: 'person', mode: 'continue' }),
    JSON.stringify({ id: 'b', kind: 'assistant', text: 'no at' }),
    JSON.stringify({ id: 'c', at: 'nope', kind: 'assistant', text: 'bad at' }),
    JSON.stringify({ id: 'd', at: lastRun - 20, kind: 'assistant', text: 'old last' }),
  ].join('\n') + '\n');
  assert.equal(store.newestEventAt(ooo.id), lastRun + 20, 'the newest time wins, not the last line');
  store.sweepEvents(0);
  nightSignals(null, lastRun, Date.now());
  assert.equal(store.eventsLoaded(ooo.id), true, 'an earlier event in the window still loads the chat');

  const bound = archived('bound');
  fs.writeFileSync(eventsFile(bound.id), `${JSON.stringify({ id: 'a', at: lastRun, kind: 'user', text: 'exact', by: 'person', mode: 'continue' })}\n`);
  store.sweepEvents(0);
  nightSignals(null, lastRun, Date.now());
  assert.equal(store.eventsLoaded(bound.id), true, 'an event at the last-run time is in the window');

  const gone = archived('gone');
  fs.writeFileSync(eventsFile(gone.id), `${JSON.stringify({ id: 'a', at: lastRun - 5, kind: 'assistant', text: 'x' })}\n`);
  assert.equal(store.newestEventAt(gone.id), lastRun - 5);
  fs.unlinkSync(eventsFile(gone.id));
  assert.equal(store.newestEventAt(gone.id), 0);

  const live = store.createTask({ prompt: 'append', cwd: dir, model: 'm', title: 'append' });
  fs.writeFileSync(eventsFile(live.id), `${JSON.stringify({ id: 'a', at: lastRun - 100, kind: 'user', text: 'old', by: 'person', mode: 'continue' })}\n`);
  store.sweepEvents(0);
  store.addEvent(live.id, { kind: 'user', text: 'new', by: 'person', mode: 'continue' });
  store.sweepEvents(0);
  assert.ok(store.newestEventAt(live.id) >= lastRun, 'an append updates the newest time');
  nightSignals(null, lastRun, Date.now());
  assert.equal(store.eventsLoaded(live.id), true, 'a new message is not skipped');

  const secret = store.createTask({ prompt: 'secret', cwd: dir, model: 'm', title: 'secret', incognito: true });
  store.addEvent(secret.id, { kind: 'user', text: 'hidden work', by: 'person', mode: 'continue' });
  store.sweepEvents(0);
  const before = nightSignals(null, lastRun, Date.now()).messages;
  store.sweepEvents(0);
  assert.equal(store.eventsLoaded(secret.id), false, 'an incognito chat is not read');
  assert.equal(nightSignals(null, lastRun, Date.now()).messages, before);
});
