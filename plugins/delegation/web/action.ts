import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// Runs in Pi Web's isolated panel worker (node: built-ins only). Defaults live in the
// agent directory shared with the extension and Pi CLI: <agentDir>/pi-delegation/config.json.
const DEFAULTS = { mode: "off", execModel: "", execThinking: "low", maxConcurrent: 4, taskTimeoutMs: 1800000, panel: true };
const LIMITS: Record<string, [number, number]> = { maxConcurrent: [1, 32], taskTimeoutMs: [10000, 86400000] };
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
type Config = typeof DEFAULTS;

function configFile(dataDir: string) {
  const parent = path.dirname(dataDir);
  if (path.basename(parent) !== "pi-web-plugin-data") throw new Error("Unexpected plugin data directory");
  return path.join(path.dirname(parent), "pi-delegation", "config.json");
}
function readRaw(file: string): Record<string, unknown> {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e: any) { if (e.code === "ENOENT") return {}; throw e; }
}
function publicConfig(raw: Record<string, unknown>): Config {
  const c: any = { ...DEFAULTS, ...raw };
  if (!["off", "auto"].includes(c.mode)) c.mode = "off";
  for (const [k, [min, max]] of Object.entries(LIMITS)) c[k] = Math.max(min, Math.min(max, Number(c[k]) || (DEFAULTS as any)[k]));
  return Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, c[k]])) as Config;
}
const revision = (c: Config) => crypto.createHash("sha256").update(JSON.stringify(c)).digest("hex");
function validate(patch: any): Partial<Config> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid patch");
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULTS)) throw new Error(`Unsupported setting ${k}`);
    if (k === "mode" && !["off", "auto"].includes(v as string)) throw new Error("mode must be off or auto");
    if (k === "execModel" && (typeof v !== "string" || (v && !/^[^/\s]+\/\S+$/.test(v)))) throw new Error("execModel must be provider/model");
    if (k === "execThinking" && !THINKING.includes(v as string)) throw new Error("Invalid thinking level");
    if (k === "panel" && typeof v !== "boolean") throw new Error("panel must be boolean");
    const range = LIMITS[k];
    if (range && (!Number.isInteger(v) || (v as number) < range[0] || (v as number) > range[1])) throw new Error(`${k} must be an integer in ${range[0]}–${range[1]}`);
  }
  return patch;
}

export default async function action({ action, params, dataDir }: { action: string; params?: any; dataDir: string }) {
  const file = configFile(dataDir);
  const current = () => { const config = publicConfig(readRaw(file)); return { config, revision: revision(config) }; };
  if (action === "defaults") return current();
  if (action === "saveDefaults") {
    const patch = validate(params?.patch);
    if (params?.revision !== current().revision) throw Object.assign(new Error("Defaults changed in another window; refresh and retry."), { status: 409 });
    const next = { ...readRaw(file), ...patch };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    fs.renameSync(tmp, file);
    return current();
  }
  throw new Error(`Unknown action ${action}`);
}
