import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FlightReport } from "@flightassistant/client";
import { commandUsageText, parseCliArgs } from "../args.js";
import { runCli } from "../cli.js";
import { evaluateGate } from "../report-filter.js";
import { buildSarifLog } from "../sarif.js";
import { buildVerifyEvaluation, formatVerifyMarkdown } from "../verify.js";

function makeReport(overrides: Partial<FlightReport> = {}): FlightReport {
  return {
    flight_id: "flt-001",
    generated_at: "2026-12-27T00:00:00Z",
    analyzer_version: "2.5.0",
    verdict: "finding",
    summary: { headline: "Test flight", duration_s: 120, vehicle_type: "quadrotor" },
    findings: [
      {
        id: "vibration.imu_high",
        severity: "high",
        confidence: "high",
        title: "High IMU vibration",
        t_start_s: 12.5,
        t_end_s: 45.0,
        detail: "Accel vibration peaked at 38 m/s^2.",
      },
      {
        id: "battery.sag_minor",
        severity: "medium",
        confidence: "medium",
        title: "Moderate voltage sag",
        t_start_s: 80.0,
        detail: "Cell minimum 3.55V.",
      },
    ],
    observations: [],
    recommended_actions: [],
    coverage: {
      complete: false,
      evaluated: ["attitude", "vibration", "navigation.geofence"],
      not_logged: ["battery_status"],
      incomplete: [],
      not_applicable: ["fixed_wing"],
      not_exercised: ["offboard.setpoint"],
    },
    limitations: [],
    ...overrides,
  };
}

test("evaluateGate requireChecks passes when all matching checks are evaluated", () => {
  const ev = evaluateGate(makeReport(), {
    failOn: "none",
    requireChecks: ["attitude", "navigation.*"],
  });
  assert.equal(ev.failed, false);
  assert.deepEqual(ev.missing_required_checks, []);
});

test("evaluateGate requireChecks fails on not_logged, not_exercised, or absent checks", () => {
  const ev = evaluateGate(makeReport(), {
    failOn: "none",
    requireChecks: ["battery_*", "offboard.*", "estimator.ekf2"],
  });
  assert.equal(ev.failed, true);
  assert.equal(ev.missing_required_checks.length, 3);
  assert.ok(ev.missing_required_checks.some((s) => s.includes("battery_status (not_logged)")));
  assert.ok(ev.missing_required_checks.some((s) => s.includes("offboard.setpoint (not_exercised)")));
  assert.ok(ev.missing_required_checks.some((s) => s.includes("estimator.ekf2 (not_evaluated)")));
  assert.equal(ev.annotations.filter((a) => a.level === "error").length, 3);
});

test("buildSarifLog emits SARIF 2.1.0, excludes waived findings, and includes missing checks", () => {
  const report = makeReport();
  const evaluation = evaluateGate(report, {
    failOn: "none",
    ignore: ["vibration.*"],
    requireChecks: ["offboard.*"],
  });
  const sarif = buildSarifLog(
    [{ report, filePath: "./flight-logs/test.ulg", evaluation }],
    "1.8.0"
  );

  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs.length, 1);
  assert.equal(sarif.runs[0].tool.driver.name, "FlightAssistant");
  assert.equal(sarif.runs[0].tool.driver.version, "1.8.0");

  const ruleIds = sarif.runs[0].results.map((r) => r.ruleId);
  // vibration.imu_high was waived; battery.sag_minor + coverage gap remain
  assert.ok(!ruleIds.includes("vibration.imu_high"));
  assert.ok(ruleIds.includes("battery.sag_minor"));
  assert.ok(ruleIds.includes("coverage.required_check_missing"));

  const bat = sarif.runs[0].results.find((r) => r.ruleId === "battery.sag_minor")!;
  assert.equal(bat.level, "warning");
  assert.equal(bat.locations[0].physicalLocation.artifactLocation.uri, "flight-logs/test.ulg");
  assert.equal(bat.properties.analyzer_version, "2.5.0");

  // Absolute paths outside cwd are normalized to a clean relative URI (no leading slash)
  const sarifAbs = buildSarifLog([{ report, filePath: "/tmp/some-runner/after.ulg" }], "1.8.0");
  const uriAbs = sarifAbs.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri;
  assert.ok(!uriAbs.startsWith("/") && !uriAbs.startsWith(".."));
  assert.equal(uriAbs, "flights/after.ulg");
});

test("commandUsageText returns verify help and requireChecks reports not_applicable", () => {
  assert.match(commandUsageText("verify"), /--verdict-flight/);
  const ev = evaluateGate(makeReport(), { failOn: "none", requireChecks: ["fixed_wing"] });
  assert.equal(ev.failed, true);
  assert.ok(ev.missing_required_checks.includes("fixed_wing (not_applicable)"));
});

