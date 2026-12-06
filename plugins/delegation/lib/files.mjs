import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Optimistic concurrency for agents sharing one workspace. Built-in edit/write already
// serialize per file inside this process; this adds "did the file change since you read
// it?" so a whole-file write never silently overwrites another agent's (or the user's) work.
// Shared across extension reloads and all sessions in the host process.
const store = globalThis[Symbol.for('pi-delegation/file-versions/v1')] ??= { agents: new Map(), writers: new Map() };
const LARGE = 32 * 1024 * 1024;

export const fileKey = file => { const abs = path.resolve(file); return process.platform === 'win32' ? abs.toLowerCase() : abs; };
export function resolveToolPath(cwd, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return path.resolve(cwd, raw.trim().replace(/^@/, ''));
}
export function fingerprint(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > LARGE) return `${st.size}:${st.mtimeMs}`;
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
}
function known(agent) { let m = store.agents.get(agent); if (!m) store.agents.set(agent, m = new Map()); return m; }

/** Call before a read executes; pass the returned value to afterRead. */
export function beforeRead(file) { return fingerprint(file); }
/** If the file changed while it was being read, the agent's view is unknown and it must read again. */
export function afterRead(agent, file, before) {
  const now = fingerprint(file), key = fileKey(file);
  if (now !== null && now === before) known(agent).set(key, now); else known(agent).delete(key);
}
export function afterWrite(agent, file) {
  const now = fingerprint(file), key = fileKey(file);
  if (now === null) { known(agent).delete(key); return; }
  known(agent).set(key, now); store.writers.set(key, { agent, version: now });
}
/** Returns a reason to reject a whole-file write, or undefined when it is safe. */
export function checkWrite(agent, file, label = agent => agent) {
  const now = fingerprint(file);
  if (now === null) return undefined;
  const key = fileKey(file), mine = known(agent).get(key), writer = store.writers.get(key);
  if (mine === now) return undefined;
  if (mine !== undefined) {
    const who = writer && writer.agent !== agent && writer.version === now ? ` by ${label(writer.agent)}` : '';
    return `${file} changed${who} since you last read it. Re-read it and apply your change with edit (keep the other changes), instead of overwriting the file.`;
  }
  if (writer && writer.agent !== agent) return `${file} was created or modified by ${label(writer.agent)} and you have not read it. Read it first, then edit it so their work is kept.`;
  return undefined;
}
export function forget(agent) { store.agents.delete(agent); }

// Commands that rewrite the shared working tree, index or branch would destroy concurrent work.
const GIT_REWRITE = /(?:^|[\s;&|(`])git(?:\.exe)?(?:\s+-[cC]\s+\S+)*\s+(stash|reset|checkout|switch|restore|clean|rebase|merge|pull|commit|cherry-pick|revert|am|worktree)\b/i;
export function sharedTreeConflict(command) {
  const m = typeof command === 'string' ? command.match(GIT_REWRITE) : null;
  return m ? `\`git ${m[1]}\` changes the shared working tree/index/branch while other agents are editing it. Leave version control to the lead agent; mention it in your report if needed.` : undefined;
}
