/**
 * Typed HTTP client for the FlightAssistant Public API (/v1).
 * Matches the schemas in the public OpenAPI spec (contracts/openapi.v1.json).
 */

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { Readable } from "node:stream";

export type FlightStatus = "awaiting_upload" | "processing" | "ready" | "failed";

export interface UploadInstructions {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expires_at: string;
  max_bytes: number;
}

export interface FlightLinks {
  self: string;
  report: string;
  topics: string;
  plots: string;
  process?: string | null;
}

export interface SyncStatus {
  method: string;
  offset_us?: number | null;
  uncertainty_ms?: number | null;
  matched?: number | null;
  drift_ppm?: number | null;
  source_protocol?: string | null;
  clock_domain?: string | null;
}

export interface CompanionInfo {
  manifest?: Record<string, unknown> | null;
  sync?: SyncStatus | null;
}

export interface BoundaryFinding {
  id: string;
  analyzer: string;
  severity: string;
  t_start_s?: number | null;
  t_end_s?: number | null;
  /** Boundary analyzers set `summary`; vehicle-side findings carry `title`/`detail` instead. */
  summary?: string | null;
  title?: string | null;
  detail?: string | null;
  evidence?: Array<Record<string, unknown>>;
  tier: number;
  coverage?: Record<string, unknown>;
  sync?: SyncStatus | null;
  details?: Record<string, unknown> | null;
}

export interface BoundaryVerdict {
  origin: string;
  confidence: string;
  tier: number;
  first_divergence_t_s?: number | null;
  evidence: string[];
  contributing: string[];
  ruled_out: string[];
  not_evaluated: string[];
  rosout_context?: Array<Record<string, unknown>>;
}

export interface BoundaryReport {
  tier: number;
  stack_profile?: string | null;
  control_path?: Record<string, unknown> | null;
  verdict: BoundaryVerdict;
  findings: BoundaryFinding[];
  analyzers?: Record<string, unknown>;
  coverage?: Record<string, unknown>;
  companion?: CompanionInfo | null;
  logging_guidance?: Record<string, unknown>;
}

export interface Flight {
  id: string;
  session_id?: string | null;
  status: FlightStatus;
  filename: string;
  label?: string | null;
  source: "web" | "api";
  created_at: string;
  log_start_utc?: string | null;
  duration_seconds?: number | null;
  error?: string | null;
  metadata?: Record<string, unknown> | null;
  companion?: CompanionInfo | null;
  upload?: UploadInstructions | null;
  links: FlightLinks;
}

export interface FlightList {
  flights: Flight[];
}

export interface DeleteFlightResponse {
  deleted: boolean;
  id: string;
}

export interface Finding {
  id?: string | null;
  t_start_s?: number | null;
  t_end_s?: number | null;
  title: string;
  severity: string;
  confidence?: string | null;
  aspect?: string | null;
  source?: string | null;
  detail: string;
  evidence?: unknown;
  details?: Record<string, unknown> | null;
}

export interface ReportSummary {
  headline?: string | null;
  duration_s?: number | null;
  vehicle_type?: string | null;
  airframe?: string | null;
}

export interface Coverage {
  complete: boolean;
  evaluated: string[];
  not_logged: string[];
  incomplete: string[];
  not_applicable: string[];
  sync?: SyncStatus | null;
}

export interface SynthesisChainStep {
  t_rel_s?: number | null;
  delta_from_start_s?: number | null;
  capability?: string;
  id?: string;
  severity?: string;
  evidence_basis?: string;
  summary?: string;
}

export interface SynthesisCausalChain {
  chain_id?: string;
  cluster_id?: string;
  pattern?: string;
  summary?: string;
  start_t_rel_s?: number | null;
  duration_s?: number | null;
  leading_event?: SynthesisChainStep;
  steps?: SynthesisChainStep[];
  epistemic_note?: string;
}

export interface SynthesisHypothesis {
  id?: string;
  title?: string;
  confidence?: string;
  primary_signals?: string[];
  secondary_symptoms?: string[];
  deterministic_facts?: string[];
  non_deterministic_uncertainties?: string[];
  recommended_verification?: string[];
}

