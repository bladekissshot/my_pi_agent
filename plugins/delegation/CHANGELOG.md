# Changelog

## Unreleased

- **Rework around a shared workspace.** Workers edit the lead's live files directly: no Git requirement, worktrees, private snapshots, branch deliveries or merges, and no automatic `git init`. Enabling AUTO no longer touches the project.
- Workers get the lead's tools, extensions, skills, MCP servers and user settings (shell path, retry and compaction are no longer disabled), the normal system prompt plus their brief, and `team_context` with the lead's conversation and every peer's status and files.
- Concurrent writes are handled at the tool layer: per-file mutation queue, an optimistic check that rejects a whole-file `write` over a file changed since that agent read it (also for the lead in AUTO), and workers may not run git commands that rewrite the shared tree.
- Simple specs: `title`, `instructions`, `acceptance` (+ optional `command`), optional `context`, `paths`, `cwd`, `dependsOn`. `delegate_task` takes a batch. Workers start and resume with the user-configured execution model and thinking level; task-level overrides are ignored. Removed `environment`, `allowedPaths`, `kind`, scope checks and `delegate_skip`.
- Lifecycle: nudge a worker that ends without `worker_report`; run acceptance commands (PowerShell on Windows) and send failures back for up to two automatic fixes; `review` → `accept` or `reject` with feedback in the same worker session; `delegate_steer` resumes blocked/failed/interrupted tasks with full context. Removed the fixed 30-minute slice/checkpoint machinery and the 120 s check cap; `taskTimeoutMs` is the per-run budget.
- AUTO can be the default for new sessions (CLI and Web defaults). Concurrency up to 32. Pi Web keeps the session alive while tasks run or are queued; the panel can apply to a session that is not loaded yet.
- Progress writes are coalesced; state writes retry transient Windows rename failures.
- Simplified `team_board` to read/post.
- Superseded before release (removed by the rework above): copy-on-write task branches and pinned delivery commits, directed `team_board` handoffs, automatic local Git initialization and `/delegation repo`.

## 0.1.0 - 2026-11-09

- Optional two-model delegation with user-selectable models and per-session opt-in.
- Required immutable task specs, Git worktrees, bounded concurrency, dependency gates and independent checks.
- Main-model acceptance, structured blockers, cancellation and restart recovery.
- Embedded Pi Web task tree with settled tokens, actual models and execution time.
- Unique session-affinity headers for workers; portable local Pi package.
