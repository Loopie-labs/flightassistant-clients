/**
 * CLI argument parser and help text definitions for @flightassistant/cli (`fa`).
 */

import {
  parseAspectFilter,
  parseFailIf,
  parseFailOnSeverity,
  parseIgnorePatterns,
  parseMinSeverity,
  parseSectionFilter,
  parseSeverityFilter,
  type ReportFilterOptions,
} from "./report-filter.js";
import type { OutputFormat, ReportMode } from "./report-format.js";
import { PACKAGE_VERSION } from "./version.js";

export type RawFormat = "human" | "json" | "markdown" | "ci" | "slack" | "discord";

export interface ParsedCliArgs {
  command: string;
  positional: string[];
  help: boolean;
  version: boolean;
  json: boolean;
  markdown: boolean;
  csv: boolean;
  rawFormat?: RawFormat;
  outputFormat: OutputFormat;
  reportMode: ReportMode;
  quiet: boolean;
  noColor: boolean;
  noWait: boolean;
  noVerify: boolean;
  open: boolean;
  share: boolean;
  watch: boolean;
  yes: boolean;
  all: boolean;
  observations: boolean;
  evidence: boolean;
  health: boolean;
  trends: boolean;
  listRecipes: boolean;
  showFields: boolean;
  recursive: boolean;
  noFlags: boolean;
  includeCalibration: boolean;
  level?: "debug" | "info" | "warning" | "error";
  maxRows?: number;
  apiKey?: string;
  apiUrl?: string;
  appUrl?: string;
  label?: string;
  filename?: string;
  out?: string;
  status?: string;
  search?: string;
  recipe?: string;
  topic?: string;
  fields?: string[];
  title?: string;
  failOn?: string;
  failIf?: string;
  ignore: string[];
  waiversFile?: string;
  failOnNotEvaluated: boolean;
  requireChecks: string[];
  evalOut?: string;
  sarif?: string;
  vehicle?: string;
  verdictFlight?: string;
  verdictId?: string;
  compareWith?: string;
  baselineFile?: string;
  promoteBaseline?: string;
  outDir?: string;
  intervalS?: number;
  once: boolean;
  skipExisting: boolean;
  expiresDays?: number | null;
  timeoutS: number;
  limit?: number;
  maxPoints?: number;
  maxFindings?: number;
  startS?: number;
  endS?: number;
  sections?: Set<string>;
  filterOptions: ReportFilterOptions;
  bag?: string;
  companion?: string;
  inspect: boolean;
  topics?: string[];
  minLevel?: "all" | "watch" | "alert";
  webhook?: string;
  webhookSecret?: string;
  notifyOn?: "always" | "watch" | "alert";
}

const VALID_RAW_FORMATS = new Set<RawFormat>([
  "human",
  "json",
  "markdown",
  "ci",
  "slack",
  "discord",
]);

function parsePositiveInt(raw: string, flag: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new Error(`Invalid ${flag} value '${raw}': must be an integer ${range}.`);
  }
  return n;
}

