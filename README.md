# PortScope
AI-assisted Electron portfolio prototype with a simulated serial device. No hardware access, firmware writes, installer or signing. Uses plain JavaScript so the IPC flow is easy to follow.

## Run
Extract the whole archive. Open the folder containing package.json. For a quick browser preview open index.html. For Electron use Node.js 24 and npm with internet access.

    npm ci
    npm test
    npm run smoke
    npm start

The first launch may download Electron. In Windows PowerShell use npm.cmd if script execution is restricted.

## Try it
Connect, read version (1.4.2), ping (PONG), simulate unplug. Check that the firmware clears and commands become unavailable. Reconnect and read again.

## Follow a click
ui.js calls the narrow bridge in preload.cjs. main.cjs checks the caller and command and calls the simulator in device.js. The result goes back to ui.js for display. The browser preview uses device.js directly and bypasses IPC.
`npm test` runs simulator unit tests. `npm run smoke` launches Electron and checks the simulator walkthrough through UI clicks, the preload bridge and main process; it exits with a nonzero status on failure or timeout. It requires a working desktop session. Neither test accesses physical hardware. Physical port discovery, packaging and signed builds are not implemented or verified.

## Next Codex task
Add read-only serial port discovery via serialport in the Electron main process. Expose listPorts through preload. Add a refresh button and separate physical ports from the simulator. Show empty and failure states. Never open ports or send bytes. Mock discovery in tests, preserve the preview and run npm test. Document what was tested on actual hardware.
