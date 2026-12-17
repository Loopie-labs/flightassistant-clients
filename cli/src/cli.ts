#!/usr/bin/env node
/**
 * FlightAssistant Developer CLI (`fa` / `flightassistant`).
 */

import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { realpathSync, type Dirent } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import * as readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  ApiError,
  Flight,
  FlightAssistantClient,
  FlightReport,
  Share,
  type FeedbackVerdict,
} from "./api-client.js";
import { createStyler, formatTable, shouldUseColor } from "./ansi.js";
import {
  evaluateFleetCheck,
  FLEET_FAIL_LEVELS,
  formatFleetHuman,
  formatFleetMarkdown,
  formatParamSearchHuman,
  formatSavedPlotsMarkdown,
  loadWatchState,
  pickReadyFiles,
  plotFileName,
  resolvePlotRecipes,
  saveWatchState,
  watchFileKey,
  watchStatePath,
  type ParamSearchResult,
  type SavedPlot,
  type WatchCandidate,
} from "./automation.js";
import {
  commandUsageText,
  globalUsageText,
  parseCliArgs,
  type ParsedCliArgs,
} from "./args.js";
import { generateCompletionScript, type CompletionShell } from "./completions.js";
import {
  clearCredentials,
  getCredentialsDir,
  getCredentialsPath,
  loadCredentials,
  maskApiKey,
  saveCredentials,
} from "./credentials.js";
import { DEFAULT_APP_URL, openBrowserUrl, runBrowserLogin } from "./login.js";
import {
  formatBatchSummaryHuman,
  formatBatchSummaryMarkdown,
  formatCompareHuman,
  formatCompareMarkdown,
  formatEventsHuman,
  formatPhasesHuman,
  formatQueryCsv,
  formatQueryHuman,
  formatTimelineHuman,
  assertForensicSuccess,
  worstNewFindingSeverity,
  type BatchSummaryRow,
} from "./forensics.js";
import { countBySeverity, evaluateFailOn, filterReport, parseFailOnSeverity, severityRank } from "./report-filter.js";
import {
  formatFindingsOnly,
  formatHumanReport,
  formatMarkdownReport,
  formatTopicDataCsv,
  verdictBadgeInfo,
} from "./report-format.js";
import { ULogValidationError, validateLocalULogFile } from "./ulog.js";
import { maybeNotifyUpdate } from "./update-check.js";
import { PACKAGE_VERSION } from "./version.js";

export const DEFAULT_API_URL = "https://api.flightassistant.app/v1";
/** Public PX4 log (logs.px4.io 8e15b7eb): IMU fault injection that ends in a position failsafe.
 * Same sample the web app offers as "Try the sample log". */
export const DEFAULT_SAMPLE_LOG_URL = "https://cdn.logs.px4.io/8e15b7eb-285f-47a3-a7a8-884eefc0f459.ulg";
export { PACKAGE_VERSION };

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  isTty?: boolean;
  isInteractive?: boolean;
  confirm?: (prompt: string) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => void;
  /** `fa watch`: wait between polls (tests pass a fast one). */
  sleep?: (ms: number) => Promise<void>;
  /** `fa watch`: stops the watcher when aborted (Ctrl+C in the terminal). */
  stopSignal?: AbortSignal;
}

const FEEDBACK_VERDICTS = new Set<FeedbackVerdict>([
  "correct",
  "false_positive",
  "wrong_time",
  "wrong_severity",
  "missed_issue",
  "other",
]);

function resolveApiKeyWithSource(
  parsed: ParsedCliArgs,
  env: NodeJS.ProcessEnv
): { apiKey: string; source: "flag" | "env" | "config" } {
  if (parsed.apiKey?.trim()) {
    return { apiKey: parsed.apiKey.trim(), source: "flag" };
  }
  const fromEnv = env.FLIGHTASSISTANT_API_KEY;
  if (fromEnv?.trim()) {
    return { apiKey: fromEnv.trim(), source: "env" };
  }
  const stored = loadCredentials(env);
  if (stored?.apiKey) {
    return { apiKey: stored.apiKey, source: "config" };
  }
  throw new ApiError(
    401,
    "missing_api_key",
    "Not logged in. Run `fa login`, or set FLIGHTASSISTANT_API_KEY (or pass --api-key)."
  );
}

function resolveAppUrl(parsed: ParsedCliArgs, env: NodeJS.ProcessEnv): string {
  const stored = loadCredentials(env);
  return (
    parsed.appUrl ??
    env.FLIGHTASSISTANT_APP_URL ??
    stored?.appUrl ??
    DEFAULT_APP_URL
  ).replace(/\/+$/, "");
}

function resolveApiUrl(parsed: ParsedCliArgs, env: NodeJS.ProcessEnv): string {
  const stored = loadCredentials(env);
  return (
    parsed.apiUrl ??
    env.FLIGHTASSISTANT_API_URL ??
    stored?.apiUrl ??
    DEFAULT_API_URL
  );
}

async function writeTextOutput(
  text: string,
  parsed: ParsedCliArgs,
  io: CliIo,
  label = "output"
): Promise<void> {
  if (parsed.out) {
    const outPath = resolve(parsed.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, text, "utf8");
    if (!parsed.quiet) {
      io.stderr(`Saved ${label} to ${outPath}\n`);
    }
    return;
  }
  io.stdout(text);
}

async function defaultConfirmPrompt(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${prompt} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function renderReportOutput(
  report: FlightReport,
  parsed: ParsedCliArgs,
  options: {
    color: boolean;
    flight?: Flight;
    webUrl?: string;
    share?: Share;
    findingsOnly?: boolean;
  }
): string {
  if (options.findingsOnly) {
    return formatFindingsOnly(report, {
      mode: parsed.reportMode,
      format: parsed.outputFormat,
      showAll: parsed.all,
      showObservations: parsed.observations,
      showEvidence: parsed.evidence,
      color: options.color,
      flight: options.flight,
      webUrl: options.webUrl,
      shareUrl: options.share?.url,
      filterOptions: parsed.filterOptions,
    });
  }

  if (parsed.outputFormat === "json") {
    const filtered = filterReport(report, parsed.filterOptions);
    const reportOut = filtered.applyToJson(report);
    if (options.flight) {
      return (
        JSON.stringify(
          {
            flight: options.flight,
            report: reportOut,
            url: options.webUrl,
            ...(options.share ? { share: options.share } : {}),
          },
          null,
          2
        ) + "\n"
      );
    }
    return JSON.stringify(reportOut, null, 2) + "\n";
  }

  if (parsed.outputFormat === "markdown") {
    return formatMarkdownReport(report, {
      mode: parsed.reportMode,
      format: "markdown",
      sections: parsed.sections,
      showAll: parsed.all,
      showObservations: parsed.observations,
      showEvidence: parsed.evidence,
      color: false,
      flight: options.flight,
      webUrl: options.webUrl,
      shareUrl: options.share?.url,
      filterOptions: parsed.filterOptions,
    });
  }

  return formatHumanReport(report, {
    mode: parsed.reportMode,
    format: "human",
    sections: parsed.sections,
    showAll: parsed.all,
    showObservations: parsed.observations,
    showEvidence: parsed.evidence,
    color: options.color,
    flight: options.flight,
    webUrl: options.webUrl,
    shareUrl: options.share?.url,
    filterOptions: parsed.filterOptions,
  });
}

function checkFailOn(report: FlightReport, parsed: ParsedCliArgs, io: CliIo): number {
  if (!parsed.failOn) return 0;
  const evalResult = evaluateFailOn(report, parsed.failOn);
  if (!evalResult.failed) return 0;
  if (!parsed.quiet && parsed.outputFormat !== "json") {
    io.stderr(
      `Fail gate triggered (--fail-on ${parsed.failOn}): ${evalResult.matchingFindings.length} matching finding(s).\n`
    );
  }
  return 3;
}

/**
 * Resolve the API key. When none is configured and the shell is interactive, sign in through
 * the browser right away instead of failing, so `fa analyze flight.ulg` works on first use.
 */
async function resolveApiKeyOrLogin(parsed: ParsedCliArgs, io: CliIo): Promise<string> {
  try {
    return resolveApiKeyWithSource(parsed, io.env).apiKey;
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "missing_api_key") throw err;
    if (!io.isInteractive) {
      throw new ApiError(
        401,
        "missing_api_key",
        "Not signed in. Run `fa login` on your machine, or set FLIGHTASSISTANT_API_KEY in CI " +
          "(create a key in FlightAssistant settings under API keys)."
      );
    }
    io.stderr("You're not signed in yet, so FlightAssistant will open your browser to sign in.\n");
    const creds = await runBrowserLogin({
      appUrl: parsed.appUrl,
      apiUrl: parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL,
      env: io.env,
      stdout: io.stderr,
      openBrowser: io.openBrowser,
    });
    io.stderr(`Signed in${creds.email ? ` as ${creds.email}` : ""}. Continuing...\n\n`);
    return creds.apiKey;
  }
}

