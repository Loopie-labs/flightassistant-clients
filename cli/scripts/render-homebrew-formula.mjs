#!/usr/bin/env node
/**
 * Render the Homebrew formula for @flightassistant/cli (`fa` / `flightassistant`).
 *
 * Usage:
 *   node cli/scripts/render-homebrew-formula.mjs \
 *     --version 1.0.0 \
 *     --url https://registry.npmjs.org/@flightassistant/cli/-/cli-1.0.0.tgz \
 *     --sha256 <hex> \
 *     [--out Formula/fa.rb]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${key}`);
    }
    if (key.includes("=")) {
      const idx = key.indexOf("=");
      args[key.slice(2, idx)] = key.slice(idx + 1);
    } else {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag ${key} requires a value.`);
      }
      args[key.slice(2)] = argv[++i];
    }
  }
  return args;
}

export function renderHomebrewFormula({ version, url, sha256 }) {
  if (!version || !/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(version)) {
    throw new Error(`Invalid or missing --version '${version ?? ""}'`);
  }
  if (!url || !/^https?:\/\//.test(url)) {
    throw new Error(`Invalid or missing --url '${url ?? ""}'`);
  }
  if (!sha256 || !/^[0-9a-f]{16,64}$/i.test(sha256)) {
    throw new Error(`Invalid or missing --sha256 '${sha256 ?? ""}'`);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const templatePath = path.resolve(here, "../packaging/homebrew/fa.rb.template");
  const template = fs.readFileSync(templatePath, "utf8");

  return template
    .replaceAll("__VERSION__", version)
    .replaceAll("__URL__", url)
    .replaceAll("__SHA256__", sha256.toLowerCase());
}

const isDirectRun =
  process.argv[1] &&
  path.basename(process.argv[1]) === "render-homebrew-formula.mjs";

if (isDirectRun) {
  const parsed = parseArgs(process.argv.slice(2));
  const rendered = renderHomebrewFormula({
    version: parsed.version,
    url: parsed.url,
    sha256: parsed.sha256,
  });
  if (parsed.out) {
    const outPath = path.resolve(parsed.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered, "utf8");
  } else {
    process.stdout.write(rendered);
  }
}