test("parseCliArgs parses --require-checks, --sarif, and verify command flags", () => {
  const p1 = parseCliArgs([
    "analyze",
    "flight.ulg",
    "--require-checks",
    "navigation.*,offboard.*",
    "--sarif",
    "out/results.sarif",
  ]);
  assert.deepEqual(p1.requireChecks, ["navigation.*", "offboard.*"]);
  assert.equal(p1.sarifOut, "out/results.sarif");

  const p2 = parseCliArgs([
    "verify",
    "after.ulg",
    "--verdict-flight",
    "flt-before",
    "--verdict-id",
    "vrd-123",
    "--md",
  ]);
  assert.equal(p2.command, "verify");
  assert.equal(p2.positional[0], "after.ulg");
  assert.equal(p2.verdictFlight, "flt-before");
  assert.equal(p2.verdictId, "vrd-123");
  assert.equal(p2.outputFormat, "markdown");
});

test("buildVerifyEvaluation and formatVerifyMarkdown handle fixed and still_there statuses", () => {
  const fixedEv = buildVerifyEvaluation(
    {
      status: "fixed",
      results: [
        {
          expectation: "Peak accel vibration stays below 25 m/s^2",
          kind: "metric",
          outcome: "met",
          before: 38.2,
          measured: 11.4,
        },
      ],
    },
    { flightId: "flt-2", verdictFlightId: "flt-1" }
  );
  assert.equal(fixedEv.passed, true);
  const mdFixed = formatVerifyMarkdown(fixedEv, "https://flightassistant.app/flights/flt-2");
  assert.match(mdFixed, /\*\*FIXED\*\*/);
  assert.match(mdFixed, /38\.2/);
  assert.match(mdFixed, /11\.4/);

  const notTestedEv = buildVerifyEvaluation(
    { status: "not_tested", why: "Different vehicle hardware ID", results: [] },
    { flightId: "flt-3", verdictFlightId: "flt-1" }
  );
  assert.equal(notTestedEv.passed, false);
  assert.match(formatVerifyMarkdown(notTestedEv), /\*\*NOT TESTED\*\*/);
  assert.match(formatVerifyMarkdown(notTestedEv), /Different vehicle hardware ID/);
});

test("fa verify calls POST /tools/verify_fix, writes --eval-out, and exits 0 (fixed) vs 3 (still_there)", async () => {
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.method === "POST" && req.url === "/v1/tools/verify_fix") {
      received.push(body);
      const isFixed = body.flight_id === "flt-fixed";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          result: {
            status: isFixed ? "fixed" : "still_there",
            results: [
              {
                expectation: "Peak vibration < 25 m/s^2",
                kind: "metric",
                outcome: isFixed ? "met" : "not_met",
                before: 38.2,
                measured: isFixed ? 11.4 : 36.9,
              },
            ],
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-verify-test-"));

  try {
    const evalPath = path.join(tmpDir, "verify-eval.json");
    let out1 = "";
    const rc1 = await runCli(
      ["verify", "flt-fixed", "--verdict-flight", "flt-orig", "--md", "--eval-out", evalPath],
      {
        env: {
          FLIGHTASSISTANT_API_KEY: "fi_test_key",
          FLIGHTASSISTANT_API_URL: `http://127.0.0.1:${port}/v1`,
          FLIGHTASSISTANT_NO_UPDATE_CHECK: "1",
        },
        stdout: (s) => { out1 += s; },
        stderr: () => {},
        isTty: false,
      }
    );
    assert.equal(rc1, 0);
    assert.match(out1, /\*\*FIXED\*\*/);
    const saved = JSON.parse(fs.readFileSync(evalPath, "utf8"));
    assert.equal(saved.status, "fixed");
    assert.equal(saved.passed, true);
    assert.equal(received[0].flight_id, "flt-fixed");
    assert.equal(received[0].verdict_flight_id, "flt-orig");

    let out2 = "";
    const rc2 = await runCli(
      ["verify", "flt-still-bad", "--verdict-flight", "flt-orig", "--json"],
      {
        env: {
          FLIGHTASSISTANT_API_KEY: "fi_test_key",
          FLIGHTASSISTANT_API_URL: `http://127.0.0.1:${port}/v1`,
          FLIGHTASSISTANT_NO_UPDATE_CHECK: "1",
        },
        stdout: (s) => { out2 += s; },
        stderr: () => {},
        isTty: false,
      }
    );
    assert.equal(rc2, 3);
    assert.equal(JSON.parse(out2).status, "still_there");
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
