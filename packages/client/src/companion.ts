/**
 * Zero-dependency companion telemetry inspector and bulk-sensor stripper for
 * @flightassistant/cli (`fa companion prepare`, `fa companion attach`, `fa analyze --companion`).
 *
 * Reads only the MCAP footer/summary and non-bulk chunks via positional file I/O
 * so multi-gigabyte camera/LiDAR bags are slimmed locally without loading bulk
 * sensor payloads into RAM or uploading them.
 *
 * Topics the fixed checks read always go in. Every other topic (a planner's state,
 * /tf, custom messages) goes in while there is room, smallest first.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const execFileAsync = promisify(execFile);

export const MAX_SLIM_MCAP_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_COMPANION_JSONL_BYTES = 50 * 1024 * 1024; // 50 MiB

const MCAP_MAGIC = Buffer.from([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]);
const FOOTER_RECORD_BYTES = 1 + 8 + 20; // opcode(1) + len(8) + summaryStart(8) + summaryOffsetStart(8) + summaryCrc(4)
const FOOTER_TAIL_BYTES = FOOTER_RECORD_BYTES + MCAP_MAGIC.length; // 37 bytes

const Opcode = {
  HEADER: 1,
  FOOTER: 2,
  SCHEMA: 3,
  CHANNEL: 4,
  MESSAGE: 5,
  CHUNK: 6,
  MESSAGE_INDEX: 7,
  CHUNK_INDEX: 8,
  ATTACHMENT: 9,
  ATTACHMENT_INDEX: 10,
  STATISTICS: 11,
  METADATA: 12,
  METADATA_INDEX: 13,
  SUMMARY_OFFSET: 14,
  DATA_END: 15,
} as const;

const BULK_SKIP_TOKENS = [
  "image",
  "pointcloud",
  "laserscan",
  "disparity",
  "occupancygrid",
  "polygonmesh",
  "camerainfo",
  // Packets of a sensor or a video stream, each small enough to pass the size limit.
  // The server refuses a bag that holds one.
  "ffmpegpacket",
  "theora",
  "compressedvideo",
  "livox",
  "velodyne",
  "ouster",
  "eventarray",
  "eventpacket",
  "audiodata",
];

const OTHER_TOPIC = "other_topic";
// The server does not keep larger messages of these topics either.
const MAX_OTHER_MESSAGE_BYTES = 256 * 1024;
const MESSAGE_HEADER_BYTES = 22;

const VOXL_BULK_TOPIC_PATTERNS = [
  /(?:^|\/)qvio_overlay(?:$|\/)/,
  /(?:^|\/)hires_[a-z0-9_]*/,
  /(?:^|\/)stereo_[a-z0-9_]*/,
  /(?:^|\/)tof_(?:pc|depth|ir)(?:$|\/)/,
  /(?:^|\/)dfs_disparity(?:$|\/)/,
];

const ALLOWED_EXACT_TYPES = new Set([
  "rcl_interfaces/msg/Log",
  "nav_msgs/msg/Odometry",
  "geometry_msgs/msg/PoseStamped",
  "geometry_msgs/msg/TwistStamped",
]);

const STACK_PROFILE_LABELS: Record<string, string> = {
  px4_xrce_dds: "PX4 uXRCE-DDS (px4_msgs)",
  mavros: "MAVROS (MAVLink)",
  modalai_voxl: "ModalAI VOXL (MPA / ROS 2)",
  nav2: "ROS 2 Nav2",
};

const STACK_PROFILE_ORDER = ["px4_xrce_dds", "mavros", "modalai_voxl", "nav2"];

export interface CompanionTopicPreview {
  topic: string;
  msgType: string;
  messageCount: number;
  keep: boolean;
  reason: string;
  profile?: string;
}

export interface DetectedStackProfile {
  id: string;
  label: string;
  topicCount: number;
}

export interface McapInspectionResult {
  originalSizeBytes: number;
  topics: CompanionTopicPreview[];
  keptTopics: CompanionTopicPreview[];
  skippedTopics: CompanionTopicPreview[];
  hasZstd: boolean;
  stackProfile: string;
  detectedProfiles: DetectedStackProfile[];
}

export interface McapStripResult {
  outputPath: string;
  filename: string;
  originalSizeBytes: number;
  slimSizeBytes: number;
  keptTopics: CompanionTopicPreview[];
  skippedTopics: CompanionTopicPreview[];
  totalMessagesKept: number;
  totalMessagesSkipped: number;
  stackProfile: string;
}

export interface PreparedCompanionUpload {
  uploadPath: string;
  uploadFilename: string;
  kind: "mcap" | "jsonl";
  originalSizeBytes: number;
  uploadSizeBytes: number;
  summaryText: string;
  inspection?: McapInspectionResult;
  stripStats?: McapStripResult;
  cleanup: () => Promise<void>;
}

export function isBulkSensorMsgType(msgType: string): boolean {
  const low = msgType.toLowerCase();
  return BULK_SKIP_TOKENS.some((tok) => low.includes(tok));
}

export function isBulkSensorTopic(topic: string, msgType: string): boolean {
  if (isBulkSensorMsgType(msgType)) return true;
  const tLow = topic.toLowerCase();
  return VOXL_BULK_TOPIC_PATTERNS.some((re) => re.test(tLow));
}

export function classifyMcapTopic(
  topic: string,
  msgType: string
): { keep: boolean; reason: string; profile?: string } {
  if (isBulkSensorTopic(topic, msgType)) {
    return { keep: false, reason: "bulk_sensor_type" };
  }
  const baseType = msgType.replace(/_v\d+$/, "");
  const typeLow = baseType.toLowerCase();
  const tLow = topic.toLowerCase();

  if (baseType === "rcl_interfaces/msg/Log" || tLow === "/rosout" || tLow.endsWith("/rosout")) {
    return { keep: true, reason: "rosout_log", profile: "ros2" };
  }
  if (
    /(?:^|\/)fmu\/(?:in|out)\//.test(tLow) ||
    baseType === "px4_msgs/msg/OffboardControlMode" ||
    tLow.includes("offboard_control_mode")
  ) {
    return { keep: true, reason: "px4_or_mavros", profile: "px4_xrce_dds" };
  }
  if (baseType.startsWith("mavros_msgs/") || /(?:^|\/)mavros(?:\/|$)/.test(tLow)) {
    return { keep: true, reason: "px4_or_mavros", profile: "mavros" };
  }
  if (
    /(?:^|\/)(?:qvio|qvio\/odometry|qvio\/pose|ov|open_vins\/odometry|vvhub_body_wrt_fixed|vvhub_body_wrt_local|vvhub_wrt_fixed|vvhub_wrt_local|voxl\/qvio|voxl\/odometry|mavlink_to_ros\/vision_pose|vvhub_aligned_imu|voxl\/px4_state)$/.test(
      tLow
    ) ||
    /(?:^|\/)(?:voxl_vision_hub\/setpoint|vvhub\/setpoint|voxl\/offboard_setpoint)/.test(tLow)
  ) {
    return { keep: true, reason: "modalai_voxl", profile: "modalai_voxl" };
  }
  if (baseType.startsWith("px4_msgs/")) {
    return { keep: true, reason: "px4_or_mavros", profile: "px4_xrce_dds" };
  }
  if (
    /(?:^|\/)(?:cmd_vel_smoothed|cmd_vel_nav|odometry\/filtered|odometry\/local|odometry\/global|visual_slam\/tracking\/odometry|rtabmap\/odom|lio_sam\/mapping\/odometry|amcl_pose|behavior_tree_log)$/.test(
      tLow
    ) ||
    (/(?:^|\/)(?:cmd_vel|cmd_vel_teleop)$/.test(tLow) &&
      (typeLow === "geometry_msgs/msg/twist" ||
        typeLow === "geometry_msgs/msg/twiststamped" ||
        typeLow.includes("twist"))) ||
    (/(?:^|\/)odom$/.test(tLow) && baseType === "nav_msgs/msg/Odometry") ||
    baseType === "nav2_msgs/msg/BehaviorTreeLog"
  ) {
    return { keep: true, reason: "nav2", profile: "nav2" };
  }
  if (ALLOWED_EXACT_TYPES.has(baseType) && /(vio|vision|odom|visual|setpoint|pose)/.test(tLow)) {
    return { keep: true, reason: "autonomy_pose_or_setpoint", profile: "ros2" };
  }
  return { keep: true, reason: OTHER_TOPIC };
}

