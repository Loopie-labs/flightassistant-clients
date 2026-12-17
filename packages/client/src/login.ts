/**
 * Browser-based loopback OAuth-style login for FlightAssistant clients.
 * Spins up an ephemeral 127.0.0.1 HTTP callback server, opens /auth/cli in the
 * user's browser, verifies CSRF `state`, and saves the minted `fi_...` key.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import { saveCredentials, type StoredCredentials } from "./credentials.js";

export const DEFAULT_APP_URL = "https://flightassistant.app";

export function openBrowserUrl(url: string): void {
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else if (platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {
    // Non-fatal: the CLI always prints the URL so the user can open it manually.
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderCallbackHtml(title: string, body: string, isError = false): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)} — FlightAssistant</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; background: #0a0a0a; color: #fafafa; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 420px; border: 1px solid #262626; border-radius: 10px; padding: 28px; background: #111; }
    h1 { font-size: 18px; margin: 0 0 8px; color: ${isError ? "#f87171" : "#34d399"}; }
    p { font-size: 14px; color: #a3a3a3; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(body)}</p>
  </div>
</body>
</html>`;
}

export interface BrowserLoginOptions {
  appUrl?: string;
  apiUrl?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  openBrowser?: (url: string) => void;
  retryCommand?: string;
}

export async function runBrowserLogin(
  options: BrowserLoginOptions = {}
): Promise<StoredCredentials> {
  const env = options.env ?? process.env;
  const appUrl = (
    options.appUrl ??
    env.FLIGHTASSISTANT_APP_URL ??
    DEFAULT_APP_URL
  ).replace(/\/+$/, "");
  const apiUrl = options.apiUrl ?? env.FLIGHTASSISTANT_API_URL;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const stdout = options.stdout ?? ((t) => process.stdout.write(t));
  const openFn = options.openBrowser ?? openBrowserUrl;
  const retryCommand = options.retryCommand ?? "fa login";

  const expectedState = crypto.randomBytes(16).toString("hex");

  return await new Promise<StoredCredentials>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (err: Error | null, creds?: StoredCredentials) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else if (creds) resolve(creds);
    };

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }

      const state = reqUrl.searchParams.get("state") ?? "";
      const apiKey = (reqUrl.searchParams.get("api_key") ?? "").trim();
      const email = reqUrl.searchParams.get("email")?.trim() || undefined;

      if (state !== expectedState) {
        const html = renderCallbackHtml(
          "Authorization failed",
          `State mismatch. Please close this tab and run \`${retryCommand}\` again.`,
          true
        );
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        finish(new Error("CLI login failed: state mismatch."));
        return;
      }

      if (!apiKey.startsWith("fi_")) {
        const html = renderCallbackHtml(
          "Authorization failed",
          "No valid API key was returned. Please try again.",
          true
        );
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        finish(new Error("CLI login failed: missing or invalid API key."));
        return;
      }

      const creds: StoredCredentials = {
        apiKey,
        ...(apiUrl ? { apiUrl } : {}),
        appUrl,
        ...(email ? { email } : {}),
        savedAt: new Date().toISOString(),
      };
      saveCredentials(creds, env);

      const html = renderCallbackHtml(
        "Connected to FlightAssistant",
        "You can close this tab and return to your terminal."
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      finish(null, creds);
    });

    server.on("error", (err) => finish(err));

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        finish(new Error("Failed to bind local login callback server."));
        return;
      }
      const callbackUrl = `http://127.0.0.1:${address.port}/callback`;
      const authUrl = `${appUrl}/auth/cli?callback=${encodeURIComponent(callbackUrl)}&state=${encodeURIComponent(expectedState)}`;

      stdout(`Opening browser to authorize FlightAssistant...\n`);
      stdout(`If it does not open automatically, visit:\n  ${authUrl}\n\n`);
      openFn(authUrl);

      timer = setTimeout(() => {
        finish(new Error("Login timed out after 5 minutes. Please run again."));
      }, timeoutMs);
    });
  });
}
