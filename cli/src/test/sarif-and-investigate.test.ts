import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FlightReport } from "@flightassistant/client";
import { parseCliArgs } from "../args.js";
import { runCli } from "../cli.js";
import { generateCompletionScript } from "../completions.js";
import { buildInvestigateUrl } from "../investigate-link.js";
import { evaluateGate } from "../report-filter.js";
import { formatHumanReport, formatMarkdownReport } from "../report-format.js";
import { buildSarifLog } from "../sarif.js";

function makeReport(overrides: Partial<FlightReport> = {}): FlightReport {
  return {
    flight_id: "flt-001",
    generated_at: "2026-12-28T00:00:00Z",
    analyzer_version: "2.6.0",
    verdict: "finding",
    summary: { headline: "Test flight", duration_s: 120, vehicle_type: "quadrotor" },
    findings: [
      {
        id: "vibration.imu_high",
        severity: "high",
        confidence: "high",
        aspect: "vibration",
        title: "High IMU vibration",
        t_start_s: 12.5,
        t_end_s: 45.0,
        detail: "Accel vibration peaked at 38 m/s^2.",
      },
      {
        id: "battery.sag_minor",
        severity: "medium",
        confidence: "medium",
        aspect: "electrical",
        title: "Moderate voltage sag",
        t_start_s: 80.0,
        detail: "Cell minimum 3.55V.",
      },
    ],
    observations: [],
    recommended_actions: [],
    coverage: {
      complete: false,
      evaluated: ["flight_context", "control", "vibration", "navigation"],
      not_logged: ["electrical"],
      incomplete: [],
      not_applicable: ["fixed_wing", "vtol"],
    },
    limitations: [],
    ...overrides,
  };
}

test("buildInvestigateUrl returns undefined on passing gates and builds a focused deep-link on failure", () => {
  const report = makeReport();
  const passing = evaluateGate(report, { failOn: "critical" });
  assert.equal(buildInvestigateUrl("https://flightassistant.app/flights/flt-001", report, passing), undefined);

  const failing = evaluateGate(report, {
    failOn: "high",
    requireChecks: ["electrical"],
  });
  const link = buildInvestigateUrl(
    "https://flightassistant.app/flights/flt-001",
    report,
    failing,
    { findings_diff: { new_in_b: [{ id: "vibration.imu_high" }] } }
  );
  assert.ok(link);
  const url = new URL(link);
  assert.equal(url.pathname, "/flights/flt-001");
  assert.equal(url.searchParams.get("chat"), "new");
  assert.equal(url.searchParams.get("tab"), "findings");
  assert.equal(url.searchParams.get("finding"), "vibration.imu_high");
  assert.equal(url.searchParams.get("t"), "12.5");
  assert.equal(url.searchParams.get("focusId"), "vibration.imu_high");
  assert.equal(url.searchParams.get("focusAspect"), "vibration");
  assert.equal(url.searchParams.get("focusStart"), "12.50");
  assert.equal(url.searchParams.get("focusEnd"), "45.00");
  const msg = url.searchParams.get("message") ?? "";
  assert.match(msg, /CI gate failed on flight flt-001/);
  assert.match(msg, /vibration\.imu_high/);
  assert.match(msg, /Missing required checks: electrical \(not_logged\)/);
  assert.match(msg, /New vs baseline: vibration\.imu_high/);
  assert.match(msg, /save a verdict/);
});

test("buildInvestigateUrl routes boundary findings to tab=boundary and skips waived findings", () => {
  const report = makeReport({
    boundary: {
      tier: 2,
      verdict: {
        origin: "companion",
        confidence: "high",
        tier: 2,
        evidence: [],
        contributing: [],
        ruled_out: [],
        not_evaluated: [],
        rosout_context: [],
      },
      findings: [
        {
          id: "offboard.stream_gap",
          analyzer: "offboard",
          severity: "critical",
          t_start_s: 30.2,
          summary: "Setpoint stream gap",
          evidence: [],
          tier: 2,
          coverage: {},
        },
      ],
      analyzers: {},
      coverage: {},
    },
  });
  const ev = evaluateGate(report, { failOn: "high", ignore: ["vibration.*"] });
  const link = buildInvestigateUrl("https://flightassistant.app/flights/flt-001", report, ev);
  assert.ok(link);
  const url = new URL(link);
  assert.equal(url.searchParams.get("tab"), "boundary");
  assert.equal(url.searchParams.get("focusId"), "offboard.stream_gap");
  assert.equal(url.searchParams.get("finding"), null);
  assert.doesNotMatch(url.searchParams.get("message") ?? "", /vibration\.imu_high/);
});

