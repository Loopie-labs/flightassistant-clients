/**
 * Human and Markdown renderers for the forensic commands that run on uploaded flights:
 * `fa timeline`, `fa phases`, `fa events`, `fa query`, `fa compare`, and the batch summary
 * printed by `fa analyze <folder>`.
 *
 * All renderers are pure functions of the API response so they can be unit tested.
 */

import { formatTable, type Styler } from "./ansi.js";
import type { FlightReport } from "@flightassistant/client";
import { countBySeverity, severityRank, sortFindingsWorstFirst } from "./report-filter.js";
import { boundaryFindingText, verdictBadgeInfo } from "./report-format.js";

type Json = Record<string, unknown>;

function asList(value: unknown): Json[] {
  return Array.isArray(value) ? (value.filter((v) => v && typeof v === "object") as Json[]) : [];
}

function str(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function timeLabel(value: unknown): string {
  const n = num(value);
  return n === null ? "untimed" : `T+${n.toFixed(2)}s`;
}

function oneLine(text: string, max = 110): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function mdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Throws when a forensic action reports `success: false`, so the CLI prints a plain error. */
export function assertForensicSuccess(result: Json, what: string): void {
  if (result && result.success === false) {
    throw new Error(`${what} unavailable for this flight: ${str(result.error, "no detail returned")}`);
  }
}

// --- fa timeline -----------------------------------------------------------------------------

export function formatTimelineHuman(result: Json, styler: Styler): string {
  assertForensicSuccess(result, "Failure timeline");
  const lines: string[] = [];
  lines.push(styler.bold("Failure timeline"));
  if (result.verdict) lines.push(str(result.verdict));
  const trigger = result.trigger as Json | null | undefined;
  if (trigger) {
    lines.push(`Trigger: ${timeLabel(trigger.t_rel_s)} ${str(trigger.message)}`);
  }
  const reasons = asList(result.asserted_reasons);
  if (reasons.length > 0) {
    lines.push(`PX4 reason flags at trigger: ${reasons.map((r) => str(r.label ?? r.reason)).join(", ")}`);
  }

  const events = [...asList(result.pre_conditions), ...asList(result.sequence)];
  lines.push("");
  if (events.length === 0) {
    lines.push("No timed events were recorded.");
  } else {
    const rows = events.map((e) => [
      timeLabel(e.t_rel_s),
      styler.severityBadge(str(e.severity, "info")),
      str(e.kind),
      oneLine(str(e.message)),
    ]);
    lines.push(formatTable(["Time", "Severity", "Kind", "Message"], rows, styler).trimEnd());
  }

  const untimed = asList(result.untimed_findings);
  if (untimed.length > 0) {
    lines.push("");
    lines.push(`Untimed (${untimed.length}): ${untimed.map((u) => oneLine(str(u.message ?? u.kind), 60)).join("; ")}`);
  }
  lines.push("");
  lines.push(
    styler.dim(str(result.causality, "The timeline shows the order of events, not the root cause."))
  );
  return lines.join("\n") + "\n";
}

// --- fa phases -------------------------------------------------------------------------------

function yesNo(value: unknown): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "unknown";
}

export function formatPhasesHuman(result: Json, styler: Styler): string {
  assertForensicSuccess(result, "Flight phases");
  const phases = asList(result.phases);
  const lines: string[] = [];
  const duration = num(result.log_duration_s);
  lines.push(
    styler.bold(`Flight phases (${phases.length})`) +
      (duration !== null ? styler.dim(`  log length ${duration.toFixed(1)} s`) : "")
  );
  if (phases.length === 0) {
    lines.push("No phases found.");
    return lines.join("\n") + "\n";
  }
  const rows = phases.map((p) => [
    timeLabel(p.t_start_s),
    timeLabel(p.t_end_s),
    `${(num(p.duration_s) ?? 0).toFixed(1)}s`,
    str(p.mode),
    yesNo(p.armed),
    yesNo(p.in_air),
    p.failsafe_active ? styler.red("FAILSAFE") : "",
  ]);
  lines.push(formatTable(["Start", "End", "Length", "Mode", "Armed", "In air", "Failsafe"], rows, styler).trimEnd());
  return lines.join("\n") + "\n";
}

// --- fa events -------------------------------------------------------------------------------

export interface EventRow {
  t_rel_s: number | null;
  level: string;
  source: string;
  message: string;
}

