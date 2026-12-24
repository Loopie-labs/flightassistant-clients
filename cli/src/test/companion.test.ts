import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { runCli } from "../cli.js";
import {
  classifyMcapTopic,
  inspectMcapFile,
  prepareCompanionForUpload,
  stripMcapFile,
  ULOG_MAGIC,
} from "@flightassistant/client";

const MCAP_MAGIC = Buffer.from([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]);

function encStr(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const h = Buffer.allocUnsafe(4);
  h.writeUInt32LE(b.byteLength, 0);
  return Buffer.concat([h, b]);
}

function encStrMap(entries: Array<[string, string]>): Buffer {
  const parts: Buffer[] = [];
  let len = 0;
  for (const [k, v] of entries) {
    const kb = encStr(k);
    const vb = encStr(v);
    parts.push(kb, vb);
    len += kb.byteLength + vb.byteLength;
  }
  const h = Buffer.allocUnsafe(4);
  h.writeUInt32LE(len, 0);
  return Buffer.concat([h, ...parts]);
}

function encU16U64Map(entries: Array<[number, bigint]>): Buffer {
  const b = Buffer.allocUnsafe(4 + entries.length * 10);
  b.writeUInt32LE(entries.length * 10, 0);
  let off = 4;
  for (const [k, v] of entries) {
    b.writeUInt16LE(k, off);
    b.writeBigUInt64LE(v, off + 2);
    off += 10;
  }
  return b;
}

function encRec(opcode: number, payload: Buffer): Buffer {
  const h = Buffer.allocUnsafe(9);
  h.writeUInt8(opcode, 0);
  h.writeBigUInt64LE(BigInt(payload.byteLength), 1);
  return Buffer.concat([h, payload]);
}

function encSchema(id: number, name: string, encoding = "ros2msg", data = Buffer.from("float32 x\n")): Buffer {
  const h = Buffer.allocUnsafe(2);
  h.writeUInt16LE(id, 0);
  const dLen = Buffer.allocUnsafe(4);
  dLen.writeUInt32LE(data.byteLength, 0);
  return encRec(3, Buffer.concat([h, encStr(name), encStr(encoding), dLen, data]));
}

function encChannel(id: number, schemaId: number, topic: string): Buffer {
  const h = Buffer.allocUnsafe(4);
  h.writeUInt16LE(id, 0);
  h.writeUInt16LE(schemaId, 2);
  return encRec(4, Buffer.concat([h, encStr(topic), encStr("cdr"), encStrMap([])]));
}

function encMsg(channelId: number, seq: number, tNs: bigint, data: Buffer): Buffer {
  const h = Buffer.allocUnsafe(22);
  h.writeUInt16LE(channelId, 0);
  h.writeUInt32LE(seq, 2);
  h.writeBigUInt64LE(tNs, 6);
  h.writeBigUInt64LE(tNs, 14);
  return encRec(5, Buffer.concat([h, data]));
}

function encChunk(
  innerRecords: Buffer,
  startNs: bigint,
  endNs: bigint,
  useZstd: boolean
): { record: Buffer; compression: string; uncompressedSize: number; compressedLen: number } {
  const compression = useZstd ? "zstd" : "";
  const zstdComp = (zlib as unknown as { zstdCompressSync?: (input: Uint8Array) => Buffer }).zstdCompressSync;
  const payloadBytes =
    useZstd && typeof zstdComp === "function" ? Buffer.from(zstdComp(innerRecords)) : innerRecords;
  const actualComp = useZstd && typeof zstdComp === "function" ? "zstd" : "";
  const uncompressedCrc = (zlib as unknown as { crc32?: (b: Uint8Array) => number }).crc32?.(innerRecords) ?? 0;

  const body = Buffer.allocUnsafe(28);
  body.writeBigUInt64LE(startNs, 0);
  body.writeBigUInt64LE(endNs, 8);
  body.writeBigUInt64LE(BigInt(innerRecords.byteLength), 16);
  body.writeUInt32LE(uncompressedCrc >>> 0, 24);
  const compLen = Buffer.allocUnsafe(8);
  compLen.writeBigUInt64LE(BigInt(payloadBytes.byteLength), 0);

  return {
    record: encRec(6, Buffer.concat([body, encStr(actualComp), compLen, payloadBytes])),
    compression: actualComp,
    uncompressedSize: innerRecords.byteLength,
    compressedLen: payloadBytes.byteLength,
  };
}

