// Compile one explicitly enabled package, never the application. Build exclusively from
// the captured web/ files so the digest, browser code and action code are one generation.
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isBuiltin } from "node:module";
import { build, type Loader } from "esbuild";

const loaders: Record<string, Loader> = { ".ts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".jsx": "jsx", ".json": "json", ".css": "css" };
const limit = 1024 * 1024;
export type PanelConfig = Record<string, unknown>;
export interface Generation { revision: string; ui: string; module: string; action?: string; config: PanelConfig }
type Result = { good?: Generation; error?: string };
type Slot = Result & { fingerprint?: string; pending?: Promise<Result> };
// Next bundles the catalog and action routes separately; both must retain the same last-good generation.
const slotKey = Symbol.for("pi-web/live-panel-generations/v1");
const shared = globalThis as typeof globalThis & { [slotKey]?: Map<string, Slot> };
const slots = shared[slotKey] ??= new Map<string, Slot>();
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function snapshot(dir: string) {
  const root = await realpath(dir);
  const files = new Map<string, string>();
  let bytes = 0, entries = 0;
  async function walk(folder: string) {
    for (const item of (await readdir(folder, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      if (++entries > 160) throw new Error("web/: too many entries");
      if (item.name.startsWith(".") || item.name === "node_modules") continue;
      const name = path.join(folder, item.name);
      if (item.isSymbolicLink() || path.relative(name, await realpath(name))) throw new Error("web/: symbolic links not allowed");
      if (item.isDirectory()) { await walk(name); continue; }
      if (!item.isFile() || !Object.hasOwn(loaders, path.extname(name))) continue;
      bytes += (await stat(name)).size;
      if (bytes > limit) throw new Error("web/: sources exceed 1 MiB");
      files.set(path.relative(root, name).split(path.sep).join("/"), await readFile(name, "utf8"));
    }
  }
  await walk(root);
  return files;
}

async function compile(files: Map<string, string>, server: boolean) {
  // No filesystem fallback, tsconfig plugins, remote imports or arbitrary npm resolution.
  const entry = server ? "action.ts" : "panel.tsx";
  const result = await build({ stdin: { contents: `export {default} from './${entry}'` }, write: false,
    bundle: true, format: server ? "esm" : "iife", globalName: server ? undefined : "PanelEntry", platform: server ? "node" : "browser",
    target: server ? "node22" : "safari16.2", jsx: "transform", jsxFactory: "runtime.React.createElement", jsxFragment: "runtime.React.Fragment",
    tsconfigRaw: {}, outfile: "out.js", logLevel: "silent", plugins: [{ name: "pi-web-panel", setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path: spec, importer }) => {
        if (!server && (spec === "react" || spec === "@pi-web/panel")) return { path: spec, namespace: "host" };
        if (server && spec.startsWith("node:") && isBuiltin(spec)) return { path: spec, external: true };
        if (!spec.startsWith("./") && !spec.startsWith("../")) throw new Error(`Unsupported panel import: ${spec}`);
        const base = path.posix.join(path.posix.dirname(importer), spec);
        const file = [base, ...Object.keys(loaders).map(ext => base + ext)].find(name => files.has(name));
        if (!file) throw new Error(`Missing panel file: ${spec}`);
        return { path: file, namespace: "package" };
      });
      builder.onLoad({ filter: /.*/, namespace: "package" }, ({ path: name }) => ({ contents: files.get(name)!, loader: loaders[path.posix.extname(name)] }));
      builder.onLoad({ filter: /.*/, namespace: "host" }, ({ path: name }) => ({ contents: `module.exports = runtime.${name === "react" ? "React" : "ui"}` }));
    } }] });
  const js = result.outputFiles.find(f => f.path.endsWith(".js"))!.text;
  if (server) return js;
  const css = result.outputFiles.find(f => f.path.endsWith(".css"))?.text ?? "";
  return `export const css=${JSON.stringify(css)};\nexport default function bind(runtime){\n${js}\nreturn PanelEntry.default;\n}`;
}

// Cache failures, too: an unfinished save must not recompile continuously or replace a working panel.
export async function loadGeneration(root: string, version: string): Promise<Result> {
  let slot = slots.get(root);
  if (!slot) {
    if (slots.size >= 128) slots.delete(slots.keys().next().value!);
    slots.set(root, slot = {});
  }
  if (slot.pending) return slot.pending;
  const state = slot;
  state.pending = (async () => {
    try {
      const web = path.join(root, "web");
      if (path.relative(web, await realpath(web))) throw new Error("web/ must be a package directory, not a link");
      const files = await snapshot(web);
      const fingerprint = digest(JSON.stringify([version, ...files]));
      if (state.fingerprint !== fingerprint) {
        state.fingerprint = fingerprint;
        const config = JSON.parse(files.get("config.json") ?? "{}");
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("web/config.json must be a JSON object");
        const [module, action] = await Promise.all([compile(files, false), files.has("action.ts") ? compile(files, true) : undefined]);
        state.good = { revision: fingerprint, ui: digest(module), config, module, action };
      }
      if (state.good?.revision === fingerprint) delete state.error;
    } catch (error) { state.error = (error instanceof Error ? error.message : String(error)).slice(0, 600); }
    return { good: state.good, error: state.error };
  })().finally(() => { delete state.pending; });
  return state.pending;
}
