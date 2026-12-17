---
name: cli-workflow
description: Use the `fa` CLI (@flightassistant/cli) alongside FlightAssistant MCP tools for batch .ulg uploads, severity-filtered reports, CSV topic exports, and severity-based CI gates.
---

# FlightAssistant CLI (`fa`) + MCP Workflow

Combine the `fa` CLI (fast shell/batch/CI operations) with FlightAssistant MCP tools (interactive forensics & visual plot inspection):

## When to Use `fa` CLI
1. **Batch upload & triage multiple logs**:
   ```bash
   fa analyze logs/*.ulg --min-severity high --summary --json
   ```
2. **Filter huge reports by severity or subsystem**:
   ```bash
   fa report <flight_id> --min-severity high --aspect estimator,vibration
   fa findings <flight_id> -s high+ --limit 10
   ```
   *(Prefer `--min-severity high` or `-s high+` over `-s high`, since `-s high` excludes `critical` findings.)*
3. **Export telemetry to CSV for local Python/pandas analysis**:
   ```bash
   fa topic <flight_id> vehicle_local_position_0 --fields x,y,z,vz --start 20 --end 45 --csv -o pos.csv
   ```
4. **Run CI regression gates**:
   ```bash
   fa analyze flight.ulg --fail-on high --md -o report.md   # exits 3 on breach
   ```

## When to Use MCP Tools
- Use MCP when you need interactive multi-step forensics (`failure_timeline`, `correlate_events`, `window_inspector`, `signal_anomaly_scan`, `static_parameter_search`) or `plot` (which returns the PNG image directly into your context so you can visually inspect oscillations, saturation, or EKF innovations).
- `fa` and `@flightassistant/mcp` share `~/.flightassistant/config.json`, so `fa login` authenticates both.
