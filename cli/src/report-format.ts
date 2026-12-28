/**
 * Human, Markdown, JSON, and CSV formatters for FlightAssistant reports and telemetry.
 */

import type {
  BoundaryFinding,
  Finding,
  Flight,
  FlightReport,
  TopicData,
} from "@flightassistant/client";
import { createStyler, type Styler } from "./ansi.js";
import {
  countBySeverity,
  filterReport,
  normalizeSeverity,
  severityRank,
  type GateEvaluation,
  type ReportFilterOptions,
  type SeverityCounts,
} from "./report-filter.js";
import { formatCompareHuman, formatCompareMarkdown } from "./forensics.js";

const GENERIC_HEADLINE = /^expert analysis found \d+ supported finding/i;
const DEFAULT_HUMAN_CAP = 10;

export type ReportMode = "summary" | "default" | "full";
export type OutputFormat = "human" | "json" | "markdown";

export interface FormatReportOptions {
  mode?: ReportMode;
  format?: OutputFormat;
  sections?: Set<string>;
  showAll?: boolean;
  showObservations?: boolean;
  showEvidence?: boolean;
  color?: boolean;
  flight?: Flight;
  webUrl?: string;
  shareUrl?: string;
  filterOptions?: ReportFilterOptions;
  evaluation?: GateEvaluation;
  comparison?: Record<string, unknown>;
}

/** A finding's name in a chain. Most ids already start with their area, so the capability is only added when one does not. */
function stepLabel(step: { capability?: string | null; id?: string | null }): string {
  if (step.id?.includes(".")) return step.id;
  return [step.capability, step.id].filter(Boolean).join(".");
}

function formatTimestamp(tStart?: number | null, tEnd?: number | null): string | null {
  if (tStart == null || !Number.isFinite(tStart)) return null;
  if (tEnd != null && Number.isFinite(tEnd) && tEnd > tStart + 0.05) {
    return `T+${tStart.toFixed(1)}s–${tEnd.toFixed(1)}s`;
  }
  return `T+${tStart.toFixed(1)}s`;
}

export function verdictBadgeInfo(report: FlightReport): { label: string; tone: "red" | "yellow" | "cyan" | "green" } {
  let maxRank = 0;
  for (const f of report.findings ?? []) {
    const r = severityRank(f.severity);
    if (r > maxRank) maxRank = r;
  }
  for (const bf of report.boundary?.findings ?? []) {
    const r = severityRank(bf.severity);
    if (r > maxRank) maxRank = r;
  }

  if (maxRank >= 4) return { label: "CRITICAL", tone: "red" };
  if (maxRank === 3) return { label: "HIGH", tone: "red" };
  if (maxRank === 2) return { label: "MEDIUM", tone: "yellow" };
  if (report.verdict === "finding") return { label: maxRank === 1 ? "LOW" : "FINDING", tone: "cyan" };
  if (report.verdict === "inconclusive") return { label: "PARTIAL", tone: "yellow" };
  if (report.verdict === "pass" || report.verdict === "no_actionable_issues") {
    return { label: "CLEAN", tone: "green" };
  }
  return { label: String(report.verdict).toUpperCase(), tone: "cyan" };
}

function formatSeverityBreakdown(counts: SeverityCounts): string {
  const parts: string[] = [];
  if (counts.critical > 0) parts.push(`${counts.critical} critical`);
  if (counts.high > 0) parts.push(`${counts.high} high`);
  if (counts.medium > 0) parts.push(`${counts.medium} medium`);
  if (counts.low > 0) parts.push(`${counts.low} low`);
  if (counts.info > 0) parts.push(`${counts.info} info`);
  if (parts.length === 0) return "0 findings";
  return `${counts.total} total (${parts.join(" · ")})`;
}