export function collectEventRows(result: Json, includeFlags: boolean): EventRow[] {
  const rows: EventRow[] = [];
  for (const m of asList(result.log_messages)) {
    rows.push({ t_rel_s: num(m.t_rel_s), level: str(m.severity, "info"), source: "console", message: str(m.message) });
  }
  for (const e of asList(result.events)) {
    rows.push({ t_rel_s: num(e.t_rel_s), level: str(e.severity, "info"), source: "event", message: str(e.message) });
  }
  if (includeFlags) {
    for (const f of asList(result.flag_transitions)) {
      const label = str(f.label) || `${str(f.flag_name)} ${str(f.old_val)} -> ${str(f.new_val)}`;
      rows.push({ t_rel_s: num(f.t_rel_s), level: "flag", source: str(f.topic, "flags"), message: label });
    }
  }
  rows.sort((a, b) => (a.t_rel_s ?? Infinity) - (b.t_rel_s ?? Infinity));
  return rows;
}

function levelBadge(level: string, styler: Styler): string {
  const l = level.toLowerCase();
  if (l === "error" || l === "critical" || l === "emergency" || l === "alert") return styler.red(level.toUpperCase());
  if (l === "warning" || l === "warn") return styler.yellow(level.toUpperCase());
  if (l === "flag") return styler.cyan("FLAG");
  return styler.gray(level.toUpperCase());
}

export function formatEventsHuman(
  result: Json,
  styler: Styler,
  options: { includeFlags: boolean; limit?: number }
): string {
  const rows = collectEventRows(result, options.includeFlags);
  const lines: string[] = [];
  const firmware = result.firmware ? styler.dim(`  firmware ${str(result.firmware)}`) : "";
  lines.push(styler.bold(`Events, console messages${options.includeFlags ? " and flag changes" : ""} (${rows.length})`) + firmware);
  if (rows.length === 0) {
    lines.push("Nothing matched.");
  } else {
    const shown = options.limit ? rows.slice(0, options.limit) : rows;
    lines.push(
      formatTable(
        ["Time", "Level", "Source", "Message"],
        shown.map((r) => [timeLabel(r.t_rel_s), levelBadge(r.level, styler), r.source, oneLine(r.message, 120)]),
        styler
      ).trimEnd()
    );
    if (shown.length < rows.length) {
      lines.push(styler.dim(`… ${rows.length - shown.length} more. Use --all, --limit <n>, or --start/--end to narrow.`));
    }
  }
  const warnings = Array.isArray(result.warnings) ? (result.warnings as unknown[]).map(String) : [];
  for (const w of warnings) lines.push(styler.yellow(`Note: ${w}`));
  return lines.join("\n") + "\n";
}

// --- fa query --------------------------------------------------------------------------------

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(8)));
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function formatQueryHuman(result: Json, styler: Styler): string {
  const columns = Array.isArray(result.columns) ? (result.columns as unknown[]).map(String) : [];
  const rows = Array.isArray(result.rows) ? (result.rows as unknown[][]) : [];
  const lines: string[] = [];
  if (columns.length === 0) {
    lines.push("Query returned no columns.");
  } else {
    lines.push(formatTable(columns, rows.map((r) => r.map(cellText)), styler).trimEnd());
  }
  const ms = num(result.execution_ms);
  lines.push(
    styler.dim(
      `${rows.length} row(s)${result.truncated ? " (truncated, raise --max-rows up to 5000)" : ""}` +
        (ms !== null ? ` in ${ms.toFixed(0)} ms` : "")
    )
  );
  return lines.join("\n") + "\n";
}

