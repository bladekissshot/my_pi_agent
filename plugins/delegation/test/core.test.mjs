import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Coordinator, DEFAULTS, INDEX_RELATIVE, atomicJson, findPathOverlaps, treeLines, validateSpec } from '../lib/core.mjs';

function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-core-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };
const task = (name, extra = {}) => ({ name, prompt: `Do ${name}`, ...extra });

/** Scripted worker: each run() pops the next scripted result. */
function scripted(plan) {
  const calls = [], workers = new Map();
  const queues = Object.fromEntries(Object.entries(plan).map(([k, v]) => [k, [...v]]));
  const runner = async job => {
    const key = job.spec.name || job.spec.title || job.name;
    const steps = (queues[key] ??= []);
    const w = { messages: [], steered: [], disposed: false, streaming: false,
      isStreaming: () => w.streaming,
      async run(message) {
        w.messages.push(message); calls.push({ id: job.id, name: job.name, message });
        const step = steps.shift() ?? { text: `Finished ${job.name}` };
        if (step.gate) { w.streaming = true; await step.gate; w.streaming = false; }
        return typeof step === 'function' ? step(job) : step;
      },
      async steer(note) { w.steered.push(note); }, abort() { w.aborted = true; }, async dispose() { w.disposed = true; } };
    workers.set(key, w);
    return w;
  };
  return { runner, calls, workers };
}
function coordinator(t, runner, extra = {}) {
  const d = dir(t);
  const notified = [];
  const c = new Coordinator({ dir: d, cwd: d, sessionId: 's', runner, notify: j => notified.push(`${j.id}:${j.status}`), config: { ...DEFAULTS, mode: 'auto', execModel: 'cheap/model', maxConcurrent: 2, ...extra } });
  t.after(() => c.close());
  return { c, d, notified };
}

test('validateSpec requires only a prompt (or plain string); checks/acceptance/name/readonly are all optional', () => {
  assert.throws(() => validateSpec({}), /prompt/);
  const plain = validateSpec('Investigate why cache misses happen\nMore details');
  assert.equal(plain.prompt, 'Investigate why cache misses happen\nMore details');
  assert.equal(plain.title, 'Investigate why cache misses happen');
  assert.equal(plain.acceptance, undefined);

  const rich = validateSpec({
    name: 'csv-parser',
    prompt: 'Implement CSV parser',
    readonly: true,
    checks: ['node --test test/csv.test.mjs'],
    paths: 'src/csv.mjs',
    model: 'p/m', thinking: 'high',
  });
  assert.equal(rich.name, 'csv-parser');
  assert.equal(rich.readonly, true);
  assert.deepEqual(rich.acceptance, [{ criterion: 'node --test test/csv.test.mjs', command: 'node --test test/csv.test.mjs' }]);
  assert.deepEqual(rich.paths, ['src/csv.mjs']);
  assert.equal(rich.model, undefined);
  assert.equal(rich.thinking, undefined);
});

test('runs tasks in parallel up to limit, writes sub_agent/{name}/report.md & INDEX.md, and never touches existing .git', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const { runner, calls } = scripted({
    a: [{ gate: gates[0].promise, text: 'Result A' }],
    b: [{ gate: gates[1].promise, text: 'Result B' }],
    c: [{ gate: gates[2].promise, text: 'Result C' }],
  });
  const { c, d, notified } = coordinator(t, runner);
  // Simulate an existing git repository: coordinator must NOT write .gitignore or .git/info/exclude.
  fs.mkdirSync(path.join(d, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(d, '.git', 'info', 'exclude'), '# owner rules\n');

  const [a, b, cc] = c.submit([task('a'), task('b'), task('c')]);
  await until(() => calls.length === 2);
  assert.deepEqual([a.status, b.status, cc.status], ['running', 'running', 'queued']);
  gates[0].resolve();
  await until(() => calls.length === 3);
  assert.equal(c.state.jobs[a.id].status, 'done');
  gates[1].resolve(); gates[2].resolve();
  await until(() => notified.length === 3);
  assert.deepEqual(notified.map(n => n.split(':')[1]), ['done', 'done', 'done']);

  // Verify report files & index exist and contain conclusions.
  for (const [name, expected] of [['a', 'Result A'], ['b', 'Result B'], ['c', 'Result C']]) {
    const content = fs.readFileSync(path.join(d, 'sub_agent', name, 'report.md'), 'utf8');
    assert.match(content, /Status\*\*: `done`/);
    assert.match(content, new RegExp(expected));
  }
  const index = fs.readFileSync(path.join(d, INDEX_RELATIVE), 'utf8');
  assert.match(index, /done: 3/);
  // Existing git repo untouched.
  assert.equal(fs.existsSync(path.join(d, '.gitignore')), false);
  assert.equal(fs.readFileSync(path.join(d, '.git', 'info', 'exclude'), 'utf8'), '# owner rules\n');
});

