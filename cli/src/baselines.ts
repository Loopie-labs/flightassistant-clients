/**
 * Branch/airframe baseline pinning registry for closed-loop SITL/HIL CI gating.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const DEFAULT_BASELINE_FILE = ".flightassistant/baselines.json";

export interface PinnedBaseline {
  flight_id: string;
  tag: string;
  branch?: string;
  airframe?: string;
  commit_sha?: string;
  verdict?: string;
  promoted_at: string;
}

export interface BaselineRegistry {
  schema_version: 1;
  baselines: Record<string, PinnedBaseline>;
}

export function emptyBaselineRegistry(): BaselineRegistry {
  return { schema_version: 1, baselines: {} };
}

export async function readBaselineRegistry(filePath: string = DEFAULT_BASELINE_FILE): Promise<BaselineRegistry> {
  const fullPath = resolve(filePath);
  let raw: string;
  try {
    raw = await readFile(fullPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return emptyBaselineRegistry();
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<BaselineRegistry>;
  if (!parsed || typeof parsed !== "object" || !parsed.baselines || typeof parsed.baselines !== "object") {
    throw new Error(`Invalid baseline registry format in ${fullPath}. Expected { schema_version: 1, baselines: { ... } }.`);
  }
  return {
    schema_version: 1,
    baselines: parsed.baselines as Record<string, PinnedBaseline>,
  };
}

export async function writeBaselineRegistry(
  filePath: string,
  registry: BaselineRegistry
): Promise<void> {
  const fullPath = resolve(filePath);
  await mkdir(dirname(fullPath), { recursive: true });
  const sorted: Record<string, PinnedBaseline> = {};
  for (const key of Object.keys(registry.baselines).sort()) {
    sorted[key] = registry.baselines[key];
  }
  const normalized: BaselineRegistry = {
    schema_version: 1,
    baselines: sorted,
  };
  await writeFile(fullPath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
}

export function resolveBaselineTag(
  registry: BaselineRegistry,
  tag: string
): PinnedBaseline | undefined {
  const cleaned = tag.trim();
  return cleaned ? registry.baselines[cleaned] : undefined;
}

export async function promoteBaselineEntry(
  filePath: string,
  entry: PinnedBaseline
): Promise<BaselineRegistry> {
  const registry = await readBaselineRegistry(filePath);
  registry.baselines[entry.tag.trim()] = entry;
  await writeBaselineRegistry(filePath, registry);
  return registry;
}

export async function loadWaiversFile(filePath: string): Promise<string[]> {
  const fullPath = resolve(filePath);
  const raw = await readFile(fullPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { waivers?: unknown }).waivers)
      ? (parsed as { waivers: unknown[] }).waivers
      : null;
  if (!entries) {
    throw new Error(`Invalid waivers file ${fullPath}: expected a JSON array or { "waivers": [...] }.`);
  }
  const out: string[] = [];
  for (const item of entries) {
    if (typeof item === "string") {
      if (item.trim()) out.push(item.trim());
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const pat = typeof obj.pattern === "string" ? obj.pattern.trim() : "";
      if (!pat) continue;
      const parts = [pat];
      if (typeof obj.expires === "string" && obj.expires.trim()) parts.push(`expires=${obj.expires.trim()}`);
      if (typeof obj.issue === "string" && obj.issue.trim()) parts.push(`issue=${obj.issue.trim()}`);
      if (typeof obj.reason === "string" && obj.reason.trim()) parts.push(`reason=${obj.reason.trim()}`);
      out.push(parts.join(";"));
    }
  }
  return out;
}
