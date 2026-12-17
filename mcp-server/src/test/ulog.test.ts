import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import { ULOG_MAGIC, ULogValidationError, validateLocalULogFile } from "../ulog.js";

describe("validateLocalULogFile", () => {
  let tempDir: string;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fi-ulog-test-"));
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("accepts a valid ULog file with magic header", async () => {
    const filePath = join(tempDir, "valid.ulg");
    const payload = Buffer.concat([ULOG_MAGIC, Buffer.from([0x00, 0x01, 0x02, 0x03])]);
    await writeFile(filePath, payload);

    const result = await validateLocalULogFile(filePath);
    assert.equal(result.sizeBytes, payload.length);
    assert.ok(result.resolvedPath.endsWith("valid.ulg"));
  });

  it("rejects non-ULog files with invalid_ulog_magic", async () => {
    const filePath = join(tempDir, "not-a-ulog.txt");
    await writeFile(filePath, "hello world, definitely not a ulog");

    await assert.rejects(
      () => validateLocalULogFile(filePath),
      (err: unknown) => err instanceof ULogValidationError && err.code === "invalid_ulog_magic"
    );
  });

  it("rejects missing files with file_not_found", async () => {
    await assert.rejects(
      () => validateLocalULogFile(join(tempDir, "does-not-exist.ulg")),
      (err: unknown) => err instanceof ULogValidationError && err.code === "file_not_found"
    );
  });

  it("rejects empty files with empty_file", async () => {
    const filePath = join(tempDir, "empty.ulg");
    await writeFile(filePath, Buffer.alloc(0));

    await assert.rejects(
      () => validateLocalULogFile(filePath),
      (err: unknown) => err instanceof ULogValidationError && err.code === "empty_file"
    );
  });

  it("rejects directories with not_a_file", async () => {
    const dirPath = join(tempDir, "subdir");
    await mkdir(dirPath);

    await assert.rejects(
      () => validateLocalULogFile(dirPath),
      (err: unknown) => err instanceof ULogValidationError && err.code === "not_a_file"
    );
  });

  it("rejects oversized files with file_too_large", async () => {
    const filePath = join(tempDir, "big.ulg");
    const payload = Buffer.concat([ULOG_MAGIC, Buffer.alloc(64)]);
    await writeFile(filePath, payload);

    await assert.rejects(
      () => validateLocalULogFile(filePath, 32),
      (err: unknown) => err instanceof ULogValidationError && err.code === "file_too_large"
    );
  });
});
