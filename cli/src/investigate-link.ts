/**
 * Builds 1-click FlightAssistant Web Chat deep-links for failing CI gates.
 * Passing runs return undefined so zero-LLM CI runs emit no investigation link.
 */

import type { FlightReport } from "@flightassistant/client";
import { normalizeSeverity, severityRank, type GateEvaluation } from "./report-filter.js";

const MAX_PROMPT_CHARS = 1200;
const MAX_FOCUS_TITLE_CHARS = 180;

interface ActiveCandidate {
  id?: string;
  title: string;
  severity: string;
  aspect?: string;
  t_start_s?: number | null;
  t_end_s?: number | null;
  source: "report" | "boundary";
}

function gateErrorFindingIds(evaluation: GateEvaluation): Set<string> {
  const ids = new Set<string>();
  for (const ann of evaluation.annotations) {
    if (ann.level !== "error") continue;
    if (ann.message.startsWith("[COVERAGE]")) continue;
    if (ann.id) ids.add(ann.id);
  }
  return ids;
}

function pickActiveFindings(report: FlightReport, evaluation: GateEvaluation): ActiveCandidate[] {
  const ignoredKeys = new Set(
    evaluation.ignored_findings.map((item) => `${item.source}:${item.id}:${item.t_start_s ?? ""}`)
  );

  const items: ActiveCandidate[] = [];
  for (const f of report.findings ?? []) {
    const id = f.id || f.title;
    if (ignoredKeys.has(`report:${id}:${f.t_start_s ?? ""}`)) continue;
    items.push({
      id: f.id || undefined,
      title: f.title,
      severity: f.severity,
      aspect: f.aspect || undefined,
      t_start_s: f.t_start_s,
      t_end_s: f.t_end_s,
      source: "report",
    });
  }
  for (const bf of report.boundary?.findings ?? []) {
    if (ignoredKeys.has(`boundary:${bf.id}:${bf.t_start_s ?? ""}`)) continue;
    items.push({
      id: bf.id || undefined,
      title: bf.summary || bf.title || bf.id,
      severity: bf.severity,
      t_start_s: bf.t_start_s,
      t_end_s: bf.t_end_s,
      source: "boundary",
    });
  }

  const triggeredIds = gateErrorFindingIds(evaluation);
  return items.sort((a, b) => {
    const aTrig = a.id && triggeredIds.has(a.id) ? 1 : 0;
    const bTrig = b.id && triggeredIds.has(b.id) ? 1 : 0;
    if (bTrig !== aTrig) return bTrig - aTrig;
    const rankDiff = severityRank(b.severity) - severityRank(a.severity);
    if (rankDiff !== 0) return rankDiff;
    return (a.t_start_s ?? Number.POSITIVE_INFINITY) - (b.t_start_s ?? Number.POSITIVE_INFINITY);
  });
}

function extractNewBaselineFindings(comparison?: Record<string, unknown>): string[] {
  const diff = comparison?.findings_diff;
  if (!diff || typeof diff !== "object") return [];
  const newInB = (diff as { new_in_b?: unknown }).new_in_b;
  if (!Array.isArray(newInB)) return [];
  const out: string[] = [];
  for (const entry of newInB.slice(0, 3)) {
    if (typeof entry === "string" && entry.trim()) {
      out.push(entry.trim());
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const label =
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim()
          : typeof obj.title === "string" && obj.title.trim()
            ? obj.title.trim()
            : "";
      if (label) out.push(label);
    }
  }
  return out;
}

function formatTimeTag(t?: number | null): string {
  return t != null && Number.isFinite(t) ? ` @ T+${t.toFixed(1)}s` : "";
}

function buildSeedPrompt(
  report: FlightReport,
  evaluation: GateEvaluation,
  rankedFindings: readonly ActiveCandidate[],
  comparison?: Record<string, unknown>
): string {
  const lines: string[] = [`CI gate failed on flight ${report.flight_id}.`];

  if (evaluation.failure_reasons.length > 0) {
    lines.push(`Gate reasons: ${evaluation.failure_reasons.slice(0, 4).join("; ")}`);
  }

  const triggeredIds = gateErrorFindingIds(evaluation);
  const relevant = rankedFindings.filter((f) => f.id && triggeredIds.has(f.id));
  const shownFindings = (relevant.length > 0 ? relevant : rankedFindings).slice(0, 5);
  if (shownFindings.length > 0) {
    lines.push("Active findings:");
    for (const f of shownFindings) {
      const idPart = f.id ? `${f.id} — ` : "";
      lines.push(`- [${normalizeSeverity(f.severity).toUpperCase()}] ${idPart}${f.title}${formatTimeTag(f.t_start_s)}`);
    }
  }

  if (evaluation.missing_required_checks.length > 0) {
    lines.push(`Missing required checks: ${evaluation.missing_required_checks.slice(0, 6).join(", ")}`);
  } else if (
    evaluation.not_evaluated.length > 0 &&
    evaluation.failure_reasons.some((r) => r.startsWith("fail-on-not-evaluated:"))
  ) {
    lines.push(`Not evaluated: ${evaluation.not_evaluated.slice(0, 6).join(", ")}`);
  }

  const newVsBaseline = extractNewBaselineFindings(comparison);
  if (newVsBaseline.length > 0) {
    lines.push(`New vs baseline: ${newVsBaseline.join(", ")}`);
  }

  lines.push("Investigate this CI gate failure, determine the root cause, and save a verdict.");

  const joined = lines.join("\n");
  if (joined.length <= MAX_PROMPT_CHARS) return joined;
  return joined.slice(0, MAX_PROMPT_CHARS - 1).trimEnd() + "…";
}

export function buildInvestigateUrl(
  webUrl: string,
  report: FlightReport,
  evaluation: GateEvaluation,
  comparison?: Record<string, unknown>
): string | undefined {
  if (!evaluation.failed || !webUrl.trim()) return undefined;

  let url: URL;
  try {
    url = new URL(webUrl);
  } catch {
    return undefined;
  }

  const ranked = pickActiveFindings(report, evaluation);
  const top = ranked[0];

  url.searchParams.set("chat", "new");
  url.searchParams.set("tab", top?.source === "boundary" ? "boundary" : "findings");

  if (top) {
    if (top.source === "report" && top.id) {
      url.searchParams.set("finding", top.id);
    }
    if (top.t_start_s != null && Number.isFinite(top.t_start_s) && top.t_start_s >= 0) {
      url.searchParams.set("t", top.t_start_s.toFixed(1));
      url.searchParams.set("focusStart", top.t_start_s.toFixed(2));
    }
    if (top.t_end_s != null && Number.isFinite(top.t_end_s) && top.t_end_s >= 0) {
      url.searchParams.set("focusEnd", top.t_end_s.toFixed(2));
    }
    if (top.id) url.searchParams.set("focusId", top.id);
    if (top.title.trim()) {
      url.searchParams.set("focusTitle", top.title.trim().slice(0, MAX_FOCUS_TITLE_CHARS));
    }
    if (top.aspect) url.searchParams.set("focusAspect", top.aspect);
  }

  url.searchParams.set("message", buildSeedPrompt(report, evaluation, ranked, comparison));
  return url.toString();
}
