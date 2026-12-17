# PortScope | Codex work sequence

Open the folder containing package.json in Codex. Request one phase at a time. Each section is a standalone prompt. Follow AGENTS.md and PRD.md in every phase.

## Phase 1 — Lock in existing behavior

Run npm test. Change smoke.cjs into an automated Electron check that exercises actual UI clicks through preload and main. Assert that the Electron bridge exists and the browser fallback is inactive. Check every simulator row in the PRD, including disabled controls, the stale version after a drop, reconnection, normal disconnect and Clear log. Wait for observable results with a bounded timeout. Fail with a nonzero exit code and a helpful message on missing controls, failed assertions or startup timeout. Add npm run smoke and document it. Run both commands and report results. Keep the current UI and runtime stack unchanged.

## Phase 2 — Add physical port discovery

Implement read-only discovery in the existing app before changing its UI framework. Use serialport in main with a lazy loader and injectable listing function. Expose only listPorts() through preload for discovery. Whitelist fields such as path, manufacturer, vendorId and productId. Display a separate physical ports panel with Refresh, loading, empty, error and stale states. Avoid overlapping refreshes. Never open ports. Keep browser preview and SIM-01 functional. Test empty, missing metadata, duplicate paths, native module failure and retry with mocks. Run npm test and npm run smoke. Document how to compare with Windows Device Manager and identify unverified hardware behavior.

## Phase 3 — Migrate the interface

Migrate in place to React, strict TypeScript, Electron Vite and Tailwind. Keep npm start, npm test and npm run smoke functional. Add typecheck and build scripts. Preserve the narrow preload API, shared typed contracts, all simulator behavior and discovery. Keep native dependencies external to renderer bundles. Preserve a clearly labeled simulator browser preview and document its launch command. Retain the visual identity described in PRD.md. Run the complete suite and inspect both window sizes. Explain the request path from a React click to main and back.

## Phase 4 — Prepare physical communication tests

Inspect available fixture documentation. Create a transport interface with a mock adapter. Test split replies, multiple replies in a single chunk, timeout, busy port, disconnect during a request, stale replies and cleanup. If no approved fixture protocol exists, keep physical communication disabled and list missing details. Document how to check whether serial and vendor control functions have distinct USB interfaces, which Windows drivers own them and which documented read-only request can be tested first. Do not change drivers or guess device commands.

## Phase 5 — Package a local preview

Configure electron-builder for a local unsigned Windows NSIS installer first. Verify native module inclusion and run install, startup, discovery, simulated recovery and uninstall checks where possible. Add separate macOS and Ubuntu build jobs using matching runners without publishing. Document build artifacts, platform limitations and future signing prerequisites. Keep release credentials outside the repository. Record which packages were actually built and tested.
