/**
 * Auto-detects installed AI editors (Claude Desktop, Claude Code, Cursor,
 * Windsurf, VS Code, OpenAI Codex) and safely merges FlightAssistant's MCP
 * server configuration without overwriting existing servers.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type EditorId =
  | "claude-desktop"
  | "cursor"
  | "claude-code"
  | "codex"
  | "windsurf"
  | "vscode";

export interface EditorTarget {
  id: EditorId;
  name: string;
  configPath: string;
  format: "json" | "vscode-json" | "toml";
  detect: () => boolean;
}

export interface SetupResult {
  id: EditorId;
  name: string;
  configPath: string;
  status: "configured" | "skipped";
  reason?: string;
}

function commandExistsOnPath(cmd: string, env: NodeJS.ProcessEnv): boolean {
  const pathEnv = env.PATH ?? "";
  if (!pathEnv) return false;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        const candidate = path.join(dir, `${cmd}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return true;
        }
      } catch {
        // Ignore inaccessible PATH entries
      }
    }
  }
  return false;
}

function getClaudeDesktopConfigPath(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv
): string {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Claude", "claude_desktop_config.json");
  }
  return path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
}

function getVsCodeMcpConfigPath(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv
): string {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Code", "User", "mcp.json");
  }
  return path.join(homeDir, ".config", "Code", "User", "mcp.json");
}

export function getEditorTargets(
  options: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): EditorTarget[] {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  const claudeDesktopPath = getClaudeDesktopConfigPath(platform, homeDir, env);
  const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
  const claudeCodePath = path.join(homeDir, ".claude.json");
  const claudeCodeDir = path.join(homeDir, ".claude");
  const codexPath = path.join(homeDir, ".codex", "config.toml");
  const windsurfPath = path.join(homeDir, ".codeium", "windsurf", "mcp_config.json");
  const vscodePath = getVsCodeMcpConfigPath(platform, homeDir, env);

  return [
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      configPath: claudeDesktopPath,
      format: "json",
      detect: () =>
        fs.existsSync(claudeDesktopPath) || fs.existsSync(path.dirname(claudeDesktopPath)),
    },
    {
      id: "cursor",
      name: "Cursor",
      configPath: cursorPath,
      format: "json",
      detect: () => fs.existsSync(cursorPath) || fs.existsSync(path.dirname(cursorPath)),
    },
    {
      id: "claude-code",
      name: "Claude Code",
      configPath: claudeCodePath,
      format: "json",
      detect: () =>
        fs.existsSync(claudeCodePath) ||
        fs.existsSync(claudeCodeDir) ||
        commandExistsOnPath("claude", env),
    },
    {
      id: "windsurf",
      name: "Windsurf",
      configPath: windsurfPath,
      format: "json",
      detect: () => fs.existsSync(windsurfPath) || fs.existsSync(path.dirname(windsurfPath)),
    },
    {
      id: "vscode",
      name: "VS Code",
      configPath: vscodePath,
      format: "vscode-json",
      detect: () => fs.existsSync(vscodePath) || fs.existsSync(path.dirname(vscodePath)),
    },
    {
      id: "codex",
      name: "OpenAI Codex",
      configPath: codexPath,
      format: "toml",
      detect: () => fs.existsSync(codexPath) || fs.existsSync(path.dirname(codexPath)),
    },
  ];
}

function mergeJsonMcpServer(
  filePath: string,
  serverEntry: Record<string, unknown>,
  rootKey: "mcpServers" | "servers" = "mcpServers"
): void {
  let parsed: Record<string, unknown> = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw) {
      const json = JSON.parse(raw);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      } else {
        throw new Error(`Existing config at ${filePath} is not a JSON object.`);
      }
    }
  }

  const existingServers =
    parsed[rootKey] &&
    typeof parsed[rootKey] === "object" &&
    !Array.isArray(parsed[rootKey])
      ? (parsed[rootKey] as Record<string, unknown>)
      : {};

  parsed[rootKey] = {
    ...existingServers,
    flightassistant: serverEntry,
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
}

function stripTomlSectionPrefix(content: string, sectionPrefix: string): string {
  const lines = content.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const headerMatch = trimmed.match(/^\[([^\[\]]+)\](?:\s*#.*)?$/);
    if (headerMatch) {
      const sectionName = headerMatch[1].trim();
      if (
        sectionName === sectionPrefix ||
        sectionName.startsWith(`${sectionPrefix}.`)
      ) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function mergeCodexToml(
  filePath: string,
  apiKey?: string,
  apiUrl?: string
): void {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const stripped = stripTomlSectionPrefix(existing, "mcp_servers.flightassistant");

  const envLines: string[] = [];
  if (apiKey) {
    envLines.push(`FLIGHTASSISTANT_API_KEY = ${tomlString(apiKey)}`);
  }
  if (apiUrl) {
    envLines.push(`FLIGHTASSISTANT_API_URL = ${tomlString(apiUrl)}`);
  }

  const blockLines = [
    "[mcp_servers.flightassistant]",
    'command = "npx"',
    'args = ["-y", "@flightassistant/mcp"]',
  ];
  if (envLines.length > 0) {
    blockLines.push("", "[mcp_servers.flightassistant.env]", ...envLines);
  }
  const block = blockLines.join("\n");

  const next = stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, next, "utf8");
}

export function setupEditors(options: {
  apiKey?: string;
  apiUrl?: string;
  targets?: EditorTarget[];
}): SetupResult[] {
  const targets = options.targets ?? getEditorTargets();
  const envMap: Record<string, string> = {};
  if (options.apiKey) {
    envMap.FLIGHTASSISTANT_API_KEY = options.apiKey;
  }
  if (options.apiUrl) {
    envMap.FLIGHTASSISTANT_API_URL = options.apiUrl;
  }

  const hasEnv = Object.keys(envMap).length > 0;
  const jsonServerEntry: Record<string, unknown> = {
    command: "npx",
    args: ["-y", "@flightassistant/mcp"],
    ...(hasEnv ? { env: envMap } : {}),
  };
  const vscodeServerEntry: Record<string, unknown> = {
    type: "stdio",
    command: "npx",
    args: ["-y", "@flightassistant/mcp"],
    ...(hasEnv ? { env: envMap } : {}),
  };

  const results: SetupResult[] = [];
  for (const target of targets) {
    if (!target.detect()) {
      results.push({
        id: target.id,
        name: target.name,
        configPath: target.configPath,
        status: "skipped",
        reason: "not detected",
      });
      continue;
    }

    if (target.format === "json") {
      mergeJsonMcpServer(target.configPath, jsonServerEntry, "mcpServers");
    } else if (target.format === "vscode-json") {
      mergeJsonMcpServer(target.configPath, vscodeServerEntry, "servers");
    } else {
      mergeCodexToml(target.configPath, options.apiKey, options.apiUrl);
    }

    results.push({
      id: target.id,
      name: target.name,
      configPath: target.configPath,
      status: "configured",
    });
  }

  return results;
}
