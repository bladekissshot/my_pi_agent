import { mkdir } from "node:fs/promises";
import { authorizedPanel, savePanelConfig } from "@/lib/live-panel-packages";
import { runPanelAction } from "@/lib/live-panel-worker";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { trackLocalRefreshActivity } from "@/lib/local-refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return json({ error: "Forbidden" }, 403);
  const query = new URL(req.url).searchParams;
  try {
    const panel = (await authorizedPanel(query.get("source") ?? ""))?.good;
    if (!panel) return json({ error: "Panel not enabled" }, 404);
    if (panel.ui !== query.get("ui")) return json({ error: "Panel changed" }, 409);
    // JSON, not an executable JS endpoint that other origins can include.
    return json({ module: panel.module });
  } catch { return json({ error: "Panel unavailable" }, 400); }
}

async function change(req: Request, save: boolean) {
  if (!isApiRequestAllowed(req)) return json({ error: "Forbidden" }, 403);
  if (!hasJsonContentType(req)) return json({ error: "Expected JSON" }, 415);
  let release: (() => void) | undefined;
  try {
    release = trackLocalRefreshActivity();
    const raw = await req.text();
    if (raw.length > 65_536) return json({ error: "Request too large" }, 413);
    const { source, revision, action, params, sessionId, patch } = JSON.parse(raw);
    if (typeof source !== "string" || typeof revision !== "string") return json({ error: "Invalid panel revision" }, 400);
    if (save) {
      if (patch !== null && (typeof patch !== "object" || Array.isArray(patch))) return json({ error: "Invalid configuration patch" }, 400);
      return json({ value: await savePanelConfig(source, revision, patch) });
    }
    if (typeof action !== "string" || !/^[\w.-]{1,80}$/.test(action) ||
        (sessionId != null && (typeof sessionId !== "string" || !/^[\w-]{1,100}$/.test(sessionId)))) return json({ error: "Invalid panel action" }, 400);
    const pkg = await authorizedPanel(source);
    const panel = pkg?.good;
    if (!pkg || !panel?.action) return json({ error: "Panel action not enabled" }, 404);
    if (revision !== panel.revision) return json({ error: "Panel changed; retry with the current version" }, 409);
    await mkdir(pkg.dataDir, { recursive: true, mode: 0o700 });
    const value = await runPanelAction(panel.action, { action, params, config: panel.config, sessionId: sessionId ?? null, dataDir: pkg.dataDir });
    return json({ value });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Panel action failed" }, (e as { status?: number })?.status ?? 400);
  } finally {
    release?.();
  }
}

export const PUT = (req: Request) => change(req, true);
export const POST = (req: Request) => change(req, false);
