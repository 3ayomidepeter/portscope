# PortScope
AI-assisted Electron portfolio prototype with a simulated serial device and read-only serial port discovery. Discovery does not open ports or communicate with hardware. No firmware writes, installer or signing. Uses plain JavaScript so the IPC flow is easy to follow.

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
ui.js calls the narrow bridge in preload.cjs. main.cjs checks the caller and command and calls the simulator in device.js. The result goes back to ui.js for display. The browser preview uses device.js directly and bypasses IPC; physical discovery is unavailable there.

Refresh Devices invokes listPorts through preload. Main validates the requesting frame and arguments, then the separate serial-discovery.cjs service lazily loads serialport and calls its list method. It returns only the path and available manufacturer, vendor ID, product ID and friendly name, deduplicated by path. Missing fields are omitted. Names and paths are rendered as text. A failed refresh keeps prior results marked stale; retry with Refresh Devices. Serialport uses native bindings; `npm ci` installs its platform-appropriate binding. A missing or incompatible binding produces a retryable discovery error without disabling the simulator. Metadata availability varies by operating system and driver.

`npm test` runs simulator and mocked discovery tests. `npm run smoke` launches Electron and checks the simulator walkthrough and a real discovery attempt through UI clicks, preload and main; it exits nonzero on assertion failure or timeout. Discovery errors are an expected, retryable outcome of the smoke check, not proof that native discovery works. It requires a working desktop session. No test opens a physical port. Packaging and signed builds have not been implemented or verified.

## Verify discovery on Windows
Run `npm start`, select Refresh Devices, and compare the reported COM paths with Windows Device Manager under **Ports (COM & LPT)**. Refresh before and after attaching a known serial adapter and compare the changes. Device Manager may group devices differently and metadata can be missing. Redact identifiers before sharing evidence. Discovery does not establish that a port can be opened or that USB control transfers work. Hardware attachment has not been verified as part of this implementation; macOS and Linux are also unverified.
