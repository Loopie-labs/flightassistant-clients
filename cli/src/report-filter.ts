/**
 * Severity ranking, sorting, aspect/section filtering, and CI fail-on evaluation
 * aligned with the FlightAssistant web app so CLI and UI rank findings identically.
 */

import type { BoundaryFinding, Finding, FlightReport } from "@flightassistant/client";

export type NormalizedSeverity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  warning: 1,
  info: 0,
};

export const VALID_SECTIONS = new Set([
  "summary",
  "findings",
  "synthesis",
  "boundary",
  "actions",
  "coverage",
  "observations",
  "limitations",
]);

export function normalizeSeverity(severity: string | null | undefined): NormalizedSeverity {
  switch ((severity ?? "").trim().toLowerCase()) {
    case "critical":
      return "critical";
    case "high":
      return "high";
    case "medium":
      return "medium";
    case "low":
    case "warning":
      return "low";
    default:
      return "info";
  }
}

export function severityRank(severity: string | null | undefined): number {
  return SEVERITY_RANK[(severity ?? "").trim().toLowerCase()] ?? 0;
}

export interface ParsedSeveritySpec {
  severities?: Set<NormalizedSeverity>;
  exactHighWithoutCritical: boolean;
}

const LEVELS_AT_OR_ABOVE: Record<NormalizedSeverity, NormalizedSeverity[]> = {
  critical: ["critical"],
  high: ["critical", "high"],
  medium: ["critical", "high", "medium"],
  low: ["critical", "high", "medium", "low"],
  info: ["critical", "high", "medium", "low", "info"],
};

export function parseSeverityFilter(raw: string): ParsedSeveritySpec {
  const tokens = raw
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new Error("Invalid --severity value: provide critical, high, medium, low, info, or all.");
  }

  if (tokens.includes("all")) {
    return { severities: undefined, exactHighWithoutCritical: false };
  }

  const selected = new Set<NormalizedSeverity>();
  let usedPlusOrAll = false;

  for (const token of tokens) {
    if (token.endsWith("+")) {
      usedPlusOrAll = true;
      const base = token.slice(0, -1);
      if (!(base in SEVERITY_RANK)) {
        throw new Error(
          `Unknown severity '${token}' in --severity. Valid values: critical, high, medium, low, info, all (or high+, medium+, low+).`
        );
      }
      const norm = normalizeSeverity(base);
      for (const lvl of LEVELS_AT_OR_ABOVE[norm]) {
        selected.add(lvl);
      }
      continue;
    }

    if (!(token in SEVERITY_RANK)) {
      throw new Error(
        `Unknown severity '${token}' in --severity. Valid values: critical, high, medium, low, info, all (or high+, medium+, low+).`
      );
    }
    selected.add(normalizeSeverity(token));
  }

  const exactHighWithoutCritical =
    !usedPlusOrAll && selected.has("high") && !selected.has("critical");

  return {
    severities: selected,
    exactHighWithoutCritical,
  };
}

export function parseMinSeverity(raw: string): number {
  const cleaned = raw.trim().toLowerCase();
  if (!(cleaned in SEVERITY_RANK)) {
    throw new Error(
      `Unknown --min-severity '${raw}'. Valid values: critical, high, medium, low, info.`
    );
  }
  return SEVERITY_RANK[cleaned];
}

export function parseFailOnSeverity(raw: string): number {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "none") return Infinity;
  if (cleaned === "critical" || cleaned === "high" || cleaned === "medium" || cleaned === "low") {
    return SEVERITY_RANK[cleaned];
  }
  throw new Error(
    `Unknown --fail-on '${raw}'. Valid values: critical, high, medium, low, none.`
  );
}

export function parseAspectFilter(raw: string): string[] {
  const items = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error("Invalid --aspect value: provide a comma-separated list of subsystems (e.g. estimator,vibration).");
  }
  return items;
}

