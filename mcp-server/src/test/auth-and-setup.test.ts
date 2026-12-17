import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runCli } from "../cli.js";
import {
  clearCredentials,
  getCredentialsPath,
  loadCredentials,
  maskApiKey,
  saveCredentials,
} from "../credentials.js";
import { runBrowserLogin } from "../login.js";
import { setupEditors, type EditorTarget } from "../setup.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fa-mcp-test-"): string {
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

describe("credentials store", () => {
  it("saves, loads, masks, and clears credentials in FLIGHTASSISTANT_CONFIG_DIR", () => {
    const dir = makeTempDir();
    const env = { FLIGHTASSISTANT_CONFIG_DIR: dir };

    assert.equal(loadCredentials(env), null);

    const savedPath = saveCredentials(
      {
        apiKey: "fi_test_1234567890abcdef",
        email: "pilot@example.com",
        savedAt: "2026-11-28T00:00:00.000Z",
      },
      env
    );
    assert.equal(savedPath, getCredentialsPath(env));

    const loaded = loadCredentials(env);
    assert.ok(loaded);
    assert.equal(loaded.apiKey, "fi_test_1234567890abcdef");
    assert.equal(loaded.email, "pilot@example.com");
    assert.equal(maskApiKey(loaded.apiKey), "fi_test_123...cdef");

    if (process.platform !== "win32") {
      const mode = fs.statSync(savedPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    assert.equal(clearCredentials(env), true);
    assert.equal(loadCredentials(env), null);
    assert.equal(clearCredentials(env), false);
  });
});

describe("browser loopback login", () => {
  it("accepts valid callback with matching state and persists API key", async () => {
    const dir = makeTempDir();
    const env = { FLIGHTASSISTANT_CONFIG_DIR: dir };
    let capturedAuthUrl = "";

    const creds = await runBrowserLogin({
      appUrl: "https://flightassistant.app",
      apiUrl: "https://api.flightassistant.app/v1",
      env,
      stdout: () => {},
      openBrowser: (url) => {
        capturedAuthUrl = url;
        const parsed = new URL(url);
        const callback = parsed.searchParams.get("callback")!;
        const state = parsed.searchParams.get("state")!;
        const cbUrl = new URL(callback);
        cbUrl.searchParams.set("api_key", "fi_live_9876543210");
        cbUrl.searchParams.set("email", "test@drone.dev");
        cbUrl.searchParams.set("state", state);
        void fetch(cbUrl.toString());
      },
    });

    assert.ok(capturedAuthUrl.startsWith("https://flightassistant.app/auth/cli?"));
    assert.equal(creds.apiKey, "fi_live_9876543210");
    assert.equal(creds.email, "test@drone.dev");
    assert.equal(loadCredentials(env)?.apiKey, "fi_live_9876543210");
  });

  it("rejects callback when state does not match", async () => {
    const dir = makeTempDir();
    const env = { FLIGHTASSISTANT_CONFIG_DIR: dir };

    await assert.rejects(
      runBrowserLogin({
        appUrl: "https://flightassistant.app",
        env,
        stdout: () => {},
        openBrowser: (url) => {
          const parsed = new URL(url);
          const callback = parsed.searchParams.get("callback")!;
          const cbUrl = new URL(callback);
          cbUrl.searchParams.set("api_key", "fi_live_attacker");
          cbUrl.searchParams.set("state", "wrong-state");
          void fetch(cbUrl.toString());
        },
      }),
      /state mismatch/i
    );
    assert.equal(loadCredentials(env), null);
  });
});

describe("editor auto-setup", () => {
  it("merges flightassistant into JSON and TOML configs while preserving existing entries", () => {
    const dir = makeTempDir();
    const jsonPath = path.join(dir, "claude_desktop_config.json");
    const tomlPath = path.join(dir, "config.toml");

    fs.writeFileSync(
      jsonPath,
      JSON.stringify({ mcpServers: { other: { command: "echo" } }, theme: "dark" }, null, 2)
    );
    fs.writeFileSync(
      tomlPath,
      'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\n'
    );

    const targets: EditorTarget[] = [
      {
        id: "claude-desktop",
        name: "Claude Desktop",
        configPath: jsonPath,
        format: "json",
        detect: () => true,
      },
      {
        id: "codex",
        name: "OpenAI Codex",
        configPath: tomlPath,
        format: "toml",
        detect: () => true,
      },
      {
        id: "cursor",
        name: "Cursor",
        configPath: path.join(dir, "missing.json"),
        format: "json",
        detect: () => false,
      },
    ];

    const results = setupEditors({
      apiKey: "fi_setup_key_123",
      targets,
    });

    assert.equal(results[0].status, "configured");
    assert.equal(results[1].status, "configured");
    assert.equal(results[2].status, "skipped");

    const updatedJson = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    assert.equal(updatedJson.theme, "dark");
    assert.deepEqual(updatedJson.mcpServers.other, { command: "echo" });
    assert.deepEqual(updatedJson.mcpServers.flightassistant, {
      command: "npx",
      args: ["-y", "@flightassistant/mcp"],
      env: { FLIGHTASSISTANT_API_KEY: "fi_setup_key_123" },
    });

    const updatedToml = fs.readFileSync(tomlPath, "utf8");
    assert.ok(updatedToml.includes('[mcp_servers.other]'));
    assert.ok(updatedToml.includes('[mcp_servers.flightassistant]'));
    assert.ok(updatedToml.includes('FLIGHTASSISTANT_API_KEY = "fi_setup_key_123"'));
  });

  it("omits plaintext API key when stored in config.json and supports vscode-json + TOML comments", () => {
    const dir = makeTempDir();
    const vscodePath = path.join(dir, "mcp.json");
    const tomlPath = path.join(dir, "config.toml");

    fs.writeFileSync(
      tomlPath,
      '# User comment\nmodel = "gpt-5"\n\n[mcp_servers.flightassistant]\ncommand = "old"\n\n[mcp_servers.flightassistant.env]\nFLIGHTASSISTANT_API_KEY = "old"\n\n[mcp_servers.other]\ncommand = "keep-me"\n'
    );

    const targets: EditorTarget[] = [
      {
        id: "vscode",
        name: "VS Code",
        configPath: vscodePath,
        format: "vscode-json",
        detect: () => true,
      },
      {
        id: "codex",
        name: "OpenAI Codex",
        configPath: tomlPath,
        format: "toml",
        detect: () => true,
      },
    ];

    const results = setupEditors({ targets });
    assert.equal(results[0].status, "configured");
    assert.equal(results[1].status, "configured");

    const updatedVscode = JSON.parse(fs.readFileSync(vscodePath, "utf8"));
    assert.deepEqual(updatedVscode.servers.flightassistant, {
      type: "stdio",
      command: "npx",
      args: ["-y", "@flightassistant/mcp"],
    });

    const updatedToml = fs.readFileSync(tomlPath, "utf8");
    assert.ok(updatedToml.includes("# User comment"));
    assert.ok(updatedToml.includes('[mcp_servers.other]\ncommand = "keep-me"'));
    assert.ok(!updatedToml.includes("FLIGHTASSISTANT_API_KEY"));
    assert.ok(updatedToml.includes('[mcp_servers.flightassistant]'));
  });
});

describe("CLI whoami and logout", () => {
  it("reports stored credentials and clears them on logout", async () => {
    const dir = makeTempDir();
    const env = { FLIGHTASSISTANT_CONFIG_DIR: dir };
    saveCredentials(
      {
        apiKey: "fi_cli_whoami_9999",
        email: "ops@uav.org",
        savedAt: "2026-11-28T00:00:00.000Z",
      },
      env
    );

    let out = "";
    const code1 = await runCli(["whoami"], {
      stdout: (t) => (out += t),
      stderr: () => {},
      env,
    });
    assert.equal(code1, 0);
    assert.ok(out.includes("ops@uav.org"));
    assert.ok(out.includes("fi_cli_whoa...9999"));

    let outLogout = "";
    const code2 = await runCli(["logout"], {
      stdout: (t) => (outLogout += t),
      stderr: () => {},
      env,
    });
    assert.equal(code2, 0);
    assert.ok(outLogout.includes("Removed saved credentials"));

    const code3 = await runCli(["whoami"], {
      stdout: () => {},
      stderr: () => {},
      env,
    });
    assert.equal(code3, 1);
  });
});