function crc32(buf: Buffer, prev = 0): number {
  const fn = (zlib as unknown as { crc32?: (b: Uint8Array, p?: number) => number }).crc32;
  if (typeof fn === "function") return fn(buf, prev) >>> 0;
  return 0;
}

async function buildTestMcap(
  outPath: string,
  mode: "indexed-zstd" | "unindexed"
): Promise<{ hasZstd: boolean }> {
  const schemas = [
    encSchema(1, "px4_msgs/msg/VehicleLocalPosition"),
    encSchema(2, "rcl_interfaces/msg/Log"),
    encSchema(3, "sensor_msgs/msg/Image"),
    encSchema(4, "sensor_msgs/msg/CompressedImage"),
  ];
  const channels = [
    encChannel(0, 1, "/fmu/out/vehicle_local_position"),
    encChannel(1, 2, "/rosout"),
    encChannel(2, 3, "/camera/image_raw"),
    encChannel(3, 4, "/hires_front/compressed"),
  ];

  const bulkPayload = Buffer.alloc(16 * 1024, 0xaa);
  const smallPayload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

  const headerRec = encRec(1, Buffer.concat([encStr("ros2"), encStr("test-writer")]));

  if (mode === "unindexed") {
    const dataParts = [
      MCAP_MAGIC,
      headerRec,
      ...schemas,
      ...channels,
      encMsg(2, 0, 1_000_000_000n, bulkPayload),
      encMsg(0, 0, 1_000_000_100n, smallPayload),
      encMsg(1, 0, 1_000_000_200n, smallPayload),
      encMsg(3, 0, 1_000_000_300n, bulkPayload),
      encMsg(0, 1, 1_000_000_400n, smallPayload),
    ];
    const dataBytes = Buffer.concat(dataParts);
    const dataEnd = encRec(15, Buffer.alloc(4));
    dataEnd.writeUInt32LE(crc32(dataBytes), 9);

    const footerPayload = Buffer.alloc(20);
    const summaryCrcBuf = Buffer.alloc(25);
    summaryCrcBuf.writeUInt8(2, 0);
    summaryCrcBuf.writeBigUInt64LE(20n, 1);
    footerPayload.writeUInt32LE(crc32(summaryCrcBuf), 16);
    const footer = encRec(2, footerPayload);

    await writeFile(outPath, Buffer.concat([dataBytes, dataEnd, footer, MCAP_MAGIC]));
    return { hasZstd: false };
  }

  // Indexed + zstd with:
  // - Chunk 1: pure bulk sensor channels 2 & 3 (tests skipping bulk chunks completely)
  // - Chunk 2: mixed boundary channels 0 & 1 + bulk channel 2 (tests filtering inside chunks)
  const chunk1Msgs = Buffer.concat([
    encMsg(2, 0, 1_000_000_000n, bulkPayload),
    encMsg(2, 1, 1_100_000_000n, bulkPayload),
    encMsg(3, 0, 1_200_000_000n, bulkPayload),
  ]);
  const chunk2Msgs = Buffer.concat([
    encMsg(0, 0, 2_000_000_000n, smallPayload),
    encMsg(1, 0, 2_100_000_000n, smallPayload),
    encMsg(2, 2, 2_200_000_000n, bulkPayload),
    encMsg(0, 1, 2_300_000_000n, smallPayload),
  ]);

  const c1 = encChunk(chunk1Msgs, 1_000_000_000n, 1_200_000_000n, true);
  const c2 = encChunk(chunk2Msgs, 2_000_000_000n, 2_300_000_000n, true);

  const metaRec = encRec(12, Buffer.concat([encStr("bag_meta"), encStrMap([["vehicle", "px4-quad"]])]));

  const prefix = Buffer.concat([MCAP_MAGIC, headerRec, ...schemas, ...channels]);
  const c1Offset = BigInt(prefix.byteLength);
  const c2Offset = c1Offset + BigInt(c1.record.byteLength);
  const metaOffset = c2Offset + BigInt(c2.record.byteLength);
  const dataPreCrc = Buffer.concat([prefix, c1.record, c2.record, metaRec]);
  const dataEnd = Buffer.allocUnsafe(13);
  dataEnd.writeUInt8(15, 0);
  dataEnd.writeBigUInt64LE(4n, 1);
  dataEnd.writeUInt32LE(crc32(dataPreCrc), 9);

  const summaryStart = BigInt(dataPreCrc.byteLength + dataEnd.byteLength);

  const buildChunkIndex = (
    startNs: bigint,
    endNs: bigint,
    off: bigint,
    len: bigint,
    cids: Array<[number, bigint]>,
    comp: string,
    cLen: number,
    uLen: number
  ) => {
    const h = Buffer.allocUnsafe(32);
    h.writeBigUInt64LE(startNs, 0);
    h.writeBigUInt64LE(endNs, 8);
    h.writeBigUInt64LE(off, 16);
    h.writeBigUInt64LE(len, 24);
    const tail = Buffer.allocUnsafe(16);
    tail.writeBigUInt64LE(BigInt(cLen), 0);
    tail.writeBigUInt64LE(BigInt(uLen), 8);
    const mLen = Buffer.allocUnsafe(8);
    mLen.writeBigUInt64LE(0n, 0);
    return encRec(8, Buffer.concat([h, encU16U64Map(cids), mLen, encStr(comp), tail]));
  };

  const ci1 = buildChunkIndex(
    1_000_000_000n,
    1_200_000_000n,
    c1Offset,
    BigInt(c1.record.byteLength),
    [
      [2, 0n],
      [3, 0n],
    ],
    c1.compression,
    c1.compressedLen,
    c1.uncompressedSize
  );
  const ci2 = buildChunkIndex(
    2_000_000_000n,
    2_300_000_000n,
    c2Offset,
    BigInt(c2.record.byteLength),
    [
      [0, 0n],
      [1, 0n],
      [2, 0n],
    ],
    c2.compression,
    c2.compressedLen,
    c2.uncompressedSize
  );

  const metaIdxHead = Buffer.allocUnsafe(16);
  metaIdxHead.writeBigUInt64LE(metaOffset, 0);
  metaIdxHead.writeBigUInt64LE(BigInt(metaRec.byteLength), 8);
  const metaIdx = encRec(13, Buffer.concat([metaIdxHead, encStr("bag_meta")]));

  const statsHead = Buffer.allocUnsafe(42);
  statsHead.writeBigUInt64LE(7n, 0);
  statsHead.writeUInt16LE(4, 8);
  statsHead.writeUInt32LE(4, 10);
  statsHead.writeUInt32LE(0, 14);
  statsHead.writeUInt32LE(1, 18);
  statsHead.writeUInt32LE(2, 22);
  statsHead.writeBigUInt64LE(1_000_000_000n, 26);
  statsHead.writeBigUInt64LE(2_300_000_000n, 34);
  const statsRec = encRec(
    11,
    Buffer.concat([
      statsHead,
      encU16U64Map([
        [0, 2n],
        [1, 1n],
        [2, 3n],
        [3, 1n],
      ]),
    ])
  );

  const summaryPreOffsets = Buffer.concat([...schemas, ...channels, statsRec, ci1, ci2, metaIdx]);
  const summaryOffsetStart = summaryStart + BigInt(summaryPreOffsets.byteLength);
  const fullSummary = Buffer.concat([summaryPreOffsets]);
  const footerPre = Buffer.allocUnsafe(25);
  footerPre.writeUInt8(2, 0);
  footerPre.writeBigUInt64LE(20n, 1);
  footerPre.writeBigUInt64LE(summaryStart, 9);
  footerPre.writeBigUInt64LE(summaryOffsetStart, 17);
  const sumCrc = crc32(footerPre, crc32(fullSummary));
  const footerPayload = Buffer.allocUnsafe(20);
  footerPayload.writeBigUInt64LE(summaryStart, 0);
  footerPayload.writeBigUInt64LE(summaryOffsetStart, 8);
  footerPayload.writeUInt32LE(sumCrc, 16);
  const footer = encRec(2, footerPayload);

  await writeFile(outPath, Buffer.concat([dataPreCrc, dataEnd, fullSummary, footer, MCAP_MAGIC]));
  return { hasZstd: c1.compression === "zstd" };
}