// --- Zero-dep CRC32 (uses zlib.crc32 on Node >=22.2, pure-TS table fallback on Node 20) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(data: Uint8Array, previous = 0): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (buf: Uint8Array, val?: number) => number }).crc32;
  if (typeof nativeCrc32 === "function") {
    return nativeCrc32(data, previous) >>> 0;
  }
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// --- Binary cursor & encoder ---

class BinaryReader {
  offset = 0;
  constructor(private readonly buf: Buffer) {}

  remaining(): number {
    return this.buf.byteLength - this.offset;
  }

  uint8(): number {
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  uint16(): number {
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  uint32(): number {
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  uint64(): bigint {
    const v = this.buf.readBigUInt64LE(this.offset);
    this.offset += 8;
    return v;
  }

  bytes(len: number): Buffer {
    const end = this.offset + len;
    if (end > this.buf.byteLength) {
      throw new Error(`Truncated MCAP record (need ${len} bytes, remaining ${this.remaining()}).`);
    }
    const slice = this.buf.subarray(this.offset, end);
    this.offset = end;
    return slice;
  }

  string(): string {
    const len = this.uint32();
    return this.bytes(len).toString("utf8");
  }

  stringMap(): Map<string, string> {
    const byteLen = this.uint32();
    const end = this.offset + byteLen;
    if (end > this.buf.byteLength) {
      throw new Error("Truncated MCAP metadata map.");
    }
    const out = new Map<string, string>();
    while (this.offset < end) {
      const k = this.string();
      const v = this.string();
      out.set(k, v);
    }
    this.offset = end;
    return out;
  }

  u16U64Map(): Map<number, bigint> {
    const byteLen = this.uint32();
    const end = this.offset + byteLen;
    if (end > this.buf.byteLength) {
      throw new Error("Truncated MCAP uint16->uint64 map.");
    }
    const out = new Map<number, bigint>();
    while (this.offset < end) {
      const k = this.uint16();
      const v = this.uint64();
      out.set(k, v);
    }
    this.offset = end;
    return out;
  }
}

class RecordBuffer {
  private parts: Buffer[] = [];
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  addRaw(buf: Buffer): void {
    this.parts.push(buf);
    this.totalBytes += buf.byteLength;
  }

  addRecord(opcode: number, payload: Buffer): number {
    const header = Buffer.allocUnsafe(9);
    header.writeUInt8(opcode, 0);
    header.writeBigUInt64LE(BigInt(payload.byteLength), 1);
    this.parts.push(header, payload);
    const recLen = 9 + payload.byteLength;
    this.totalBytes += recLen;
    return recLen;
  }

  concat(): Buffer {
    return Buffer.concat(this.parts, this.totalBytes);
  }
}

function encodeString(val: string): Buffer {
  const strBuf = Buffer.from(val, "utf8");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32LE(strBuf.byteLength, 0);
  return Buffer.concat([lenBuf, strBuf]);
}

function encodeStringMap(entries: Array<[string, string]>): Buffer {
  const innerParts: Buffer[] = [];
  let innerLen = 0;
  for (const [k, v] of entries) {
    const kb = encodeString(k);
    const vb = encodeString(v);
    innerParts.push(kb, vb);
    innerLen += kb.byteLength + vb.byteLength;
  }
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32LE(innerLen, 0);
  return Buffer.concat([lenBuf, ...innerParts]);
}

function encodeHeader(profile: string, library: string): Buffer {
  return Buffer.concat([encodeString(profile), encodeString(library)]);
}

function encodeSchema(schema: McapSchema): Buffer {
  const head = Buffer.allocUnsafe(2);
  head.writeUInt16LE(schema.id, 0);
  const nameBuf = encodeString(schema.name);
  const encBuf = encodeString(schema.encoding);
  const dataLen = Buffer.allocUnsafe(4);
  dataLen.writeUInt32LE(schema.data.byteLength, 0);
  return Buffer.concat([head, nameBuf, encBuf, dataLen, schema.data]);
}

function encodeChannel(ch: McapChannel): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt16LE(ch.id, 0);
  head.writeUInt16LE(ch.schemaId, 2);
  return Buffer.concat([
    head,
    encodeString(ch.topic),
    encodeString(ch.messageEncoding),
    encodeStringMap(Array.from(ch.metadata.entries())),
  ]);
}

function encodeMessage(msg: McapMessage): Buffer {
  const head = Buffer.allocUnsafe(22);
  head.writeUInt16LE(msg.channelId, 0);
  head.writeUInt32LE(msg.sequence, 2);
  head.writeBigUInt64LE(msg.logTime, 6);
  head.writeBigUInt64LE(msg.publishTime, 14);
  return Buffer.concat([head, msg.data]);
}

function encodeMetadata(meta: McapMetadata): Buffer {
  return Buffer.concat([
    encodeString(meta.name),
    encodeStringMap(Array.from(meta.metadata.entries())),
  ]);
}

function encodeDataEnd(dataSectionCrc: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32LE(dataSectionCrc >>> 0, 0);
  return buf;
}

function encodeStatistics(stats: {
  messageCount: bigint;
  schemaCount: number;
  channelCount: number;
  attachmentCount: number;
  metadataCount: number;
  chunkCount: number;
  messageStartTime: bigint;
  messageEndTime: bigint;
  channelMessageCounts: Map<number, bigint>;
}): Buffer {
  const head = Buffer.allocUnsafe(42);
  head.writeBigUInt64LE(stats.messageCount, 0);
  head.writeUInt16LE(stats.schemaCount, 8);
  head.writeUInt32LE(stats.channelCount, 10);
  head.writeUInt32LE(stats.attachmentCount, 14);
  head.writeUInt32LE(stats.metadataCount, 18);
  head.writeUInt32LE(stats.chunkCount, 22);
  head.writeBigUInt64LE(stats.messageStartTime, 26);
  head.writeBigUInt64LE(stats.messageEndTime, 34);

  const pairs = Array.from(stats.channelMessageCounts.entries());
  const mapBuf = Buffer.allocUnsafe(4 + pairs.length * 10);
  mapBuf.writeUInt32LE(pairs.length * 10, 0);
  let off = 4;
  for (const [cid, count] of pairs) {
    mapBuf.writeUInt16LE(cid, off);
    mapBuf.writeBigUInt64LE(count, off + 2);
    off += 10;
  }
  return Buffer.concat([head, mapBuf]);
}

function encodeMetadataIndex(offset: bigint, length: bigint, name: string): Buffer {
  const head = Buffer.allocUnsafe(16);
  head.writeBigUInt64LE(offset, 0);
  head.writeBigUInt64LE(length, 8);
  return Buffer.concat([head, encodeString(name)]);
}

function encodeSummaryOffset(groupOpcode: number, groupStart: bigint, groupLength: bigint): Buffer {
  const buf = Buffer.allocUnsafe(17);
  buf.writeUInt8(groupOpcode, 0);
  buf.writeBigUInt64LE(groupStart, 1);
  buf.writeBigUInt64LE(groupLength, 9);
  return buf;
}

function encodeFooter(summaryStart: bigint, summaryOffsetStart: bigint, summaryCrc: number): Buffer {
  const buf = Buffer.allocUnsafe(20);
  buf.writeBigUInt64LE(summaryStart, 0);
  buf.writeBigUInt64LE(summaryOffsetStart, 8);
  buf.writeUInt32LE(summaryCrc >>> 0, 16);
  return buf;
}

// --- Parsed record structures ---

interface McapSchema {
  id: number;
  name: string;
  encoding: string;
  data: Buffer;
}

interface McapChannel {
  id: number;
  schemaId: number;
  topic: string;
  messageEncoding: string;
  metadata: Map<string, string>;
}

interface McapMessage {
  channelId: number;
  sequence: number;
  logTime: bigint;
  publishTime: bigint;
  data: Buffer;
}

interface McapMetadata {
  name: string;
  metadata: Map<string, string>;
}

interface McapChunkIndex {
  chunkStartOffset: bigint;
  chunkLength: bigint;
  messageIndexOffsets: Map<number, bigint>;
  compression: string;
  uncompressedSize: bigint;
}

interface McapMetadataIndex {
  offset: bigint;
  length: bigint;
  name: string;
}

interface ParsedChunk {
  compression: string;
  uncompressedSize: bigint;
  records: Buffer;
}

async function readExactAt(fh: FileHandle, offset: bigint, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let readTotal = 0;
  while (readTotal < length) {
    const { bytesRead } = await fh.read(buf, readTotal, length - readTotal, Number(offset) + readTotal);
    if (bytesRead === 0) {
      throw new Error(`Unexpected EOF while reading MCAP at offset ${offset}.`);
    }
    readTotal += bytesRead;
  }
  return buf;
}

function parseSchemaPayload(payload: Buffer): McapSchema {
  const r = new BinaryReader(payload);
  const id = r.uint16();
  const name = r.string();
  const encoding = r.string();
  const dataLen = r.uint32();
  const data = Buffer.from(r.bytes(dataLen));
  return { id, name, encoding, data };
}

function parseChannelPayload(payload: Buffer): McapChannel {
  const r = new BinaryReader(payload);
  const id = r.uint16();
  const schemaId = r.uint16();
  const topic = r.string();
  const messageEncoding = r.string();
  const metadata = r.stringMap();
  return { id, schemaId, topic, messageEncoding, metadata };
}

function parseMessagePayload(payload: Buffer): McapMessage {
  const r = new BinaryReader(payload);
  const channelId = r.uint16();
  const sequence = r.uint32();
  const logTime = r.uint64();
  const publishTime = r.uint64();
  const data = Buffer.from(r.bytes(r.remaining()));
  return { channelId, sequence, logTime, publishTime, data };
}

function parseMetadataPayload(payload: Buffer): McapMetadata {
  const r = new BinaryReader(payload);
  const name = r.string();
  const metadata = r.stringMap();
  return { name, metadata };
}

function parseChunkPayload(payload: Buffer): ParsedChunk {
  const r = new BinaryReader(payload);
  r.uint64(); // startTime
  r.uint64(); // endTime
  const uncompressedSize = r.uint64();
  r.uint32(); // uncompressedCrc
  const compression = r.string();
  const recLen = Number(r.uint64());
  const records = r.bytes(recLen);
  return { compression, uncompressedSize, records };
}

function parseChunkIndexPayload(payload: Buffer): McapChunkIndex {
  const r = new BinaryReader(payload);
  r.uint64(); // messageStartTime
  r.uint64(); // messageEndTime
  const chunkStartOffset = r.uint64();
  const chunkLength = r.uint64();
  const messageIndexOffsets = r.u16U64Map();
  r.uint64(); // messageIndexLength
  const compression = r.string();
  r.uint64(); // compressedSize
  const uncompressedSize = r.uint64();
  return { chunkStartOffset, chunkLength, messageIndexOffsets, compression, uncompressedSize };
}

function parseMetadataIndexPayload(payload: Buffer): McapMetadataIndex {
  const r = new BinaryReader(payload);
  const offset = r.uint64();
  const length = r.uint64();
  const name = r.string();
  return { offset, length, name };
}

function parseStatisticsPayload(payload: Buffer): { channelMessageCounts: Map<number, bigint> } {
  const r = new BinaryReader(payload);
  r.uint64(); // messageCount
  r.uint16(); // schemaCount
  r.uint32(); // channelCount
  r.uint32(); // attachmentCount
  r.uint32(); // metadataCount
  r.uint32(); // chunkCount
  r.uint64(); // messageStartTime
  r.uint64(); // messageEndTime
  return { channelMessageCounts: r.u16U64Map() };
}

async function decompressChunkRecords(compression: string, data: Buffer): Promise<Buffer> {
  const norm = compression.trim().toLowerCase();
  if (!norm || norm === "none") return data;
  if (norm === "zstd") {
    const zstdSync = (zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer })
      .zstdDecompressSync;
    if (typeof zstdSync === "function") {
      return Buffer.from(zstdSync(data));
    }
    try {
      const { execFileSync } = await import("node:child_process");
      return execFileSync("zstd", ["-dc"], { input: data, maxBuffer: MAX_SLIM_MCAP_BYTES * 2 });
    } catch {
      throw new Error(
        "This MCAP uses zstd compression, which requires Node.js >=22.15 (or Node 24) or the `zstd` CLI on PATH."
      );
    }
  }
  throw new Error(`Unsupported MCAP chunk compression '${compression}'. Only uncompressed and zstd chunks are supported.`);
}

async function readSequentialRecordHeader(fh: FileHandle, offset: bigint, fileEnd: bigint): Promise<{
  opcode: number;
  length: number;
  payloadOffset: bigint;
  nextOffset: bigint;
} | null> {
  if (offset + 9n > fileEnd) return null;
  const hdr = await readExactAt(fh, offset, 9);
  const opcode = hdr.readUInt8(0);
  const lenBig = hdr.readBigUInt64LE(1);
  if (lenBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`MCAP record at offset ${offset} exceeds safe integer size.`);
  }
  const length = Number(lenBig);
  const payloadOffset = offset + 9n;
  const nextOffset = payloadOffset + BigInt(length);
  if (nextOffset > fileEnd) {
    throw new Error(`Truncated MCAP record (opcode ${opcode}) at offset ${offset}.`);
  }
  return { opcode, length, payloadOffset, nextOffset };
}

