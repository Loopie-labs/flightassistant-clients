#!/usr/bin/env node
/**
 * FlightAssistant MCP Server entrypoint (stdio) plus
 * editor setup and credential management.
 *
 * Usage:
 *   npx @flightassistant/mcp                   # start stdio MCP server (default)
 *   npx @flightassistant/mcp serve             # start stdio MCP server
 *   npx @flightassistant/mcp setup             # login & configure Claude/Cursor/Codex
 *   npx @flightassistant/mcp login             # browser login & save API key
 *   npx @flightassistant/mcp whoami            # show saved account & key
 *   npx @flightassistant/mcp logout            # remove saved local API key
 */

import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ApiError, FlightIntelligenceClient } from "./api-client.js";
import {
  clearCredentials,
  getCredentialsPath,
  loadCredentials,
  maskApiKey,
} from "./credentials.js";
import { runBrowserLogin } from "./login.js";
import { setupEditors } from "./setup.js";
import { createFlightIntelligenceMcpServer } from "./tools.js";
import { PACKAGE_VERSION } from "./version.js";

export const DEFAULT_API_URL = "https://api.flightassistant.app/v1";
export { PACKAGE_VERSION };

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

interface ParsedArgs {
  command: string;
  positional: string[];
  apiKey?: string;
  apiUrl?: string;
  appUrl?: string;
  help: boolean;
  version: boolean;
}

const MOVED_TO_CLI_COMMANDS = new Set([
  "analyze",
  "upload",
  "report",
  "findings",
  "flights",
  "ls",
  "extract",
  "gate",
]);

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  let apiKey: string | undefined;
  let apiUrl: string | undefined;
  let appUrl: string | undefined;
  let help = false;
  let version = false;

  const stringFlags: Record<string, (val: string) => void> = {
    "--api-key": (v) => { apiKey = v; },
    "--api-url": (v) => { apiUrl = v; },
    "--app-url": (v) => { appUrl = v; },
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg in stringFlags) {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag ${arg} requires a value. Run with --help to see usage.`);
      }
      stringFlags[arg](argv[++i]);
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      const key = arg.slice(0, eq);
      const val = arg.slice(eq + 1);
      if (key in stringFlags) {
        stringFlags[key](val);
      } else {
        throw new Error(`Unknown flag: ${arg}. Run with --help to see usage.`);
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}. Run with --help to see usage.`);
    } else {
      positional.push(arg);
    }
  }

  const command = positional[0] ?? "serve";
  return {
    command,
    positional: positional.slice(1),
    apiKey,
    apiUrl,
    appUrl,
    help,
    version,
  };
}

function usageText(): string {
  return `FlightAssistant MCP Server (v${PACKAGE_VERSION})

Usage:
  flightassistant-mcp [serve]               Start local stdio MCP server (default)
  flightassistant-mcp setup                 Login in browser & auto-configure Claude/Cursor/Codex
  flightassistant-mcp login                 Login in browser and save API key locally
  flightassistant-mcp whoami                Show current saved account & key
  flightassistant-mcp logout                Remove saved local API key

Options:
  --api-key <key>     Personal API key (or set FLIGHTASSISTANT_API_KEY, or run 'login')
  --api-url <url>     API base URL (or set FLIGHTASSISTANT_API_URL, default: ${DEFAULT_API_URL})
  --app-url <url>     Web app URL for browser login (default: https://flightassistant.app)
  -v, --version       Print version
  -h, --help          Show this help

Looking for the developer CLI (analyze, report, flights)?
  npm i -g @flightassistant/cli
  fa --help
`;
}

