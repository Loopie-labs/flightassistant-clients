# Changelog

## 1.9.0

- Failing CI gates in `fa analyze` now emit `investigate_url`, a 1-click Web Chat deep-link prefilled with the failing gate reasons, top active finding focus, coverage gaps, and baseline regressions (nothing is sent automatically). Passing runs emit no link.
- Added `--sarif <file.sarif>` to `fa analyze` to emit gate-aware SARIF 2.1.0 for GitHub Code Scanning and audit archives. Only findings and coverage gaps that actually triggered a failing gate rule are emitted as `error`; non-gating findings are emitted as `note` (never spamming passing PRs). Includes `analyzer_version`, local input `.ulg` SHA-256 (`input_sha256`), `partialFingerprints`, and `investigate_url` when failing.

## 1.8.0

- `fa verify <file.ulg|flight_id> --verdict-flight <id>` checks whether a later flight still shows the problem recorded on an earlier one. It exits 0 only when the answer is `fixed`, and 3 when it is `still_there`, `change_not_made` or `not_tested`.
- `--vehicle <name>` for `fa analyze` and `fa verify` names the vehicle when the log does not, as with simulators. Flights can only be verified against each other when both are of the same vehicle. The board's own id in the log wins.
- `--require-checks <names>` exits 3 when an area you name was not evaluated, for example `--require-checks control,vibration`. When the report has no such area, the message lists the names it has.
- Fixed: `fa compare`, `--compare-with` and `fa verify` wait, up to `--timeout`, while the server loads an older flight again. Before, comparing with a baseline from days ago could stop with `flight_not_ready`.

## 1.7.2

- Flight comparisons show what the later flight could not test, with the reason, on a line of its own. Before, these were left out, so an earlier problem could drop from view without having been fixed.

## 1.7.1

- Flight comparisons count findings the way the report does. `info` and `low` items are counted apart, as notes. Before, a flight with 0 findings could show findings "in both".
- Cross-subsystem synthesis no longer doubles the area in a name (`estimator.estimator.…`).

## 1.7.0

- `fa companion` and `fa analyze --companion` now upload every topic of the bag except camera, lidar and other bulk ones, smallest first, up to 100 MB. Before, only the topics that the fixed checks read were kept, so a planner's state or a custom message was lost. Use `--inspect` to see what would be kept, and `--topics` to upload only the ones you name.

## 1.6.0

- Removed `fa feedback`: the API no longer has finding ratings. Accept or reject a verdict on the flight page in the web app instead.

## 1.5.0

- The API client, login and log checks now come from `@flightassistant/client`. Commands and output are unchanged.

## 1.4.0

### New
- **Expiring waivers:** `--ignore "<glob>;expires=YYYY-MM-DD;issue=#12"` and `--waivers-file <path>`. Expired waivers stop applying and are reported.
- **Pinned baselines:** `--compare-with tag:<name>`, `--baseline-file <path>` and `--promote-baseline <name>`, which pins the flight when the gate passes.

### Removed
- The 0-100 flight score and vehicle health score. Use the verdict, vehicle status and finding counts.

## 1.3.0

### New
- **Zero-dependency companion prep & upload (`fa companion` / `fa analyze --companion`):**
  - `fa companion prepare <bag.mcap|bag.db3|log.jsonl> [--inspect] [-o slim.mcap] [--topics a,b] [--json]` inspects and locally strips camera images, point clouds, LiDAR scans, and VOXL image streams from `.mcap` (uncompressed or zstd-compressed, indexed or unindexed) before anything touches the network.
  - `fa companion attach <flight_id> <bag.mcap|bag.db3|log.jsonl>` and `fa analyze <flight.ulg> --companion <bag.mcap|bag.db3|log.jsonl>` attach the stripped companion bag automatically for PX4 + autonomy boundary diagnosis.
- **CI gate & baseline regression flags (`fa analyze`, `fa report`, `fa findings`):**
  - `--fail-if "<rules>"` (e.g. `"critical>=1, high>=3"`), `--ignore <glob,...>`, `--fail-on-not-evaluated`, `--eval-out <eval.json>`, and `--compare-with <flight_id|latest>`.
- **Scheduled fleet drift digests (`fa fleet`):**
  - `fa fleet --format slack|discord|ci|markdown|json [--min-level all|watch|alert]` and `fa fleet --webhook <url> [--webhook-secret <secret>] [--notify-on always|watch|alert]`.
- **Account status client (`GET /v1/account`):** exposes plan tier, configurable daily/monthly/rate/size limits, and current usage.

### Removed
- `fa extract` and `fa gate` (superseded by `fa companion prepare`/`attach` and `fa analyze --fail-if`).

## 1.2.0

### New
- `fa params <flight_id> --search "<question>"` finds the PX4 parameters behind a plain-English question ("what happens when the RC signal is lost"), with this flight's value, the default, and what the value means, plus the list of choices for the top match.
- `fa plots <flight_id> --out-dir <dir>` saves several plots as PNG files in one go (all recipes, or `--recipe a,b`), skipping any recipe the log can't draw. `--md` prints a table of the saved files.
- `fa fleet --fail-on watch|alert` exits `3` when a vehicle or alert is at or above that level, for nightly checks. `fa fleet` now prints a table of vehicles and each alert's next step; `--md` gives a summary for a GitHub issue.
- `fa watch <folder>` uploads each new `.ulg` once it has finished copying, prints one line per flight, and remembers what it uploaded. `--skip-existing`, `--recursive`, `--label`, `--interval`, `--once`, `--fail-on`.

## 1.1.0

### New
- `fa demo` analyzes a public sample PX4 flight (an IMU fault that ends in a failsafe), so you can see a report before uploading your own log.
- First use signs you in automatically: if no API key is set and the shell is interactive, `fa analyze` (and every other API command) opens the browser sign-in and then carries on. In CI it prints how to set `FLIGHTASSISTANT_API_KEY`.
- New commands that work on uploaded flights (the same analysis the MCP server offers):
  - `fa timeline <flight_id>`: failure timeline with the failsafe trigger, PX4 reason flags, and the events before and after it.
  - `fa phases <flight_id>`: flight phases by mode, with armed, in-air, and failsafe state.
  - `fa events <flight_id>`: decoded PX4 events, console messages, and flag changes in one time-ordered list (`--level`, `--start`, `--end`, `--no-flags`).
  - `fa query <flight_id> "<SQL>"`: read-only SQL over the flight's telemetry (`--max-rows`, `--csv`, `--json`).
  - `fa compare <flight_a> <flight_b>`: findings fixed, new, and still present, metric changes, and parameter differences (`--md`, `--fail-on`, `--include-calibration`).
- `fa analyze <folder>` uploads every `.ulg` in a folder (`--recursive` for subfolders) and ends with a summary table, one row per flight. In Markdown the table comes first, ready for a PR comment.

### Fixed
- `fa extract` and `fa gate` print one plain error line instead of a Python traceback (set `FLIGHTASSISTANT_DEBUG=1` for the traceback), and say which Python package is missing when dependencies are not installed.
- Vehicle-side findings (for example `vehicle.allocator_saturation_sustained`) printed `None` or `undefined` as their text; they now show their title.
- The local SITL gate now lists vehicle health (sensors, estimator, power) as "not checked", so a PASS is no longer read as a healthy vehicle. Use `fa analyze` for full vehicle diagnostics.
- The hint shown when `fa extract`/`fa gate` run outside a source checkout pointed to a container image that is not published; it now suggests `fa analyze`.