export interface FlightSynthesis {
  log_start_timestamp_us?: number | null;
  epistemic_summary?: Record<string, unknown>;
  incident_timeline?: Array<Record<string, unknown>>;
  correlated_clusters?: Array<Record<string, unknown>>;
  causal_chains?: SynthesisCausalChain[];
  progression_clusters?: Array<Record<string, unknown>>;
  progression_chains?: SynthesisCausalChain[];
  hypotheses?: SynthesisHypothesis[];
  blind_spots?: Record<string, unknown>;
}

export interface FlightReport {
  flight_id: string;
  generated_at: string;
  analyzer_version?: string | null;
  verdict: "pass" | "no_actionable_issues" | "finding" | "inconclusive";
  summary: ReportSummary;
  findings: Finding[];
  observations: Finding[];
  recommended_actions: string[];
  coverage: Coverage;
  limitations: string[];
  synthesis?: FlightSynthesis | null;
  boundary?: BoundaryReport | null;
  companion?: CompanionInfo | null;
}

export interface TopicSummary {
  id: string;
  name: string;
  instance?: number | null;
  fields: string[];
}

export interface TopicList {
  flight_id: string;
  topics: TopicSummary[];
}

export type Scalar = number | string | boolean | null;

export interface TopicData {
  flight_id: string;
  topic: string;
  fields: string[];
  columns: string[];
  total_rows: number;
  returned_rows: number;
  downsampled: boolean;
  data: Record<string, Scalar[]>;
}

export interface PlotRequest {
  recipe?: string;
  topic?: string;
  fields?: string[];
  title?: string;
}

export interface Plot {
  id: string;
  flight_id: string;
  title: string;
  url: string;
  expires_at: string;
}

export interface PlotRecipe {
  id: string;
  title: string;
  topics: string[];
}

export interface PlotRecipeList {
  recipes: PlotRecipe[];
}

export interface Share {
  token: string;
  url: string;
  created_at: string;
  expires_at?: string | null;
  revoked_at?: string | null;
  view_count: number;
}

export interface ShareList {
  data: Share[];
}

export interface Vehicle {
  id: string;
  name: string;
  hardware_uid?: string | null;
  hw_version?: string | null;
  vehicle_type?: string | null;
  airframe?: string | null;
  sys_autostart?: number | null;
  first_flight_at?: string | null;
  last_flight_at?: string | null;
  flight_count?: number | null;
}

export interface VehicleList {
  data: Vehicle[];
}

export interface VehicleFlight {
  id: string;
  session_id?: string | null;
  label?: string | null;
  file_name: string;
  status: string;
  log_start_utc?: string | null;
  duration_seconds?: number | null;
  report_verdict?: string | null;
  finding_count?: number | null;
  max_severity?: string | null;
  analyzer_version?: string | null;
}

export interface VehicleDetail extends Vehicle {
  flights: VehicleFlight[];
}

export interface VehicleHealth {
  vehicle_id: string;
  engine_version: number;
  status: "no_data" | "learning" | "ok" | "watch" | "alert";
  classification?: string | null;
  alerts: Array<Record<string, unknown>>;
  insights: Array<Record<string, unknown>>;
  conditions: Array<Record<string, unknown>>;
  usage: Record<string, unknown>;
  events: Array<Record<string, unknown>>;
  metrics: Record<string, unknown>;
  motors?: Record<string, unknown> | null;
  groups: Record<string, string>;
  flights: Array<Record<string, unknown>>;
  battery_pack?: string | null;
  pending_flight_ids: string[];
}

export interface VehicleTrends {
  vehicle_id: string;
  flights: Array<Record<string, unknown>>;
  metrics: Record<string, unknown>;
  alerts: Array<Record<string, unknown>>;
  pending_flight_ids: string[];
}

export interface FleetOverview {
  engine_version: number;
  summary: Record<string, unknown>;
  vehicles: Array<Record<string, unknown>>;
  alerts: Array<Record<string, unknown>>;
  peer_outliers: Array<Record<string, unknown>>;
  battery_packs: Array<Record<string, unknown>>;
}

