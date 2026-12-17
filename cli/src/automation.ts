/**
 * Helpers for automation-friendly commands:
 *   fa params <id> --search "<question>"   plain-English PX4 parameter search
 *   fa plots <id> --out-dir <dir>          save several plots as PNG files
 *   fa fleet --fail-on watch|alert         exit 3 when a vehicle needs attention (nightly checks)
 *   fa watch <folder>                      upload new logs as they appear
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { formatTable, type Styler } from "./ansi.js";
import type { FleetOverview } from "./api-client.js";

type Json = Record<string, unknown>;

function str(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  return typeof value === "string" ? value : String(value);
}

function cell(value: unknown, max = 60): string {
  const text = str(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function mdCell(value: unknown, max = 120): string {
  return cell(value, max).replace(/\|/g, "\\|");
}

function formatValue(value: unknown, label: unknown): string {
  if (value === null || value === undefined || value === "") return "-";
  const shown = typeof value === "number" ? String(Number(value.toPrecision(6))) : str(value);
  return label ? `${shown} (${str(label)})` : shown;
}

// --- fa params --search --------------------------------------------------------------------------

export interface ParamSearchResult {
  name?: string;
  value?: unknown;
  default?: unknown;
  value_label?: string | null;
  default_label?: string | null;
  is_non_default?: boolean;
  unit?: string | null;
  short_desc?: string | null;
  options?: Array<{ value: unknown; description: string }>;
  value_bits?: Array<{ bit?: number; description?: string } | string>;
  [key: string]: unknown;
}

export function formatParamSearchHuman(
  flightId: string,
  query: string,
  results: ParamSearchResult[],
  styler: Styler
): string {
  const lines: string[] = [styler.bold(`Parameter search — ${flightId}`), `Question: ${query}`, ""];
  if (results.length === 0) {
    lines.push("No matching parameters. Try PX4 words (for example 'RC loss failsafe') or a parameter name.");
    return lines.join("\n") + "\n";
  }
  const rows = results.map((r) => {
    const unit = r.unit ? ` ${r.unit}` : "";
    const value = formatValue(r.value, r.value_label) + (r.value_label ? "" : unit);
    const def = formatValue(r.default, r.default_label) + (r.default_label ? "" : unit);
    const name = r.is_non_default ? `${str(r.name)} *` : str(r.name);
    return [name, cell(value, 34), cell(def, 34), cell(r.short_desc, 60)];
  });
  lines.push(formatTable(["PARAMETER", "THIS FLIGHT", "DEFAULT", "WHAT IT DOES"], rows, styler).trimEnd());
  if (results.some((r) => r.is_non_default)) {
    lines.push("", styler.dim("* changed from the PX4 default on this flight"));
  }
  const top = results[0];
  if (top.options && top.options.length > 0) {
    lines.push("", styler.bold(`${str(top.name)} choices:`));
    for (const opt of top.options) {
      const mark = String(opt.value) === String(top.value) ? " <- this flight" : "";
      lines.push(`  ${str(opt.value)}: ${opt.description}${mark}`);
    }
  }
  if (top.value_bits && top.value_bits.length > 0) {
    lines.push("", styler.bold(`${str(top.name)} bits set on this flight:`));
    for (const bit of top.value_bits) {
      lines.push(`  - ${typeof bit === "string" ? bit : `${bit.bit ?? "?"}: ${bit.description ?? ""}`}`);
    }
  }
  return lines.join("\n") + "\n";
}

// --- fa plots --out-dir ---------------------------------------------------------------------------

/** Turn "--recipe a,b" or "--recipe all" into recipe ids, keeping order and dropping repeats. */
export function resolvePlotRecipes(requested: string | undefined, available: string[]): string[] {
  if (!requested || requested.trim().toLowerCase() === "all") return [...available];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of requested.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

export function plotFileName(flightId: string, recipe: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "plot";
  return `${safe(flightId)}-${safe(recipe)}.png`;
}

export interface SavedPlot {
  recipe: string;
  title?: string;
  path?: string;
  error?: string;
}

export function formatSavedPlotsMarkdown(flightId: string, saved: SavedPlot[]): string {
  const out = [`### Plots for ${flightId}`, "", "| Plot | File |", "| --- | --- |"];
  for (const p of saved) {
    out.push(`| ${mdCell(p.title ?? p.recipe)} | ${p.error ? `failed: ${mdCell(p.error)}` : mdCell(p.path)} |`);
  }
  return out.join("\n") + "\n";
}

// --- fa fleet --fail-on watch|alert ---------------------------------------------------------------

const FLEET_LEVEL_RANK: Record<string, number> = { no_data: 0, learning: 1, ok: 2, watch: 3, alert: 4 };
export const FLEET_FAIL_LEVELS = new Set(["watch", "alert"]);

export interface FleetCheckResult {
  failed: boolean;
  threshold: string;
  vehicles: Array<{ name: string; status: string }>;
  alerts: Array<Json>;
}

/** Vehicles and alerts at or above the threshold ("watch" includes "alert"). */
export function evaluateFleetCheck(fleet: FleetOverview, threshold: string): FleetCheckResult {
  const min = FLEET_LEVEL_RANK[threshold] ?? FLEET_LEVEL_RANK.alert;
  const vehicles = (fleet.vehicles ?? [])
    .map((v) => ({
      name: str(v.name ?? v.id, "vehicle"),
      status: str((v.health as Json | undefined)?.status ?? v.status, "no_data"),
    }))
    .filter((v) => (FLEET_LEVEL_RANK[v.status] ?? 0) >= min);
  const alerts = (fleet.alerts ?? []).filter((a) => (FLEET_LEVEL_RANK[str(a.level, "alert")] ?? 0) >= min);
  return { failed: vehicles.length > 0 || alerts.length > 0, threshold, vehicles, alerts };
}

function fleetVehicleRows(fleet: FleetOverview): string[][] {
  return (fleet.vehicles ?? []).map((v) => {
    const health = (v.health as Json | undefined) ?? {};
    const score = health.score;
    return [
      str(v.name ?? v.id, "vehicle"),
      str(health.status ?? v.status, "no_data").toUpperCase(),
      score === null || score === undefined ? "-" : String(score),
      str(v.alert_count ?? (Array.isArray(v.alerts) ? v.alerts.length : 0), "0"),
      str((v.usage as Json | undefined)?.flights ?? "-"),
    ];
  });
}

function alertLine(a: Json): string {
  const who = str(a.vehicle_name ?? a.vehicle_id, "vehicle");
  const level = str(a.level, "alert").toUpperCase();
  const message = str(a.message ?? a.label, JSON.stringify(a));
  const action = a.action ? ` Next step: ${str(a.action)}` : "";
  return `[${level}] ${who}: ${message}${action}`;
}

export function formatFleetHuman(fleet: FleetOverview, styler: Styler, check?: FleetCheckResult): string {
  const lines: string[] = [styler.bold("Fleet Health Overview")];
  const s = fleet.summary ?? {};
  const byStatus = (s.by_status as Json | undefined) ?? {};
  const statusText = Object.entries(byStatus)
    .map(([k, v]) => `${str(v)} ${k}`)
    .join(", ");
  if (s.vehicles !== undefined) {
    lines.push(
      `${str(s.vehicles)} vehicle(s)${statusText ? ` (${statusText})` : ""}, ${str(s.flights ?? 0)} flights, ` +
        `${str(s.air_hours ?? 0)} air hours. Open alerts: ${str(s.open_alerts ?? 0)}, watches: ${str(s.open_watches ?? 0)}.`
    );
    if (Number(s.pending_metrics ?? 0) > 0) {
      lines.push(styler.dim(`${str(s.pending_metrics)} flight(s) still being measured; run again later for the full picture.`));
    }
  } else {
    lines.push(`Summary: ${JSON.stringify(s)}`);
  }
  const rows = fleetVehicleRows(fleet);
  if (rows.length > 0) {
    lines.push("", formatTable(["VEHICLE", "STATUS", "SCORE", "ALERTS", "FLIGHTS"], rows, styler).trimEnd());
  }
  if ((fleet.alerts ?? []).length > 0) {
    lines.push("", styler.bold(`Open alerts (${fleet.alerts.length}):`));
    for (const a of fleet.alerts) lines.push(`  - ${alertLine(a)}`);
  }
  if (check) {
    lines.push("");
    lines.push(
      check.failed
        ? styler.red(
            `Fleet check failed (--fail-on ${check.threshold}): ${check.vehicles.length} vehicle(s), ${check.alerts.length} alert(s) at or above ${check.threshold}.`
          )
        : styler.green(`Fleet check passed (--fail-on ${check.threshold}).`)
    );
  }
  return lines.join("\n") + "\n";
}

/** Markdown for a GitHub issue or job summary. */
export function formatFleetMarkdown(fleet: FleetOverview, check?: FleetCheckResult): string {
  const out: string[] = ["## FlightAssistant fleet check", ""];
  if (check) {
    out.push(
      check.failed
        ? `**Needs attention:** ${check.vehicles.length} vehicle(s) and ${check.alerts.length} alert(s) at or above \`${check.threshold}\`.`
        : `**All clear:** nothing at or above \`${check.threshold}\`.`,
      ""
    );
  }
  const rows = fleetVehicleRows(fleet);
  if (rows.length > 0) {
    out.push("| Vehicle | Status | Score | Alerts | Flights |", "| --- | --- | --- | --- | --- |");
    for (const r of rows) out.push(`| ${r.map((c) => mdCell(c)).join(" | ")} |`);
    out.push("");
  }
  if ((fleet.alerts ?? []).length > 0) {
    out.push(`### Open alerts (${fleet.alerts.length})`, "");
    for (const a of fleet.alerts) out.push(`- ${mdCell(alertLine(a), 400)}`);
    out.push("");
  }
  return out.join("\n");
}

// --- fa watch <folder> ----------------------------------------------------------------------------

export interface WatchState {
  version: 1;
  folder: string;
  /** key -> flight id, for files already uploaded */
  uploaded: Record<string, { flightId: string; at: string }>;
}

export function watchFileKey(path: string, size: number, mtimeMs: number): string {
  return `${path}|${size}|${Math.round(mtimeMs)}`;
}

export function watchStatePath(configDir: string, folder: string): string {
  const id = createHash("sha256").update(folder).digest("hex").slice(0, 16);
  return join(configDir, "watch", `${id}.json`);
}

export async function loadWatchState(path: string, folder: string): Promise<WatchState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as WatchState;
    if (parsed && parsed.version === 1 && parsed.folder === folder && parsed.uploaded) return parsed;
  } catch {
    // first run, or an unreadable file: start fresh
  }
  return { version: 1, folder, uploaded: {} };
}

export async function saveWatchState(path: string, state: WatchState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tmp, path);
}

export interface WatchCandidate {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * A log is ready to upload once its size has stopped changing between two looks, so a file that
 * is still being copied off an SD card is left for the next poll. With `settled` (one-off runs)
 * every file counts as complete.
 */
export function pickReadyFiles(
  candidates: WatchCandidate[],
  previousSizes: Map<string, number>,
  state: WatchState,
  settled: boolean
): WatchCandidate[] {
  const ready: WatchCandidate[] = [];
  for (const c of candidates) {
    if (c.size <= 0) continue;
    if (state.uploaded[watchFileKey(c.path, c.size, c.mtimeMs)]) continue;
    if (settled || previousSizes.get(c.path) === c.size) ready.push(c);
  }
  return ready;
}
