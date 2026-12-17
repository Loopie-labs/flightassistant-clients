import assert from "node:assert/strict";
import http, { Server } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FlightIntelligenceClient } from "../api-client.js";
import { createFlightIntelligenceMcpServer } from "../tools.js";

const KEY = "fi_feature_key_123456";

describe("MCP tools for shares, vehicles and finding feedback (#56, #58, #59)", () => {
  let api: Server;
  let apiUrl: string;
  const requests: Array<{ method: string; path: string; body: unknown }> = [];

  before(async () => {
    api = http.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const url = new URL(req.url ?? "/", "http://x");
      requests.push({ method: req.method ?? "", path: url.pathname + url.search, body: raw ? JSON.parse(raw) : null });
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/v1/flights/flt-1/shares" && req.method === "POST") {
        return send(201, { token: "tok", url: "https://app.example/r/tok", created_at: "2026-12-01T00:00:00Z" });
      }
      if (url.pathname === "/v1/vehicles") return send(200, { data: [{ id: "veh-1", name: "Hexa-02" }] });
      if (url.pathname === "/v1/vehicles/veh-1") return send(200, { id: "veh-1", name: "Hexa-02", flights: [] });
      if (url.pathname === "/v1/vehicles/veh-1/trends") return send(200, { vehicle_id: "veh-1", alerts: [] });
      if (url.pathname === "/v1/fleet") return send(200, { summary: { vehicles: 1 }, vehicles: [], alerts: [] });
      if (url.pathname === "/v1/vehicles/veh-1/health") {
        return send(200, {
          vehicle_id: "veh-1", status: "watch",
          metrics: { hover_thrust: { status: "watch", points: [{ value: 0.5 }] } },
          motors: { count: 4, motors: [{ key: "motor_1", points: [{ value: 1 }] }] },
        });
      }
      if (url.pathname === "/v1/vehicles/veh-1/maintenance" && req.method === "POST") {
        return send(201, { id: "m-1", kind: "propellers", resets: ["propulsion"] });
      }
      if (url.pathname.startsWith("/v1/flights/flt-1/findings/") && req.method === "PUT") {
        return send(200, { finding_id: "crash.x", verdict: "false_positive" });
      }
      send(404, { error: { code: "not_found", message: "nope" } });
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1`;
  });

  after(() => {
    api.close();
  });

  async function call(name: string, args: Record<string, unknown>) {
    const mcpClient = new FlightIntelligenceClient({ baseUrl: apiUrl, apiKey: KEY });
    const mcpServer = createFlightIntelligenceMcpServer({ client: mcpClient, includeLocalTools: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}";
      return { isError: result.isError, body: JSON.parse(text) };
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  }

  it("share_flight_report creates a link with the requested expiry", async () => {
    const { body } = await call("share_flight_report", { flight_id: "flt-1", expires_in_days: 7 });
    assert.equal(body.url, "https://app.example/r/tok");
    const sent = requests.find((r) => r.path === "/v1/flights/flt-1/shares");
    assert.deepEqual(sent?.body, { expires_in_days: 7 });
  });

  it("fleet health tools read health and log maintenance", async () => {
    assert.equal((await call("fleet_health", {})).body.summary.vehicles, 1);
    const compact = await call("vehicle_health", { vehicle_id: "veh-1" });
    assert.equal(compact.body.metrics.hover_thrust.status, "watch");
    assert.equal(compact.body.metrics.hover_thrust.points, undefined);
    assert.equal(compact.body.motors.motors[0].points, undefined);
    const full = await call("vehicle_health", { vehicle_id: "veh-1", include_points: true });
    assert.equal(full.body.metrics.hover_thrust.points.length, 1);
    const logged = await call("log_maintenance", { vehicle_id: "veh-1", kind: "propellers", note: "new props" });
    assert.deepEqual(logged.body.resets, ["propulsion"]);
    const sent = requests.find((r) => r.path === "/v1/vehicles/veh-1/maintenance");
    assert.deepEqual(sent?.body, { kind: "propellers", note: "new props" });
  });

  it("vehicle tools list vehicles and include trends", async () => {
    assert.equal((await call("list_vehicles", {})).body.data[0].name, "Hexa-02");
    const { body } = await call("get_vehicle", { vehicle_id: "veh-1", trend_flights: 5 });
    assert.equal(body.trends.vehicle_id, "veh-1");
    assert.ok(requests.some((r) => r.path === "/v1/vehicles/veh-1/trends?limit=5"));
    const plain = await call("get_vehicle", { vehicle_id: "veh-1", include_trends: false });
    assert.equal(plain.body.trends, undefined);
  });

  it("rate_finding sends the user's verdict for one finding", async () => {
    const { body } = await call("rate_finding", {
      flight_id: "flt-1", finding_id: "estimator.baro_pressure_step_change", verdict: "false_positive", comment: "known baro glitch",
    });
    assert.equal(body.verdict, "false_positive");
    const sent = requests.find((r) => r.method === "PUT");
    assert.equal(sent?.path, "/v1/flights/flt-1/findings/estimator.baro_pressure_step_change/feedback");
    assert.deepEqual(sent?.body, { verdict: "false_positive", comment: "known baro glitch" });
  });

  it("rejects an unknown verdict before calling the API", async () => {
    const before = requests.length;
    const result = await call("rate_finding", { flight_id: "flt-1", finding_id: "crash.x", verdict: "meh" }).catch((e) => ({
      isError: true, body: String(e),
    }));
    assert.equal(result.isError, true);
    assert.equal(requests.length, before);
  });
});