interface McapIndexState {
  fileSize: number;
  headerProfile: string;
  summaryStart: bigint;
  schemas: Map<number, McapSchema>;
  channels: Map<number, McapChannel>;
  channelCounts: Map<number, bigint>;
  chunkIndexes: McapChunkIndex[];
  metadataIndexes: McapMetadataIndex[];
  unindexedScanNeeded: boolean;
}

async function loadMcapIndex(fh: FileHandle, fileSize: number): Promise<McapIndexState> {
  if (fileSize < MCAP_MAGIC.length + FOOTER_TAIL_BYTES) {
    throw new Error("File is too small to be a valid MCAP.");
  }
  const headMagic = await readExactAt(fh, 0n, MCAP_MAGIC.length);
  if (!headMagic.equals(MCAP_MAGIC)) {
    throw new Error("Invalid MCAP header magic bytes.");
  }
  const tail = await readExactAt(fh, BigInt(fileSize - FOOTER_TAIL_BYTES), FOOTER_TAIL_BYTES);
  const endMagic = tail.subarray(FOOTER_RECORD_BYTES);
  if (!endMagic.equals(MCAP_MAGIC)) {
    throw new Error("Invalid MCAP trailing magic bytes (file may be truncated).");
  }
  if (tail.readUInt8(0) !== Opcode.FOOTER || tail.readBigUInt64LE(1) !== 20n) {
    throw new Error("Invalid MCAP footer record.");
  }

  const summaryStart = tail.readBigUInt64LE(9);
  const summaryOffsetStart = tail.readBigUInt64LE(17);

  let headerProfile = "ros2";
  const firstHdr = await readSequentialRecordHeader(fh, BigInt(MCAP_MAGIC.length), BigInt(fileSize - FOOTER_TAIL_BYTES));
  if (firstHdr && firstHdr.opcode === Opcode.HEADER && firstHdr.length <= 1024 * 1024) {
    const p = await readExactAt(fh, firstHdr.payloadOffset, firstHdr.length);
    const br = new BinaryReader(p);
    headerProfile = br.string() || "ros2";
  }

  const schemas = new Map<number, McapSchema>();
  const channels = new Map<number, McapChannel>();
  const channelCounts = new Map<number, bigint>();
  const chunkIndexes: McapChunkIndex[] = [];
  const metadataIndexes: McapMetadataIndex[] = [];

  if (summaryStart > 0n) {
    const summaryEnd = summaryOffsetStart > summaryStart ? summaryOffsetStart : BigInt(fileSize - FOOTER_TAIL_BYTES);
    const summaryLen = Number(summaryEnd - summaryStart);
    if (summaryLen > 64 * 1024 * 1024) {
      throw new Error("MCAP summary section exceeds 64 MiB safety limit.");
    }
    const summaryBuf = await readExactAt(fh, summaryStart, summaryLen);
    let pos = 0;
    while (pos + 9 <= summaryBuf.byteLength) {
      const opcode = summaryBuf.readUInt8(pos);
      const len = Number(summaryBuf.readBigUInt64LE(pos + 1));
      pos += 9;
      if (pos + len > summaryBuf.byteLength) break;
      const payload = summaryBuf.subarray(pos, pos + len);
      pos += len;

      if (opcode === Opcode.SCHEMA) {
        const s = parseSchemaPayload(payload);
        schemas.set(s.id, s);
      } else if (opcode === Opcode.CHANNEL) {
        const ch = parseChannelPayload(payload);
        channels.set(ch.id, ch);
      } else if (opcode === Opcode.STATISTICS) {
        const stats = parseStatisticsPayload(payload);
        for (const [cid, count] of stats.channelMessageCounts) {
          channelCounts.set(cid, count);
        }
      } else if (opcode === Opcode.CHUNK_INDEX) {
        chunkIndexes.push(parseChunkIndexPayload(payload));
      } else if (opcode === Opcode.METADATA_INDEX) {
        metadataIndexes.push(parseMetadataIndexPayload(payload));
      }
    }
  }

  // Fallback for unindexed MCAPs (or summary without channels/chunk indexes): scan data section metadata/headers
  const unindexedScanNeeded = summaryStart === 0n || channels.size === 0;
  if (unindexedScanNeeded) {
    const dataEnd = summaryStart > 0n ? summaryStart : BigInt(fileSize - FOOTER_TAIL_BYTES);
    let cursor = BigInt(MCAP_MAGIC.length);
    while (cursor < dataEnd) {
      const rec = await readSequentialRecordHeader(fh, cursor, dataEnd);
      if (!rec) break;
      cursor = rec.nextOffset;
      if (rec.opcode === Opcode.SCHEMA) {
        const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
        const s = parseSchemaPayload(payload);
        schemas.set(s.id, s);
      } else if (rec.opcode === Opcode.CHANNEL) {
        const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
        const ch = parseChannelPayload(payload);
        channels.set(ch.id, ch);
      } else if (rec.opcode === Opcode.MESSAGE) {
        // Only inspect channelId (first 2 bytes) so huge messages aren't buffered during inspection
        if (rec.length >= 2) {
          const cid = (await readExactAt(fh, rec.payloadOffset, 2)).readUInt16LE(0);
          channelCounts.set(cid, (channelCounts.get(cid) ?? 0n) + 1n);
        }
      } else if (rec.opcode === Opcode.CHUNK) {
        const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
        const chunk = parseChunkPayload(payload);
        const rawRecords = await decompressChunkRecords(chunk.compression, chunk.records);
        let cPos = 0;
        while (cPos + 9 <= rawRecords.byteLength) {
          const innerOp = rawRecords.readUInt8(cPos);
          const innerLen = Number(rawRecords.readBigUInt64LE(cPos + 1));
          cPos += 9;
          if (cPos + innerLen > rawRecords.byteLength) break;
          const innerPayload = rawRecords.subarray(cPos, cPos + innerLen);
          cPos += innerLen;
          if (innerOp === Opcode.SCHEMA) {
            const s = parseSchemaPayload(innerPayload);
            schemas.set(s.id, s);
          } else if (innerOp === Opcode.CHANNEL) {
            const ch = parseChannelPayload(innerPayload);
            channels.set(ch.id, ch);
          } else if (innerOp === Opcode.MESSAGE) {
            const cid = innerPayload.readUInt16LE(0);
            channelCounts.set(cid, (channelCounts.get(cid) ?? 0n) + 1n);
          }
        }
      } else if (rec.opcode === Opcode.DATA_END) {
        break;
      }
    }
  }

  return {
    fileSize,
    headerProfile,
    summaryStart,
    schemas,
    channels,
    channelCounts,
    chunkIndexes,
    metadataIndexes,
    unindexedScanNeeded,
  };
}

