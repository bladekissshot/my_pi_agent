// Real SDK sessions against a local fake provider:
// - Lead dispatches parallel tasks with minimal prompts (plus an optional readonly task and check);
// - Concurrent edits on one shared file succeed; stale whole-file write is rejected;
// - Sub-agents write outcomes to sub_agent/{name}/report.md and sub_agent/INDEX.md;
// - Completely decoupled: NO steer/followUp interruption or reminder is sent to the lead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { loadSdk, repositoryRoot } from './sdk-loader.mjs';
import { atomicJson, DEFAULTS, INDEX_RELATIVE } from '../lib/core.mjs';
import { getSettingsController } from '../lib/settings.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-sdk-'));
const agentDir = path.join(root, 'agent'); fs.mkdirSync(agentDir); process.env.PI_CODING_AGENT_DIR = agentDir;
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager, SessionManager } = await loadSdk();
const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
const shared = path.join(cwd, 'shared.txt');
fs.writeFileSync(shared, 'alpha=0\nbeta=0\n');
const until = async (check, ms = 30000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('Timed out waiting for fixture'); await new Promise(r => setTimeout(r, 20)); } };

const seen = { main: [], workers: {} }, staleWrite = [];
const check = `node -e "const s=require('fs').readFileSync('shared.txt','utf8');process.exit(s.includes('alpha=1')&&s.includes('beta=1')?0:7)"`;
const mainScript = [
  { tool: 'delegate_task', input: { tasks: [
    { name: 'alpha', prompt: 'Set alpha=1 in shared.txt', checks: [check], paths: ['shared.txt'] },
    { name: 'beta', prompt: 'Set beta=1 in shared.txt', paths: ['shared.txt'] },
    { name: 'audit', prompt: 'Inspect shared.txt and report its initial lines', readonly: true, model: 'fixture/other', thinking: 'high' },
  ] } },
];
const workerScripts = {
  alpha: [
    { tool: 'read', input: { path: 'shared.txt' } },
    { tool: 'edit', input: { path: 'shared.txt', edits: [{ oldText: 'alpha=0', newText: 'alpha=1' }] } },
    // Wait until beta has edited the same file, then try a stale whole-file overwrite.
    { before: () => until(() => fs.readFileSync(shared, 'utf8').includes('beta=1')), tool: 'write', input: { path: 'shared.txt', content: 'alpha=1\nbeta=0\n' } },
    { text: 'Updated alpha=1 and preserved beta=1.' },
  ],
  beta: [
    { tool: 'read', input: { path: 'shared.txt' } },
    { before: () => until(() => fs.readFileSync(shared, 'utf8').includes('alpha=1')), tool: 'edit', input: { path: 'shared.txt', edits: [{ oldText: 'beta=0', newText: 'beta=1' }] } },
    { tool: 'worker_report', input: { status: 'submitted', summary: 'beta set', changedFiles: ['shared.txt'] } },
  ],
  audit: [
    { tool: 'read', input: { path: 'shared.txt' } },
    { text: 'Read-only audit complete: shared.txt has alpha and beta keys.' },
  ],
};
const server = http.createServer(async (req, res) => {
  let raw = ''; for await (const b of req) raw += b;
  const body = JSON.parse(raw), system = JSON.stringify(body.system), messages = JSON.stringify(body.messages);
  let step;
  if (body.model === 'main') {
    const schema = body.tools.find(t => t.name === 'delegate_task')?.input_schema;
    seen.main.push({ system, tools: (body.tools || []).map(t => t.name), schema });
    step = mainScript.shift();
  } else {
    const name = Object.keys(workerScripts).find(t => system.includes(`sub-agent ${t} (`));
    (seen.workers[name] ??= []).push({ system, messages, model: body.model, thinking: body.thinking, tools: (body.tools || []).map(t => t.name), affinity: req.headers['x-session-affinity'] });
    if (name === 'alpha' && messages.includes('since you last read it')) staleWrite.push(true);
    step = workerScripts[name].shift();
    await step?.before?.();
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'm' + Math.random(), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  if (step?.tool) {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'call-' + Math.random().toString(36).slice(2), name: step.tool, input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: step?.text ?? 'OK.' } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
  }
  send('message_stop', {}); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
atomicJson(path.join(agentDir, 'models.json'), { providers: { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}`, api: 'anthropic-messages', apiKey: 'local-test-only', models: ['worker', 'main', 'other'].map(id => ({ id, name: id, reasoning: id === 'other', input: ['text', 'image'], contextWindow: 64000, maxTokens: 2000 })) } } });
atomicJson(path.join(agentDir, 'auth.json'), {});
atomicJson(path.join(agentDir, 'pi-delegation', 'config.json'), { ...DEFAULTS, mode: 'auto', execModel: 'fixture/worker', execThinking: 'off' });

const runtime = await ModelRuntime.create({ modelsPath: path.join(agentDir, 'models.json'), authPath: path.join(agentDir, 'auth.json'), allowModelNetwork: false });
const settings = SettingsManager.inMemory({ defaultTools: ['read', 'edit', 'write', process.platform === 'win32' ? 'powershell' : 'bash'] });
const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true, additionalExtensionPaths: [repositoryRoot], noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true });
await loader.reload();
const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: runtime.getModel('fixture', 'main'), settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.create(cwd, path.join(agentDir, 'parent-sessions')) });
const errors = [];
try {
  assert.equal(extensionsResult.errors.length, 0, JSON.stringify(extensionsResult.errors));
  await session.bindExtensions({ mode: 'rpc', onError: e => errors.push(e.message) });
  assert(session.getActiveToolNames().includes('delegate_task'), 'AUTO default activates delegation tools in a new session');
  assert(!session.getActiveToolNames().includes('delegate_review'), 'forced delegate_review tool is removed');
  const coordinator = globalThis[Symbol.for('pi-delegation/controllers/v1')].get(session.sessionId);
  assert(getSettingsController(path.join(agentDir, 'pi-delegation'), session.sessionId));

  await session.prompt('Update alpha and beta in parallel and audit shared.txt.');
  assert.match(seen.main[0].system, /Delegation \(AUTO\)/);
  assert.match(seen.main[0].system, /Coordinator state:/);
  assert(seen.main[0].tools.includes('delegate_task'));
  const fields = seen.main[0].schema.properties.tasks.items.properties;
  assert(!('model' in fields) && !('thinking' in fields));
  assert.doesNotMatch(seen.main[0].system, /available models:|fixture\/other/);
  const ids = Object.keys(coordinator.state.jobs);
  assert.equal(ids.length, 3, 'one call dispatched all three tasks');
  await until(() => ids.every(id => coordinator.state.jobs[id].status === 'done'));

  const text = fs.readFileSync(shared, 'utf8');
  assert.equal(text, 'alpha=1\nbeta=1\n', 'both concurrent edits to one file survive; stale overwrite rejected');
  assert.equal(staleWrite.length, 1, 'stale whole-file write was rejected');
  const alpha = Object.values(coordinator.state.jobs).find(j => j.name === 'alpha');
  assert.equal(alpha.checks[0].ok, true, JSON.stringify(alpha.checks));
  assert.deepEqual(alpha.changedFiles, ['shared.txt']);

  // Verify readonly task had no edit/write tools.
  assert.equal(seen.workers.audit[0].model, 'worker');
  assert.equal(coordinator.resolveJob('audit').thinking, 'off');
  const auditTools = seen.workers.audit[0].tools;
  assert(!auditTools.includes('edit') && !auditTools.includes('write'), 'readonly sub-agent has no edit/write');
  for (const name of ['alpha', 'beta']) {
    const first = seen.workers[name][0];
    assert(first.system.includes(`sub-agent ${name}`) && first.system.includes(`sub_agent/${name}/report.md`));
    for (const tool of ['read', 'edit', 'write', 'team_context', 'team_board', 'worker_report']) assert(first.tools.includes(tool), `${name} has ${tool}`);
    assert(!first.tools.some(t => t.startsWith('delegate_')), 'no recursive delegation');
    assert(first.affinity, 'sub-agent requests carry their own session affinity');
  }

  // Verify sub_agent/{name}/report.md & sub_agent/INDEX.md were populated.
  assert.match(fs.readFileSync(path.join(cwd, 'sub_agent', 'alpha', 'report.md'), 'utf8'), /Updated alpha=1/);
  assert.match(fs.readFileSync(path.join(cwd, 'sub_agent', 'beta', 'report.md'), 'utf8'), /beta set/);
  assert.match(fs.readFileSync(path.join(cwd, 'sub_agent', 'audit', 'report.md'), 'utf8'), /Read-only audit complete/);
  assert.match(fs.readFileSync(path.join(cwd, INDEX_RELATIVE), 'utf8'), /done: 3/);

  // Completely decoupled: NO automatic steer/followUp result messages or reminders sent to lead.
  await new Promise(r => setTimeout(r, 400));
  const customMsgs = session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && ['pi-delegation-result', 'pi-delegation-reminder'].includes(e.customType));
  assert.equal(customMsgs.length, 0, 'lead was never interrupted by worker reports or review reminders');

  // Next natural lead turn sees transparent coordinator state in system prompt.
  await session.prompt('Check coordinator visibility on next turn.');
  const secondSystem = seen.main.at(-1).system;
  assert.match(secondSystem, /Tasks \(3, index: sub_agent\/INDEX\.md\): done=3/);

  // Resume in the same session, but with the user's new execution settings.
  coordinator.configure({ execModel: 'fixture/other', execThinking: 'high' });
  await coordinator.steer('audit', 'Summarize again.');
  await until(() => coordinator.resolveJob('audit').status === 'done');
  const resumed = seen.workers.audit.at(-1);
  assert.equal(resumed.affinity, seen.workers.audit[0].affinity);
  assert.equal(resumed.model, 'other');
  assert.equal(resumed.thinking?.type, 'enabled');
  // The SDK clamps unsupported thinking levels; never silently send such a request.
  const requestCount = seen.workers.audit.length;
  coordinator.configure({ execThinking: 'max' });
  await coordinator.steer('audit', 'Try again.');
  await until(() => coordinator.resolveJob('audit').status === 'failed');
  assert.match(coordinator.resolveJob('audit').reason, /thinking level max/);
  assert.equal(seen.workers.audit.length, requestCount);
  assert.deepEqual(errors, []);
  console.log('PASS: locked worker model and thinking on dispatch and resume, decoupled parallel dispatch, readonly mode, file reports, stale-write guard, zero interruptions, transparent lead visibility');
} finally {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose(); server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
