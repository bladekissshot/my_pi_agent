import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INDEX_RELATIVE, hasWorkerReportBody, indexAbsolutePath, makeTaskName, readWorkerReportBody, reportAbsolutePath, writeIndex, writeTaskReport } from '../lib/reports.mjs';

function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-delegation-reports-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('makeTaskName sanitizes paths, handles Unicode, avoids Windows reserved names and collisions', () => {
  const used = new Set();
  const a = makeTaskName('Audit: google/genai *?', '', used);
  used.add(a.toLowerCase());
  assert.equal(a, 'Audit-google-genai');
  const a2 = makeTaskName('Audit: google/genai *?', '', used);
  used.add(a2.toLowerCase());
  assert.equal(a2, 'Audit-google-genai-2');
  const cn = makeTaskName('', '排查 索引/写入 异常\n第二行忽略', used);
  assert.equal(cn, '排查-索引-写入-异常');
  const reserved = makeTaskName('CON', '', used);
  assert.equal(reserved, 'task');
});

test('writeTaskReport preserves worker-authored body while refreshing metadata and diagnostics', t => {
  const d = dir(t);
  const job = {
    id: 't-12345678', name: 'audit-api', status: 'running', model: 'cheap/m', thinking: 'low', cwd: d,
    spec: { prompt: 'Audit the API' }, usage: { total: 500 }, activeMs: 1000, turns: 2, changedFiles: [],
    sessionFile: '/tmp/worker.jsonl',
  };
  writeTaskReport(d, job);
  const file = reportAbsolutePath(d, job.name);
  assert.equal(hasWorkerReportBody(file), false, 'initial placeholder does not count as worker-authored body');

  // Worker writes its own report content directly.
  fs.writeFileSync(file, '# My Findings\n\nRoot cause is line 42.\n');
  assert.equal(hasWorkerReportBody(file), true);

  // Coordinator updates status to failed with diagnostics, preserving worker body.
  job.status = 'failed';
  job.reason = 'check exited 1';
  job.lastActivity = 'powershell npm test';
  job.checks = [{ command: 'npm test', code: 1, ok: false, output: 'AssertionError' }];
  writeTaskReport(d, job);
  let content = fs.readFileSync(file, 'utf8');
  assert.match(content, /Status\*\*: `failed`/);
  assert.match(content, /Root cause is line 42/);
  assert.match(content, /## Failed Checks/);
  assert.match(content, /AssertionError/);

  // Later recovery to done removes the stale diagnostics block while still keeping the worker body.
  job.status = 'done';
  job.reason = 'all green';
  job.checks = [{ command: 'npm test', code: 0, ok: true, output: 'ok' }];
  writeTaskReport(d, job);
  content = fs.readFileSync(file, 'utf8');
  assert.match(content, /Status\*\*: `done`/);
  assert.match(content, /Root cause is line 42/);
  assert.doesNotMatch(content, /## Diagnostics/);
  assert.doesNotMatch(content, /## Failed Checks/);
  assert.equal(readWorkerReportBody(file), '# My Findings\n\nRoot cause is line 42.');
});

test('writeIndex skips empty sessions and writes transparent overview + abnormal section once tasks exist', t => {
  const d = dir(t);
  writeIndex(d, { sessionId: 's1', jobs: {} }, { mode: 'auto', maxConcurrent: 4 });
  assert.equal(fs.existsSync(indexAbsolutePath(d)), false, 'no sub_agent directory created before any task');

  writeIndex(d, {
    sessionId: 's1',
    jobs: {
      't-1': { id: 't-1', name: 'ok-task', status: 'done', model: 'p/m', activeMs: 3000, usage: { total: 1200 }, reportPath: 'sub_agent/ok-task/report.md', createdAt: 1, reason: 'done' },
      't-2': { id: 't-2', name: 'slow-task', status: 'timeout', model: 'p/m', activeMs: 60000, usage: { total: 9000 }, reportPath: 'sub_agent/slow-task/report.md', sessionFile: '/logs/s2.jsonl', createdAt: 2, reason: 'timed out' },
    },
  }, { mode: 'auto', maxConcurrent: 8 });

  const idx = fs.readFileSync(path.join(d, INDEX_RELATIVE), 'utf8');
  assert.match(idx, /\*\*Tasks \(2\)\*\*: done: 1, timeout: 1/);
  assert.match(idx, /`sub_agent\/ok-task\/report\.md`/);
  assert.match(idx, /## Needs Attention/);
  assert.match(idx, /`slow-task` \(`t-2`, `timeout`\)/);
  assert.match(idx, /\/logs\/s2\.jsonl/);
});