export interface FleetDigest {
  event: "fleet.digest";
  badge: "HEALTHY" | "WATCH" | "ALERT";
  summary: Record<string, unknown>;
  alerts: Array<Record<string, unknown>>;
  vehicles_needing_attention: Array<Record<string, unknown>>;
  peer_outliers: Array<Record<string, unknown>>;
  battery_packs: Array<Record<string, unknown>>;
  dashboard_url?: string | null;
  markdown: string;
  slack?: Record<string, unknown> | null;
  discord?: Record<string, unknown> | null;
}

export interface FleetDigestWebhookResponse {
  sent: boolean;
  delivered: boolean;
  badge: "HEALTHY" | "WATCH" | "ALERT";
  matched_alerts: number;
  reason: string;
}

export interface VerifyFixExpectationResult {
  expectation: string;
  kind: string;
  stat?: string;
  outcome: "met" | "not_met" | "not_tested" | string;
  why?: string | null;
  measured?: unknown;
  before?: unknown;
  window_s?: number | null;
  [key: string]: unknown;
}

export interface VerifyFixResult {
  status: "fixed" | "still_there" | "change_not_made" | "not_tested" | string;
  results?: VerifyFixExpectationResult[];
  why?: string | null;
  other_verdicts?: Array<{ verdict_id: string; problem: string }>;
  [key: string]: unknown;
}

export interface CompanionAttachResult {
  manifest?: Record<string, unknown> | null;
  sync?: Record<string, unknown> | null;
}

export interface AccountStatus {
  user_id: string;
  plan: "free" | "team" | "enterprise";
  fleet_health_enabled: boolean;
  limits: {
    daily_flights: number | null;
    monthly_flights: number | null;
    rate_limit_per_minute: number;
    heavy_rate_limit_per_minute: number;
    max_ulog_bytes: number;
    raw_ulog_retention_days?: number | null;
  };
  usage: {
    flights_today: number;
    flights_this_month: number;
    resets_daily_at: string;
    resets_monthly_at: string;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: string;

  constructor(status: number, code: string, message: string, retryAfter?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Sent as the User-Agent, e.g. `my-tool/1.0`. */
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

export interface WaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  onPoll?: (flight: Flight) => void;
}

export function normalizeApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    return trimmed;
  }
  return `${trimmed}/v1`;
}

function vehicleManifest(vehicle?: string): { vehicle_id: string } | undefined {
  return vehicle ? { vehicle_id: vehicle } : undefined;
}

