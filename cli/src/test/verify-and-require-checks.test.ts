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
      evaluated: ["flight_context", "estimator", "propulsion", "crash", "control", "vibration", "navigation", "configuration"],
      not_logged: ["electrical"],
      incomplete: ["sensor_health"],
      not_applicable: ["fixed_wing", "vtol"],
    },
    limitations: [],
    ...overrides,
  };
}

const missing = (requireChecks: string[]) =>
  evaluateGate(makeReport(), { failOn: "none", requireChecks }).missing_required_checks;

test("a required area that was evaluated passes, by name or by pattern", () => {
  const ev = evaluateGate(makeReport(), { failOn: "none", requireChecks: ["control", "nav*"] });
  assert.equal(ev.failed, false);
  assert.deepEqual(ev.missing_required_checks, []);
});

test("a required area that was not logged or not finished fails, with the reason", () => {
  assert.deepEqual(missing(["electrical", "sensor_*"]), ["electrical (not_logged)", "sensor_health (incomplete)"]);
});

test("a name the report does not have fails and says which names it has", () => {
  const ev = evaluateGate(makeReport(), { failOn: "none", requireChecks: ["attitude"] });
  assert.equal(ev.failed, true);
  assert.match(ev.failure_reasons[0], /attitude.*no such area.*control, vibration.*electrical.*fixed_wing/);
  assert.match(ev.annotations[0].message, /control, vibration/);
});

test("an area that does not apply fails only when it is asked for by name", () => {
  assert.deepEqual(missing(["fixed_wing"]), ["fixed_wing (not_applicable)"]);
  assert.deepEqual(missing(["*"]), ["electrical (not_logged)", "sensor_health (incomplete)"]);
});

test("parseCliArgs parses --require-checks, --vehicle and verify command flags", () => {
  const p1 = parseCliArgs([
    "analyze",
    "flight.ulg",
    "--require-checks",
    "navigation, control",
    "--vehicle",
    "sim-x500",
  ]);
  assert.deepEqual(p1.requireChecks, ["navigation", "control"]);
  assert.equal(p1.vehicle, "sim-x500");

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
  assert.match(mdFixed, /not seen on this one flight/);

  const notTestedEv = buildVerifyEvaluation(
    { status: "not_tested", why: "Different vehicle hardware ID", results: [] },
    { flightId: "flt-3", verdictFlightId: "flt-1" }
  );
  assert.equal(notTestedEv.passed, false);
  assert.match(formatVerifyMarkdown(notTestedEv), /\*\*NOT TESTED\*\*/);
  assert.match(formatVerifyMarkdown(notTestedEv), /Different vehicle hardware ID/);
  assert.doesNotMatch(formatVerifyMarkdown(notTestedEv), /this one flight/);
  // An answer we do not understand is an error, not "not tested".
  assert.throws(() => buildVerifyEvaluation({} as never, { flightId: "a", verdictFlightId: "b" }), /no status/);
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

test("--vehicle travels with the upload, by presigned address and by multipart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-vehicle-test-"));
  const log = path.join(tmpDir, "after.ulg");
  fs.writeFileSync(log, Buffer.concat([Buffer.from([0x55, 0x4c, 0x6f, 0x67, 0x01, 0x12, 0x35, 0x01]), Buffer.alloc(64)]));
  for (const presigned of [true, false]) {
    const seen: string[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const base = `http://${req.headers.host}`;
      if (req.method === "PUT") return send(200, {});
      if (req.url === "/v1/tools/verify_fix") return send(200, { result: { status: "fixed", results: [] } });
      if (req.url === "/v1/flights/f2/process") return send(202, { id: "f2", status: "ready" });
      const text = Buffer.concat(chunks).toString("latin1");
      if (!presigned && String(req.headers["content-type"]).includes("json")) {
        return send(501, { error: { code: "uploads_unavailable", message: "no storage" } });
      }
      seen.push(text);
      return presigned
        ? send(201, { id: "f2", status: "awaiting_upload", upload: { url: `${base}/put`, method: "PUT", headers: {} } })
        : send(202, { id: "f2", status: "ready" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const run = (args: string[]) =>
        runCli(["verify", log, "--verdict-flight", "f1", "--quiet", ...args], {
          env: { FLIGHTASSISTANT_API_KEY: "fi_test_key", FLIGHTASSISTANT_API_URL: `http://127.0.0.1:${port}/v1`, FLIGHTASSISTANT_NO_UPDATE_CHECK: "1" },
          stdout: () => {},
          stderr: () => {},
          isTty: false,
        });
      assert.equal(await run(["--vehicle", "sim-x500"]), 0);
      assert.equal(await run([]), 0);
      assert.match(seen[0], /"vehicle_id":"sim-x500"/);
      assert.doesNotMatch(seen[1], /manifest/);
    } finally {
      server.close();
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("--vehicle is refused for a flight that exists already", async () => {
  let said = "";
  const code = await runCli(["verify", "flt-2", "--verdict-flight", "flt-1", "--vehicle", "sim-x500"], {
    env: { FLIGHTASSISTANT_API_KEY: "fi_test_key", FLIGHTASSISTANT_NO_UPDATE_CHECK: "1" },
    stdout: () => {},
    stderr: (s) => { said += s; },
    isTty: false,
  });
  assert.equal(code, 2);
  assert.match(said, /being uploaded/);
});

test("verify and compare wait while the server loads an older flight, and give up at --timeout", async () => {
  let refusals = 0;
  let calls = 0;
  let code = "flight_not_ready";
  const server = http.createServer((req, res) => {
    req.resume();
    calls += 1;
    if (refusals-- > 0) {
      res.writeHead(409, { "Content-Type": "application/json", "Retry-After": "5" });
      res.end(JSON.stringify({ error: { code, message: "not now" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url?.endsWith("verify_fix") ? { result: { status: "fixed", results: [] } } : {}));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const waits: number[] = [];
  const run = (args: string[]) => {
    calls = 0;
    waits.length = 0;
    return runCli(args, {
      env: {
        FLIGHTASSISTANT_API_KEY: "fi_test_key",
        FLIGHTASSISTANT_API_URL: `http://127.0.0.1:${port}/v1`,
        FLIGHTASSISTANT_NO_UPDATE_CHECK: "1",
      },
      stdout: () => {},
      stderr: () => {},
      isTty: false,
      sleep: async (ms: number) => { waits.push(ms); },
    });
  };
  try {
    for (const args of [["verify", "later", "--verdict-flight", "old"], ["compare", "old", "later", "--json"]]) {
      refusals = 2;
      assert.equal(await run(args), 0, args[0]);
      assert.deepEqual(waits, [5000, 5000]);
    }
    refusals = 9;
    assert.equal(await run(["verify", "later", "--verdict-flight", "old", "--timeout", "3"]), 1);
    assert.equal(calls, 1, "the next try would come after the timeout");
    refusals = 1;
    code = "flight_failed";
    assert.equal(await run(["verify", "later", "--verdict-flight", "old"]), 1);
    assert.equal(calls, 1, "a flight that failed does not get better by waiting");
  } finally {
    server.close();
  }
});
