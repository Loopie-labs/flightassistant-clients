/**
 * Shared MCP server and tool registrations for both:
 *   - #16 Remote Streamable HTTP MCP server
 *   - #17 Local stdio MCP server (adds `analyze_local_log`)
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ApiError,
  FlightIntelligenceClient,
  FlightReport,
  isInlineablePng,
} from "./api-client.js";
import { ULogValidationError, validateLocalULogFile } from "./ulog.js";

async function readLocalJson(dir: string, filename: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(join(dir, filename), "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const EVIDENCE_RULES_INSTRUCTIONS = [
  "FlightAssistant provides deterministic PX4 ULog telemetry diagnostics.",
  "Follow these evidence rules strictly when answering users:",
  "1. Missing or unlogged data is 'not evaluated' — NEVER report an unevaluated subsystem as healthy or a pass. Always mention coverage.not_logged and coverage.incomplete gaps when relevant.",
  "2. Return-to-Launch (RTL) is NOT a failsafe unless PX4 explicitly asserted a failsafe finding.",
  "3. Cite exact finding titles/IDs and timestamps (in seconds) from tool evidence.",
  "4. Do NOT invent root causes (e.g., motor failure, battery failure) unless explicitly supported by findings and telemetry.",
  "5. When two sensors disagree, do not pick a culprit sensor without independent evidence.",
].join("\n");

export interface CreateServerOptions {
  client: FlightIntelligenceClient;
  includeLocalTools?: boolean;
  version?: string;
}

type PlotContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * Build `[TextContent(metadata), ImageContent(PNG)]` for plot tools. The image is
 * omitted (with an explicit note) unless it is a real PNG under the inline size budget.
 */
function plotContent(
  metadata: Record<string, unknown>,
  image: { data?: string; mimeType?: string } | null | undefined
): PlotContent[] {
  const inline = image?.data ? Buffer.from(image.data, "base64") : null;
  if (inline && isInlineablePng(inline)) {
    return [jsonText(metadata), { type: "image", data: image!.data!, mimeType: "image/png" }];
  }
  return [
    jsonText({
      ...metadata,
      inline_image: "omitted (unavailable or over 800 KB); open `url` to view the plot",
    }),
  ];
}

