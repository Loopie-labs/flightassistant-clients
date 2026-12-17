import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runCli } from "../cli.js";
import { ULOG_MAGIC } from "../ulog.js";

const VALID_KEY = "fi_cli_test_key_123456";

describe("CLI end-to-end commands", () => {
  let tempDir: string;
  let validUlogPath: string;
  let invalidFilePath: string;
  let mockServer: Server;
  let apiBaseUrl: string;
  let originUrl: string;
  let crossOriginPlotServer: Server;
  let crossOriginPlotUrl: string;
  let crossOriginSawAuthHeader = false;
  let lastLabelPatch: string | null = null;
  let lastCreatedShareExpiry: unknown = undefined;
  let deletedIds: string[] = [];
  let feedbackBody: Record<string, unknown> | null = null;
  let lastDecodeBody: Record<string, unknown> | null = null;
  let lastQueryBody: Record<string, unknown> | null = null;
  let lastCompareBody: Record<string, unknown> | null = null;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fa-cli-cmd-test-"));
    validUlogPath = join(tempDir, "test_flight.ulg");
    invalidFilePath = join(tempDir, "not_a_log.ulg");
    await writeFile(validUlogPath, Buffer.concat([ULOG_MAGIC, Buffer.from("sample-ulog-bytes")]));
    await writeFile(invalidFilePath, "PLAIN TEXT");

    crossOriginPlotServer = http.createServer((req, res) => {
      if (req.headers.authorization) {
        crossOriginSawAuthHeader = true;
      }
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    });
    await new Promise<void>((resolve) => crossOriginPlotServer.listen(0, "127.0.0.1", resolve));
    const crossPort = (crossOriginPlotServer.address() as AddressInfo).port;
    crossOriginPlotUrl = `http://127.0.0.1:${crossPort}/external-plot.png`;

    let pollChecks = 0;

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const send = (status: number, body?: unknown) => {
        if (status === 204) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };

      if (req.method === "PUT" && url.pathname === "/r2-upload/flt-1") {
        for await (const _chunk of req) {
          // drain upload stream
        }
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.headers.authorization !== `Bearer ${VALID_KEY}`) {
        send(401, { error: { code: "unauthorized", message: "Invalid key" } });
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody && req.headers["content-type"]?.includes("application/json")
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : {};

      const port = (mockServer.address() as AddressInfo).port;

      if (req.method === "GET" && url.pathname === "/v1/flights") {
        send(200, {
          flights: [
            {
              id: "flt-1",
              status: "ready",
              filename: "test_flight.ulg",
              label: "Hover Check",
              source: "api",
              created_at: "2026-12-08T01:00:00Z",
              duration_seconds: 54.2,
              links: { self: "/v1/flights/flt-1", report: "/v1/flights/flt-1/report", topics: "/v1/flights/flt-1/topics", plots: "/v1/flights/flt-1/plots" },
            },
            {
              id: "flt-2",
              status: "processing",
              filename: "sitl_run.ulg",
              source: "api",
              created_at: "2026-12-08T02:00:00Z",
              links: { self: "/v1/flights/flt-2", report: "/v1/flights/flt-2/report", topics: "/v1/flights/flt-2/topics", plots: "/v1/flights/flt-2/plots" },
            },
          ],
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights") {
        if (typeof jsonBody.url === "string") {
          send(202, {
            id: "flt-url-1",
            status: "ready",
            filename: jsonBody.filename ?? "review_log.ulg",
            source: "api",
            created_at: "2026-12-08T03:00:00Z",
            links: { self: "/v1/flights/flt-url-1", report: "/v1/flights/flt-url-1/report", topics: "/v1/flights/flt-url-1/topics", plots: "/v1/flights/flt-url-1/plots" },
          });
          return;
        }
        send(201, {
          id: "flt-1",
          status: "awaiting_upload",
          filename: "test_flight.ulg",
          source: "api",
          created_at: "2026-12-08T01:00:00Z",
          upload: {
            url: `http://127.0.0.1:${port}/r2-upload/flt-1`,
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            expires_at: "2026-12-08T02:00:00Z",
            max_bytes: 536870912,
          },
          links: {
            self: "/v1/flights/flt-1",
            report: "/v1/flights/flt-1/report",
            topics: "/v1/flights/flt-1/topics",
            plots: "/v1/flights/flt-1/plots",
            process: "/v1/flights/flt-1/process",
          },
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/process") {
        pollChecks = 0;
        send(202, {
          id: "flt-1",
          status: "processing",
          filename: "test_flight.ulg",
          source: "api",
          created_at: "2026-12-08T01:00:00Z",
          links: { self: "/v1/flights/flt-1", report: "/v1/flights/flt-1/report", topics: "/v1/flights/flt-1/topics", plots: "/v1/flights/flt-1/plots" },
        });
        return;
      }

      if (req.method === "PATCH" && (url.pathname === "/v1/flights/flt-1" || url.pathname === "/v1/flights/flt-url-1")) {
        lastLabelPatch = String(jsonBody.label ?? "");
        send(200, {
          id: url.pathname.split("/").pop()!,
          status: "processing",
          filename: "test_flight.ulg",
          label: lastLabelPatch,
          source: "api",
          created_at: "2026-12-08T01:00:00Z",
          links: { self: "/v1/flights/flt-1", report: "/v1/flights/flt-1/report", topics: "/v1/flights/flt-1/topics", plots: "/v1/flights/flt-1/plots" },
        });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/v1/flights/flt-1") {
        deletedIds.push("flt-1");
        send(200, { deleted: true, id: "flt-1" });
        return;
      }

      if (req.method === "GET" && (url.pathname === "/v1/flights/flt-1" || url.pathname === "/v1/flights/flt-url-1")) {
        pollChecks++;
        const id = url.pathname.split("/").pop()!;
        send(200, {
          id,
          status: "ready",
          filename: id === "flt-url-1" ? "review_log.ulg" : "test_flight.ulg",
          label: lastLabelPatch ?? "Hover Check",
          source: "api",
          created_at: "2026-12-08T01:00:00Z",
          duration_seconds: 54.2,
          links: { self: `/v1/flights/${id}`, report: `/v1/flights/${id}/report`, topics: `/v1/flights/${id}/topics`, plots: `/v1/flights/${id}/plots` },
        });
        return;
      }

      if (req.method === "GET" && (url.pathname === "/v1/flights/flt-1/report" || url.pathname === "/v1/flights/flt-url-1/report")) {
        const id = url.pathname.split("/")[3];
        send(200, {
          flight_id: id,
          generated_at: "2026-12-08T01:00:05Z",
          verdict: "finding",
          score: 45,
          summary: { headline: "IMU fault followed by failsafe", duration_s: 54.2, vehicle_type: "Multicopter", airframe: "X500" },
          findings: [
            { id: "crash.log_ended_armed_airborne", title: "Log ended armed", severity: "critical", aspect: "crash", t_start_s: 54.0, detail: "Still airborne." },
            { id: "estimator.ekf_yaw_reset", title: "EKF yaw reset", severity: "medium", aspect: "estimator", t_start_s: 20.0, detail: "Yaw reset 18 deg." },
          ],
          observations: [],
          recommended_actions: ["Check IMU isolation."],
          coverage: { complete: false, evaluated: ["crash", "estimator"], not_logged: ["esc_status"], incomplete: [], not_applicable: [] },
          limitations: [],
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/shares") {
        lastCreatedShareExpiry = jsonBody.expires_in_days;
        send(201, {
          token: "shr_abc123",
          url: "https://flightassistant.app/r/shr_abc123",
          created_at: "2026-12-08T01:01:00Z",
          expires_at: jsonBody.expires_in_days === null ? null : "2026-12-15T01:01:00Z",
          revoked_at: null,
          view_count: 0,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/flights/flt-1/shares") {
        send(200, {
          data: [
            {
              token: "shr_abc123",
              url: "https://flightassistant.app/r/shr_abc123",
              created_at: "2026-12-08T01:01:00Z",
              expires_at: "2026-12-15T01:01:00Z",
              revoked_at: null,
              view_count: 4,
            },
          ],
        });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/v1/flights/flt-1/shares/shr_abc123") {
        send(204);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/flights/flt-1/topics") {
        send(200, {
          flight_id: "flt-1",
          topics: [
            { id: "vehicle_status_0", name: "vehicle_status", instance: 0, fields: ["timestamp", "nav_state", "arming_state"] },
          ],
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/flights/flt-1/topics/vehicle_status_0") {
        send(200, {
          flight_id: "flt-1",
          topic: "vehicle_status_0",
          fields: ["timestamp", "nav_state"],
          columns: ["timestamp", "nav_state"],
          total_rows: 2,
          returned_rows: 2,
          downsampled: false,
          data: { timestamp: [1000000, 2000000], nav_state: [14, 12] },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/plot-recipes") {
        send(200, { recipes: [{ id: "altitude", title: "Altitude & Vertical Speed", topics: ["vehicle_local_position"] }] });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/plots") {
        send(201, {
          id: "plt-1",
          flight_id: "flt-1",
          title: "Altitude & Vertical Speed",
          url: crossOriginPlotUrl,
          expires_at: "2026-12-15T01:00:00Z",
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/forensic/triage_digest") {
        send(200, { format: jsonBody.format, markdown: "## Triage Digest\n- Critical: Log ended armed" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/forensic/param_intelligence") {
        send(200, { summary: "1 parameter warning", findings: [{ severity: "high", title: "COM_LOW_BAT_ACT", detail: "Disabled failsafe action." }] });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/forensic/tuning_advisor") {
        send(200, { summary: "Roll D-gain slightly high", recommendations: [{ param: "MC_ROLLRATE_D", current: 0.004, proposed: 0.0032, reason: "Reduce high-freq noise" }] });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/vehicles") {
        send(200, { data: [{ id: "veh-1", name: "Quad Alpha", airframe: "X500", flight_count: 12, last_flight_at: "2026-12-08T01:00:00Z" }] });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/vehicles/veh-1") {
        send(200, { id: "veh-1", name: "Quad Alpha", vehicle_type: "Multicopter", airframe: "X500", flights: [{ id: "flt-1", file_name: "test_flight.ulg", status: "ready", max_severity: "critical" }] });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/vehicles/veh-1/health") {
        send(200, { vehicle_id: "veh-1", engine_version: 1, status: "watch", score: 78, alerts: [{ status: "watch", metric: "vibration", message: "Vibration trending up" }], insights: [], conditions: [], usage: {}, events: [], metrics: {}, groups: {}, flights: [], pending_flight_ids: [] });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/vehicles/veh-1/trends") {
        send(200, { vehicle_id: "veh-1", flights: [{}], metrics: {}, alerts: [], pending_flight_ids: [] });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/fleet") {
        send(200, { engine_version: 1, summary: { total_vehicles: 1, alert: 0, watch: 1 }, vehicles: [], alerts: [{ vehicle_name: "Quad Alpha", message: "Vibration watch" }], peer_outliers: [], battery_packs: [] });
        return;
      }

      if (req.method === "PUT" && url.pathname === "/v1/flights/flt-1/findings/crash.log_ended_armed_airborne/feedback") {
        feedbackBody = jsonBody;
        send(200, { finding_id: "crash.log_ended_armed_airborne", verdict: jsonBody.verdict, comment: jsonBody.comment });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/forensic/failure_timeline") {
        send(200, {
          success: true,
          verdict: "Explicit failsafe at T+41.2s: Failsafe activated.",
          trigger: { t_rel_s: 41.2, kind: "failsafe_activated", severity: "high", message: "Failsafe activated" },
          asserted_reasons: [{ reason: "local_position_invalid", label: "local position invalid" }],
          causality: "The timeline establishes sequence, not root cause. Corroborate with signal data.",
          pre_conditions: [{ t_rel_s: 39.9, kind: "error", severity: "high", message: "Accel #0 fail: TIMEOUT!" }],
          sequence: [{ t_rel_s: 41.2, kind: "failsafe_activated", severity: "high", message: "Failsafe activated" }],
          untimed_findings: [],
          event_count: 2,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/forensic/phases") {
        send(200, {
          success: true,
          phase_count: 2,
          log_duration_s: 60.5,
          phases: [
            { t_start_s: 0, t_end_s: 40, duration_s: 40, mode: "Position", armed: true, failsafe_active: false, in_air: true },
            { t_start_s: 40, t_end_s: 60.5, duration_s: 20.5, mode: "Land", armed: true, failsafe_active: true, in_air: true },
          ],
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-2/forensic/phases") {
        send(200, { success: false, error: "vehicle_status topic unavailable for phase segmentation" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/decode") {
        lastDecodeBody = jsonBody;
        send(200, {
          flight_id: "flt-1",
          firmware: "v1.15.2",
          log_start_us: 0,
          log_messages: [{ t_rel_s: 39.9, severity: "error", message: "Accel #0 fail: TIMEOUT!", source: "log_message" }],
          events: [{ t_rel_s: 12.5, severity: "info", message: "Takeoff detected", source: "px4_event" }],
          flag_transitions: [{ t_rel_s: 41.2, topic: "failsafe_flags", flag_name: "local_position_invalid", old_val: 0, new_val: 1, label: "local position invalid set" }],
          counts: { log_messages: 1, events: 1, flag_transitions: 1 },
          warnings: [],
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/query") {
        lastQueryBody = jsonBody;
        send(200, {
          flight_id: "flt-1",
          columns: ["t_rel_s", "nav_state"],
          dtypes: ["DOUBLE", "INTEGER"],
          rows: [[0.5, 2], [1.25, 14]],
          row_count: 2,
          truncated: false,
          execution_ms: 12.3,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/compare") {
        lastCompareBody = jsonBody;
        send(200, {
          flight_id_a: jsonBody.flight_id_a,
          flight_id_b: jsonBody.flight_id_b,
          metadata_a: { ver_hw: "PX4_FMU_V6X", version_readable: "v1.14.0" },
          metadata_b: { ver_hw: "PX4_FMU_V6X", version_readable: "v1.15.2" },
          parameters: {
            ignore_calibration_params: true,
            ignored_calibration_count: 4,
            changed_count: 1,
            added_count: 0,
            removed_count: 0,
            changed: [{ name: "MC_ROLLRATE_P", a: 0.15, b: 0.3, subsystem: "rate_control" }],
            added_in_b: [],
            removed_in_b: [],
          },
          kpi_deltas: [
            { key: "vib", category: "vibration", label: "Vibration (accel)", unit: "m/s^2", status: "evaluated", a: 1.2, b: 3.4, delta: 2.2, pct_change: 183.3 },
            { key: "gps", category: "gps", label: "GPS hdop", unit: "", status: "not_evaluated", a: null, b: null, delta: null, pct_change: null },
          ],
          findings_diff: {
            resolved_in_b: [{ key: "batt", id: "battery.sag", title: "Battery sag", severity: "medium", detail: "" }],
            new_in_b: [{ key: "vib", id: "vibration.high", title: "High vibration", severity: "high", detail: "" }],
            persistent_in_both: [],
          },
        });
        return;
      }

      send(404, { error: { code: "not_found", message: `Not found: ${req.method} ${url.pathname}` } });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const port = (mockServer.address() as AddressInfo).port;
    originUrl = `http://127.0.0.1:${port}`;
    apiBaseUrl = `${originUrl}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await new Promise<void>((resolve) => crossOriginPlotServer.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  function makeEnv(extra: Record<string, string> = {}) {
    return {
      FLIGHTASSISTANT_API_KEY: VALID_KEY,
      FLIGHTASSISTANT_API_URL: apiBaseUrl,
      FLIGHTASSISTANT_CONFIG_DIR: join(tempDir, "cfg-unused"),
      ...extra,
    };
  }

  it("uploads local .ulg with --label, --share, --md, --out, and --fail-on exit code 3", async () => {
    const outPath = join(tempDir, "ci-summary.md");
    let out = "";
    let err = "";
    const code = await runCli(
      [
        "analyze",
        validUlogPath,
        "--label",
        "PR #42",
        "--share",
        "--expires",
        "7",
        "--md",
        "--out",
        outPath,
        "--fail-on",
        "high",
      ],
      {
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        env: makeEnv(),
      }
    );

    assert.equal(code, 3);
    assert.equal(lastLabelPatch, "PR #42");
    assert.equal(lastCreatedShareExpiry, 7);
    assert.equal(out, "");
    assert.ok(err.includes("Saved report"));
    const md = await readFile(outPath, "utf8");
    assert.ok(md.includes("# FlightAssistant Report"));
    assert.ok(md.includes("https://flightassistant.app/r/shr_abc123"));
  });

  it("imports URL, supports --no-wait, and rejects invalid ULog files", async () => {
    let outUrl = "";
    const c1 = await runCli(["analyze", "https://review.px4.io/plot_app?log=abc", "--json"], {
      stdout: (t) => { outUrl += t; },
      stderr: () => {},
      env: makeEnv(),
    });
    assert.equal(c1, 0);
    assert.equal(JSON.parse(outUrl).flight.id, "flt-url-1");

    let outNoWait = "";
    const c2 = await runCli(["upload", validUlogPath, "--no-wait", "--json"], {
      stdout: (t) => { outNoWait += t; },
      stderr: () => {},
      env: makeEnv(),
    });
    assert.equal(c2, 0);
    assert.equal(JSON.parse(outNoWait).flight.id, "flt-1");

    let errBad = "";
    const c3 = await runCli(["analyze", invalidFilePath], {
      stdout: () => {},
      stderr: (t) => { errBad += t; },
      env: makeEnv(),
    });
    assert.equal(c3, 1);
    assert.ok(errBad.includes("invalid_ulog_magic"));
  });

  it("supports multi-file batch analyze with --json and --fail-on exit code 3", async () => {
    let batchJsonOut = "";
    const codeJson = await runCli(
      ["analyze", validUlogPath, "https://review.px4.io/plot_app?log=batch2", "--json", "--fail-on", "high"],
      {
        stdout: (t) => { batchJsonOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }
    );
    assert.equal(codeJson, 3);
    const parsedBatch = JSON.parse(batchJsonOut) as { results: Array<{ target: string; flight: { id: string } }> };
    assert.equal(parsedBatch.results.length, 2);
    assert.equal(parsedBatch.results[0].flight.id, "flt-1");
    assert.equal(parsedBatch.results[1].flight.id, "flt-url-1");

    let batchMdOut = "";
    const codeMd = await runCli(
      ["analyze", validUlogPath, "https://review.px4.io/plot_app?log=batch2", "--md"],
      {
        stdout: (t) => { batchMdOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }
    );
    assert.equal(codeMd, 0);
    assert.ok(batchMdOut.includes("\n\n---\n\n"));
  });

  it("falls back to multipart upload when /v1 returns 501 uploads_unavailable", async () => {
    let sawMultipart = false;
    const fallbackServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && url.pathname === "/v1/flights") {
        const ct = req.headers["content-type"] ?? "";
        if (ct.includes("application/json")) {
          send(501, { error: { code: "uploads_unavailable", message: "R2 not configured" } });
          return;
        }
        if (ct.includes("multipart/form-data")) {
          for await (const _c of req) {
            // drain
          }
          sawMultipart = true;
          send(202, {
            id: "flt-mp-1",
            status: "ready",
            filename: "test_flight.ulg",
            source: "api",
            created_at: "2026-12-08T01:00:00Z",
            links: { self: "/v1/flights/flt-mp-1", report: "/v1/flights/flt-mp-1/report", topics: "/v1/flights/flt-mp-1/topics", plots: "/v1/flights/flt-mp-1/plots" },
          });
          return;
        }
      }
      if (req.method === "GET" && url.pathname === "/v1/flights/flt-mp-1/report") {
        send(200, {
          flight_id: "flt-mp-1",
          generated_at: "2026-12-08T01:00:05Z",
          verdict: "pass",
          summary: { duration_s: 12.0 },
          findings: [],
          observations: [],
          recommended_actions: [],
          coverage: { complete: true, evaluated: ["crash"], not_logged: [], incomplete: [], not_applicable: [] },
          limitations: [],
        });
        return;
      }
      send(404, { error: { code: "not_found", message: "Not found" } });
    });

    await new Promise<void>((resolve) => fallbackServer.listen(0, "127.0.0.1", resolve));
    try {
      const port = (fallbackServer.address() as AddressInfo).port;
      let out = "";
      const code = await runCli(["analyze", validUlogPath, "--json"], {
        stdout: (t) => { out += t; },
        stderr: () => {},
        env: makeEnv({ FLIGHTASSISTANT_API_URL: `http://127.0.0.1:${port}/v1` }),
      });
      assert.equal(code, 0);
      assert.equal(sawMultipart, true);
      assert.equal(JSON.parse(out).flight.id, "flt-mp-1");
    } finally {
      await new Promise<void>((resolve) => fallbackServer.close(() => resolve()));
    }
  });

  it("runs flights, status, rename, delete (with safety prompt/flag), and share lifecycle", async () => {
    let listOut = "";
    assert.equal(
      await runCli(["ls", "--status", "ready"], {
        stdout: (t) => { listOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(listOut.includes("flt-1"));
    assert.ok(!listOut.includes("flt-2"));

    let statusOut = "";
    assert.equal(
      await runCli(["status", "flt-1", "--watch"], {
        stdout: (t) => { statusOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(statusOut.includes("Status:    ready"));

    let renameOut = "";
    assert.equal(
      await runCli(["rename", "flt-1", "Renamed Test"], {
        stdout: (t) => { renameOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(renameOut.includes("Renamed Test"));

    // Non-interactive delete without --yes must exit 2
    assert.equal(
      await runCli(["delete", "flt-1"], {
        stdout: () => {},
        stderr: () => {},
        env: makeEnv(),
        isInteractive: false,
      }),
      2
    );

    // Delete with --yes succeeds
    assert.equal(
      await runCli(["delete", "flt-1", "--yes"], {
        stdout: () => {},
        stderr: () => {},
        env: makeEnv(),
        isInteractive: false,
      }),
      0
    );
    assert.ok(deletedIds.includes("flt-1"));

    // Share create (--expires never), list, revoke
    let shareOut = "";
    assert.equal(
      await runCli(["share", "flt-1", "--expires", "never"], {
        stdout: (t) => { shareOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.equal(lastCreatedShareExpiry, null);
    assert.ok(shareOut.includes("shr_abc123"));

    let shareListOut = "";
    assert.equal(
      await runCli(["share", "list", "flt-1"], {
        stdout: (t) => { shareListOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(shareListOut.includes("shr_abc123"));

    assert.equal(
      await runCli(["share", "revoke", "flt-1", "shr_abc123"], {
        stdout: () => {},
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
  });

  it("runs topics, topic --csv, plots (cross-origin auth guard), digest, params, tuning, fleet & feedback", async () => {
    let topicsOut = "";
    assert.equal(
      await runCli(["topics", "flt-1", "--fields"], {
        stdout: (t) => { topicsOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(topicsOut.includes("vehicle_status_0"));
    assert.ok(topicsOut.includes("nav_state"));

    let csvOut = "";
    assert.equal(
      await runCli(["topic", "flt-1", "vehicle_status_0", "--csv"], {
        stdout: (t) => { csvOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(csvOut.startsWith("timestamp,nav_state\n1000000,14\n"));

    const plotPath = join(tempDir, "alt.png");
    assert.equal(
      await runCli(["plots", "flt-1", "--recipe", "altitude", "--out", plotPath], {
        stdout: () => {},
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.equal(crossOriginSawAuthHeader, false);
    const pngBytes = await readFile(plotPath);
    assert.equal(pngBytes[0], 0x89);

    let digestOut = "";
    assert.equal(
      await runCli(["digest", "flt-1", "--format", "markdown"], {
        stdout: (t) => { digestOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(digestOut.includes("Triage Digest"));

    let paramsOut = "";
    assert.equal(
      await runCli(["params", "flt-1"], {
        stdout: (t) => { paramsOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(paramsOut.includes("COM_LOW_BAT_ACT"));

    let tuningOut = "";
    assert.equal(
      await runCli(["tuning", "flt-1"], {
        stdout: (t) => { tuningOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(tuningOut.includes("MC_ROLLRATE_D"));

    let fleetOut = "";
    assert.equal(
      await runCli(["fleet"], {
        stdout: (t) => { fleetOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(fleetOut.includes("Quad Alpha"));

    let vehOut = "";
    assert.equal(
      await runCli(["vehicle", "veh-1", "--health"], {
        stdout: (t) => { vehOut += t; },
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.ok(vehOut.includes("WATCH"));

    assert.equal(
      await runCli(["feedback", "flt-1", "crash.log_ended_armed_airborne", "correct", "--comment", "Confirmed"], {
        stdout: () => {},
        stderr: () => {},
        env: makeEnv(),
      }),
      0
    );
    assert.equal(feedbackBody?.verdict, "correct");
  });

  it("runs timeline, phases, events, query, and compare on uploaded flights", async () => {
    const run = async (args: string[]) => {
      let out = "";
      let err = "";
      const code = await runCli(args, {
        stdout: (t) => { out += t; },
        stderr: (t) => { err += t; },
        env: makeEnv(),
      });
      return { code, out, err };
    };

    const tl = await run(["timeline", "flt-1"]);
    assert.equal(tl.code, 0);
    assert.ok(tl.out.includes("Failure timeline"));
    assert.ok(tl.out.includes("T+39.90s"));
    assert.ok(tl.out.includes("Accel #0 fail: TIMEOUT!"));
    assert.ok(tl.out.includes("local position invalid"));
    assert.ok(tl.out.includes("not root cause"));

    const ph = await run(["phases", "flt-1"]);
    assert.equal(ph.code, 0);
    assert.ok(ph.out.includes("Flight phases (2)"));
    assert.ok(ph.out.includes("Land"));
    assert.ok(ph.out.includes("FAILSAFE"));

    const phFail = await run(["phases", "flt-2"]);
    assert.equal(phFail.code, 1);
    assert.ok(phFail.err.includes("vehicle_status topic unavailable"));

    const ev = await run(["events", "flt-1", "--level", "warning", "--start", "10", "--end", "50"]);
    assert.equal(ev.code, 0);
    assert.deepEqual(lastDecodeBody, { t_start_s: 10, t_end_s: 50, min_severity: "warning", include_flag_transitions: true });
    const takeoff = ev.out.indexOf("Takeoff detected");
    const accel = ev.out.indexOf("Accel #0 fail");
    const flag = ev.out.indexOf("local position invalid set");
    assert.ok(takeoff > 0 && takeoff < accel && accel < flag, "events are sorted by time");

    const evNoFlags = await run(["events", "flt-1", "--no-flags"]);
    assert.equal(evNoFlags.code, 0);
    assert.equal(lastDecodeBody?.include_flag_transitions, false);
    assert.ok(!evNoFlags.out.includes("local position invalid set"));

    assert.equal((await run(["events", "flt-1", "--level", "loud"])).code, 2);

    const q = await run(["query", "flt-1", "SELECT t_rel_s, nav_state FROM vehicle_status", "--max-rows", "50"]);
    assert.equal(q.code, 0);
    assert.deepEqual(lastQueryBody, { sql: "SELECT t_rel_s, nav_state FROM vehicle_status", max_rows: 50 });
    assert.ok(q.out.includes("nav_state"));
    assert.ok(q.out.includes("2 row(s)"));
    const qCsv = await run(["query", "flt-1", "SELECT 1", "--csv"]);
    assert.equal(qCsv.out, "t_rel_s,nav_state\n0.5,2\n1.25,14\n");
    assert.equal((await run(["query", "flt-1"])).code, 2);
    assert.equal((await run(["query", "flt-1", "SELECT 1", "--max-rows", "9000"])).code, 2);

    const cmp = await run(["compare", "flt-a", "flt-b"]);
    assert.equal(cmp.code, 0);
    assert.deepEqual(lastCompareBody, { flight_id_a: "flt-a", flight_id_b: "flt-b", ignore_calibration_params: true });
    assert.ok(cmp.out.includes("1 fixed in B"));
    assert.ok(cmp.out.includes("1 new in B"));
    assert.ok(cmp.out.includes("High vibration"));
    assert.ok(cmp.out.includes("Vibration (accel)"));
    assert.ok(cmp.out.includes("MC_ROLLRATE_P"));
    assert.ok(cmp.out.includes("not logged in both"));

    const cmpMd = await run(["compare", "flt-a", "flt-b", "--md", "--include-calibration", "--fail-on", "high"]);
    assert.equal(cmpMd.code, 3);
    assert.equal(lastCompareBody?.ignore_calibration_params, false);
    assert.ok(cmpMd.out.includes("<!-- flightassistant-compare -->"));
    assert.ok(cmpMd.out.includes("| New in B | `HIGH` | High vibration |"));
    assert.equal((await run(["compare", "flt-a", "flt-b", "--fail-on", "critical"])).code, 0);
    assert.equal((await run(["compare", "flt-a"])).code, 2);
  });

  it("analyzes every .ulg in a folder and prints a summary table", async () => {
    const folder = join(tempDir, "batch-folder");
    const nested = join(folder, "2026-12-01");
    await mkdir(nested, { recursive: true });
    const bytes = Buffer.concat([ULOG_MAGIC, Buffer.from("sample-ulog-bytes")]);
    await writeFile(join(folder, "a_flight.ulg"), bytes);
    await writeFile(join(folder, "notes.txt"), "not a log");
    await writeFile(join(nested, "b_flight.ulg"), bytes);

    let out = "";
    let err = "";
    const code = await runCli(["analyze", folder], {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
      env: makeEnv(),
    });
    assert.equal(code, 0);
    assert.ok(err.includes("Found 1 .ulg file(s)."), "non-recursive folder scan skips subfolders");

    out = "";
    err = "";
    const codeRec = await runCli(["analyze", folder, "--recursive"], {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
      env: makeEnv(),
    });
    assert.equal(codeRec, 0);
    assert.ok(err.includes("Found 2 .ulg file(s)."));
    assert.ok(out.includes("Summary (2 flights)"));
    assert.ok(out.includes("a_flight.ulg"));
    assert.ok(out.includes("b_flight.ulg"));

    let md = "";
    await runCli(["analyze", folder, "-r", "--md"], {
      stdout: (t) => { md += t; },
      stderr: () => {},
      env: makeEnv(),
    });
    assert.ok(md.startsWith("## FlightAssistant summary (2 flights)"));
    assert.ok(md.includes("| File | Verdict | Critical | High | Medium | Top finding |"));

    const empty = join(tempDir, "empty-folder");
    await mkdir(empty, { recursive: true });
    let emptyErr = "";
    assert.equal(
      await runCli(["analyze", empty], { stdout: () => {}, stderr: (t) => { emptyErr += t; }, env: makeEnv() }),
      1
    );
    assert.ok(emptyErr.includes("No .ulg files found"));
  });

  it("signs in through the browser on first use, and explains how to sign in when not interactive", async () => {
    const cfgDir = join(tempDir, "auto-login-cfg");
    const env = { FLIGHTASSISTANT_API_URL: apiBaseUrl, FLIGHTASSISTANT_CONFIG_DIR: cfgDir };

    let ciErr = "";
    assert.equal(
      await runCli(["flights"], { stdout: () => {}, stderr: (t) => { ciErr += t; }, env, isInteractive: false }),
      1
    );
    assert.ok(ciErr.includes("Not signed in"));
    assert.ok(ciErr.includes("FLIGHTASSISTANT_API_KEY"));

    let out = "";
    let err = "";
    let opened = "";
    const code = await runCli(["flights", "--json"], {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
      env,
      isInteractive: true,
      openBrowser: (url) => {
        opened = url;
        const parsed = new URL(url);
        const cb = new URL(parsed.searchParams.get("callback")!);
        cb.searchParams.set("api_key", VALID_KEY);
        cb.searchParams.set("state", parsed.searchParams.get("state")!);
        void fetch(cb.toString());
      },
    });
    assert.equal(code, 0);
    assert.ok(opened.includes("/auth/cli"));
    assert.ok(err.includes("not signed in yet"));
    assert.equal((JSON.parse(out) as { flights: unknown[] }).flights.length, 2, "JSON stdout stays clean");

    // The key was saved, so the next command needs no sign-in.
    assert.equal(
      await runCli(["flights", "--json"], { stdout: () => {}, stderr: () => {}, env, isInteractive: false }),
      0
    );
  });

  it("runs fa demo on the sample flight URL", async () => {
    let out = "";
    let err = "";
    const code = await runCli(["demo"], {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
      env: makeEnv({ FLIGHTASSISTANT_SAMPLE_LOG_URL: "https://cdn.logs.px4.io/sample.ulg" }),
    });
    assert.equal(code, 0);
    assert.ok(err.includes("sample PX4 flight"));
    assert.ok(err.includes("fa timeline flt-url-1"));
    assert.ok(out.length > 0);
    assert.equal(lastLabelPatch, "Sample crash flight (fa demo)");
  });

  it("supports login --api-key, whoami, logout, completions, help, and invalid flag exit code 2", async () => {
    const cfgDir = join(tempDir, "auth-cfg");
    const env = {
      FLIGHTASSISTANT_API_URL: apiBaseUrl,
      FLIGHTASSISTANT_CONFIG_DIR: cfgDir,
    };

    assert.equal(
      await runCli(["login", "--api-key", VALID_KEY], {
        stdout: () => {},
        stderr: () => {},
        env,
      }),
      0
    );

    let whoOut = "";
    assert.equal(
      await runCli(["whoami", "--json"], {
        stdout: (t) => { whoOut += t; },
        stderr: () => {},
        env,
      }),
      0
    );
    const whoJson = JSON.parse(whoOut);
    assert.equal(whoJson.authenticated, true);
    assert.equal(whoJson.source, "config");

    assert.equal(
      await runCli(["logout"], {
        stdout: () => {},
        stderr: () => {},
        env,
      }),
      0
    );

    let compOut = "";
    assert.equal(
      await runCli(["completion", "zsh"], {
        stdout: (t) => { compOut += t; },
        stderr: () => {},
        env,
      }),
      0
    );
    assert.ok(compOut.includes("#compdef fa flightassistant"));

    let helpOut = "";
    assert.equal(
      await runCli(["report", "--help"], {
        stdout: (t) => { helpOut += t; },
        stderr: () => {},
        env,
      }),
      0
    );
    assert.ok(helpOut.includes("--min-severity"));

    assert.equal(
      await runCli(["report", "flt-1", "--bogus-flag"], {
        stdout: () => {},
        stderr: () => {},
        env: makeEnv(),
      }),
      2
    );
  });
});
