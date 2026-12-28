/**
 * SARIF 2.1.0 serializer for FlightAssistant flight reports and CI gate evaluations.
 * Compatible with GitHub Code Scanning (`github/codeql-action/upload-sarif`) and audit archives.
 */

import { basename, isAbsolute, relative } from "node:path";
import type { FlightReport } from "@flightassistant/client";
import { normalizeSeverity, type GateEvaluation } from "./report-filter.js";

export interface SarifEntry {
  report: FlightReport;
  filePath?: string;
  evaluation?: GateEvaluation;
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
  }>;
}

const SARIF_SCHEMA =
  "https://json.schemastore.org/sarif-2.1.0.json";

function severityToSarifLevel(severity: string): "error" | "warning" | "note" {
  const norm = normalizeSeverity(severity);
  if (norm === "critical" || norm === "high") return "error";
  if (norm === "medium") return "warning";
  return "note";
}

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

export function buildSarifLog(entries: readonly SarifEntry[], cliVersion: string): SarifLog {
  const rulesById = new Map<string, SarifRule>();
  const results: SarifResult[] = [];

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
    const { report, filePath, evaluation } = entry;
    const uri = normalizeArtifactUri(filePath, report.flight_id);
    const ignoredIds = new Set(
      (evaluation?.ignored_findings ?? []).map((f) => `${f.source}:${f.id}:${f.t_start_s ?? ""}`)
    );

    for (const f of report.findings ?? []) {
      const ruleId = f.id || f.title || "flightassistant.finding";
      const key = `report:${ruleId}:${f.t_start_s ?? ""}`;
      if (ignoredIds.has(key)) continue;

      const level = severityToSarifLevel(f.severity);
      ensureRule(ruleId, f.title || ruleId, level);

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
        properties: {
          flight_id: report.flight_id,
          analyzer_version: report.analyzer_version ?? null,
          severity: normalizeSeverity(f.severity),
          source: "report",
          ...(f.t_start_s != null ? { t_start_s: f.t_start_s } : {}),
          ...(f.t_end_s != null ? { t_end_s: f.t_end_s } : {}),
        },
      });
    }

    for (const bf of report.boundary?.findings ?? []) {
      const ruleId = bf.id || "boundary.finding";
      const key = `boundary:${ruleId}:${bf.t_start_s ?? ""}`;
      if (ignoredIds.has(key)) continue;

      const level = severityToSarifLevel(bf.severity);
      const title = bf.summary || bf.title || ruleId;
      ensureRule(ruleId, title, level);

      const ts =
        bf.t_start_s != null && Number.isFinite(bf.t_start_s)
          ? ` (t=${bf.t_start_s.toFixed(1)}s)`
          : "";
      results.push({
        ruleId,
        level,
        message: { text: `${title}${ts}` },
        locations: [{ physicalLocation: { artifactLocation: { uri } } }],
        properties: {
          flight_id: report.flight_id,
          analyzer_version: report.analyzer_version ?? null,
          severity: normalizeSeverity(bf.severity),
          source: "boundary",
          ...(bf.t_start_s != null ? { t_start_s: bf.t_start_s } : {}),
        },
      });
    }

    for (const missing of evaluation?.missing_required_checks ?? []) {
      const ruleId = "coverage.required_check_missing";
      ensureRule(ruleId, "Required flight check was not evaluated", "error");
      results.push({
        ruleId,
        level: "error",
        message: { text: `Required check not evaluated: ${missing}` },
        locations: [{ physicalLocation: { artifactLocation: { uri } } }],
        properties: {
          flight_id: report.flight_id,
          analyzer_version: report.analyzer_version ?? null,
          severity: "high",
          source: "coverage",
          missing_check: missing,
        },
      });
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
      },
    ],
  };
}
