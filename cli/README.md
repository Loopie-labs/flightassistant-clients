# FlightAssistant CLI (`fa`)

Upload PX4 `.ulg` flight logs, inspect severity-filtered diagnostic reports, share links, inspect telemetry topics, and gate CI pipelines on severity straight from your terminal.

* **Zero runtime dependencies** (Node.js >= 20 built-ins only)
* **Shared authentication** with [`@flightassistant/mcp`](../mcp-server/README.md) (`~/.flightassistant/config.json`)
* **Built for large flight logs** — filter by severity, subsystem/aspect, section, summary, or top *N* findings

---

## Install

```bash
# npm (global install — gives you `fa` and `flightassistant`)
npm install -g @flightassistant/cli

# Or run one-off without installing globally
npx @flightassistant/cli analyze flight.ulg

# Homebrew (once published to the Loopie Labs tap)
brew install loopie-labs/tap/fa
```

---

## Quick Start

```bash
# 1. See a report on a sample crash flight (opens your browser to sign in the first time)
fa demo

# 2. Upload your own log, or a whole folder of logs (signs you in first if needed)
fa analyze ~/logs/flight_42.ulg
fa analyze ~/logs --recursive --fail-on high

# 3. Focus only on critical & high findings
fa analyze ~/logs/flight_42.ulg --min-severity high

# 4. Dig into an uploaded flight
fa timeline <flight_id>                  # what happened, in order
fa events <flight_id> --level warning    # PX4 events, console messages, flag changes
fa compare <before_id> <after_id>        # did the fix work?
fa share <flight_id> --expires 14
```

`fa` is a thin client: logs are uploaded to FlightAssistant and analyzed on the server, so
there is nothing else to install. In CI, set `FLIGHTASSISTANT_API_KEY` instead of signing in.

---

## Filtering Large Flight Reports

Complex logs can emit dozens of medium/low findings alongside critical failures. Use report filters on `analyze`, `report`, and `findings` to cut straight to what matters:

| Flag | Example | Behavior |
| --- | --- | --- |
| `-s`, `--severity <list>` | `-s critical,high` / `-s high+` | Filter to specific severities (`critical`, `high`, `medium`, `low`, `info`, `all`). Trailing `+` expands upward (`high+` = `critical,high`). |
| `--min-severity <level>` | `--min-severity medium` | Show everything at or above `critical \| high \| medium \| low \| info`. |
| `--aspect <list>` | `--aspect estimator,vibration` | Match finding `aspect`, `id` prefix, or boundary `analyzer` (e.g. `offboard`, `crash`, `vio`). |
| `--section <list>` | `--section summary,findings,actions` | Render only selected sections (`summary,findings,boundary,actions,coverage,observations,limitations`). |
| `--summary`, `--compact` | `fa report <id> --summary` | Executive view: verdict, severity counts, boundary verdict, top 3 findings, coverage gaps. |
| `--full`, `--verbose` | `fa report <id> --full` | Uncapped findings with IDs, confidence, evidence, info observations, rosout context, and limitations. |
| `--all` / `--limit <n>` | `--limit 5` | Override the default 10-finding cap in human output (`--limit` also caps `--json`). |
| `--observations` | `--observations` | Include info-level observations. |
| `--evidence` | `--evidence` | Print supporting topic/timestamp evidence under each finding. |
| `--md`, `--markdown` | `--md -o report.md` | Render GitHub-flavored Markdown (great for PR comments & `$GITHUB_STEP_SUMMARY`). |
| `--json` | `--min-severity high --json` | Emit unmodified `FlightReport` JSON, or filtered JSON when severity/aspect/limit flags are set. |

> **Safety guard:** Running `--severity high` (exact match) hides `critical` findings, so `fa` prints a warning whenever any `critical` findings were excluded. Prefer `--min-severity high` or `-s high+` when triaging incidents.

---

## CI / GitHub Actions Integration

Use `--fail-on <critical|high|medium|low|none>` to turn `fa analyze` or `fa report` into a regression gate (checks both main findings and autonomy/PX4 boundary findings):

```yaml
- name: Analyze SITL flight log
  env:
    FLIGHTASSISTANT_API_KEY: ${{ secrets.FLIGHTASSISTANT_API_KEY }}
  run: |
    npx @flightassistant/cli analyze artifacts/test_flight.ulg \
      --label "PR #${{ github.event.pull_request.number }} (${GITHUB_SHA::7})" \
      --min-severity medium \
      --fail-on high \
      --md \
      --out "$GITHUB_STEP_SUMMARY"
```

### Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success (and `--fail-on` threshold was not exceeded) |
| `1` | Runtime, API, authentication, or ULog validation error (with several files: at least one failed) |
| `2` | Invalid CLI arguments or missing `--yes` confirmation |
| `3` | `--fail-on` threshold exceeded (finding severity, or `fa fleet` watch/alert) |

---

## Command Reference

### Auth & Config
- `fa login [--api-key <key>] [--no-verify]` — Browser loopback login or non-interactive API key login
- `fa logout` — Remove saved credentials from `~/.flightassistant/config.json`
- `fa whoami [--json]` — Show active credential source, masked key, and URLs

