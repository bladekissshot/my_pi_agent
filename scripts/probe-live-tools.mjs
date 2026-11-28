// Disposable proof of tool updates during a real SDK turn; not a production plugin loader.
import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager, SessionManager } from '../projects/pi/packages/coding-agent/dist/index.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-live-tool-'));
process.env.PI_CODING_AGENT_DIR = root;
const plugin = path.join(root, 'tool.mjs');
const started = Promise.withResolvers();
const releaseOld = Promise.withResolvers();
const requests = [], results = [];
let pi, session, watcher, shutdowns = 0, starts = 0;
let update = Promise.resolve(), previous, loadError, revision = 0;

const provider = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const step = requests.push(JSON.parse(raw));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: `fixture-${step}`, type: 'message', role: 'assistant', model: 'fixture',
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  if (step <= 2) {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `call-${step}`, name: 'live_demo', input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'finished' } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: step <= 2 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop');
  res.end();
});

async function until(predicate, description) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${description}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function save(source) {
  const pending = `${plugin}.pending`;
  await fs.writeFile(pending, source);
  await fs.rename(pending, plugin);
}

async function refresh() {
  const source = await fs.readFile(plugin, 'utf8');
  if (source === previous) return;
  previous = source;
  try {
    const { version } = await import(`${pathToFileURL(plugin).href}?revision=${++revision}`);
    assert.equal(typeof version, 'string');
    pi.registerTool({ name: 'live_demo', label: 'Live demo', description: `fixture ${version}`,
      parameters: { type: 'object', properties: {} }, async execute() {
        if (version === 'v1') {
          started.resolve();
          await releaseOld.promise;
        }
        results.push(version);
        return { content: [{ type: 'text', text: version }], details: {} };
      } });
    loadError = undefined;
  } catch (error) { loadError = error; }
}

try {
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const modelsPath = path.join(root, 'models.json');
  await fs.writeFile(modelsPath, JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${provider.address().port}`,
    api: 'anthropic-messages', apiKey: 'fixture-only', models: [{ id: 'fixture', name: 'fixture', reasoning: false,
      input: ['text'], contextWindow: 8000, maxTokens: 2000 }] } } }));
  const modelRuntime = await ModelRuntime.create({ modelsPath, authPath: path.join(root, 'auth.json'), allowModelNetwork: false });
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true,
    noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories: [api => {
      pi = api;
      pi.on('session_start', () => { starts++; });
      pi.on('session_shutdown', () => { shutdowns++; });
    }] });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime, model: modelRuntime.getModel('local', 'fixture'),
    settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(root) }));
  await session.bindExtensions({ mode: 'rpc' });
  const description = () => session.getAllTools().find(tool => tool.name === 'live_demo')?.description;

  watcher = watch(root, (_event, file) => {
    if (file === path.basename(plugin)) update = update.then(refresh).catch(error => { loadError = error; });
  });
  await save('export const version = "v1";');
  await until(() => description() === 'fixture v1', 'watcher installs v1');

  const id = session.sessionId;
  const run = session.prompt('Run the tool twice.');
  await Promise.race([started.promise, run.then(() => { throw new Error('Turn ended before v1 started'); })]);
  assert.equal(session.isStreaming, true);

  await save('this is not valid JavaScript');
  await until(() => loadError instanceof SyntaxError, 'watcher rejects invalid code');
  assert.equal(description(), 'fixture v1');
  await save('export const version = "v2";');
  await until(() => description() === 'fixture v2', 'watcher installs v2');
  assert.equal(session.isStreaming, true);

  releaseOld.resolve();
  await run;
  assert.deepEqual(results, ['v1', 'v2']);
  assert.deepEqual(requests.slice(0, 2).map(req => req.tools.find(tool => tool.name === 'live_demo').description), ['fixture v1', 'fixture v2']);
  assert.equal(session.sessionId, id);
  assert.equal(starts, 1);
  assert.equal(shutdowns, 0);
  console.log('PASS: save auto-updated the live tool, an invalid edit retained v1, and the same turn finished v1 then used v2 without reload.');
} finally {
  watcher?.close();
  await update;
  releaseOld.resolve();
  session?.dispose();
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
