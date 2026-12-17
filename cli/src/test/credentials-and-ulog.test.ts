import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearCredentials,
  getCredentialsPath,
  loadCredentials,
  maskApiKey,
  saveCredentials,
} from "../credentials.js";
import { runBrowserLogin } from "../login.js";
import { ULOG_MAGIC, ULogValidationError, validateLocalULogFile } from "../ulog.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fa-cli-cred-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("credentials & browser login", () => {
  it("persists, masks, and removes API credentials with restricted permissions", () => {
    const dir = makeTempDir();
    const env = { FLIGHTASSISTANT_CONFIG_DIR: dir };

    assert.equal(loadCredentials(env), null);

    const savedPath = saveCredentials(
      {
        apiKey: "fi_test_1234567890abcdef",
        email: "dev@drone.io",
        savedAt: "2026-12-08T00:00:00Z",
      },
      env
    );
    assert.equal(savedPath, getCredentialsPath(env));

    const loaded = loadCredentials(env);
    assert.equal(loaded?.apiKey, "fi_test_1234567890abcdef");
    assert.equal(maskApiKey(loaded!.apiKey), "fi_test_123...cdef");

    if (process.platform !== "win32") {
      const mode = fs.statSync(savedPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    assert.equal(clearCredentials(env), true);
    assert.equal(loadCredentials(env), null);
  });

  it("completes browser loopback login when state matches and rejects mismatch", async () => {
    const dir = makeTempDir();
    const env = { FLIGHTASSISTANT_CONFIG_DIR: dir };

    const creds = await runBrowserLogin({
      appUrl: "https://flightassistant.app",
      env,
      stdout: () => {},
      openBrowser: (url) => {
        const parsed = new URL(url);
        const cb = new URL(parsed.searchParams.get("callback")!);
        cb.searchParams.set("api_key", "fi_live_abc123def456");
        cb.searchParams.set("email", "pilot@example.com");
        cb.searchParams.set("state", parsed.searchParams.get("state")!);
        void fetch(cb.toString());
      },
    });
    assert.equal(creds.apiKey, "fi_live_abc123def456");

    await assert.rejects(
      runBrowserLogin({
        appUrl: "https://flightassistant.app",
        env,
        stdout: () => {},
        openBrowser: (url) => {
          const parsed = new URL(url);
          const cb = new URL(parsed.searchParams.get("callback")!);
          cb.searchParams.set("api_key", "fi_live_abc123def456");
          cb.searchParams.set("state", "wrong_state");
          void fetch(cb.toString());
        },
      }),
      /state mismatch/
    );
  });
});

describe("ULog validation", () => {
  it("validates ULog magic bytes, empty files, and missing files", async () => {
    const dir = makeTempDir();
    const valid = path.join(dir, "good.ulg");
    const empty = path.join(dir, "empty.ulg");
    const bad = path.join(dir, "bad.ulg");

    fs.writeFileSync(valid, Buffer.concat([ULOG_MAGIC, Buffer.from("data")]));
    fs.writeFileSync(empty, "");
    fs.writeFileSync(bad, "NOT ULOG");

    const ok = await validateLocalULogFile(valid);
    assert.equal(ok.sizeBytes, ULOG_MAGIC.length + 4);

    await assert.rejects(
      validateLocalULogFile(empty),
      (err: unknown) => err instanceof ULogValidationError && err.code === "empty_file"
    );
    await assert.rejects(
      validateLocalULogFile(bad),
      (err: unknown) => err instanceof ULogValidationError && err.code === "invalid_ulog_magic"
    );
    await assert.rejects(
      validateLocalULogFile(path.join(dir, "missing.ulg")),
      (err: unknown) => err instanceof ULogValidationError && err.code === "file_not_found"
    );
  });
});