export class FlightAssistantClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new ApiError(
        401,
        "missing_api_key",
        "Missing FlightAssistant API key. Log in, or set FLIGHTASSISTANT_API_KEY."
      );
    }
    this.baseUrl = normalizeApiBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey.trim();
    this.userAgent = options.userAgent ?? "flightassistant-client";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.apiKey}`);
    headers.set("Accept", "application/json");
    headers.set("User-Agent", this.userAgent);
    if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(60_000),
    });

    const retryAfter = res.headers.get("retry-after") ?? undefined;
    const text = res.status === 204 ? "" : await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errObj = parsed as { error?: { code?: string; message?: string }; detail?: string } | null;
      const code = errObj?.error?.code ?? (res.status === 401 ? "unauthorized" : `http_${res.status}`);
      const message =
        errObj?.error?.message ??
        (typeof errObj?.detail === "string" ? errObj.detail : undefined) ??
        (text ? text.slice(0, 300) : `Request failed with HTTP ${res.status}`);
      throw new ApiError(res.status, code, message, retryAfter);
    }

    return (parsed ?? undefined) as T;
  }

  // --- Flights ---

  async listFlights(limit?: number): Promise<FlightList> {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.requestJson<FlightList>(`/flights${qs}`, { method: "GET" });
  }

  async getFlight(flightId: string): Promise<Flight> {
    return this.requestJson<Flight>(`/flights/${encodeURIComponent(flightId)}`, { method: "GET" });
  }

  async updateFlightLabel(flightId: string, label: string): Promise<Flight> {
    return this.requestJson<Flight>(`/flights/${encodeURIComponent(flightId)}`, {
      method: "PATCH",
      body: JSON.stringify({ label }),
    });
  }

  async deleteFlight(flightId: string): Promise<DeleteFlightResponse> {
    return this.requestJson<DeleteFlightResponse>(
      `/flights/${encodeURIComponent(flightId)}`,
      { method: "DELETE" }
    );
  }

  async createFlightFromUrl(url: string, filename?: string, vehicle?: string): Promise<Flight> {
    const payload: Record<string, unknown> = { url, manifest: vehicleManifest(vehicle) };
    if (filename && filename.trim()) {
      payload.filename = filename.trim();
    }
    return this.requestJson<Flight>("/flights", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  /** With `sha256`, a log uploaded with the same `sha256` before comes back as that flight instead of a new one. */
  async requestPresignedUpload(filename: string, size: number, sha256?: string, vehicle?: string): Promise<Flight> {
    return this.requestJson<Flight>("/flights", {
      method: "POST",
      body: JSON.stringify({ filename, size, sha256, manifest: vehicleManifest(vehicle) }),
    });
  }

  async uploadFlightMultipart(filePath: string, sha256?: string, vehicle?: string): Promise<Flight> {
    const bytes = await readFile(filePath);
    const form = new FormData();
    if (sha256) form.append("sha256", sha256);
    if (vehicle) form.append("manifest", JSON.stringify(vehicleManifest(vehicle)));
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), basename(filePath));
    return this.requestJson<Flight>("/flights", {
      method: "POST",
      body: form,
    });
  }

  async putToPresignedUrl(upload: UploadInstructions, filePath: string): Promise<void> {
    const info = await stat(filePath);
    const headers = new Headers(upload.headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/octet-stream");
    }
    headers.set("Content-Length", String(info.size));
    const stream = Readable.toWeb(createReadStream(filePath)) as unknown as BodyInit;
    const res = await this.fetchImpl(upload.url, {
      method: upload.method,
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ApiError(
        res.status,
        "presigned_upload_failed",
        `Upload to storage failed (HTTP ${res.status}): ${text.slice(0, 200)}`
      );
    }
  }

  async processFlight(flightId: string): Promise<Flight> {
    return this.requestJson<Flight>(`/flights/${encodeURIComponent(flightId)}/process`, {
      method: "POST",
    });
  }

  /**
   * Upload a local .ulg file using presigned R2 URLs when available,
   * falling back to direct multipart upload for local dev setups without R2.
   * `vehicle` names the vehicle when the log does not, as with simulators; the board's own id in the log wins.
   */
  async uploadLocalFile(filePath: string, size: number, sha256?: string, vehicle?: string): Promise<Flight> {
    const filename = basename(filePath);
    try {
      const created = await this.requestPresignedUpload(filename, size, sha256, vehicle);
      if (created.upload) {
        await this.putToPresignedUrl(created.upload, filePath);
        return await this.processFlight(created.id);
      }
      return created;
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 501 ||
          err.status === 503 ||
          err.code === "uploads_unavailable" ||
          err.code === "storage_not_configured") &&
        size < 100 * 1024 * 1024
      ) {
        return this.uploadFlightMultipart(filePath, sha256, vehicle);
      }
      throw err;
    }
  }

  async waitForFlightReady(flightId: string, options: WaitOptions = {}): Promise<Flight> {
    const timeoutMs = options.timeoutMs ?? 180_000;
    const pollIntervalMs = options.pollIntervalMs ?? 1_500;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const flight = await this.getFlight(flightId);
      options.onPoll?.(flight);

      if (flight.status === "ready") {
        return flight;
      }
      if (flight.status === "failed") {
        throw new ApiError(
          409,
          "flight_failed",
          flight.error ?? `Flight ${flightId} failed during processing.`
        );
      }
      if (Date.now() >= deadline) {
        throw new ApiError(
          504,
          "processing_timeout",
          `Timed out waiting for flight ${flightId} to finish processing (last status: ${flight.status}).`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  // --- Reports & Forensic ---

  async getFlightReport(flightId: string): Promise<FlightReport> {
    return this.requestJson<FlightReport>(`/flights/${encodeURIComponent(flightId)}/report`, {
      method: "GET",
    });
  }

  async runForensicAction<T = Record<string, unknown>>(
    flightId: string,
    action: string,
    body: Record<string, unknown> = {}
  ): Promise<T> {
    return this.requestJson<T>(
      `/flights/${encodeURIComponent(flightId)}/forensic/${encodeURIComponent(action)}`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  }

  // --- Forensics: compare, SQL query, event decode ---

  async compareFlights(body: {
    flight_id_a: string;
    flight_id_b: string;
    ignore_calibration_params?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>("/flights/compare", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async queryTelemetry(
    flightId: string,
    body: { sql: string; max_rows?: number }
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(
      `/flights/${encodeURIComponent(flightId)}/query`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  async decodeEventsAndFlags(
    flightId: string,
    body: {
      t_start_s?: number;
      t_end_s?: number;
      min_severity?: "debug" | "info" | "warning" | "error";
      include_flag_transitions?: boolean;
    }
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(
      `/flights/${encodeURIComponent(flightId)}/decode`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  // --- Topics ---

  async searchTopics(flightId: string, query?: string): Promise<TopicList> {
    const params = new URLSearchParams();
    if (query && query.trim()) {
      params.set("search", query.trim());
    }
    const qs = params.toString();
    return this.requestJson<TopicList>(
      `/flights/${encodeURIComponent(flightId)}/topics${qs ? `?${qs}` : ""}`,
      { method: "GET" }
    );
  }

  async getTopicData(
    flightId: string,
    topic: string,
    options: {
      fields?: string[];
      startS?: number;
      endS?: number;
      maxPoints?: number;
    } = {}
  ): Promise<TopicData> {
    const params = new URLSearchParams();
    if (options.fields && options.fields.length > 0) {
      params.set("fields", options.fields.join(","));
    }
    if (options.startS !== undefined) {
      params.set("start_us", String(Math.round(options.startS * 1_000_000)));
    }
    if (options.endS !== undefined) {
      params.set("end_us", String(Math.round(options.endS * 1_000_000)));
    }
    if (options.maxPoints !== undefined) {
      params.set("max_points", String(options.maxPoints));
    }
    const qs = params.toString();
    return this.requestJson<TopicData>(
      `/flights/${encodeURIComponent(flightId)}/topics/${encodeURIComponent(topic)}${qs ? `?${qs}` : ""}`,
      { method: "GET" }
    );
  }

  // --- Plots ---

  async listPlotRecipes(): Promise<PlotRecipeList> {
    return this.requestJson<PlotRecipeList>("/plot-recipes", { method: "GET" });
  }

  async createPlot(flightId: string, body: PlotRequest): Promise<Plot> {
    return this.requestJson<Plot>(`/flights/${encodeURIComponent(flightId)}/plots`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async downloadPlotBytes(plotUrl: string): Promise<{ data: Buffer; mimeType: string }> {
    const apiOrigin = new URL(this.baseUrl).origin;
    const targetUrl = plotUrl.startsWith("http")
      ? plotUrl
      : `${this.baseUrl.replace(/\/v1$/, "")}${plotUrl}`;
    const parsedTarget = new URL(targetUrl);
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      throw new ApiError(400, "invalid_plot_url", `Unsupported plot URL protocol: ${parsedTarget.protocol}`);
    }
    // Never leak the personal API key to a third-party/external origin.
    const headers: Record<string, string> =
      parsedTarget.origin === apiOrigin ? { Authorization: `Bearer ${this.apiKey}` } : {};
    const res = await this.fetchImpl(targetUrl, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new ApiError(res.status, "plot_download_failed", `Failed to download plot (HTTP ${res.status}).`);
    }
    const maxBytes = 10 * 1024 * 1024;
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new ApiError(413, "plot_too_large", "Plot image exceeds 10 MB limit.");
    }
    const mimeType = res.headers.get("content-type")?.split(";")[0] ?? "image/png";
    const data = Buffer.from(await res.arrayBuffer());
    if (data.byteLength > maxBytes) {
      throw new ApiError(413, "plot_too_large", "Plot image exceeds 10 MB limit.");
    }
    return { data, mimeType };
  }

  // --- Public Report Shares ---

  async createShare(flightId: string, expiresInDays?: number | null): Promise<Share> {
    return this.requestJson<Share>(`/flights/${encodeURIComponent(flightId)}/shares`, {
      method: "POST",
      body: JSON.stringify(expiresInDays === undefined ? {} : { expires_in_days: expiresInDays }),
    });
  }

  async listShares(flightId: string): Promise<ShareList> {
    return this.requestJson<ShareList>(`/flights/${encodeURIComponent(flightId)}/shares`, {
      method: "GET",
    });
  }

  async revokeShare(flightId: string, token: string): Promise<void> {
    await this.requestJson<void>(
      `/flights/${encodeURIComponent(flightId)}/shares/${encodeURIComponent(token)}`,
      { method: "DELETE" }
    );
  }

  // --- Vehicles & Fleet Health ---

  async listVehicles(): Promise<VehicleList> {
    return this.requestJson<VehicleList>("/vehicles", { method: "GET" });
  }

  async getVehicle(vehicleId: string): Promise<VehicleDetail> {
    return this.requestJson<VehicleDetail>(`/vehicles/${encodeURIComponent(vehicleId)}`, {
      method: "GET",
    });
  }

  async getVehicleHealth(vehicleId: string): Promise<VehicleHealth> {
    return this.requestJson<VehicleHealth>(`/vehicles/${encodeURIComponent(vehicleId)}/health`, {
      method: "GET",
    });
  }

  async getVehicleTrends(vehicleId: string, limit?: number): Promise<VehicleTrends> {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.requestJson<VehicleTrends>(
      `/vehicles/${encodeURIComponent(vehicleId)}/trends${qs}`,
      { method: "GET" }
    );
  }

  async getFleetHealth(): Promise<FleetOverview> {
    return this.requestJson<FleetOverview>("/fleet", { method: "GET" });
  }

  async getFleetDigest(
    format: "json" | "markdown" | "ci" | "slack" | "discord" = "markdown",
    minLevel: "all" | "watch" | "alert" = "all"
  ): Promise<FleetDigest> {
    const qs = `?format=${encodeURIComponent(format)}&min_level=${encodeURIComponent(minLevel)}`;
    return this.requestJson<FleetDigest>(`/fleet/digest${qs}`, { method: "GET" });
  }

  async sendFleetDigestWebhook(body: {
    webhook_url: string;
    webhook_secret?: string;
    format?: "json" | "markdown" | "ci" | "slack" | "discord";
    min_level?: "all" | "watch" | "alert";
    notify_on?: "always" | "watch" | "alert";
  }): Promise<FleetDigestWebhookResponse> {
    return this.requestJson<FleetDigestWebhookResponse>("/fleet/digest/send", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async verifyFix(body: {
    flight_id: string;
    verdict_flight_id: string;
    verdict_id?: string;
  }): Promise<VerifyFixResult> {
    const payload = {
      flight_id: body.flight_id,
      verdict_flight_id: body.verdict_flight_id,
      ...(body.verdict_id ? { verdict_id: body.verdict_id } : {}),
    };
    const res = await this.requestJson<{ result?: VerifyFixResult } & Partial<VerifyFixResult>>(
      "/tools/verify_fix",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
    if (res && typeof res === "object" && res.result && typeof res.result === "object") {
      return res.result;
    }
    return res as VerifyFixResult;
  }

  async getAccountStatus(): Promise<AccountStatus> {
    return this.requestJson<AccountStatus>("/account", { method: "GET" });
  }

  async attachCompanion(
    flightId: string,
    filePath: string,
    uploadFilename?: string
  ): Promise<CompanionAttachResult> {
    const bytes = await readFile(filePath);
    const form = new FormData();
    const fname = uploadFilename || basename(filePath);
    form.append("files", new Blob([bytes], { type: "application/octet-stream" }), fname);
    return this.requestJson<CompanionAttachResult>(
      `/flights/${encodeURIComponent(flightId)}/companion`,
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(180_000),
      }
    );
  }
}
