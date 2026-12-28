/**
 * Gate-aware SARIF 2.1.0 serializer for FlightAssistant reports and CI gate evaluations.
 * Compatible with GitHub Code Scanning (`github/codeql-action/upload-sarif`) and audit archives.
 *
 * Levels reflect the CI gate outcome: only findings or coverage gaps that triggered a
 * failing gate rule are emitted as `error`, so passing gates never spam Code Scanning.
 */

import { basename, isAbsolute, relative } from "node:path";
import type { FlightReport } from "@flightassistant/client";
import { normalizeSeverity, type GateEvaluation } from "./report-filter.js";

export interface SarifEntry {
  report: FlightReport;
  filePath?: string;
  evaluation?: GateEvaluation;
  inputSha256?: string;
  webUrl?: string;
  investigateUrl?: string;
}

export interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: "error" | "warning" | "note" };
}

export interface SarifResult {
  ruleId: string;
  level: "error" | "warning" | "note";
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
    };
  }>;
  partialFingerprints: Record<string, string>;
  properties: Record<string, unknown>;
}

export interface SarifLog {
  $schema: string;
  version: "2.1.0";
  runs: Array<{
    tool: {
      driver: {
        name: string;
        informationUri: string;
        version: string;
        rules: SarifRule[];
      };
    };
    results: SarifResult[];
    properties: {
      flight_ids: string[];
      analyzer_versions: string[];
    };
  }>;
}

const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";

function normalizeArtifactUri(filePath: string | undefined, flightId: string): string {
  if (filePath && filePath.trim()) {
    const raw = filePath.trim();
    const rel = isAbsolute(raw) ? relative(process.cwd(), raw) : raw;
    const posix = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    if (posix && !posix.startsWith("..") && !posix.startsWith("/")) {
      return posix;
    }
    return `flights/${basename(raw)}`;
  }
  return `flights/${flightId}.ulg`;
}

function buildGateErrorLookup(evaluation?: GateEvaluation): Set<string> {
  const exact = new Set<string>();
  for (const ann of evaluation?.annotations ?? []) {
    if (ann.level !== "error") continue;
    if (ann.message.startsWith("[COVERAGE]")) continue;
    exact.add(`${ann.id}:${ann.t_start_s ?? ""}`);
  }
  return exact;
}

function findingSarifLevel(
  severity: string,
  triggeredGate: boolean,
  hasEvaluation: boolean
): "error" | "warning" | "note" {
  if (triggeredGate) return "error";
  if (hasEvaluation) return "note";
  const norm = normalizeSeverity(severity);
  return norm === "critical" || norm === "high" ? "warning" : "note";
}

function ruleDefaultLevel(
  severity: string,
  hasEvaluation: boolean
): "error" | "warning" | "note" {
  if (hasEvaluation) return "note";
  const norm = normalizeSeverity(severity);
  return norm === "critical" || norm === "high" ? "warning" : "note";
}