function summarizeTopics(state: McapIndexState): {
  topics: CompanionTopicPreview[];
  detectedProfiles: DetectedStackProfile[];
  stackProfile: string;
} {
  // Aggregate channels by topic (an unindexed MCAP may carry duplicate channel declarations)
  const byTopic = new Map<string, CompanionTopicPreview>();
  const profileCounts = new Map<string, number>();

  for (const [channelId, ch] of state.channels) {
    const schema = ch.schemaId ? state.schemas.get(ch.schemaId) : undefined;
    const msgType = schema?.name ?? "unknown";
    const count = Number(state.channelCounts.get(channelId) ?? 0n);
    const { keep, reason, profile } = classifyMcapTopic(ch.topic, msgType);
    const existing = byTopic.get(ch.topic);
    if (existing) {
      existing.messageCount += count;
    } else {
      if (profile && profile in STACK_PROFILE_LABELS) {
        profileCounts.set(profile, (profileCounts.get(profile) ?? 0) + 1);
      }
      byTopic.set(ch.topic, {
        topic: ch.topic,
        msgType,
        messageCount: count,
        keep,
        reason,
        ...(profile ? { profile } : {}),
      });
    }
  }

  const topics = Array.from(byTopic.values()).sort((a, b) => a.topic.localeCompare(b.topic));
  const detectedProfiles: DetectedStackProfile[] = STACK_PROFILE_ORDER.filter((id) => profileCounts.has(id)).map(
    (id) => ({
      id,
      label: STACK_PROFILE_LABELS[id],
      topicCount: profileCounts.get(id) ?? 0,
    })
  );
  const stackProfile = detectedProfiles.length > 0 ? detectedProfiles.map((p) => p.id).join("+") : "unknown";
  return { topics, detectedProfiles, stackProfile };
}

