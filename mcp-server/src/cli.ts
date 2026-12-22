#!/usr/bin/env node
/**
 * Starts the local MCP server, sets up editors and manages the saved API key.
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
import {
  ApiError,
  clearCredentials,
  FlightAssistantClient,
  getCredentialsPath,
  loadCredentials,
  maskApiKey,
  runBrowserLogin,
} from "@flightassistant/client";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBridge, DEFAULT_API_URL, hostedTransport, resolveMcpUrl } from "./bridge.js";
import { setupEditors } from "./setup.js";
import { PACKAGE_VERSION } from "./version.js";

const RETRY_LOGIN = "npx @flightassistant/mcp login";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
}

interface ParsedArgs {
  command: string;
  positional: string[];
  apiKey?: string;
  apiUrl?: string;
  mcpUrl?: string;
  appUrl?: string;
  help: boolean;
  version: boolean;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  let apiKey: string | undefined;
  let apiUrl: string | undefined;
  let mcpUrl: string | undefined;
  let appUrl: string | undefined;
  let help = false;
  let version = false;

  const stringFlags: Record<string, (val: string) => void> = {
    "--api-key": (v) => { apiKey = v; },
    "--api-url": (v) => { apiUrl = v; },
    "--mcp-url": (v) => { mcpUrl = v; },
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
    mcpUrl,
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
  --mcp-url <url>     Hosted MCP URL (or set FLIGHTASSISTANT_MCP_URL; follows --api-url by default)
  --app-url <url>     Web app URL for browser login (default: https://flightassistant.app)
  -v, --version       Print version
  -h, --help          Show this help

Looking for the developer CLI (analyze, report, flights)?
  npm i -g @flightassistant/cli
  fa --help
`;
}

function resolveApiKey(parsed: ParsedArgs, env: NodeJS.ProcessEnv): string {
  const fromFlagOrEnv = parsed.apiKey ?? env.FLIGHTASSISTANT_API_KEY ?? "";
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
    storedCreds?.apiUrl ??
    DEFAULT_API_URL;

  try {
    if (parsed.command === "login") {
      const creds = await runBrowserLogin({
        appUrl: parsed.appUrl,
        apiUrl: parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL,
        env: io.env,
        stdout: io.stdout,
        retryCommand: RETRY_LOGIN,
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
        storedCreds?.apiKey;
      let storedOnDisk = Boolean(
        storedCreds?.apiKey &&
          !parsed.apiKey &&
          !io.env.FLIGHTASSISTANT_API_KEY
      );

      if (!apiKey) {
        const creds = await runBrowserLogin({
          appUrl: parsed.appUrl,
          apiUrl: parsed.apiUrl ?? io.env.FLIGHTASSISTANT_API_URL,
          env: io.env,
          stdout: io.stdout,
          retryCommand: RETRY_LOGIN,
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
      const mcpUrl = resolveMcpUrl(apiUrl, parsed.mcpUrl ?? io.env.FLIGHTASSISTANT_MCP_URL);
      const api = new FlightAssistantClient({ baseUrl: apiUrl, apiKey, userAgent: `flightassistant-mcp/${PACKAGE_VERSION}` });
      let server;
      try {
        server = await createBridge({ api, remote: hostedTransport(mcpUrl, apiKey) });
      } catch (err) {
        const unauthorized = (err as { code?: unknown }).code === 401;
        io.stderr(
          unauthorized
            ? `${mcpUrl} did not accept the API key. Run \`npx @flightassistant/mcp setup\` again.\n`
            : `Could not connect to ${mcpUrl}: ${err instanceof Error ? err.message : String(err)}\n`
        );
        return 1;
      }
      await server.connect(new StdioServerTransport());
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
    // Not process.exit(): a server that started keeps running.
    process.exitCode = code;
  });
}
