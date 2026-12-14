"use client";

import { useEffect, useRef, useState } from "react";
import type { DelegationAction, DelegationConfig, DelegationSettings, DelegationSnapshot } from "pi-delegation/settings";
import type { DelegationSettingsResponse } from "@/lib/delegation-settings";
import { ConfigButton, ConfigField, ConfigSwitch, useI18n } from "@pi-web/panel";

interface Props {
  sessionId: string | null;
  onAction: (request: DelegationAction) => Promise<DelegationSnapshot>;
  getSessionId: () => string | null;
  call: (action: string, params?: unknown) => Promise<unknown>;
}

type Draft = Omit<DelegationConfig, "maxConcurrent" | "taskTimeoutMs"> & { maxConcurrent: string; timeoutMinutes: string };
const toDraft = (c: DelegationConfig): Draft => {
  const { taskTimeoutMs, ...rest } = c;
  return { ...rest, maxConcurrent: String(c.maxConcurrent), timeoutMinutes: String(Math.round(taskTimeoutMs / 600) / 100) };
};
const ACTIVE = ["queued", "waiting", "running", "checking"];

const TEXT = {
  zh: {
    title: "Delegation · 多模型并行", loaded: "当前会话已加载", notLoaded: "当前会话未加载（应用时会自动启动，不发送消息）", refresh: "刷新",
    session: "当前会话", defaults: "新会话默认值", loading: "正在读取…",
    sessionHint: "主模型自由决定是否派工和如何拆分，但不能更改执行模型与思考级别；子 agent 与主 agent 异步解耦运行，共享工作区、工具与对话上下文，结论自动落盘至 sub_agent/{task_name}/report.md。",
    defaultsHint: "新会话按这里的设置启动，包括是否默认开启 AUTO。与 Pi CLI 共用。",
    mode: "委派模式", model: "执行模型", noModel: "未选择", missing: "不可用：", concurrent: "并发上限（1–32）", panel: "显示任务树",
    advanced: "高级", thinking: "执行思考级别", timeout: "单次运行时间预算（分钟）", timeoutHint: "子 agent 单次运行超过预算会停下并写入报告，可发消息让它继续；可选检查命令也用这个上限。",
    apply: "应用到当前会话", save: "保存为新会话默认值", unsaved: "尚未保存", applied: "已应用。", saved: "默认值已保存。",
    offHint: "OFF 会取消未启动的任务，运行中的任务会继续完成。", stop: "停止", stopConfirm: "停止任务「{title}」？已改动的文件会保留。", stopped: "已停止。",
    working: "正在处理…", discard: "放弃尚未保存的修改？", tasks: "未完成的任务",
    reload: "重载插件代码", reloadHint: "空闲时重载本会话的扩展；不中断其他会话，不重启 Web。", busy: "主任务或子任务运行中，请结束后再重载。",
    failed: "未验证到新加载的插件代码；请检查扩展错误后重试。", done: "插件代码已重载", changed: "源码有更新",
    status: { queued: "排队", waiting: "等待依赖", running: "运行中", checking: "检查中", done: "已完成", review: "待查看", blocked: "阻塞", failed: "失败", timeout: "超时", interrupted: "中断" } as Record<string, string>,
  },
  en: {
    title: "Delegation · parallel models", loaded: "Loaded in this session", notLoaded: "Not loaded yet (applying starts the session without sending a message)", refresh: "Refresh",
    session: "This session", defaults: "New-session defaults", loading: "Loading…",
    sessionHint: "The lead decides when and how to delegate, but cannot override the execution model or thinking level; sub-agents run asynchronously without interrupting the main agent, sharing workspace/tools and saving reports to sub_agent/{task_name}/report.md.",
    defaultsHint: "New sessions start with these settings, including whether AUTO is on. Shared with Pi CLI.",
    mode: "Mode", model: "Execution model", noModel: "None", missing: "Unavailable: ", concurrent: "Max concurrent (1–32)", panel: "Show task tree",
    advanced: "Advanced", thinking: "Execution thinking", timeout: "Time budget per run (minutes)", timeoutHint: "A sub-agent run that exceeds it stops and logs diagnostics to its report; message it to continue. Optional checks use the same limit.",
    apply: "Apply to this session", save: "Save as defaults", unsaved: "Unsaved", applied: "Applied.", saved: "Defaults saved.",
    offHint: "OFF cancels tasks that have not started; running tasks finish.", stop: "Stop", stopConfirm: "Stop task “{title}”? Changed files are kept.", stopped: "Stopped.",
    working: "Working…", discard: "Discard unsaved changes?", tasks: "Open tasks",
    reload: "Reload plugin code", reloadHint: "Reload this idle session's extensions without restarting Web or other sessions.", busy: "Wait for the current turn and background tasks to finish.",
    failed: "Could not verify the reloaded code. Check extension errors and retry.", done: "Plugin code reloaded", changed: "Source changed",
    status: { queued: "queued", waiting: "waiting", running: "running", checking: "checking", done: "done", review: "review", blocked: "blocked", failed: "failed", timeout: "timeout", interrupted: "interrupted" } as Record<string, string>,
  },
};