function parseFiniteNumber(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid ${flag} value '${raw}': must be a finite number.`);
  }
  return n;
}

function parseExpires(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "never" || cleaned === "none" || cleaned === "null") {
    return null;
  }
  return parsePositiveInt(raw, "--expires", 1, 365);
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positional: string[] = [];

  let help = false;
  let version = false;
  let json = false;
  let markdown = false;
  let csv = false;
  let rawFormat: RawFormat | undefined;
  let reportMode: ReportMode = "default";
  let quiet = false;
  let noColor = false;
  let noWait = false;
  let noVerify = false;
  let open = false;
  let share = false;
  let watch = false;
  let yes = false;
  let all = false;
  let observations = false;
  let evidence = false;
  let health = false;
  let trends = false;
  let listRecipes = false;
  let showFields = false;
  let requireSync = false;
  let failOnNotEvaluated = false;
  const requireChecks: string[] = [];
  let recursive = false;
  let noFlags = false;
  let includeCalibration = false;
  let level: ParsedCliArgs["level"];
  let maxRows: number | undefined;

  let apiKey: string | undefined;
  let apiUrl: string | undefined;
  let appUrl: string | undefined;
  let label: string | undefined;
  let filename: string | undefined;
  let out: string | undefined;
  let status: string | undefined;
  let search: string | undefined;
  let recipe: string | undefined;
  let topic: string | undefined;
  let fields: string[] | undefined;
  let title: string | undefined;
  let failOn: string | undefined;
  let failIf: string | undefined;
  const ignore: string[] = [];
  let waiversFile: string | undefined;
  let evalOut: string | undefined;
  let sarif: string | undefined;
  let vehicle: string | undefined;
  let verdictFlight: string | undefined;
  let verdictId: string | undefined;
  let compareWith: string | undefined;
  let baselineFile: string | undefined;
  let promoteBaseline: string | undefined;
  let outDir: string | undefined;
  let intervalS: number | undefined;
  let once = false;
  let skipExisting = false;
  let expiresDays: number | null | undefined;
  let timeoutS = 180;
  let limit: number | undefined;
  let maxPoints: number | undefined;
  let maxFindings: number | undefined;
  let startS: number | undefined;
  let endS: number | undefined;
  let sections: Set<string> | undefined;

  let bag: string | undefined;
  let companion: string | undefined;
  let inspect = false;
  let topics: string[] | undefined;
  let minLevel: "all" | "watch" | "alert" | undefined;
  let webhook: string | undefined;
  let webhookSecret: string | undefined;
  let notifyOn: "always" | "watch" | "alert" | undefined;

  const filterOptions: ReportFilterOptions = {};

  const valueHandlers: Record<string, (val: string) => void> = {
    "--api-key": (v) => { apiKey = v; },
    "--api-url": (v) => { apiUrl = v; },
    "--app-url": (v) => { appUrl = v; },
    "--label": (v) => { label = v; },
    "--filename": (v) => { filename = v; },
    "--out": (v) => { out = v; },
    "-o": (v) => { out = v; },
    "--status": (v) => { status = v; },
    "--search": (v) => { search = v; },
    "--recipe": (v) => { recipe = v; },
    "--topic": (v) => { topic = v; },
    "--fields": (v) => {
      if (v.trim()) {
        fields = v.split(",").map((s) => s.trim()).filter(Boolean);
        showFields = true;
      }
    },
    "--title": (v) => { title = v; },
    "--severity": (v) => {
      const parsed = parseSeverityFilter(v);
      filterOptions.severities = parsed.severities;
      filterOptions.exactHighWithoutCritical = parsed.exactHighWithoutCritical;
    },
    "-s": (v) => {
      const parsed = parseSeverityFilter(v);
      filterOptions.severities = parsed.severities;
      filterOptions.exactHighWithoutCritical = parsed.exactHighWithoutCritical;
    },
    "--min-severity": (v) => {
      filterOptions.minSeverityRank = parseMinSeverity(v);
    },
    "--aspect": (v) => {
      filterOptions.aspects = parseAspectFilter(v);
    },
    "--subsystem": (v) => {
      filterOptions.aspects = parseAspectFilter(v);
    },
    "--section": (v) => {
      sections = parseSectionFilter(v);
    },
    "--fail-on": (v) => {
      const norm = v.trim().toLowerCase();
      // `fa fleet` takes vehicle health levels; every other command takes finding severities.
      if (norm !== "watch" && norm !== "alert") parseFailOnSeverity(v);
      failOn = norm;
    },
    "--fail-if": (v) => {
      parseFailIf(v);
      failIf = v;
    },
    "--ignore": (v) => {
      ignore.push(...parseIgnorePatterns(v));
    },
    "--waivers-file": (v) => {
      waiversFile = v.trim();
    },
    "--eval-out": (v) => {
      evalOut = v;
    },
    "--sarif": (v) => {
      sarif = v;
    },
    "--vehicle": (v) => {
      vehicle = v.trim();
    },
    "--require-checks": (v) => {
      requireChecks.push(
        ...v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      );
    },
    "--verdict-flight": (v) => {
      verdictFlight = v.trim();
    },
    "--verdict-id": (v) => {
      verdictId = v.trim();
    },
    "--compare-with": (v) => {
      compareWith = v.trim();
    },
    "--baseline-file": (v) => {
      baselineFile = v.trim();
    },
    "--promote-baseline": (v) => {
      promoteBaseline = v.trim();
    },
    "--companion": (v) => {
      companion = v;
      bag = v;
    },
    "--topics": (v) => {
      if (v.trim()) {
        topics = v.split(",").map((s) => s.trim()).filter(Boolean);
      }
    },
    "--min-level": (v) => {
      const norm = v.trim().toLowerCase();
      if (norm !== "all" && norm !== "watch" && norm !== "alert") {
        throw new Error(`Invalid --min-level '${v}'. Valid values: all, watch, alert.`);
      }
      minLevel = norm;
    },
    "--webhook": (v) => {
      webhook = v.trim();
    },
    "--webhook-secret": (v) => {
      webhookSecret = v;
    },
    "--notify-on": (v) => {
      const norm = v.trim().toLowerCase();
      if (norm !== "always" && norm !== "watch" && norm !== "alert") {
        throw new Error(`Invalid --notify-on '${v}'. Valid values: always, watch, alert.`);
      }
      notifyOn = norm;
    },
    "--out-dir": (v) => { outDir = v; },
    "--interval": (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1 || n > 3600) {
        throw new Error("Invalid --interval value: use a number of seconds from 1 to 3600.");
      }
      intervalS = n;
    },
    "--expires": (v) => {
      expiresDays = parseExpires(v);
    },
    "--timeout": (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error("Invalid --timeout value: must be a positive number of seconds.");
      }
      timeoutS = n;
    },
    "--limit": (v) => {
      limit = parsePositiveInt(v, "--limit", 1, 1000);
      filterOptions.limit = limit;
    },
    "--max-points": (v) => {
      maxPoints = parsePositiveInt(v, "--max-points", 1, 10000);
    },
    "--max-findings": (v) => {
      maxFindings = parsePositiveInt(v, "--max-findings", 1, 10);
    },
    "--start": (v) => {
      startS = parseFiniteNumber(v, "--start");
    },
    "--end": (v) => {
      endS = parseFiniteNumber(v, "--end");
    },
    "--format": (v) => {
      const norm = v.trim().toLowerCase();
      const mapped = norm === "md" ? "markdown" : norm;
      if (!VALID_RAW_FORMATS.has(mapped as RawFormat)) {
        throw new Error(
          `Unknown --format '${v}'. Valid values: human, json, markdown (or ci, slack, discord for digest).`
        );
      }
      rawFormat = mapped as RawFormat;
      if (mapped === "json") json = true;
      if (mapped === "markdown") markdown = true;
    },
    "--bag": (v) => { bag = v; companion = v; },
    "--level": (v) => {
      const norm = v.trim().toLowerCase();
      if (norm !== "debug" && norm !== "info" && norm !== "warning" && norm !== "error") {
        throw new Error(`Invalid --level '${v}'. Valid values: debug, info, warning, error.`);
      }
      level = norm;
    },
    "--max-rows": (v) => {
      maxRows = parsePositiveInt(v, "--max-rows", 1, 5000);
    },
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--json") {
      json = true;
      rawFormat = "json";
    } else if (arg === "--md" || arg === "--markdown") {
      markdown = true;
      rawFormat = "markdown";
    } else if (arg === "--csv") {
      csv = true;
    } else if (arg === "--summary" || arg === "--compact") {
      reportMode = "summary";
    } else if (arg === "--full" || arg === "--verbose") {
      reportMode = "full";
      observations = true;
      evidence = true;
      all = true;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--observations") {
      observations = true;
      filterOptions.includeObservations = true;
    } else if (arg === "--evidence") {
      evidence = true;
    } else if (arg === "-q" || arg === "--quiet") {
      quiet = true;
    } else if (arg === "--no-color") {
      noColor = true;
    } else if (arg === "--no-wait") {
      noWait = true;
    } else if (arg === "--no-verify") {
      noVerify = true;
    } else if (arg === "--open") {
      open = true;
    } else if (arg === "--share") {
      share = true;
    } else if (arg === "--watch" || arg === "-w") {
      watch = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--health") {
      health = true;
    } else if (arg === "--trends") {
      trends = true;
    } else if (arg === "--list-recipes") {
      listRecipes = true;
    } else if (arg === "--recursive" || arg === "-r") {
      recursive = true;
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--skip-existing") {
      skipExisting = true;
    } else if (arg === "--no-flags") {
      noFlags = true;
    } else if (arg === "--include-calibration") {
      includeCalibration = true;
    } else if (arg === "--fail-on-not-evaluated") {
      failOnNotEvaluated = true;
    } else if (arg === "--inspect") {
      inspect = true;
    } else if (arg === "--fields" && (i + 1 >= argv.length || argv[i + 1].startsWith("-"))) {
      // Allow `fa topics <id> --fields` as a boolean flag, while `--fields a,b` passes a value.
      showFields = true;
    } else if (arg in valueHandlers) {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag ${arg} requires a value. Run with --help to see usage.`);
      }
      valueHandlers[arg](argv[++i]);
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      const key = arg.slice(0, eq);
      const val = arg.slice(eq + 1);
      if (key in valueHandlers) {
        valueHandlers[key](val);
      } else {
        throw new Error(`Unknown flag: ${arg}. Run with --help to see usage.`);
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}. Run with --help to see usage.`);
    } else {
      positional.push(arg);
    }
  }

  const command = positional[0] ?? "";
  const outputFormat: OutputFormat = json
    ? "json"
    : markdown
    ? "markdown"
    : "human";

  return {
    command,
    positional: positional.slice(1),
    help,
    version,
    json,
    markdown,
    csv,
    rawFormat,
    outputFormat,
    reportMode,
    quiet,
    noColor,
    noWait,
    noVerify,
    open,
    share,
    watch,
    yes,
    all,
    observations,
    evidence,
    health,
    trends,
    listRecipes,
    showFields,
    recursive,
    noFlags,
    includeCalibration,
    level,
    maxRows,
    apiKey,
    apiUrl,
    appUrl,
    label,
    filename,
    out,
    status,
    search,
    recipe,
    topic,
    fields,
    title,
    failOn,
    failIf,
    ignore,
    waiversFile,
    failOnNotEvaluated,
    requireChecks,
    evalOut,
    sarif,
    vehicle,
    verdictFlight,
    verdictId,
    compareWith,
    baselineFile,
    promoteBaseline,
    outDir,
    intervalS,
    once,
    skipExisting,
    expiresDays,
    timeoutS,
    limit,
    maxPoints,
    maxFindings,
    startS,
    endS,
    sections,
    filterOptions,
    bag,
    companion,
    inspect,
    topics,
    minLevel,
    webhook,
    webhookSecret,
    notifyOn,
  };
}

export function globalUsageText(): string {
  return `FlightAssistant CLI (v${PACKAGE_VERSION}) — upload PX4 logs & diagnose flights from your terminal

