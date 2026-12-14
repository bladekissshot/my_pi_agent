import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run } from './commands.mjs';
import { fingerprint } from './files.mjs';
import { INDEX_RELATIVE, hasWorkerReportBody, makeTaskName, reportAbsolutePath, reportRelativePath, writeIndex, writeTaskReport } from './reports.mjs';
export { run, INDEX_RELATIVE };

// Lifecycle: queued/waiting -> running -> (checking) -> done | failed | timeout | blocked | cancelled.
// Any non-cancelled stopped task (including done) can be resumed with delegate_steer in its original session.
export const ACTIVE = new Set(['running', 'checking']);
export const PENDING = new Set(['queued', 'waiting']);
export const DONE = new Set(['done', 'accepted']);
export const TERMINAL = new Set(['done', 'accepted', 'cancelled']);
export const RESUMABLE = new Set(['done', 'review', 'blocked', 'failed', 'timeout', 'interrupted']);
export const ATTENTION = new Set(['failed', 'timeout', 'blocked', 'interrupted']);
export const MAX_AUTO_FIXES = 2;
export const MAX_NUDGES = 1;

export const DEFAULTS = { mode: 'off', execModel: '', execThinking: 'low', maxConcurrent: 4, taskTimeoutMs: 1800000, panel: true };
export const LIMITS = { maxConcurrent: [1, 32], taskTimeoutMs: [10000, 86400000] };

export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  // Windows can briefly refuse a rename while a scanner holds the target; retry instead of failing the task.
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
    }
  }
}
export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error(`Cannot read ${path.basename(file)}: ${e.message}`); }
}
const clamp = (value, [min, max], fallback) => Math.max(min, Math.min(max, Number(value) || fallback));
export function loadConfig(dir) {
  const c = { ...DEFAULTS, ...readJson(path.join(dir, 'config.json'), {}) };
  if (!['off', 'auto'].includes(c.mode)) c.mode = 'off';
  c.maxConcurrent = Math.round(clamp(c.maxConcurrent, LIMITS.maxConcurrent, DEFAULTS.maxConcurrent));
  c.taskTimeoutMs = clamp(c.taskTimeoutMs, LIMITS.taskTimeoutMs, DEFAULTS.taskTimeoutMs);
  delete c.maxTurns;
  return c;
}
export function saveConfig(dir, changes) {
  const c = { ...loadConfig(dir), ...changes };
  atomicJson(path.join(dir, 'config.json'), c); return c;
}

export function blankUsage() { return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }; }
export function addUsage(a, b = {}) {
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) a[k] += (Number(b[k]) || 0);
  a.total = a.input + a.output + a.cacheRead + a.cacheWrite; return a;
}
export function usageFromEntries(entries) {
  const u = blankUsage(), seen = new Set();
  for (const e of entries) if (e.type === 'message' && e.message?.role === 'assistant' && !seen.has(e.id)) { seen.add(e.id); addUsage(u, e.message.usage); }
  return u;
}
export function usageByModel(entries) {
  const groups = {}, seen = new Set();
  for (const e of entries) if (e.type === 'message' && e.message?.role === 'assistant' && !seen.has(e.id)) {
    seen.add(e.id); addUsage(groups[`${e.message.provider || 'unknown'}/${e.message.model || 'unknown'}`] ??= blankUsage(), e.message.usage);
  }
  return groups;
}

const str = v => typeof v === 'string' ? v.trim() : '';
function list(value) {
  if (value === undefined || value === null || value === '') return [];
  return (Array.isArray(value) ? value : [value]).map(v => str(v)).filter(Boolean);
}

