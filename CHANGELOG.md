# Changelog

## 0.3.0

- Migrated to `@earendil-works` Pi 1.x packages, `typebox`, and published Pi types. Requires Node >=22.19.0 and Pi 1.x.
- Subagents now inherit the parent session's project-trust decision instead of assuming trust.
- Added a 10-minute default per-subagent timeout, configurable with `PI_SUBAGENT_TIMEOUT_MS` (`0` disables it), with process-group cleanup and SIGTERM/SIGKILL escalation on timeout or cancellation (best-effort; `taskkill /T /F` on Windows).
- Bounded subagent output (64 KiB), stderr (last 8 KiB), and JSON event size (8 MiB); spawn, signal, model, and render failures are now surfaced as tool errors.
- Added an offline test suite, run in CI on Node 22.

## 0.1.3

- Added missing `pi` manifest to `package.json` so pi can auto-discover the extension when installed as a package.

## 0.1.2

- Fixed extension not loading in main pi session due to collision with `PI_CODING_AGENT` env var. Now uses `PI_SUBAGENT_LITE_DISABLE` to prevent recursive nesting only in subagent processes.
