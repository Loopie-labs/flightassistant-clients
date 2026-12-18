import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createStyler } from "../ansi.js";
import { evaluateFleetCheck, pickReadyFiles, resolvePlotRecipes, watchFileKey } from "../automation.js";
import { runCli } from "../cli.js";
import { ULOG_MAGIC } from "../ulog.js";

const KEY = "fi_cli_test_key_automation";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const FLEET = {
  engine_version: 1,
  summary: { vehicles: 2, by_status: { ok: 1, watch: 1 }, flights: 12, air_hours: 3.5, open_alerts: 0, open_watches: 1, pending_metrics: 0 },
  vehicles: [
    { id: "veh-1", name: "Quad Alpha", health: { status: "watch", score: 71 }, alert_count: 1, usage: { flights: 8 } },
    { id: "veh-2", name: "Quad Bravo", health: { status: "ok", score: 96 }, alert_count: 0, usage: { flights: 4 } },
  ],
  alerts: [
    { vehicle_name: "Quad Alpha", level: "watch", message: "Vibration rose 40% over the last 3 flights", action: "Check mounts and props." },
  ],
  peer_outliers: [],
  battery_packs: [],
};

describe("automation commands: params --search, plots --out-dir, fleet --fail-on, watch", () => {
  let tempDir: string;
  let server: Server;
  let apiUrl: string;
  let uploads = 0;
  let lastParamSearch: Record<string, unknown> | null = null;
  const plotRequests: string[] = [];

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fa-automation-test-"));
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const port = (server.address() as AddressInfo).port;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "PUT" && url.pathname.startsWith("/r2-upload/")) {
        for await (const _ of req) {
          // drain
        }
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/files/")) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG);
        return;
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        send(401, { error: { code: "unauthorized", message: "Invalid key" } });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw && String(req.headers["content-type"]).includes("application/json") ? JSON.parse(raw) : {};

      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/forensic/param_search") {
        lastParamSearch = body;
        send(200, {
          success: true,
          results: [
            {
              name: "NAV_RCL_ACT", value: 2, default: 2, value_label: "Return mode", default_label: "Return mode",
              is_non_default: false, short_desc: "Set RC loss failsafe mode",
              options: [{ value: 1, description: "Hold mode" }, { value: 2, description: "Return mode" }, { value: 3, description: "Land mode" }],
            },
            { name: "COM_RC_LOSS_T", value: 1.0, default: 0.5, unit: "s", is_non_default: true, short_desc: "RC loss time threshold" },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/plot-recipes") {
        send(200, { recipes: [
          { id: "altitude", title: "Altitude", topics: [] },
          { id: "attitude", title: "Attitude", topics: [] },
          { id: "airspeed", title: "Airspeed", topics: [] },
        ] });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-1/plots") {
        plotRequests.push(String(body.recipe));
        if (body.recipe === "airspeed") {
          send(422, { error: { code: "topic_missing", message: "airspeed is not logged" } });
          return;
        }
        send(201, { id: `plt-${body.recipe}`, flight_id: "flt-1", title: String(body.recipe), url: `http://127.0.0.1:${port}/files/${body.recipe}.png`, expires_at: "2026-12-20T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/fleet") {
        send(200, FLEET);
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/fleet/digest") {
        const fmt = url.searchParams.get("format") ?? "markdown";
        const minLevel = url.searchParams.get("min_level") ?? "all";
        send(200, {
          event: "fleet.digest",
          badge: "WATCH",
          summary: FLEET.summary,
          alerts: FLEET.alerts,
          vehicles_needing_attention: [],
          peer_outliers: [],
          battery_packs: [],
          dashboard_url: "https://flightassistant.app/vehicles",
          markdown: `# Fleet Drift Digest (${minLevel})\nBadge: WATCH`,
          slack: fmt === "slack" ? { text: "Slack fleet digest: WATCH", blocks: [] } : null,
          discord: fmt === "discord" ? { content: "Discord fleet digest: WATCH" } : null,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/fleet/digest/send") {
        send(200, {
          sent: true,
          delivered: true,
          badge: "WATCH",
          matched_alerts: 1,
          reason: `Delivered ${body.format} digest to webhook`,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights") {
        uploads++;
        const id = `flt-w${uploads}`;
        send(201, {
          id, status: "awaiting_upload", file_name: String(body.filename), created_at: "2026-12-11T00:00:00Z",
          links: { self: "", report: "", topics: "", plots: "", process: `/v1/flights/${id}/process` },
          upload: { url: `http://127.0.0.1:${port}/r2-upload/${id}`, method: "PUT", headers: {}, expires_at: "2026-12-12T00:00:00Z", max_bytes: 100000000 },
        });
        return;
      }
      const processMatch = url.pathname.match(/^\/v1\/flights\/(flt-w\d+)\/process$/);
      if (req.method === "POST" && processMatch) {
        send(202, { id: processMatch[1], status: "processing", file_name: "x.ulg", created_at: "", links: {} });
        return;
      }
      const flightMatch = url.pathname.match(/^\/v1\/flights\/(flt-w\d+)$/);
      if (req.method === "GET" && flightMatch) {
        send(200, { id: flightMatch[1], status: "ready", file_name: "x.ulg", created_at: "", links: {} });
        return;
      }
      if (req.method === "PATCH" && flightMatch) {
        send(200, { id: flightMatch[1], status: "processing", label: body.label, file_name: "x.ulg", created_at: "", links: {} });
        return;
      }
      const reportMatch = url.pathname.match(/^\/v1\/flights\/(flt-w\d+)\/report$/);
      if (req.method === "GET" && reportMatch) {
        const bad = reportMatch[1] === "flt-w1";
        send(200, {
          flight_id: reportMatch[1],
          verdict: bad ? "finding" : "no_actionable_issues",
          summary: {},
          findings: bad ? [{ id: "vib.high", severity: "high", title: "High vibration", t_start_s: 10 }] : [],
          coverage: {},
        });
        return;
      }
      send(404, { error: { code: "not_found", message: `${req.method} ${url.pathname}` } });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(tempDir, { recursive: true, force: true });
  });

  const env = (extra: Record<string, string> = {}) => ({
    FLIGHTASSISTANT_API_KEY: KEY,
    FLIGHTASSISTANT_API_URL: apiUrl,
    FLIGHTASSISTANT_CONFIG_DIR: join(tempDir, "cfg"),
    ...extra,
  });

  async function run(args: string[], extraIo: Record<string, unknown> = {}) {
    let out = "";
    let err = "";
    const code = await runCli(args, {
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
      env: env(),
      ...extraIo,
    });
    return { code, out, err };
  }

  it("searches parameters in plain English and shows what the values mean", async () => {
    const r = await run(["params", "flt-1", "--search", "what happens if the radio signal is lost", "--limit", "3"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(lastParamSearch, { query: "what happens if the radio signal is lost", top_k: 3 });
    assert.ok(r.out.includes("NAV_RCL_ACT"));
    assert.ok(r.out.includes("2 (Return mode)"));
    assert.ok(r.out.includes("3: Land mode"));
    assert.ok(r.out.includes("2: Return mode <- this flight"));
    assert.ok(r.out.includes("COM_RC_LOSS_T *"));
    assert.ok(r.out.includes("1 s"));

    const j = await run(["params", "flt-1", "--search", "rc loss", "--json"]);
    assert.equal(j.code, 0);
    assert.equal(JSON.parse(j.out).results[0].name, "NAV_RCL_ACT");

    const empty = await run(["params", "flt-1", "--search", "  "]);
    assert.equal(empty.code, 2);
  });

  it("saves several plots as PNG files and keeps going when one recipe fails", async () => {
    const dir = join(tempDir, "plots");
    const r = await run(["plots", "flt-1", "--out-dir", dir, "--quiet"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes("Saved 2 of 3 plot(s)"));
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ["flt-1-altitude.png", "flt-1-attitude.png"]);
    assert.equal((await readFile(join(dir, "flt-1-altitude.png")))[0], 0x89);

    plotRequests.length = 0;
    const md = await run(["plots", "flt-1", "--out-dir", join(tempDir, "plots2"), "--recipe", "attitude", "--md"]);
    assert.equal(md.code, 0);
    assert.deepEqual(plotRequests, ["attitude"]);
    assert.ok(md.out.includes("| attitude |"));

    const unknown = await run(["plots", "flt-1", "--out-dir", dir, "--recipe", "nope"]);
    assert.equal(unknown.code, 2);
    assert.ok(unknown.err.includes("Unknown plot recipe"));
  });

  it("fails the nightly fleet check only at or above the chosen level", async () => {
    const watch = await run(["fleet", "--fail-on", "watch"]);
    assert.equal(watch.code, 3);
    assert.ok(watch.out.includes("Quad Alpha"));
    assert.ok(watch.out.includes("Fleet check failed"));
    assert.ok(watch.out.includes("Next step: Check mounts and props."));

    const alert = await run(["fleet", "--fail-on", "alert"]);
    assert.equal(alert.code, 0);
    assert.ok(alert.out.includes("Fleet check passed"));

    const md = await run(["fleet", "--fail-on", "watch", "--md"]);
    assert.equal(md.code, 3);
    assert.ok(md.out.startsWith("## FlightAssistant fleet check"));
    assert.ok(md.out.includes("| Quad Alpha | WATCH | 71 | 1 | 8 |"));

    assert.equal((await run(["fleet", "--fail-on", "high"])).code, 2);
    assert.equal((await run(["analyze", "x.ulg", "--fail-on", "watch"])).code, 2);

    const slackDigest = await run(["fleet", "--format", "slack", "--min-level", "watch", "--fail-on", "watch"]);
    assert.equal(slackDigest.code, 3);
    assert.ok(slackDigest.out.includes("Slack fleet digest: WATCH"));

    const discordDigest = await run(["fleet", "--format", "discord"]);
    assert.equal(discordDigest.code, 0);
    assert.ok(discordDigest.out.includes("Discord fleet digest: WATCH"));

    const webhookWatch = await run([
      "fleet",
      "--webhook",
      "https://hooks.slack.com/services/T00/B00/X",
      "--notify-on",
      "watch",
      "--fail-on",
      "watch",
    ]);
    assert.equal(webhookWatch.code, 3);
    assert.ok(webhookWatch.out.includes("Delivered slack digest to webhook"));
  });

  it("uploads new logs from a folder once, remembers them, and skips files still being copied", async () => {
    const folder = join(tempDir, "field");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "a.ulg"), Buffer.concat([ULOG_MAGIC, Buffer.from("flight-a")]));
    await writeFile(join(folder, "b.ulg"), Buffer.concat([ULOG_MAGIC, Buffer.from("flight-b")]));
    await writeFile(join(folder, "notes.txt"), "not a log");

    const first = await run(["watch", folder, "--once", "--fail-on", "high"]);
    assert.equal(first.code, 3, first.err);
    assert.equal(uploads, 2);
    assert.ok(first.out.includes("a.ulg: "), first.out);
    assert.ok(first.out.includes("[--fail-on high]"));

    const again = await run(["watch", folder, "--once"]);
    assert.equal(again.code, 0);
    assert.equal(uploads, 2, "already uploaded files are not sent again");
    assert.ok(again.err.includes("No new logs"));

    await writeFile(join(folder, "c.ulg"), Buffer.concat([ULOG_MAGIC, Buffer.from("flight-c")]));
    const third = await run(["watch", folder, "--once", "--json"]);
    assert.equal(third.code, 0);
    assert.equal(uploads, 3);
    assert.equal(JSON.parse(third.out.trim()).verdict !== undefined, true);

    // Continuous mode: a file has to keep the same size between two looks before it is uploaded.
    await writeFile(join(folder, "d.ulg"), Buffer.concat([ULOG_MAGIC, Buffer.from("flight-d")]));
    const stop = new AbortController();
    let polls = 0;
    const cont = await run(["watch", folder, "--interval", "1", "--quiet"], {
      stopSignal: stop.signal,
      sleep: async () => {
        polls++;
        if (polls >= 2) stop.abort();
      },
    });
    assert.equal(cont.code, 0);
    assert.equal(uploads, 4, "d.ulg is uploaded on the second look");
  });

  it("skips logs already in the folder with --skip-existing", async () => {
    const folder = join(tempDir, "skip");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "old.ulg"), Buffer.concat([ULOG_MAGIC, Buffer.from("old")]));
    const before = uploads;
    const r = await run(["watch", folder, "--once", "--skip-existing"]);
    assert.equal(r.code, 0);
    assert.equal(uploads, before);
  });

  it("has small helpers that behave", () => {
    assert.deepEqual(resolvePlotRecipes(undefined, ["a", "b"]), ["a", "b"]);
    assert.deepEqual(resolvePlotRecipes("b, a,b", ["a", "b"]), ["b", "a"]);
    const state = { version: 1 as const, folder: "/x", uploaded: { [watchFileKey("/x/done.ulg", 10, 1)]: { flightId: "f", at: "" } } };
    const prev = new Map([["/x/grow.ulg", 5], ["/x/still.ulg", 20]]);
    const ready = pickReadyFiles(
      [
        { path: "/x/done.ulg", size: 10, mtimeMs: 1 },
        { path: "/x/grow.ulg", size: 9, mtimeMs: 2 },
        { path: "/x/still.ulg", size: 20, mtimeMs: 3 },
        { path: "/x/empty.ulg", size: 0, mtimeMs: 4 },
      ],
      prev,
      state,
      false
    );
    assert.deepEqual(ready.map((r) => r.path), ["/x/still.ulg"]);
    const check = evaluateFleetCheck(FLEET as never, "alert");
    assert.equal(check.failed, false);
    assert.equal(createStyler(false).bold("x"), "x");
  });
});
