import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const REPORT_ROOT = 'sub_agent';
export const INDEX_RELATIVE = `${REPORT_ROOT}/INDEX.md`;

const META_START = '<!-- pi-delegation:meta:start -->';
const META_END = '<!-- pi-delegation:meta:end -->';
const DIAG_START = '<!-- pi-delegation:diag:start -->';
const DIAG_END = '<!-- pi-delegation:diag:end -->';
const PLACEHOLDER = '<!-- pi-delegation:placeholder -->';
const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function atomicText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
    }
  }
}

/** Build a filesystem-safe, human-readable directory name unique within existingNames. */
export function makeTaskName(rawName, fallbackPrompt = '', existingNames = new Set()) {
  const source = String(rawName || '').trim() || String(fallbackPrompt || '').trim().split(/\r?\n/)[0] || 'task';
  let slug = source
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 48)
    .replace(/[-_.]+$/g, '');
  if (!slug || RESERVED_WIN.test(slug)) slug = 'task';
  let candidate = slug;
  for (let n = 2; existingNames.has(candidate.toLowerCase()); n++) {
    candidate = `${slug.slice(0, 42)}-${n}`;
  }
  return candidate;
}

export const reportRelativePath = name => `${REPORT_ROOT}/${name}/report.md`;
export const reportAbsolutePath = (rootCwd, name) => path.join(rootCwd, REPORT_ROOT, name, 'report.md');
export const indexAbsolutePath = rootCwd => path.join(rootCwd, REPORT_ROOT, 'INDEX.md');

function stripBlock(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker), end = text.indexOf(endMarker);
  if (start !== -1 && end !== -1 && end > start) {
    return (text.slice(0, start) + text.slice(end + endMarker.length)).trim();
  }
  return text.trim();
}

/** Extract any non-placeholder body already written by the worker to report.md. */
export function readWorkerReportBody(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
  let body = stripBlock(raw, META_START, META_END);
  body = stripBlock(body, DIAG_START, DIAG_END);
  if (!body || body.includes(PLACEHOLDER)) return '';
  return body;
}

export function hasWorkerReportBody(file) {
  return readWorkerReportBody(file).length > 0;
}

function fmtDuration(ms = 0) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
}

function fmtTokens(n = 0) {
  return n >= 1000000 ? `${(n / 1000000).toFixed(2)}m` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

const oneLine = s => String(s || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();

function metaBlock(job) {
  const changed = [...new Set([...(job.changedFiles || []), ...(job.report?.changedFiles || [])])];
  const elapsedMs = (job.activeMs || 0) + (job.activeSince ? Math.max(0, Date.now() - job.activeSince) : 0);
  const checks = job.checks || [];
  const checkLine = checks.length
    ? `${checks.filter(c => c.ok).length}/${checks.length} passed`
    : 'none';
  const lines = [
    META_START,
    `# Sub-agent Report: ${job.name}`,
    '',
    `- **Task ID**: \`${job.id}\``,
    `- **Status**: \`${job.status}\``,
    `- **Model**: \`${job.model}\` (thinking: \`${job.thinking}\`${job.spec?.readonly ? ', readonly' : ''})`,
    `- **Working Dir**: \`${job.cwd}\``,
    `- **Duration / Turns / Tokens**: ${fmtDuration(elapsedMs)} / ${job.turns || 0} turns / ${fmtTokens(job.usage?.total || 0)} tokens`,
    `- **Changed Files**: ${changed.length ? changed.map(f => `\`${f}\``).join(', ') : '(none)'}`,
    `- **Checks**: ${checkLine}`,
    ...(job.sessionFile ? [`- **Session Log**: \`${job.sessionFile}\``] : []),
    ...(job.reason ? [`- **Note**: ${oneLine(job.reason)}`] : []),
    `- **Updated**: ${new Date().toISOString()}`,
    META_END,
  ];
  return lines.join('\n');
}

function diagnosticsSection(job) {
  const parts = [];
  const failedChecks = (job.checks || []).filter(c => !c.ok);
  if (failedChecks.length) {
    parts.push('## Failed Checks\n' + failedChecks.map(c =>
      `### \`${c.command}\` (exit ${c.code}${c.timedOut ? ', timed out' : ''})\n\`\`\`\n${c.output || '(no output)'}\n\`\`\``
    ).join('\n\n'));
  }
  if (['failed', 'timeout', 'blocked', 'interrupted', 'cancelled'].includes(job.status)) {
    const details = [
      job.reason && `- **Reason**: ${job.reason}`,
      job.lastActivity && `- **Last Activity**: \`${job.lastActivity}\``,
      job.sessionFile && `- **Session File**: \`${job.sessionFile}\``,
      job.warnings?.length && `- **Warnings**: ${job.warnings.join('; ')}`,
    ].filter(Boolean);
    if (details.length) parts.push('## Diagnostics\n' + details.join('\n'));
  }
  return parts.join('\n\n');
}