Usage:
  fa <command> [options]

Getting Started:
  demo                      Analyze a sample PX4 crash flight (signs you in if needed)
  analyze <file.ulg>        Upload a flight and print the diagnosis

Authentication:
  login                     Authenticate via browser (or --api-key <key>)
  logout                    Remove saved local credentials
  whoami                    Show active account, API key source, and endpoints

Flights & Reports:
  analyze <file|dir|url...> Upload flights (or every .ulg in a folder) and print reports (alias: upload)
  report <flight_id>        Inspect report with severity, aspect, and section filters
  findings <flight_id>      Show only ranked findings (compact or filtered)
  digest <flight_id>        Generate post-flight triage digest (markdown, ci, slack, discord)
  flights                   List recent flights (alias: ls)
  status <flight_id>        Check or --watch flight processing status
  rename <flight_id> <lbl>  Rename a flight label
  delete <flight_id>        Delete a flight (--yes to confirm non-interactively)
  open <flight_id>          Open the flight in the FlightAssistant web dashboard
  share <flight_id>         Create, list, or revoke a public report link
  watch <folder>            Upload new .ulg files as they appear in a folder

Investigate a Flight:
  timeline <flight_id>      Failure timeline: what happened, in order
  phases <flight_id>        Flight phases: modes, armed, in air, failsafe
  events <flight_id>        Decoded PX4 events, console messages, and flag changes
  query <flight_id> <sql>   Read-only SQL over the flight's telemetry
  compare <id_a> <id_b>     Compare two flights: findings, metrics, parameters
  verify <file|id>          Verify whether a flight fixes a recorded verdict (--verdict-flight <id>)