export async function inspectMcapFile(filePath: string): Promise<McapInspectionResult> {
  const absPath = resolve(filePath);
  const info = await stat(absPath);
  const fh = await open(absPath, "r");
  try {
    const state = await loadMcapIndex(fh, info.size);
    const { topics, detectedProfiles, stackProfile } = summarizeTopics(state);
    const hasZstd = state.chunkIndexes.some((ci) => ci.compression.toLowerCase() === "zstd");
    return {
      originalSizeBytes: info.size,
      topics,
      keptTopics: topics.filter((t) => t.keep),
      skippedTopics: topics.filter((t) => !t.keep),
      hasZstd,
      stackProfile,
      detectedProfiles,
    };
  } finally {
    await fh.close();
  }
}

/** Calls `visit` with the channel and payload size of each message in the chunks that hold a wanted channel. */
async function visitMessageSizes(
  fh: FileHandle,
  state: McapIndexState,
  wanted: Set<number>,
  visit: (channelId: number, size: number) => void
): Promise<void> {
  const visitChunk = async (payloadOffset: bigint, length: number) => {
    const chunk = parseChunkPayload(await readExactAt(fh, payloadOffset, length));
    const records = await decompressChunkRecords(chunk.compression, chunk.records);
    let pos = 0;
    while (pos + 9 <= records.byteLength) {
      const opcode = records.readUInt8(pos);
      const len = Number(records.readBigUInt64LE(pos + 1));
      pos += 9;
      if (pos + len > records.byteLength) break;
      if (opcode === Opcode.MESSAGE) visit(records.readUInt16LE(pos), len - MESSAGE_HEADER_BYTES);
      pos += len;
    }
  };

  if (!state.unindexedScanNeeded && state.chunkIndexes.length > 0) {
    for (const ci of state.chunkIndexes) {
      const channels = Array.from(ci.messageIndexOffsets.keys());
      if (channels.length > 0 && !channels.some((cid) => wanted.has(cid))) continue;
      const rec = await readSequentialRecordHeader(fh, ci.chunkStartOffset, ci.chunkStartOffset + ci.chunkLength);
      if (rec && rec.opcode === Opcode.CHUNK) await visitChunk(rec.payloadOffset, rec.length);
    }
    return;
  }
  const dataEnd = state.summaryStart > 0n ? state.summaryStart : BigInt(state.fileSize - FOOTER_TAIL_BYTES);
  let cursor = BigInt(MCAP_MAGIC.length);
  while (cursor < dataEnd) {
    const rec = await readSequentialRecordHeader(fh, cursor, dataEnd);
    if (!rec || rec.opcode === Opcode.DATA_END) break;
    cursor = rec.nextOffset;
    if (rec.opcode === Opcode.MESSAGE && rec.length >= MESSAGE_HEADER_BYTES) {
      visit((await readExactAt(fh, rec.payloadOffset, 2)).readUInt16LE(0), rec.length - MESSAGE_HEADER_BYTES);
    } else if (rec.opcode === Opcode.CHUNK) {
      await visitChunk(rec.payloadOffset, rec.length);
    }
  }
}

/** The topics no fixed check reads that do not fit next to the ones a check does, or whose messages are large. */
async function topicsWithoutRoom(fh: FileHandle, state: McapIndexState, roomBytes: number): Promise<Set<string>> {
  const always = new Set<string>();
  const others = new Set<string>();
  const wanted = new Set<number>();
  for (const [channelId, ch] of state.channels) {
    const { keep, reason } = classifyMcapTopic(ch.topic, state.schemas.get(ch.schemaId)?.name ?? "unknown");
    if (!keep) continue;
    wanted.add(channelId);
    (reason === OTHER_TOPIC ? others : always).add(ch.topic);
  }
  // When the whole bag fits, there is no need to read it twice. The server leaves large messages out itself.
  const everything = state.chunkIndexes.reduce((sum, ci) => sum + Number(ci.uncompressedSize), 0);
  if (others.size === 0 || (state.chunkIndexes.length > 0 && everything <= roomBytes)) return new Set();

  const sizes = new Map<string, number>();
  const left = new Set<string>();
  await visitMessageSizes(fh, state, wanted, (channelId, size) => {
    const topic = wanted.has(channelId) ? state.channels.get(channelId)?.topic : undefined;
    if (topic === undefined) return;
    sizes.set(topic, (sizes.get(topic) ?? 0) + size + MESSAGE_HEADER_BYTES + 9);
    if (others.has(topic) && size > MAX_OTHER_MESSAGE_BYTES) left.add(topic);
  });
  const sizeOf = (topic: string) => sizes.get(topic) ?? 0;
  let room = roomBytes;
  for (const topic of always) room -= sizeOf(topic);
  for (const topic of Array.from(others).filter((t) => !left.has(t)).sort((a, b) => sizeOf(a) - sizeOf(b))) {
    if (sizeOf(topic) <= room) room -= sizeOf(topic);
    else left.add(topic);
  }
  return left;
}