export function buildSarifLog(entries: readonly SarifEntry[], cliVersion: string): SarifLog {
  const rulesById = new Map<string, SarifRule>();
  const results: SarifResult[] = [];
  const flightIds = new Set<string>();
  const analyzerVersions = new Set<string>();

  const ensureRule = (
    id: string,
    shortText: string,
    level: "error" | "warning" | "note"
  ) => {
    if (!rulesById.has(id)) {
      rulesById.set(id, {
        id,
        name: id,
        shortDescription: { text: shortText },
        defaultConfiguration: { level },
      });
    }
  };

  for (const entry of entries) {
    const { report, filePath, evaluation, inputSha256, webUrl, investigateUrl } = entry;
    flightIds.add(report.flight_id);
    if (report.analyzer_version) analyzerVersions.add(report.analyzer_version);

    const uri = normalizeArtifactUri(filePath, report.flight_id);
    const hasEvaluation = evaluation !== undefined;
    const gateErrors = buildGateErrorLookup(evaluation);
    const ignoredKeys = new Set(
      (evaluation?.ignored_findings ?? []).map((f) => `${f.source}:${f.id}:${f.t_start_s ?? ""}`)
    );

    const baseProps = (): Record<string, unknown> => ({
      flight_id: report.flight_id,
      analyzer_version: report.analyzer_version ?? null,
      ...(inputSha256 ? { input_sha256: inputSha256 } : {}),
      ...(hasEvaluation ? { gate_verdict: evaluation.verdict } : {}),
      ...(webUrl ? { web_url: webUrl } : {}),
      ...(investigateUrl ? { investigate_url: investigateUrl } : {}),
    });

    for (const f of report.findings ?? []) {
      const ruleId = f.id || f.title || "flightassistant.finding";
      if (ignoredKeys.has(`report:${ruleId}:${f.t_start_s ?? ""}`)) continue;

      const triggeredGate = gateErrors.has(`${ruleId}:${f.t_start_s ?? ""}`);
      const level = findingSarifLevel(f.severity, triggeredGate, hasEvaluation);
      ensureRule(ruleId, f.title || ruleId, ruleDefaultLevel(f.severity, hasEvaluation));

      const ts =
        f.t_start_s != null && Number.isFinite(f.t_start_s)
          ? ` (t=${f.t_start_s.toFixed(1)}s${f.t_end_s != null && Number.isFinite(f.t_end_s) ? `–${f.t_end_s.toFixed(1)}s` : ""})`
          : "";
      const text = f.detail ? `${f.title}${ts}: ${f.detail}` : `${f.title}${ts}`;

      results.push({
        ruleId,
        level,
        message: { text },
        locations: [{ physicalLocation: { artifactLocation: { uri } } }],
        partialFingerprints: { "flightassistant/v1": `${ruleId}:${uri}` },
        properties: {
          ...baseProps(),
          severity: normalizeSeverity(f.severity),
          source: "report",
          triggered_gate: triggeredGate,
          ...(f.t_start_s != null ? { t_start_s: f.t_start_s } : {}),
          ...(f.t_end_s != null ? { t_end_s: f.t_end_s } : {}),
        },
      });
    }

    for (const bf of report.boundary?.findings ?? []) {
      const ruleId = bf.id || "boundary.finding";
      if (ignoredKeys.has(`boundary:${ruleId}:${bf.t_start_s ?? ""}`)) continue;

      const triggeredGate = gateErrors.has(`${ruleId}:${bf.t_start_s ?? ""}`);
      const level = findingSarifLevel(bf.severity, triggeredGate, hasEvaluation);
      const title = bf.summary || bf.title || ruleId;
      ensureRule(ruleId, title, ruleDefaultLevel(bf.severity, hasEvaluation));

      const ts =
        bf.t_start_s != null && Number.isFinite(bf.t_start_s)
          ? ` (t=${bf.t_start_s.toFixed(1)}s)`
          : "";

      results.push({
        ruleId,
        level,
        message: { text: `${title}${ts}` },
        locations: [{ physicalLocation: { artifactLocation: { uri } } }],
        partialFingerprints: { "flightassistant/v1": `${ruleId}:${uri}` },
        properties: {
          ...baseProps(),
          severity: normalizeSeverity(bf.severity),
          source: "boundary",
          triggered_gate: triggeredGate,
          ...(bf.t_start_s != null ? { t_start_s: bf.t_start_s } : {}),
        },
      });
    }

    for (const missing of evaluation?.missing_required_checks ?? []) {
      const ruleId = "coverage.required_check_missing";
      ensureRule(ruleId, "Required flight check area was not evaluated", "error");
      results.push({
        ruleId,
        level: "error",
        message: { text: `Required check not evaluated: ${missing}` },
        locations: [{ physicalLocation: { artifactLocation: { uri } } }],
        partialFingerprints: { "flightassistant/v1": `${ruleId}:${missing}:${uri}` },
        properties: {
          ...baseProps(),
          source: "coverage",
          triggered_gate: true,
          missing_check: missing,
        },
      });
    }

    const failedOnNotEvaluated = Boolean(
      evaluation?.failure_reasons.some((r) => r.startsWith("fail-on-not-evaluated:"))
    );
    if (failedOnNotEvaluated) {
      for (const gap of evaluation?.not_evaluated ?? []) {
        const ruleId = "coverage.not_evaluated";
        ensureRule(ruleId, "Telemetry area was not evaluated", "error");
        results.push({
          ruleId,
          level: "error",
          message: { text: `Area not evaluated: ${gap}` },
          locations: [{ physicalLocation: { artifactLocation: { uri } } }],
          partialFingerprints: { "flightassistant/v1": `${ruleId}:${gap}:${uri}` },
          properties: {
            ...baseProps(),
            source: "coverage",
            triggered_gate: true,
            not_evaluated_area: gap,
          },
        });
      }
    }
  }

  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "FlightAssistant",
            informationUri: "https://flightassistant.app",
            version: cliVersion,
            rules: Array.from(rulesById.values()),
          },
        },
        results,
        properties: {
          flight_ids: Array.from(flightIds),
          analyzer_versions: Array.from(analyzerVersions),
        },
      },
    ],
  };
}