/** Expand folders given to `fa analyze` into the .ulg files they hold (sorted, optionally recursive). */
export async function expandAnalyzeTargets(targets: string[], recursive: boolean): Promise<{ files: string[]; hadFolder: boolean }> {
  const files: string[] = [];
  let hadFolder = false;
  const walk = async (dir: string, depth: number): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true });
    const found: string[] = [];
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = resolve(dir, e.name);
      if (e.isFile() && e.name.toLowerCase().endsWith(".ulg")) found.push(full);
      else if (e.isDirectory() && recursive && depth < 8 && !e.name.startsWith(".")) {
        found.push(...(await walk(full, depth + 1)));
      }
    }
    return found;
  };
  for (const t of targets) {
    if (/^https?:\/\//i.test(t)) {
      files.push(t);
      continue;
    }
    let isDir = false;
    try {
      isDir = (await stat(t)).isDirectory();
    } catch {
      isDir = false; // validateLocalULogFile reports the missing file later
    }
    if (!isDir) {
      files.push(t);
      continue;
    }
    hadFolder = true;
    const found = await walk(resolve(t), 0);
    if (found.length === 0) {
      throw new Error(
        `No .ulg files found in ${resolve(t)}${recursive ? "" : " (add --recursive to include subfolders)"}.`
      );
    }
    files.push(...found);
  }
  return { files, hadFolder };
}