function normalizeChecks(rawChecks, rawAcceptance) {
  const out = [];
  for (const item of (Array.isArray(rawChecks) ? rawChecks : rawChecks ? [rawChecks] : [])) {
    if (typeof item === 'string' && str(item)) out.push({ criterion: str(item), command: str(item) });
    else if (item && typeof item === 'object') {
      const command = str(item.command);
      const criterion = str(item.criterion) || str(item.description) || command;
      if (criterion) out.push({ criterion, ...(command ? { command } : {}) });
    }
  }
  for (const a of (Array.isArray(rawAcceptance) ? rawAcceptance : rawAcceptance ? [rawAcceptance] : [])) {
    if (typeof a === 'string') { if (str(a)) out.push({ criterion: str(a) }); continue; }
    if (!a || typeof a !== 'object') continue;
    const criterion = str(a.criterion) || str(a.description) || str(a.expected) || str(a.command);
    if (criterion) out.push({ criterion, ...(str(a.command) ? { command: str(a.command) } : {}) });
  }
  return out;
}

/**
 * Low-friction task spec: only a prompt (or instructions) is required.
 * A plain string is also accepted as a shorthand prompt.
 */
export function validateSpec(raw) {
  if (typeof raw === 'string') raw = { prompt: raw };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each task must be an object or prompt string');
  const prompt = str(raw.prompt) || str(raw.instructions);
  if (!prompt) throw new Error('Task requires prompt (or instructions)');
  const firstLine = prompt.split(/\r?\n/).find(l => l.trim()) || prompt;
  const title = (str(raw.title) || str(raw.name) || firstLine).replace(/[\r\n]+/g, ' ').slice(0, 120);
  const spec = { title, prompt, instructions: prompt };
  if (str(raw.name)) spec.name = str(raw.name);
  if (str(raw.context)) spec.context = str(raw.context);
  if (raw.readonly === true) spec.readonly = true;
  const acceptance = normalizeChecks(raw.checks, raw.acceptance);
  if (acceptance.length) spec.acceptance = acceptance;
  for (const key of ['paths', 'dependsOn']) { const v = list(raw[key]); if (v.length) spec[key] = v; }
  if (str(raw.cwd)) spec.cwd = str(raw.cwd);
  if (JSON.stringify(spec).length > 200000) throw new Error('Task spec too large; reference files instead of pasting them');
  return spec;
}

/** Detect expected path overlaps between concurrent tasks in the same batch (advisory only). */
export function findPathOverlaps(jobs) {
  const norm = p => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const depends = (a, b) => {
    const visited = new Set(), stack = [...(a.dependsOn || [])];
    while (stack.length) {
      const id = stack.pop();
      if (id === b.id) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      const dep = jobs.find(j => j.id === id);
      if (dep?.dependsOn) stack.push(...dep.dependsOn);
    }
    return false;
  };
  const overlaps = [];
  for (let i = 0; i < jobs.length; i++) {
    for (let k = i + 1; k < jobs.length; k++) {
      const a = jobs[i], b = jobs[k];
      if (!a.spec.paths?.length || !b.spec.paths?.length) continue;
      if (a.cwd !== b.cwd || depends(a, b) || depends(b, a)) continue;
      const setA = new Set(a.spec.paths.map(norm));
      const shared = b.spec.paths.filter(p => setA.has(norm(p)));
      if (shared.length) overlaps.push({ tasks: [a.name, b.name], paths: shared });
    }
  }
  return overlaps;
}

