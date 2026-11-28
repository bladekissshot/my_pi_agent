"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { PluginPackageInfo, PluginsResponse } from "@/lib/api-types";
import { LivePluginPanel, type LivePanelContext } from "./LivePluginPanel";
import { ConfigButton } from "./SettingsUi";
import styles from "./PluginPanels.module.css";

type Props = Omit<LivePanelContext, "cwd"> & {
  cwd: string | null;
  onManagePlugins: () => void;
  onClose: (restoreFocus: boolean) => void;
};

type Listing = { status: "loading" } | { status: "ready"; packages: PluginPackageInfo[] } | { status: "error"; message: string };

export function PluginPanels({ cwd, sessionId, onAction, getSessionId, onManagePlugins, onClose }: Props) {
  const { t } = useI18n();
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  const [expanded, setExpanded] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const id = useId();

  useEffect(() => {
    if (!cwd) return;
    const controller = new AbortController();
    let last = "", timer: ReturnType<typeof setTimeout>, reading = false;
    const refresh = async () => {
      if (controller.signal.aborted || reading) return;
      clearTimeout(timer);
      reading = true;
      try {
        if (document.hidden) return;
        const response = await fetch(`/api/plugins?panels=1&cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal, cache: "no-store" });
        const data: PluginsResponse & { error?: string } = await response.json();
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
        const stamp = JSON.stringify(data.packages);
        if (!controller.signal.aborted && stamp !== last) {
          last = stamp;
          setListing({ status: "ready", packages: data.packages });
        }
      } catch (error) {
        if (!controller.signal.aborted && !last) setListing({ status: "error", message: error instanceof Error ? error.message : String(error) });
      } finally {
        reading = false;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(refresh, 1500);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [cwd]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose(Boolean(panelRef.current?.contains(document.activeElement)));
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [onClose]);

  return (
    <section id="top-plugins-panel" ref={panelRef} className={styles.panel} aria-label={t("plugins.panelTitle")}>
      <header className={styles.header}>
        <strong>{t("common.plugins")}</strong>
        <ConfigButton size="small" onClick={onManagePlugins}>{t("plugins.manage")}</ConfigButton>
      </header>
      {!cwd ? <p className={styles.message}>{t("plugins.chooseProject")}</p>
        : listing.status === "loading" ? <p className={styles.message} role="status">{t("i18n.loading")}</p>
        : listing.status === "error" ? <p className={styles.message} role="alert">{listing.message}</p>
        : listing.packages.length === 0 ? <p className={styles.message}>{t("i18n.noPlugins")}</p>
        : <ul className={styles.list}>
          {listing.packages.map((plugin, index) => {
            const key = JSON.stringify([plugin.scope, plugin.source]);
            const open = expanded === key;
            const detailsId = `${id}-${index}`;
            const detail = !open ? null
              : plugin.livePanel ? <>
                {plugin.livePanel.error && <p className={styles.message} role="alert">{plugin.livePanel.error}</p>}
                {plugin.livePanel.ui && <LivePluginPanel plugin={plugin} cwd={cwd} {...{ sessionId, onAction, getSessionId }} />}
              </>
              : <div className={styles.message}>
                {plugin.description && <p>{plugin.description}</p>}
                <p>{plugin.source}</p>
                <p>{t("plugins.managePackageSettings")}</p>
              </div>;
            return <li key={key} className={styles.item}>
              <button className={styles.summary} type="button" aria-expanded={open} aria-controls={detailsId}
                onClick={() => setExpanded(current => current === key ? null : key)}>
                <span className={styles.chevron} aria-hidden="true" />
                <strong>{plugin.packageName ?? plugin.source}</strong>
                <span className={styles.meta}>
                  {t(plugin.scope === "project" ? "skills.scope.project" : "skills.scope.global")}
                  {" · "}{t(`plugins.status.${plugin.status}`)}
                </span>
              </button>
              <div id={detailsId} hidden={!open}>{detail}</div>
            </li>;
          })}
        </ul>}
    </section>
  );
}