describe("zero-dep companion inspector, stripper & V2 workflow", () => {
  let tempDir: string;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fa-companion-test-"));
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("classifies PX4 uXRCE-DDS, MAVROS, VOXL, Nav2, and bulk camera/LiDAR topics accurately", () => {
    assert.deepEqual(classifyMcapTopic("/fmu/out/vehicle_local_position", "px4_msgs/msg/VehicleLocalPosition"), {
      keep: true,
      reason: "px4_or_mavros",
      profile: "px4_xrce_dds",
    });
    assert.equal(classifyMcapTopic("/camera/image_raw", "sensor_msgs/msg/Image").keep, false);
    assert.equal(classifyMcapTopic("/hires_front", "px4_msgs/msg/Something").keep, false);
    assert.equal(classifyMcapTopic("/qvio", "geometry_msgs/msg/PoseStamped").keep, true);
    assert.equal(classifyMcapTopic("/cmd_vel", "geometry_msgs/msg/Twist").profile, "nav2");
    assert.deepEqual(classifyMcapTopic("/planner/solve_time", "std_msgs/msg/Float64"), { keep: true, reason: "other_topic" });
    // The server refuses a bag that holds one of these.
    for (const type of ["ffmpeg_image_transport_msgs/msg/FFMPEGPacket", "livox_ros_driver2/msg/CustomMsg", "ouster_sensor_msgs/msg/PacketMsg"]) {
      assert.equal(classifyMcapTopic("/front", type).keep, false);
    }
  });

  it("inspects and strips indexed zstd MCAPs without bulk sensors", async () => {
    const rawMcap = join(tempDir, "indexed.mcap");
    const slimMcap = join(tempDir, "nested/slim.mcap");
    const { hasZstd } = await buildTestMcap(rawMcap, "indexed-zstd");

    const inspected = await inspectMcapFile(rawMcap);
    assert.equal(inspected.hasZstd, hasZstd);
    assert.equal(inspected.stackProfile, "px4_xrce_dds");
    assert.deepEqual(
      inspected.keptTopics.map((t) => t.topic),
      ["/fmu/out/vehicle_local_position", "/rosout"]
    );
    assert.deepEqual(
      inspected.skippedTopics.map((t) => t.topic),
      ["/camera/image_raw", "/hires_front/compressed"]
    );

    const stripped = await stripMcapFile(rawMcap, slimMcap);
    assert.ok(stripped.slimSizeBytes < stripped.originalSizeBytes);
    assert.equal(stripped.totalMessagesKept, 3);
    assert.equal(stripped.totalMessagesSkipped, 4);

    const reinspected = await inspectMcapFile(slimMcap);
    assert.deepEqual(
      reinspected.keptTopics.map((t) => [t.topic, t.messageCount]),
      [
        ["/fmu/out/vehicle_local_position", 2],
        ["/rosout", 1],
      ]
    );
    assert.equal(reinspected.skippedTopics.length, 0);

    // Custom topic allowlist
    const rosoutOnly = join(tempDir, "rosout_only.mcap");
    const customStrip = await stripMcapFile(rawMcap, rosoutOnly, { selectedTopics: ["/rosout"] });
    assert.deepEqual(
      customStrip.keptTopics.map((t) => [t.topic, t.messageCount]),
      [["/rosout", 1]]
    );
  });

  it("inspects and strips unindexed MCAPs cleanly", async () => {
    const rawMcap = join(tempDir, "unindexed.mcap");
    const slimMcap = join(tempDir, "unindexed_slim.mcap");
    await buildTestMcap(rawMcap, "unindexed");

    const inspected = await inspectMcapFile(rawMcap);
    assert.equal(inspected.keptTopics.length, 2);
    assert.equal(inspected.skippedTopics.length, 2);

    const stripped = await stripMcapFile(rawMcap, slimMcap);
    assert.equal(stripped.totalMessagesKept, 3);
    assert.ok(stripped.slimSizeBytes < stripped.originalSizeBytes);

    const reinspected = await inspectMcapFile(slimMcap);
    assert.deepEqual(
      reinspected.keptTopics.map((t) => [t.topic, t.messageCount]),
      [
        ["/fmu/out/vehicle_local_position", 2],
        ["/rosout", 1],
      ]
    );
  });

  it("keeps other topics smallest first while there is room, and always those a check reads", async () => {
    const file = async (name: string, bigMessage: number) => {
      const path = join(tempDir, name);
      const messages: Buffer[] = [];
      for (let i = 0; i < 20; i++) {
        messages.push(encMsg(0, i, BigInt(i), Buffer.alloc(100)));
        messages.push(encMsg(1, i, BigInt(i), Buffer.alloc(10)));
        messages.push(encMsg(2, i, BigInt(i), Buffer.alloc(bigMessage)));
      }
      const start = Buffer.concat([
        MCAP_MAGIC,
        encRec(1, Buffer.concat([encStr("ros2"), encStr("test-writer")])),
        encSchema(1, "px4_msgs/msg/VehicleLocalPosition"),
        encSchema(2, "my_msgs/msg/State"),
        encChannel(0, 1, "/fmu/out/vehicle_local_position"),
        encChannel(1, 2, "/planner/state"),
        encChannel(2, 2, "/planner/everything"),
      ]);
      const chunk = encChunk(Buffer.concat(messages), 0n, 20n, false).record;
      const end = Buffer.concat([encRec(15, Buffer.alloc(4)), encRec(2, Buffer.alloc(20)), MCAP_MAGIC]);
      await writeFile(path, Buffer.concat([start, chunk, end]));
      return path;
    };
    const kept = async (path: string, options: { maxBytes?: number; selectedTopics?: string[] }) => {
      const result = await stripMcapFile(path, join(tempDir, "room_slim.mcap"), options);
      return [result.keptTopics.map((t) => t.topic), result.skippedTopics.map((t) => [t.topic, t.reason])];
    };
    const [position, state, everything] = ["/fmu/out/vehicle_local_position", "/planner/state", "/planner/everything"];

    const small = await file("room.mcap", 1000);
    assert.deepEqual(await kept(small, {}), [[position, everything, state], []]);
    assert.deepEqual(await kept(small, { maxBytes: 12_000 }), [[position, state], [[everything, "too_large"]]]);
    // A topic the user names goes in without asking for room.
    assert.deepEqual((await kept(small, { selectedTopics: [everything] }))[0], [everything]);

    const large = await file("large.mcap", 256 * 1024 + 1);
    assert.deepEqual(await kept(large, {}), [[position, state], [[everything, "too_large"]]]);
    const prepared = await prepareCompanionForUpload(large);
    assert.deepEqual(prepared.stripStats?.keptTopics.map((t) => t.topic), [position, state]);
    await prepared.cleanup();
  });

  it("prepares .mcap and .jsonl companions and cleans up temporary artifacts", async () => {
    const rawMcap = join(tempDir, "prep.mcap");
    await buildTestMcap(rawMcap, "indexed-zstd");
    const prepared = await prepareCompanionForUpload(rawMcap);
    assert.equal(prepared.kind, "mcap");
    assert.ok(prepared.uploadFilename.endsWith("_slim.mcap"));
    await stat(prepared.uploadPath);
    await prepared.cleanup();
    await assert.rejects(() => stat(prepared.uploadPath));

    const jsonl = join(tempDir, "mavsdk.jsonl");
    await writeFile(jsonl, '{"t_s":1.0,"event":"mode_hold"}\n', "utf8");
    const prepJsonl = await prepareCompanionForUpload(jsonl);
    assert.equal(prepJsonl.kind, "jsonl");
    await prepJsonl.cleanup();

    const emptyJsonl = join(tempDir, "empty.jsonl");
    await writeFile(emptyJsonl, "   \n", "utf8");
    await assert.rejects(() => prepareCompanionForUpload(emptyJsonl), /no telemetry lines/);
  });

  it("runs `fa companion prepare` locally without an API key and refuses in-place overwrite", async () => {
    const rawMcap = join(tempDir, "local_cli.mcap");
    const slimOut = join(tempDir, "local_cli_out.mcap");
    await buildTestMcap(rawMcap, "indexed-zstd");

    const noKeyEnv = { FLIGHTASSISTANT_CONFIG_DIR: join(tempDir, "empty-cfg") };

    let inspectJson = "";
    const cInspect = await runCli(["companion", "prepare", rawMcap, "--inspect", "--json"], {
      stdout: (s) => { inspectJson += s; },
      stderr: () => {},
      env: noKeyEnv,
    });
    assert.equal(cInspect, 0);
    const parsedInspect = JSON.parse(inspectJson);
    assert.equal(parsedInspect.stackProfile, "px4_xrce_dds");
    assert.equal(parsedInspect.keptTopics.length, 2);

    let prepJson = "";
    const cPrep = await runCli(["companion", "prepare", rawMcap, "-o", slimOut, "--json"], {
      stdout: (s) => { prepJson += s; },
      stderr: () => {},
      env: noKeyEnv,
    });
    assert.equal(cPrep, 0);
    const parsedPrep = JSON.parse(prepJson);
    assert.equal(parsedPrep.output, slimOut);
    assert.ok(parsedPrep.upload_size_bytes < parsedPrep.original_size_bytes);
    // Ensure -o slimOut contains binary MCAP magic, not JSON overwritten by writeTextOutput
    const magicSlice = (await readFile(slimOut)).subarray(0, 8);
    assert.ok(magicSlice.equals(MCAP_MAGIC));

    let errInPlace = "";
    const cInPlace = await runCli(["companion", "prepare", slimOut, "-o", slimOut], {
      stdout: () => {},
      stderr: (s) => { errInPlace += s; },
      env: noKeyEnv,
    });
    assert.equal(cInPlace, 2);
    assert.ok(errInPlace.includes("overwrite input file in place"));
  });

  it("supports `fa analyze --companion --compare-with latest --fail-if --ignore --eval-out` and `fa companion attach`", async () => {
    const rawMcap = join(tempDir, "flow.mcap");
    const ulgPath = join(tempDir, "flow.ulg");
    const evalOut = join(tempDir, "out/eval.json");
    const evalOutNotEval = join(tempDir, "out/eval_noteval.json");
    await buildTestMcap(rawMcap, "indexed-zstd");
    await writeFile(ulgPath, Buffer.concat([ULOG_MAGIC, Buffer.from("sample-ulog")]));

    const KEY = "fi_cli_companion_e2e";
    let companionAttachedTo: string | null = null;
    let companionBodyBytes = 0;
    let sawCompareLatest = false;
    let includeNotLogged = false;

    const server: Server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const port = (server.address() as AddressInfo).port;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "PUT" && url.pathname.startsWith("/r2/")) {
        for await (const _ of req) {
          // drain
        }
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        send(401, { error: { code: "unauthorized", message: "bad key" } });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const buf = Buffer.concat(chunks);
      const body =
        buf.length > 0 && String(req.headers["content-type"]).includes("application/json")
          ? JSON.parse(buf.toString("utf8"))
          : {};

      if (req.method === "POST" && url.pathname === "/v1/flights") {
        send(201, {
          id: "flt-new",
          status: "awaiting_upload",
          file_name: body.filename,
          created_at: "2026-12-17T00:00:00Z",
          links: { process: "/v1/flights/flt-new/process" },
          upload: {
            url: `http://127.0.0.1:${port}/r2/flt-new`,
            method: "PUT",
            headers: {},
            expires_at: "2026-12-18T00:00:00Z",
            max_bytes: 100_000_000,
          },
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-new/process") {
        send(202, { id: "flt-new", status: "processing", file_name: "flow.ulg", created_at: "", links: {} });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/flights") {
        send(200, {
          flights: [
            { id: "flt-prev", status: "ready", filename: "prev.ulg", created_at: "2026-12-16T00:00:00Z" },
            { id: "flt-new", status: "ready", filename: "flow.ulg", created_at: "2026-12-17T00:00:00Z" },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/flights/flt-new") {
        send(200, { id: "flt-new", status: "ready", file_name: "flow.ulg", created_at: "", links: {} });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/flt-new/companion") {
        companionAttachedTo = "flt-new";
        companionBodyBytes = buf.byteLength;
        send(200, {
          manifest: { companion_type: "mcap" },
          sync: { sync_confidence: "high", offset_s: 0.02 },
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/flights/flt-new/report") {
        send(200, {
          flight_id: "flt-new",
          verdict: "finding",
          summary: {},
          findings: [{ id: "vib.z_excess", severity: "high", title: "High Z vibration", t_start_s: 12.0 }],
          boundary: {
            tier: 1,
            verdict: {
              origin: "autonomy_side",
              confidence: "high",
              tier: 1,
              evidence: ["boundary.offboard_dropout"],
              contributing: [],
              ruled_out: [],
              not_evaluated: [],
            },
            findings: [
              { id: "boundary.offboard_dropout", severity: "medium", summary: "Offboard heartbeat gap", t_start_s: 20.0 },
            ],
          },
          coverage: includeNotLogged ? { not_logged: ["battery_status"] } : { not_logged: [] },
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/flights/compare") {
        sawCompareLatest = body.flight_id_a === "flt-prev" && body.flight_id_b === "flt-new";
        send(200, {
          flight_id_a: "flt-prev",
          flight_id_b: "flt-new",
          findings_diff: {
            new_in_b: [{ id: "boundary.offboard_dropout", severity: "medium", title: "Offboard heartbeat gap" }],
            resolved_in_b: [],
            persistent_in_both: [],
          },
          kpi_deltas: [{ label: "Hover RMS vib (m/s^2)", status: "evaluated", a: 1.2, b: 2.1, delta: 0.9 }],
        });
        return;
      }
      send(404, { error: { code: "not_found", message: `${req.method} ${url.pathname}` } });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = {
      FLIGHTASSISTANT_API_KEY: KEY,
      FLIGHTASSISTANT_API_URL: apiUrl,
      FLIGHTASSISTANT_CONFIG_DIR: join(tempDir, "cfg"),
    };

    try {
      let jsonOut = "";
      let errOut = "";
      const codePass = await runCli(
        [
          "analyze",
          ulgPath,
          "--companion",
          rawMcap,
          "--compare-with",
          "latest",
          "--fail-if",
          "high>=1",
          "--ignore",
          "vib.*",
          "--eval-out",
          evalOut,
          "--json",
        ],
        {
          stdout: (s) => { jsonOut += s; },
          stderr: (s) => { errOut += s; },
          env,
        }
      );
      assert.equal(codePass, 0, errOut);
      assert.equal(companionAttachedTo, "flt-new");
      assert.ok(companionBodyBytes > 0 && companionBodyBytes < 20_000, "only slimmed companion should be uploaded");
      assert.equal(sawCompareLatest, true);

      const parsedJson = JSON.parse(jsonOut);
      assert.equal(parsedJson.evaluation.verdict, "pass");
      assert.equal(parsedJson.evaluation.ignored_findings.length, 1);
      assert.equal(parsedJson.evaluation.finding_counts.medium, 1);
      assert.ok(parsedJson.comparison?.kpi_deltas);

      const evalWritten = JSON.parse(await readFile(evalOut, "utf8"));
      assert.equal(evalWritten.verdict, "pass");

      // Markdown output includes gate + ignore + baseline comparison tables
      let mdOut = "";
      const codeFail = await runCli(
        ["analyze", ulgPath, "--compare-with", "latest", "--fail-if", "medium>=1", "--md"],
        {
          stdout: (s) => { mdOut += s; },
          stderr: () => {},
          env,
        }
      );
      assert.equal(codeFail, 3);
      assert.ok(mdOut.includes("## FlightAssistant flight comparison"));
      assert.ok(mdOut.includes("## CI Gate — **FAIL**"));

      // --fail-on-not-evaluated triggers exit 3 when coverage.not_logged is non-empty
      includeNotLogged = true;
      const codeNotEval = await runCli(
        ["analyze", ulgPath, "--fail-on-not-evaluated", "--eval-out", evalOutNotEval, "--quiet"],
        {
          stdout: () => {},
          stderr: () => {},
          env,
        }
      );
      assert.equal(codeNotEval, 3);
      const evalNE = JSON.parse(await readFile(evalOutNotEval, "utf8"));
      assert.deepEqual(evalNE.not_evaluated, ["battery_status"]);

      // Standalone `fa companion attach`
      let attachOut = "";
      const cAttach = await runCli(["companion", "attach", "flt-new", rawMcap, "--json"], {
        stdout: (s) => { attachOut += s; },
        stderr: () => {},
        env,
      });
      assert.equal(cAttach, 0);
      const parsedAttach = JSON.parse(attachOut);
      assert.equal(parsedAttach.flight_id, "flt-new");
      assert.equal(parsedAttach.companion.sync.sync_confidence, "high");
      assert.equal(parsedAttach.prepared.kept_topics.length, 2);

      // Batch + --companion returns exit 2
      const ulg2 = join(tempDir, "flow2.ulg");
      await writeFile(ulg2, Buffer.concat([ULOG_MAGIC, Buffer.from("sample-2")]));
      const cBatchErr = await runCli(["analyze", ulgPath, ulg2, "--companion", rawMcap], {
        stdout: () => {},
        stderr: () => {},
        env,
      });
      assert.equal(cBatchErr, 2);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