function displayName(target: string): string {
  if (/^https?:\/\//i.test(target)) return target;
  const rel = target.startsWith(process.cwd()) ? target.slice(process.cwd().length + 1) : target;
  return rel || basename(target);
}

async function listWatchCandidates(folder: string, recursive: boolean): Promise<WatchCandidate[]> {
  const out: WatchCandidate[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // folder unplugged or unreadable: try again next poll
    }
    for (const e of entries) {
      const full = resolve(dir, e.name);
      if (e.isFile() && e.name.toLowerCase().endsWith(".ulg")) {
        try {
          const st = await stat(full);
          out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // removed between readdir and stat
        }
      } else if (e.isDirectory() && recursive && depth < 8 && !e.name.startsWith(".")) {
        await walk(full, depth + 1);
      }
    }
  };
  await walk(folder, 0);
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) return resolveSleep();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolveSleep();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** fa watch <folder>: upload each new log once it has finished copying. */
async function runWatch(parsed: ParsedCliArgs, io: CliIo, client: FlightAssistantClient, appUrl: string): Promise<number> {
  const folder = resolve(parsed.positional[0]);
  try {
    if (!(await stat(folder)).isDirectory()) throw new Error("not a folder");
  } catch {
    io.stderr(`Not a folder: ${folder}\n`);
    return 2;
  }
  const json = parsed.outputFormat === "json";
  const statePath = watchStatePath(getCredentialsDir(io.env), folder);
  const state = await loadWatchState(statePath, folder);
  const sleep = io.sleep ?? ((ms: number) => abortableSleep(ms, io.stopSignal));
  const intervalMs = (parsed.intervalS ?? 10) * 1000;
  const previousSizes = new Map<string, number>();
  const failures = new Map<string, number>();
  let hadError = false;
  let breached = false;

  if (parsed.skipExisting) {
    let skipped = 0;
    for (const c of await listWatchCandidates(folder, parsed.recursive)) {
      const key = watchFileKey(c.path, c.size, c.mtimeMs);
      if (!state.uploaded[key]) {
        state.uploaded[key] = { flightId: "", at: new Date().toISOString() };
        skipped++;
      }
    }
    await saveWatchState(statePath, state);
    if (!json && !parsed.quiet && skipped > 0) io.stderr(`Skipping ${skipped} log(s) already in the folder.\n`);
  }
  if (!json && !parsed.quiet) {
    io.stderr(
      parsed.once
        ? `Uploading new .ulg files in ${folder}...\n`
        : `Watching ${folder} for new .ulg files every ${intervalMs / 1000}s. Press Ctrl+C to stop.\n`
    );
  }

  const handle = async (file: WatchCandidate): Promise<void> => {
    const key = watchFileKey(file.path, file.size, file.mtimeMs);
    const name = displayName(file.path);
    try {
      const validated = await validateLocalULogFile(file.path);
      let flight = await client.uploadLocalFile(validated.resolvedPath, validated.sizeBytes);
      if (parsed.label) flight = await client.updateFlightLabel(flight.id, `${parsed.label} ${basename(file.path)}`);
      const webUrl = `${appUrl}/flights/${flight.id}`;
      let line: Record<string, unknown> = { file: file.path, flight_id: flight.id, url: webUrl, status: flight.status };
      let text = `${name}: uploaded (${flight.id}) ${webUrl}`;
      if (!parsed.noWait) {
        const ready =
          flight.status === "ready"
            ? flight
            : await client.waitForFlightReady(flight.id, { timeoutMs: parsed.timeoutS * 1000 });
        const report = await client.getFlightReport(ready.id);
        const counts = countBySeverity(report.findings ?? []);
        const verdict = verdictBadgeInfo(report).label;
        const gate = parsed.failOn ? evaluateFailOn(report, parsed.failOn) : undefined;
        if (gate?.failed) breached = true;
        line = { ...line, status: ready.status, verdict, counts, ...(gate ? { fail_on_breached: gate.failed } : {}) };
        text =
          `${name}: ${verdict} (critical ${counts.critical}, high ${counts.high}, medium ${counts.medium})` +
          `${gate?.failed ? ` [--fail-on ${parsed.failOn}]` : ""} ${webUrl}`;
      }
      state.uploaded[key] = { flightId: flight.id, at: new Date().toISOString() };
      await saveWatchState(statePath, state);
      io.stdout(json ? JSON.stringify(line) + "\n" : text + "\n");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const tries = (failures.get(key) ?? 0) + 1;
      failures.set(key, tries);
      hadError = true;
      if (err instanceof ULogValidationError || tries >= 3) {
        // Not a log, or failed three times: remember it so the watcher doesn't retry forever.
        state.uploaded[key] = { flightId: "", at: new Date().toISOString() };
        await saveWatchState(statePath, state);
      }
      const retry = err instanceof ULogValidationError || tries >= 3 ? "skipped" : "will retry";
      if (json) io.stdout(JSON.stringify({ file: file.path, error: msg, retry }) + "\n");
      else io.stderr(`${name}: ${msg} (${retry})\n`);
    }
  };

  for (;;) {
    const candidates = await listWatchCandidates(folder, parsed.recursive);
    const ready = pickReadyFiles(candidates, previousSizes, state, parsed.once);
    for (const file of ready) {
      if (io.stopSignal?.aborted) break;
      await handle(file);
    }
    previousSizes.clear();
    for (const c of candidates) previousSizes.set(c.path, c.size);
    if (parsed.once) {
      if (!json && !parsed.quiet && ready.length === 0) io.stderr("No new logs.\n");
      break;
    }
    if (io.stopSignal?.aborted) break;
    await sleep(intervalMs);
    if (io.stopSignal?.aborted) break;
  }

  if (hadError && parsed.once) return 1;
  if (breached && parsed.once) return 3;
  return 0;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.version && !parsed.command) {
    io.stdout(`${PACKAGE_VERSION}\n`);
    return 0;
  }

  if (parsed.help) {
    if (parsed.command && parsed.command !== "help") {
      io.stdout(commandUsageText(parsed.command));
    } else {
      io.stdout(globalUsageText());
    }
    return 0;
  }

  if (!parsed.command || parsed.command === "help") {
    const target = parsed.positional[0];
    io.stdout(target ? commandUsageText(target) : globalUsageText());
    return 0;
  }

  if (parsed.version) {
    io.stdout(`${PACKAGE_VERSION}\n`);
    return 0;
  }

  const useColor = shouldUseColor({
    noColor: parsed.noColor,
    isTty: io.isTty,
    env: io.env,
    format: parsed.outputFormat,
    hasOutFile: Boolean(parsed.out),
  });
  const styler = createStyler(useColor);
  const apiUrl = resolveApiUrl(parsed, io.env);
  const appUrl = resolveAppUrl(parsed, io.env);
  const openFn = io.openBrowser ?? openBrowserUrl;
  let demoMode = false;

  try {
    if (parsed.command === "completion") {
      const shell = (parsed.positional[0] ?? "").toLowerCase();
      if (shell !== "bash" && shell !== "zsh" && shell !== "fish") {
        io.stderr("Usage: fa completion <bash|zsh|fish>\n");
        return 2;
      }
      io.stdout(generateCompletionScript(shell as CompletionShell));
      return 0;
    }

    if (parsed.command === "login") {
      if (parsed.apiKey?.trim()) {
        const key = parsed.apiKey.trim();
        if (!parsed.noVerify) {
          const client = new FlightAssistantClient({
            baseUrl: apiUrl,
            apiKey: key,
            fetchImpl: io.fetchImpl,
          });
          await client.listFlights(1);
        }
        const savedPath = saveCredentials(
          {
            apiKey: key,
            ...(parsed.apiUrl || io.env.FLIGHTASSISTANT_API_URL ? { apiUrl } : {}),
            appUrl,
            savedAt: new Date().toISOString(),
          },
          io.env
        );
        if (parsed.json) {
          io.stdout(
            JSON.stringify(
              { authenticated: true, api_key_masked: maskApiKey(key), api_url: apiUrl, config_path: savedPath },
              null,
              2
            ) + "\n"
          );
        } else {
          io.stdout(`Authenticated with API key (${maskApiKey(key)}).\n`);
          io.stdout(`Credentials saved to ${savedPath}\n`);
        }
        return 0;
      }

      const creds = await runBrowserLogin({
        appUrl: parsed.appUrl,
        apiUrl: parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL,
        env: io.env,
        stdout: (text) => (parsed.json ? io.stderr(text) : io.stdout(text)),
        openBrowser: io.openBrowser,
      });
      if (parsed.json) {
        io.stdout(
          JSON.stringify(
            {
              authenticated: true,
              email: creds.email ?? null,
              api_key_masked: maskApiKey(creds.apiKey),
              config_path: getCredentialsPath(io.env),
            },
            null,
            2
          ) + "\n"
        );
      } else {
        io.stdout(`Authenticated${creds.email ? ` as ${creds.email}` : ""} (${maskApiKey(creds.apiKey)}).\n`);
        io.stdout(`Credentials saved to ${getCredentialsPath(io.env)}\n`);
      }
      return 0;
    }

    if (parsed.command === "logout") {
      const removed = clearCredentials(io.env);
      if (parsed.json) {
        io.stdout(JSON.stringify({ removed, config_path: getCredentialsPath(io.env) }, null, 2) + "\n");
      } else {
        io.stdout(
          removed
            ? `Removed saved credentials from ${getCredentialsPath(io.env)}\n`
            : "No saved credentials found.\n"
        );
      }
      return 0;
    }

    if (parsed.command === "whoami") {
      const storedCreds = loadCredentials(io.env);
      const envKey = io.env.FLIGHTASSISTANT_API_KEY;
      const activeKey = parsed.apiKey?.trim() || envKey?.trim() || storedCreds?.apiKey;
      const source = parsed.apiKey?.trim()
        ? "flag"
        : envKey?.trim()
        ? "env"
        : storedCreds?.apiKey
        ? "config"
        : null;

      if (!activeKey || !source) {
        if (parsed.json) {
          io.stdout(JSON.stringify({ authenticated: false }, null, 2) + "\n");
        } else {
          io.stdout("Not logged in. Run `fa login` to authenticate.\n");
        }
        return 1;
      }

      if (parsed.json) {
        io.stdout(
          JSON.stringify(
            {
              authenticated: true,
              source,
              email: storedCreds?.email ?? null,
              api_key_masked: maskApiKey(activeKey),
              api_url: apiUrl,
              app_url: appUrl,
              config_path: getCredentialsPath(io.env),
            },
            null,
            2
          ) + "\n"
        );
      } else {
        io.stdout(`Account: ${storedCreds?.email ?? "API key"}\n`);
        io.stdout(`Source:  ${source}\n`);
        io.stdout(`API Key: ${maskApiKey(activeKey)}\n`);
        io.stdout(`API URL: ${apiUrl}\n`);
        io.stdout(`App URL: ${appUrl}\n`);
        io.stdout(`Config:  ${getCredentialsPath(io.env)}\n`);
      }
      return 0;
    }

    if (parsed.command === "demo") {
      const sampleUrl = io.env.FLIGHTASSISTANT_SAMPLE_LOG_URL?.trim() || DEFAULT_SAMPLE_LOG_URL;
      parsed = {
        ...parsed,
        command: "analyze",
        positional: [sampleUrl],
        label: parsed.label ?? "Sample crash flight (fa demo)",
        filename: parsed.filename ?? "px4-sample-imu-fault.ulg",
      };
      demoMode = true;
      if (!parsed.quiet && parsed.outputFormat !== "json") {
        io.stderr("Analyzing a public sample PX4 flight (IMU fault that ends in a failsafe)...\n");
      }
    }

    if (parsed.failOn && FLEET_FAIL_LEVELS.has(parsed.failOn) && parsed.command !== "fleet") {
      io.stderr(
        `--fail-on ${parsed.failOn} is for 'fa fleet'. Use critical, high, medium, low, or none with '${parsed.command}'.\n`
      );
      return 2;
    }
    if (parsed.command === "fleet" && parsed.failOn && parsed.failOn !== "none" && !FLEET_FAIL_LEVELS.has(parsed.failOn)) {
      io.stderr(`'fa fleet --fail-on' takes watch or alert (got '${parsed.failOn}').\n`);
      return 2;
    }
    if (parsed.command === "watch" && !parsed.positional[0]) {
      io.stderr("Missing folder. Usage: fa watch <folder> [--interval <sec>] [--recursive] [--once]\n");
      return 2;
    }

    const apiKey = await resolveApiKeyOrLogin(parsed, io);
    const client = new FlightAssistantClient({
      baseUrl: apiUrl,
      apiKey,
      fetchImpl: io.fetchImpl,
    });

    if (parsed.command === "analyze" || parsed.command === "upload") {
      if (parsed.rawFormat && parsed.rawFormat !== "human" && parsed.rawFormat !== "json" && parsed.rawFormat !== "markdown") {
        io.stderr(`Invalid --format '${parsed.rawFormat}' for '${parsed.command}'. Use human, json, or markdown.\n`);
        return 2;
      }
      if (parsed.bag) {
        io.stderr(
          "The 'analyze' command uploads only .ulg files and never uploads raw companion bags, and companion bags are not supported yet.\n"
        );
        return 2;
      }
      if (parsed.positional.length === 0) {
        io.stderr(`Missing file or URL. Usage: fa ${parsed.command} <file.ulg|https://...> [more_files...] [options]\n`);
        return 2;
      }

      const expanded = await expandAnalyzeTargets(parsed.positional, parsed.recursive);
      const targets = expanded.files;
      if (expanded.hadFolder && parsed.reportMode === "default" && targets.length > 1) {
        // A folder of logs prints one compact report per flight, then the summary table.
        parsed = { ...parsed, reportMode: "summary" };
      }
      if (expanded.hadFolder && !parsed.quiet && parsed.outputFormat !== "json") {
        io.stderr(`Found ${targets.length} .ulg file(s).\n`);
      }
      if (targets.length === 1) {
        const target = targets[0];
        let flight: Flight;
        const isUrl = /^https?:\/\//i.test(target);
        if (isUrl) {
          if (!parsed.quiet && parsed.outputFormat !== "json") {
            io.stderr(`Importing flight from ${target}...\n`);
          }
          flight = await client.createFlightFromUrl(target, parsed.filename);
        } else {
          const validated = await validateLocalULogFile(target);
          if (!parsed.quiet && parsed.outputFormat !== "json") {
            io.stderr(
              `Uploading ${validated.resolvedPath} (${(validated.sizeBytes / (1024 * 1024)).toFixed(2)} MB)...\n`
            );
          }
          flight = await client.uploadLocalFile(validated.resolvedPath, validated.sizeBytes);
        }

        if (parsed.label) {
          flight = await client.updateFlightLabel(flight.id, parsed.label);
        }

        const webUrl = `${appUrl}/flights/${flight.id}`;

        if (parsed.noWait) {
          if (parsed.outputFormat === "json") {
            await writeTextOutput(JSON.stringify({ flight, url: webUrl }, null, 2) + "\n", parsed, io, "flight");
          } else {
            await writeTextOutput(
              `Flight ID: ${flight.id}\nStatus:    ${flight.status}\nWeb:       ${webUrl}\n`,
              parsed,
              io,
              "flight"
            );
          }
          if (parsed.open) openFn(webUrl);
          return 0;
        }

        const readyFlight =
          flight.status === "ready"
            ? flight
            : await client.waitForFlightReady(flight.id, {
                timeoutMs: parsed.timeoutS * 1000,
                onPoll: !parsed.quiet && parsed.outputFormat !== "json"
                  ? (f) => io.stderr(`Status: ${f.status}...\n`)
                  : undefined,
              });

        const report = await client.getFlightReport(readyFlight.id);
        let share: Share | undefined;
        if (parsed.share) {
          share = await client.createShare(readyFlight.id, parsed.expiresDays);
        }

        const rendered = renderReportOutput(report, parsed, {
          color: useColor,
          flight: readyFlight,
          webUrl,
          share,
        });
        await writeTextOutput(rendered, parsed, io, "report");

        if (demoMode && !parsed.quiet && parsed.outputFormat !== "json") {
          io.stderr(
            `\nTry next:\n` +
              `  fa timeline ${readyFlight.id}     what happened, in order\n` +
              `  fa events ${readyFlight.id} --level warning\n` +
              `  fa analyze your-flight.ulg        diagnose your own log\n`
          );
        }
        if (parsed.open) openFn(webUrl);
        return checkFailOn(report, parsed, io);
      }

      // Multi-file / multi-URL batch analyze
      let hasRuntimeError = false;
      let hasFailOnBreach = false;
      const renderedBlocks: string[] = [];
      const jsonResults: Array<Record<string, unknown>> = [];
      const summaryRows: BatchSummaryRow[] = [];

      for (const target of targets) {
        const summaryRow: BatchSummaryRow = { target: displayName(target) };
        summaryRows.push(summaryRow);
        try {
          let flight: Flight;
          const isUrl = /^https?:\/\//i.test(target);
          if (isUrl) {
            if (!parsed.quiet && parsed.outputFormat !== "json") {
              io.stderr(`Importing flight from ${target}...\n`);
            }
            flight = await client.createFlightFromUrl(target, parsed.filename);
          } else {
            const validated = await validateLocalULogFile(target);
            if (!parsed.quiet && parsed.outputFormat !== "json") {
              io.stderr(
                `Uploading ${validated.resolvedPath} (${(validated.sizeBytes / (1024 * 1024)).toFixed(2)} MB)...\n`
              );
            }
            flight = await client.uploadLocalFile(validated.resolvedPath, validated.sizeBytes);
          }

          if (parsed.label) {
            flight = await client.updateFlightLabel(flight.id, parsed.label);
          }

          const webUrl = `${appUrl}/flights/${flight.id}`;
          if (parsed.noWait) {
            if (parsed.outputFormat === "json") {
              jsonResults.push({ target, flight, url: webUrl });
            } else {
              renderedBlocks.push(`Flight ID: ${flight.id}\nStatus:    ${flight.status}\nWeb:       ${webUrl}\n`);
            }
            if (parsed.open) openFn(webUrl);
            continue;
          }

          const readyFlight =
            flight.status === "ready"
              ? flight
              : await client.waitForFlightReady(flight.id, {
                  timeoutMs: parsed.timeoutS * 1000,
                  onPoll: !parsed.quiet && parsed.outputFormat !== "json"
                    ? (f) => io.stderr(`[${basename(target)}] Status: ${f.status}...\n`)
                    : undefined,
                });

          const report = await client.getFlightReport(readyFlight.id);
          summaryRow.flightId = readyFlight.id;
          summaryRow.report = report;
          summaryRow.url = webUrl;
          let share: Share | undefined;
          if (parsed.share) {
            share = await client.createShare(readyFlight.id, parsed.expiresDays);
          }

          if (parsed.outputFormat === "json") {
            const filtered = filterReport(report, parsed.filterOptions);
            jsonResults.push({
              target,
              flight: readyFlight,
              report: filtered.applyToJson(report),
              url: webUrl,
              ...(share ? { share } : {}),
            });
          } else {
            renderedBlocks.push(
              renderReportOutput(report, parsed, {
                color: useColor,
                flight: readyFlight,
                webUrl,
                share,
              }).trimEnd()
            );
          }

          if (parsed.open) openFn(webUrl);
          if (checkFailOn(report, parsed, io) === 3) {
            hasFailOnBreach = true;
          }
        } catch (err) {
          hasRuntimeError = true;
          const msg = err instanceof Error ? err.message : String(err);
          summaryRow.error = msg;
          io.stderr(`[${target}] Error: ${msg}\n`);
          if (parsed.outputFormat === "json") {
            jsonResults.push({ target, error: msg });
          }
        }
      }

      if (parsed.outputFormat === "json") {
        const outJson = parsed.noWait
          ? JSON.stringify({ flights: jsonResults }, null, 2) + "\n"
          : JSON.stringify({ results: jsonResults }, null, 2) + "\n";
        await writeTextOutput(outJson, parsed, io, "report");
      } else if (renderedBlocks.length > 0 || summaryRows.length > 0) {
        const divider = parsed.outputFormat === "markdown" ? "\n\n---\n\n" : `\n\n${"=".repeat(72)}\n\n`;
        const blocks = [...renderedBlocks];
        if (!parsed.noWait) {
          const summary =
            parsed.outputFormat === "markdown"
              ? formatBatchSummaryMarkdown(summaryRows)
              : formatBatchSummaryHuman(summaryRows, styler);
          // Markdown puts the summary first so PR comments lead with the table.
          if (parsed.outputFormat === "markdown") blocks.unshift(summary.trimEnd());
          else blocks.push(summary.trimEnd());
        }
        await writeTextOutput(blocks.join(divider) + "\n", parsed, io, "report");
      }

      if (hasRuntimeError) return 1;
      if (hasFailOnBreach) return 3;
      return 0;
    }

    if (parsed.command === "timeline" || parsed.command === "phases") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr(`Missing flight id. Usage: fa ${parsed.command} <flight_id> [--json]\n`);
        return 2;
      }
      const action = parsed.command === "timeline" ? "failure_timeline" : "phases";
      const result = await client.runForensicAction<Record<string, unknown>>(flightId, action);
      if (parsed.outputFormat === "json") {
        assertForensicSuccess(result, parsed.command === "timeline" ? "Failure timeline" : "Flight phases");
        await writeTextOutput(JSON.stringify(result, null, 2) + "\n", parsed, io, parsed.command);
        return 0;
      }
      const text =
        parsed.command === "timeline" ? formatTimelineHuman(result, styler) : formatPhasesHuman(result, styler);
      await writeTextOutput(text, parsed, io, parsed.command);
      return 0;
    }

    if (parsed.command === "events") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Missing flight id. Usage: fa events <flight_id> [--level warning] [--start <s>] [--end <s>]\n");
        return 2;
      }
      const result = await client.decodeEventsAndFlags(flightId, {
        ...(parsed.startS !== undefined ? { t_start_s: parsed.startS } : {}),
        ...(parsed.endS !== undefined ? { t_end_s: parsed.endS } : {}),
        ...(parsed.level ? { min_severity: parsed.level } : {}),
        include_flag_transitions: !parsed.noFlags,
      });
      if (parsed.outputFormat === "json") {
        await writeTextOutput(JSON.stringify(result, null, 2) + "\n", parsed, io, "events");
        return 0;
      }
      const limit = parsed.all ? undefined : parsed.limit ?? 100;
      await writeTextOutput(
        formatEventsHuman(result, styler, { includeFlags: !parsed.noFlags, limit }),
        parsed,
        io,
        "events"
      );
      return 0;
    }

    if (parsed.command === "query") {
      const [flightId, ...sqlParts] = parsed.positional;
      const sql = sqlParts.join(" ").trim();
      if (!flightId || !sql) {
        io.stderr('Usage: fa query <flight_id> "SELECT ... FROM <topic>" [--max-rows <n>] [--csv|--json]\n');
        return 2;
      }
      const result = await client.queryTelemetry(flightId, {
        sql,
        ...(parsed.maxRows ? { max_rows: parsed.maxRows } : {}),
      });
      const text =
        parsed.outputFormat === "json"
          ? JSON.stringify(result, null, 2) + "\n"
          : parsed.csv
          ? formatQueryCsv(result)
          : formatQueryHuman(result, styler);
      await writeTextOutput(text, parsed, io, "query result");
      return 0;
    }

    if (parsed.command === "compare") {
      const [flightA, flightB] = parsed.positional;
      if (!flightA || !flightB) {
        io.stderr("Usage: fa compare <flight_id_a> <flight_id_b> [--md|--json] [--fail-on <level>]\n");
        return 2;
      }
      const result = await client.compareFlights({
        flight_id_a: flightA,
        flight_id_b: flightB,
        ignore_calibration_params: !parsed.includeCalibration,
      });
      const text =
        parsed.outputFormat === "json"
          ? JSON.stringify(result, null, 2) + "\n"
          : parsed.outputFormat === "markdown"
          ? formatCompareMarkdown(result, { showAllParams: parsed.all })
          : formatCompareHuman(result, styler, { showAllParams: parsed.all });
      await writeTextOutput(text, parsed, io, "comparison");
      if (parsed.failOn && parsed.failOn !== "none") {
        const worst = worstNewFindingSeverity(result);
        if (worst && severityRank(worst) >= parseFailOnSeverity(parsed.failOn)) {
          if (!parsed.quiet && parsed.outputFormat !== "json") {
            io.stderr(`Fail gate triggered (--fail-on ${parsed.failOn}): flight B has a new ${worst} finding.\n`);
          }
          return 3;
        }
      }
      return 0;
    }

    if (parsed.command === "report" || parsed.command === "findings") {
      if (parsed.rawFormat && parsed.rawFormat !== "human" && parsed.rawFormat !== "json" && parsed.rawFormat !== "markdown") {
        io.stderr(`Invalid --format '${parsed.rawFormat}' for '${parsed.command}'. Use human, json, or markdown.\n`);
        return 2;
      }
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr(`Missing flight id. Usage: fa ${parsed.command} <flight_id> [options]\n`);
        return 2;
      }

      const report = await client.getFlightReport(flightId);
      const webUrl = `${appUrl}/flights/${flightId}`;
      const rendered = renderReportOutput(report, parsed, {
        color: useColor,
        webUrl,
        findingsOnly: parsed.command === "findings",
      });
      await writeTextOutput(rendered, parsed, io, parsed.command);
      return checkFailOn(report, parsed, io);
    }

    if (parsed.command === "digest") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Missing flight id. Usage: fa digest <flight_id> [--format markdown|ci|slack|discord|json]\n");
        return 2;
      }
      const fmt = parsed.rawFormat && parsed.rawFormat !== "human" ? parsed.rawFormat : "markdown";
      const result = await client.runForensicAction<Record<string, unknown>>(flightId, "triage_digest", {
        format: fmt,
        dashboard_url: `${appUrl}/flights/${flightId}`,
        ...(parsed.maxFindings !== undefined ? { max_findings: parsed.maxFindings } : {}),
      });

      if (fmt === "json") {
        await writeTextOutput(JSON.stringify(result, null, 2) + "\n", parsed, io, "digest");
      } else if (typeof result.text === "string") {
        await writeTextOutput(result.text.endsWith("\n") ? result.text : result.text + "\n", parsed, io, "digest");
      } else if (typeof result.markdown === "string") {
        await writeTextOutput(result.markdown.endsWith("\n") ? result.markdown : result.markdown + "\n", parsed, io, "digest");
      } else {
        await writeTextOutput(JSON.stringify(result, null, 2) + "\n", parsed, io, "digest");
      }
      return 0;
    }

    if (parsed.command === "flights" || parsed.command === "ls") {
      const fetchLimit = parsed.status && !parsed.limit ? 100 : parsed.limit;
      const list = await client.listFlights(fetchLimit);
      let flights = list.flights;
      if (parsed.status) {
        const want = parsed.status.trim().toLowerCase();
        flights = flights.filter((f) => f.status.toLowerCase() === want);
        if (parsed.limit !== undefined) {
          flights = flights.slice(0, parsed.limit);
        }
      }

      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify({ flights }, null, 2) + "\n");
        return 0;
      }

      if (flights.length === 0) {
        io.stdout("No flights found.\n");
        return 0;
      }

      const rows = flights.map((f) => [
        f.id,
        f.status,
        f.duration_seconds != null ? `${f.duration_seconds.toFixed(1)}s` : "—",
        f.label || f.filename,
        f.created_at.slice(0, 19).replace("T", " "),
      ]);
      io.stdout(formatTable(["ID", "STATUS", "DURATION", "NAME", "CREATED"], rows, styler));
      return 0;
    }

    if (parsed.command === "status") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Missing flight id. Usage: fa status <flight_id> [--watch] [--json]\n");
        return 2;
      }

      const flight = parsed.watch
        ? await client.waitForFlightReady(flightId, {
            timeoutMs: parsed.timeoutS * 1000,
            onPoll: !parsed.quiet && parsed.outputFormat !== "json"
              ? (f) => io.stderr(`Status: ${f.status}...\n`)
              : undefined,
          })
        : await client.getFlight(flightId);

      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(flight, null, 2) + "\n");
      } else {
        io.stdout(`Flight ID: ${flight.id}\n`);
        io.stdout(`Status:    ${flight.status}\n`);
        io.stdout(`Name:      ${flight.label || flight.filename}\n`);
        if (flight.duration_seconds != null) {
          io.stdout(`Duration:  ${flight.duration_seconds.toFixed(1)}s\n`);
        }
        if (flight.error) {
          io.stdout(`Error:     ${flight.error}\n`);
        }
        io.stdout(`Web:       ${appUrl}/flights/${flight.id}\n`);
      }
      return 0;
    }

    if (parsed.command === "rename") {
      const flightId = parsed.positional[0];
      const newLabel = parsed.positional.slice(1).join(" ").trim();
      if (!flightId || !newLabel) {
        io.stderr("Usage: fa rename <flight_id> <new_label>\n");
        return 2;
      }
      const updated = await client.updateFlightLabel(flightId, newLabel);
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(updated, null, 2) + "\n");
      } else {
        io.stdout(`Renamed ${updated.id} to "${updated.label ?? newLabel}".\n`);
      }
      return 0;
    }

    if (parsed.command === "delete") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Usage: fa delete <flight_id> [--yes]\n");
        return 2;
      }
      if (!parsed.yes) {
        if (!io.isInteractive) {
          io.stderr("Refusing to delete without --yes in non-interactive mode.\n");
          return 2;
        }
        const confirmFn = io.confirm ?? defaultConfirmPrompt;
        const ok = await confirmFn(`Permanently delete flight ${flightId}?`);
        if (!ok) {
          io.stderr("Cancelled.\n");
          return 1;
        }
      }
      const res = await client.deleteFlight(flightId);
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(res, null, 2) + "\n");
      } else {
        io.stdout(`Deleted flight ${res.id}.\n`);
      }
      return 0;
    }

    if (parsed.command === "open") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Usage: fa open <flight_id>\n");
        return 2;
      }
      const url = `${appUrl}/flights/${flightId}`;
      io.stdout(`${url}\n`);
      openFn(url);
      return 0;
    }

    if (parsed.command === "share") {
      const sub = parsed.positional[0];
      if (!sub) {
        io.stderr("Usage: fa share <flight_id> | fa share list <flight_id> | fa share revoke <flight_id> <token>\n");
        return 2;
      }

      if (sub === "list") {
        const flightId = parsed.positional[1];
        if (!flightId) {
          io.stderr("Usage: fa share list <flight_id>\n");
          return 2;
        }
        const list = await client.listShares(flightId);
        if (parsed.outputFormat === "json") {
          io.stdout(JSON.stringify(list, null, 2) + "\n");
          return 0;
        }
        if (list.data.length === 0) {
          io.stdout("No share links found.\n");
          return 0;
        }
        const rows = list.data.map((s) => [
          s.token,
          s.revoked_at ? "revoked" : "active",
          String(s.view_count),
          s.expires_at ? s.expires_at.slice(0, 10) : "never",
          s.url,
        ]);
        io.stdout(formatTable(["TOKEN", "STATE", "VIEWS", "EXPIRES", "URL"], rows, styler));
        return 0;
      }

      if (sub === "revoke") {
        const flightId = parsed.positional[1];
        const token = parsed.positional[2];
        if (!flightId || !token) {
          io.stderr("Usage: fa share revoke <flight_id> <token>\n");
          return 2;
        }
        await client.revokeShare(flightId, token);
        if (parsed.outputFormat === "json") {
          io.stdout(JSON.stringify({ revoked: true, flight_id: flightId, token }, null, 2) + "\n");
        } else {
          io.stdout(`Revoked share link ${token} for flight ${flightId}.\n`);
        }
        return 0;
      }

      const created = await client.createShare(sub, parsed.expiresDays);
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(created, null, 2) + "\n");
      } else {
        io.stdout(`Share URL: ${created.url}\n`);
        io.stdout(`Token:     ${created.token}\n`);
        io.stdout(`Expires:   ${created.expires_at ?? "never"}\n`);
      }
      return 0;
    }

    if (parsed.command === "topics") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Usage: fa topics <flight_id> [--search <query>] [--fields] [--json]\n");
        return 2;
      }
      const list = await client.searchTopics(flightId, parsed.search);
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(list, null, 2) + "\n");
        return 0;
      }
      if (list.topics.length === 0) {
        io.stdout("No matching topics found.\n");
        return 0;
      }
      if (parsed.showFields) {
        const rows = list.topics.map((t) => [t.id, String(t.fields.length), t.fields.join(", ")]);
        io.stdout(formatTable(["TOPIC", "FIELDS", "NAMES"], rows, styler));
      } else {
        const rows = list.topics.map((t) => [t.id, t.name, t.instance != null ? String(t.instance) : "—", String(t.fields.length)]);
        io.stdout(formatTable(["TOPIC", "NAME", "INSTANCE", "FIELDS"], rows, styler));
      }
      return 0;
    }

    if (parsed.command === "topic") {
      const flightId = parsed.positional[0];
      const topicName = parsed.positional[1];
      if (!flightId || !topicName) {
        io.stderr("Usage: fa topic <flight_id> <topic> [--fields a,b] [--start s] [--end s] [--csv|--json] [-o file]\n");
        return 2;
      }
      const data = await client.getTopicData(flightId, topicName, {
        fields: parsed.fields,
        startS: parsed.startS,
        endS: parsed.endS,
        maxPoints: parsed.maxPoints,
      });

      if (parsed.outputFormat === "json") {
        await writeTextOutput(JSON.stringify(data, null, 2) + "\n", parsed, io, "topic data");
        return 0;
      }
      if (parsed.csv) {
        await writeTextOutput(formatTopicDataCsv(data), parsed, io, "CSV");
        return 0;
      }

      const metaLine = `Topic: ${data.topic} (${data.returned_rows}/${data.total_rows} rows${data.downsampled ? ", downsampled" : ""})\n`;
      const rows: string[][] = [];
      for (let i = 0; i < data.returned_rows; i++) {
        rows.push(data.columns.map((col) => {
          const val = data.data[col]?.[i];
          return val === null || val === undefined ? "" : String(val);
        }));
      }
      const table = rows.length > 0 ? formatTable(data.columns, rows, styler) : "No rows in range.\n";
      await writeTextOutput(`${metaLine}\n${table}`, parsed, io, "topic data");
      return 0;
    }

    if (parsed.command === "plots") {
      if (parsed.listRecipes) {
        const list = await client.listPlotRecipes();
        if (parsed.outputFormat === "json") {
          io.stdout(JSON.stringify(list, null, 2) + "\n");
          return 0;
        }
        const rows = list.recipes.map((r) => [r.id, r.title, r.topics.join(", ")]);
        io.stdout(formatTable(["RECIPE", "TITLE", "TOPICS"], rows, styler));
        return 0;
      }

      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr("Usage: fa plots <flight_id> (--recipe <id> | --topic <t> --fields a,b) [--out file.png] | fa plots --list-recipes\n");
        return 2;
      }
      if (parsed.outDir) {
        if (parsed.topic) {
          io.stderr("--out-dir saves recipe plots. For a --topic plot use --out <file.png>.\n");
          return 2;
        }
        const available = (await client.listPlotRecipes()).recipes.map((r) => r.id);
        const recipes = resolvePlotRecipes(parsed.recipe, available);
        const unknown = recipes.filter((r) => !available.includes(r));
        if (unknown.length > 0) {
          io.stderr(`Unknown plot recipe(s): ${unknown.join(", ")}. Run 'fa plots --list-recipes'.\n`);
          return 2;
        }
        const dir = resolve(parsed.outDir);
        await mkdir(dir, { recursive: true });
        const saved: SavedPlot[] = [];
        for (const recipe of recipes) {
          try {
            const plot = await client.createPlot(flightId, { recipe });
            const { data } = await client.downloadPlotBytes(plot.url);
            const path = resolve(dir, plotFileName(flightId, recipe));
            await writeFile(path, data);
            saved.push({ recipe, title: plot.title, path });
            if (!parsed.quiet && parsed.outputFormat === "human") io.stderr(`Saved ${path}\n`);
          } catch (err) {
            // Some recipes need topics a log doesn't have; keep going with the rest.
            saved.push({ recipe, error: err instanceof Error ? err.message : String(err) });
            if (!parsed.quiet && parsed.outputFormat === "human") {
              io.stderr(`Skipped ${recipe}: ${err instanceof Error ? err.message : String(err)}\n`);
            }
          }
        }
        const ok = saved.filter((p) => p.path).length;
        if (parsed.outputFormat === "json") {
          io.stdout(JSON.stringify({ flight_id: flightId, out_dir: dir, plots: saved }, null, 2) + "\n");
        } else if (parsed.outputFormat === "markdown") {
          io.stdout(formatSavedPlotsMarkdown(flightId, saved));
        } else {
          io.stdout(`Saved ${ok} of ${saved.length} plot(s) to ${dir}\n`);
        }
        return ok > 0 ? 0 : 1;
      }

      if (!parsed.recipe && !parsed.topic) {
        io.stderr("Specify either --recipe <id> or --topic <name> --fields <a,b> (or --list-recipes).\n");
        return 2;
      }
      if (parsed.topic && (!parsed.fields || parsed.fields.length === 0)) {
        io.stderr("--fields is required when using --topic.\n");
        return 2;
      }

      const plot = await client.createPlot(flightId, {
        recipe: parsed.recipe,
        topic: parsed.topic,
        fields: parsed.fields,
        title: parsed.title,
      });

      let savedPath: string | undefined;
      if (parsed.out) {
        const { data } = await client.downloadPlotBytes(plot.url);
        savedPath = resolve(parsed.out);
        await mkdir(dirname(savedPath), { recursive: true });
        await writeFile(savedPath, data);
      }

      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify({ ...plot, ...(savedPath ? { saved_path: savedPath } : {}) }, null, 2) + "\n");
      } else {
        io.stdout(`Plot:    ${plot.title}\n`);
        io.stdout(`URL:     ${plot.url}\n`);
        io.stdout(`Expires: ${plot.expires_at}\n`);
        if (savedPath) io.stdout(`Saved:   ${savedPath}\n`);
      }
      return 0;
    }

    if (parsed.command === "params" || parsed.command === "tuning") {
      const flightId = parsed.positional[0];
      if (!flightId) {
        io.stderr(`Usage: fa ${parsed.command} <flight_id> [--json] [-o <file>]\n`);
        return 2;
      }
      if (parsed.command === "params" && parsed.search !== undefined) {
        const question = parsed.search.trim();
        if (!question) {
          io.stderr('Missing question. Usage: fa params <flight_id> --search "what happens when GPS is lost"\n');
          return 2;
        }
        const topK = Math.min(parsed.limit ?? 5, 20);
        const found = await client.runForensicAction<{ success?: boolean; results?: ParamSearchResult[]; error?: string }>(
          flightId,
          "param_search",
          { query: question, top_k: topK }
        );
        if (found.success === false) {
          throw new Error(found.error || "Parameter search failed.");
        }
        const results = Array.isArray(found.results) ? found.results : [];
        const text =
          parsed.outputFormat === "json"
            ? JSON.stringify({ flight_id: flightId, query: question, results }, null, 2) + "\n"
            : formatParamSearchHuman(flightId, question, results, styler);
        await writeTextOutput(text, parsed, io, "parameter search");
        return 0;
      }
      const action = parsed.command === "params" ? "param_intelligence" : "tuning_advisor";
      const data = await client.runForensicAction<Record<string, unknown>>(flightId, action);
      if (parsed.outputFormat === "json") {
        await writeTextOutput(JSON.stringify(data, null, 2) + "\n", parsed, io, parsed.command);
        return 0;
      }

      const lines: string[] = [];
      lines.push(styler.bold(`${parsed.command === "params" ? "Parameter Intelligence" : "Tuning Advisor"} — ${flightId}`));
      if (typeof data.summary === "string" && data.summary) {
        lines.push(`Summary: ${data.summary}`);
      }
      const findings = Array.isArray(data.findings) ? (data.findings as Array<Record<string, unknown>>) : [];
      if (findings.length > 0) {
        lines.push("");
        for (const f of findings) {
          const sev = String(f.severity ?? "info");
          const title = String(f.title ?? f.parameter ?? f.id ?? "Finding");
          lines.push(`  ${styler.severityBadge(sev)} ${styler.bold(title)}`);
          if (typeof f.detail === "string" && f.detail) lines.push(`    ${f.detail}`);
          else if (typeof f.summary === "string" && f.summary) lines.push(`    ${f.summary}`);
        }
      }
      const recs = Array.isArray(data.recommendations)
        ? (data.recommendations as Array<Record<string, unknown>>)
        : Array.isArray(data.proposals)
        ? (data.proposals as Array<Record<string, unknown>>)
        : [];
      if (recs.length > 0) {
        lines.push("");
        lines.push(styler.bold(`Recommendations (${recs.length}):`));
        for (const r of recs) {
          if (typeof r === "string") {
            lines.push(`  - ${r}`);
          } else {
            const param = r.param ?? r.parameter ?? r.name ?? "change";
            const current = r.current !== undefined ? ` (${String(r.current)} -> ${String(r.proposed ?? r.recommended ?? "?")})` : "";
            const reason = typeof r.reason === "string" ? `: ${r.reason}` : "";
            lines.push(`  - ${String(param)}${current}${reason}`);
          }
        }
      }
      if (findings.length === 0 && recs.length === 0 && typeof data.summary !== "string") {
        lines.push(JSON.stringify(data, null, 2));
      }
      await writeTextOutput(lines.join("\n") + "\n", parsed, io, parsed.command);
      return 0;
    }

    if (parsed.command === "vehicles") {
      const list = await client.listVehicles();
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(list, null, 2) + "\n");
        return 0;
      }
      if (list.data.length === 0) {
        io.stdout("No vehicles found.\n");
        return 0;
      }
      const rows = list.data.map((v) => [
        v.id,
        v.name,
        v.airframe ?? v.vehicle_type ?? "—",
        v.flight_count != null ? String(v.flight_count) : "—",
        v.last_flight_at ? v.last_flight_at.slice(0, 10) : "—",
      ]);
      io.stdout(formatTable(["ID", "NAME", "AIRFRAME", "FLIGHTS", "LAST FLIGHT"], rows, styler));
      return 0;
    }

    if (parsed.command === "vehicle") {
      const vehicleId = parsed.positional[0];
      if (!vehicleId) {
        io.stderr("Usage: fa vehicle <vehicle_id> [--health | --trends] [--limit <n>] [--json]\n");
        return 2;
      }
      if (parsed.health) {
        const vh = await client.getVehicleHealth(vehicleId);
        if (parsed.outputFormat === "json") {
          io.stdout(JSON.stringify(vh, null, 2) + "\n");
          return 0;
        }
        io.stdout(`Vehicle: ${vh.vehicle_id}\n`);
        io.stdout(`Status:  ${vh.status.toUpperCase()}${vh.score != null ? ` (score ${vh.score}/100)` : ""}\n`);
        if (vh.alerts.length > 0) {
          io.stdout(`Alerts (${vh.alerts.length}):\n`);
          for (const a of vh.alerts) {
            io.stdout(`  - [${String(a.status ?? "alert").toUpperCase()}] ${String(a.metric ?? "")}: ${String(a.message ?? "")}\n`);
          }
        }
        if (vh.insights.length > 0) {
          io.stdout(`Insights (${vh.insights.length}):\n`);
          for (const ins of vh.insights) {
            io.stdout(`  - ${String(ins.message ?? ins.summary ?? JSON.stringify(ins))}\n`);
          }
        }
        return 0;
      }

      if (parsed.trends) {
        const trends = await client.getVehicleTrends(vehicleId, parsed.limit);
        if (parsed.outputFormat === "json") {
          io.stdout(JSON.stringify(trends, null, 2) + "\n");
          return 0;
        }
        io.stdout(`Vehicle Trends: ${trends.vehicle_id} (${trends.flights.length} flights)\n`);
        if (trends.alerts.length > 0) {
          io.stdout(`Alerts (${trends.alerts.length}):\n`);
          for (const a of trends.alerts) {
            io.stdout(`  - ${String(a.message ?? JSON.stringify(a))}\n`);
          }
        }
        return 0;
      }

      const detail = await client.getVehicle(vehicleId);
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(detail, null, 2) + "\n");
        return 0;
      }
      io.stdout(`Vehicle:  ${detail.name} (${detail.id})\n`);
      io.stdout(`Airframe: ${[detail.vehicle_type, detail.airframe].filter(Boolean).join(" · ") || "—"}\n`);
      io.stdout(`Flights:  ${detail.flights.length}\n`);
      if (detail.flights.length > 0) {
        const rows = detail.flights.map((f) => [
          f.id,
          f.status,
          f.max_severity ?? f.report_verdict ?? "—",
          f.label || f.file_name,
        ]);
        io.stdout("\n" + formatTable(["FLIGHT ID", "STATUS", "VERDICT", "NAME"], rows, styler));
      }
      return 0;
    }

    if (parsed.command === "watch") {
      return await runWatch(parsed, io, client, appUrl);
    }

    if (parsed.command === "fleet") {
      const fleet = await client.getFleetHealth();
      const check =
        parsed.failOn && parsed.failOn !== "none" ? evaluateFleetCheck(fleet, parsed.failOn) : undefined;
      const text =
        parsed.outputFormat === "json"
          ? JSON.stringify(check ? { ...fleet, check } : fleet, null, 2) + "\n"
          : parsed.outputFormat === "markdown"
          ? formatFleetMarkdown(fleet, check)
          : formatFleetHuman(fleet, styler, check);
      await writeTextOutput(text, parsed, io, "fleet health");
      if (check?.failed) {
        if (!parsed.quiet && parsed.outputFormat !== "human") {
          io.stderr(`Fleet check failed (--fail-on ${check.threshold}).\n`);
        }
        return 3;
      }
      return 0;
    }

    if (parsed.command === "feedback") {
      const [flightId, findingId, verdictRaw] = parsed.positional;
      if (!flightId || !findingId || !verdictRaw) {
        io.stderr("Usage: fa feedback <flight_id> <finding_id> <verdict> [--comment <text>]\n");
        return 2;
      }
      const verdict = verdictRaw.toLowerCase() as FeedbackVerdict;
      if (!FEEDBACK_VERDICTS.has(verdict)) {
        io.stderr(
          `Invalid verdict '${verdictRaw}'. Valid verdicts: ${Array.from(FEEDBACK_VERDICTS).join(", ")}.\n`
        );
        return 2;
      }
      const res = await client.rateFinding(flightId, findingId, verdict, parsed.comment);
      if (parsed.outputFormat === "json") {
        io.stdout(JSON.stringify(res, null, 2) + "\n");
      } else {
        io.stdout(`Saved feedback '${res.verdict}' for ${res.finding_id} on flight ${flightId}.\n`);
      }
      return 0;
    }

    io.stderr(`Unknown command: ${parsed.command}\n\n${globalUsageText()}`);
    return 2;
  } catch (err) {
    if (err instanceof ULogValidationError) {
      io.stderr(`Invalid ULog file [${err.code}]: ${err.message}\n`);
      return 1;
    }
    if (err instanceof ApiError) {
      io.stderr(`API error [${err.code}] (HTTP ${err.status}): ${err.message}\n`);
      return 1;
    }
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const realArg1 = realpathSync(arg1);
    const realSelf = realpathSync(fileURLToPath(import.meta.url));
    if (realArg1 === realSelf) return true;
  } catch {
    // Fall back to basename check when symlink resolution fails
  }
  const base = basename(arg1);
  return base === "cli.js" || base === "cli.ts" || base === "fa" || base === "flightassistant";
}

if (isDirectExecution()) {
  const argv = process.argv.slice(2);
  const io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    isTty: Boolean(process.stdout.isTTY),
    isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  };
  if (argv[0] === "watch") {
    const stop = new AbortController();
    io.stopSignal = stop.signal;
    process.once("SIGINT", () => {
      process.stderr.write("\nStopping the watcher.\n");
      stop.abort();
    });
    process.once("SIGTERM", () => stop.abort());
  }

  runCli(argv, io).then(async (code) => {
    const jsonMode = argv.includes("--json");
    if (code === 0 && !argv.includes("--help") && !argv.includes("-h") && !argv.includes("--version") && !argv.includes("-v")) {
      await maybeNotifyUpdate({
        currentVersion: PACKAGE_VERSION,
        env: process.env,
        stderr: io.stderr,
        isTty: Boolean(process.stderr.isTTY),
        json: jsonMode,
      });
    }
    process.exit(code);
  });
}
