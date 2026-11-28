// Called by the real production delegation fixture with a live (unsent) session and its Plugins tab open.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function testLivePanels({ root, project, origin, page, sessionId, server }) {
  const source = path.join(root, 'live-test-package');
  const web = path.join(source, 'web');
  const file = (name, text) => fs.writeFile(path.join(web, name), text);
  const version = v => fs.writeFile(path.join(source, 'package.json'), JSON.stringify({ name: 'live-test-plugin', version: v, piWeb: { apiVersion: 1 } }));
  const jsonPost = (url, body) => fetch(origin + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let installedSource = source;
  const configure = async action => {
    const response = await jsonPost('/api/plugins', { action, cwd: project, source: installedSource, scope: 'global' });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    if (action === 'install') installedSource = body.packages.find(p => p.packageName === 'live-test-plugin').source;
  };
  const getBuild = async () => (await (await fetch(origin + '/api/local-refresh')).json()).current.buildId;
  const getPanel = async () => (await (await fetch(origin + '/api/plugins?panels=1&cwd=' + encodeURIComponent(project))).json()).packages.find(p => p.packageName === 'live-test-plugin')?.livePanel;
  const id = await getBuild();
  const pid = server.pid;
  const marker = await page.evaluate(() => window.__livePanelDocument = crypto.randomUUID());
  const originalPanel = `import { useState } from 'react'; import { title } from './title'; import './colors.css';
    export default function Panel({config, call, saveConfig}) { const [result, setResult] = useState('-'); return <article className="live-probe"><h3>{title}</h3><strong>{config.label}</strong><button onClick={async()=>setResult(await call('read'))}>Read live code</button><button onClick={()=>saveConfig({label:'Saved preference'})}>Save preference</button><output>{result}</output></article> }`;
  await fs.mkdir(web, { recursive: true });
  await Promise.all([version('1.0.0'), file('panel.tsx', originalPanel), file('title.ts', 'export const title="Panel one"'),
    file('action.ts', `import { value } from './logic'; export default ({sessionId}) => value + ':' + sessionId`),
    file('logic.ts', 'export const value="backend-one"'), file('config.json', '{"label":"Config one"}'), file('colors.css', '.live-probe { border-top: 3px solid red }')]);
  const row = page.getByRole('button', { name: /^live-test-plugin/ });
  assert.equal(await row.count(), 0);
  await configure('install');
  await row.click();
  await page.getByText('Panel one', { exact: true }).waitFor();
  const box = page.locator('article.live-probe');
  const run = () => box.getByRole('button', { name: 'Read live code' }).click();
  await run();
  await box.getByText(`backend-one:${sessionId}`, { exact: true }).waitFor();
  const before = await getPanel();
  await file('config.json', '{"label":"Config two"}');
  await box.getByText('Config two', { exact: true }).waitFor();
  assert.equal(await box.locator('output').textContent(), `backend-one:${sessionId}`, 'config-only change preserves component state');
  await version('1.1.0');
  await file('logic.ts', 'export const value="backend-two"');
  const changed = page.waitForResponse(async r => r.url().includes('/api/plugins?panels=1') && (await r.json()).packages.some(p => p.packageName === 'live-test-plugin' && p.livePanel.revision !== before.revision && p.version === '1.1.0'));
  await changed;
  await run();
  await box.getByText(`backend-two:${sessionId}`, { exact: true }).waitFor();
  assert.equal((await jsonPost('/api/plugins/live', { source: installedSource, revision: before.revision, action: 'read' })).status, 409);
  await box.getByRole('button', { name: 'Save preference' }).click();
  await box.getByText('Saved preference', { exact: true }).waitFor();
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(web, 'config.json'), 'utf8')), {label:'Config two'});
  await file('title.ts', 'export const title="Panel two"');
  await box.getByText('Panel two', { exact: true }).waitFor();
  await file('colors.css', '.live-probe { border-top: 11px solid blue }');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('article.live-probe')).borderTopWidth === '11px');
  await file('panel.tsx', 'export default function ( broken,');
  await page.locator('#top-plugins-panel [role="alert"]').waitFor();
  await box.getByText('Panel two', { exact: true }).waitFor();
  await run();
  await box.getByText(`backend-two:${sessionId}`, { exact: true }).waitFor();
  await file('panel.tsx', originalPanel);
  await page.locator('#top-plugins-panel [role="alert"]').waitFor({ state: 'detached' });
  await configure('disable');
  await box.waitFor({ state: 'detached' });
  assert.equal((await jsonPost('/api/plugins/live', { source: installedSource, revision: before.revision, action: 'read' })).status, 404);
  await configure('remove');
  await row.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.__livePanelDocument), marker, 'the top document never reloaded');
  assert.equal(await getBuild(), id);
  assert.equal(server.pid, pid); assert.equal(server.exitCode, null);
  assert.equal((await (await fetch(`${origin}/api/agent/${sessionId}?systemPrompt=0`)).json()).running, true);
  console.log(JSON.stringify({ livePanel: 'PASS', pid, buildId: id, sessionId, sameDocument: true }));
}
