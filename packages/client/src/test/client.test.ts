import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearCredentials,
  getCredentialsPath,
  loadCredentials,
  maskApiKey,
  runBrowserLogin,
  saveCredentials,
  ULOG_MAGIC,
  ULogValidationError,
  validateLocalULogFile,
} from "../index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");

describe("@flightassistant/client", () => {
  let tempDir: string;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fa-client-test-"));
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("saves, loads, masks, and clears credentials", async () => {
    const env = { FLIGHTASSISTANT_CONFIG_DIR: join(tempDir, "cfg") };
    assert.equal(loadCredentials(env), null);

    const savedPath = saveCredentials(
      { apiKey: "fi_secret_1234567890", email: "dev@drone.io", savedAt: new Date().toISOString() },
      env
    );
    assert.equal(savedPath, getCredentialsPath(env));
    if (process.platform !== "win32") {
      const st = await stat(savedPath);
      assert.equal(st.mode & 0o077, 0);
    }

    assert.equal(loadCredentials(env)?.apiKey, "fi_secret_1234567890");
    assert.equal(maskApiKey("fi_secret_1234567890"), "fi_secret_1...7890");
    assert.equal(clearCredentials(env), true);
    assert.equal(loadCredentials(env), null);
  });

  it("validates ULog magic bytes and rejects invalid files", async () => {
    const validPath = join(tempDir, "ok.ulg");
    const badPath = join(tempDir, "bad.ulg");
    await writeFile(validPath, Buffer.concat([ULOG_MAGIC, Buffer.from("payload")]));
    await writeFile(badPath, "not-a-ulog");

    const info = await validateLocalULogFile(validPath);
    assert.ok(info.sizeBytes > ULOG_MAGIC.length);
    await assert.rejects(validateLocalULogFile(badPath), ULogValidationError);
  });

  it("completes browser loopback login with custom retryCommand", async () => {
    const env = { FLIGHTASSISTANT_CONFIG_DIR: join(tempDir, "login-cfg") };
    let printed = "";
    const creds = await runBrowserLogin({
      appUrl: "https://flightassistant.app",
      retryCommand: "npx @flightassistant/mcp login",
      timeoutMs: 5000,
      env,
      stdout: (t) => { printed += t; },
      openBrowser: (authUrl) => {
        const u = new URL(authUrl);
        const cb = new URL(u.searchParams.get("callback")!);
        cb.searchParams.set("state", u.searchParams.get("state")!);
        cb.searchParams.set("api_key", "fi_loopback_ok_123456");
        cb.searchParams.set("email", "pilot@example.com");
        void fetch(cb.toString());
      },
    });
    assert.equal(creds.apiKey, "fi_loopback_ok_123456");
    assert.ok(printed.includes("https://flightassistant.app/auth/cli"));
  });

  it("stays identical to cli and mcp-server copies until npm adoption", () => {
    for (const file of ["credentials.ts", "ulog.ts"]) {
      const canonical = readFileSync(join(repoRoot, "packages/client/src", file), "utf8");
      const cliCopy = readFileSync(join(repoRoot, "cli/src", file), "utf8");
      const mcpCopy = readFileSync(join(repoRoot, "mcp-server/src", file), "utf8");
      assert.equal(cliCopy, canonical, `cli/src/${file} drifted from packages/client`);
      assert.equal(mcpCopy, canonical, `mcp-server/src/${file} drifted from packages/client`);
    }
  });
});
