/**
 * Connects a local editor to the hosted FlightAssistant MCP server.
 *
 * Tools, prompts, resources and instructions all come from the hosted server.
 * This process adds one tool, `analyze_local_log`, because only it can read
 * files on this machine.
 */

import { ApiError, FlightAssistantClient, ULogValidationError, validateLocalULogFile } from "@flightassistant/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { PACKAGE_VERSION } from "./version.js";

export const DEFAULT_API_URL = "https://api.flightassistant.app/v1";
export const DEFAULT_MCP_URL = "https://mcp.flightassistant.app/mcp";

// Longer than the longest wait a tool accepts (600 s).
const TOOL_TIMEOUT_MS = 11 * 60 * 1000;
const DEFAULT_ANALYSIS_TIMEOUT_S = 180;

const ANALYZE_LOCAL_LOG: Tool = {
  name: "analyze_local_log",
  description:
    "Check a PX4 .ulg file on this computer (up to 512 MB), upload it to the user's FlightAssistant account, wait for the analysis and return the full flight report.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, description: "Path to a local .ulg file." },
      timeout_s: {
        type: "integer",
        minimum: 10,
        maximum: 600,
        default: DEFAULT_ANALYSIS_TIMEOUT_S,
        description: "Maximum seconds to wait for the analysis.",
      },
    },
    required: ["path"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

/** The MCP server that belongs to an API address: the same host for a self-hosted one. */
export function resolveMcpUrl(apiUrl: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const url = new URL(apiUrl);
  return url.origin === new URL(DEFAULT_API_URL).origin ? DEFAULT_MCP_URL : `${url.origin}/mcp`;
}

type Report = (progress: number, message: string) => void;

export async function analyzeLocalLog(api: FlightAssistantClient, args: Record<string, unknown>, report: Report): Promise<CallToolResult> {
  if (typeof args.path !== "string" || !args.path) {
    throw new Error("`path` is required.");
  }
  const seconds = Number(args.timeout_s ?? DEFAULT_ANALYSIS_TIMEOUT_S);
  if (!(seconds >= 10 && seconds <= 600)) {
    throw new Error("`timeout_s` must be between 10 and 600.");
  }
  report(5, "Checking the log...");
  const file = await validateLocalULogFile(args.path);
  report(15, `Uploading ${file.resolvedPath}...`);
  const uploaded = await api.uploadLocalFile(file.resolvedPath, file.sizeBytes);
  let polls = 0;
  const flight =
    uploaded.status === "ready"
      ? uploaded
      : await api.waitForFlightReady(uploaded.id, {
          timeoutMs: seconds * 1000,
          onPoll: ({ status }) => report(Math.min(90, 30 + 5 * polls++), `Analyzing (${status})...`),
        });
  const { id, filename, status, duration_seconds = null } = flight;
  const result = { flight: { id, filename, status, duration_seconds }, report: await api.getFlightReport(id) };
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    const retry = err.retryAfter ? ` (retry after ${err.retryAfter}s)` : "";
    return `FlightAssistant API error [${err.code}] (HTTP ${err.status})${retry}: ${err.message}`;
  }
  if (err instanceof ULogValidationError) {
    return `ULog validation error [${err.code}]: ${err.message}`;
  }
  return `Error: ${err instanceof Error ? err.message : String(err)}`;
}

export interface BridgeOptions {
  api: FlightAssistantClient;
  /** Connection to the hosted server. */
  remote: Transport;
}

export function hostedTransport(mcpUrl: string, apiKey: string): Transport {
  return new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": `flightassistant-mcp/${PACKAGE_VERSION}` },
    },
  });
}

/** Connect to the hosted server and return a server that forwards to it. */
export async function createBridge({ api, remote }: BridgeOptions): Promise<Server> {
  const hosted = new Client({ name: "flightassistant-mcp", version: PACKAGE_VERSION });
  await hosted.connect(remote);
  const { prompts, resources } = hosted.getServerCapabilities() ?? {};

  const server = new Server(
    { name: "flightassistant", version: PACKAGE_VERSION },
    {
      capabilities: { tools: {}, ...(prompts ? { prompts: {} } : {}), ...(resources ? { resources: {} } : {}) },
      instructions: hosted.getInstructions(),
    }
  );
  server.onclose = () => void hosted.close();

  server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    const { tools, nextCursor } = await hosted.listTools(params);
    const forwarded = tools.filter((tool) => tool.name !== ANALYZE_LOCAL_LOG.name);
    return { tools: params?.cursor ? forwarded : [ANALYZE_LOCAL_LOG, ...forwarded], nextCursor };
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const progressToken = params._meta?.progressToken;
    const notify = (progress: { progress: number; total?: number; message?: string }) => {
      if (progressToken === undefined) return;
      extra
        .sendNotification({ method: "notifications/progress", params: { progressToken, ...progress } })
        .catch(() => {}); // progress is optional, the call goes on without it
    };
    if (params.name === ANALYZE_LOCAL_LOG.name) {
      try {
        return await analyzeLocalLog(api, params.arguments ?? {}, (progress, message) => notify({ progress, total: 100, message }));
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: describeError(err) }] };
      }
    }
    return hosted.callTool({ name: params.name, arguments: params.arguments }, CallToolResultSchema, {
      signal: extra.signal,
      timeout: TOOL_TIMEOUT_MS,
      ...(progressToken === undefined ? {} : { onprogress: notify }),
    });
  });

  if (prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, ({ params }) => hosted.listPrompts(params));
    server.setRequestHandler(GetPromptRequestSchema, ({ params }) => hosted.getPrompt(params));
  }
  if (resources) {
    server.setRequestHandler(ListResourcesRequestSchema, ({ params }) => hosted.listResources(params));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, ({ params }) => hosted.listResourceTemplates(params));
    server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => hosted.readResource(params));
  }
  return server;
}
