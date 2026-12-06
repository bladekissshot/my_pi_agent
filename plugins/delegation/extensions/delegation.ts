import path from 'node:path';
import { Type } from 'typebox';
import { getAgentDir, withFileMutationQueue, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { ACTIVE, Coordinator, INDEX_RELATIVE, PENDING, findPathOverlaps, treeLines, usageByModel, usageFromEntries } from '../lib/core.mjs';
import { afterRead, afterWrite, beforeRead, checkWrite, resolveToolPath } from '../lib/files.mjs';
import { assertConfigRevision, configRevision, publicConfig, readDefaultSettings, registerSettingsController, saveDefaultSettings, settingsError, validateConfigPatch } from '../lib/settings.mjs';
import type { DelegationAction, DelegationSnapshot } from '../lib/settings.mjs';
import { createWorker } from './worker.ts';
import { boardRules, boardToolName, teamBoardTool } from './team-board.ts';

const TOOL_NAMES = ['delegate_task', 'delegate_status', 'delegate_steer', boardToolName];
const PANEL = 'Delegation · 任务树';
const reference = (m: any) => m ? `${m.provider}/${m.id}` : '';
const open = (j: any) => ACTIVE.has(j.status) || PENDING.has(j.status);
const stoppable = (j: any) => !j.legacy && !['done', 'accepted', 'cancelled'].includes(j.status);

const taskSchema = Type.Object({
  prompt: Type.String({description: 'Task description for the sub-agent. Can be a single sentence or a detailed brief—your choice.'}),
  name: Type.Optional(Type.String({description: 'Short folder name for sub_agent/{name}/report.md (auto-generated from prompt if omitted)'})),
  readonly: Type.Optional(Type.Boolean({description: 'True for read-only exploration/audit/review tasks (disables edit/write tools)'})),
  checks: Type.Optional(Type.Array(Type.String(), {description: 'Optional shell commands run automatically in cwd after the sub-agent finishes (failures return to the sub-agent to fix)'})),
  context: Type.Optional(Type.String({description: 'Optional extra context. The sub-agent can also read files and the main conversation (team_context) itself.'})),
  paths: Type.Optional(Type.Array(Type.String(), {description: 'Optional expected files/dirs to change (advisory hint to avoid peer overlap)'})),
  model: Type.Optional(Type.String({description: 'Optional provider/model override for this task'})),
  thinking: Type.Optional(Type.String({description: 'Optional thinking level override: off|minimal|low|medium|high|xhigh'})),
  cwd: Type.Optional(Type.String({description: 'Optional working directory (absolute or relative to session cwd)'})),
  dependsOn: Type.Optional(Type.Array(Type.String(), {description: 'Optional task IDs or names (including earlier tasks in this call) that must finish before this task starts'})),
});

export default function delegation(pi: ExtensionAPI, generation: {revision:string,instance:string,diskRevision:()=>string,prepare:()=>Promise<string>}) {
  const agentDir = getAgentDir(), dataDir = path.join(agentDir, 'pi-delegation');
  let current: ExtensionContext | undefined, coordinator: any, timer: any, release: any, releaseSettings: any, lastPanel = '';
  let configurationPending = false, reloadHoldUntil = 0;
  const reads = new Map<string, string | null>();
  const controllers = ((globalThis as any)[Symbol.for('pi-delegation/controllers/v1')] ??= new Map());
  const reloadBlocked = (c: any) => configurationPending || c.running.size > 0 || c.busy();
  const assertReloadable = (c: any) => { if (reloadBlocked(c)) throw settingsError('Delegation 正在执行或排队；请等任务结束后再重载。', 409); };
  const mainAgent = () => `main:${coordinator?.state.sessionId}`;
  const label = (agent: string) => {
    if (agent.startsWith('main:')) return 'the lead agent';
    const id = agent.replace(/^worker:/, ''), j = coordinator?.state.jobs[id];
    return j ? `sub-agent ${j.name || id} (${id})` : `another agent (${agent})`;
  };
  function models(ctx: ExtensionContext) {
    const scoped = ctx.scopedModels?.map((s: any) => s.model) || [];
    return scoped.length ? scoped : ctx.modelRegistry.getAvailable();
  }
  function resolveModel(ctx: ExtensionContext, id: string) {
    const m = models(ctx).find((m: any) => reference(m) === id) || ctx.modelRegistry.getAvailable().find((m: any) => reference(m) === id);
    if (!m) throw new Error(`Model ${id || '(none)'} is not available. Choose one of: ${models(ctx).map(reference).join(', ')}`);
    return m;
  }
  function render() {
    if (!current || !coordinator) return;
    try {
      const jobs = Object.values(coordinator.state.jobs) as any[];
      current.ui.setStatus('pi-delegation', `委派 ${coordinator.config.mode.toUpperCase()} · ${jobs.filter(j => ACTIVE.has(j.status)).length} 运行`);
      if (!coordinator.config.panel) { current.ui.setWidget(PANEL, undefined); lastPanel = ''; return; }
      const lines = treeLines(coordinator.state, coordinator.config), serialized = JSON.stringify(lines);
      if (serialized !== lastPanel) { lastPanel = serialized; current.ui.setWidget(PANEL, lines, {placement: 'aboveEditor'}); }
    } catch { /* a stale ctx after reload must not break task bookkeeping */ }
  }
  function tools() {
    const active = pi.getActiveTools().filter(n => !TOOL_NAMES.includes(n));
    if (coordinator?.config.mode === 'auto') active.push(...TOOL_NAMES);
    pi.setActiveTools(active);
  }
  function taskView(task: any) {
    const checks = (task.checks || []).map((c: any) => ({criterion: c.criterion, command: c.command, ok: c.ok, exit: c.code, ...(c.ok ? {} : {output: c.output})}));
    return {
      id: task.id, name: task.name, title: task.spec.title, status: task.status, model: task.model, cwd: task.cwd,
      readonly: Boolean(task.spec.readonly), reportPath: task.reportPath, sessionFile: task.sessionFile,
      reason: task.reason, activity: task.activity, lastActivity: task.lastActivity,
      changedFiles: [...new Set([...(task.changedFiles || []), ...(task.report?.changedFiles || [])])],
      checks, autoFixes: task.autoFixes || 0, turns: task.turns, tokens: task.usage?.total, dependsOn: task.dependsOn, warnings: task.warnings,
    };
  }
  function ensure(ctx: ExtensionContext) {
    current = ctx; const id = ctx.sessionManager.getSessionId();
    if (coordinator?.state.sessionId === id) return coordinator;
    coordinator?.close(); if (coordinator && controllers.get(coordinator.state.sessionId) === coordinator) controllers.delete(coordinator.state.sessionId);
    release?.(); releaseSettings?.(); lastPanel = '';
    controllers.get(id)?.close();
    const owner: any = coordinator = new Coordinator({dir: dataDir, sessionId: id, cwd: ctx.cwd, changed: render,
      checkModel: (ref: string) => resolveModel(ctx, ref),
      runner: (task: any, hooks: any) => createWorker(task, {...hooks, agentDir, dataDir, parentId: id, label, boardRoot: owner.cwd,
        branch: () => ctx.sessionManager.getBranch(),
        deps: (task.dependsOn || []).map((depId: string) => owner.state.jobs[depId]).filter(Boolean).map((d: any) => ({id: d.id, name: d.name, status: d.status, reportPath: d.reportPath})),
        locations: () => ({lead: {cwd: owner.cwd, model: owner.state.parent.model}, peers: (Object.values(owner.state.jobs) as any[]).filter(j => !j.legacy && j.id !== task.id && j.status !== 'cancelled').map(j => ({id: j.id, name: j.name, title: j.spec.title, status: j.status, model: j.model, cwd: j.cwd, paths: j.spec.paths, reportPath: j.reportPath, activity: j.activity}))}),
        activeTools: pi.getActiveTools(), toolInfo: pi.getAllTools(), commands: pi.getCommands(), mcpServers: (pi as any).getMcpServers?.() ?? [], trusted: ctx.isProjectTrusted(),
      }),
      // Decoupled by design: never interrupt or auto-trigger turns on the main agent.
      notify: () => { render(); },
    });
    controllers.set(id, owner);
    releaseSettings = registerSettingsController(dataDir, id, {
      snapshot: () => settingsSnapshot(ctx, owner),
      reloadBlocked: () => reloadBlocked(owner),
      execute: async (request: DelegationAction) => {
        if (owner.closed || owner !== coordinator) throw settingsError('会话已关闭，请重新打开。', 409);
        if (request.action === 'apply') {
          if (typeof request.revision !== 'string') throw settingsError('缺少配置版本，请刷新后重试。');
          await applySettings(ctx, request.patch, false, request.revision);
        } else if (request.action === 'saveDefaults') {
          const patch = validateConfigPatch(request.patch);
          if (patch.execModel) resolveModel(ctx, patch.execModel);
          saveDefaultSettings(dataDir, patch, request.revision);
        } else if (request.action === 'prepareReload') {
          assertReloadable(owner); await generation.prepare(); assertReloadable(owner);
          reloadHoldUntil = Date.now() + 5000;
        } else if (request.action === 'stop') {
          const j = owner.resolveJob(request.taskId);
          if (!j) throw settingsError('任务不存在。', 404);
          if (!stoppable(j)) throw settingsError('任务已结束，请刷新。', 409);
          owner.cancel(j.id);
        } else if (request.action !== 'repo') throw settingsError('不支持的配置操作。');
        return settingsSnapshot(ctx, owner);
      },
    });
    const registry = (globalThis as any)[Symbol.for('@agegr/pi-web/session-liveness/v1')];
    // Keep the host session alive while any task is running or queued.
    release = registry?.version === 1 ? registry.register({name: 'pi-delegation', sessionId: id, sessionFile: ctx.sessionManager.getSessionFile() || undefined, isActive: () => !owner.closed && (owner.running.size > 0 || owner.busy())}) : () => {};
    tools(); return owner;
  }
  function sync(ctx: ExtensionContext, status?: string) {
    const c = ensure(ctx), entries = ctx.sessionManager.getEntries();
    c.updateParent(reference(ctx.model), usageFromEntries(entries), status, usageByModel(entries));
  }
  async function settingsSnapshot(ctx: ExtensionContext, c: any): Promise<DelegationSnapshot> {
    if (c.closed || c !== coordinator) throw settingsError('会话已关闭，请重新打开。', 409);
    const config = publicConfig(c.config);
    return {config, revision: configRevision(config), sessionId: c.state.sessionId, repositoryReady: true, defaults: readDefaultSettings(dataDir),
      runtime: {revision: generation.revision, instance: generation.instance, sourceRevision: generation.diskRevision()},
      models: models(ctx).map((m: any) => ({id: reference(m), name: m.name || m.id, thinkingLevels: getSupportedThinkingLevels(m)})),
      tasks: (Object.values(c.state.jobs) as any[]).filter(stoppable).map(j => ({id: j.id, title: j.name || j.spec.title, status: j.status})),
    } as any;
  }
  async function applySettings(ctx: ExtensionContext, raw: unknown, saveDefaults = false, revision?: string) {
    const patch = validateConfigPatch(raw), c = ensure(ctx);
    if (configurationPending) throw settingsError('另一个配置操作正在进行。', 409);
    configurationPending = true;
    try {
      assertConfigRevision(c.config, revision);
      const next = {...c.config, ...patch};
      if (patch.execModel || (next.mode === 'auto' && (patch.mode || patch.execModel !== undefined))) resolveModel(ctx, next.execModel);
      if (saveDefaults) saveDefaultSettings(dataDir, patch);
      c.configure(patch); tools();
      pi.appendEntry('pi-delegation:config', publicConfig(c.config));
      render();
    } finally { configurationPending = false; }
  }
  async function configure(ctx: any, field: string, value: string) {
    const patch: any = {};
    if (field === 'exec') patch.execModel = value;
    else if (field === 'mode') patch.mode = value;
    else if (field === 'limit') patch.maxConcurrent = Number(value);
    else if (field === 'thinking') patch.execThinking = value;
    else if (field === 'timeout') patch.taskTimeoutMs = Number(value) * 1000;
    else if (field === 'panel') { if (!['on', 'off'].includes(value)) throw new Error('Use panel on or off'); patch.panel = value === 'on'; }
    else throw new Error('Unknown configuration');
    await applySettings(ctx, patch, true);
  }
  async function selectModel(ctx: any) {
    const selected = await ctx.ui.select('选择执行模型（默认分配给子任务）', models(ctx).map((m: any) => reference(m)));
    if (selected) await configure(ctx, 'exec', selected);
  }
  const usage = '命令：auto | off | exec [provider/model] | limit 4 | thinking low | timeout 1800 | panel on/off | status | stop <task-id|name>（设置同时作为新会话默认值）';
  pi.registerCommand('delegation', {
    description: '多模型并行委派：模式、执行模型、并发上限、任务树。/delegation 打开设置。',
    async handler(args, ctx) {
      try {
        const c = ensure(ctx), [action, ...rest] = args.trim().split(/\s+/), value = rest.join(' ');
        if (['auto', 'off'].includes(action)) await configure(ctx, 'mode', action);
        else if (action === 'exec') value ? await configure(ctx, 'exec', value) : await selectModel(ctx);
        else if (['limit', 'panel', 'thinking', 'timeout'].includes(action)) await configure(ctx, action, value);
        else if (action === 'stop') c.cancel(value);
        else if (action === 'status') pi.sendMessage({customType: 'pi-delegation-status', content: treeLines(c.state, c.config, Date.now(), false).join('\n'), display: true}, {triggerTurn: false});
        else if (action) throw new Error(usage);
        else {
          const choice = await ctx.ui.select('Delegation · 多模型并行', [
            `模式：${c.config.mode.toUpperCase()} · 点击切换`,
            `执行模型：${c.config.execModel || '未选择'}`,
            `并发上限：${c.config.maxConcurrent}`,
            c.config.panel ? '隐藏任务树' : '显示任务树',
            '停止子任务',
          ]);
          if (choice?.startsWith('模式')) await configure(ctx, 'mode', c.config.mode === 'off' ? 'auto' : 'off');
          else if (choice?.startsWith('执行模型')) await selectModel(ctx);
          else if (choice?.startsWith('并发')) { const v = await ctx.ui.select('并发上限', ['1', '2', '4', '6', '8', '12', '16']); if (v) await configure(ctx, 'limit', v); }
          else if (choice?.includes('任务树')) await configure(ctx, 'panel', c.config.panel ? 'off' : 'on');
          else if (choice === '停止子任务') {
            const jobs = (Object.values(c.state.jobs) as any[]).filter(stoppable);
            const v = await ctx.ui.select('选择要停止的任务', jobs.map(j => `${j.id} ${j.name || j.spec.title}`)); if (v) c.cancel(v.split(' ')[0]);
          }
        }
        render();
      } catch (e: any) { ctx.ui.notify(e.message, 'error'); }
    },
  });
  pi.registerTool(teamBoardTool(ctx => {
    const c = ensure(ctx);
    if (c.config.mode !== 'auto') throw new Error('Delegation is disabled.');
    return {root: c.cwd, session: c.state.sessionId, author: 'main'};
  }));
  pi.registerTool({name: 'delegate_task', label: 'Delegate tasks',
    description: 'Dispatch one or more asynchronous sub-agents in parallel. Only `prompt` is required per task (one sentence is fine). Returns immediately; the coordinator manages concurrency, dependencies, timeouts and optional checks without interrupting you, writing each outcome to sub_agent/{name}/report.md and updating sub_agent/INDEX.md.',
    parameters: Type.Object({tasks: Type.Array(taskSchema, {minItems: 1, maxItems: 32})}),
    async execute(_id, input, _signal, _update, ctx) {
      const c = ensure(ctx);
      if (c.config.mode !== 'auto') throw new Error('Delegation is off. The user can enable it with /delegation auto.');
      const jobs = c.submit((input as any).tasks);
      const queued = jobs.filter((j: any) => PENDING.has(j.status)).length;
      const overlaps = findPathOverlaps(jobs);
      const lines = [
        `Started ${jobs.length - queued}, queued ${queued} (max ${c.config.maxConcurrent} concurrent):`,
        ...jobs.map((j: any) => `- ${j.name} (${j.id}) [${j.status}] on ${j.model} -> ${j.reportPath}`),
        `Index: ${INDEX_RELATIVE}`,
      ];
      if (overlaps.length) {
        lines.push('Advisory path overlap between concurrent tasks: ' + overlaps.map(o => `${o.tasks.join(' & ')} (${o.paths.join(', ')})`).join('; '));
      }
      lines.push('Sub-agents run asynchronously and will not interrupt you. Check sub_agent/INDEX.md, read any report.md, or call delegate_status whenever you want.');
      return {content: [{type: 'text', text: lines.join('\n')}], details: {taskIds: jobs.map((j: any) => j.id), names: jobs.map((j: any) => j.name)}};
    },
  });
  pi.registerTool({name: 'delegate_status', label: 'Delegation status',
    description: 'Inspect transparent coordinator state and sub-agent tasks (status, activity, reportPath, sessionFile, changedFiles, checks). Optional wait=true blocks until one (waitMode="any") or all (waitMode="all") target tasks finish.',
    parameters: Type.Object({
      taskIds: Type.Optional(Type.Array(Type.String(), {description: 'Task IDs or names; omit for all tasks (or open tasks when wait=true)'})),
      wait: Type.Optional(Type.Boolean()),
      waitMode: Type.Optional(Type.Union([Type.Literal('any'), Type.Literal('all')])),
      timeoutSeconds: Type.Optional(Type.Integer({minimum: 1, maximum: 1800})),
    }),
    async execute(_id, input: any, _signal, _update, ctx) {
      const c = ensure(ctx), all = (Object.values(c.state.jobs) as any[]).filter(j => !j.legacy);
      const ids = input.taskIds?.length ? input.taskIds : input.wait ? all.filter(open).map(j => j.id) : all.map(j => j.id);
      const jobs = input.wait ? await c.wait(ids, (input.timeoutSeconds ?? 300) * 1000, input.waitMode || 'any') : ids.map((ref: string) => c.resolveJob(ref)).filter(Boolean);
      const payload = {coordinator: c.summary(), tasks: jobs.map((j: any) => ({...taskView(j), spec: input.taskIds?.length ? j.spec : undefined}))};
      return {content: [{type: 'text', text: JSON.stringify(payload, null, 1)}], details: {taskIds: jobs.map((j: any) => j.id)}};
    },
  });
  pi.registerTool({name: 'delegate_steer', label: 'Message or stop a sub-agent',
    description: 'message: guide a running sub-agent at its next step, or resume a done/blocked/failed/timeout/interrupted sub-agent in its original session context. stop: cancel the task. Accepts task ID or name.',
    parameters: Type.Object({taskId: Type.String({description: 'Task ID or name'}), action: Type.Optional(Type.Union([Type.Literal('message'), Type.Literal('stop')])), message: Type.Optional(Type.String())}),
    async execute(_id, input: any, _signal, _update, ctx) {
      const c = ensure(ctx);
      if (input.action === 'stop') { c.cancel(input.taskId, input.message ? `Stopped by lead: ${input.message}` : 'Stopped by lead'); return {content: [{type: 'text', text: `${input.taskId} cancelled.`}], details: {taskId: input.taskId}}; }
      const text = await c.steer(input.taskId, input.message ?? '');
      return {content: [{type: 'text', text}], details: {taskId: input.taskId}};
    },
  });
  // The lead shares the workspace with its sub-agents: the same stale-write guard applies to it.
  pi.on('tool_call', async (event: any, ctx) => {
    if (Date.now() < reloadHoldUntil && ['delegate_task', 'delegate_steer'].includes(event.toolName)) return {block: true, reason: 'Delegation is being reloaded. Retry after reload.'};
    const c = ensure(ctx);
    if (TOOL_NAMES.includes(event.toolName) && c.config.mode === 'off') return {block: true, reason: 'Delegation is disabled by the user.'};
    if (c.config.mode !== 'auto') return;
    const file = resolveToolPath(ctx.cwd, event.input?.path);
    if (!file) return;
    if (event.toolName === 'read') reads.set(event.toolCallId, beforeRead(file));
    if (event.toolName === 'write') {
      const reason = await withFileMutationQueue(file, async () => checkWrite(mainAgent(), file, label));
      if (reason) return {block: true, reason};
    }
  });
  pi.on('tool_result', (event: any, ctx) => {
    if (coordinator?.config.mode !== 'auto') return;
    const file = resolveToolPath(ctx.cwd, event.input?.path);
    if (!file) return;
    if (event.toolName === 'read') { const before = reads.get(event.toolCallId); reads.delete(event.toolCallId); if (!event.isError) afterRead(mainAgent(), file, before ?? null); }
    if (['edit', 'write'].includes(event.toolName) && !event.isError) afterWrite(mainAgent(), file);
  });
  pi.on('before_agent_start', (event, ctx) => {
    sync(ctx, 'running');
    const c = coordinator;
    if (c.config.mode !== 'auto') return;
    const snap = c.summary();
    const availableModels = models(ctx).map(reference).slice(0, 8);
    const statusParts = Object.entries(snap.counts).filter(([, n]) => (n as number) > 0).map(([k, n]) => `${k}=${n}`);
    const stateLines: string[] = [
      `Coordinator state: slots=${snap.availableSlots}/${c.config.maxConcurrent} idle, default=${c.config.execModel} (thinking=${c.config.execThinking})${availableModels.length > 1 ? `, available models: ${availableModels.join(', ')}` : ''}.`,
    ];
    if (snap.total > 0) {
      stateLines.push(`Tasks (${snap.total}, index: ${snap.indexPath}): ${statusParts.join(', ')}.`);
      if (snap.active.length) stateLines.push('Active/Pending: ' + snap.active.map((j: any) => `${j.name} (${j.id}) [${j.status}] -> ${j.reportPath}`).join('; '));
      if (snap.attention.length) stateLines.push('Abnormal/Blocked: ' + snap.attention.map((j: any) => `${j.name} (${j.id}) [${j.status}: ${j.reason || 'see report'}] -> ${j.reportPath}`).join('; '));
    }
    return {systemPrompt: event.systemPrompt + '\n\n' + [
      '## Delegation (AUTO)',
      'Sub-agent delegation is an available tool for two purposes: (1) increasing parallelism, and (2) offloading work outside your main thread so intermediate reads, edits and trial-and-error do not consume or clutter your own context.',
      'Whether to use delegation, how to split work, and how brief or detailed to make each prompt is completely your decision—neither forced nor restricted. AUTO is the user\'s standing authorization; do not ask permission.',
      '- Low-friction dispatch: `delegate_task` only requires `prompt` (a single sentence is fine). Optional fields (`name`, `readonly`, `checks`, `paths`, `dependsOn`, `model`, `thinking`, `cwd`, `context`) are there whenever you want them.',
      '- Decoupled execution: `delegate_task` returns immediately and sub-agents never interrupt you. A mechanical coordinator manages queuing, concurrency, automatic dependency handoff (`dependsOn` starts automatically once upstream finishes), timeouts, errors, and optional `checks`.',
      `- File-based reports: every sub-agent outcome—including findings, changed files, check results, error/timeout diagnostics and session log paths—is written to \`sub_agent/{name}/report.md\` with a live overview in \`${INDEX_RELATIVE}\`. You decide whether and when to inspect them (via \`read\`, \`delegate_status\`, or \`delegate_status(wait=true, waitMode="all"|"any")\`).`,
      '- Follow-ups and abnormal tasks: use `delegate_steer` to guide a running sub-agent or continue a finished/failed/timed-out/blocked one in its original session; you may also dispatch a troubleshooting sub-agent to inspect failed tasks\' reports and session logs.',
      '- Shared workspace safety: sub-agents share your workspace, tools and conversation (`team_context`). Whole-file `write` is protected against stale overwrites; avoid rewriting git history/working tree while sub-agents are running.',
      boardRules,
      ...stateLines,
    ].join('\n')};
  });
  pi.on('session_start', (_event, ctx) => {
    sync(ctx, 'idle'); clearInterval(timer);
    timer = setInterval(() => { if (coordinator?.running.size || coordinator?.state.parent.activeSince) render(); }, 1000); timer.unref?.();
  });
  pi.on('model_select', (_event, ctx) => sync(ctx));
  pi.on('message_end', (_event, ctx) => sync(ctx));
  pi.on('agent_settled', (_event, ctx) => { sync(ctx, 'idle'); });
  pi.on('ui_prompt_start', (_event, ctx) => sync(ctx, 'blocked'));
  pi.on('ui_prompt_end', (_event, ctx) => sync(ctx, ctx.isIdle() ? 'idle' : 'running'));
  pi.on('session_shutdown', () => {
    clearInterval(timer); coordinator?.close();
    if (controllers.get(coordinator?.state.sessionId) === coordinator) controllers.delete(coordinator?.state.sessionId);
    release?.(); releaseSettings?.();
  });
}