export function parseSectionFilter(raw: string): Set<string> {
  const items = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(
      `Invalid --section value. Valid sections: ${Array.from(VALID_SECTIONS).join(", ")}.`
    );
  }
  for (const item of items) {
    if (!VALID_SECTIONS.has(item)) {
      throw new Error(
        `Unknown section '${item}'. Valid sections: ${Array.from(VALID_SECTIONS).join(", ")}.`
      );
    }
  }
  return new Set(items);
}

export function sortFindingsWorstFirst<
  T extends { severity: string; t_start_s?: number | null }
>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      severityRank(b.severity) - severityRank(a.severity) ||
      (a.t_start_s ?? Infinity) - (b.t_start_s ?? Infinity)
  );
}

export interface SeverityCounts {
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export function countBySeverity(findings: ReadonlyArray<{ severity: string }>): SeverityCounts {
  const counts: SeverityCounts = {
    total: findings.length,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of findings) {
    counts[normalizeSeverity(f.severity)] += 1;
  }
  return counts;
}

function matchesAspect(
  item: { aspect?: string | null; id?: string | null; analyzer?: string | null },
  aspects: string[]
): boolean {
  const aspect = (item.aspect ?? "").toLowerCase();
  const analyzer = (item.analyzer ?? "").toLowerCase();
  const id = (item.id ?? "").toLowerCase();

  return aspects.some((needle) => {
    if (aspect && (aspect === needle || aspect.startsWith(needle))) return true;
    if (analyzer && (analyzer === needle || analyzer.startsWith(needle))) return true;
    if (
      id &&
      (id === needle || id.startsWith(`${needle}.`) || id.startsWith(`${needle}_`))
    ) {
      return true;
    }
    return false;
  });
}

export interface ReportFilterOptions {
  severities?: Set<NormalizedSeverity>;
  exactHighWithoutCritical?: boolean;
  minSeverityRank?: number;
  aspects?: string[];
  limit?: number;
  includeObservations?: boolean;
}

export interface FilteredReportResult {
  filteredFindings: Finding[];
  filteredBoundaryFindings: BoundaryFinding[];
  totalBeforeLimit: number;
  totalFindings: number;
  severityCounts: SeverityCounts;
  hiddenCriticalCount: number;
  hasExplicitFilters: boolean;
  applyToJson(report: FlightReport): FlightReport;
}

export function filterReport(
  report: FlightReport,
  options: ReportFilterOptions = {}
): FilteredReportResult {
  const sortedFindings = sortFindingsWorstFirst(report.findings ?? []);
  const sortedBoundaryFindings = sortFindingsWorstFirst(report.boundary?.findings ?? []);
  const severityCounts = countBySeverity(sortedFindings);

  const hasSeverityFilter =
    Boolean(options.severities && options.severities.size > 0) ||
    options.minSeverityRank !== undefined;
  const hasAspectFilter = Boolean(options.aspects && options.aspects.length > 0);
  const hasExplicitFilters =
    hasSeverityFilter || hasAspectFilter || options.limit !== undefined;

  const passesItem = (item: {
    severity: string;
    aspect?: string | null;
    id?: string | null;
    analyzer?: string | null;
  }): boolean => {
    if (options.severities && options.severities.size > 0) {
      if (!options.severities.has(normalizeSeverity(item.severity))) {
        return false;
      }
    }
    if (options.minSeverityRank !== undefined) {
      if (severityRank(item.severity) < options.minSeverityRank) {
        return false;
      }
    }
    if (options.aspects && options.aspects.length > 0) {
      if (!matchesAspect(item, options.aspects)) {
        return false;
      }
    }
    return true;
  };

  const matchedFindings = sortedFindings.filter(passesItem);
  const matchedBoundaryFindings = sortedBoundaryFindings.filter(passesItem);

  let hiddenCriticalCount = 0;
  if (options.exactHighWithoutCritical) {
    const aspectOnly = (item: {
      severity: string;
      aspect?: string | null;
      id?: string | null;
      analyzer?: string | null;
    }) => {
      if (normalizeSeverity(item.severity) !== "critical") return false;
      if (options.aspects && options.aspects.length > 0) {
        return matchesAspect(item, options.aspects);
      }
      return true;
    };
    hiddenCriticalCount =
      sortedFindings.filter(aspectOnly).length +
      sortedBoundaryFindings.filter(aspectOnly).length;
  }

  const limitedFindings =
    options.limit !== undefined ? matchedFindings.slice(0, options.limit) : matchedFindings;
  const limitedBoundaryFindings =
    options.limit !== undefined
      ? matchedBoundaryFindings.slice(0, options.limit)
      : matchedBoundaryFindings;

  return {
    filteredFindings: limitedFindings,
    filteredBoundaryFindings: limitedBoundaryFindings,
    totalBeforeLimit: matchedFindings.length,
    totalFindings: sortedFindings.length,
    severityCounts,
    hiddenCriticalCount,
    hasExplicitFilters,
    applyToJson(rawReport: FlightReport): FlightReport {
      if (!hasExplicitFilters) {
        return rawReport;
      }
      return {
        ...rawReport,
        findings: limitedFindings,
        ...(rawReport.boundary
          ? {
              boundary: {
                ...rawReport.boundary,
                findings: limitedBoundaryFindings,
              },
            }
          : {}),
      };
    },
  };
}

export interface FailOnEvaluation {
  failed: boolean;
  thresholdRank: number;
  matchingFindings: Array<{ severity: string; title: string; source: "report" | "boundary" }>;
}

export interface FailIfRule {
  severity: NormalizedSeverity;
  op: ">=" | ">" | "==" | "<=" | "<";
  count: number;
  raw: string;
}

export interface IgnoreWaiver {
  pattern: string;
  expires?: string;
  issue?: string;
  reason?: string;
  raw: string;
  expired: boolean;
  days_until_expiry?: number;
}

export interface GateEvaluation {
  verdict: "pass" | "fail";
  failed: boolean;
  failure_reasons: string[];
  finding_counts: SeverityCounts;
  ignored_findings: Array<{
    id: string;
    title: string;
    severity: string;
    t_start_s?: number | null;
    source: "report" | "boundary";
    waiver?: {
      pattern: string;
      expires?: string;
      issue?: string;
      reason?: string;
    };
  }>;
  waiver_warnings: string[];
  expired_waivers: IgnoreWaiver[];
  not_evaluated: string[];
  missing_required_checks: string[];
  annotations: Array<{
    level: "error" | "warning";
    id: string;
    severity: string;
    t_start_s?: number | null;
    message: string;
  }>;
  flight_id?: string;
  analyzer_version?: string | null;
  input_sha256?: string;
  investigate_url?: string;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EXPIRING_SOON_DAYS = 14;

function utcDayNumber(date: Date): number {
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 86_400_000);
}

function parseIsoDateStrict(raw: string): Date {
  const m = raw.trim().match(ISO_DATE_RE);
  if (!m) {
    throw new Error(`Invalid waiver expiry date '${raw}'. Expected YYYY-MM-DD.`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new Error(`Invalid calendar date '${raw}' in waiver expiry.`);
  }
  return d;
}

export function parseIgnoreWaivers(rawPatterns: readonly string[], now: Date = new Date()): IgnoreWaiver[] {
  const todayNum = utcDayNumber(now);
  const out: IgnoreWaiver[] = [];
  for (const rawEntry of rawPatterns) {
    const raw = rawEntry.trim();
    if (!raw) continue;
    const parts = raw.split(/[;@]/).map((s) => s.trim()).filter(Boolean);
    const pattern = parts[0];
    if (!pattern) continue;
    let expires: string | undefined;
    let issue: string | undefined;
    let reason: string | undefined;
    for (const meta of parts.slice(1)) {
      const eq = meta.indexOf("=");
      if (eq === -1) {
        if (ISO_DATE_RE.test(meta)) {
          expires = meta;
        } else {
          issue = meta;
        }
        continue;
      }
      const key = meta.slice(0, eq).trim().toLowerCase();
      const val = meta.slice(eq + 1).trim();
      if (!val) continue;
      if (key === "expires" || key === "until" || key === "expiry") {
        expires = val;
      } else if (key === "issue" || key === "ref" || key === "ticket") {
        issue = val;
      } else if (key === "reason" || key === "note") {
        reason = val;
      }
    }
    let expired = false;
    let daysUntil: number | undefined;
    if (expires) {
      const expDate = parseIsoDateStrict(expires);
      daysUntil = utcDayNumber(expDate) - todayNum;
      expired = daysUntil < 0;
    }
    out.push({ pattern, expires, issue, reason, raw, expired, days_until_expiry: daysUntil });
  }
  return out;
}

export function parseIgnorePatterns(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesSinglePattern(item: { id?: string | null; title?: string | null }, pattern: string): boolean {
  const re = globToRegExp(pattern);
  const id = (item.id ?? "").trim();
  const title = (item.title ?? "").trim();
  return (id.length > 0 && re.test(id)) || (title.length > 0 && re.test(title));
}

export function matchesIgnorePattern(
  item: { id?: string | null; title?: string | null },
  patterns: readonly string[]
): boolean {
  if (patterns.length === 0) return false;
  return patterns.some((pat) => {
    const clean = pat.split(/[;@]/)[0]?.trim() || pat;
    return matchesSinglePattern(item, clean);
  });
}

export function parseFailIf(raw: string): FailIfRule[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Invalid --fail-if value: expected rules like 'critical>=1, high>=3'.");
  }
  const rules: FailIfRule[] = [];
  for (const part of parts) {
    const match = part.match(/^(critical|high|medium|low|info)\s*(>=|<=|==|=|>|<)\s*(\d+)$/i);
    if (!match) {
      throw new Error(
        `Invalid --fail-if rule '${part}'. Expected '<severity><op><count>', e.g. 'critical>=1, high>=3'.`
      );
    }
    const sev = normalizeSeverity(match[1]);
    const opRaw = match[2] === "=" ? "==" : (match[2] as FailIfRule["op"]);
    const count = Number(match[3]);
    rules.push({ severity: sev, op: opRaw, count, raw: part });
  }
  return rules;
}

function compareCount(actual: number, op: FailIfRule["op"], target: number): boolean {
  switch (op) {
    case ">=":
      return actual >= target;
    case ">":
      return actual > target;
    case "==":
      return actual === target;
    case "<=":
      return actual <= target;
    case "<":
      return actual < target;
  }
}

export function evaluateGate(
  report: FlightReport,
  options: {
    failOn?: string;
    failIf?: string;
    ignore?: readonly string[];
    failOnNotEvaluated?: boolean;
    requireChecks?: readonly string[];
    now?: Date;
  } = {}
): GateEvaluation {
  const waivers = parseIgnoreWaivers(options.ignore ?? [], options.now);
  const expired_waivers: IgnoreWaiver[] = [];
  const waiver_warnings: string[] = [];
  const activeWaivers: IgnoreWaiver[] = [];
  const annotations: GateEvaluation["annotations"] = [];

  for (const w of waivers) {
    const refNote = w.issue ? ` (${w.issue})` : "";
    if (w.expired) {
      expired_waivers.push(w);
      const msg = `Waiver '${w.pattern}' expired on ${w.expires}${refNote} — finding is no longer suppressed`;
      waiver_warnings.push(msg);
      annotations.push({ level: "warning", id: w.pattern, severity: "warning", message: msg });
    } else {
      activeWaivers.push(w);
      if (w.days_until_expiry !== undefined && w.days_until_expiry <= EXPIRING_SOON_DAYS) {
        const msg = `Waiver '${w.pattern}' expires in ${w.days_until_expiry} day${w.days_until_expiry === 1 ? "" : "s"} on ${w.expires}${refNote}`;
        waiver_warnings.push(msg);
        annotations.push({ level: "warning", id: w.pattern, severity: "warning", message: msg });
      }
    }
  }

  const allItems: Array<{
    id: string;
    title: string;
    severity: string;
    t_start_s?: number | null;
    source: "report" | "boundary";
  }> = [
    ...(report.findings ?? []).map((f) => ({
      id: f.id || f.title,
      title: f.title,
      severity: f.severity,
      t_start_s: f.t_start_s,
      source: "report" as const,
    })),
    ...(report.boundary?.findings ?? []).map((bf) => ({
      id: bf.id,
      title: bf.summary || bf.title || bf.id,
      severity: bf.severity,
      t_start_s: bf.t_start_s,
      source: "boundary" as const,
    })),
  ];

  const activeItems: typeof allItems = [];
  const ignoredItems: GateEvaluation["ignored_findings"] = [];
  for (const item of allItems) {
    const matchedWaiver = activeWaivers.find((w) => matchesSinglePattern(item, w.pattern));
    if (matchedWaiver) {
      const hasMeta = Boolean(matchedWaiver.expires || matchedWaiver.issue || matchedWaiver.reason);
      ignoredItems.push({
        ...item,
        ...(hasMeta
          ? {
              waiver: {
                pattern: matchedWaiver.pattern,
                ...(matchedWaiver.expires ? { expires: matchedWaiver.expires } : {}),
                ...(matchedWaiver.issue ? { issue: matchedWaiver.issue } : {}),
                ...(matchedWaiver.reason ? { reason: matchedWaiver.reason } : {}),
              },
            }
          : {}),
      });
    } else {
      activeItems.push(item);
    }
  }

  const finding_counts = countBySeverity(activeItems);
  const failure_reasons: string[] = [];
  const annotatedKeys = new Set<string>();

  const addAnnotation = (
    item: (typeof activeItems)[number],
    level: "error" | "warning"
  ) => {
    const key = `${item.source}:${item.id}:${item.t_start_s ?? ""}`;
    if (annotatedKeys.has(key)) return;
    annotatedKeys.add(key);
    const ts = item.t_start_s != null && Number.isFinite(item.t_start_s) ? ` at t=${item.t_start_s.toFixed(1)}s` : "";
    annotations.push({
      level,
      id: item.id,
      severity: normalizeSeverity(item.severity),
      t_start_s: item.t_start_s,
      message: `[${normalizeSeverity(item.severity).toUpperCase()}] ${item.id}${ts}: ${item.title}`,
    });
  };

  if (options.failOn && options.failOn.trim().toLowerCase() !== "none") {
    const thresholdRank = parseFailOnSeverity(options.failOn);
    const matched = activeItems.filter((item) => severityRank(item.severity) >= thresholdRank);
    if (matched.length > 0) {
      failure_reasons.push(
        `fail-on (${options.failOn}): ${matched.length} finding(s) at or above ${options.failOn}`
      );
      for (const m of sortFindingsWorstFirst(matched)) addAnnotation(m, "error");
    }
  }

  if (options.failIf && options.failIf.trim()) {
    const rules = parseFailIf(options.failIf);
    for (const rule of rules) {
      const actual = finding_counts[rule.severity];
      if (compareCount(actual, rule.op, rule.count)) {
        failure_reasons.push(`fail-if (${rule.raw}): ${rule.severity}=${actual}`);
        for (const m of activeItems.filter((i) => normalizeSeverity(i.severity) === rule.severity)) {
          addAnnotation(m, "error");
        }
      }
    }
  }

  const not_evaluated = Array.from(
    new Set([
      ...(report.coverage?.not_logged ?? []),
      ...(report.coverage?.incomplete ?? []),
    ])
  );
  if (options.failOnNotEvaluated && not_evaluated.length > 0) {
    failure_reasons.push(`fail-on-not-evaluated: ${not_evaluated.join(", ")}`);
  }

  const missing_required_checks: string[] = [];
  if (options.requireChecks && options.requireChecks.length > 0) {
    const evaluated = report.coverage?.evaluated ?? [];
    const gapsByReason: Array<{ name: string; reason: string }> = [
      ...(report.coverage?.not_logged ?? []).map((name) => ({ name, reason: "not_logged" })),
      ...(report.coverage?.incomplete ?? []).map((name) => ({ name, reason: "incomplete" })),
    ];
    const notApplicable = report.coverage?.not_applicable ?? [];
    const known = [...evaluated, ...gapsByReason.map((g) => g.name), ...notApplicable];

    for (const rawPattern of options.requireChecks) {
      const pattern = rawPattern.trim();
      if (!pattern) continue;
      const re = globToRegExp(pattern);
      const matchedGaps = gapsByReason.filter((g) => re.test(g.name));
      const matchedEval = evaluated.filter((name) => re.test(name));
      if (matchedGaps.length === 0 && matchedEval.length === 0) {
        // "*" must not fail a multicopter for having no wings; asking for "fixed_wing" by name must.
        matchedGaps.push(...notApplicable.filter((name) => re.test(name)).map((name) => ({ name, reason: "not_applicable" })));
      }

      if (matchedGaps.length > 0) {
        for (const gap of matchedGaps) {
          const entry = `${gap.name} (${gap.reason})`;
          if (!missing_required_checks.includes(entry)) {
            missing_required_checks.push(entry);
          }
          annotations.push({
            level: "error",
            id: gap.name,
            severity: "high",
            message: `[COVERAGE] Required check '${gap.name}' matching '${pattern}' was ${gap.reason}`,
          });
        }
        failure_reasons.push(
          `require-checks (${pattern}): ${matchedGaps.map((g) => `${g.name} [${g.reason}]`).join(", ")}`
        );
      } else if (matchedEval.length === 0) {
        const entry = `${pattern} (no such area)`;
        if (!missing_required_checks.includes(entry)) {
          missing_required_checks.push(entry);
        }
        annotations.push({
          level: "error",
          id: pattern,
          severity: "high",
          message: `[COVERAGE] No area of this report matches '${pattern}'. It has: ${known.join(", ") || "none"}`,
        });
        failure_reasons.push(`require-checks (${pattern}): no such area; this report has ${known.join(", ") || "none"}`);
      }
    }
  }

  const failed = failure_reasons.length > 0;
  return {
    verdict: failed ? "fail" : "pass",
    failed,
    failure_reasons,
    finding_counts,
    ignored_findings: ignoredItems,
    waiver_warnings,
    expired_waivers,
    not_evaluated,
    missing_required_checks,
    annotations,
  };
}

export function evaluateFailOn(report: FlightReport, failOn?: string): FailOnEvaluation {
  if (!failOn || failOn.trim().toLowerCase() === "none") {
    return { failed: false, thresholdRank: Infinity, matchingFindings: [] };
  }
  const thresholdRank = parseFailOnSeverity(failOn);
  const matches: Array<{ severity: string; title: string; source: "report" | "boundary"; t?: number | null }> = [];

  for (const f of report.findings ?? []) {
    if (severityRank(f.severity) >= thresholdRank) {
      matches.push({ severity: f.severity, title: f.title, source: "report", t: f.t_start_s });
    }
  }
  for (const bf of report.boundary?.findings ?? []) {
    if (severityRank(bf.severity) >= thresholdRank) {
      matches.push({ severity: bf.severity, title: bf.id, source: "boundary", t: bf.t_start_s });
    }
  }

  matches.sort(
    (a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.t ?? Infinity) - (b.t ?? Infinity)
  );

  return {
    failed: matches.length > 0,
    thresholdRank,
    matchingFindings: matches.map(({ severity, title, source }) => ({ severity, title, source })),
  };
}