test("SARIF emits error only for gate-failing items and note for non-gating items on passing gates", () => {
  const report = makeReport();
  const passing = evaluateGate(report, { failOn: "none" });
  const passSarif = buildSarifLog(
    [{ report, filePath: "./logs/hover.ulg", evaluation: passing, inputSha256: "abc123" }],
    "1.9.0"
  );
  assert.equal(passSarif.version, "2.1.0");
  assert.equal(passSarif.runs[0].results.length, 2);
  for (const res of passSarif.runs[0].results) {
    assert.equal(res.level, "note");
    assert.equal(res.properties.triggered_gate, false);
    assert.equal(res.properties.input_sha256, "abc123");
    assert.equal(res.properties.analyzer_version, "2.6.0");
    assert.equal(res.locations[0].physicalLocation.artifactLocation.uri, "logs/hover.ulg");
  }

  const failing = evaluateGate(report, {
    failOn: "high",
    failOnNotEvaluated: true,
    requireChecks: ["electrical"],
  });
  const failSarif = buildSarifLog(
    [
      {
        report,
        filePath: "/outside/tmp/hover.ulg",
        evaluation: failing,
        investigateUrl: "https://flightassistant.app/flights/flt-001?chat=new",
      },
    ],
    "1.9.0"
  );
  const byRule = new Map(failSarif.runs[0].results.map((r) => [r.ruleId, r]));
  assert.equal(byRule.get("vibration.imu_high")?.level, "error");
  assert.equal(byRule.get("vibration.imu_high")?.properties.triggered_gate, true);
  assert.equal(byRule.get("vibration.imu_high")?.locations[0].physicalLocation.artifactLocation.uri, "flights/hover.ulg");
  assert.equal(byRule.get("battery.sag_minor")?.level, "note");
  assert.equal(byRule.get("battery.sag_minor")?.properties.triggered_gate, false);
  assert.equal(byRule.get("coverage.required_check_missing")?.level, "error");
  assert.equal(byRule.get("coverage.not_evaluated")?.level, "error");
  assert.equal(
    byRule.get("vibration.imu_high")?.properties.investigate_url,
    "https://flightassistant.app/flights/flt-001?chat=new"
  );
});

test("SARIF omits waived findings and uses warning (not error) when no gate rules ran", () => {
  const report = makeReport();
  const waived = evaluateGate(report, { failOn: "high", ignore: ["vibration.*"] });
  const waivedSarif = buildSarifLog([{ report, evaluation: waived }], "1.9.0");
  assert.deepEqual(
    waivedSarif.runs[0].results.map((r) => r.ruleId),
    ["battery.sag_minor"]
  );
  assert.equal(waivedSarif.runs[0].results[0].level, "note");

  const ungatedSarif = buildSarifLog([{ report }], "1.9.0");
  const levels = Object.fromEntries(ungatedSarif.runs[0].results.map((r) => [r.ruleId, r.level]));
  assert.equal(levels["vibration.imu_high"], "warning");
  assert.equal(levels["battery.sag_minor"], "note");
});

