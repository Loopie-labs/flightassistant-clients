import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FlightAssistantClient, ULOG_MAGIC } from "@flightassistant/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createBridge, resolveMcpUrl } from "../bridge.js";

/** Stands in for the hosted server. */
function hostedServer(): McpServer {
  const server = new McpServer({ name: "hosted", version: "9.9.9" }, { instructions: "Hosted rules." });
  server.registerTool("get_flight", { description: "Hosted tool", annotations: { readOnlyHint: true } }, async () => ({
    content: [{ type: "text", text: "from hosted" }],
  }));
  server.registerTool("slow", {}, async (extra) => {
    const progressToken = extra._meta?.progressToken;
    if (progressToken !== undefined) {
      await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: 50, total: 100, message: "half way" } });
    }
    return { content: [{ type: "text", text: "done" }] };
  });
  server.registerTool("broken", {}, async () => ({ isError: true, content: [{ type: "text", text: "not ready" }] }));
  server.registerPrompt("crash-triage", { description: "Hosted prompt" }, () => ({
    messages: [{ role: "user", content: { type: "text", text: "Triage it" } }],
  }));
  server.registerResource("rules", "flightassistant://evidence-rules", {}, async (uri) => ({ contents: [{ uri: uri.href, text: "Rules" }] }));
  return server;
}

function fakeApi(requests: string[] = []): typeof fetch {
  let polls = 0;
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    requests.push(`${init.method ?? "GET"} ${url.pathname}`);
    const flight = { id: "f1", filename: "a.ulg", status: "processing", duration_seconds: 42 };
    if (url.host === "storage.test") {
      await new Response(init.body).arrayBuffer();
      return new Response(null);
    }
    if (url.pathname.endsWith("/report")) return Response.json({ flight_id: "f1", verdict: "finding" });
    if (init.method === "POST" && url.pathname === "/v1/flights") {
      return Response.json({ ...flight, upload: { url: "https://storage.test/put", method: "PUT", headers: {} } });
    }
    return Response.json({ ...flight, status: !init.method || init.method === "GET" ? (polls++ ? "ready" : "processing") : "processing" });
  }) as typeof fetch;
}

async function editorConnectedTo(fetchImpl: typeof fetch = fakeApi()): Promise<Client> {
  const [hostedSide, bridgeRemote] = InMemoryTransport.createLinkedPair();
  await hostedServer().connect(hostedSide);
  const api = new FlightAssistantClient({ baseUrl: "https://api.test/v1", apiKey: "fi_key", fetchImpl });
  const bridge = await createBridge({ api, remote: bridgeRemote });
  const [bridgeLocal, editorSide] = InMemoryTransport.createLinkedPair();
  await bridge.connect(bridgeLocal);
  const editor = new Client({ name: "editor", version: "1" });
  await editor.connect(editorSide);
  return editor;
}

const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;