test('nudges once if worker stops with empty output, then fails; timeout gets dedicated status and diagnostics', async t => {
  const { runner, calls } = scripted({
    quiet: [{}, {}],
    slow: [{ timedOut: true }],
  });
  const { c, d } = coordinator(t, runner);
  const [q, s] = c.submit([task('quiet'), task('slow')]);
  await until(() => c.state.jobs[q.id].status === 'failed' && c.state.jobs[s.id].status === 'timeout');
  assert.equal(calls.filter(x => x.id === q.id).length, 2, 'one nudge before failing');
  assert.match(fs.readFileSync(path.join(d, s.reportPath), 'utf8'), /Status\*\*: `timeout`/);
  assert.match(fs.readFileSync(path.join(d, INDEX_RELATIVE), 'utf8'), /## Needs Attention/);

  // Resume failed task by name (keeps session context) and finish cleanly.
  await c.steer('quiet', 'please summarize');
  await until(() => c.state.jobs[q.id].status === 'done');
  assert.equal(calls.at(-1).message, 'please summarize');
});

test('optional checks run automatically, serialize per cwd, auto-fix on failure, and mark done on pass', async t => {
  const d0 = { path: '' };
  const { runner, calls } = scripted({
    checked: [
      { text: 'first try' },
      () => { fs.writeFileSync(d0.path, 'ok'); return { text: 'fixed' }; },
    ],
  });
  const { c, d } = coordinator(t, runner);
  d0.path = path.join(d, 'flag.txt');
  const command = `node -e "process.exit(require('fs').existsSync('flag.txt')?0:3)"`;
  const [j] = c.submit([task('checked', { checks: [command] })]);
  await until(() => c.state.jobs[j.id].status === 'done', 20000);
  assert.equal(calls.length, 2);
  assert.match(calls[1].message, /Automatic checks failed[\s\S]*exit 3/);
  assert.equal(c.state.jobs[j.id].checks[0].ok, true);
  assert.equal(c.state.jobs[j.id].autoFixes, 1);
  assert.match(fs.readFileSync(path.join(d, j.reportPath), 'utf8'), /fixed/);
});

test('dependsOn starts automatically once upstream finishes (no manual accept), and done tasks can be resumed via steer', async t => {
  const { runner, calls, workers } = scripted({
    api: [{ report: { status: 'blocked', summary: 'Which endpoint?' } }, { text: 'Built /v2 endpoint' }, { text: 'Added rate limit to /v2' }],
    ui: [{ text: 'Wired UI to /v2' }],
  });
  const { c, d } = coordinator(t, runner);
  const [api, ui] = c.submit([task('api'), task('ui', { dependsOn: ['api'] })]);
  await until(() => c.state.jobs[api.id].status === 'blocked');
  assert.equal(c.state.jobs[ui.id].status, 'waiting');

  await c.steer('api', 'Use /v2');
  await until(() => c.state.jobs[api.id].status === 'done' && c.state.jobs[ui.id].status === 'done');
  assert.equal(workers.get('api').disposed, true, 'done worker session is released from memory');

  // Even after done, lead can follow up with steer and refresh report.md.
  await c.steer('api', 'Also add rate limiting');
  await until(() => calls.filter(x => x.id === api.id).length === 3 && c.state.jobs[api.id].status === 'done');
  assert.match(fs.readFileSync(path.join(d, api.reportPath), 'utf8'), /Added rate limit to \/v2/);
});

test('failed upstream blocks downstream automatically with clear reason', async t => {
  const { runner } = scripted({
    up: [{ error: 'upstream crashed' }],
    down: [{ text: 'should not run' }],
  });
  const { c } = coordinator(t, runner);
  const [up, down] = c.submit([task('up'), task('down', { dependsOn: ['up'] })]);
  await until(() => c.state.jobs[up.id].status === 'failed' && c.state.jobs[down.id].status === 'blocked');
  assert.match(c.state.jobs[down.id].reason, /up/);
});

test('wait supports any and all modes; findPathOverlaps flags concurrent overlaps only', async t => {
  const g1 = Promise.withResolvers(), g2 = Promise.withResolvers();
  const { runner } = scripted({
    fast: [{ gate: g1.promise, text: 'fast done' }],
    slow: [{ gate: g2.promise, text: 'slow done' }],
  });
  const { c } = coordinator(t, runner);
  const jobs = c.submit([
    task('fast', { paths: ['src/shared.ts'] }),
    task('slow', { paths: ['src/shared.ts'] }),
  ]);
  const overlaps = findPathOverlaps(jobs);
  assert.equal(overlaps.length, 1);
  assert.deepEqual(overlaps[0].paths, ['src/shared.ts']);

  const anyPromise = c.wait(jobs.map(j => j.id), 5000, 'any');
  const allPromise = c.wait(jobs.map(j => j.id), 5000, 'all');
  g1.resolve();
  const afterAny = await anyPromise;
  assert.equal(afterAny.find(j => j.name === 'fast').status, 'done');
  assert.equal(afterAny.find(j => j.name === 'slow').status, 'running');
  g2.resolve();
  const afterAll = await allPromise;
  assert.equal(afterAll.every(j => j.status === 'done'), true);
});

test('steering a running worker goes to its live session; stop cancels it', async t => {
  const gate = Promise.withResolvers();
  const { runner, workers } = scripted({ long: [{ gate: gate.promise }] });
  const { c } = coordinator(t, runner);
  const [j] = c.submit([task('long')]);
  await until(() => workers.get('long')?.streaming);
  assert.match(await c.steer(j.id, 'also cover edge cases'), /running worker/);
  assert.deepEqual(workers.get('long').steered, ['also cover edge cases']);
  c.cancel(j.id, 'not needed');
  assert.equal(c.state.jobs[j.id].status, 'cancelled');
  assert.equal(workers.get('long').aborted, true);
  gate.resolve();
  await until(() => c.running.size === 0);
  assert.equal(c.state.jobs[j.id].status, 'cancelled');
});

test('restart marks unfinished tasks interrupted and they can resume; legacy files are kept as history', async t => {
  const d = dir(t);
  atomicJson(path.join(d, 'runs', 'old.json'), { version: 1, sessionId: 'old', jobs: { 't-1': { id: 't-1', status: 'blocked', spec: { title: 'legacy' } } }, parent: { model: '', status: 'idle', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, activeMs: 0 } });
  const legacy = new Coordinator({ dir: d, cwd: d, sessionId: 'old', runner: async () => ({}) });
  assert.equal(legacy.state.jobs['t-1'].legacy, true);
  assert.equal(legacy.state.jobs['t-1'].status, 'cancelled');
  assert.doesNotThrow(() => treeLines(legacy.state, legacy.config));
  legacy.close();

  const gate = Promise.withResolvers();
  const first = scripted({ x: [{ gate: gate.promise }] });
  const c1 = new Coordinator({ dir: d, cwd: d, sessionId: 'r', runner: first.runner, config: { ...DEFAULTS, mode: 'auto', execModel: 'p/m' } });
  const [j] = c1.submit([task('x')]);
  await until(() => first.workers.get('x')?.streaming);
  c1.close(); gate.resolve();
  const second = scripted({});
  const c2 = new Coordinator({ dir: d, cwd: d, sessionId: 'r', runner: second.runner });
  t.after(() => c2.close());
  assert.equal(c2.state.jobs[j.id].status, 'interrupted');
  assert.equal(c2.config.mode, 'auto', 'session opt-in survives restart');
  await c2.steer(j.id, 'continue');
  await until(() => c2.state.jobs[j.id].status === 'done');
});

test('task overrides cannot replace configured execution settings or bypass invalid config; cwd still works', async t => {
  const { runner } = scripted({});
  const { c, d } = coordinator(t, runner, {});
  c.checkModel = m => { if (m === 'bad/model') throw new Error('Model bad/model is not available'); };
  const sub = path.join(d, 'pkg'); fs.mkdirSync(sub);
  c.configure({ execModel: '' });
  assert.throws(() => c.submit(task('bad', { model: 'strong/model' })), /No execution model configured/);
  c.configure({ execModel: 'bad/model' });
  assert.throws(() => c.submit(task('bad', { model: 'strong/model' })), /not available/);
  c.configure({ execModel: 'cheap/model', execThinking: 'medium' });
  assert.throws(() => c.submit([task('dep', { dependsOn: ['missing'] })]), /unknown dependency/);
  assert.equal(Object.keys(c.state.jobs).length, 0);
  const [j] = c.submit([task('strong', { model: 'strong/model', cwd: 'pkg', thinking: 'high' })]);
  assert.equal(j.model, 'cheap/model'); assert.equal(j.cwd, sub); assert.equal(j.thinking, 'medium');
  await until(() => j.status === 'done');
});

test('queued and resumed tasks use current user settings, not a cached worker or historical overrides', async t => {
  const gate = Promise.withResolvers();
  const { runner, workers } = scripted({ a: [{ gate: gate.promise, report: { status: 'blocked', summary: 'waiting' } }] });
  const starts = [];
  const { c } = coordinator(t, job => {
    starts.push([job.name, job.model, job.thinking]);
    return runner(job);
  }, { maxConcurrent: 1 });
  const [a, b] = c.submit([task('a'), task('b')]);
  await until(() => workers.get('a')?.streaming);
  const cached = workers.get('a');
  c.configure({ execModel: 'new/model', execThinking: 'high' });
  gate.resolve();
  await until(() => a.status === 'blocked' && b.status === 'done');
  Object.assign(a.spec, { model: 'old/override', thinking: 'off' });
  await c.steer('a', 'continue');
  await until(() => a.status === 'done');
  assert.equal(cached.disposed, true);
  assert.deepEqual(starts, [['a', 'cheap/model', 'low'], ['b', 'new/model', 'high'], ['a', 'new/model', 'high']]);
});

test('mode off cancels queued work and refuses new tasks', async t => {
  const gate = Promise.withResolvers();
  const { runner } = scripted({ a: [{ gate: gate.promise }], b: [{ gate: gate.promise }] });
  const { c } = coordinator(t, runner, { maxConcurrent: 1 });
  const [, b] = c.submit([task('a'), task('b')]);
  c.configure({ mode: 'off' });
  assert.equal(c.state.jobs[b.id].status, 'cancelled');
  assert.throws(() => c.submit([task('c')]), /off/);
  gate.resolve();
});
