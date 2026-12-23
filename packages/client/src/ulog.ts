/**
 * Local PX4 ULog file validation (existence, size <= 512 MB, ULog magic bytes).
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** Standard PX4 ULog file magic header: "ULog\x01\x12\x35" (7 bytes). */
export const ULOG_MAGIC = Buffer.from([0x55, 0x4c, 0x6f, 0x67, 0x01, 0x12, 0x35]);

/** Maximum allowed ULog file size (512 MiB). */
export const MAX_ULOG_BYTES = 512 * 1024 * 1024;

export class ULogValidationError extends Error {
  readonly code:
    | "file_not_found"
    | "not_a_file"
    | "empty_file"
    | "file_too_large"
    | "invalid_ulog_magic";

  constructor(code: ULogValidationError["code"], message: string) {
    super(message);
    this.name = "ULogValidationError";
    this.code = code;
  }
}

export interface ValidatedULogFile {
  resolvedPath: string;
  sizeBytes: number;
}

export async function validateLocalULogFile(
  filePath: string,
  maxBytes: number = MAX_ULOG_BYTES
): Promise<ValidatedULogFile> {
  const resolvedPath = resolve(filePath);

  let info;
  try {
    info = await stat(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ULogValidationError("file_not_found", `File not found: ${resolvedPath}`);
    }
    throw err;
  }

  if (!info.isFile()) {
    throw new ULogValidationError("not_a_file", `Path is not a regular file: ${resolvedPath}`);
  }

  if (info.size === 0) {
    throw new ULogValidationError("empty_file", `File is empty (0 bytes): ${resolvedPath}`);
  }

  if (info.size > maxBytes) {
    const sizeMb = (info.size / (1024 * 1024)).toFixed(1);
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new ULogValidationError(
      "file_too_large",
      `File is ${sizeMb} MB, which exceeds the ${maxMb} MB limit: ${resolvedPath}`
    );
  }

  const header = Buffer.alloc(ULOG_MAGIC.length);
  const handle = await open(resolvedPath, "r");
  try {
    const { bytesRead } = await handle.read(header, 0, ULOG_MAGIC.length, 0);
    if (bytesRead < ULOG_MAGIC.length || !header.equals(ULOG_MAGIC)) {
      throw new ULogValidationError(
        "invalid_ulog_magic",
        `File is not a valid PX4 ULog (.ulg) file (missing ULog magic header): ${resolvedPath}`
      );
    }
  } finally {
    await handle.close();
  }

  return {
    resolvedPath,
    sizeBytes: info.size,
  };
}

/** The file's fingerprint, read in pieces because logs can be large. */
export async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
