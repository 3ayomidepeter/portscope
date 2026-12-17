# PortScope | Product requirements

## Purpose

A developer connecting a sensor to a Windows laptop needs to see which serial ports the OS reports and distinguish device discovery from a working communication session. A developer without a sensor should be able to rehearse the workflow using SIM-01.

## First release scope

The first milestone combines a working simulated session with read-only discovery. Windows is the first verification platform. macOS and Ubuntu are later packaging targets. No account, network service, firmware installation or background updater is required.

## Acceptance walkthrough

| Action | Expected outcome |
| --- | --- |
| Launch | SIM-01 is offline. Firmware is blank or a dash. Only Connect is available among session actions. |
| Connect | Status becomes Connected. Disconnect, Read version, Ping and Simulate unplug become available. |
| Read version and Ping | Show 1.4.2 and log PONG with a timestamp. |
| Simulate unplug | Show Connection lost, clear firmware, disable device commands and offer Reconnect. |
| Reconnect | Version stays blank until another read. One click generates one response. |
| Clear log | Entries disappear without changing the session. |
| Refresh physical ports | Show OS paths and available metadata separately from SIM-01. Leave the simulated session untouched. |
| No physical ports | Show an empty state and Refresh. Never invent COM ports. |
| Discovery failure | Show a retryable error distinct from an empty result. Keep SIM-01 usable. |

## Interface

Preserve the blue waveform, pale background, strong primary action and dark session log from the starter. Group physical ports in a separate panel. Show the last successful refresh time and mark cached data stale on failure. Support keyboard navigation, visible focus and readable status text at 640 × 540 and maximized window sizes. Allow scrolling at small sizes.

## Evidence for a demo

Record OS, app version, test method and observed outcome. Capture a simulated drop and recovery. When hardware is available, compare the port list before and after attaching a known adapter and refreshing. Redact identifiers before sharing. Discovery alone does not establish that a port can be opened or that USB control transfers work.

## Later milestones

Add a fixture-backed serial session, evaluate a separate USB interface with the hardware engineer, then package and test on clean machines. Track installer signing, application updates and firmware authenticity as separate deliverables. ReleaseDock will be a separate project.