export async function stripMcapFile(
  inputPath: string,
  outputPath: string,
  options: { selectedTopics?: string[]; maxBytes?: number } = {}
): Promise<McapStripResult> {
  const absIn = resolve(inputPath);
  const absOut = resolve(outputPath);
  const maxBytes = options.maxBytes ?? MAX_SLIM_MCAP_BYTES;
  const info = await stat(absIn);
  const fh = await open(absIn, "r");

  const keptTopicsMap = new Map<string, CompanionTopicPreview>();
  const skippedTopicsMap = new Map<string, CompanionTopicPreview>();
  const allowSet = options.selectedTopics ? new Set(options.selectedTopics) : null;

  try {
    const state = await loadMcapIndex(fh, info.size);
    const { stackProfile } = summarizeTopics(state);

    // Topics the user names go in whatever their size, up to the limit of the whole file.
    const noRoom = allowSet ? new Set<string>() : await topicsWithoutRoom(fh, state, 0.85 * maxBytes);

    const keepOldChannelIds = new Set<number>();
    for (const [channelId, ch] of state.channels) {
      const schema = ch.schemaId ? state.schemas.get(ch.schemaId) : undefined;
      const msgType = schema?.name ?? "unknown";
      const count = Number(state.channelCounts.get(channelId) ?? 0n);
      const isBulk = isBulkSensorTopic(ch.topic, msgType);
      const classified = classifyMcapTopic(ch.topic, msgType);
      const keep = allowSet ? allowSet.has(ch.topic) && !isBulk : classified.keep && !noRoom.has(ch.topic);
      const reason = isBulk
        ? "bulk_sensor_type"
        : allowSet && !allowSet.has(ch.topic)
          ? "deselected"
          : noRoom.has(ch.topic)
            ? "too_large"
            : classified.reason;

      const targetMap = keep ? keptTopicsMap : skippedTopicsMap;
      const existing = targetMap.get(ch.topic);
      if (existing) {
        existing.messageCount += count;
      } else {
        targetMap.set(ch.topic, {
          topic: ch.topic,
          msgType,
          messageCount: count,
          keep,
          reason,
          ...(classified.profile ? { profile: classified.profile } : {}),
        });
      }
      if (keep) keepOldChannelIds.add(channelId);
    }

    // Open output MCAP file for streaming writes
    await mkdir(dirname(absOut), { recursive: true });
    const outFh = await open(absOut, "w");
    let outOffset = 0n;
    let dataSectionCrc = 0;

    const writeDataBuf = async (buf: Buffer, includeInDataCrc: boolean) => {
      if (outOffset + BigInt(buf.byteLength) > BigInt(maxBytes)) {
        throw new Error(
          `Slimmed MCAP exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit. Filter extra topics with --topics.`
        );
      }
      if (includeInDataCrc) {
        dataSectionCrc = crc32Update(buf, dataSectionCrc);
      }
      let written = 0;
      while (written < buf.byteLength) {
        const res = await outFh.write(buf, written, buf.byteLength - written, Number(outOffset) + written);
        written += res.bytesWritten;
      }
      outOffset += BigInt(buf.byteLength);
    };

    try {
      const schemaByKey = new Map<number, McapSchema>();
      const newChannelByKey = new Map<number, McapChannel>();
      const remappedOldChannel = new Map<number, number>();
      let nextSchemaId = 1;
      let nextChannelId = 0;

      const registerOldChannel = async (ch: McapChannel, dataBuf: RecordBuffer): Promise<number> => {
        const existingNew = remappedOldChannel.get(ch.id);
        if (existingNew !== undefined) return existingNew;

        let newSchemaId = 0;
        if (ch.schemaId !== 0) {
          const oldSchema = state.schemas.get(ch.schemaId);
          if (oldSchema) {
            const match = Array.from(schemaByKey.values()).find(
              (s) =>
                s.name === oldSchema.name &&
                s.encoding === oldSchema.encoding &&
                s.data.equals(oldSchema.data)
            );
            if (match) {
              newSchemaId = match.id;
            } else {
              const s: McapSchema = { ...oldSchema, id: nextSchemaId++ };
              schemaByKey.set(s.id, s);
              dataBuf.addRecord(Opcode.SCHEMA, encodeSchema(s));
              newSchemaId = s.id;
            }
          }
        }

        const newCh: McapChannel = {
          id: nextChannelId++,
          schemaId: newSchemaId,
          topic: ch.topic,
          messageEncoding: ch.messageEncoding,
          metadata: ch.metadata,
        };
        newChannelByKey.set(newCh.id, newCh);
        remappedOldChannel.set(ch.id, newCh.id);
        dataBuf.addRecord(Opcode.CHANNEL, encodeChannel(newCh));
        return newCh.id;
      };

      const startBuf = new RecordBuffer();
      startBuf.addRaw(MCAP_MAGIC);
      startBuf.addRecord(Opcode.HEADER, encodeHeader(state.headerProfile, "flightassistant-cli-stripper"));
      for (const oldId of keepOldChannelIds) {
        const ch = state.channels.get(oldId);
        if (ch) await registerOldChannel(ch, startBuf);
      }
      await writeDataBuf(startBuf.concat(), true);

      let totalMessagesKept = 0n;
      let messageStartTime = 0n;
      let messageEndTime = 0n;
      const newChannelMessageCounts = new Map<number, bigint>();
      const outMetadataIndexes: Array<{ offset: bigint; length: bigint; name: string }> = [];

      const recordKeptMessage = (msg: McapMessage, destBuf: RecordBuffer) => {
        const newChId = remappedOldChannel.get(msg.channelId);
        if (newChId === undefined) return;
        destBuf.addRecord(Opcode.MESSAGE, encodeMessage({ ...msg, channelId: newChId }));
        if (totalMessagesKept === 0n) {
          messageStartTime = msg.logTime;
          messageEndTime = msg.logTime;
        } else {
          if (msg.logTime < messageStartTime) messageStartTime = msg.logTime;
          if (msg.logTime > messageEndTime) messageEndTime = msg.logTime;
        }
        totalMessagesKept += 1n;
        newChannelMessageCounts.set(newChId, (newChannelMessageCounts.get(newChId) ?? 0n) + 1n);
      };

      if (!state.unindexedScanNeeded && state.chunkIndexes.length > 0) {
        for (const ci of state.chunkIndexes) {
          // Skip reading multi-MB bulk chunks completely when MessageIndex proves none of our kept channels exist in them.
          if (
            ci.messageIndexOffsets.size > 0 &&
            !Array.from(ci.messageIndexOffsets.keys()).some((cid) => keepOldChannelIds.has(cid))
          ) {
            continue;
          }
          const rec = await readSequentialRecordHeader(fh, ci.chunkStartOffset, ci.chunkStartOffset + ci.chunkLength);
          if (!rec || rec.opcode !== Opcode.CHUNK) continue;
          const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
          const chunk = parseChunkPayload(payload);
          const rawRecords = await decompressChunkRecords(chunk.compression, chunk.records);

          const outChunkBuf = new RecordBuffer();
          let cPos = 0;
          while (cPos + 9 <= rawRecords.byteLength) {
            const innerOp = rawRecords.readUInt8(cPos);
            const innerLen = Number(rawRecords.readBigUInt64LE(cPos + 1));
            cPos += 9;
            if (cPos + innerLen > rawRecords.byteLength) break;
            const innerPayload = rawRecords.subarray(cPos, cPos + innerLen);
            cPos += innerLen;
            if (innerOp === Opcode.MESSAGE) {
              const msg = parseMessagePayload(innerPayload);
              if (keepOldChannelIds.has(msg.channelId)) {
                recordKeptMessage(msg, outChunkBuf);
              }
            }
          }
          if (outChunkBuf.length > 0) {
            await writeDataBuf(outChunkBuf.concat(), true);
          }
        }

        for (const mi of state.metadataIndexes) {
          const rec = await readSequentialRecordHeader(fh, mi.offset, mi.offset + mi.length);
          if (!rec || rec.opcode !== Opcode.METADATA) continue;
          const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
          const meta = parseMetadataPayload(payload);
          const metaBuf = new RecordBuffer();
          const startOff = outOffset;
          const len = metaBuf.addRecord(Opcode.METADATA, encodeMetadata(meta));
          await writeDataBuf(metaBuf.concat(), true);
          outMetadataIndexes.push({ offset: startOff, length: BigInt(len), name: meta.name });
        }
      } else {
        // Sequential streaming scan for unindexed MCAPs or unchunked files
        const dataEnd = state.summaryStart > 0n ? state.summaryStart : BigInt(info.size - FOOTER_TAIL_BYTES);
        let cursor = BigInt(MCAP_MAGIC.length);
        while (cursor < dataEnd) {
          const rec = await readSequentialRecordHeader(fh, cursor, dataEnd);
          if (!rec) break;
          cursor = rec.nextOffset;

          if (rec.opcode === Opcode.MESSAGE) {
            const cid = rec.length >= 2 ? (await readExactAt(fh, rec.payloadOffset, 2)).readUInt16LE(0) : -1;
            if (!keepOldChannelIds.has(cid)) continue;
            const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
            const msg = parseMessagePayload(payload);
            const buf = new RecordBuffer();
            recordKeptMessage(msg, buf);
            await writeDataBuf(buf.concat(), true);
          } else if (rec.opcode === Opcode.CHUNK) {
            const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
            const chunk = parseChunkPayload(payload);
            const rawRecords = await decompressChunkRecords(chunk.compression, chunk.records);
            const buf = new RecordBuffer();
            let cPos = 0;
            while (cPos + 9 <= rawRecords.byteLength) {
              const innerOp = rawRecords.readUInt8(cPos);
              const innerLen = Number(rawRecords.readBigUInt64LE(cPos + 1));
              cPos += 9;
              if (cPos + innerLen > rawRecords.byteLength) break;
              const innerPayload = rawRecords.subarray(cPos, cPos + innerLen);
              cPos += innerLen;
              if (innerOp === Opcode.MESSAGE) {
                const msg = parseMessagePayload(innerPayload);
                if (keepOldChannelIds.has(msg.channelId)) {
                  recordKeptMessage(msg, buf);
                }
              }
            }
            if (buf.length > 0) await writeDataBuf(buf.concat(), true);
          } else if (rec.opcode === Opcode.METADATA) {
            const payload = await readExactAt(fh, rec.payloadOffset, rec.length);
            const meta = parseMetadataPayload(payload);
            const metaBuf = new RecordBuffer();
            const startOff = outOffset;
            const len = metaBuf.addRecord(Opcode.METADATA, encodeMetadata(meta));
            await writeDataBuf(metaBuf.concat(), true);
            outMetadataIndexes.push({ offset: startOff, length: BigInt(len), name: meta.name });
          } else if (rec.opcode === Opcode.DATA_END) {
            break;
          }
        }
      }

      // DataEnd closes the data section CRC, followed by Summary + SummaryOffsets + Footer + Magic
      const endBuf = new RecordBuffer();
      endBuf.addRecord(Opcode.DATA_END, encodeDataEnd(dataSectionCrc));
      await writeDataBuf(endBuf.concat(), false);

      const summaryStartOffset = outOffset;
      const summaryBuf = new RecordBuffer();
      const summaryOffsets: Array<{ opcode: number; start: bigint; length: bigint }> = [];

      const schemaStart = outOffset + BigInt(summaryBuf.length);
      let schemaLen = 0n;
      for (const s of schemaByKey.values()) {
        schemaLen += BigInt(summaryBuf.addRecord(Opcode.SCHEMA, encodeSchema(s)));
      }
      if (schemaLen > 0n) summaryOffsets.push({ opcode: Opcode.SCHEMA, start: schemaStart, length: schemaLen });

      const chStart = outOffset + BigInt(summaryBuf.length);
      let chLen = 0n;
      for (const ch of newChannelByKey.values()) {
        chLen += BigInt(summaryBuf.addRecord(Opcode.CHANNEL, encodeChannel(ch)));
      }
      if (chLen > 0n) summaryOffsets.push({ opcode: Opcode.CHANNEL, start: chStart, length: chLen });

      const statsStart = outOffset + BigInt(summaryBuf.length);
      const statsLen = BigInt(
        summaryBuf.addRecord(
          Opcode.STATISTICS,
          encodeStatistics({
            messageCount: totalMessagesKept,
            schemaCount: schemaByKey.size,
            channelCount: newChannelByKey.size,
            attachmentCount: 0,
            metadataCount: outMetadataIndexes.length,
            chunkCount: 0,
            messageStartTime,
            messageEndTime,
            channelMessageCounts: newChannelMessageCounts,
          })
        )
      );
      summaryOffsets.push({ opcode: Opcode.STATISTICS, start: statsStart, length: statsLen });

      if (outMetadataIndexes.length > 0) {
        const miStart = outOffset + BigInt(summaryBuf.length);
        let miLen = 0n;
        for (const mi of outMetadataIndexes) {
          miLen += BigInt(summaryBuf.addRecord(Opcode.METADATA_INDEX, encodeMetadataIndex(mi.offset, mi.length, mi.name)));
        }
        summaryOffsets.push({ opcode: Opcode.METADATA_INDEX, start: miStart, length: miLen });
      }

      const summaryOffsetStart = outOffset + BigInt(summaryBuf.length);
      for (const so of summaryOffsets) {
        summaryBuf.addRecord(Opcode.SUMMARY_OFFSET, encodeSummaryOffset(so.opcode, so.start, so.length));
      }

      const summaryBytes = summaryBuf.concat();
      // Summary CRC covers summary + summary offsets + footer prefix (opcode, len, summaryStart, summaryOffsetStart)
      const footerPrefix = Buffer.allocUnsafe(25);
      footerPrefix.writeUInt8(Opcode.FOOTER, 0);
      footerPrefix.writeBigUInt64LE(20n, 1);
      footerPrefix.writeBigUInt64LE(summaryStartOffset, 9);
      footerPrefix.writeBigUInt64LE(summaryOffsetStart, 17);
      let summaryCrc = crc32Update(summaryBytes, 0);
      summaryCrc = crc32Update(footerPrefix, summaryCrc);

      const tailBuf = new RecordBuffer();
      tailBuf.addRaw(summaryBytes);
      tailBuf.addRecord(Opcode.FOOTER, encodeFooter(summaryStartOffset, summaryOffsetStart, summaryCrc));
      tailBuf.addRaw(MCAP_MAGIC);
      await writeDataBuf(tailBuf.concat(), false);

      const keptTopicCounts = new Map<string, bigint>();
      for (const [newCid, count] of newChannelMessageCounts) {
        const topicName = newChannelByKey.get(newCid)?.topic;
        if (!topicName) continue;
        keptTopicCounts.set(topicName, (keptTopicCounts.get(topicName) ?? 0n) + count);
      }
      for (const [topicName, entry] of keptTopicsMap) {
        entry.messageCount = Number(keptTopicCounts.get(topicName) ?? 0n);
      }

      const keptTopics = Array.from(keptTopicsMap.values()).sort((a, b) => a.topic.localeCompare(b.topic));
      const skippedTopics = Array.from(skippedTopicsMap.values()).sort((a, b) => a.topic.localeCompare(b.topic));
      const totalMessagesSkipped = skippedTopics.reduce((acc, t) => acc + t.messageCount, 0);

      return {
        outputPath: absOut,
        filename: basename(absOut),
        originalSizeBytes: info.size,
        slimSizeBytes: Number(outOffset),
        keptTopics,
        skippedTopics,
        totalMessagesKept: Number(totalMessagesKept),
        totalMessagesSkipped,
        stackProfile,
      };
    } catch (err) {
      await outFh.close().catch(() => {});
      await unlink(absOut).catch(() => {});
      throw err;
    } finally {
      await outFh.close().catch(() => {});
    }
  } finally {
    await fh.close();
  }
}