export default function DelegationPanel({ sessionId, onAction, getSessionId, call }: Props) {
  const { locale } = useI18n();
  const L = locale?.startsWith("zh") ? TEXT.zh : TEXT.en;
  const [data, setData] = useState<DelegationSettingsResponse | null>(null);
  const [defaults, setDefaults] = useState<DelegationSettings | null>(null);
  const [scope, setScope] = useState<"session" | "defaults">("session");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mounted = useRef(false), pending = useRef(false), readRequest = useRef<AbortController | null>(null);
  const id = () => sessionId ?? getSessionId();

  async function refresh(target: "session" | "defaults") {
    readRequest.current?.abort();
    const controller = new AbortController(); readRequest.current = controller;
    setBusy(true); setError(""); setNotice("");
    try {
      const sid = id();
      const [response, stored] = await Promise.all([
        fetch(`/api/delegation${sid ? `?sessionId=${encodeURIComponent(sid)}` : ""}`, { signal: controller.signal, cache: "no-store" }),
        call("defaults") as Promise<DelegationSettings>,
      ]);
      const value = await response.json();
      if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
      if (controller.signal.aborted || !mounted.current) return;
      const next = value as DelegationSettingsResponse;
      setData(next); setDefaults(stored);
      setDraft(toDraft(target === "session" ? next.current?.config ?? stored.config : stored.config)); setDirty(false);
    } catch (err) {
      if (!controller.signal.aborted && mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally { if (!controller.signal.aborted && mounted.current) setBusy(false); }
  }
  useEffect(() => {
    mounted.current = true; void refresh("session");
    return () => { mounted.current = false; readRequest.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, getSessionId]);

  function change(patch: Partial<Draft>) { setDraft(d => d && { ...d, ...patch }); setDirty(true); setNotice(""); setError(""); }
  function selectScope(next: "session" | "defaults") {
    if (!data || !defaults || next === scope || (dirty && !window.confirm(L.discard))) return;
    setScope(next); setDraft(toDraft(next === "session" ? data.current?.config ?? defaults.config : defaults.config));
    setDirty(false); setError(""); setNotice("");
  }
  // Starting a not-yet-loaded session registers the controller during its startup; retry briefly.
  async function send(request: DelegationAction): Promise<DelegationSnapshot> {
    for (let i = 0; ; i++) {
      try { return await onAction(request); }
      catch (err) {
        if (i >= 5 || !/not loaded|未加载/i.test(err instanceof Error ? err.message : String(err))) throw err;
        await new Promise(r => setTimeout(r, 400));
      }
    }
  }
  async function guarded(fn: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try { await fn(); } catch (err) { if (mounted.current) setError(err instanceof Error ? err.message : String(err)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  const patchOf = (d: Draft): DelegationConfig => ({ mode: d.mode, execModel: d.execModel, execThinking: d.execThinking, panel: d.panel,
    maxConcurrent: Number(d.maxConcurrent), taskTimeoutMs: Math.round(Number(d.timeoutMinutes) * 60000) });

  const save = () => guarded(async () => {
    if (!draft || !data || !defaults) return;
    const patch = patchOf(draft);
    if (scope === "session") {
      const live = data.current ?? await send({ action: "repo" }); // no-op that loads the session
      const current = await send({ action: "apply", patch, revision: live.revision });
      if (!mounted.current) return;
      setData(p => p && { ...p, current }); setDraft(toDraft(current.config)); setDirty(false); setNotice(L.applied);
    } else {
      const next = await call("saveDefaults", { patch, revision: defaults.revision }) as DelegationSettings;
      if (!mounted.current) return;
      setDefaults(next); setDraft(toDraft(next.config)); setDirty(false); setNotice(L.saved);
    }
  });
  const stop = (taskId: string) => guarded(async () => {
    const current = await send({ action: "stop", taskId });
    if (mounted.current) { setData(p => p && { ...p, current }); setNotice(L.stopped); }
  });
  const reloadCode = () => guarded(async () => {
    const sid = id();
    if (!sid || (dirty && !window.confirm(L.discard))) return;
    const agent = `/api/agent/${encodeURIComponent(sid)}`;
    async function json(url: string, command?: object) {
      const res = await fetch(url, command ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) } : { cache: "no-store" });
      const value = await res.json();
      if (!res.ok || value.error) throw new Error(value.error || `HTTP ${res.status}`);
      return value;
    }
    const snapshot = (): Promise<DelegationSettingsResponse> => json(`/api/delegation?sessionId=${encodeURIComponent(sid)}`);
    const [before, { state }] = await Promise.all([snapshot(), json(`${agent}?systemPrompt=0`)]);
    if (state?.isStreaming || state?.isPromptRunning || state?.isCompacting || state?.isBashRunning || before.current?.tasks.some(t => ACTIVE.includes(t.status))) throw new Error(L.busy);
    if (before.current?.runtime) await json(agent, { type: "delegation_settings", request: { action: "prepareReload" } });
    await json(agent, { type: "reload" });
    const after = await snapshot(), loaded = after.current?.runtime;
    if (!mounted.current) return;
    setData(after);
    if (!loaded || loaded.revision !== loaded.sourceRevision || loaded.instance === before.current?.runtime?.instance) throw new Error(L.failed);
    setDraft(toDraft(after.current!.config)); setDirty(false); setNotice(`${L.done} · ${loaded.revision.slice(0, 12)}`);
  });

  const models = data?.current?.models ?? data?.models ?? [];
  const selected = models.find(m => m.id === draft?.execModel);
  const levels = selected?.thinkingLevels ?? ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const thinkingOptions = draft && !levels.includes(draft.execThinking) ? [draft.execThinking, ...levels] : levels;
  // Never name a local `runtime`: live panels compile JSX to the host's runtime.React.createElement.
  const codeVersion = data?.current?.runtime;

  return (
    <section className="delegation-panel" aria-label={L.title}>
      <header className="delegation-header">
        <span>{data?.current ? L.loaded : L.notLoaded}{codeVersion && ` · ${codeVersion.revision.slice(0, 12)}${codeVersion.revision !== codeVersion.sourceRevision ? ` · ${L.changed}` : ""}`}</span>
        {scope === "session" && <ConfigButton size="small" title={L.reloadHint} disabled={busy || !id()} onClick={() => void reloadCode()}>{L.reload}</ConfigButton>}
        <ConfigButton size="small" disabled={busy} onClick={() => { if (!dirty || window.confirm(L.discard)) void refresh(scope); }}>{L.refresh}</ConfigButton>
      </header>
      <div className="delegation-scope" role="group">
        <ConfigButton size="small" variant={scope === "session" ? "primary" : "secondary"} aria-pressed={scope === "session"} disabled={busy} onClick={() => selectScope("session")}>{L.session}</ConfigButton>
        <ConfigButton size="small" variant={scope === "defaults" ? "primary" : "secondary"} aria-pressed={scope === "defaults"} disabled={busy} onClick={() => selectScope("defaults")}>{L.defaults}</ConfigButton>
      </div>
      {!data && !error && <p role="status">{L.loading}</p>}
      {data && draft && <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <p>{scope === "defaults" ? L.defaultsHint : L.sessionHint}</p>
        <fieldset disabled={busy}>
          <div className="delegation-grid">
            <ConfigField label={L.mode}>
              <select aria-label={L.mode} value={draft.mode} onChange={e => change({ mode: e.target.value as DelegationConfig["mode"] })}>
                <option value="off">OFF</option><option value="auto">AUTO</option>
              </select>
            </ConfigField>
            <ConfigField label={L.model}>
              <select aria-label={L.model} value={draft.execModel} onChange={e => {
                const m = models.find(item => item.id === e.target.value);
                const level = m?.thinkingLevels.includes(draft.execThinking) ? draft.execThinking : m?.thinkingLevels[0] ?? "off";
                change({ execModel: e.target.value, execThinking: level as DelegationConfig["execThinking"] });
              }}>
                <option value="">{L.noModel}</option>
                {draft.execModel && !selected && <option value={draft.execModel} disabled>{L.missing}{draft.execModel}</option>}
                {models.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}
              </select>
            </ConfigField>
            <ConfigField label={L.concurrent}>
              <input aria-label={L.concurrent} type="number" min={1} max={32} step={1} required value={draft.maxConcurrent} onChange={e => change({ maxConcurrent: e.target.value })} />
            </ConfigField>
            <ConfigField label={L.panel}>
              <ConfigSwitch label={L.panel} checked={draft.panel} onChange={panel => change({ panel })} />
            </ConfigField>
          </div>
          <details className="delegation-advanced">
            <summary>{L.advanced}</summary>
            <div className="delegation-grid">
              <ConfigField label={L.thinking}>
                <select aria-label={L.thinking} value={draft.execThinking} onChange={e => change({ execThinking: e.target.value as DelegationConfig["execThinking"] })}>
                  {thinkingOptions.map(level => <option key={level} value={level}>{level}</option>)}
                </select>
              </ConfigField>
              <ConfigField label={L.timeout}>
                <input aria-label={L.timeout} type="number" min={1} max={1440} step={0.5} required value={draft.timeoutMinutes} onChange={e => change({ timeoutMinutes: e.target.value })} />
              </ConfigField>
            </div>
            <p>{L.timeoutHint}</p>
          </details>
          <div className="delegation-actions">
            <ConfigButton type="submit" variant="primary">{scope === "session" ? L.apply : L.save}</ConfigButton>
            {dirty && <span>{L.unsaved}</span>}
          </div>
        </fieldset>
      </form>}
      {scope === "session" && data?.current && <div className="delegation-runtime">
        <p>{L.offHint}</p>
        {data.current.tasks.length > 0 && <p>{L.tasks}</p>}
        {data.current.tasks.map(task => <div className="delegation-task" key={task.id}>
          <span>{task.id} {task.title} <small>{L.status[task.status] ?? task.status}</small></span>
          <ConfigButton size="small" variant="danger" disabled={busy} onClick={() => { if (window.confirm(L.stopConfirm.replace("{title}", task.title))) void stop(task.id); }}>{L.stop}</ConfigButton>
        </div>)}
      </div>}
      {busy && data && <p role="status">{L.working}</p>}
      {error && <p role="alert" className="delegation-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <style>{`
        .delegation-panel { padding: 12px 16px; }
        .delegation-panel p { color: var(--text-muted); line-height: 1.5; margin: 10px 0; overflow-wrap: anywhere; }
        .delegation-header, .delegation-scope, .delegation-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .delegation-header > span { color: var(--text-dim); margin-right: auto; }
        .delegation-scope { margin-top: 14px; }
        .delegation-panel fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
        .delegation-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 12px 18px; max-width: 1000px; }
        .delegation-grid > * { min-width: 0; }
        .delegation-panel input, .delegation-panel select { display: block; width: 100%; min-width: 0; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 5px; padding: 7px 9px; font: inherit; }
        .delegation-panel button:disabled { opacity: .45; }
        .delegation-advanced { margin: 16px 0; }
        .delegation-advanced summary { cursor: pointer; color: var(--text-muted); margin-bottom: 12px; }
        .delegation-actions > span, .delegation-task small { color: var(--text-dim); }
        .delegation-runtime { border-top: 1px solid var(--border); margin-top: 16px; padding-top: 12px; }
        .delegation-task { display: flex; align-items: center; gap: 10px; padding-top: 8px; }
        .delegation-task > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
        .delegation-panel .delegation-error { color: var(--ansi-red); }
      `}</style>
    </section>
  );
}