let dir: string;
let log: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-mcp-"));
  log = path.join(dir, "a.ulg");
  fs.writeFileSync(log, Buffer.concat([ULOG_MAGIC, Buffer.from("data")]));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("bridge", () => {
  it("offers the hosted tools as they are, plus the local one", async () => {
    const editor = await editorConnectedTo();
    const { tools } = await editor.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["analyze_local_log", "get_flight", "slow", "broken"]);
    assert.deepEqual([tools[1].description, tools[1].annotations?.readOnlyHint], ["Hosted tool", true]);
    assert.equal(editor.getInstructions(), "Hosted rules.");
  });

  it("forwards calls, errors, prompts and resources", async () => {
    const editor = await editorConnectedTo();
    assert.equal(text(await editor.callTool({ name: "get_flight" })), "from hosted");
    const broken = await editor.callTool({ name: "broken" });
    assert.deepEqual([broken.isError, text(broken)], [true, "not ready"]);
    assert.equal((await editor.listPrompts()).prompts[0].name, "crash-triage");
    assert.equal((await editor.getPrompt({ name: "crash-triage" })).messages.length, 1);
    assert.equal((await editor.listResources()).resources[0].uri, "flightassistant://evidence-rules");
    assert.equal((await editor.readResource({ uri: "flightassistant://evidence-rules" })).contents.length, 1);
    assert.deepEqual((await editor.listResourceTemplates()).resourceTemplates, []);
  });

  it("passes progress on", async () => {
    const editor = await editorConnectedTo();
    const seen: string[] = [];
    await editor.callTool({ name: "slow" }, undefined, { onprogress: (p) => seen.push(`${p.progress} ${p.message}`) });
    assert.deepEqual(seen, ["50 half way"]);
  });

  it("uploads a local log and returns its report", async () => {
    const requests: string[] = [];
    const editor = await editorConnectedTo(fakeApi(requests));
    const seen: number[] = [];
    const result = await editor.callTool({ name: "analyze_local_log", arguments: { path: log } }, undefined, {
      onprogress: (p) => seen.push(p.progress),
    });
    assert.deepEqual(JSON.parse(text(result)), {
      flight: { id: "f1", filename: "a.ulg", status: "ready", duration_seconds: 42 },
      report: { flight_id: "f1", verdict: "finding" },
    });
    assert.deepEqual(requests, [
      "POST /v1/flights", "PUT /put", "POST /v1/flights/f1/process", "GET /v1/flights/f1", "GET /v1/flights/f1", "GET /v1/flights/f1/report",
    ]);
    assert.deepEqual(seen, [5, 15, 30, 35]);
  });

  it("explains a bad file or argument instead of uploading it", async () => {
    const requests: string[] = [];
    const editor = await editorConnectedTo(fakeApi(requests));
    const notALog = path.join(dir, "notes.txt");
    fs.writeFileSync(notALog, "hello there");
    for (const [args, expected] of [
      [{ path: notALog }, /invalid_ulog_magic/], [{ path: path.join(dir, "gone.ulg") }, /file_not_found/],
      [{}, /`path` is required/], [{ path: log, timeout_s: 5 }, /between 10 and 600/],
    ] as const) {
      const result = await editor.callTool({ name: "analyze_local_log", arguments: args });
      assert.equal(result.isError, true);
      assert.match(text(result), expected);
    }
    assert.deepEqual(requests, []);
  });

  it("finds the MCP server that belongs to the API", () => {
    assert.equal(resolveMcpUrl("https://api.flightassistant.app/v1"), "https://mcp.flightassistant.app/mcp");
    assert.equal(resolveMcpUrl("http://localhost:8080/v1"), "http://localhost:8080/mcp");
    assert.equal(resolveMcpUrl("http://localhost:8080/v1", "https://mcp.corp.test/mcp"), "https://mcp.corp.test/mcp");
  });
});

describe("command", () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "../cli.js");
  let hosted: http.Server;
  let mcpUrl: string;

  before(async () => {
    hosted = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer fi_good") {
        res.writeHead(401).end();
        return;
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await hostedServer().connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => hosted.listen(0, "127.0.0.1", resolve));
    mcpUrl = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}/mcp`;
  });
  after(() => {
    hosted.closeAllConnections();
    hosted.close();
  });

  const start = (apiKey: string, stderr: "pipe" | "ignore" = "ignore") =>
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "--mcp-url", mcpUrl],
      env: { PATH: process.env.PATH ?? "", FLIGHTASSISTANT_CONFIG_DIR: dir, FLIGHTASSISTANT_API_KEY: apiKey },
      stderr,
    });

  it("serves the hosted tools over stdio", async () => {
    const editor = new Client({ name: "editor", version: "1" });
    await editor.connect(start("fi_good"));
    assert.equal((await editor.listTools()).tools.length, 4);
    assert.equal(text(await editor.callTool({ name: "get_flight" })), "from hosted");
    await editor.close();
  });

  it("says what to do when the key is refused", async () => {
    const transport = start("fi_revoked", "pipe");
    let stderr = "";
    transport.stderr?.on("data", (chunk) => (stderr += chunk));
    await assert.rejects(new Client({ name: "editor", version: "1" }).connect(transport));
    assert.match(stderr, /did not accept the API key.*setup/);
  });
});
