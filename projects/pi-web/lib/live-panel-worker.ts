import { Worker } from "node:worker_threads";

let active = 0;
// Each action runs the immutable bundle it started with. No ESM module cache or
// background handles survive the call, and a later edit cannot cancel an older call.
export async function runPanelAction(code: string, input: unknown): Promise<unknown> {
  if (active >= 8) throw Object.assign(new Error("Panel action limit reached"), { status: 429 });
  const entry = new URL(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  const runner = `import { parentPort, workerData } from 'node:worker_threads';
    try { const {default: action} = await import(workerData.entry); const result = JSON.stringify(await action(workerData.input) ?? null);
      if(result.length > 262144) throw Error('Panel result too large'); parentPort.postMessage({result}); }
    catch(e){ parentPort.postMessage({error:String(e?.message ?? e).slice(0,600)}); }`;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(runner)}`), {
    workerData: { entry: entry.href, input }, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 96 },
  });
  active++;
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Panel action timed out")), 30_000);
      worker.once("message", value => {
        clearTimeout(timeout);
        if (value.error) reject(new Error(value.error)); else { try { resolve(JSON.parse(value.result)); } catch { reject(new Error("Invalid panel response")); } }
      });
      worker.once("error", error => { clearTimeout(timeout); reject(error); });
      worker.once("exit", () => { clearTimeout(timeout); reject(new Error("Panel action exited without replying")); });
    });
  } finally { try { await worker.terminate(); } finally { active--; } }
}