async function convertDb3ToTempMcap(inputPath: string, tempMcapPath: string): Promise<void> {
  // Try Foxglove/MCAP official CLI (`mcap convert`) first, then ROS 2 (`ros2 bag convert`).
  const tryExec = async (cmd: string, args: string[]): Promise<boolean> => {
    try {
      await execFileAsync(cmd, args, { timeout: 120_000 });
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return false;
      throw err;
    }
  };

  if (await tryExec("mcap", ["convert", inputPath, tempMcapPath])) {
    return;
  }

  const workDir = await mkdtemp(join(tmpdir(), "fa-ros2-conv-"));
  try {
    const outDir = join(workDir, "out_bag");
    const cfgPath = join(workDir, "convert.yaml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      cfgPath,
      `output_bags:\n  - uri: ${JSON.stringify(outDir)}\n    storage_id: mcap\n`,
      "utf8"
    );
    if (await tryExec("ros2", ["bag", "convert", "-i", inputPath, "-o", cfgPath])) {
      const entries = await readdir(outDir);
      const mcapFile = entries.find((f) => f.toLowerCase().endsWith(".mcap"));
      if (mcapFile) {
        const { rename } = await import("node:fs/promises");
        await rename(join(outDir, mcapFile), tempMcapPath);
        return;
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  throw new Error(
    `Cannot convert ROS 2 .db3 bag '${basename(inputPath)}' automatically: neither \`mcap\` nor \`ros2\` CLI was found on PATH.\n` +
      `Convert it to .mcap locally first (bulk camera/LiDAR topics will then be stripped before upload):\n` +
      `  mcap convert ${inputPath} companion.mcap`
  );
}

export async function prepareCompanionForUpload(
  inputPath: string,
  options: { outPath?: string; selectedTopics?: string[] } = {}
): Promise<PreparedCompanionUpload> {
  const absIn = resolve(inputPath);
  const st = await stat(absIn);
  const ext = extname(absIn).toLowerCase();

  if (st.isFile() && (ext === ".jsonl" || ext === ".ndjson")) {
    if (st.size === 0) {
      throw new Error(`Companion JSONL file is empty: ${absIn}`);
    }
    if (st.size > MAX_COMPANION_JSONL_BYTES) {
      throw new Error(`Companion JSONL file exceeds the 50 MB limit (${absIn}).`);
    }
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(absIn, "utf8");
    if (!text.trim()) {
      throw new Error(`Companion JSONL file contains no telemetry lines: ${absIn}`);
    }
    return {
      uploadPath: absIn,
      uploadFilename: basename(absIn),
      kind: "jsonl",
      originalSizeBytes: st.size,
      uploadSizeBytes: st.size,
      summaryText: `Prepared JSONL companion log (${(st.size / 1024).toFixed(1)} KB)`,
      cleanup: async () => {},
    };
  }

  let mcapSourcePath = absIn;
  let tempDir: string | null = null;
  const ensureTempDir = async () => {
    if (!tempDir) tempDir = await mkdtemp(join(tmpdir(), "fa-companion-"));
    return tempDir;
  };

  if (st.isDirectory()) {
    const entries = await readdir(absIn);
    const existingMcap = entries.find((f) => f.toLowerCase().endsWith(".mcap"));
    if (existingMcap) {
      mcapSourcePath = join(absIn, existingMcap);
    } else if (entries.some((f) => f.toLowerCase().endsWith(".db3"))) {
      const dir = await ensureTempDir();
      mcapSourcePath = join(dir, "converted.mcap");
      await convertDb3ToTempMcap(absIn, mcapSourcePath);
    } else {
      throw new Error(`Bag directory contains no .mcap or .db3 files: ${absIn}`);
    }
  } else if (ext === ".db3") {
    const dir = await ensureTempDir();
    mcapSourcePath = join(dir, "converted.mcap");
    await convertDb3ToTempMcap(absIn, mcapSourcePath);
  } else if (ext !== ".mcap") {
    throw new Error(
      `Unsupported companion file '${basename(absIn)}'. Expected .mcap, .db3 (ROS 2 bag), or .jsonl/.ndjson.`
    );
  }

  const inspection = await inspectMcapFile(mcapSourcePath);
  if ((options.selectedTopics ?? inspection.keptTopics).length === 0) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    throw new Error(
      `No usable topics found in '${basename(mcapSourcePath)}' (skipped ${inspection.skippedTopics.length} camera, lidar and other bulk topics). ` +
        `Pass --topics /topic1,/topic2 to select topics explicitly.`
    );
  }

  const baseName = basename(absIn).replace(/\.(mcap|db3)$/i, "");
  const slimOutPath = options.outPath
    ? resolve(options.outPath)
    : join(await ensureTempDir(), `${baseName}_slim_${randomUUID().slice(0, 8)}.mcap`);

  try {
    const stripStats = await stripMcapFile(mcapSourcePath, slimOutPath, {
      selectedTopics: options.selectedTopics,
    });
    const origSizeBytes = st.isDirectory() ? inspection.originalSizeBytes : st.size;
    const origMb = (origSizeBytes / (1024 * 1024)).toFixed(2);
    const slimMb = (stripStats.slimSizeBytes / (1024 * 1024)).toFixed(2);
    return {
      uploadPath: stripStats.outputPath,
      uploadFilename: `${baseName}_slim.mcap`,
      kind: "mcap",
      originalSizeBytes: origSizeBytes,
      uploadSizeBytes: stripStats.slimSizeBytes,
      summaryText:
        `Prepared slim MCAP: ${stripStats.keptTopics.length} topic(s) kept, ` +
        `${stripStats.skippedTopics.length} stripped (${origMb} MB -> ${slimMb} MB)`,
      inspection,
      stripStats,
      cleanup: async () => {
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    throw err;
  }
}