### Getting Started
- `fa demo` — Analyze a public sample PX4 crash flight (signs you in first if needed)

### Flights & Reports
- `fa analyze <file.ulg|folder|https://...> [more...] [options]` (alias `upload`) — Upload one or more `.ulg` files, every `.ulg` in a folder (`--recursive` for subfolders), or import URLs / PX4 Flight Review links; poll until ready and render reports, with a summary table when there are several flights (`--label`, `--vehicle`, `--no-wait`, `--open`, `--share`, `--expires`, `--fail-on`, `--require-checks`)
- `fa report <flight_id> [options]` — Inspect flight report with severity/aspect/section filters
- `fa findings <flight_id> [options]` — Print only ranked findings (and boundary findings)
- `fa digest <flight_id> [--format markdown|ci|slack|discord|json] [--max-findings 1..10]` — Generate post-flight triage digest
- `fa flights [--limit <n>] [--status <status>] [--json]` (alias `ls`) — List flights
- `fa status <flight_id> [--watch] [--timeout <sec>] [--json]` — Inspect or watch processing status
- `fa verify <file.ulg|flight_id> --verdict-flight <id> [--verdict-id <id>] [--vehicle <name>]` — Check whether a later flight still shows the problem recorded on an earlier one. Exits 0 for `fixed`, 3 for `still_there`, `change_not_made` or `not_tested`. Both flights must be of the same vehicle; simulator logs do not say which, so upload both with the same `--vehicle`
- `fa rename <flight_id> <label>` — Rename a flight label
- `fa delete <flight_id> [--yes]` — Delete a flight
- `fa open <flight_id>` — Open flight in browser
- `fa share <flight_id> [--expires <days|never>]` / `fa share list <flight_id>` / `fa share revoke <flight_id> <token>` — Manage public share links
- `fa watch <folder> [--interval <sec>] [--recursive] [--skip-existing] [--label <text>] [--once] [--fail-on <level>]` — Upload each new `.ulg` once it has finished copying (for example from an SD card on a field day) and print one line per flight. Uploaded files are remembered, so a restart doesn't send them again. `--once` uploads what is there and exits, for scripts and CI.

### Investigate a Flight
- `fa timeline <flight_id>` — Failure timeline: failsafe trigger, PX4 reason flags, and the errors, mode changes, and dropouts around it (order, not root cause)
- `fa phases <flight_id>` — Flight phases by mode, with armed, in-air, and failsafe state
- `fa events <flight_id> [--level debug|info|warning|error] [--start s] [--end s] [--no-flags]` — Decoded PX4 events, console messages, and status/failsafe flag changes, sorted by time
- `fa query <flight_id> "<SQL>" [--max-rows n] [--csv|--json]` — Read-only DuckDB SQL over the flight's topics (each view has `t_rel_s`)
- `fa compare <flight_a> <flight_b> [--md] [--fail-on <level>] [--include-calibration] [--all]` — Findings fixed / new / still present, metric deltas, and parameter differences


### Telemetry, Tuning & Fleet
- `fa topics <flight_id> [--search <q>] [--fields]` — List logged ULog topics
- `fa topic <flight_id> <topic> [--fields a,b] [--start s] [--end s] [--max-points n] [--csv|--json] [-o file]` — Dump downsampled topic telemetry
- `fa plots --list-recipes` / `fa plots <flight_id> (--recipe <id> | --topic <t> --fields a,b) [-o plot.png]` — Render & download PNG plots
- `fa plots <flight_id> --out-dir <dir> [--recipe a,b|all] [--md]` — Save several plots as PNG files (all recipes by default); recipes a log can't draw are skipped
- `fa params <flight_id>` — Run PX4 parameter intelligence check
- `fa params <flight_id> --search "<question>" [--limit n]` — Find the PX4 parameters behind a plain-English question, with this flight's value, the default, and what the value means
- `fa tuning <flight_id>` — Run PID & gyro notch tuning advisor
- `fa vehicles` / `fa vehicle <vehicle_id> [--health | --trends]` / `fa fleet` — Vehicle & fleet health
- `fa fleet --fail-on <watch|alert> [--md]` — Nightly fleet check: exits `3` when any vehicle or alert is at or above the level (`watch` includes `alert`); `--md` gives a summary for a GitHub issue
- `fa completion <bash|zsh|fish>` — Print shell completion script

---

## Environment Variables

- `FLIGHTASSISTANT_API_KEY` — Personal API key (`fi_...`), overrides saved config
- `FLIGHTASSISTANT_API_URL` — Override API base URL (default `https://api.flightassistant.app/v1`)
- `FLIGHTASSISTANT_APP_URL` — Override web dashboard URL (default `https://flightassistant.app`)
- `FLIGHTASSISTANT_CONFIG_DIR` — Override `~/.flightassistant` config directory
- `FLIGHTASSISTANT_NO_UPDATE_CHECK=1` — Disable 24h background npm version check
- `FLIGHTASSISTANT_SAMPLE_LOG_URL` — Override the log used by `fa demo`
- `NO_COLOR` — Disable ANSI terminal colors
