import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { FlightIntelligenceClient } from "../api-client.js";
import { runCli } from "../cli.js";
import { ULOG_MAGIC } from "../ulog.js";

describe("Security & regression checks", () => {
  let tempDir: string;
  let validUlogPath: string;
  let thirdPartyServer: Server;
  let thirdPartyUrl: string;
  let thirdPartyReceivedAuth: string | undefined;
  let fallbackApiServer: Server;
  let fallbackApiUrl: string;
  let multipartReceived = false;
  let lastUrlCreateBody: Record<string, unknown> | null = null;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fi-mcp-sec-test-"));
    validUlogPath = join(tempDir, "test.ulg");
    await writeFile(validUlogPath, Buffer.concat([ULOG_MAGIC, Buffer.from("abc123")]));

    // 1. Third-party origin server to ensure API key is NEVER leaked cross-origin
    thirdPartyServer = http.createServer((req, res) => {
      thirdPartyReceivedAuth = req.headers.authorization;
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });
    await new Promise<void>((resolve) => thirdPartyServer.listen(0, "127.0.0.1", resolve));
    thirdPartyUrl = `http://127.0.0.1:${(thirdPartyServer.address() as AddressInfo).port}`;

    // 2. Fallback /v1 API server simulating no-R2 (501 uploads_unavailable -> multipart fallback)
    fallbackApiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (req.method === "POST" && url.pathname === "/v1/flights") {
        const ct = req.headers["content-type"] ?? "";
        if (ct.startsWith("multipart/form-data")) {
          multipartReceived = true;
          for await (const _ of req) { /* drain */ }
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "flt-mp-1",
              status: "ready",
              filename: "test.ulg",
              source: "api",
              created_at: "2026-11-25T10:00:00Z",
              links: {
                self: "/v1/flights/flt-mp-1",
                report: "/v1/flights/flt-mp-1/report",
                topics: "/v1/flights/flt-mp-1/topics",
                plots: "/v1/flights/flt-mp-1/plots",
              },
            })
          );
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (body.url) {
          lastUrlCreateBody = body;
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "flt-url-named",
              status: "processing",
              filename: body.filename ?? "remote.ulg",
              source: "api",
              created_at: "2026-11-25T10:00:00Z",
              links: {
                self: "/v1/flights/flt-url-named",
                report: "/v1/flights/flt-url-named/report",
                topics: "/v1/flights/flt-url-named/topics",
                plots: "/v1/flights/flt-url-named/plots",
              },
            })
          );
          return;
        }
        res.writeHead(501, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "uploads_unavailable",
              message: "Presigned uploads are not configured; use multipart.",
            },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => fallbackApiServer.listen(0, "127.0.0.1", resolve));
    fallbackApiUrl = `http://127.0.0.1:${(fallbackApiServer.address() as AddressInfo).port}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve) => fallbackApiServer.close(() => resolve()));
    await new Promise<void>((resolve) => thirdPartyServer.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  it("never leaks Authorization Bearer token when fetching plot images from another origin", async () => {
    const client = new FlightIntelligenceClient({
      baseUrl: fallbackApiUrl,
      apiKey: "fi_super_secret_key",
    });
    const img = await client.fetchPlotImageBase64(`${thirdPartyUrl}/signed-plot.png`);
    assert.ok(img !== null);
    assert.equal(thirdPartyReceivedAuth, undefined);
  });

  it("falls back to multipart upload when /v1 returns 501 uploads_unavailable", async () => {
    const client = new FlightIntelligenceClient({
      baseUrl: fallbackApiUrl,
      apiKey: "fi_key",
    });
    const flight = await client.uploadLocalFile(validUlogPath, 13);
    assert.equal(multipartReceived, true);
    assert.equal(flight.id, "flt-mp-1");
  });

  it("passes optional filename when creating a flight from URL", async () => {
    const client = new FlightIntelligenceClient({
      baseUrl: fallbackApiUrl,
      apiKey: "fi_key",
    });
    await client.createFlightFromUrl("https://storage.example.com/signed-blob-123", "crash_flight.ulg");
    assert.equal(lastUrlCreateBody?.filename, "crash_flight.ulg");
  });

  it("CLI rejects unknown flags with exit code 2", async () => {
    let err = "";
    const code = await runCli(["setup", "--bogus-flag"], {
      stdout: () => {},
      stderr: (t) => { err += t; },
      env: {},
    });
    assert.equal(code, 2);
    assert.ok(err.includes("Unknown flag"));
  });
});
