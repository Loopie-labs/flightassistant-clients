/**
 * Local credential store (~/.flightassistant/config.json) for FlightAssistant CLI and MCP.
 * Allows `login`, `setup`, `analyze`, and MCP stdio servers to work without
 * manually exporting FLIGHTASSISTANT_API_KEY in every shell or editor config.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface StoredCredentials {
  apiKey: string;
  apiUrl?: string;
  appUrl?: string;
  email?: string;
  savedAt: string;
}

export function getCredentialsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.FLIGHTASSISTANT_CONFIG_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".flightassistant");
}

export function getCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getCredentialsDir(env), "config.json");
}

export function loadCredentials(env: NodeJS.ProcessEnv = process.env): StoredCredentials | null {
  const filePath = getCredentialsPath(env);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredCredentials>;
    if (!parsed || typeof parsed.apiKey !== "string" || !parsed.apiKey.trim()) {
      return null;
    }
    return {
      apiKey: parsed.apiKey.trim(),
      apiUrl: typeof parsed.apiUrl === "string" ? parsed.apiUrl : undefined,
      appUrl: typeof parsed.appUrl === "string" ? parsed.appUrl : undefined,
      email: typeof parsed.email === "string" ? parsed.email : undefined,
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveCredentials(
  creds: StoredCredentials,
  env: NodeJS.ProcessEnv = process.env
): string {
  const dir = getCredentialsDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = getCredentialsPath(env);
  fs.writeFileSync(filePath, JSON.stringify(creds, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod errors on platforms/filesystems that don't support POSIX modes
  }
  return filePath;
}

export function clearCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  const filePath = getCredentialsPath(env);
  try {
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 12) return `${trimmed.slice(0, 4)}...`;
  return `${trimmed.slice(0, 11)}...${trimmed.slice(-4)}`;
}
