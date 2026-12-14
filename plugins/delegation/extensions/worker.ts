import fs from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, withFileMutationQueue } from '@earendil-works/pi-coding-agent';
import { usageFromEntries } from '../lib/core.mjs';
import { afterRead, afterWrite, beforeRead, checkWrite, forget, resolveToolPath, sharedTreeConflict } from '../lib/files.mjs';
import { REPORT_ROOT, reportAbsolutePath } from '../lib/reports.mjs';
import { teamContext } from './team-context.ts';
import { boardRules, boardToolName, teamBoardTool } from './team-board.ts';

/** Tools that belong to the lead's orchestration; workers never receive them. */
export const ownsTool = (n: string) => n.startsWith('delegate_') || ['Agent', boardToolName, 'worker_report', 'team_context'].includes(n);
export const SHELL_TOOLS = new Set(['bash', 'powershell', 'pwsh', 'shell']);
export const workerAgent = (id: string) => `worker:${id}`;

function extractAssistantText(message: any): string {
  const c = message?.content;
  if (typeof c === 'string') return c.trim();
  if (!Array.isArray(c)) return '';
  return c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n').trim();
}

export function renderBrief(task: any, deps: Array<{ id: string; name: string; status: string; reportPath: string }> = []) {
  const s = task.spec;
  const prompt = s.prompt || s.instructions || '';
  const checks = s.acceptance || [];
  return [
    `## Task ${task.id}: ${task.name || s.title}`,
    `Working directory: ${task.cwd}`,
    task.reportPath && `Report file: ${task.reportPath}`,
    s.readonly && 'Mode: READ-ONLY (do not modify workspace files; write your findings in your final response or via worker_report)',
    '### Task', prompt,
    s.context && '### Context from the lead', s.context,
    deps.length && ['### Completed dependencies (read their reports if needed)', ...deps.map(d => `- ${d.name} (${d.id}, ${d.status}): ${d.reportPath}`)].join('\n'),
    checks.length && [
      '### Checks / criteria',
      ...checks.map((a: any, i: number) => `${i + 1}. ${a.criterion}${a.command ? `\n   Command: \`${a.command}\` (also run automatically by the coordinator after you finish)` : ''}`),
    ].join('\n'),
    s.paths?.length && `### Expected files\n${s.paths.join('\n')}\n(Guidance to avoid overlap with peers, not a hard limit.)`,
  ].filter(Boolean).join('\n');
}

export async function createWorker(task: any, options: any) {
  const { agentDir, dataDir, parentId, onProgress, label } = options;
  const runtime = await ModelRuntime.create({authPath:path.join(agentDir,'auth.json'),modelsPath:path.join(agentDir,'models.json'),allowModelNetwork:false});
  const slash = task.model.indexOf('/');
  const model = runtime.getModel(task.model.slice(0, slash), task.model.slice(slash + 1));
  if (!model) throw new Error(`Execution model unavailable: ${task.model}`);
  if (!(await runtime.getAvailable()).some((m: any) => m.provider === model.provider && m.id === model.id)) throw new Error(`No configured credentials for ${task.model}`);

  const readonly = Boolean(task.spec?.readonly);
  // Same capabilities as the lead: its active tools, the extensions/skills that provide them, its MCP servers.
  const active = new Set<string>(options.activeTools ?? []), toolInfo = options.toolInfo ?? [], commands = options.commands ?? [];
  const reservedSources = new Set(toolInfo.filter((t: any) => ownsTool(t.name)).map((t: any) => t.sourceInfo?.path));
  const sourcePaths = toolInfo.map((t: any) => t.sourceInfo?.path);
  const extensionPaths = [...new Set<string>(sourcePaths.filter((p: any) => typeof p === 'string' && path.isAbsolute(p) && !reservedSources.has(p) && fs.existsSync(p)))];
  const mcp = commands.some((c: any) => c.name === 'mcp') || toolInfo.some((t: any) => t.name.startsWith('mcp__')) || (options.mcpServers?.length ?? 0) > 0;
  const builtins = [...(mcp ? [createMcpExtension()] : []), ...(active.has('codemode') || mcp ? [createCodemodeExtension({mode:'on'})] : []), ...(active.has('tool_search') || mcp ? [createToolSearchExtension()] : [])];
  const shell = active.has('powershell') || (process.platform === 'win32' && !active.has('bash')) ? 'powershell' : 'bash';
  const baseTools = readonly
    ? ['read', shell, 'grep', 'find', 'ls', boardToolName, 'team_context', 'worker_report']
    : ['read', shell, 'edit', 'write', 'grep', 'find', 'ls', boardToolName, 'team_context', 'worker_report'];
  const tools = [...new Set([...active].filter(n => !ownsTool(n) && (!readonly || !['edit', 'write'].includes(n))).concat(baseTools))];
  // Inherit the user's settings (shell path, retry, compaction, provider options…); only the tool set and thinking differ.
  let inherited: any = {};
  try { inherited = SettingsManager.create(task.cwd, agentDir).getSettings(); } catch { /* fall back to defaults */ }
  const settings = SettingsManager.inMemory({...inherited, packages: [], extensions: [], defaultTools: tools, defaultThinkingLevel: task.thinking});
  settings.setProjectTrusted(options.trusted ?? false);

  const agent = workerAgent(task.id);
  const rootCwd = options.boardRoot || task.cwd;
  const ownReportAbs = task.name ? path.resolve(reportAbsolutePath(rootCwd, task.name)) : '';
  let report: any, lastText = '', turns = 0, session: any, lastError = '', timedOut = false;
  const changed = new Set<string>(task.changedFiles ?? []);
  const reads = new Map<string, string | null>();
  const relative = (file: string) => { const r = path.relative(task.cwd, file); return r && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : file; };
  const isReportFile = (file: string) => {
    const abs = path.resolve(file);
    if (ownReportAbs && (process.platform === 'win32' ? abs.toLowerCase() === ownReportAbs.toLowerCase() : abs === ownReportAbs)) return true;
    const rel = path.relative(rootCwd, abs).split(path.sep).join('/');
    return rel === REPORT_ROOT || rel.startsWith(`${REPORT_ROOT}/`);
  };

  const reportGuide = readonly
    ? `- When finished, write a clear, structured conclusion in your final response (or call worker_report). The coordinator automatically saves it to \`${task.reportPath}\` for the lead to read at its own discretion.`
    : `- Deliver your conclusion by writing directly to \`${task.reportPath}\`, calling \`worker_report\`, or returning a clear final summary (the coordinator always ensures \`${task.reportPath}\` is saved and indexed in \`${REPORT_ROOT}/INDEX.md\`).`;

  const brief = [
    `# You are sub-agent ${task.name || task.id} (${task.id})`,
    `You are an autonomous sub-agent (${task.model}) working asynchronously alongside the main agent of session ${parentId}. The main agent is not blocked waiting on you; the coordinator tracks your lifecycle and writes your outcome to \`${task.reportPath}\`.`,
    '## How to work',
    '- Own the task end-to-end. Make reasonable engineering decisions within its intent instead of stopping for minor questions.',
    readonly
      ? '- This is a read-only task: do not modify project files.'
      : `- The workspace ${task.cwd} is shared live with the main agent and other sub-agents. Read a file right before editing it, prefer edit over rewriting a whole file, and never revert or reformat changes you did not make. A stale write is rejected; re-read and merge with edit.`,
    '- Git commands that rewrite the working tree, index or branch (commit, checkout, reset, stash, merge, …) are reserved for the main agent. Read-only git (status, diff, log, show) is fine.',
    '- Use `team_context` whenever you need the main conversation (original user messages, images, tool results) or to see what peers are doing.',
    '- If you hit a genuine blocker that you cannot resolve, call `worker_report` with status `"blocked"` and the exact obstacle.',
    reportGuide,
    boardRules,
    renderBrief(task, options.deps ?? []),
  ].join('\n');

  const loader = new DefaultResourceLoader({
    cwd: task.cwd, agentDir, settingsManager: settings, noExtensions: true, additionalExtensionPaths: extensionPaths,
    additionalSkillPaths: commands.filter((c: any) => c.source === 'skill' && c.sourceInfo?.path).map((c: any) => c.sourceInfo.path),
    noThemes: true, appendSystemPromptOverride: (base: string[]) => [...base, brief],
    extensionFactories: [...builtins, (pi: any) => {
      for (const server of options.mcpServers ?? []) pi.registerMcpServer(server.name, server.config);
      pi.on('before_provider_headers', (event: any, ctx: any) => {
        for (const k of Object.keys(event.headers)) if (k.toLowerCase() === 'x-session-affinity') delete event.headers[k];
        event.headers['x-session-affinity'] = ctx.sessionManager.getSessionId();
      });
      pi.on('tool_call', async (event: any, ctx: any) => {
        if (report && event.toolName !== 'worker_report') return {block: true, reason: 'Report already submitted. Finish your turn.'};
        if (readonly && ['edit', 'write'].includes(event.toolName)) return {block: true, reason: 'This task is read-only. Put your findings in your final response or worker_report.'};
        if (SHELL_TOOLS.has(event.toolName)) { const reason = sharedTreeConflict(event.input?.command); if (reason) return {block: true, reason}; }
        const file = resolveToolPath(ctx.cwd, event.input?.path);
        if (!file) return;
        if (event.toolName === 'read') reads.set(event.toolCallId, beforeRead(file));
        if (event.toolName === 'write') {
          const reason = await withFileMutationQueue(file, async () => checkWrite(agent, file, label));
          if (reason) return {block: true, reason};
        }
      });
      pi.on('tool_result', (event: any, ctx: any) => {
        const file = resolveToolPath(ctx.cwd, event.input?.path);
        if (!file) return;
        if (event.toolName === 'read') { const before = reads.get(event.toolCallId); reads.delete(event.toolCallId); if (!event.isError) afterRead(agent, file, before ?? null); }
        if (['edit', 'write'].includes(event.toolName) && !event.isError) {
          afterWrite(agent, file);
          if (!isReportFile(file)) {
            changed.add(relative(file));
            onProgress({changedFiles: [...changed]});
          }
        }
      });
      pi.on('message_end', (event: any) => {
        if (event.message?.role !== 'assistant') return;
        turns++;
        const t = extractAssistantText(event.message);
        if (t) lastText = t;
        if (event.message.stopReason === 'error') lastError = event.message.errorMessage || 'Provider error';
      });
      // Save the closing model call once worker_report is submitted.
      pi.on('turn_end', () => { if (report) queueMicrotask(() => session?.abort()); });
    }],
  });
  await loader.reload();
  const resumed = Boolean(task.sessionFile && fs.existsSync(task.sessionFile));
  const manager = resumed ? SessionManager.open(task.sessionFile) : SessionManager.create(task.cwd, path.join(dataDir, 'sessions'));
  if (!resumed) manager.appendCustomEntry('pi-delegation:worker', {parentId, taskId: task.id, name: task.name, model: task.model});
  const result = await createAgentSession({cwd: task.cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: task.thinking, settingsManager: settings, resourceLoader: loader, sessionManager: manager,
    excludeTools: readonly ? ['delegate_*', 'Agent', 'edit', 'write'] : ['delegate_*', 'Agent'],
    customTools: [teamContext(options.branch, options.locations, path.join(dataDir, 'assets', parentId), model.input?.includes('image') ?? false),
      teamBoardTool(() => ({root: rootCwd, session: parentId, author: task.name || task.id})), {
        name: 'worker_report', label: 'Record structured task report (optional)',
        description: `Optional shortcut to finish the task and record a structured report to ${task.reportPath}: status "submitted" when done, or "blocked" with the exact obstacle.`,
        parameters: Type.Object({
          status: Type.Union([Type.Literal('submitted'), Type.Literal('blocked')]),
          summary: Type.String({description: 'Concise findings/results, or the exact blocker'}),
          changedFiles: Type.Optional(Type.Array(Type.String())),
          verification: Type.Optional(Type.Array(Type.String({description: 'Commands run and their results'}))),
        }),
        async execute(_id: any, input: any) { report = {...input, at: Date.now()}; return {content: [{type: 'text', text: `Report recorded for ${task.reportPath}. Stop now.`}], details: {}}; },
      }],
  });
  session = result.session;
  const warnings = result.extensionsResult.errors.map((e: any) => `${e.path || 'extension'}: ${e.error || e.message || e}`);
  const previousTurns = task.turns || 0;
  const update = () => onProgress({usage: usageFromEntries(manager.getEntries()), sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), turns: previousTurns + turns, ...(warnings.length ? {warnings} : {})});
  const unsubscribe = session.subscribe((event: any) => {
    if (event.type === 'tool_execution_start') onProgress({activity: `${event.toolName}${event.args?.path ? ' ' + event.args.path : ''}`});
    if (event.type === 'message_end') update();
  });
  await session.bindExtensions({});
  update();
  let first = !resumed;
  return {
    isStreaming: () => session.isStreaming,
    async run(message: string | undefined, {timeoutMs}: {timeoutMs?: number} = {}) {
      // Refuse silent SDK fallback (e.g. an unsupported thinking level).
      if (session.model?.provider !== model.provider || session.model?.id !== model.id || session.thinkingLevel !== task.thinking) {
        throw new Error(`Cannot run with configured model ${task.model} and thinking level ${task.thinking}. Check Delegation settings.`);
      }
      report = undefined; lastText = ''; lastError = ''; timedOut = false;
      const text = first ? [`Start task ${task.name || task.id} (${task.id}). Your full brief is in the system prompt.`, message].filter(Boolean).join('\n\n') : message || 'Continue your task.';
      first = false;
      const timer = timeoutMs ? setTimeout(() => { timedOut = true; void session.abort(); }, timeoutMs) : undefined;
      (timer as any)?.unref?.();
      try { await session.prompt(text, { expandPromptTemplates: false }); }
      catch (e: any) { if (!report && !lastText) lastError = e?.message || String(e); }
      finally { clearTimeout(timer); }
      update();
      return {report, text: lastText || undefined, error: lastError || undefined, timedOut: timedOut && !report};
    },
    steer: (note: string) => session.steer(`Message from the lead agent:\n${note}`, undefined, {source: 'extension'}),
    abort: () => session.abort(),
    async dispose() {
      unsubscribe(); forget(agent);
      try { await session.extensionRunner.emit({type: 'session_shutdown', reason: 'quit'}); } finally { session.dispose(); }
    },
  };
}
