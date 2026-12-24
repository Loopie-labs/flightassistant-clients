/**
 * Connects a local editor to the hosted FlightAssistant MCP server.
 *
 * Tools, prompts, resources and instructions all come from the hosted server.
 * This process adds one tool, `upload_local_log`, because only it can read
 * files on this machine.
 */

import {
  ApiError,
  FlightAssistantClient,
  prepareCompanionForUpload,
  sha256OfFile,
  ULogValidationError,
  validateLocalULogFile,
} from "@flightassistant/client";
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
const DEFAULT_WAIT_S = 180;

const UPLOAD_LOCAL_LOG: Tool = {
  name: "upload_local_log",
  description:
    "Upload a PX4 .ulg file from this computer (up to 512 MB) to the user's FlightAssistant account, wait until it is processed and return its flight_id and what flight_facts measured. A log that was uploaded with this tool before is not uploaded again.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, description: "Path to a local .ulg file." },
      companion_path: {
        type: "string",
        minLength: 1,
        description:
          "Optional log of the same flight from the companion computer: a ROS 2 bag (.mcap or .db3) or .jsonl. Every topic is uploaded except camera, lidar and other bulk ones.",
      },
      timeout_s: {
        type: "integer",
        minimum: 10,
        maximum: 600,
        default: DEFAULT_WAIT_S,
        description: "Maximum seconds to wait for processing.",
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

type RunHosted = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;

export async function uploadLocalLog(
  api: FlightAssistantClient,
  runHosted: RunHosted,
  args: Record<string, unknown>,
  report: Report
): Promise<CallToolResult> {
  if (typeof args.path !== "string" || !args.path) {
    throw new Error("`path` is required.");
  }
  if (args.companion_path !== undefined && (typeof args.companion_path !== "string" || !args.companion_path)) {
    throw new Error("`companion_path` must be a path.");
  }
  const seconds = Number(args.timeout_s ?? DEFAULT_WAIT_S);
  if (!(seconds >= 10 && seconds <= 600)) {
    throw new Error("`timeout_s` must be between 10 and 600.");
  }
  report(5, "Checking the log...");
  const file = await validateLocalULogFile(args.path);
  // Prepared first, so a companion log that cannot be used is reported before anything is uploaded.
  const companion = args.companion_path ? await prepareCompanionForUpload(args.companion_path) : undefined;
  try {
    report(15, `Uploading ${file.resolvedPath}...`);
    const uploaded = await api.uploadLocalFile(file.resolvedPath, file.sizeBytes, await sha256OfFile(file.resolvedPath));
    const flight = { flight_id: uploaded.id, filename: uploaded.filename };
    if (uploaded.status !== "ready") {
      let polls = 0;
      try {
        await api.waitForFlightReady(uploaded.id, {
          timeoutMs: seconds * 1000,
          onPoll: ({ status }) => report(Math.min(85, 30 + 5 * polls++), `Processing (${status})...`),
        });
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "processing_timeout")) throw err;
        const next = "The log is uploaded and still being processed. Call upload_local_log again with the same arguments; it will not be uploaded twice.";
        return { content: [{ type: "text", text: JSON.stringify({ ...flight, status: "processing", next }) }] };
      }
    }
    if (companion) {
      report(90, "Adding the companion log...");
      try {
        await api.attachCompanion(uploaded.id, companion.uploadPath, companion.uploadFilename);
      } catch (err) {
        throw new Error(`The flight is ready as ${uploaded.id}, but its companion log could not be added. ${describeError(err)}`);
      }
    }
    report(95, "Reading the facts...");
    const facts = await runHosted("flight_facts", { flight_id: uploaded.id });
    return { ...facts, content: [{ type: "text", text: JSON.stringify({ ...flight, status: "ready" }) }, ...facts.content] };
  } finally {
    await companion?.cleanup();
  }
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
    const forwarded = tools.filter((tool) => tool.name !== UPLOAD_LOCAL_LOG.name);
    return { tools: params?.cursor ? forwarded : [UPLOAD_LOCAL_LOG, ...forwarded], nextCursor };
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const progressToken = params._meta?.progressToken;
    const notify = (progress: { progress: number; total?: number; message?: string }) => {
      if (progressToken === undefined) return;
      extra
        .sendNotification({ method: "notifications/progress", params: { progressToken, ...progress } })
        .catch(() => {}); // progress is optional, the call goes on without it
    };
    if (params.name === UPLOAD_LOCAL_LOG.name) {
      try {
        const runHosted: RunHosted = async (name, args) =>
          (await hosted.callTool({ name, arguments: args }, CallToolResultSchema, {
            signal: extra.signal,
            timeout: TOOL_TIMEOUT_MS,
          })) as CallToolResult;
        return await uploadLocalLog(api, runHosted, params.arguments ?? {}, (progress, message) =>
          notify({ progress, total: 100, message })
        );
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
