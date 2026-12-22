/**
 * Non-blocking, 24h-cached CLI update check via npm registry.
 * Never writes to stdout (only stderr) and never fails a command.
 */

import fs from "node:fs";
import path from "node:path";
import { getCredentialsDir } from "@flightassistant/client";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const NPM_LATEST_URL = "https://registry.npmjs.org/@flightassistant/cli/latest";

interface UpdateCache {
  checkedAt: number;
  latestVersion: string;
}

export function isNewerSemver(latest: string, current: string): boolean {
  const parse = (v: string) => {
    const clean = v.trim().replace(/^v/i, "").split("-")[0];
    const parts = clean.split(".").map((n) => Number(n));
    if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
      return null;
    }
    return parts as [number, number, number];
  };
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

export interface UpdateCheckOptions {
  currentVersion: string;
  env?: NodeJS.ProcessEnv;
  stderr: (text: string) => void;
  isTty?: boolean;
  json?: boolean;
  fetchImpl?: typeof fetch;
}

export async function maybeNotifyUpdate(options: UpdateCheckOptions): Promise<void> {
  const env = options.env ?? process.env;
  if (
    options.json ||
    !options.isTty ||
    Boolean(env.CI) ||
    env.FLIGHTASSISTANT_NO_UPDATE_CHECK === "1" ||
    options.currentVersion === "0.0.0"
  ) {
    return;
  }

  try {
    const cacheDir = getCredentialsDir(env);
    const cacheFile = path.join(cacheDir, "cli-update-check.json");
    const now = Date.now();
    let latestVersion: string | null = null;

    if (fs.existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Partial<UpdateCache>;
        if (
          typeof cached.checkedAt === "number" &&
          typeof cached.latestVersion === "string" &&
          now - cached.checkedAt < CHECK_INTERVAL_MS
        ) {
          latestVersion = cached.latestVersion;
        }
      } catch {
        // Ignore corrupt cache file
      }
    }

    if (!latestVersion) {
      const fetchFn = options.fetchImpl ?? fetch;
      const res = await fetchFn(NPM_LATEST_URL, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { version?: string };
      if (typeof data?.version !== "string" || !data.version.trim()) return;
      latestVersion = data.version.trim();

      try {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          cacheFile,
          JSON.stringify({ checkedAt: now, latestVersion } satisfies UpdateCache) + "\n",
          { encoding: "utf8", mode: 0o600 }
        );
      } catch {
        // Non-fatal
      }
    }

    if (latestVersion && isNewerSemver(latestVersion, options.currentVersion)) {
      options.stderr(
        `\nUpdate available for @flightassistant/cli: ${options.currentVersion} → ${latestVersion}. Run: npm i -g @flightassistant/cli\n`
      );
    }
  } catch {
    // Update checks must never interfere with CLI execution.
  }
}
