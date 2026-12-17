---
name: flight-triage
description: Step-by-step PX4 .ulg crash and incident triage using deterministic FlightAssistant MCP tools. Use when the user asks to analyze a flight log, investigate a crash, or explain a failsafe.
---

# PX4 Flight Triage

When investigating a PX4 `.ulg` flight log or `flight_id`, follow this deterministic workflow:

1. **Obtain the report**:
   - Local `.ulg` path: call `analyze_local_log` (validates ULog magic header, <= 512 MB, uploads, and waits for processing). For batch folders of logs, you can run `fa analyze logs/*.ulg --min-severity high --json`.
   - Existing flight: call `get_flight_report` (or `list_flights` first if no ID was given; or `fa report <flight_id> -s high+` in terminal for large reports).
2. **Establish the timeline**:
   - Call `failure_timeline` and `flight_phases` to get exact flight-relative timestamps (`t_rel_s`) for arming, takeoff, mode transitions, failsafes, and failures.
3. **Inspect the incident window**:
   - Around the earliest high-severity event, call `correlate_events` and `window_inspector` (selecting relevant subsystems such as `vehicle_status`, `estimator`, `propulsion`, `electrical`, `vibration`, `gps`).
4. **Audit parameters**:
   - Call `param_intelligence` to check for modified failsafe, estimator, or motor parameters relative to airframe defaults.
5. **Render supporting evidence**:
   - Call `plot` using a recipe from `list_plot_recipes` or specific topic fields to visualize the primary finding.

## Evidence Rules
- Never report a subsystem in `coverage.not_logged` or `coverage.incomplete` as healthy — explicitly state it was **not evaluated**.
- Never call Return-to-Launch (RTL) a failsafe unless PX4 explicitly asserted a failsafe finding.
- Cite exact finding titles and timestamps in seconds (`t_rel_s`).