/** Write or refresh sub_agent/{name}/report.md while preserving any body authored by the worker. */
export function writeTaskReport(rootCwd, job) {
  if (!rootCwd || !job?.name) return;
  const file = reportAbsolutePath(rootCwd, job.name);
  const existingBody = job._preferFreshOutput ? '' : readWorkerReportBody(file);
  delete job._preferFreshOutput;
  const header = metaBlock(job);

  let body = existingBody;
  if (!body) {
    if (job.report?.summary) {
      const sections = [job.report.summary.trim()];
      if (job.report.verification?.length) {
        sections.push('## Verification\n' + job.report.verification.map(v => `- ${v}`).join('\n'));
      }
      body = sections.join('\n\n');
    } else if (job.lastOutput?.trim()) {
      body = job.lastOutput.trim();
    } else if (['queued', 'waiting', 'running', 'checking'].includes(job.status)) {
      const prompt = (job.spec?.prompt || job.spec?.instructions || '').trim();
      body = [
        PLACEHOLDER,
        `_Task is currently \`${job.status}\`. Report will be populated when the sub-agent finishes._`,
        prompt ? `\n## Task Prompt\n${prompt}` : '',
      ].filter(Boolean).join('\n');
    }
  }

  const diag = diagnosticsSection(job);
  const sections = [header];
  if (body) sections.push(body);
  if (diag) sections.push(`${DIAG_START}\n${diag}\n${DIAG_END}`);

  try { atomicText(file, sections.join('\n\n') + '\n'); }
  catch { /* never crash task bookkeeping on a transient FS error */ }
}

/** Atomically update sub_agent/INDEX.md once the session has at least one task. */
export function writeIndex(rootCwd, state, config) {
  if (!rootCwd || !state) return;
  const jobs = Object.values(state.jobs || {}).filter(j => !j.legacy).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!jobs.length) return;

  const counts = {};
  for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
  const summaryBits = ['running', 'checking', 'queued', 'waiting', 'done', 'accepted', 'failed', 'timeout', 'blocked', 'interrupted', 'cancelled']
    .filter(k => counts[k])
    .map(k => `${k}: ${counts[k]}`);

  const rows = jobs.map(j => {
    const elapsedMs = (j.activeMs || 0) + (j.activeSince ? Math.max(0, Date.now() - j.activeSince) : 0);
    const reportPath = j.reportPath || (j.name ? reportRelativePath(j.name) : '-');
    const note = oneLine(j.status === 'running' ? (j.activity || '') : (j.reason || j.report?.summary || '')).slice(0, 100);
    return `| \`${j.name || j.id}\` | \`${j.id}\` | \`${j.status}\` | \`${j.model}\` | ${fmtDuration(elapsedMs)} | ${fmtTokens(j.usage?.total || 0)} | \`${reportPath}\` | ${note} |`;
  });

  const attention = jobs.filter(j => ['failed', 'timeout', 'blocked', 'interrupted'].includes(j.status));
  const lines = [
    '# Sub-agents Index',
    '',
    `- **Session**: \`${state.sessionId}\``,
    `- **Coordinator**: mode=\`${config?.mode || 'off'}\`, maxConcurrent=${config?.maxConcurrent ?? 4}`,
    `- **Tasks (${jobs.length})**: ${summaryBits.join(', ') || 'none'}`,
    `- **Updated**: ${new Date().toISOString()}`,
    '',
    '| Name | ID | Status | Model | Duration | Tokens | Report | Note |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
  ];
  if (attention.length) {
    lines.push('', '## Needs Attention (Abnormal / Blocked)', '');
    for (const j of attention) {
      const reportPath = j.reportPath || (j.name ? reportRelativePath(j.name) : '-');
      lines.push(`- \`${j.name || j.id}\` (\`${j.id}\`, \`${j.status}\`): ${oneLine(j.reason || 'see report').slice(0, 160)} — report: \`${reportPath}\`${j.sessionFile ? `, session: \`${j.sessionFile}\`` : ''}`);
    }
  }
  try { atomicText(indexAbsolutePath(rootCwd), lines.join('\n') + '\n'); }
  catch { /* never crash task bookkeeping */ }
}
