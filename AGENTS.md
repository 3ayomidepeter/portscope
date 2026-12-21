# PortScope engineering instructions

Read PRD.md and the requested phase in CODEX_PROMPTS.md. Inspect the current files and git status before editing. Preserve unrelated changes. Work in this existing npm project. Complete only the requested phase.

## Baseline

The starter uses main.cjs, preload.cjs, device.js, ui.js and index.html. Run npm test before changing it. Inspect smoke.cjs and keep the walkthrough working as selectors and build paths change. A loaded window proves startup only. Verify the full sequence in PRD.md.

## Design boundaries

- Main owns every hardware handle, timer and pending request. Keep discovery separate from sessions. Close resources on disconnect and window shutdown.
- Keep the preload API small and typed. Validate the sender and payload in main. Keep sandboxing and context isolation enabled, Node integration disabled and navigation restricted. Never expose generic IPC, shell or filesystem access.
- Render device strings as text. Treat names and serial numbers as untrusted. Keep logs local, bounded and free of persistent device identifiers by default.
- Preserve the simulator even when native modules fail to load. A browser preview must always say Simulator and must never imply hardware access.
- Do not open a physical port during discovery. Never send simulator commands to hardware. Only implement physical communication against an explicit documented protocol and designated test fixture.
- Use npm and commit the lockfile with dependency changes. Keep Windows scripts portable. Use strict TypeScript for new application modules after migration. Prefer local React state until shared state is needed.
- Do not publish, upload logs, sign releases or change drivers as part of local development.

## Verification and handover

Add regression coverage for each changed behavior. Run tests, type checks, build and desktop smoke checks as available. Update README.md with exact commands and limitations. Report files changed, commands and results, untested platforms and one manual check. Distinguish simulator, mocks, physical hardware, unsigned packages and verified signed builds. Keep the AI-assisted prototype disclosure accurate.

Run native Linux serial integration with the dedicated [Vitest configuration](./vitest.serial.config.mts): one isolated fork, never worker threads. Delayed PTY reads exposed a native serialport poller/V8 locking crash in worker threads; preserve the main-thread guard and await native handle/poller cleanup before disposing the Python fixture. See [serial integration](./SERIAL_INTEGRATION.md) for reproduction and platform limits; do not change unrelated test pools to address this failure.

Keep Python process helpers external to the Electron test bundle with source-absolute imports resolved before Vite's normal resolver. Bundled `__dirname` points into test output, breaking both interpreter discovery and emulator cwd; setting `PORTSCOPE_TEST_PYTHON` alone fixes only the former. Preserve the actual-bundle resolution regression and the workflow's absolute interpreter export/preflight.