function formatError(err: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (err instanceof ApiError) {
    const retryHint = err.retryAfter ? ` (retry after ${err.retryAfter}s)` : "";
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `FlightAssistant API error [${err.code}] (HTTP ${err.status})${retryHint}: ${err.message}`,
        },
      ],
    };
  }
  if (err instanceof ULogValidationError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `ULog validation error [${err.code}]: ${err.message}`,
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${message}` }],
  };
}

function jsonText(value: unknown): { type: "text"; text: string } {
  return {
    type: "text",
    text: JSON.stringify(value, null, 2),
  };
}

type ToolExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
};

function createProgressReporter(extra: ToolExtra | undefined, total = 100) {
  const token = extra?._meta?.progressToken;
  const send = extra?.sendNotification;
  return async (progress: number, message: string) => {
    if (token === undefined || !send) return;
    try {
      await send({
        method: "notifications/progress",
        params: { progressToken: token, progress, total, message },
      });
    } catch {
      // Ignore notification transport errors; tool execution should continue.
    }
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export function createFlightIntelligenceMcpServer(options: CreateServerOptions): McpServer {
  const { client, includeLocalTools = false, version = "0.1.0" } = options;

  const server = new McpServer(
    {
      name: "flightassistant",
      version,
    },
    {
      instructions: EVIDENCE_RULES_INSTRUCTIONS,
    }
  );

  // 1. upload_flight_from_url
  server.tool(
    "upload_flight_from_url",
    "Upload a PX4 .ulg flight log from an allowed HTTPS URL, or import a PX4 Flight Review link (review.px4.io / logs.px4.io `plot_app?log=<id>`), and start deterministic analysis. Importing the same Flight Review log again returns the existing flight. Returns the flight id and status; set wait=true to poll until processing completes.",
    {
      url: z
        .string()
        .url()
        .describe("HTTPS URL of a .ulg file on an allowed storage host, or a PX4 Flight Review link."),
      name: z
        .string()
        .min(1)
        .optional()
        .describe("Optional .ulg filename (useful when the URL path does not end in .ulg)."),
      wait: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, poll until status is 'ready' or 'failed'."),
      timeout_s: z
        .number()
        .int()
        .min(5)
        .max(600)
        .optional()
        .default(180)
        .describe("Max seconds to wait when wait=true."),
    },
    { ...WRITE_ANNOTATIONS, openWorldHint: true },
    async ({ url, name, wait, timeout_s }, extra) => {
      try {
        const reportProgress = createProgressReporter(extra, 100);
        await reportProgress(10, "Submitting flight URL...");
        const created = await client.createFlightFromUrl(url, name);
        let polls = 0;
        const flight = wait
          ? await client.waitForFlightReady(created.id, {
              timeoutMs: timeout_s * 1000,
              onPoll: (f) => {
                polls += 1;
                const pct = Math.min(95, 20 + polls * 5);
                void reportProgress(pct, `Processing flight ${f.id} (${f.status})...`);
              },
            })
          : created;
        await reportProgress(100, `Flight ${flight.id} (${flight.status})`);
        return { content: [jsonText(flight)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 2. get_upload_url
  server.tool(
    "get_upload_url",
    "Request a presigned upload URL for a local .ulg file (up to 512 MB). Returns the PUT URL, flight id, and ready-to-run curl commands to upload the file and trigger processing.",
    {
      filename: z.string().min(1).describe("Original filename, e.g. 'flight_42.ulg'."),
      size: z
        .number()
        .int()
        .positive()
        .describe("File size in bytes (must be <= 536870912 / 512 MB)."),
    },
    WRITE_ANNOTATIONS,
    async ({ filename, size }) => {
      try {
        const flight = await client.requestPresignedUpload(filename, size);
        const upload = flight.upload;
        const safeShellFilename = `'${filename.replace(/'/g, "'\\''")}'`;
        const putCurl = upload
          ? `curl -s -X PUT -H "Content-Type: application/octet-stream" --upload-file ${safeShellFilename} '${upload.url}'`
          : null;
        const processCurl = `curl -s -X POST -H "Authorization: Bearer $FLIGHTASSISTANT_API_KEY" "${client.baseUrl}/flights/${flight.id}/process"`;

        return {
          content: [
            jsonText({
              flight_id: flight.id,
              status: flight.status,
              upload,
              curl_commands: {
                step_1_upload: putCurl,
                step_2_process: processCurl,
              },
              next_step:
                "After uploading to upload.url, call process_flight(flight_id) or run step_2_process, then poll get_flight(flight_id) until status is 'ready'.",
            }),
          ],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 3. process_flight
  server.tool(
    "process_flight",
    "Start processing a flight after uploading to its presigned URL, or retry a failed flight.",
    {
      flight_id: z.string().min(1).describe("Flight ID returned by get_upload_url or list_flights."),
    },
    WRITE_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        const flight = await client.processFlight(flight_id);
        return { content: [jsonText(flight)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // share_flight_report (#58)
  server.tool(
    "share_flight_report",
    "Create an unlisted public link to a flight's report (verdict, findings, failure timeline, coverage, altitude/battery/vibration). The page never includes GPS or location data. Only create one when the user asks to share the report.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be 'ready')."),
      expires_in_days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe("Days until the link stops working (default 30)."),
    },
    { ...WRITE_ANNOTATIONS, openWorldHint: true },
    async ({ flight_id, expires_in_days }) => {
      try {
        return { content: [jsonText(await client.createShare(flight_id, expires_in_days))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // list_vehicles / get_vehicle (#59)
  server.tool(
    "list_vehicles",
    "List the user's vehicles. Flights are grouped automatically by the flight controller's id (sys_uuid) in each log.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        return { content: [jsonText(await client.listVehicles())] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "get_vehicle",
    "Get a vehicle, its flights (oldest first, with each report's verdict and finding count) and, with include_trends, component trends across its recent flights: vibration p95, motor headroom, hover thrust, battery sag and EKF test ratios, with the latest flight compared to the earlier ones.",
    {
      vehicle_id: z.string().min(1).describe("Vehicle ID from list_vehicles."),
      include_trends: z.boolean().optional().default(true).describe("Also compute component trends (slower)."),
      trend_flights: z.number().int().min(2).max(25).optional().describe("How many recent flights the trends use (default 10)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ vehicle_id, include_trends, trend_flights }) => {
      try {
        const vehicle = await client.getVehicle(vehicle_id);
        const trends = include_trends ? await client.getVehicleTrends(vehicle_id, trend_flights) : undefined;
        return { content: [jsonText(trends ? { ...vehicle, trends } : vehicle)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // Fleet health: each vehicle judged against its own flight history.
  server.tool(
    "fleet_health",
    "Health of all the user's vehicles. Each vehicle is compared with its own flight history (hover thrust and power, per-motor balance, battery pack resistance, vibration, tracking, estimator and compass), so drift is found regardless of vehicle size. Returns vehicles worst first with their status (alert, watch, ok, learning), the open alerts across the fleet with plain-language messages and actions, vehicles that differ from others of the same build, and battery packs that report a serial number.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        return { content: [jsonText(await client.getFleetHealth())] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "vehicle_health",
    "One vehicle's health against its own baseline: status and score, alerts (sudden change, sustained drift, gradual trend with a projection of flights until a limit, or past an absolute limit), cross-metric insights such as one motor working harder or a pack aging, conditions that differed on the latest flight, usage since the last maintenance, and the maintenance/tuning/firmware events that restarted baselines. Cite alert messages and the flight they refer to; a metric in 'learning' has too few flights to judge drift.",
    {
      vehicle_id: z.string().min(1).describe("Vehicle ID from list_vehicles or fleet_health."),
      include_points: z.boolean().optional().default(false).describe("Include each metric's per-flight values (large)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ vehicle_id, include_points }) => {
      try {
        const health = await client.getVehicleHealth(vehicle_id);
        if (!include_points) {
          for (const metric of Object.values((health.metrics ?? {}) as Record<string, Record<string, unknown>>)) {
            delete metric.points;
          }
          const motors = health.motors as { motors?: Array<Record<string, unknown>> } | null | undefined;
          for (const motor of motors?.motors ?? []) delete motor.points;
        }
        return { content: [jsonText(health)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "log_maintenance",
    "Record maintenance the user says they did on a vehicle. It restarts the baseline of the affected metrics so the repair is not read as drift: propellers, motors_escs, airframe_repair and payload_change restart propulsion; battery restarts battery metrics; flight_controller, sensor_calibration, tuning and firmware restart control and sensor metrics; inspection and other only annotate. Only call this with work the user reports, never inferred work.",
    {
      vehicle_id: z.string().min(1).describe("Vehicle ID."),
      kind: z
        .enum([
          "propellers", "motors_escs", "battery", "airframe_repair", "flight_controller",
          "sensor_calibration", "payload_change", "tuning", "firmware", "inspection", "other",
        ])
        .describe("What was done."),
      occurred_at: z.string().optional().describe("ISO 8601 time of the work; defaults to now."),
      component: z.string().max(64).optional().describe("Which part, e.g. 'motor 3'."),
      note: z.string().max(1000).optional().describe("The user's description, in their words."),
    },
    WRITE_ANNOTATIONS,
    async ({ vehicle_id, kind, occurred_at, component, note }) => {
      try {
        return { content: [jsonText(await client.addMaintenance(vehicle_id, { kind, occurred_at, component, note }))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // rate_finding (#56)
  server.tool(
    "rate_finding",
    "Record the user's feedback on one finding of a flight report, e.g. when they say a finding is a false positive. Use the finding's `id` from get_flight_report. Only call this with the user's own judgment, never your own.",
    {
      flight_id: z.string().min(1).describe("Flight ID."),
      finding_id: z.string().min(3).describe("The finding's id, e.g. 'estimator.baro_pressure_step_change'."),
      verdict: z
        .enum(["correct", "false_positive", "wrong_time", "wrong_severity", "missed_issue", "other"])
        .describe("The user's verdict."),
      comment: z.string().max(2000).optional().describe("The user's explanation, in their words."),
    },
    { ...WRITE_ANNOTATIONS, idempotentHint: true },
    async ({ flight_id, finding_id, verdict, comment }) => {
      try {
        return { content: [jsonText(await client.rateFinding(flight_id, finding_id, verdict, comment))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 4. list_flights
  server.tool(
    "list_flights",
    "List your FlightAssistant flights (newest first, including both web-app and API uploads).",
    {
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum number of flights to return (1-100, default 20)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ limit }) => {
      try {
        const data = await client.listFlights(limit);
        return { content: [jsonText(data)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "get_flight",
    "Get flight status ('awaiting_upload', 'processing', 'ready', 'failed') and metadata (PX4 version, hardware, duration).",
    {
      flight_id: z.string().min(1).describe("Flight ID."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        const flight = await client.getFlight(flight_id);
        return { content: [jsonText(flight)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 5b. rename_flight
  server.tool(
    "rename_flight",
    "Update the display label for an existing flight in your account.",
    {
      flight_id: z.string().min(1).describe("Flight ID."),
      label: z.string().min(1).max(120).describe("New display label for the flight."),
    },
    { ...WRITE_ANNOTATIONS, idempotentHint: true },
    async ({ flight_id, label }) => {
      try {
        const flight = await client.updateFlightLabel(flight_id, label);
        return { content: [jsonText(flight)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 5c. delete_flight
  server.tool(
    "delete_flight",
    "Permanently delete a flight and its processed telemetry from your FlightAssistant account.",
    {
      flight_id: z.string().min(1).describe("Flight ID to permanently delete."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ flight_id }) => {
      try {
        const result = await client.deleteFlight(flight_id);
        return { content: [jsonText(result)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 6. get_flight_report
  server.tool(
    "get_flight_report",
    "Get the deterministic expert flight report: verdict, findings ranked by severity with evidence (topics, fields, timestamps), observations, recommended actions, and coverage gaps. IMPORTANT: Always cite finding titles/timestamps; treat coverage.not_logged/incomplete as 'not evaluated' (never healthy); never call RTL a failsafe unless PX4 asserted a failsafe.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        const report = await client.getFlightReport(flight_id);
        return { content: [jsonText(report)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 7. search_topics
  server.tool(
    "search_topics",
    "List or search logged ULog topics and their available fields for a flight.",
    {
      flight_id: z.string().min(1).describe("Flight ID."),
      query: z
        .string()
        .optional()
        .describe("Optional substring filter for topic or field names (e.g. 'battery', 'estimator', 'imu')."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, query }) => {
      try {
        const topics = await client.searchTopics(flight_id, query);
        return { content: [jsonText(topics)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 8. get_topic_data
  server.tool(
    "get_topic_data",
    "Read downsampled time-series telemetry for a ULog topic. Timestamps in the returned data are microseconds; start_s and end_s parameters are in seconds.",
    {
      flight_id: z.string().min(1).describe("Flight ID."),
      topic: z
        .string()
        .min(1)
        .describe("Topic id (e.g. 'vehicle_status_0') or bare topic name (e.g. 'battery_status')."),
      fields: z
        .array(z.string().min(1))
        .optional()
        .describe("Specific fields to include (omit for default fields)."),
      start_s: z.number().nonnegative().optional().describe("Optional window start in seconds."),
      end_s: z.number().nonnegative().optional().describe("Optional window end in seconds."),
      max_points: z
        .number()
        .int()
        .min(10)
        .max(5000)
        .optional()
        .default(500)
        .describe("Maximum number of evenly downsampled points to return."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, topic, fields, start_s, end_s, max_points }) => {
      try {
        const data = await client.getTopicData(flight_id, topic, {
          fields,
          startS: start_s,
          endS: end_s,
          maxPoints: max_points,
        });
        return { content: [jsonText(data)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "query_telemetry",
    "Run a read-only DuckDB SQL SELECT (or WITH ... SELECT) query across a flight's full-resolution Parquet topic tables. Supports cross-topic joins, ASOF JOIN timestamp alignment, derived metrics, and aggregations. Every topic view exposes `t_rel_s` (seconds since log start) alongside raw `timestamp` (microseconds).",
    {
      flight_id: z.string().min(1).describe("Flight ID in ready status."),
      sql: z
        .string()
        .min(1)
        .describe("Read-only DuckDB SQL SELECT query over logged topic views (t_rel_s available on all views)."),
      max_rows: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .optional()
        .default(500)
        .describe("Maximum rows returned (default 500, hard max 5000)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, sql, max_rows }) => {
      try {
        const result = await client.queryTelemetry(flight_id, { sql, max_rows });
        return { content: [jsonText(result)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "decode_events_and_flags",
    "Decode ULog console log_message strings, structured PX4 events, and firmware-versioned bitmasks/flag transitions (estimator_status_flags, estimator_event_flags, failsafe_flags, vehicle_status) into human-readable state changes with t_rel_s timestamps.",
    {
      flight_id: z.string().min(1).describe("Flight ID in ready status."),
      t_start_s: z.number().nonnegative().optional().describe("Window start in t_rel_s."),
      t_end_s: z.number().nonnegative().optional().describe("Window end in t_rel_s."),
      min_severity: z
        .enum(["debug", "info", "warning", "error"])
        .optional()
        .describe("Minimum message severity filter."),
      include_flag_transitions: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include decoded flag/bitmask transitions."),
      bitmask: z
        .object({
          topic: z.string().min(1),
          field: z.string().min(1),
          value: z.number().int().nonnegative(),
        })
        .optional()
        .describe("Decode a specific integer bitmask value seen in get_topic_data or window_inspector."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, t_start_s, t_end_s, min_severity, include_flag_transitions, bitmask }) => {
      try {
        const result = await client.decodeEventsAndFlags(flight_id, {
          t_start_s,
          t_end_s,
          min_severity,
          include_flag_transitions,
          bitmask,
        });
        return { content: [jsonText(result)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 9. list_plot_recipes
  server.tool(
    "list_plot_recipes",
    "List built-in plot recipe IDs supported by the plot tool (e.g. 'battery_power', 'attitude', etc.).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        const recipes = await client.listPlotRecipes();
        return { content: [jsonText(recipes)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 10. plot
  server.tool(
    "plot",
    "Render a PNG telemetry plot for a flight using either a named recipe (from list_plot_recipes) OR a topic + up to 8 fields. Returns the signed image URL and embedded PNG image.",
    {
      flight_id: z.string().min(1).describe("Flight ID."),
      recipe: z
        .string()
        .optional()
        .describe("Named plot recipe id (mutually exclusive with topic/fields)."),
      topic: z
        .string()
        .optional()
        .describe("ULog topic name (requires fields; mutually exclusive with recipe)."),
      fields: z
        .array(z.string().min(1))
        .min(1)
        .max(8)
        .optional()
        .describe("1 to 8 fields from the topic to plot."),
      title: z.string().max(200).optional().describe("Optional custom plot title."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, recipe, topic, fields, title }) => {
      try {
        if (Boolean(recipe) === Boolean(topic)) {
          return formatError(new Error("Provide exactly one of `recipe` or `topic` (with `fields`)."));
        }
        if (topic && (!fields || fields.length === 0)) {
          return formatError(new Error("`fields` is required when plotting a `topic`."));
        }

        const plot = await client.createPlot(flight_id, { recipe, topic, fields, title });
        const img = await client.fetchPlotImageBase64(plot.url);
        return { content: plotContent({ ...plot }, img) };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 10b. plot_composite
  server.tool(
    "plot_composite",
    "Render a multi-panel (up to 4 stacked subplots) time-synchronized PNG telemetry plot sharing flight-relative time `t_rel_s`, with optional `[t_start_s, t_end_s]` zoom window, `flight_phases` mode shading, and report finding / custom event markers. Returns both the signed PNG URL and an embedded `image/png` ImageContent block.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in ready status)."),
      subplots: z
        .array(
          z.object({
            topic: z.string().min(1).describe("ULog topic name (e.g. battery_status, vehicle_local_position)."),
            fields: z
              .array(z.string().min(1))
              .min(1)
              .max(8)
              .describe("1 to 8 numeric fields from this topic to plot."),
            title: z.string().max(120).optional().describe("Optional panel title (defaults to topic name)."),
            y_label: z.string().max(60).optional().describe("Optional Y-axis unit/label."),
          })
        )
        .min(1)
        .max(4)
        .describe("1 to 4 stacked subplot specifications sharing the `t_rel_s` time axis."),
      t_start_s: z.number().optional().describe("Optional zoom window start in flight-relative seconds `t_rel_s`."),
      t_end_s: z.number().optional().describe("Optional zoom window end in flight-relative seconds `t_rel_s`."),
      shade_phases: z
        .boolean()
        .optional()
        .default(true)
        .describe("Shade PX4 `flight_phases` flight modes in the background (default true)."),
      annotate_findings: z
        .boolean()
        .optional()
        .default(true)
        .describe("Draw vertical dashed markers for report findings inside the time window (default true)."),
      markers: z
        .array(
          z.object({
            t_s: z.number().describe("Event timestamp in `t_rel_s` seconds."),
            label: z.string().max(60).optional().describe("Optional marker label."),
          })
        )
        .max(15)
        .optional()
        .describe("Optional custom vertical event markers."),
      title: z.string().max(200).optional().describe("Optional overall figure title."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, subplots, t_start_s, t_end_s, shade_phases, annotate_findings, markers, title }) => {
      try {
        const res = await client.createCompositePlot(flight_id, {
          subplots,
          t_start_s,
          t_end_s,
          shade_phases,
          annotate_findings,
          markers,
          title,
        });
        const { image_base64, mime_type, ...metadata } = res;
        return { content: plotContent(metadata, { data: image_base64, mimeType: mime_type }) };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // 11. Local-only tool (#17): analyze_local_log
  if (includeLocalTools) {
    server.tool(
      "analyze_local_log",
      "Validate a local PX4 .ulg file on disk (checks ULog magic bytes and <= 512 MB limit), upload it via presigned URL, wait for deterministic processing, and return the full flight report. Follow all evidence rules: cite finding titles/timestamps, report coverage.not_logged as 'not evaluated', never call RTL a failsafe unless asserted.",
      {
        path: z.string().min(1).describe("Path to a local .ulg file on disk."),
        timeout_s: z
          .number()
          .int()
          .min(10)
          .max(600)
          .optional()
          .default(180)
          .describe("Maximum seconds to wait for flight processing."),
      },
      WRITE_ANNOTATIONS,
      async ({ path, timeout_s }, extra) => {
        try {
          const reportProgress = createProgressReporter(extra, 100);
          await reportProgress(5, "Validating local ULog file...");
          const validated = await validateLocalULogFile(path);

          await reportProgress(15, `Uploading ${validated.resolvedPath}...`);
          const uploaded = await client.uploadLocalFile(
            validated.resolvedPath,
            validated.sizeBytes
          );

          let polls = 0;
          const readyFlight =
            uploaded.status === "ready"
              ? uploaded
              : await client.waitForFlightReady(uploaded.id, {
                  timeoutMs: timeout_s * 1000,
                  onPoll: (f) => {
                    polls += 1;
                    const pct = Math.min(90, 30 + polls * 5);
                    void reportProgress(pct, `Processing flight ${f.id} (${f.status})...`);
                  },
                });
          await reportProgress(95, "Fetching deterministic flight report...");
          const report = await client.getFlightReport(readyFlight.id);
          await reportProgress(100, "Flight report ready.");
          return {
            content: [
              jsonText({
                flight: {
                  id: readyFlight.id,
                  filename: readyFlight.filename,
                  status: readyFlight.status,
                  duration_seconds: readyFlight.duration_seconds ?? null,
                },
                report,
              }),
            ],
          };
        } catch (err) {
          return formatError(err);
        }
      }
    );
  }

  // 12. Forensic & parameter-intelligence tools
  server.tool(
    "failure_timeline",
    "Chronological PX4 failsafe, failure-detector, mode-change, and pre-condition timeline in flight-relative seconds (t_rel_s).",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        return { content: [jsonText(await client.runForensicAction(flight_id, "failure_timeline"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "flight_phases",
    "Segment a ready flight into chronological mode, armed, failsafe, and in-air intervals (t_rel_s).",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        return { content: [jsonText(await client.runForensicAction(flight_id, "phases"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "window_inspector",
    "Synchronized multi-topic snapshot within [t_start_s, t_end_s] in flight-relative seconds.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      t_start_s: z.number().describe("Window start time in flight-relative seconds (t_rel_s)."),
      t_end_s: z.number().describe("Window end time in flight-relative seconds (must be >= t_start_s)."),
      subsystems: z
        .array(
          z.enum([
            "vehicle_status",
            "estimator",
            "propulsion",
            "actuators",
            "electrical",
            "power_rail",
            "vibration",
            "gps",
            "airspeed",
          ])
        )
        .optional()
        .describe("Optional subset of subsystems to inspect; defaults to all available."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, t_start_s, t_end_s, subsystems }) => {
      try {
        return {
          content: [jsonText(await client.runForensicAction(flight_id, "window", { t_start_s, t_end_s, subsystems }))],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "correlate_events",
    "Chronological events around anchor_t_s with explicit lead/lag delta_s.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      anchor_t_s: z.number().describe("Anchor timestamp in flight-relative seconds (t_rel_s)."),
      window_s: z
        .number()
        .positive()
        .optional()
        .default(10.0)
        .describe("Half-window duration in seconds around anchor_t_s (default 10.0)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, anchor_t_s, window_s }) => {
      try {
        return {
          content: [jsonText(await client.runForensicAction(flight_id, "correlate", { anchor_t_s, window_s }))],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "topic_stats",
    "Server-side percentiles (min, p5, p50, p95, max, mean) and optional threshold counts for a PX4 topic in t_rel_s.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      topic: z.string().min(1).describe("ULog topic name or instance id (e.g. 'battery_status' or 'vehicle_status_0')."),
      fields: z.array(z.string().min(1)).optional().describe("Optional list of field names to summarize."),
      t_start_s: z.number().optional().describe("Optional window start in flight-relative seconds."),
      t_end_s: z.number().optional().describe("Optional window end in flight-relative seconds."),
      condition_field: z.string().optional().describe("Optional field name to count threshold crossings on."),
      condition_op: z
        .enum([">", ">=", "<", "<=", "==", "!="])
        .optional()
        .describe("Comparison operator for condition_field."),
      condition_value: z.number().optional().describe("Numeric threshold value for condition_field."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, topic, fields, t_start_s, t_end_s, condition_field, condition_op, condition_value }) => {
      try {
        return {
          content: [
            jsonText(
              await client.runForensicAction(flight_id, "topic_stats", {
                topic,
                fields,
                t_start_s,
                t_end_s,
                condition_field,
                condition_op,
                condition_value,
              })
            ),
          ],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "search_log_events",
    "Search PX4 logged messages, mode transitions, and failsafe events by keyword, severity, and time window.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      query: z.string().optional().describe("Optional case-insensitive substring filter for event text."),
      min_severity: z
        .enum(["low", "medium", "high"])
        .optional()
        .describe("Minimum event severity filter."),
      t_start_s: z.number().optional().describe("Optional start time in flight-relative seconds."),
      t_end_s: z.number().optional().describe("Optional end time in flight-relative seconds."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, query, min_severity, t_start_s, t_end_s }) => {
      try {
        return {
          content: [
            jsonText(await client.runForensicAction(flight_id, "search_events", { query, min_severity, t_start_s, t_end_s })),
          ],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "signal_anomaly_scan",
    "Phase-aware MAD outlier and changepoint step-shift scanner across telemetry channels.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      aspect: z
        .enum(["all", "vibration", "electrical", "estimator", "control", "propulsion", "navigation"])
        .optional()
        .default("all")
        .describe("Subsystem aspect to scan (default 'all')."),
      z_threshold: z
        .number()
        .positive()
        .optional()
        .default(4.5)
        .describe("Modified Z-score threshold for outlier detection (default 4.5)."),
      armed_only: z
        .boolean()
        .optional()
        .default(true)
        .describe("If true, restrict scan to armed flight segments (default true)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, aspect, z_threshold, armed_only }) => {
      try {
        return {
          content: [
            jsonText(await client.runForensicAction(flight_id, "anomaly_scan", { aspect, z_threshold, armed_only })),
          ],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "param_intelligence",
    "Diff PX4 initial parameters against airframe/system defaults, audit safety/config rules, and return actionable .params diffs.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        return { content: [jsonText(await client.runForensicAction(flight_id, "param_intelligence"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "tuning_advisor",
    "Analyze multicopter rate tracking, step-response overshoot, and gyro FFT peaks to produce conservative PX4 PID/notch tuning proposals and exportable .params diffs.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id }) => {
      try {
        return { content: [jsonText(await client.runForensicAction(flight_id, "tuning_advisor"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "triage_digest",
    "Generate a concise post-flight triage digest formatted for Slack, Discord, CI PR comments, or Markdown with pass/warning/fail badge and top findings.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      format: z
        .enum(["markdown", "ci", "slack", "discord", "json"])
        .optional()
        .default("markdown")
        .describe("Output format: markdown, ci, slack, discord, or json."),
      max_findings: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .default(5)
        .describe("Maximum number of top findings to include (1-10, default 5)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, format, max_findings }) => {
      try {
        return {
          content: [
            jsonText(
              await client.runForensicAction(flight_id, "triage_digest", {
                format,
                max_findings,
              })
            ),
          ],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "static_parameter_search",
    "Hybrid RAG search over PX4 parameter definitions intersected with the flight's actual parameter values and defaults.",
    {
      flight_id: z.string().min(1).describe("Flight ID (must be in 'ready' status)."),
      query: z.string().min(1).describe("Search query describing the PX4 parameter or behavior (e.g. 'battery failsafe', 'EKF2')."),
      top_k: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .default(8)
        .describe("Maximum number of parameter matches to return (1-20, default 8)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, query, top_k }) => {
      try {
        return {
          content: [jsonText(await client.runForensicAction(flight_id, "param_search", { query, top_k }))],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "get_boundary_verdict",
    "Get the autonomy/PX4 first-divergence verdict (origin, confidence, first_divergence_t_s, evidence, not_evaluated) from a cloud flight_id or local boundary artifacts directory.",
    {
      flight_id: z.string().min(1).optional().describe("Cloud Flight ID (must be in 'ready' status)."),
      local_dir: z.string().min(1).optional().describe("Local boundary artifacts directory containing boundary_report.json (stdio mode only)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, local_dir }) => {
      try {
        const resolvedLocal = includeLocalTools ? (local_dir ?? process.env.FLIGHTASSISTANT_LOCAL_DIR) : undefined;
        if (resolvedLocal) {
          const boundary = await readLocalJson(resolvedLocal, "boundary_report.json");
          if (!boundary) {
            return formatError(new Error(`boundary_report.json not found in ${resolvedLocal}`));
          }
          return {
            content: [jsonText({
              tier: boundary.tier,
              stack_profile: boundary.stack_profile ?? null,
              control_path: boundary.control_path,
              verdict: boundary.verdict,
              coverage: boundary.coverage,
            })],
          };
        }
        if (!flight_id) {
          return formatError(new Error("Provide either flight_id or local_dir."));
        }
        return { content: [jsonText(await client.runForensicAction(flight_id, "boundary_verdict"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "get_boundary_findings",
    "Get autonomy/PX4 boundary findings (offboard_setpoint_health, setpoint_tracking, vio_ekf_interface) from a flight_id or local boundary artifacts directory.",
    {
      flight_id: z.string().min(1).optional().describe("Cloud Flight ID (must be in 'ready' status)."),
      local_dir: z.string().min(1).optional().describe("Local boundary artifacts directory containing boundary_report.json (stdio mode only)."),
      analyzer: z.enum(["offboard_setpoint_health", "setpoint_tracking", "vio_ekf_interface"]).optional(),
      min_severity: z.enum(["critical", "high", "medium", "low", "info"]).optional(),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, local_dir, analyzer, min_severity }) => {
      try {
        const resolvedLocal = includeLocalTools ? (local_dir ?? process.env.FLIGHTASSISTANT_LOCAL_DIR) : undefined;
        if (resolvedLocal) {
          const boundary = await readLocalJson(resolvedLocal, "boundary_report.json");
          if (!boundary) {
            return formatError(new Error(`boundary_report.json not found in ${resolvedLocal}`));
          }
          let findings = Array.isArray(boundary.findings) ? (boundary.findings as Array<Record<string, unknown>>) : [];
          if (analyzer) findings = findings.filter((f) => f.analyzer === analyzer);
          if (min_severity) {
            const rank: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
            findings = findings.filter((f) => (rank[String(f.severity ?? "").toLowerCase()] ?? 0) >= rank[min_severity]);
          }
          return { content: [jsonText({ tier: boundary.tier, findings, coverage: boundary.coverage })] };
        }
        if (!flight_id) {
          return formatError(new Error("Provide either flight_id or local_dir."));
        }
        return {
          content: [jsonText(await client.runForensicAction(flight_id, "boundary_findings", { analyzer, min_severity }))],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "get_companion_manifest",
    "Get the companion telemetry extraction manifest (topics, message types, roles, skipped bulk topics, pairing metadata).",
    {
      flight_id: z.string().min(1).optional().describe("Cloud Flight ID (must be in 'ready' status)."),
      local_dir: z.string().min(1).optional().describe("Local boundary artifacts directory containing companion_manifest.json (stdio mode only)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, local_dir }) => {
      try {
        const resolvedLocal = includeLocalTools ? (local_dir ?? process.env.FLIGHTASSISTANT_LOCAL_DIR) : undefined;
        if (resolvedLocal) {
          const manifest = await readLocalJson(resolvedLocal, "companion_manifest.json");
          return { content: [jsonText({ manifest, available: manifest !== null })] };
        }
        if (!flight_id) {
          return formatError(new Error("Provide either flight_id or local_dir."));
        }
        return { content: [jsonText(await client.runForensicAction(flight_id, "companion_manifest"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "get_sync_status",
    "Get the companion-to-PX4 clock synchronization result (method, offset_us, uncertainty_ms, matched, drift_ppm, source_protocol).",
    {
      flight_id: z.string().min(1).optional().describe("Cloud Flight ID (must be in 'ready' status)."),
      local_dir: z.string().min(1).optional().describe("Local boundary artifacts directory containing sync_status.json (stdio mode only)."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, local_dir }) => {
      try {
        const resolvedLocal = includeLocalTools ? (local_dir ?? process.env.FLIGHTASSISTANT_LOCAL_DIR) : undefined;
        if (resolvedLocal) {
          const sync = await readLocalJson(resolvedLocal, "sync_status.json");
          return { content: [jsonText({ sync, available: sync !== null })] };
        }
        if (!flight_id) {
          return formatError(new Error("Provide either flight_id or local_dir."));
        }
        return { content: [jsonText(await client.runForensicAction(flight_id, "sync_status"))] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "compare_flights",
    "Compute a structured A/B regression diff between two ready flights (`flight_id_a` baseline vs `flight_id_b` comparison) across initial parameters, subsystem & boundary KPI deltas (`B - A` and `%` change), and report findings grouped into `resolved_in_b`, `new_in_b`, and `persistent_in_both`. Gracefully marks metrics unavailable in either log as `not_evaluated`.",
    {
      flight_id_a: z.string().min(1).describe("Baseline flight ID (ready status)."),
      flight_id_b: z.string().min(1).describe("Comparison flight ID (ready status)."),
      ignore_calibration_params: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "Exclude automatic calibration and flight-counter parameters (`CAL_*`, `EKF2_MAG_DECL`, `SENS_BOARD_*_OFF`, `LND_FLIGHT_T_*`) from the diff (default true)."
        ),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id_a, flight_id_b, ignore_calibration_params }) => {
      try {
        const res = await client.compareFlights({
          flight_id_a,
          flight_id_b,
          ignore_calibration_params,
        });
        return { content: [jsonText(res)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "plot_compare",
    "Render a time-aligned overlay PNG of two flights (`flight_id` = A, `compare_flight_id` = B) for shared metrics: `altitude_agl` (altitude above start), `vibration`, `battery_cell_voltage`, `tracking_error` (horizontal position vs setpoint). `align_by` sets each flight's time-zero: `log_start` (t_rel_s), `takeoff`, or `first_offboard`. Returns metadata (incl. per-flight anchor `t_rel_s`, plotted/skipped metrics), the signed PNG URL, and an embedded `image/png` ImageContent block.",
    {
      flight_id: z.string().min(1).describe("Flight A ID (ready status)."),
      compare_flight_id: z.string().min(1).describe("Flight B ID to overlay (ready status)."),
      align_by: z
        .enum(["log_start", "takeoff", "first_offboard"])
        .optional()
        .default("log_start")
        .describe("Time-zero anchor applied to each flight (default log_start)."),
      metrics: z
        .array(z.enum(["altitude_agl", "vibration", "battery_cell_voltage", "tracking_error"]))
        .min(1)
        .max(4)
        .optional()
        .describe("Metrics to overlay (default: all four; metrics not logged in both flights are reported as skipped)."),
      t_start_s: z.number().optional().describe("Window start in aligned seconds."),
      t_end_s: z.number().optional().describe("Window end in aligned seconds."),
      title: z.string().max(200).optional().describe("Optional figure title."),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ flight_id, compare_flight_id, align_by, metrics, t_start_s, t_end_s, title }) => {
      try {
        const res = await client.createComparePlot(flight_id, {
          compare_flight_id,
          align_by,
          metrics,
          t_start_s,
          t_end_s,
          title,
        });
        const { image_base64, mime_type, ...metadata } = res;
        return { content: plotContent(metadata, { data: image_base64, mimeType: mime_type }) };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    "search_fleet_flights",
    "Search across the user's ready flights by hardware board (`ver_hw`), PX4 version (`version_readable`), finding ID/severity (`finding_id`, `min_severity`), parameter value (`param_filter`, e.g. 'SYS_AUTOSTART=4041'), or KPI threshold (`kpi_filter`, e.g. 'accel_vib_p95 > 4.0').",
    {
      ver_hw: z.string().optional().describe("Hardware board substring (e.g. 'ARK_FPV')."),
      version_readable: z.string().optional().describe("PX4 firmware version/branch substring (e.g. '1.15.4')."),
      finding_id: z.string().optional().describe("Finding ID or title substring (e.g. 'offboard.stream_gap')."),
      param_filter: z.string().optional().describe("Parameter equality filter (e.g. 'SYS_AUTOSTART=4041')."),
      min_severity: z
        .enum(["info", "low", "medium", "high", "critical"])
        .optional()
        .describe("Minimum finding severity."),
      kpi_filter: z.string().optional().describe("KPI threshold expression (e.g. 'accel_vib_p95 > 4.0')."),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    READ_ONLY_ANNOTATIONS,
    async (args) => {
      try {
        const res = await client.searchFleetFlights(args);
        return { content: [jsonText(res)] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  // Built-in MCP Resource: diagnostic evidence rules
  server.resource(
    "evidence-rules",
    "flightassistant://evidence-rules",
    {
      description: "Mandatory diagnostic evidence rules for interpreting FlightAssistant PX4 reports.",
      mimeType: "text/plain",
    },
    async () => ({
      contents: [
        {
          uri: "flightassistant://evidence-rules",
          mimeType: "text/plain",
          text: EVIDENCE_RULES_INSTRUCTIONS,
        },
      ],
    })
  );

  // Built-in MCP Resource: recent flights
  server.resource(
    "recent-flights",
    "flightassistant://flights/recent",
    {
      description: "Most recent 10 flights uploaded to this FlightAssistant account.",
      mimeType: "application/json",
    },
    async () => {
      const flights = await client.listFlights(10);
      return {
        contents: [
          {
            uri: "flightassistant://flights/recent",
            mimeType: "application/json",
            text: JSON.stringify(flights, null, 2),
          },
        ],
      };
    }
  );

  // Built-in MCP Resource: fleet health overview
  server.resource(
    "fleet-health",
    "flightassistant://fleet/health",
    {
      description: "Longitudinal health status across vehicles in this FlightAssistant account.",
      mimeType: "application/json",
    },
    async () => {
      const vehicles = await client.listVehicles();
      const vehicleList = Array.isArray((vehicles as { vehicles?: unknown[] }).vehicles)
        ? ((vehicles as { vehicles: Array<{ id: string }> }).vehicles)
        : [];
      const summaries = await Promise.all(
        vehicleList.slice(0, 10).map(async (v) => {
          try {
            return await client.getVehicleHealth(v.id);
          } catch {
            return { vehicle_id: v.id, status: "unavailable" };
          }
        })
      );
      return {
        contents: [
          {
            uri: "flightassistant://fleet/health",
            mimeType: "application/json",
            text: JSON.stringify({ vehicles: summaries }, null, 2),
          },
        ],
      };
    }
  );

  // Built-in MCP Resource Template: per-flight report
  server.resource(
    "flight-report",
    new ResourceTemplate("flightassistant://flight/{id}/report", { list: undefined }),
    {
      description: "Full deterministic FlightReport JSON for a specific flight ID (or 'latest', prefix, or label).",
      mimeType: "application/json",
    },
    async (uri, { id }) => {
      const flightId = Array.isArray(id) ? id[0] : id;
      const report = await client.getFlightReport(flightId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(report, null, 2),
          },
        ],
      };
    }
  );

  // Built-in MCP Prompts for guided workflows
  server.prompt(
    "rca-crash",
    "Root-cause analysis workflow for a PX4 crash or in-flight incident.",
    {
      flight_id: z.string().describe("Flight ID, UUID prefix, label, or 'latest'."),
    },
    async ({ flight_id }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Run a complete Root-Cause Analysis (RCA) for flight ${flight_id}:`,
              "1. Call `get_flight_report` and `triage_digest` to get verdict, findings, and coverage.",
              "2. Call `failure_timeline`, `flight_phases`, and `decode_events_and_flags` to establish exact `t_rel_s` timestamps.",
              "3. Call `correlate_events` and `window_inspector` around the earliest high-severity event.",
              "4. Call `param_intelligence` and `signal_anomaly_scan` to separate configuration vs hardware/estimator causes.",
              "5. Render a `plot_composite` figure covering the incident window.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "compare-ab",
    "Compare two flights (baseline A vs candidate B) across KPIs, parameters, and time-aligned telemetry.",
    {
      flight_id_a: z.string().describe("Baseline flight A ID (or 'previous')."),
      flight_id_b: z.string().describe("Candidate flight B ID (or 'latest')."),
    },
    async ({ flight_id_a, flight_id_b }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Perform an A/B comparison between flight ${flight_id_a} (baseline) and ${flight_id_b} (candidate):`,
              "1. Call `compare_flights` to diff KPIs, EKF/VIO metrics, and initial parameters.",
              "2. Call `plot_compare` with `align_by='takeoff'` to overlay altitude, vibration, battery cell voltage, and tracking error.",
              "3. Summarize improvements, regressions, and parameter changes.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "audit-offboard",
    "Audit PX4 offboard/autonomy boundary health, setpoint tracking, and VIO/EKF handoff.",
    {
      flight_id: z.string().describe("Flight ID, UUID prefix, label, or 'latest'."),
    },
    async ({ flight_id }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Audit offboard & autonomy boundary health for flight ${flight_id}:`,
              "1. Call `get_boundary_verdict` and `get_boundary_findings`.",
              "2. Call `flight_phases` and `decode_events_and_flags` to inspect mode transitions and failsafes.",
              "3. Call `param_intelligence` and `static_parameter_search` for COM_OF_LOSS_T, COM_OBL_RC_ACT, and EKF2_EV_DELAY.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "tune-multicopter",
    "Diagnose multicopter rate/attitude tracking, vibration, and notch/PID tuning.",
    {
      flight_id: z.string().describe("Flight ID, UUID prefix, label, or 'latest'."),
    },
    async ({ flight_id }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Audit multicopter tuning for flight ${flight_id}:`,
              "1. Call `tuning_advisor` and `signal_anomaly_scan` (aspect='vibration').",
              "2. Call `param_intelligence` to generate an advisory `.params` diff.",
              "3. Call `plot_composite` with `preset='vibration_and_motors'` or `'tracking'`.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "crash-triage",
    "Step-by-step PX4 flight crash/incident triage workflow using deterministic FlightAssistant tools.",
    {
      flight_or_path: z
        .string()
        .describe("Flight ID (if already uploaded) or local path to a .ulg file."),
    },
    async ({ flight_or_path }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Investigate this PX4 flight (${flight_or_path}) systematically:`,
              "1. If it is a local .ulg path, call `analyze_local_log`; otherwise call `get_flight_report`.",
              "2. Call `failure_timeline` and `flight_phases` to establish exact timestamps (t_rel_s) of arming, mode changes, failsafes, and failures.",
              "3. For the earliest high-severity event, call `correlate_events` and `window_inspector` around that timestamp.",
              "4. Call `param_intelligence` to check for misconfigured failsafe/estimator/motor parameters.",
              "5. Render at least one supporting `plot` for the primary finding.",
              "6. Summarize the root cause citing exact finding titles, timestamps, and coverage.not_logged gaps.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "tuning-audit",
    "Audit PX4 vibration, control, estimator, and parameter tuning on a ready flight.",
    {
      flight_id: z.string().describe("Ready flight ID to audit."),
    },
    async ({ flight_id }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Perform a tuning & health audit on flight ${flight_id}:`,
              "1. Call `get_flight_report` and `param_intelligence`.",
              "2. Run `signal_anomaly_scan` (aspect='all') to detect vibration, control, or estimator outliers.",
              "3. Use `plot` to render attitude/rate tracking and vibration spectra if available.",
              "4. Provide concrete parameter recommendations grounded in `static_parameter_search`.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  return server;
}