function csvCell(value: unknown): string {
  const text = cellText(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function formatQueryCsv(result: Json): string {
  const columns = Array.isArray(result.columns) ? (result.columns as unknown[]).map(String) : [];
  const rows = Array.isArray(result.rows) ? (result.rows as unknown[][]) : [];
  return [columns.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n") + "\n";
}

// --- fa compare ------------------------------------------------------------------------------

export interface CompareRenderOptions {
  showAllParams?: boolean;
  labelA?: string;
  labelB?: string;
}

function metaLine(meta: Json | undefined): string {
  if (!meta) return "unknown";
  const parts = [str(meta.ver_hw), str(meta.version_readable)].filter(Boolean);
  return parts.length ? parts.join(", ") : "unknown";
}

function fmtValue(value: unknown, unit?: unknown): string {
  const n = num(value);
  if (n === null) return value === null || value === undefined ? "n/a" : str(value);
  const u = unit ? ` ${str(unit)}` : "";
  return `${Number(n.toPrecision(5))}${u}`;
}

function fmtDelta(k: Json): string {
  const d = num(k.delta);
  if (d === null) return "n/a";
  const pct = num(k.pct_change);
  const sign = d > 0 ? "+" : "";
  return `${sign}${Number(d.toPrecision(4))}${pct !== null ? ` (${pct > 0 ? "+" : ""}${pct.toFixed(1)}%)` : ""}`;
}

/** Worst severity among findings that are new in flight B, or null when none are new. */
export function worstNewFindingSeverity(result: Json): string | null {
  const diff = (result.findings_diff as Json | undefined) ?? {};
  const newly = asList(diff.new_in_b);
  let worst: string | null = null;
  for (const f of newly) {
    const sev = str(f.severity, "info");
    if (worst === null || severityRank(sev) > severityRank(worst)) worst = sev;
  }
  return worst;
}

const NOT_COMPARED = "Logged messages, dropouts and parameter changes are not compared.";

/** The report lists info and low items as observations, not findings, so the comparison counts them apart. */
function isNote(f: Json): boolean {
  const severities = [f.severity_a, f.severity_b, f.severity].filter((s) => s !== undefined);
  return severities.length > 0 && severities.every((s) => s === "info" || s === "low");
}

/** "0 fixed in B, 1 new in B, 0 in both", for the findings and for the notes. */
function compareCounts(diff: Json): { findings: [number, number, number]; notes: [number, number, number] } {
  const lists = [asList(diff.resolved_in_b), asList(diff.new_in_b), asList(diff.persistent_in_both)];
  return {
    findings: lists.map((list) => list.filter((f) => !isNote(f)).length) as [number, number, number],
    notes: lists.map((list) => list.filter(isNote).length) as [number, number, number],
  };
}

/** Items of flight A that flight B could not show. They are not fixed, so they get a line of their own. */
function notTestedSummary(rows: Json[]): string {
  const notes = rows.filter(isNote).length;
  const findings = rows.length - notes;
  return `${findings} ${findings === 1 ? "finding" : "findings"}, ${notes} ${notes === 1 ? "note" : "notes"}`;
}

export function formatCompareHuman(result: Json, styler: Styler, options: CompareRenderOptions = {}): string {
  const a = options.labelA ?? str(result.flight_id_a);
  const b = options.labelB ?? str(result.flight_id_b);
  const diff = (result.findings_diff as Json | undefined) ?? {};
  const resolved = asList(diff.resolved_in_b);
  const notTested = asList(diff.not_tested_in_b);
  const newly = sortFindingsWorstFirst(asList(diff.new_in_b).map((f) => ({ ...f, severity: str(f.severity, "info") }) as Json & { severity: string }));
  const persistent = asList(diff.persistent_in_both);
  const lines: string[] = [];

  lines.push(styler.bold(`Compare A → B`));
  lines.push(`A (baseline): ${a}  ${styler.dim(metaLine(result.metadata_a as Json))}`);
  lines.push(`B:            ${b}  ${styler.dim(metaLine(result.metadata_b as Json))}`);
  lines.push("");
  const {
    findings: [fixedCount, newCount, bothCount],
    notes,
  } = compareCounts(diff);
  lines.push(
    `Findings: ${styler.green(`${fixedCount} fixed in B`)}, ${
      newCount ? styler.red(`${newCount} new in B`) : "0 new in B"
    }, ${bothCount} in both`
  );
  if (notes.some(Boolean)) lines.push(`Notes (info and low): ${notes[0]} fixed in B, ${notes[1]} new in B, ${notes[2]} in both`);
  if (notTested.length) lines.push(`Not tested in B (not counted as fixed): ${notTestedSummary(notTested)}`);
  lines.push(styler.dim(NOT_COMPARED));
  for (const f of newly) {
    lines.push(`  ${styler.severityBadge(str(f.severity))} new: ${str(f.title ?? f.id)}`);
  }
  for (const f of resolved) {
    lines.push(`  ${styler.green("[FIXED]")} ${str(f.title ?? f.id)}`);
  }
  for (const f of notTested) {
    const why = str(f.reason);
    lines.push(`  ${styler.dim("[NOT TESTED]")} ${str(f.title ?? f.id)}${why ? styler.dim(` (${why})`) : ""}`);
  }
  for (const f of persistent) {
    const sa = str(f.severity_a);
    const sb = str(f.severity_b);
    lines.push(`  ${styler.dim("[BOTH]")} ${str(f.title ?? f.key)}${sa !== sb ? styler.dim(` (${sa} → ${sb})`) : ""}`);
  }

  const kpis = asList(result.kpi_deltas);
  const evaluated = kpis.filter((k) => k.status === "evaluated");
  const notEvaluated = kpis.length - evaluated.length;
  lines.push("");
  lines.push(styler.bold(`Metrics (${evaluated.length} compared${notEvaluated ? `, ${notEvaluated} not logged in both` : ""})`));
  if (evaluated.length > 0) {
    lines.push(
      formatTable(
        ["Metric", "A", "B", "Change"],
        evaluated.map((k) => [str(k.label ?? k.key), fmtValue(k.a, k.unit), fmtValue(k.b, k.unit), fmtDelta(k)]),
        styler
      ).trimEnd()
    );
  }

  const params = (result.parameters as Json | undefined) ?? {};
  const changed = asList(params.changed);
  const added = asList(params.added_in_b);
  const removed = asList(params.removed_in_b);
  lines.push("");
  const ignored = num(params.ignored_calibration_count);
  lines.push(
    styler.bold(`Parameters: ${changed.length} changed, ${added.length} only in B, ${removed.length} only in A`) +
      (ignored ? styler.dim(`  (${ignored} calibration params ignored)`) : "")
  );
  const cap = options.showAllParams ? changed.length : 15;
  if (changed.length > 0) {
    lines.push(
      formatTable(
        ["Parameter", "A", "B", "Subsystem"],
        changed.slice(0, cap).map((p) => [str(p.name), fmtValue(p.a), fmtValue(p.b), str(p.subsystem)]),
        styler
      ).trimEnd()
    );
    if (changed.length > cap) {
      lines.push(styler.dim(`… ${changed.length - cap} more. Use --all to list every changed parameter, or --json.`));
    }
  }
  return lines.join("\n") + "\n";
}

export function formatCompareMarkdown(result: Json, options: CompareRenderOptions = {}): string {
  const a = options.labelA ?? str(result.flight_id_a);
  const b = options.labelB ?? str(result.flight_id_b);
  const diff = (result.findings_diff as Json | undefined) ?? {};
  const resolved = asList(diff.resolved_in_b);
  const notTested = asList(diff.not_tested_in_b);
  const newly = sortFindingsWorstFirst(asList(diff.new_in_b).map((f) => ({ ...f, severity: str(f.severity, "info") }) as Json & { severity: string }));
  const persistent = asList(diff.persistent_in_both);
  const out: string[] = [];
  out.push("<!-- flightassistant-compare -->");
  out.push(`## FlightAssistant flight comparison`);
  out.push("");
  out.push(`| | Flight | Hardware / firmware |`);
  out.push(`| --- | --- | --- |`);
  out.push(`| **A (baseline)** | \`${mdCell(a)}\` | ${mdCell(metaLine(result.metadata_a as Json))} |`);
  out.push(`| **B** | \`${mdCell(b)}\` | ${mdCell(metaLine(result.metadata_b as Json))} |`);
  out.push("");
  const { findings, notes } = compareCounts(diff);
  out.push(`**Findings:** ${findings[0]} fixed in B, ${findings[1]} new in B, ${findings[2]} in both`);
  if (notes.some(Boolean)) {
    out.push("");
    out.push(`**Notes** (info and low): ${notes[0]} fixed in B, ${notes[1]} new in B, ${notes[2]} in both`);
  }
  if (notTested.length) {
    out.push("");
    out.push(`**Not tested in B** (not counted as fixed): ${notTestedSummary(notTested)}`);
  }
  out.push("");
  out.push(`_${NOT_COMPARED}_`);
  if (newly.length || resolved.length || notTested.length || persistent.length) {
    out.push("");
    out.push("| Change | Severity | Finding |");
    out.push("| --- | --- | --- |");
    for (const f of newly) out.push(`| New in B | \`${str(f.severity).toUpperCase()}\` | ${mdCell(str(f.title ?? f.id))} |`);
    for (const f of resolved) out.push(`| Fixed in B | \`${str(f.severity).toUpperCase()}\` | ${mdCell(str(f.title ?? f.id))} |`);
    for (const f of notTested) {
      const why = str(f.reason);
      out.push(`| Not tested in B | \`${str(f.severity).toUpperCase()}\` | ${mdCell(str(f.title ?? f.id))}${why ? `<br>${mdCell(why)}` : ""} |`);
    }
    for (const f of persistent) out.push(`| In both | \`${str(f.severity_b).toUpperCase()}\` | ${mdCell(str(f.title ?? f.key))} |`);
  }
  const evaluated = asList(result.kpi_deltas).filter((k) => k.status === "evaluated");
  if (evaluated.length) {
    out.push("");
    out.push("| Metric | A | B | Change |");
    out.push("| --- | --- | --- | --- |");
    for (const k of evaluated) {
      out.push(`| ${mdCell(str(k.label ?? k.key))} | ${fmtValue(k.a, k.unit)} | ${fmtValue(k.b, k.unit)} | ${fmtDelta(k)} |`);
    }
  }
  const params = (result.parameters as Json | undefined) ?? {};
  const changed = asList(params.changed);
  if (changed.length) {
    const cap = options.showAllParams ? changed.length : 15;
    out.push("");
    out.push(`<details><summary>${changed.length} parameter(s) changed</summary>`);
    out.push("");
    out.push("| Parameter | A | B |");
    out.push("| --- | --- | --- |");
    for (const p of changed.slice(0, cap)) out.push(`| \`${mdCell(str(p.name))}\` | ${fmtValue(p.a)} | ${fmtValue(p.b)} |`);
    if (changed.length > cap) out.push(`| … | ${changed.length - cap} more | |`);
    out.push("");
    out.push("</details>");
  }
  return out.join("\n") + "\n";
}

// --- fa analyze <folder>: batch summary --------------------------------------------------------

export interface BatchSummaryRow {
  target: string;
  flightId?: string;
  report?: FlightReport;
  url?: string;
  error?: string;
}

function topFindingTitle(report: FlightReport): string {
  const all = sortFindingsWorstFirst([
    ...(report.findings ?? []),
    ...((report.boundary?.findings ?? []).map((bf) => ({
      severity: bf.severity,
      t_start_s: bf.t_start_s,
      title: boundaryFindingText(bf),
    })) as Array<{ severity: string; t_start_s?: number | null; title: unknown }>),
  ]);
  const top = all.find((f) => severityRank(f.severity) >= 2) ?? all[0];
  return top ? oneLine(str(top.title), 70) : "";
}

export function formatBatchSummaryHuman(rows: BatchSummaryRow[], styler: Styler): string {
  const table = rows.map((r) => {
    if (r.error || !r.report) {
      return [r.target, styler.red("ERROR"), "", "", "", oneLine(r.error ?? "no report", 70)];
    }
    const counts = countBySeverity(r.report.findings ?? []);
    const verdict = verdictBadgeInfo(r.report);
    const tone = verdict.tone === "red" ? styler.red : verdict.tone === "yellow" ? styler.yellow : verdict.tone === "green" ? styler.green : styler.cyan;
    return [r.target, tone(verdict.label), String(counts.critical), String(counts.high), String(counts.medium), topFindingTitle(r.report)];
  });
  return (
    styler.bold(`Summary (${rows.length} flight${rows.length === 1 ? "" : "s"})`) +
    "\n" +
    formatTable(["File", "Verdict", "Crit", "High", "Med", "Top finding"], table, styler)
  );
}

export function formatBatchSummaryMarkdown(rows: BatchSummaryRow[]): string {
  const out: string[] = [];
  out.push(`## FlightAssistant summary (${rows.length} flight${rows.length === 1 ? "" : "s"})`);
  out.push("");
  out.push("| File | Verdict | Critical | High | Medium | Top finding |");
  out.push("| --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const name = r.url ? `[${mdCell(r.target)}](${r.url})` : mdCell(r.target);
    if (r.error || !r.report) {
      out.push(`| ${name} | **ERROR** | | | | ${mdCell(oneLine(r.error ?? "no report", 90))} |`);
      continue;
    }
    const counts = countBySeverity(r.report.findings ?? []);
    out.push(
      `| ${name} | **${verdictBadgeInfo(r.report).label}** | ${counts.critical} | ${counts.high} | ${counts.medium} | ${mdCell(topFindingTitle(r.report))} |`
    );
  }
  return out.join("\n") + "\n";
}
