import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { saveCredentials } from "@flightassistant/client";
import { runCli } from "../cli.js";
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
