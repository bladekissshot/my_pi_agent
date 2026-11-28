"use client";

import * as React from "react";
import { useI18n } from "@/hooks/useI18n";
import * as panelUi from "@/lib/panel-ui";
import type { PluginPackageInfo } from "@/lib/api-types";
import type { DelegationAction, DelegationSnapshot } from "pi-delegation/settings";

export interface LivePanelContext {
  cwd: string;
  sessionId: string | null;
  getSessionId: () => string | null;
  onAction: (request: DelegationAction) => Promise<DelegationSnapshot>;
}
type RuntimeProps = LivePanelContext & {
  config: Record<string, unknown>;
  call: (action: string, params?: unknown) => Promise<unknown>;
  saveConfig: (patch: Record<string, unknown> | null) => Promise<unknown>;
};
const runtime = { React, ui: panelUi };
const empty = {};

class PanelBoundary extends React.Component<{ children: React.ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) { return { error: e instanceof Error ? e.message : String(e) }; }
  render() { return this.state.error === null ? this.props.children : <p role="alert">{this.state.error}</p>; }
}

export function LivePluginPanel({ plugin, ...context }: { plugin: PluginPackageInfo } & LivePanelContext) {
  const { t } = useI18n();
  const [loaded, setLoaded] = React.useState<{ ui: string; Panel: React.ComponentType<RuntimeProps>; css: string } | null>(null);
  const [error, setError] = React.useState("");
  const { ui, revision, config } = plugin.livePanel!;
  const source = plugin.source;
  React.useEffect(() => {
    if (!ui) return;
    const controller = new AbortController();
    void (async () => {
      let blob: string | undefined;
      try {
        const response = await fetch(`/api/plugins/live?${new URLSearchParams({ source, ui })}`, { signal: controller.signal, cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error);
        blob = URL.createObjectURL(new Blob([payload.module], { type: "text/javascript" }));
        const mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ blob);
        const Panel = mod.default(runtime);
        if (typeof Panel !== "function") throw new Error("Expected a default React panel component");
        if (!controller.signal.aborted) { setLoaded({ ui, Panel, css: mod.css }); setError(""); }
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      } finally { if (blob) URL.revokeObjectURL(blob); }
    })();
    return () => controller.abort();
  }, [source, ui]);
  const { sessionId, getSessionId } = context;
  const request = React.useCallback(async (method: string, body: Record<string, unknown>) => {
    const response = await fetch("/api/plugins/live", { method, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, source, revision, sessionId: sessionId ?? getSessionId() }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data.value;
  }, [source, revision, sessionId, getSessionId]);
  const call = React.useCallback((action: string, params?: unknown) => request("POST", { action, params }), [request]);
  const saveConfig = React.useCallback((patch: Record<string, unknown> | null) => request("PUT", { patch }), [request]);
  return <>
    {error && <p role="alert">{error}</p>}
    {loaded ? <PanelBoundary key={loaded.ui}>
      {loaded.css && <style>{loaded.css}</style>}
      <loaded.Panel {...context} config={config ?? empty} call={call} saveConfig={saveConfig} />
    </PanelBoundary> : !error && !plugin.livePanel?.error && <p role="status">{t("i18n.loading")}</p>}
  </>;
}