function resolveApiKey(parsed: ParsedArgs, env: NodeJS.ProcessEnv): string {
  const fromFlagOrEnv = parsed.apiKey ?? env.FLIGHTASSISTANT_API_KEY ?? env.FLIGHTINTELLIGENCE_API_KEY ?? "";
  if (fromFlagOrEnv.trim()) {
    return fromFlagOrEnv.trim();
  }
  const stored = loadCredentials(env);
  if (stored?.apiKey) {
    return stored.apiKey;
  }
  throw new ApiError(
    401,
    "missing_api_key",
    "Not logged in. Run `npx @flightassistant/mcp setup` (or `login`), or set FLIGHTASSISTANT_API_KEY."
  );
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const firstPositional = argv.find((a) => !a.startsWith("-"));
  if (firstPositional && MOVED_TO_CLI_COMMANDS.has(firstPositional)) {
    io.stderr(
      `Command '${firstPositional}' moved to @flightassistant/cli. Install with \`npm i -g @flightassistant/cli\` and run \`fa ${firstPositional}\`.\n`
    );
    return 2;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.help) {
    io.stdout(usageText());
    return 0;
  }

  if (parsed.version) {
    io.stdout(`${PACKAGE_VERSION}\n`);
    return 0;
  }

  const storedCreds = loadCredentials(io.env);
  const apiUrl =
    parsed.apiUrl ??
    io.env.FLIGHTASSISTANT_API_URL ??
    io.env.FLIGHTINTELLIGENCE_API_URL ??
    storedCreds?.apiUrl ??
    DEFAULT_API_URL;

  try {
    if (parsed.command === "login") {
      const creds = await runBrowserLogin({
        appUrl: parsed.appUrl,
        apiUrl: parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL,
        env: io.env,
        stdout: io.stdout,
      });
      io.stdout(
        `Authenticated${creds.email ? ` as ${creds.email}` : ""} (${maskApiKey(creds.apiKey)}).\n`
      );
      io.stdout(`Credentials saved to ${getCredentialsPath(io.env)}\n`);
      return 0;
    }

    if (parsed.command === "logout") {
      const removed = clearCredentials(io.env);
      io.stdout(
        removed
          ? `Removed saved credentials from ${getCredentialsPath(io.env)}\n`
          : "No saved credentials found.\n"
      );
      return 0;
    }

    if (parsed.command === "whoami") {
      if (!storedCreds) {
        io.stdout("Not logged in. Run `npx @flightassistant/mcp login` to authenticate.\n");
        return 1;
      }
      io.stdout(`Account: ${storedCreds.email ?? "unknown"}\n`);
      io.stdout(`API Key: ${maskApiKey(storedCreds.apiKey)}\n`);
      io.stdout(`API URL: ${storedCreds.apiUrl ?? DEFAULT_API_URL}\n`);
      io.stdout(`Config:  ${getCredentialsPath(io.env)}\n`);
      return 0;
    }

    if (parsed.command === "setup") {
      let apiKey =
        parsed.apiKey ??
        io.env.FLIGHTASSISTANT_API_KEY ??
        io.env.FLIGHTINTELLIGENCE_API_KEY ??
        storedCreds?.apiKey;
      let storedOnDisk = Boolean(
        storedCreds?.apiKey &&
          !parsed.apiKey &&
          !io.env.FLIGHTASSISTANT_API_KEY &&
          !io.env.FLIGHTINTELLIGENCE_API_KEY
      );

      if (!apiKey) {
        const creds = await runBrowserLogin({
          appUrl: parsed.appUrl,
          apiUrl: parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL,
          env: io.env,
          stdout: io.stdout,
        });
        apiKey = creds.apiKey;
        storedOnDisk = true;
        io.stdout(
          `Authenticated${creds.email ? ` as ${creds.email}` : ""} (${maskApiKey(apiKey)}).\n\n`
        );
      } else {
        io.stdout(`Using existing API key (${maskApiKey(apiKey)}).\n\n`);
      }

      const customApiUrl =
        parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL ?? storedCreds?.apiUrl;
      const results = setupEditors({
        apiKey: storedOnDisk ? undefined : apiKey,
        apiUrl: customApiUrl,
      });
      const configured = results.filter((r) => r.status === "configured");

      if (configured.length === 0) {
        io.stdout("No supported AI editors were auto-detected on this machine.\n");
        io.stdout("For terminal or CI log analysis, install @flightassistant/cli:\n");
        io.stdout("  npm i -g @flightassistant/cli && fa analyze ~/logs/flight.ulg\n");
      } else {
        for (const r of configured) {
          io.stdout(`✓ Configured ${r.name}: ${r.configPath}\n`);
        }
        io.stdout("\nRestart your AI editor, then ask:\n");
        io.stdout('  "Analyze this flight log: ~/logs/flight.ulg"\n');
      }
      return 0;
    }

    if (parsed.command === "serve") {
      const apiKey = resolveApiKey(parsed, io.env);
      const client = new FlightIntelligenceClient({
        baseUrl: apiUrl,
        apiKey,
        fetchImpl: io.fetchImpl,
      });
      const server = createFlightIntelligenceMcpServer({
        client,
        includeLocalTools: true,
        version: PACKAGE_VERSION,
      });
      const transport = new StdioServerTransport();
      await server.connect(transport);
      return 0;
    }

    io.stderr(`Unknown command: ${parsed.command}\n\n${usageText()}`);
    return 2;
  } catch (err) {
    if (err instanceof ApiError) {
      io.stderr(`API error [${err.code}] (HTTP ${err.status}): ${err.message}\n`);
      return 1;
    }
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    if (realpathSync(arg1) === realpathSync(fileURLToPath(import.meta.url))) {
      return true;
    }
  } catch {
    // Fall back to basename check when symlink resolution fails
  }
  const base = basename(arg1);
  return base === "cli.js" || base === "cli.ts" || base === "flightassistant-mcp";
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
  }).then((code) => {
    // Do not exit immediately if running a long-lived server (serve / http) with code 0
    const cmd = process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "serve";
    if (code !== 0 || (cmd !== "serve" && cmd !== "http")) {
      process.exit(code);
    }
  });
}
