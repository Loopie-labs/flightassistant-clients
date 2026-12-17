import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FlightIntelligenceClient } from "../api-client.js";
import { runCli } from "../cli.js";
import { createFlightIntelligenceMcpServer } from "../tools.js";
import { ULOG_MAGIC } from "../ulog.js";

const VALID_KEY = "fi_local_test_key";

describe("Local MCP server (#17)", () => {
  let tempDir: string;
  let validUlogPath: string;
  let invalidFilePath: string;
  let mockServer: Server;
  let apiBaseUrl: string;
  let presignedPutReceived = false;
  let processCalled = false;
  let pollCount = 0;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fi-local-mcp-test-"));
    validUlogPath = join(tempDir, "px4-crash-imu-fault.ulg");
    invalidFilePath = join(tempDir, "fake.ulg");

    await writeFile(validUlogPath, Buffer.concat([ULOG_MAGIC, Buffer.from("telemetry-bytes-here")]));
    await writeFile(invalidFilePath, "NOT A ULOG FILE");

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "PUT" && url.pathname === "/r2-upload/flt-local-1") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        assert.ok(Buffer.concat(chunks).subarray(0, ULOG_MAGIC.length).equals(ULOG_MAGIC));
        presignedPutReceived = true;
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.headers.authorization !== `Bearer ${VALID_KEY}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "Bad API key" } }));
        return;
      }

      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };

      const port = (mockServer.address() as AddressInfo).port;

      if (req.method === "POST" && url.pathname === "/v1/flights") {
        send(201, {
          id: "flt-local-1",
          status: "awaiting_upload",
          filename: "px4-crash-imu-fault.ulg",
          source: "api",
          created_at: "2026-11-25T10:00:00Z",
          upload: {
            url: `http://127.0.0.1:${port}/r2-upload/flt-local-1`,
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            expires_at: "2026-11-25T11:00:00Z",
            max_bytes: 536870912,
          },
          links: {
            self: "/v1/flights/flt-local-1",
            report: "/v1/flights/flt-local-1/report",
            topics: "/v1/flights/flt-local-1/topics",
            plots: "/v1/flights/flt-local-1/plots",
            process: "/v1/flights/flt-local-1/process",
          },
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-local-1/process") {
        processCalled = true;
        pollCount = 0;
        send(202, {
          id: "flt-local-1",
          status: "processing",
          filename: "px4-crash-imu-fault.ulg",
          source: "api",
          created_at: "2026-11-25T10:00:00Z",
          links: {
            self: "/v1/flights/flt-local-1",
            report: "/v1/flights/flt-local-1/report",
            topics: "/v1/flights/flt-local-1/topics",
            plots: "/v1/flights/flt-local-1/plots",
          },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/flights/flt-local-1") {
        pollCount++;
        send(200, {
          id: "flt-local-1",
          status: pollCount >= 1 ? "ready" : "processing",
          filename: "px4-crash-imu-fault.ulg",
          source: "api",
          created_at: "2026-11-25T10:00:00Z",
          duration_seconds: 54.2,
          links: {
            self: "/v1/flights/flt-local-1",
            report: "/v1/flights/flt-local-1/report",
            topics: "/v1/flights/flt-local-1/topics",
            plots: "/v1/flights/flt-local-1/plots",
          },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/flights/flt-local-1/report") {
        send(200, {
          flight_id: "flt-local-1",
          generated_at: "2026-11-25T10:00:05Z",
          verdict: "finding",
          score: 20,
          summary: { headline: "Crash detected", duration_s: 54.2, vehicle_type: "Multicopter" },
          findings: [
            {
              title: "crash.log_ended_armed_airborne",
              severity: "critical",
              detail: "Log ended while armed and airborne at t=54.2s",
            },
          ],
          observations: [],
          recommended_actions: ["Check IMU health."],
          coverage: {
            complete: false,
            evaluated: ["crash"],
            not_logged: ["airspeed"],
            incomplete: [],
            not_applicable: [],
          },
          limitations: [],
        });
        return;
      }

      send(404, { error: { code: "not_found", message: "Not found" } });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const port = (mockServer.address() as AddressInfo).port;
    apiBaseUrl = `http://127.0.0.1:${port}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  it("local MCP server exposes analyze_local_log and runs full presigned upload -> report flow", async () => {
    const apiClient = new FlightIntelligenceClient({ baseUrl: apiBaseUrl, apiKey: VALID_KEY });
    const mcpServer = createFlightIntelligenceMcpServer({
      client: apiClient,
      includeLocalTools: true,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "local-test-client", version: "1.0.0" });

    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const { tools } = await mcpClient.listTools();
    assert.ok(tools.some((t) => t.name === "analyze_local_log"));

    const res = await mcpClient.callTool({
      name: "analyze_local_log",
      arguments: { path: validUlogPath },
    });
    assert.ok(!res.isError);
    assert.equal(presignedPutReceived, true);
    assert.equal(processCalled, true);

    const data = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    assert.equal(data.flight.id, "flt-local-1");
    assert.equal(data.report.findings[0].title, "crash.log_ended_armed_airborne");

    const badRes = await mcpClient.callTool({
      name: "analyze_local_log",
      arguments: { path: invalidFilePath },
    });
    assert.equal(badRes.isError, true);
    assert.ok((badRes.content as Array<{ text: string }>)[0].text.includes("invalid_ulog_magic"));

    await mcpClient.close();
    await mcpServer.close();
  });

  it("local MCP boundary tools read local extract JSON artifacts without Python", async () => {
    const localSession = join(tempDir, "local-boundary-session");
    await mkdir(localSession, { recursive: true });
    await writeFile(
      join(localSession, "boundary_report.json"),
      JSON.stringify({
        tier: 2,
        stack_profile: "px4_xrce_dds+nav2",
        control_path: { mode: "offboard" },
        verdict: {
          origin: "autonomy_side",
          confidence: "high",
          tier: 2,
          first_divergence_t_s: 12.5,
          evidence: ["offboard.setpoint_invalid"],
          contributing: [],
          ruled_out: ["px4_vehicle"],
          not_evaluated: [],
        },
        findings: [
          {
            id: "offboard.setpoint_invalid",
            analyzer: "offboard_setpoint_health",
            severity: "high",
            t_start_s: 12.5,
            summary: "NaN detected in trajectory_setpoint",
            tier: 2,
          },
        ],
        coverage: { evaluated: ["offboard_setpoint_health"], not_logged: [] },
      })
    );
    await writeFile(
      join(localSession, "companion_manifest.json"),
      JSON.stringify({ format: "mcap", stack_profile: "px4_xrce_dds+nav2", topics: ["/fmu/in/trajectory_setpoint"] })
    );
    await writeFile(
      join(localSession, "sync_status.json"),
      JSON.stringify({ method: "timesync_status", uncertainty_ms: 0.4, offset_us: 1200 })
    );

    const client = new FlightIntelligenceClient({ baseUrl: apiBaseUrl, apiKey: VALID_KEY });
    const mcpServer = createFlightIntelligenceMcpServer({ client, includeLocalTools: true, version: "test" });
    const mcpClient = new Client({ name: "boundary-local-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(st), mcpClient.connect(ct)]);

    const verdictRes = await mcpClient.callTool({
      name: "get_boundary_verdict",
      arguments: { local_dir: localSession },
    });
    assert.ok(!verdictRes.isError);
    const vJson = JSON.parse((verdictRes.content as Array<{ text: string }>)[0].text);
    assert.equal(vJson.verdict.origin, "autonomy_side");
    assert.equal(vJson.stack_profile, "px4_xrce_dds+nav2");

    const findingsRes = await mcpClient.callTool({
      name: "get_boundary_findings",
      arguments: { local_dir: localSession, analyzer: "offboard_setpoint_health" },
    });
    assert.ok(!findingsRes.isError);
    const fJson = JSON.parse((findingsRes.content as Array<{ text: string }>)[0].text);
    assert.ok(fJson.findings.some((f: { id: string }) => f.id === "offboard.setpoint_invalid"));

    const manRes = await mcpClient.callTool({
      name: "get_companion_manifest",
      arguments: { local_dir: localSession },
    });
    assert.ok(!manRes.isError);
    const mJson = JSON.parse((manRes.content as Array<{ text: string }>)[0].text);
    assert.equal(mJson.available, true);
    assert.equal(mJson.manifest.format, "mcap");

    const syncRes = await mcpClient.callTool({
      name: "get_sync_status",
      arguments: { local_dir: localSession },
    });
    assert.ok(!syncRes.isError);
    const sJson = JSON.parse((syncRes.content as Array<{ text: string }>)[0].text);
    assert.equal(sJson.available, true);
    assert.equal(sJson.sync.method, "timesync_status");

    await mcpClient.close();
    await mcpServer.close();
  });

  it("directs removed CLI subcommands (analyze, gate) to @flightassistant/cli with exit code 2", async () => {
    for (const cmd of ["analyze", "report", "flights", "extract", "gate"]) {
      let err = "";
      const code = await runCli([cmd, validUlogPath], {
        stdout: () => {},
        stderr: (t) => { err += t; },
        env: {},
      });
      assert.equal(code, 2);
      assert.ok(err.includes("@flightassistant/cli"));
      assert.ok(err.includes(`fa ${cmd}`));
    }
  });
});
