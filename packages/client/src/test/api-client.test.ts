import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ApiError, FlightAssistantClient } from "../index.js";

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function clientWith(handler: Handler, options: { userAgent?: string } = {}) {
  const calls: Array<{ method: string; url: string; headers: Headers }> = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ method: init.method ?? "GET", url: url.href, headers: new Headers(init.headers) });
    return handler(url, init);
  }) as typeof fetch;
  return { calls, client: new FlightAssistantClient({ baseUrl: "https://api.test", apiKey: "fi_key", fetchImpl, ...options }) };
}

const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

describe("FlightAssistantClient", () => {
  it("sends the key and the caller's name to /v1", async () => {
    const { client, calls } = clientWith(() => json({ flights: [] }), { userAgent: "my-tool/1.0" });
    await client.listFlights(5);
    assert.equal(calls[0].url, "https://api.test/v1/flights?limit=5");
    assert.equal(calls[0].headers.get("authorization"), "Bearer fi_key");
    assert.equal(calls[0].headers.get("user-agent"), "my-tool/1.0");
  });

  it("refuses to start without a key", () => {
    assert.throws(() => new FlightAssistantClient({ baseUrl: "https://api.test", apiKey: " " }), /Missing FlightAssistant API key/);
  });

  it("turns API errors into ApiError", async () => {
    const { client } = clientWith(() => json({ error: { code: "rate_limited", message: "Slow down" } }, 429, { "retry-after": "7" }));
    await assert.rejects(client.getFlight("f1"), (err: unknown) =>
      err instanceof ApiError && err.status === 429 && err.code === "rate_limited" && err.retryAfter === "7");
  });

  it("uploads a local file to storage without the API key, then starts the analysis", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fa-client-")), "a.ulg");
    fs.writeFileSync(file, "12345");
    const { client, calls } = clientWith(async (url, init) => {
      if (url.host === "storage.test") {
        await new Response(init.body).arrayBuffer();
        return new Response(null, { status: 200 });
      }
      return json({ id: "f1", status: "processing", upload: { url: "https://storage.test/put", method: "PUT", headers: {} } });
    });
    assert.equal((await client.uploadLocalFile(file, 5)).id, "f1");
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
      "POST https://api.test/v1/flights", "PUT https://storage.test/put", "POST https://api.test/v1/flights/f1/process",
    ]);
    assert.equal(calls[1].headers.get("authorization"), null);
  });

  it("sends the key for a plot only to the API itself", async () => {
    const { client, calls } = clientWith(() => new Response("png"));
    await client.downloadPlotBytes("/v1/plots/p.png");
    await client.downloadPlotBytes("https://elsewhere.test/p.png");
    assert.deepEqual(calls.map((c) => c.headers.get("authorization")), ["Bearer fi_key", null]);
  });

  it("stops waiting when the analysis failed or took too long", async () => {
    await assert.rejects(clientWith(() => json({ id: "f1", status: "failed", error: "bad log" })).client.waitForFlightReady("f1"), /bad log/);
    await assert.rejects(
      clientWith(() => json({ id: "f1", status: "processing" })).client.waitForFlightReady("f1", { timeoutMs: 5, pollIntervalMs: 5 }),
      /Timed out/
    );
  });
});