test("report formatters show investigation handoff only when gate fails", () => {
  const report = makeReport();
  const passing = evaluateGate(report, { failOn: "none" });
  assert.doesNotMatch(
    formatMarkdownReport(report, { evaluation: passing }),
    /Investigate this failure/
  );
  assert.doesNotMatch(
    formatHumanReport(report, { evaluation: passing }),
    /Investigate:/
  );

  const failing = {
    ...evaluateGate(report, { failOn: "high" }),
    investigate_url: "https://flightassistant.app/flights/flt-001?chat=new&message=hi",
  };
  const md = formatMarkdownReport(report, { evaluation: failing });
  assert.match(md, /### Investigate this failure/);
  assert.match(md, /Open in FlightAssistant Web Chat/);
  assert.match(md, /fa timeline flt-001/);
  assert.match(md, /fa verify <fixed\.ulg> --verdict-flight flt-001/);
  assert.match(formatHumanReport(report, { evaluation: failing }), /Investigate: https:\/\/flightassistant\.app\/flights\/flt-001/);
});

test("parseCliArgs and shell completions include --sarif on analyze only", () => {
  const parsed = parseCliArgs(["analyze", "a.ulg", "--sarif", "out/results.sarif"]);
  assert.equal(parsed.sarif, "out/results.sarif");
  assert.match(generateCompletionScript("bash"), /--sarif/);
  assert.match(generateCompletionScript("fish"), /-l sarif/);
  const zsh = generateCompletionScript("zsh");
  const reportBlock = zsh.slice(zsh.indexOf("report|findings)"), zsh.indexOf("completion)"));
  assert.doesNotMatch(reportBlock, /--sarif/);
});

test("end-to-end fa analyze writes enriched eval.json, gate-aware SARIF, and investigate_url", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-sarif-e2e-"));
  const ulogPath = path.join(dir, "bad.ulg");
  const evalPath = path.join(dir, "eval.json");
  const sarifPath = path.join(dir, "results.sarif");
  const ulogBytes = Buffer.concat([Buffer.from("ULog\x01\x12\x35\x01", "binary"), Buffer.alloc(16, 0x42)]);
  fs.writeFileSync(ulogPath, ulogBytes);
  const expectedSha = createHash("sha256").update(ulogBytes).digest("hex");

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    for await (const _chunk of req) {
      // drain
    }
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname === "/v1/flights") {
      res.writeHead(201);
      res.end(
        JSON.stringify({
          id: "flt-e2e",
          status: "awaiting_upload",
          filename: "bad.ulg",
          source: "api",
          created_at: "2026-12-28T00:00:00Z",
          upload: {
            url: `http://127.0.0.1:${(server.address() as { port: number }).port}/upload/flt-e2e`,
            method: "PUT",
            headers: {},
            expires_at: "2099-01-01T00:00:00Z",
            max_bytes: 1000000,
          },
          links: { self: "/v1/flights/flt-e2e", report: "/v1/flights/flt-e2e/report", topics: "", plots: "", process: "/v1/flights/flt-e2e/process" },
        })
      );
      return;
    }
    if (req.method === "PUT" && url.pathname === "/upload/flt-e2e") {
      res.writeHead(200);
      res.end("{}");
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/flights/flt-e2e/process") {
      res.writeHead(202);
      res.end(JSON.stringify({ id: "flt-e2e", status: "ready", filename: "bad.ulg", source: "api", created_at: "2026-12-28T00:00:00Z", links: { self: "", report: "", topics: "", plots: "" } }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/flights/flt-e2e/report") {
      res.writeHead(200);
      res.end(JSON.stringify(makeReport({ flight_id: "flt-e2e" })));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  let stdout = "";
  let stderr = "";
  try {
    const code = await runCli(
      [
        "analyze",
        ulogPath,
        "--fail-on",
        "high",
        "--eval-out",
        evalPath,
        "--sarif",
        sarifPath,
        "--json",
        "--quiet",
      ],
      {
        env: {
          FLIGHTASSISTANT_API_KEY: "fa_test",
          FLIGHTASSISTANT_API_URL: `http://127.0.0.1:${port}/v1`,
          FLIGHTASSISTANT_APP_URL: "https://flightassistant.app",
        },
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      }
    );
    assert.equal(code, 3, stderr);
    const out = JSON.parse(stdout);
    assert.match(out.investigate_url, /^https:\/\/flightassistant\.app\/flights\/flt-e2e\?chat=new/);

    const ev = JSON.parse(fs.readFileSync(evalPath, "utf8"));
    assert.equal(ev.flight_id, "flt-e2e");
    assert.equal(ev.analyzer_version, "2.6.0");
    assert.equal(ev.input_sha256, expectedSha);
    assert.equal(ev.investigate_url, out.investigate_url);

    const sarif = JSON.parse(fs.readFileSync(sarifPath, "utf8"));
    assert.equal(sarif.version, "2.1.0");
    const vib = sarif.runs[0].results.find((r: { ruleId: string }) => r.ruleId === "vibration.imu_high");
    const sag = sarif.runs[0].results.find((r: { ruleId: string }) => r.ruleId === "battery.sag_minor");
    assert.equal(vib.level, "error");
    assert.equal(vib.properties.input_sha256, expectedSha);
    assert.equal(sag.level, "note");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
