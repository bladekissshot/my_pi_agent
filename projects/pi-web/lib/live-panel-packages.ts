import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { digest, loadGeneration, type Generation, type PanelConfig } from "./live-panel-build";
import { readRegularFileText } from "./regular-file";

function preferences(dir: string): PanelConfig {
  const text = readRegularFileText(path.join(dir, "preferences.json"), 65_536);
  const parsed = text === undefined ? {} : JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid panel preferences");
  return parsed;
}
function effective(base: Generation, saved: PanelConfig): Generation {
  return { ...base, revision: digest(base.revision + JSON.stringify(saved)), config: { ...base.config, ...saved } };
}

export async function livePanelPackage(dir: string) {
  const root = await realpath(dir);
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (pkg.piWeb?.apiVersion !== 1) return null;
  const { good: base, error } = await loadGeneration(root, String(pkg.version ?? ""));
  const dataDir = path.join(getAgentDir(), "pi-web-plugin-data", digest(root));
  try { return { base, good: base && effective(base, preferences(dataDir)), error, dataDir }; }
  catch { return { base, error: "Invalid plugin preferences; refusing to overwrite", good: undefined, dataDir }; }
}

// Executable Web contributions have the same power as a trusted plugin. Only an
// unfiltered personal installation can authorize one. Never resolve a caller's path.
export async function authorizedPanel(source: string) {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  if (!settingsManager.getGlobalSettings().packages?.some(entry => typeof entry === "string" && entry === source)) return null;
  const manager = new DefaultPackageManager({ agentDir, cwd: agentDir, settingsManager });
  const installed = manager.getInstalledPath(source, "user");
  return installed ? livePanelPackage(installed) : null;
}

// Never edit an installed package. An atomic replacement lets other open panels read
// the last complete preferences without taking a lock on every catalog refresh.
export async function savePanelConfig(source: string, revision: string, patch: PanelConfig | null) {
  const initial = await authorizedPanel(source);
  if (!initial?.good) throw Object.assign(new Error("Panel not enabled"), { status: 404 });
  const dir = initial.dataDir;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const unlock = await lockfile.lock(dir, { retries: 2 });
  const temp = path.join(dir, randomUUID() + ".tmp");
  try {
    const panel = await authorizedPanel(source);
    if (panel?.dataDir !== dir || !panel.base || panel.good?.revision !== revision) throw Object.assign(new Error("Panel settings changed"), { status: 409 });
    const saved = patch === null ? {} : { ...preferences(dir), ...patch };
    const text = JSON.stringify(saved);
    if (Buffer.byteLength(text) > 65_536) throw new Error("Panel preferences too large");
    await writeFile(temp, text, { flag: "wx", mode: 0o600 });
    await rename(temp, path.join(dir, "preferences.json"));
    return effective(panel.base, saved).config;
  } finally { try { await rm(temp, { force: true }); } finally { await unlock(); } }
}