export function elapsed(node, now = Date.now()) { return (node.activeMs || 0) + (node.activeSince ? now - node.activeSince : 0); }
const states = { off: '关闭', idle: '待命', running: '运行', checking: '检查中', done: '已完成', review: '待查看', accepted: '已完成', blocked: '阻塞', failed: '失败', timeout: '超时', cancelled: '取消', interrupted: '中断', queued: '排队', waiting: '等待依赖', blockedUi: '等待确认' };
const marks = { running: '●', checking: '◉', done: '✓', review: '◇', accepted: '✓', blocked: '!', failed: '×', timeout: '⏱', interrupted: '!', queued: '○', waiting: '○', cancelled: '-' };
export function fmtNumber(n = 0) { return n >= 1000000 ? (n / 1000000).toFixed(2) + 'm' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n); }
export function fmtTime(ms = 0) { const s = Math.floor(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; }
const clean = s => String(s || '').replace(/[\r\n\x1b]+/g, ' ');
export function treeLines(state, config, now = Date.now(), color = true) {
  const paint = (code, s) => color ? `\x1b[${code}m${s}\x1b[0m` : s;
  const jobs = Object.values(state.jobs), u = { ...state.parent.usage };
  for (const j of jobs) addUsage(u, j.usage);
  const count = set => jobs.filter(j => !j.legacy && set.has(j.status)).length;
  const stats = (usage, node) => `↑${fmtNumber(usage.input)} ↓${fmtNumber(usage.output)} 缓存${fmtNumber(usage.cacheRead + usage.cacheWrite)} · ${fmtTime(elapsed(node, now))}`;
  const mainUsage = state.parent.byModel?.[state.parent.model] || state.parent.usage;
  const mainTime = state.parent.modelTimes?.[state.parent.model] || state.parent;
  const lines = [paint('1;36', `${config.mode.toUpperCase()} · ${count(ACTIVE)} 运行 ${count(PENDING)} 排队 ${count(DONE)} 完成 ${count(ATTENTION)} 异常 · 并发 ${config.maxConcurrent} · 合计 ${fmtNumber(u.total)} tokens`),
    paint('1', `主模型 ${state.parent.model || '未选择'} [${states[state.parent.status] || state.parent.status}] · ${stats(mainUsage, mainTime)}`)];
  const visible = jobs.filter(j => !j.legacy).slice(-12);
  visible.forEach((j, i) => {
    const last = i === visible.length - 1, prefix = last ? '└─' : '├─', indent = last ? '   ' : '│  ';
    const c = ATTENTION.has(j.status) ? '31' : DONE.has(j.status) ? '32' : ACTIVE.has(j.status) ? '36' : '33';
    lines.push(`${prefix} ${paint(c, `${marks[j.status] || '○'} ${states[j.status] || j.status}`)} ${j.name || j.id} (${j.id}) · ${j.model} · ${stats(j.usage, j)}`);
    const detail = ACTIVE.has(j.status) ? j.activity : ATTENTION.has(j.status) ? j.reason : j.reportPath;
    if (detail) lines.push(`${indent}${clean(detail).slice(0, 110)}`);
  });
  if (!visible.length) lines.push(`└─ 执行模型 ${config.execModel || '尚未选择'} · 尚无委派任务`);
  const hidden = jobs.filter(j => !j.legacy).length - visible.length;
  if (hidden > 0) lines.push(`另有 ${hidden} 个历史任务，可用 /delegation status 查看。`);
  return lines;
}

const tail = (s, n = 4000) => { s = String(s || ''); return s.length > n ? '…' + s.slice(-n) : s; };
/** Run a check command the way the agents' shell tool would (PowerShell on Windows). */
export async function runCheck(command, options) {
  if (process.platform !== 'win32') return run(command, [], { ...options, shell: true });
  const file = path.join(os.tmpdir(), `pi-delegation-check-${crypto.randomUUID()}.ps1`);
  fs.writeFileSync(file, `\ufeff$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8\n${command}\n$__ok=$?; $__code=$LASTEXITCODE\nif ($__code -is [int] -and $__code -ne 0) { exit $__code }; if (-not $__ok) { exit 1 }; exit 0\n`);
  try { return await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], options); }
  finally { fs.rmSync(file, { force: true }); }
}

