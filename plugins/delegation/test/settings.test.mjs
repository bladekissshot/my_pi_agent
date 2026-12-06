import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULTS, atomicJson, Coordinator } from '../lib/core.mjs';
import { configRevision, readDefaultSettings, saveDefaultSettings, validateConfigPatch, registerSettingsController, getSettingsController } from '../lib/settings.mjs';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('settings reject invalid or hidden fields before writing any preference', t => {
  const dir = temporary(t);
  for (const patch of [null, [], { maxConcurrent: 1.5 }, { maxConcurrent: 33 }, { maxTurns: 16 }, { taskTimeoutMs: 9999 }, { taskTimeoutMs: Infinity }, { panel: 'false' }, { execThinking: 'turbo' }, { execModel: 'worker' }, { execModel: 'p/a\n' }, { mode: 'on' }, { unknown: 1 }, JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => saveDefaultSettings(dir, patch));
    assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
  }
  assert.deepEqual(validateConfigPatch({ mode: 'auto', execModel: 'provider/nested/model:tag', maxConcurrent: 16, taskTimeoutMs: 7200000 }), { mode: 'auto', execModel: 'provider/nested/model:tag', maxConcurrent: 16, taskTimeoutMs: 7200000 });
});

test('AUTO can be the default for new sessions; unknown stored fields survive', t => {
  const dir = temporary(t);
  atomicJson(path.join(dir, 'config.json'), { ...DEFAULTS, futureSetting: 'keep' });
  const before = readDefaultSettings(dir);
  assert.equal(before.config.mode, 'off');
  assert.equal('futureSetting' in before.config, false);
  const after = saveDefaultSettings(dir, { mode: 'auto', execModel: 'local/worker', execThinking: 'high', taskTimeoutMs: 20000 }, before.revision);
  assert.equal(after.config.mode, 'auto');
  assert.notEqual(after.revision, before.revision);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'))).futureSetting, 'keep');
  assert.throws(() => saveDefaultSettings(dir, { panel: false }, before.revision), { status: 409 });
  assert.deepEqual(readDefaultSettings(dir), after);
});

test('a new coordinator starts with the default mode; a session choice survives restart', t => {
  const dir = temporary(t);
  atomicJson(path.join(dir, 'config.json'), { ...DEFAULTS, mode: 'auto' });
  const fresh = new Coordinator({ dir, cwd: dir, sessionId: 'fresh', runner: async () => ({}) });
  assert.equal(fresh.config.mode, 'auto');
  fresh.configure({ mode: 'off' });
  fresh.close();
  const restored = new Coordinator({ dir, cwd: dir, sessionId: 'fresh', runner: async () => ({}) });
  assert.equal(restored.config.mode, 'off');
  restored.close();
});

test('registry is scoped to agent directory and old cleanup cannot remove a replacement', t => {
  const dir = temporary(t);
  const first = {}, second = {};
  const release = registerSettingsController(dir, 'one', first);
  assert.equal(getSettingsController(dir, 'one'), first);
  assert.equal(getSettingsController(path.join(dir, 'other'), 'one'), undefined);
  const releaseSecond = registerSettingsController(dir, 'one', second);
  release();
  assert.equal(getSettingsController(dir, 'one'), second);
  releaseSecond();
  assert.equal(getSettingsController(dir, 'one'), undefined);
  assert.equal(configRevision({ ...DEFAULTS }), configRevision({ ...DEFAULTS, ignored: true }));
});