function formatEvidenceLines(evidence: unknown): string[] {
  if (evidence == null) return [];
  if (typeof evidence === "string") {
    return evidence.trim() ? [evidence.trim()] : [];
  }
  if (Array.isArray(evidence)) {
    return evidence
      .slice(0, 4)
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
  }
  if (typeof evidence === "object") {
    const entries = Object.entries(evidence as Record<string, unknown>);
    return entries.slice(0, 6).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  return [String(evidence)];
}

function cleanHeadline(report: FlightReport): string | null {
  const raw = report.summary?.headline?.trim();
  if (!raw || GENERIC_HEADLINE.test(raw)) return null;
  return raw;
}

function hasNonTrivialBoundary(report: FlightReport): boolean {
  const b = report.boundary;
  if (!b) return false;
  return Boolean(
    b.verdict.origin !== "none" ||
      (b.findings && b.findings.length > 0) ||
      b.companion?.sync != null ||
      (b.verdict.not_evaluated && b.verdict.not_evaluated.length > 0)
  );
}

function styleVerdictPill(styler: Styler, info: { label: string; tone: "red" | "yellow" | "cyan" | "green" }): string {
  const text = `[${info.label}]`;
  if (!styler.enabled) return text;
  switch (info.tone) {
    case "red":
      return styler.bold(styler.red(text));
    case "yellow":
      return styler.bold(styler.yellow(text));
    case "green":
      return styler.bold(styler.green(text));
    default:
      return styler.bold(styler.cyan(text));
  }
}

function formatHumanFindingBlock(
  f: Finding,
  styler: Styler,
  options: { isFull: boolean; isCompact: boolean; showEvidence: boolean }
): string[] {
  const lines: string[] = [];
  const badge = styler.severityBadge(f.severity);
  const ts = formatTimestamp(f.t_start_s, f.t_end_s);
  const tsStr = ts ? styler.dim(ts) + "  " : "";
  const aspectStr = f.aspect ? "  " + styler.dim(`(${f.aspect})`) : "";
  lines.push(`  ${badge} ${tsStr}${styler.bold(f.title)}${aspectStr}`);

  if (options.isCompact) {
    return lines;
  }

  if (options.isFull) {
    const meta: string[] = [];
    if (f.id) meta.push(`id=${f.id}`);
    if (f.confidence) meta.push(`confidence=${f.confidence}`);
    if (f.source) meta.push(`source=${f.source}`);
    if (meta.length > 0) {
      lines.push(`    ${styler.dim(meta.join(" · "))}`);
    }
  }

  if (f.detail) {
    lines.push(`    ${f.detail}`);
  }

  if (options.showEvidence || options.isFull) {
    const evLines = formatEvidenceLines(f.evidence);
    for (const ev of evLines) {
      lines.push(`    ${styler.dim("evidence:")} ${ev}`);
    }
  }
  return lines;
}

export function boundaryFindingText(bf: Pick<BoundaryFinding, "id" | "summary" | "title" | "detail">): string {
  return bf.summary || bf.title || bf.detail || bf.id;
}

function formatHumanBoundaryFinding(bf: BoundaryFinding, styler: Styler): string {
  const badge = styler.severityBadge(bf.severity);
  const ts = formatTimestamp(bf.t_start_s, bf.t_end_s);
  const tsPart = ts ? `${styler.dim(ts)}  ` : "";
  return `  ${badge} ${tsPart}${styler.bold(bf.id)} — ${boundaryFindingText(bf)}`;
}

export function formatHumanReport(report: FlightReport, options: FormatReportOptions = {}): string {
  const mode: ReportMode = options.mode ?? "default";
  const isCompact = mode === "summary";
  const isFull = mode === "full";
  const styler = createStyler(Boolean(options.color));
  const sections = options.sections;
  const showSection = (name: string) => !sections || sections.has(name);

  const filterOpts = options.filterOptions ?? {};
  const filtered = filterReport(report, filterOpts);
  const lines: string[] = [];

  if (showSection("summary")) {
    const headerName = options.flight?.label || options.flight?.filename || report.flight_id;
    const pill = styleVerdictPill(styler, verdictBadgeInfo(report));
    lines.push(`${styler.bold(`FlightAssistant Report — ${headerName}`)}`);
    lines.push(`Flight ID: ${report.flight_id}`);
    lines.push(`Verdict:   ${pill}`);

    const vehicleParts: string[] = [];
    if (report.summary?.vehicle_type) vehicleParts.push(report.summary.vehicle_type);
    if (report.summary?.airframe) vehicleParts.push(report.summary.airframe);
    if (report.summary?.duration_s != null) vehicleParts.push(`${report.summary.duration_s.toFixed(1)}s`);
    if (vehicleParts.length > 0) {
      lines.push(`Vehicle:   ${vehicleParts.join(" · ")}`);
    }

    const headline = cleanHeadline(report);
    if (headline) {
      lines.push(`Summary:   ${headline}`);
    }
    if (options.webUrl) {
      lines.push(`Web:       ${options.webUrl}`);
    }
    if (options.shareUrl) {
      lines.push(`Share:     ${options.shareUrl}`);
    }
  }

  if (filtered.hiddenCriticalCount > 0) {
    lines.push("");
    lines.push(
      styler.yellow(
        `Note: ${filtered.hiddenCriticalCount} critical finding(s) hidden by --severity high. Use --min-severity high (or -s high+) to include critical findings.`
      )
    );
  }

  if (showSection("boundary") && hasNonTrivialBoundary(report) && report.boundary) {
    const b = report.boundary;
    const bv = b.verdict;
    lines.push("");
    if (bv) {
      const firstDiv =
        bv.first_divergence_t_s != null ? `, first_divergence=T+${bv.first_divergence_t_s.toFixed(2)}s` : "";
      lines.push(
        `${styler.bold("Boundary Verdict:")} ${bv.origin} (confidence=${bv.confidence}, tier=${bv.tier}${firstDiv})`
      );
    } else {
      lines.push(`${styler.bold("Boundary Verdict:")} unavailable`);
    }
    if (b.stack_profile && b.stack_profile !== "unknown") {
      lines.push(`  Stack Profile: ${b.stack_profile}`);
    }
    const sync = report.coverage?.sync ?? report.companion?.sync ?? b.companion?.sync;
    if (sync) {
      const unc = sync.uncertainty_ms != null ? ` (±${sync.uncertainty_ms} ms)` : "";
      const proto = sync.source_protocol ? ` [${sync.source_protocol}]` : "";
      lines.push(`  Clock Sync: ${sync.method}${unc}${proto}`);
    }
    if (!isCompact) {
      if (bv?.evidence?.length) {
        lines.push(`  Evidence: ${bv.evidence.join(", ")}`);
      }
      if (bv?.not_evaluated?.length) {
        lines.push(`  Not evaluated: ${bv.not_evaluated.join(", ")}`);
      }
      if (filtered.filteredBoundaryFindings.length > 0) {
        lines.push(`  Boundary findings (${filtered.filteredBoundaryFindings.length}):`);
        for (const bf of filtered.filteredBoundaryFindings) {
          lines.push(formatHumanBoundaryFinding(bf, styler));
        }
      }
      if (isFull && bv.rosout_context?.length) {
        lines.push(`  Companion /rosout markers (${bv.rosout_context.length}):`);
        for (const m of bv.rosout_context.slice(0, 10)) {
          const t = typeof m.t_s === "number" ? `T+${m.t_s.toFixed(2)}s` : "T+?";
          lines.push(`    ${t} [${String(m.node ?? "ros")}] ${String(m.message ?? "")}`);
        }
      }
    }
  } else if (showSection("summary")) {
    const sync = report.coverage?.sync ?? report.companion?.sync;
    if (sync) {
      const unc = sync.uncertainty_ms != null ? ` (±${sync.uncertainty_ms} ms)` : "";
      const proto = sync.source_protocol ? ` [${sync.source_protocol}]` : "";
      lines.push(`Clock Sync: ${sync.method}${unc}${proto}`);
    }
  }

  const syn = report.synthesis;
  const synChains = (syn?.causal_chains?.length ? syn.causal_chains : syn?.progression_chains) ?? [];
  const synHyps = syn?.hypotheses ?? [];
  if (showSection("synthesis") && (!isCompact || sections?.has("synthesis")) && (synChains.length > 0 || synHyps.length > 0)) {
    lines.push("");
    lines.push(styler.bold("Cross-Subsystem Synthesis:"));
    const chainLimit = isFull ? synChains.length : 3;
    for (const ch of synChains.slice(0, chainLimit)) {
      const tsPart = ch.start_t_rel_s != null ? `${styler.dim(`T+${ch.start_t_rel_s.toFixed(1)}s`)}  ` : "";
      const stepLabels = (ch.steps ?? [])
        .map(stepLabel)
        .filter(Boolean);
      const chainTrail = stepLabels.length > 0 ? ` (${stepLabels.join(" -> ")})` : "";
      lines.push(`  • ${tsPart}${ch.summary ?? ch.pattern ?? "Correlated sequence"}${styler.dim(chainTrail)}`);
    }
    const hypLimit = isFull ? synHyps.length : 3;
    for (const h of synHyps.slice(0, hypLimit)) {
      const conf = h.confidence ? `[${String(h.confidence).toUpperCase()}] ` : "";
      lines.push(`  • ${styler.bold(`${conf}${h.title ?? h.id ?? "Hypothesis"}`)}`);
      if (h.recommended_verification?.length) {
        lines.push(`    ${styler.dim("verify:")} ${h.recommended_verification[0]}`);
      }
    }
  }

  if (showSection("findings")) {
    lines.push("");
    const breakdown = formatSeverityBreakdown(filtered.severityCounts);
    const filterNote = filtered.hasExplicitFilters
      ? ` — showing ${filtered.filteredFindings.length} matching`
      : "";
    lines.push(styler.bold(`Findings: ${breakdown}${filterNote}`));

    let displayFindings = filtered.filteredFindings;
    let truncatedCount = 0;
    if (isCompact) {
      if (displayFindings.length > 3) {
        truncatedCount = displayFindings.length - 3;
        displayFindings = displayFindings.slice(0, 3);
      }
    } else if (
      !isFull &&
      !options.showAll &&
      filterOpts.limit === undefined &&
      !filtered.hasExplicitFilters &&
      displayFindings.length > DEFAULT_HUMAN_CAP
    ) {
      truncatedCount = displayFindings.length - DEFAULT_HUMAN_CAP;
      displayFindings = displayFindings.slice(0, DEFAULT_HUMAN_CAP);
    }

    if (displayFindings.length === 0) {
      lines.push(
        filtered.totalFindings === 0
          ? "  No supported findings."
          : "  No findings matched the requested filters."
      );
    } else {
      for (const f of displayFindings) {
        lines.push(
          ...formatHumanFindingBlock(f, styler, {
            isFull,
            isCompact,
            showEvidence: Boolean(options.showEvidence),
          })
        );
      }
      if (truncatedCount > 0) {
        lines.push(
          styler.dim(
            `  ... and ${truncatedCount} more finding(s). Use --all, --limit <n>, or --min-severity high to refine.`
          )
        );
      }
    }
  }

  if (
    (showSection("observations") && (sections?.has("observations") || isFull || options.showObservations)) &&
    report.observations?.length > 0
  ) {
    lines.push("");
    lines.push(styler.bold(`Observations (${report.observations.length}):`));
    for (const obs of report.observations) {
      lines.push(
        ...formatHumanFindingBlock(obs, styler, {
          isFull,
          isCompact: false,
          showEvidence: Boolean(options.showEvidence),
        })
      );
    }
  }

  if (showSection("actions") && !isCompact && report.recommended_actions?.length > 0) {
    lines.push("");
    const actions = isFull ? report.recommended_actions : report.recommended_actions.slice(0, 5);
    lines.push(styler.bold("Recommended actions:"));
    for (const act of actions) {
      lines.push(`  - ${act}`);
    }
    if (!isFull && report.recommended_actions.length > actions.length) {
      lines.push(
        styler.dim(`  ... and ${report.recommended_actions.length - actions.length} more action(s) (use --full).`)
      );
    }
  }

  if (showSection("coverage")) {
    const notLogged = report.coverage?.not_logged ?? [];
    const incomplete = report.coverage?.incomplete ?? [];
    const evaluated = report.coverage?.evaluated ?? [];
    if (notLogged.length > 0 || incomplete.length > 0 || (isFull && evaluated.length > 0)) {
      lines.push("");
      lines.push(styler.bold("Coverage gaps (not evaluated — do not treat as healthy):"));
      if (notLogged.length > 0) {
        lines.push(`  Not logged: ${notLogged.join(", ")}`);
      }
      if (incomplete.length > 0) {
        lines.push(`  Incomplete: ${incomplete.join(", ")}`);
      }
      if (isFull && evaluated.length > 0) {
        lines.push(`  Evaluated:  ${evaluated.join(", ")}`);
      }
    }
  }

  if (
    (showSection("limitations") && (sections?.has("limitations") || isFull)) &&
    report.limitations?.length > 0
  ) {
    lines.push("");
    lines.push(styler.bold(`Limitations (${report.limitations.length}):`));
    for (const lim of report.limitations) {
      lines.push(`  - ${lim}`);
    }
  }

  if (options.evaluation) {
    const ev = options.evaluation;
    const hasGate = ev.failure_reasons.length > 0 || ev.ignored_findings.length > 0 || (ev.waiver_warnings?.length ?? 0) > 0;
    if (hasGate) {
      lines.push("");
      lines.push(styler.bold(`CI Gate: ${ev.verdict.toUpperCase()}`));
      for (const reason of ev.failure_reasons) {
        lines.push(`  - ${styler.red(reason)}`);
      }
      for (const warn of ev.waiver_warnings ?? []) {
        lines.push(`  - ${styler.yellow(`WARN: ${warn}`)}`);
      }
      if (ev.ignored_findings.length > 0) {
        lines.push(`  Ignored (${ev.ignored_findings.length}): ${ev.ignored_findings.map((i) => i.id).join(", ")}`);
      }
      if (ev.failed && ev.investigate_url) {
        lines.push(`  Investigate: ${ev.investigate_url}`);
        lines.push(`  Next:        fa timeline ${report.flight_id}  (after saving a verdict: fa verify <fixed.ulg> --verdict-flight ${report.flight_id})`);
      }
    }
  }

  if (options.comparison) {
    lines.push("");
    lines.push(formatCompareHuman(options.comparison, styler).trimEnd());
  }

  return lines.join("\n") + "\n";
}

export function formatMarkdownReport(report: FlightReport, options: FormatReportOptions = {}): string {
  const mode: ReportMode = options.mode ?? "default";
  const isCompact = mode === "summary";
  const isFull = mode === "full";
  const sections = options.sections;
  const showSection = (name: string) => !sections || sections.has(name);
  const filterOpts = options.filterOptions ?? {};
  const filtered = filterReport(report, filterOpts);
  const lines: string[] = [];

  if (showSection("summary")) {
    const titleName = options.flight?.label || options.flight?.filename || report.flight_id;
    const badge = verdictBadgeInfo(report);
    const vehicleParts = [report.summary?.vehicle_type, report.summary?.airframe].filter(Boolean).join(" · ");
    lines.push(`# FlightAssistant Report — ${titleName}`);
    lines.push("");
    lines.push(`| Field | Value |`);
    lines.push(`| --- | --- |`);
    lines.push(`| **Flight ID** | \`${report.flight_id}\` |`);
    lines.push(
      `| **Verdict** | **${badge.label}** |`
    );
    if (vehicleParts) lines.push(`| **Vehicle** | ${vehicleParts} |`);
    if (report.summary?.duration_s != null) {
      lines.push(`| **Duration** | ${report.summary.duration_s.toFixed(1)}s |`);
    }
    if (options.webUrl) lines.push(`| **Web Report** | ${options.webUrl} |`);
    if (options.shareUrl) lines.push(`| **Share Link** | ${options.shareUrl} |`);

    const headline = cleanHeadline(report);
    if (headline) {
      lines.push("");
      lines.push(`> ${headline}`);
    }
  }

  if (filtered.hiddenCriticalCount > 0) {
    lines.push("");
    lines.push(
      `> **Note:** ${filtered.hiddenCriticalCount} critical finding(s) hidden by \`--severity high\`. Use \`--min-severity high\` (or \`-s high+\`) to include critical findings.`
    );
  }

  if (showSection("boundary") && hasNonTrivialBoundary(report) && report.boundary) {
    const b = report.boundary;
    const bv = b.verdict;
    lines.push("");
    lines.push(`## Autonomy / PX4 Boundary Verdict`);
    lines.push("");
    if (bv) {
      lines.push(
        `- **Origin:** \`${bv.origin}\` (confidence: \`${bv.confidence}\`, tier: \`${bv.tier}\`${
          bv.first_divergence_t_s != null ? `, first divergence: \`T+${bv.first_divergence_t_s.toFixed(2)}s\`` : ""
        })`
      );
    }
    if (b.stack_profile && b.stack_profile !== "unknown") {
      lines.push(`- **Stack profile:** \`${b.stack_profile}\``);
    }
    if (bv?.evidence?.length) {
      lines.push(`- **Evidence:** ${bv.evidence.map((e) => `\`${e}\``).join(", ")}`);
    }
    if (filtered.filteredBoundaryFindings.length > 0 && !isCompact) {
      lines.push("");
      for (const bf of filtered.filteredBoundaryFindings) {
        const ts = formatTimestamp(bf.t_start_s, bf.t_end_s);
        lines.push(`- **[${bf.severity.toUpperCase()}]** ${ts ? `\`${ts}\` ` : ""}\`${bf.id}\` — ${boundaryFindingText(bf)}`);
      }
    }
  }

  const syn = report.synthesis;
  const synChains = (syn?.causal_chains?.length ? syn.causal_chains : syn?.progression_chains) ?? [];
  const synHyps = syn?.hypotheses ?? [];
  if (showSection("synthesis") && (!isCompact || sections?.has("synthesis")) && (synChains.length > 0 || synHyps.length > 0)) {
    lines.push("");
    lines.push("## Cross-Subsystem Synthesis");
    lines.push("");
    const chainLimit = isFull ? synChains.length : 3;
    for (const ch of synChains.slice(0, chainLimit)) {
      const tsPart = ch.start_t_rel_s != null ? `\`T+${ch.start_t_rel_s.toFixed(1)}s\` ` : "";
      const stepLabels = (ch.steps ?? [])
        .map(stepLabel)
        .filter(Boolean);
      const chainTrail = stepLabels.length > 0 ? ` (${stepLabels.join(" -> ")})` : "";
      lines.push(`- ${tsPart}${ch.summary ?? ch.pattern ?? "Correlated sequence"}${chainTrail}`);
    }
    const hypLimit = isFull ? synHyps.length : 3;
    for (const h of synHyps.slice(0, hypLimit)) {
      const conf = h.confidence ? `**[${String(h.confidence).toUpperCase()}]** ` : "";
      const verify = h.recommended_verification?.length ? ` — Verify: ${h.recommended_verification[0]}` : "";
      lines.push(`- ${conf}${h.title ?? h.id ?? "Hypothesis"}${verify}`);
    }
  }

  if (showSection("findings")) {
    lines.push("");
    lines.push(`## Findings — ${formatSeverityBreakdown(filtered.severityCounts)}`);
    lines.push("");
    let display = filtered.filteredFindings;
    if (isCompact) display = display.slice(0, 3);
    else if (!isFull && !options.showAll && filterOpts.limit === undefined && !filtered.hasExplicitFilters) {
      display = display.slice(0, DEFAULT_HUMAN_CAP);
    }

    if (display.length === 0) {
      lines.push(
        filtered.totalFindings === 0 ? "_No supported findings._" : "_No findings matched the requested filters._"
      );
    } else {
      lines.push("| Severity | Time | Aspect | Finding |");
      lines.push("| --- | --- | --- | --- |");
      for (const f of display) {
        const ts = formatTimestamp(f.t_start_s, f.t_end_s) ?? "—";
        const aspect = f.aspect ?? "—";
        const detailPart = !isCompact && f.detail ? `<br>${f.detail.replace(/\|/g, "\\|")}` : "";
        lines.push(
          `| \`${normalizeSeverity(f.severity).toUpperCase()}\` | \`${ts}\` | ${aspect} | **${f.title.replace(/\|/g, "\\|")}**${detailPart} |`
        );
      }
    }
  }

  if (
    (showSection("observations") && (sections?.has("observations") || isFull || options.showObservations)) &&
    report.observations?.length > 0
  ) {
    lines.push("");
    lines.push(`## Observations (${report.observations.length})`);
    lines.push("");
    for (const obs of report.observations) {
      const ts = formatTimestamp(obs.t_start_s, obs.t_end_s);
      lines.push(`- **[INFO]** ${ts ? `\`${ts}\` ` : ""}**${obs.title}**${obs.detail ? ` — ${obs.detail}` : ""}`);
    }
  }

  if (showSection("actions") && !isCompact && report.recommended_actions?.length > 0) {
    lines.push("");
    lines.push("## Recommended Actions");
    lines.push("");
    for (const act of report.recommended_actions) {
      lines.push(`- ${act}`);
    }
  }

  if (showSection("coverage")) {
    const notLogged = report.coverage?.not_logged ?? [];
    const incomplete = report.coverage?.incomplete ?? [];
    if (notLogged.length > 0 || incomplete.length > 0) {
      lines.push("");
      lines.push("## Coverage Gaps (Not Evaluated)");
      lines.push("");
      if (notLogged.length > 0) lines.push(`- **Not logged:** ${notLogged.join(", ")}`);
      if (incomplete.length > 0) lines.push(`- **Incomplete:** ${incomplete.join(", ")}`);
    }
  }

  if (
    (showSection("limitations") && (sections?.has("limitations") || isFull)) &&
    report.limitations?.length > 0
  ) {
    lines.push("");
    lines.push("## Limitations");
    lines.push("");
    for (const lim of report.limitations) {
      lines.push(`- ${lim}`);
    }
  }

  if (options.evaluation) {
    const ev = options.evaluation;
    const hasGateInfo =
      ev.failure_reasons.length > 0 ||
      ev.ignored_findings.length > 0 ||
      (ev.waiver_warnings?.length ?? 0) > 0;
    if (hasGateInfo || ev.verdict === "pass") {
      lines.push("");
      lines.push(`## CI Gate — **${ev.verdict.toUpperCase()}**`);
      lines.push("");
      if (ev.failure_reasons.length > 0) {
        for (const r of ev.failure_reasons) lines.push(`- ❌ ${r}`);
      } else {
        lines.push("- ✅ All configured rules passed.");
      }
      for (const warn of ev.waiver_warnings ?? []) {
        lines.push(`- ⚠️ ${warn}`);
      }
      if (ev.ignored_findings.length > 0) {
        lines.push("");
        lines.push(`<details><summary>Ignored findings (${ev.ignored_findings.length})</summary>\n`);
        for (const ig of ev.ignored_findings) {
          const metaParts: string[] = [];
          if (ig.waiver?.expires) metaParts.push(`expires ${ig.waiver.expires}`);
          if (ig.waiver?.issue) metaParts.push(`issue ${ig.waiver.issue}`);
          if (ig.waiver?.reason) metaParts.push(ig.waiver.reason);
          const metaSuffix = metaParts.length > 0 ? ` _(${metaParts.join(", ")})_` : "";
          lines.push(`- \`[${ig.severity.toUpperCase()}]\` \`${ig.id}\` — ${ig.title}${metaSuffix}`);
        }
        lines.push("\n</details>");
      }
      if (ev.failed && ev.investigate_url) {
        lines.push("");
        lines.push(`### Investigate this failure`);
        lines.push("");
        lines.push(`- [Open in FlightAssistant Web Chat](${ev.investigate_url}) (prefilled with the failing CI gate facts — nothing is sent automatically)`);
        lines.push(`- Or inspect from your terminal / MCP client: \`fa timeline ${report.flight_id}\` · once a verdict is saved, check the fix with \`fa verify <fixed.ulg> --verdict-flight ${report.flight_id}\``);
      }
    }
  }

  if (options.comparison) {
    lines.push("");
    lines.push(formatCompareMarkdown(options.comparison).trimEnd());
  }

  return lines.join("\n") + "\n";
}

