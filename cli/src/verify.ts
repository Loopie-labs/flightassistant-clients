/**
 * Formatting and evaluation helpers for `fa verify` (fix verification against a recorded verdict).
 */

import type { VerifyFixResult } from "@flightassistant/client";
import { formatTable, type Styler } from "./ansi.js";

export interface VerifyEvaluation {
  status: string;
  passed: boolean;
  flight_id: string;
  verdict_flight_id: string;
  verdict_id?: string;
  why?: string | null;
  results: NonNullable<VerifyFixResult["results"]>;
  other_verdicts?: VerifyFixResult["other_verdicts"];
}

export function buildVerifyEvaluation(
  result: VerifyFixResult,
  meta: { flightId: string; verdictFlightId: string; verdictId?: string }
): VerifyEvaluation {
  if (!result || typeof result.status !== "string" || !result.status) {
    throw new Error("The server's answer has no status, so nothing is known about the fix.");
  }
  const status = result.status;
  return {
    status,
    passed: status === "fixed",
    flight_id: meta.flightId,
    verdict_flight_id: meta.verdictFlightId,
    ...(meta.verdictId ? { verdict_id: meta.verdictId } : {}),
    ...(result.why ? { why: result.why } : {}),
    results: Array.isArray(result.results) ? result.results : [],
    ...(result.other_verdicts && result.other_verdicts.length > 0
      ? { other_verdicts: result.other_verdicts }
      : {}),
  };
}

const ONE_FLIGHT = "The problem was not seen on this one flight. A problem that comes and goes needs more flights.";

function statusLabel(status: string): string {
  switch (status) {
    case "fixed":
      return "FIXED";
    case "still_there":
      return "STILL THERE";
    case "change_not_made":
      return "CHANGE NOT MADE";
    case "not_tested":
      return "NOT TESTED";
    default:
      return status.toUpperCase();
  }
}

function formatVal(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "number") return Number.isFinite(value) ? String(Number(value.toPrecision(5))) : String(value);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function mdCell(value: unknown, max = 120): string {
  const text = formatVal(value).replace(/\s+/g, " ").trim();
  const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return clipped.replace(/\|/g, "\\|");
}

export function formatVerifyMarkdown(ev: VerifyEvaluation, webUrl?: string): string {
  const badge = statusLabel(ev.status);
  const lines: string[] = [
    `## FlightAssistant Fix Verification: **${badge}**`,
    "",
    `- **Flight checked:** \`${ev.flight_id}\`${webUrl ? ` ([open](${webUrl}))` : ""}`,
    `- **Against verdict on:** \`${ev.verdict_flight_id}\`${ev.verdict_id ? ` (verdict \`${ev.verdict_id}\`)` : ""}`,
  ];
  if (ev.why) {
    lines.push(`- **Reason:** ${mdCell(ev.why, 500)}`);
  }
  if (ev.passed) lines.push("", ONE_FLIGHT);

  if (ev.results.length > 0) {
    lines.push("", "| Expectation | Kind | Outcome | Before | This Flight | Notes |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const r of ev.results) {
      lines.push(
        `| ${mdCell(r.expectation, 90)} | \`${mdCell(r.kind, 30)}\` | **${mdCell(r.outcome, 20)}** | ${mdCell(r.before, 30)} | ${mdCell(r.measured, 30)} | ${mdCell(r.why ?? "", 80)} |`
      );
    }
  }

  if (ev.other_verdicts && ev.other_verdicts.length > 0) {
    lines.push("", "**Other verdicts on the earlier flight:**");
    for (const o of ev.other_verdicts) {
      lines.push(`- \`${o.verdict_id}\`: ${mdCell(o.problem, 300)}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function formatVerifyHuman(ev: VerifyEvaluation, styler: Styler, webUrl?: string): string {
  const badge = statusLabel(ev.status);
  const styledBadge = ev.passed ? styler.green(badge) : styler.red(badge);
  const lines: string[] = [
    `${styler.bold("FlightAssistant Fix Verification")} — ${styledBadge}`,
    `Flight checked:   ${ev.flight_id}${webUrl ? ` (${webUrl})` : ""}`,
    `Verdict flight:   ${ev.verdict_flight_id}${ev.verdict_id ? ` [${ev.verdict_id}]` : ""}`,
  ];
  if (ev.why) {
    lines.push(`Reason:           ${ev.why}`);
  }
  if (ev.passed) lines.push(ONE_FLIGHT);
  if (ev.results.length > 0) {
    lines.push("");
    const rows = ev.results.map((r) => [
      formatVal(r.expectation).slice(0, 48),
      formatVal(r.outcome),
      formatVal(r.before).slice(0, 20),
      formatVal(r.measured).slice(0, 20),
      formatVal(r.why ?? "").slice(0, 44),
    ]);
    lines.push(formatTable(["EXPECTATION", "OUTCOME", "BEFORE", "NOW", "NOTES"], rows, styler).trimEnd());
  }
  return lines.join("\n") + "\n";
}