export class Coordinator {
  constructor({ dir, sessionId, cwd, runner, changed = () => {}, notify = () => {}, checkModel = () => {}, config }) {
    Object.assign(this, { dir, cwd, runner, changed, notify, checkModel });
    this.file = path.join(dir, 'runs', sessionId + '.json');
    const saved = readJson(this.file, null);
    this.state = saved?.version === 2 ? saved : { version: 2, sessionId, cwd, createdAt: saved?.createdAt || Date.now(), parent: saved?.parent || { model: '', status: 'idle', usage: blankUsage(), activeMs: 0 }, jobs: {} };
    if (saved && saved.version !== 2) {
      for (const j of Object.values(saved.jobs || {})) this.state.jobs[j.id] = { ...j, legacy: true, spec: { title: j.spec?.title || j.id }, status: j.status === 'accepted' ? 'accepted' : 'cancelled' };
      this.state.config = saved.config;
    }
    this.config = { ...(config || loadConfig(dir)), ...(this.state.config || {}) };
    delete this.config.maxTurns;
    this.workers = new Map(); this.running = new Map(); this.checkQueues = new Map(); this.closed = false;
    const interrupted = [];
    for (const j of Object.values(this.state.jobs)) {
      if (!j.legacy && !j.name) { j.name = j.id; j.reportPath = reportRelativePath(j.name); }
      if (ACTIVE.has(j.status) || PENDING.has(j.status)) {
        this.interrupt(j, this.state.updatedAt, '宿主重启：任务已中断，可用 delegate_steer 发消息继续（保留原会话上下文）。');
        interrupted.push(j);
      }
    }
    const parent = this.state.parent;
    if (parent.activeSince) { parent.activeMs = elapsed(parent, this.state.updatedAt || parent.activeSince); delete parent.activeSince; }
    for (const item of Object.values(parent.modelTimes || {})) if (item.activeSince) { item.activeMs = elapsed(item, this.state.updatedAt || item.activeSince); delete item.activeSince; }
    parent.status = 'idle';
    this.persist();
    if (interrupted.length) {
      for (const j of interrupted) writeTaskReport(this.cwd, j);
      writeIndex(this.cwd, this.state, this.config);
    }
  }
  interrupt(j, at, reason) {
    if (j.activeSince) { j.activeMs = elapsed(j, at || Date.now()); delete j.activeSince; }
    j.status = 'interrupted'; j.reason = reason;
  }
  persist() {
    clearTimeout(this.touchTimer); this.touchTimer = undefined;
    this.state.updatedAt = Date.now(); this.state.config = this.config;
    atomicJson(this.file, this.state); this.changed();
  }
  /** Progress is frequent; coalesce writes. Status changes call persist() directly. */
  touch() {
    if (this.closed || this.touchTimer) return;
    this.touchTimer = setTimeout(() => { this.touchTimer = undefined; if (!this.closed) this.persist(); }, 500);
    this.touchTimer.unref?.();
  }
  syncReports(job) {
    if (job && !job.legacy) writeTaskReport(this.cwd, job);
    writeIndex(this.cwd, this.state, this.config);
  }
  resolveJob(ref) {
    const key = str(ref);
    if (!key) return undefined;
    if (this.state.jobs[key] && !this.state.jobs[key].legacy) return this.state.jobs[key];
    return Object.values(this.state.jobs).find(j => !j.legacy && (j.name === key || j.spec?.title === key));
  }
  updateParent(model, usage, status, byModel) {
    const parent = this.state.parent, now = Date.now();
    parent.modelTimes ??= {};
    const old = parent.modelTimes[parent.model];
    if (old?.activeSince) { old.activeMs = elapsed(old, now); delete old.activeSince; }
    if ((status || parent.status) === 'running') { parent.modelTimes[model] ??= { activeMs: 0 }; parent.modelTimes[model].activeSince = now; }
    if (byModel) parent.byModel = byModel;
    Object.assign(parent, { model, usage });
    if (status === 'running' && !parent.activeSince) parent.activeSince = now;
    if (status && status !== 'running' && parent.activeSince) { parent.activeMs = elapsed(parent, now); delete parent.activeSince; }
    if (status) parent.status = status;
    this.touch();
  }
  busy() { return Object.values(this.state.jobs).some(j => ACTIVE.has(j.status) || PENDING.has(j.status)); }
  summary() {
    const jobs = Object.values(this.state.jobs).filter(j => !j.legacy);
    const counts = { running: 0, checking: 0, queued: 0, waiting: 0, done: 0, failed: 0, timeout: 0, blocked: 0, interrupted: 0, cancelled: 0 };
    for (const j of jobs) {
      if (DONE.has(j.status)) counts.done++;
      else if (j.status in counts) counts[j.status]++;
    }
    return {
      total: jobs.length,
      counts,
      activeCount: counts.running + counts.checking,
      pendingCount: counts.queued + counts.waiting,
      availableSlots: Math.max(0, this.config.maxConcurrent - this.running.size),
      indexPath: jobs.length ? INDEX_RELATIVE : undefined,
      active: jobs.filter(j => ACTIVE.has(j.status) || PENDING.has(j.status)).map(j => ({ id: j.id, name: j.name, status: j.status, activity: j.activity, reportPath: j.reportPath })),
      attention: jobs.filter(j => ATTENTION.has(j.status)).map(j => ({ id: j.id, name: j.name, status: j.status, reason: j.reason, reportPath: j.reportPath, sessionFile: j.sessionFile })),
    };
  }
  configure(changes) {
    this.config = { ...this.config, ...changes };
    if (changes.mode === 'off') {
      const cancelled = [];
      for (const j of Object.values(this.state.jobs)) if (PENDING.has(j.status)) { j.status = 'cancelled'; j.reason = '委派已关闭，未启动任务已取消。'; cancelled.push(j); }
      for (const j of cancelled) writeTaskReport(this.cwd, j);
      if (cancelled.length) writeIndex(this.cwd, this.state, this.config);
    }
    this.persist(); this.pump();
  }
  executionSettings() {
    const { execModel: model, execThinking: thinking } = this.config;
    if (!model) throw new Error('No execution model configured. Ask the user to set /delegation exec provider/model.');
    this.checkModel(model);
    return { model, thinking };
  }
  /** Create one or more tasks. dependsOn may name existing task IDs/names/titles or earlier tasks in the same batch. */
  submit(rawList) {
    if (this.closed || this.config.mode !== 'auto') throw new Error('Delegation is off. The user can enable it with /delegation auto.');
    const specs = (Array.isArray(rawList) ? rawList : [rawList]).map(validateSpec);
    if (!specs.length) throw new Error('Provide at least one task');
    const existingNames = new Set(Object.values(this.state.jobs).filter(j => !j.legacy && j.name).map(j => j.name.toLowerCase()));
    const batch = new Map(), jobs = [];
    const execution = this.executionSettings();
    for (const spec of specs) {
      const cwd = spec.cwd ? path.resolve(this.cwd, spec.cwd) : this.cwd;
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Task "${spec.title}": cwd ${cwd} is not a directory`);
      const dependsOn = (spec.dependsOn || []).map(ref => {
        const existing = this.resolveJob(ref);
        if (existing) return existing.id;
        if (batch.has(ref)) return batch.get(ref);
        throw new Error(`Task "${spec.title}": unknown dependency "${ref}". Use an existing task ID/name/title or an earlier task in this call.`);
      });
      const id = 't-' + crypto.randomUUID().slice(0, 8);
      const name = makeTaskName(spec.name || spec.title, spec.prompt, existingNames);
      existingNames.add(name.toLowerCase());
      batch.set(name, id);
      batch.set(spec.title, id);
      if (spec.name) batch.set(spec.name, id);
      jobs.push({ id, name, reportPath: reportRelativePath(name), ...execution, cwd, spec, dependsOn, status: 'queued', usage: blankUsage(), activeMs: 0, createdAt: Date.now(), turns: 0, changedFiles: [] });
    }
    for (const j of jobs) { this.state.jobs[j.id] = j; writeTaskReport(this.cwd, j); }
    writeIndex(this.cwd, this.state, this.config);
    this.persist(); this.pump();
    return jobs;
  }
  pump() {
    if (this.closed || this.config.mode !== 'auto') return;
    let dirty = false;
    for (const j of Object.values(this.state.jobs).sort((a, b) => a.createdAt - b.createdAt)) {
      if (!PENDING.has(j.status)) continue;
      const deps = (j.dependsOn || []).map(id => this.state.jobs[id]);
      const badDep = deps.find(d => !d || ['cancelled', 'failed', 'timeout'].includes(d.status));
      if (badDep !== undefined) {
        j.status = 'blocked';
        j.reason = badDep ? `前置任务 ${badDep.name || badDep.id} 状态为 ${badDep.status}，无法自动继续。` : '前置任务不存在，无法自动继续。';
        dirty = true;
        this.syncReports(j);
        this.notify(j);
        continue;
      }
      if (deps.some(d => !DONE.has(d.status))) {
        if (j.status !== 'waiting') { j.status = 'waiting'; j.reason = '等待前置任务完成。'; dirty = true; this.syncReports(j); }
        continue;
      }
      if (this.running.size >= this.config.maxConcurrent) continue;
      this.start(j); dirty = false;
    }
    if (dirty) this.persist();
  }
  start(j) {
    const control = { abort: new AbortController() };
    this.running.set(j.id, control);
    const message = j.pendingMessage; delete j.pendingMessage;
    j.status = 'running'; delete j.reason; j.activeSince = Date.now(); j.startedAt ??= Date.now(); j.activity = 'starting worker'; j.lastActivity = j.activity;
    this.syncReports(j);
    this.persist();
    this.cycle(j, message, control).catch(e => {
      if (!control.abort.signal.aborted) { j.status = 'failed'; j.reason = e?.message || String(e); }
    }).finally(() => {
      if (j.activeSince) { j.activeMs = elapsed(j); delete j.activeSince; }
      this.running.delete(j.id);
      if (this.closed) return;
      if (j.pendingMessage && RESUMABLE.has(j.status)) j.status = 'queued';
      j.finishedAt = Date.now(); delete j.activity;
      if (j.status === 'done') void this.release(j.id);
      this.syncReports(j);
      this.persist();
      if (['done', 'blocked', 'failed', 'timeout'].includes(j.status)) this.notify(j);
      this.pump();
    });
  }
  async worker(j) {
    // A queued or resumed job may carry an old override or a cached SDK session.
    if (j.model !== this.config.execModel || j.thinking !== this.config.execThinking) {
      Object.assign(j, this.executionSettings());
      this.syncReports(j);
      this.persist();
      if (this.workers.has(j.id)) await this.release(j.id);
      if (this.closed || j.status === 'cancelled') throw new Error('Task closed during worker startup');
    }
    let w = this.workers.get(j.id);
    if (!w) {
      w = await this.runner(j, {
        onProgress: patch => {
          if (this.closed) return;
          if (patch.activity) j.lastActivity = patch.activity;
          Object.assign(j, patch);
          this.touch();
        },
      });
      if (this.closed || j.status === 'cancelled') { await w.dispose?.(); throw new Error('Task closed during worker startup'); }
      this.workers.set(j.id, w);
    }
    return w;
  }
  async withCheckLock(cwd, fn) {
    const key = path.resolve(cwd).toLowerCase();
    const prev = this.checkQueues.get(key) || Promise.resolve();
    let release;
    const next = new Promise(r => { release = r; });
    this.checkQueues.set(key, prev.then(() => next));
    await prev;
    try { return await fn(); }
    finally {
      release();
      if (this.checkQueues.get(key) === next) this.checkQueues.delete(key);
    }
  }
  async cycle(j, message, control) {
    const signal = control.abort.signal;
    const w = await this.worker(j);
    if (signal.aborted) return;
    control.worker = w;
    const opts = { timeoutMs: this.config.taskTimeoutMs };
    const reportFile = reportAbsolutePath(this.cwd, j.name);
    let prompt = message, fixes = 0;
    for (;;) {
      const late = j.pendingMessage; delete j.pendingMessage;
      prompt = [prompt, late].filter(Boolean).join('\n\n') || undefined;
      const beforeReportFp = fingerprint(reportFile);
      let result = await w.run(prompt, opts);
      const reportWrittenByWorker = () => fingerprint(reportFile) !== beforeReportFp && hasWorkerReportBody(reportFile);
      const hasOutput = r => Boolean(r?.report || reportWrittenByWorker() || str(r?.text));
      for (let n = 0; !signal.aborted && !hasOutput(result) && !result.error && !result.timedOut && n < MAX_NUDGES; n++) {
        result = await w.run(`You stopped without producing a conclusion or writing ${j.reportPath}. Summarize your findings or results clearly (or write ${j.reportPath} / call worker_report), or report blocked if you cannot proceed.`, opts);
      }
      if (signal.aborted) return;
      const workerUpdatedFile = reportWrittenByWorker();
      if (result.report) j.report = result.report;
      else if (str(result.text) || workerUpdatedFile) delete j.report;
      if (str(result.text)) j.lastOutput = str(result.text);
      if (result.timedOut) {
        j.status = 'timeout';
        j.reason = `单次运行超过 ${fmtTime(this.config.taskTimeoutMs)} 时间预算；可用 delegate_steer 发消息继续（保留原会话上下文）。`;
        return;
      }
      if (!hasOutput(result)) {
        j.status = 'failed';
        j.reason = result.error || '子 agent 结束时未产出任何结论或报告。';
        return;
      }
      j._preferFreshOutput = !workerUpdatedFile;
      if (result.report?.status === 'blocked') {
        j.status = 'blocked';
        j.reason = result.report.summary || '子 agent 报告阻塞。';
        return;
      }
      const commandChecks = (j.spec.acceptance || []).filter(a => a.command);
      if (commandChecks.length) {
        j.status = 'checking'; j.activity = 'running checks'; j.lastActivity = j.activity;
        this.syncReports(j); this.persist();
        j.checks = await this.withCheckLock(j.cwd, () => this.check(j, signal));
        if (signal.aborted) return;
        const failed = j.checks.filter(c => !c.ok);
        if (failed.length && fixes < MAX_AUTO_FIXES) {
          fixes++; j.autoFixes = (j.autoFixes || 0) + 1;
          j.status = 'running'; j.activity = `auto-fix ${fixes}: check failed`; j.lastActivity = j.activity;
          this.syncReports(j); this.persist();
          prompt = 'Automatic checks failed. Fix the cause (do not weaken the checks), rerun them, and update your report.\n\n' +
            failed.map(c => `$ ${c.command}\nexit ${c.code}${c.timedOut ? ' (timed out)' : ''}\n${c.output}`).join('\n\n');
          continue;
        }
        if (failed.length) {
          j.status = 'failed';
          j.reason = `仍有 ${failed.length} 项自动检查失败（已自动修复 ${fixes} 次）。`;
          return;
        }
      }
      j.status = 'done';
      j.reason = commandChecks.length ? '已完成且自动检查全部通过。' : '已完成。';
      return;
    }
  }
  async check(j, signal) {
    const results = [];
    for (const a of (j.spec.acceptance || [])) {
      if (!a.command) continue;
      let r;
      try { r = await runCheck(a.command, { cwd: j.cwd, signal, timeoutMs: this.config.taskTimeoutMs }); }
      catch (e) { r = { code: -1, stdout: '', stderr: e.message, timedOut: false }; }
      if (signal.aborted) break;
      results.push({ criterion: a.criterion, command: a.command, code: r.code, ok: r.code === 0 && !r.timedOut, timedOut: r.timedOut, output: tail([r.stdout, r.stderr].filter(Boolean).join('\n')) });
      this.touch();
    }
    return results;
  }
  /** Message for a task: steer a running worker, or resume a stopped/done one with its full context. */
  async steer(ref, message) {
    const j = this.resolveJob(ref), note = str(message);
    if (!j || j.legacy) throw new Error(`Unknown task ${ref}`);
    if (!note) throw new Error('Provide a message');
    if (j.status === 'cancelled') throw new Error(`Task ${j.id} is cancelled; create a new task instead.`);
    const w = this.workers.get(j.id);
    if (j.status === 'running' && w?.isStreaming?.()) { await w.steer(note); return 'Delivered to the running worker.'; }
    j.pendingMessage = [j.pendingMessage, note].filter(Boolean).join('\n\n');
    if (RESUMABLE.has(j.status)) {
      j.status = 'queued'; j.reason = '收到新消息，等待恢复执行。';
      this.syncReports(j); this.persist(); this.pump();
      return `Worker ${j.name} (${j.id}) resumed with your message (same session and context).`;
    }
    this.persist();
    return ACTIVE.has(j.status) ? 'Queued; delivered at the worker\'s next step.' : 'Queued; delivered when the task starts.';
  }
  async release(id) { const w = this.workers.get(id); this.workers.delete(id); try { await w?.dispose?.(); } catch { /* best effort */ } }
  cancel(ref, reason = 'Stopped by user') {
    const j = this.resolveJob(ref);
    if (!j) throw new Error(`Unknown task ${ref}`);
    if (j.status === 'cancelled') return;
    const control = this.running.get(j.id);
    j.status = 'cancelled'; j.reason = reason; delete j.pendingMessage;
    if (control) { control.abort.abort(reason); control.worker?.abort?.(); }
    void this.release(j.id);
    this.syncReports(j);
    this.persist(); this.pump();
  }
  /**
   * Resolve when listed tasks leave running/queued:
   * - mode="any": as soon as at least one open task finishes
   * - mode="all": when every listed task has finished
   */
  async wait(ids, timeoutMs = 300000, mode = 'any') {
    const resolved = ids.map(ref => this.resolveJob(ref)?.id).filter(Boolean);
    const end = Date.now() + Math.max(0, Math.min(1800000, timeoutMs));
    const open = () => resolved.filter(id => { const j = this.state.jobs[id]; return j && (ACTIVE.has(j.status) || PENDING.has(j.status)); });
    const initial = open().length;
    while (!this.closed && Date.now() < end && initial) {
      const rem = open().length;
      if (mode === 'all' ? rem === 0 : rem < initial) break;
      await new Promise(r => setTimeout(r, 100));
    }
    return resolved.map(id => this.state.jobs[id]).filter(Boolean);
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.touchTimer);
    for (const c of this.running.values()) { c.abort.abort('Host session closed'); c.worker?.abort?.(); }
    for (const w of this.workers.values()) Promise.resolve(w.dispose?.()).catch(() => {});
    this.workers.clear();
    const interrupted = [];
    for (const j of Object.values(this.state.jobs)) if (ACTIVE.has(j.status) || PENDING.has(j.status)) {
      this.interrupt(j, Date.now(), '主会话已关闭：任务已中断，可用 delegate_steer 发消息继续。');
      interrupted.push(j);
    }
    const p = this.state.parent;
    if (p.activeSince) { p.activeMs = elapsed(p); delete p.activeSince; }
    p.status = 'idle';
    this.state.updatedAt = Date.now(); this.state.config = this.config;
    if (interrupted.length) {
      for (const j of interrupted) writeTaskReport(this.cwd, j);
      writeIndex(this.cwd, this.state, this.config);
    }
    atomicJson(this.file, this.state); this.changed();
  }
}