export function formatFindingsOnly(report: FlightReport, options: FormatReportOptions = {}): string {
  const format = options.format ?? "human";
  const filterOpts = options.filterOptions ?? {};
  const filtered = filterReport(report, filterOpts);

  if (format === "json") {
    return (
      JSON.stringify(
        {
          flight_id: report.flight_id,
          total_findings: filtered.totalFindings,
          severity_counts: filtered.severityCounts,
          findings: filtered.filteredFindings,
          boundary_findings: filtered.filteredBoundaryFindings,
          ...(options.showObservations || options.mode === "full"
            ? { observations: report.observations }
            : {}),
        },
        null,
        2
      ) + "\n"
    );
  }

  if (format === "markdown") {
    return formatMarkdownReport(report, {
      ...options,
      sections: new Set(["findings", ...(filtered.filteredBoundaryFindings.length > 0 ? ["boundary"] : [])]),
    });
  }

  const styler = createStyler(Boolean(options.color));
  const isFull = options.mode === "full";
  const isCompact = options.mode === "summary";
  const lines: string[] = [];

  const breakdown = formatSeverityBreakdown(countBySeverity(report.findings ?? []));
  const showing = filtered.hasExplicitFilters ? ` — showing ${filtered.filteredFindings.length} matching` : "";
  lines.push(styler.bold(`Findings for ${report.flight_id}: ${breakdown}${showing}`));

  if (filtered.hiddenCriticalCount > 0) {
    lines.push(
      styler.yellow(
        `Note: ${filtered.hiddenCriticalCount} critical finding(s) hidden by --severity high. Use --min-severity high (or -s high+) to include critical findings.`
      )
    );
  }

  if (filtered.filteredFindings.length === 0) {
    lines.push("  No findings matched.");
  } else {
    for (const f of filtered.filteredFindings) {
      lines.push(
        ...formatHumanFindingBlock(f, styler, {
          isFull,
          isCompact,
          showEvidence: Boolean(options.showEvidence),
        })
      );
    }
  }

  if (filtered.filteredBoundaryFindings.length > 0) {
    lines.push("");
    lines.push(styler.bold(`Boundary Findings (${filtered.filteredBoundaryFindings.length}):`));
    for (const bf of filtered.filteredBoundaryFindings) {
      lines.push(formatHumanBoundaryFinding(bf, styler));
    }
  }

  if ((options.showObservations || isFull) && report.observations?.length > 0) {
    lines.push("");
    lines.push(styler.bold(`Observations (${report.observations.length}):`));
    for (const obs of report.observations) {
      lines.push(
        ...formatHumanFindingBlock(obs, styler, {
          isFull,
          isCompact,
          showEvidence: Boolean(options.showEvidence),
        })
      );
    }
  }

  return lines.join("\n") + "\n";
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatTopicDataCsv(topicData: TopicData): string {
  const cols = topicData.columns;
  const lines: string[] = [cols.map(escapeCsvCell).join(",")];
  for (let i = 0; i < topicData.returned_rows; i++) {
    const row = cols.map((col) => escapeCsvCell(topicData.data[col]?.[i]));
    lines.push(row.join(","));
  }
  return lines.join("\n") + "\n";
}