Telemetry & Diagnostics:
  topics <flight_id>        List logged ULog topics (and fields with --fields)
  topic <flight_id> <name>  Dump downsampled topic rows as table, --csv, or --json
  plots <flight_id>         List plot recipes or save PNG plots (--out-dir for several)
  params <flight_id>        PX4 parameter check, or --search "<question>" in plain English
  tuning <flight_id>        Get PID & notch filter tuning advisor recommendations
  vehicles                  List vehicles auto-grouped by hardware ID
  vehicle <vehicle_id>      Inspect vehicle details, --health, or --trends
  fleet                     Fleet health, drift digests (--format slack|discord), and webhooks
  companion                 Strip bulk sensor channels from .mcap/.db3 locally or attach companion logs

Utilities:
  completion <shell>        Print shell completions (bash, zsh, fish)
  help [command]            Show help for a command

Common Examples:
  fa demo
  fa analyze flight.ulg --min-severity high
  fa analyze ./logs --recursive --fail-on high
  fa compare <before_id> <after_id> --md
  fa analyze flight.ulg --fail-on high --md -o report.md
  fa report <flight_id> -s critical,high --aspect estimator,vibration
  fa timeline <flight_id>
  fa query <flight_id> "SELECT max(t_rel_s) FROM vehicle_status"
  fa params <flight_id> --search "what happens when GPS is lost"
  fa plots <flight_id> --out-dir plots
  fa fleet --fail-on alert --md -o fleet.md
  fa watch ./logs --fail-on high

