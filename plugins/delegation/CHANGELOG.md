# Changelog

## Unreleased

- Prefer native copy-on-write for isolated task branches from a rolling committed seed, with ordinary Git fallback and a separate cancellable 15-minute setup budget. Validated implementations now have pinned delivery commits; only the main agent explicitly merges locally, tests integration and accepts.

- Add pull-only, session-scoped questions and evidence-bearing replies to `team_board`; ordinary Markdown notes and task review are unchanged.

- Automatically initialize a local Git repository and first baseline when enabling AUTO, without URL, identity or confirmation prompts; Git is still required, a remote is not.
- Keep existing committed repositories and dirty/staged files untouched; use command-scoped fallback identity for the initial baseline without changing Git identity configuration.
- Keep remote import opt-in via `/delegation repo <url>` with confirmation, preserve local files and never push; default local preparation never contacts an existing origin.
- Cover headless and repeated local preparation, concurrent requests and the zero-dialog setup-to-worker flow.
- Make the SDK fixture acceptance command portable to Windows.

## 0.1.0 - 2026-11-09

- Optional two-model delegation with user-selectable models and per-session opt-in.
- Required immutable task specs, Git worktrees, bounded concurrency, dependency gates and independent checks.
- Main-model acceptance, structured blockers, cancellation and restart recovery.
- Embedded Pi Web task tree with settled tokens, actual models and execution time.
- Unique session-affinity headers for workers; portable local Pi package.
