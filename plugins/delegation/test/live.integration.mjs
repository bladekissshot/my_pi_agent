// Live end-to-end run with real models. Defaults: lead and workers both modelhub/deepseek-flash.
//   PI_LIVE_AGENT_DIR=E:\pi-agent\agent PI_LIVE_MAIN=modelhub/deepseek-flash PI_LIVE_WORKER=modelhub/deepseek-flash node test/live.integration.mjs
// The prompt never mentions delegation: AUTO alone must lead to parallel workers, review and acceptance.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { loadSdk, repositoryRoot } from './sdk-loader.mjs';
import { atomicJson, DEFAULTS, run } from '../lib/core.mjs';

const source = process.env.PI_LIVE_AGENT_DIR || process.env.PI_CODING_AGENT_DIR;
if (!source || !fs.existsSync(path.join(source, 'models.json'))) { console.log('SKIP: set PI_LIVE_AGENT_DIR to an agent dir with models.json/auth.json'); process.exit(0); }
const mainRef = process.env.PI_LIVE_MAIN || 'modelhub/deepseek-flash', workerRef = process.env.PI_LIVE_WORKER || 'modelhub/deepseek-flash';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-live-'));
const agentDir = path.join(root, 'agent'); fs.mkdirSync(agentDir);
for (const f of ['models.json', 'auth.json']) if (fs.existsSync(path.join(source, f))) fs.copyFileSync(path.join(source, f), path.join(agentDir, f));
process.env.PI_CODING_AGENT_DIR = agentDir;
atomicJson(path.join(agentDir, 'pi-delegation', 'config.json'), { ...DEFAULTS, mode: 'auto', execModel: workerRef, execThinking: 'low', maxConcurrent: 4, taskTimeoutMs: 900000 });
const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'textkit', type: 'module', scripts: { test: 'node --test' } }, null, 2));
fs.writeFileSync(path.join(cwd, 'README.md'), '# textkit\n\nSmall dependency-free text utilities (Node 22+, ESM).\n');

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager, SessionManager } = await loadSdk();
const runtime = await ModelRuntime.create({ modelsPath: path.join(agentDir, 'models.json'), authPath: path.join(agentDir, 'auth.json'), allowModelNetwork: false });
const [mp, ...mid] = mainRef.split('/');
const model = runtime.getModel(mp, mid.join('/'));
assert(model, `main model ${mainRef} not found`);
const shell = process.platform === 'win32' ? 'powershell' : 'bash';
const settings = SettingsManager.inMemory({ defaultTools: ['read', 'edit', 'write', shell, 'grep', 'find', 'ls'], defaultThinkingLevel: 'medium' });
const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true, additionalExtensionPaths: [repositoryRoot], noSkills: true, noPromptTemplates: true, noThemes: true });
await loader.reload();
const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: 'medium', settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.create(cwd, path.join(agentDir, 'sessions')) });
const started = Date.now(), log = (...a) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s]`, ...a);
let ok = false;
try {
  assert.equal(extensionsResult.errors.length, 0, JSON.stringify(extensionsResult.errors));
  await session.bindExtensions({ mode: 'rpc', onError: e => log('extension error', e.message) });
  assert(session.getActiveToolNames().includes('delegate_task'));
  const c = globalThis[Symbol.for('pi-delegation/controllers/v1')].get(session.sessionId);
  let last = '';
  const timer = setInterval(() => {
    const s = Object.values(c.state.jobs).map(j => `${j.id}:${j.spec.title}:${j.status}`).join(' | ');
    if (s !== last) { last = s; log('tasks', s || '(none)'); }
  }, 1000);
  session.subscribe(e => { if (e.type === 'tool_execution_start' && e.toolName.startsWith('delegate_')) log('lead →', e.toolName); });
  await session.prompt(process.env.PI_LIVE_SCENARIO === 'shared' ? [
    'Build textkit in this directory. There is one shared registry file, src/index.mjs, that must export every function; README.md must document every function.',
    'Modules: src/slugify.mjs (slugify with accent folding), src/roman.mjs (toRoman/fromRoman 1..3999), src/wrap.mjs (word wrap), src/csv.mjs (parseCsv/stringifyCsv with quotes and newlines).',
    'Each module adds its own export line to src/index.mjs and its own section to README.md, and has a node:test file under test/. `npm test` must pass.',
  ].join('\n') : [
    'Build textkit in this directory: four independent ESM modules under src/, each with its own node:test file under test/:',
    '1. src/slugify.mjs — slugify(text, {separator="-"}) with Unicode accent folding (é→e), lowercase, collapse separators, trim.',
    '2. src/roman.mjs — toRoman(n) and fromRoman(s) for 1..3999, throwing RangeError/TypeError on invalid input.',
    '3. src/wrap.mjs — wrap(text, width) word wrapping that never breaks words shorter than width and hard-splits longer ones.',
    '4. src/csv.mjs — parseCsv(text) and stringifyCsv(rows) supporting quotes, escaped quotes, commas and newlines inside fields.',
    'Then add src/index.mjs re-exporting everything and document the API in README.md. `npm test` must pass.',
  ].join('\n'));
  // Wait until every task reaches a terminal state and the lead has settled.
  const deadline = Date.now() + 25 * 60 * 1000;
  for (;;) {
    const jobs = Object.values(c.state.jobs);
    const closed = jobs.length && jobs.every(j => ['done', 'accepted', 'cancelled', 'failed', 'timeout'].includes(j.status));
    if (closed && !session.isStreaming) { await new Promise(r => setTimeout(r, 3000)); if (!session.isStreaming) break; }
    if (Date.now() > deadline) throw new Error('Live run timed out: ' + last);
    await new Promise(r => setTimeout(r, 1000));
  }
  clearInterval(timer);
  const jobs = Object.values(c.state.jobs);
  const spans = jobs.filter(j => j.startedAt).map(j => [j.startedAt, j.startedAt + (j.activeMs || 0)]);
  const overlap = spans.some(([a, b], i) => spans.some(([x, y], k) => k !== i && a < y && x < b));
  const test = await run(process.execPath, ['--test'], { cwd, timeoutMs: 120000 });
  const summary = { tasks: jobs.length, statuses: jobs.map(j => j.status), parallel: overlap, autoFixes: jobs.reduce((s, j) => s + (j.autoFixes || 0), 0),
    workerTokens: jobs.reduce((s, j) => s + (j.usage?.total || 0), 0), leadTokens: c.state.parent.usage.total, minutes: ((Date.now() - started) / 60000).toFixed(1), npmTest: test.code };
  log('summary', JSON.stringify(summary));
  assert(jobs.length >= 2, 'lead delegated at least two tasks on its own');
  assert(overlap, 'workers ran in parallel');
  assert.equal(test.code, 0, test.stdout + test.stderr);
  ok = true;
  console.log('PASS: live delegation without being asked; parallel workers; integrated tests pass');
} finally {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
  if (ok || !process.env.PI_LIVE_KEEP) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); else console.log('kept', root);
}
