import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterRead, afterWrite, beforeRead, checkWrite, forget, sharedTreeConflict } from '../lib/files.mjs';

function fixture(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-files-'));
  t.after(() => { forget('a'); forget('b'); fs.rmSync(d, { recursive: true, force: true }); });
  return d;
}
const read = (agent, file) => afterRead(agent, file, beforeRead(file));

test('a whole-file write is rejected after someone else changed the file, until re-read', t => {
  const file = path.join(fixture(t), 'shared.ts');
  fs.writeFileSync(file, 'v1');
  read('a', file); read('b', file);
  assert.equal(checkWrite('a', file), undefined);
  fs.writeFileSync(file, 'v2 by b'); afterWrite('b', file);
  assert.match(checkWrite('a', file, x => `agent ${x}`), /changed by agent b since you last read it/);
  assert.equal(checkWrite('b', file), undefined, 'the writer itself may keep writing');
  read('a', file);
  assert.equal(checkWrite('a', file), undefined);
});

test('external edits (user, formatter) also protect the file', t => {
  const file = path.join(fixture(t), 'x.txt');
  fs.writeFileSync(file, 'one'); read('a', file);
  fs.writeFileSync(file, 'two');
  assert.match(checkWrite('a', file), /changed since you last read it/);
});

test('new files and files no other agent touched are writable; a peer-created file must be read first', t => {
  const d = fixture(t), fresh = path.join(d, 'new.txt'), peer = path.join(d, 'peer.txt'), old = path.join(d, 'old.txt');
  assert.equal(checkWrite('a', fresh), undefined);
  fs.writeFileSync(old, 'existing');
  assert.equal(checkWrite('a', old), undefined);
  fs.writeFileSync(peer, 'by b'); afterWrite('b', peer);
  assert.match(checkWrite('a', peer), /created or modified by b/);
});

test('a read racing a concurrent write leaves the view unknown', t => {
  const file = path.join(fixture(t), 'race.txt');
  fs.writeFileSync(file, 'v1');
  const before = beforeRead(file);
  fs.writeFileSync(file, 'v2'); afterWrite('b', file);
  afterRead('a', file, before);
  assert.match(checkWrite('a', file), /modified by b/);
});

test('git commands that rewrite the shared tree are reserved; read-only git is fine', () => {
  for (const cmd of ['git commit -am x', 'cd app && git checkout -- .', 'git -C repo stash', 'git reset --hard', 'npm test; git clean -fd', 'git.exe switch main'])
    assert.match(sharedTreeConflict(cmd), /reserved|lead/, cmd);
  for (const cmd of ['git status', 'git diff HEAD -- src', 'git log -5', 'git show HEAD:src/a.ts', 'echo commit', 'npm run digit stash'])
    assert.equal(sharedTreeConflict(cmd), undefined, cmd);
});