Exit Codes:
  0  Success (and --fail-on threshold not exceeded)
  1  Runtime, API, authentication, or ULog validation error
     (for analyze with several files: at least one file failed)
  2  Invalid CLI arguments or missing confirmation
  3  --fail-on threshold exceeded (finding severity, or fleet watch/alert)

Global Options:
  --api-key <key>           Personal API key (or set FLIGHTASSISTANT_API_KEY)
  --api-url <url>           API base URL (default: https://api.flightassistant.app/v1)
  --app-url <url>           Web app URL (default: https://flightassistant.app)
  --no-color                Disable ANSI colors (also respects NO_COLOR)
  -v, --version             Print version
  -h, --help                Show help (run 'fa <command> --help' for details)
`;
}

const REPORT_FILTER_HELP = `
Report Filtering & Formatting Options:
  -s, --severity <list>     Filter levels: critical, high, medium, low, info, all
                            Supports '+' shorthand: high+ (= critical,high), medium+
  --min-severity <level>    Minimum severity threshold: critical|high|medium|low|info
  --aspect <list>           Filter by subsystem/aspect (e.g. estimator,vibration,offboard)
  --section <list>          Sections: summary,findings,boundary,actions,coverage,observations,limitations
  --summary, --compact      Executive compact view (verdict, counts, top 3 findings)
  --full, --verbose         Show all findings, IDs, evidence, observations, and limitations
  --all                     Disable the default 10-finding cap in human output
  --limit <n>               Show at most <n> findings (also filters --json output)
  --observations            Include info-level observations
  --evidence                Include supporting evidence under each finding
  --md, --markdown          Format output as GitHub-flavored Markdown
  --json                    Emit JSON (filtered when severity/aspect/limit flags are used)
  -o, --out <file>          Write output to a file
  --fail-on <level>         Exit with code 3 if any finding >= critical|high|medium|low (or none)
  --fail-if <rules>         Count rules, e.g. 'critical>=1, high>=3'
  --ignore <globs>          Comma-separated finding IDs/titles (* globs, optional ;expires=YYYY-MM-DD;issue=#id)
  --waivers-file <path>     JSON file of ignore waivers (string[] or { pattern, expires?, issue?, reason? }[])
  --fail-on-not-evaluated   Exit 3 when coverage.not_logged or incomplete is non-empty
  --require-checks <globs>  Exit 3 when one of these areas was not evaluated (names: coverage in 'fa report --json')
  --eval-out <file.json>    Write machine-readable gate evaluation JSON (verdict, counts, reasons)`;

const COMMAND_HELP: Record<string, string> = {
  demo: `Usage: fa demo [report options]

Analyze a public sample PX4 flight (an IMU fault that ends in a failsafe) so you can see
a report without your own log. Signs you in through your browser first if needed.
Accepts the same report options as 'fa analyze'.`,

  timeline: `Usage: fa timeline <flight_id> [--json] [-o <file>]

Show the failure timeline of a ready flight: failsafe trigger, PX4 reason flags, and the
errors, mode changes, and dropouts before and after it. Shows order, not root cause.`,

  phases: `Usage: fa phases <flight_id> [--json] [-o <file>]

Split a ready flight into phases by flight mode, with armed, in-air, and failsafe state.`,

  events: `Usage: fa events <flight_id> [options]

Decode PX4 console messages, structured events, and status/failsafe flag changes into one
time-ordered list.

Options:
  --level <lvl>             Minimum message level: debug|info|warning|error
  --no-flags                Leave out flag/bitmask transitions
  --start <sec>             Window start (seconds from log start)
  --end <sec>               Window end (seconds from log start)
  --limit <n>               Show at most <n> rows (human output default: 100)
  --all                     Show every row
  --json                    Emit JSON
  -o, --out <file>          Write output to a file`,

  query: `Usage: fa query <flight_id> "<SQL>" [--max-rows <n>] [--csv | --json] [-o <file>]

Run a read-only DuckDB SELECT over the flight's topics. Each topic is a view named after
the topic (see 'fa topics <flight_id>'), with 't_rel_s' (seconds from log start) and
'timestamp' (microseconds).

Example:
  fa query <flight_id> "SELECT t_rel_s, nav_state FROM vehicle_status LIMIT 20"

Options:
  --max-rows <n>            Row cap, 1-5000 (default: 500)
  --csv                     Format output as CSV
  --json                    Emit JSON`,

  compare: `Usage: fa compare <flight_id_a> <flight_id_b> [options]

Compare flight B against baseline flight A: findings fixed, new, or still present,
metric changes, and parameter differences. Both flights must be ready.

Options:
  --include-calibration     Also diff calibration/counter parameters (ignored by default)
  --all                     List every changed parameter (default: first 15)
  --fail-on <level>         Exit 3 if B has a new finding >= critical|high|medium|low
  --md, --markdown          Markdown output for PR comments
  --json                    Emit JSON
  -o, --out <file>          Write output to a file`,

  login: `Usage: fa login [--api-key <key>] [--no-verify] [--app-url <url>]

Authenticate with FlightAssistant and save credentials to ~/.flightassistant/config.json.
Without --api-key, opens your browser for loopback authorization.
With --api-key, verifies the key against the API (unless --no-verify) and saves it.`,

  logout: `Usage: fa logout

Remove saved local credentials from ~/.flightassistant/config.json.`,

  whoami: `Usage: fa whoami [--json]

Show the active API key source (--api-key, environment variable, or config file),
saved account email, and configured API/Web URLs.`,

  analyze: `Usage: fa analyze <file.ulg|folder|https://...> [more...] [options]   (alias: upload)

Validate and upload one or more local .ulg logs (or import URLs / PX4 Flight Review links),
wait for deterministic processing, and render the reports. A folder uploads every .ulg in
it; with more than one flight, a summary table is printed at the end.
If you are not signed in, your browser opens to sign in first.

Upload Options:
  -r, --recursive           With a folder, also include .ulg files in subfolders
  --companion <bag>         Optional .mcap, .db3, or .jsonl companion log (bulk sensors stripped locally)
  --compare-with <id|latest|tag:k> Compare this flight against a baseline flight ID, 'latest', or pinned tag
  --baseline-file <path>    Path to pinned baselines JSON (default: .flightassistant/baselines.json)
  --promote-baseline <tag>  On passing CI gate, pin this flight ID under <tag> in --baseline-file
  --label <name>            Set display label on uploaded flight(s)
  --vehicle <name>          Vehicle of the uploaded log(s), when the log does not say (simulators)
  --sarif <file.sarif>      Write gate-aware SARIF 2.1.0 report for GitHub Code Scanning
  --filename <name>         Optional filename hint when importing from a URL
  --no-wait                 Print flight ID(s) immediately without waiting for analysis
  --timeout <sec>           Max seconds to wait per flight (default: 180)
  --open                    Open the web dashboard report when ready
  --share                   Create and print public share link(s)
  --expires <days|never>    Share expiry in days (1-365) or 'never' (with --share)
  -q, --quiet               Suppress upload/polling progress on stderr
${REPORT_FILTER_HELP}`,

  upload: `Alias for 'fa analyze'. Run 'fa analyze --help' for all options.`,


  report: `Usage: fa report <flight_id> [options]

Fetch and inspect the deterministic report for a ready flight.
${REPORT_FILTER_HELP}`,

  findings: `Usage: fa findings <flight_id> [options]

Print only the ranked findings (and boundary findings) for a flight.
${REPORT_FILTER_HELP}`,

  digest: `Usage: fa digest <flight_id> [--format markdown|ci|slack|discord|json] [--max-findings <1-10>] [-o <file>]

Generate a concise post-flight triage digest for PR comments, CI summaries, or chat.`,

  flights: `Usage: fa flights [--limit <n>] [--status <status>] [--json]   (alias: ls)

List your flights (status: awaiting_upload, processing, ready, failed).`,

  ls: `Alias for 'fa flights'. Run 'fa flights --help' for options.`,

  status: `Usage: fa status <flight_id> [--watch] [--timeout <sec>] [--json]

Inspect a flight's processing status, or poll with --watch until ready/failed.`,

  rename: `Usage: fa rename <flight_id> <label> [--json]

Rename a flight's display label.`,

  delete: `Usage: fa delete <flight_id> [--yes] [--json]

Permanently delete a flight. Requires --yes (-y) in non-interactive shells.`,

  open: `Usage: fa open <flight_id>

Print the flight's web URL and open it in your default browser.`,

  share: `Usage:
  fa share <flight_id> [--expires <days|never>] [--json]
  fa share list <flight_id> [--json]
  fa share revoke <flight_id> <token> [--json]

Create, list, or revoke unlisted public report links (GPS/location stripped).`,

  topics: `Usage: fa topics <flight_id> [--search <query>] [--fields] [--json]

List ULog topics logged in a flight. Pass --fields to display field names.`,

  topic: `Usage: fa topic <flight_id> <topic> [options]

Fetch downsampled topic samples as a table, --csv, or --json.

Options:
  --fields <a,b,c>          Comma-separated field names
  --start <sec>             Start time in seconds
  --end <sec>               End time in seconds
  --max-points <n>          Maximum rows to return (default server: 500)
  --csv                     Format output as CSV
  --json                    Format output as JSON
  -o, --out <file>          Write output to a file`,

  plots: `Usage: fa plots <flight_id> [options]

List plot recipes or generate a PNG plot.

Options:
  --list-recipes            List built-in plot recipe IDs
  --recipe <id>             Render a built-in plot recipe
  --topic <topic>           Topic to plot (use with --fields)
  --fields <a,b>            Up to 8 fields to plot from --topic
  --title <text>            Optional custom plot title
  -o, --out <file.png>      Download the rendered PNG to a local file
  --out-dir <dir>           Save several plots as PNG files (all recipes, or the --recipe list)
  --recipe <a,b,...|all>    With --out-dir: which recipes to save (default: all)
  --md                      With --out-dir: print a Markdown table of the saved files
  --json                    Emit JSON metadata

Examples:
  fa plots <flight_id> --recipe altitude --out altitude.png
  fa plots <flight_id> --out-dir plots
  fa plots <flight_id> --out-dir plots --recipe altitude,attitude`,

  params: `Usage: fa params <flight_id> [--search "<question>"] [--limit <n>] [--json] [-o <file>]

Run PX4 parameter intelligence checks on a ready flight, or search its parameters.

Options:
  --search <question>       Find the PX4 parameters behind a question, in plain English,
                            with this flight's value, the default, and what the value means
  --limit <n>               With --search: how many parameters to show (default 5, max 20)
  --json                    Emit JSON
  -o, --out <file>          Write output to a file

Examples:
  fa params <flight_id>
  fa params <flight_id> --search "what happens when the RC signal is lost"
  fa params <flight_id> --search COM_LOW_BAT_ACT`,

  tuning: `Usage: fa tuning <flight_id> [--json] [-o <file>]

Run PID & gyro notch filter tuning advisor on a ready flight.`,

  vehicles: `Usage: fa vehicles [--json]

List vehicles automatically grouped by flight controller hardware ID.`,

  vehicle: `Usage: fa vehicle <vehicle_id> [--health | --trends] [--limit <n>] [--json]

Inspect a vehicle's flight list, health baselines (--health), or component trends (--trends).`,

  fleet: `Usage: fa fleet [options]

Show fleet-wide vehicle health, open alerts, and peer outliers.

Options:
  --fail-on <level>         Exit 3 when any vehicle or alert is at or above this level:
                            watch (includes alert) or alert. For nightly CI checks.
  --format <fmt>            Output format: human, markdown, ci, slack, discord, json
  --min-level <lvl>         Filter digest alerts: all, watch, alert
  --webhook <https_url>     Deliver drift digest to a Slack/Discord/HTTPS webhook
  --webhook-secret <sec>    Optional HMAC secret for X-FlightAssistant-Signature
  --notify-on <lvl>         Only deliver webhook when: always, watch, alert (default: watch)
  --md                      Markdown (for a GitHub issue or job summary)
  --json                    Emit JSON
  -o, --out <file>          Write output to a file

Examples:
  fa fleet
  fa fleet --fail-on alert --md -o fleet.md
  fa fleet --format slack --webhook "$SLACK_WEBHOOK_URL" --notify-on watch`,

  companion: `Usage:
  fa companion prepare <bag.mcap|bag.db3|log.jsonl> [--inspect] [-o slim.mcap] [--topics a,b] [--json]
  fa companion attach <flight_id> <bag.mcap|bag.db3|log.jsonl> [--topics a,b] [--json]

Strip camera images, point clouds, and bulk sensors locally from companion bags
without uploading raw bags or installing heavy dependencies. Every other topic is
kept, smallest first, up to 100 MB. Use --topics to upload only the ones you name.

Examples:
  fa companion prepare flight.mcap --inspect
  fa companion prepare flight.mcap -o slim_companion.mcap
  fa companion attach <flight_id> flight.mcap`,

  watch: `Usage: fa watch <folder> [options]

Watch a folder and upload each new .ulg file once it has finished copying. Every flight is
analyzed and one line per flight is printed. Uploaded files are remembered, so restarting
the watcher does not upload them again. Press Ctrl+C to stop.

Options:
  --interval <sec>          How often to look for new files (default 10)
  -r, --recursive           Include subfolders
  --skip-existing           Ignore logs already in the folder; only upload new ones
  --label <text>            Label for each uploaded flight (the file name is added)
  --fail-on <level>         Exit 3 (with --once) when a flight has a finding at or above
                            critical|high|medium|low; while watching, flag it in the output
  --once                    Upload what is there now and exit (for scripts and CI)
  --no-wait                 Upload without waiting for each diagnosis
  --timeout <sec>           Max seconds to wait for each diagnosis (default 300)

Examples:
  fa watch /media/sdcard/log --recursive
  fa watch ./field-day --skip-existing --label "Field day"
  fa watch ./logs --once --fail-on high`,

  completion: `Usage: fa completion <bash|zsh|fish>

Print shell tab-completion script to stdout.`,
  verify: `Usage: fa verify <file.ulg|flight_id> --verdict-flight <earlier_flight_id> [options]

Check whether a later flight still shows the problem that was recorded on an earlier flight.
Both flights must be of the same vehicle. Simulator logs do not say which vehicle flew, so upload
both with the same --vehicle name ('fa analyze' takes it too).

"fixed" means the problem was not seen on this one flight. A problem that comes and goes needs more flights.

Options:
  --verdict-flight <id>     Earlier flight ID whose verdict is being verified (required)
  --verdict-id <id>         Specific verdict ID when that flight has several
  --vehicle <name>          Vehicle of the uploaded log, when the log does not say (simulators)
  --label <text>            Optional label when uploading a local .ulg file
  --timeout <sec>           Max seconds to wait for analysis (default: 300)
  --md / --json             Format output as Markdown or JSON
  -o, --out <file>          Write output to a file
  --eval-out <file.json>    Write machine-readable verification JSON
  --quiet                   Suppress progress output

Exit codes:
  0  fixed (every expectation holds)
  3  still_there, change_not_made, or not_tested
  1  runtime or API error
  2  invalid arguments`,
};

export function commandUsageText(command: string): string {
  const key = command.trim().toLowerCase();
  return COMMAND_HELP[key] ?? globalUsageText();
}
