import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isNewerSemver, maybeNotifyUpdate } from "../update-check.js";

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("packaging, Homebrew formula & update check", () => {
  it("depends only on the shared client and has valid binary entrypoints", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(cliRoot, "package.json"), "utf8")) as {
      name: string;
      dependencies?: Record<string, string>;
      bin?: Record<string, string>;
    };
    assert.equal(pkg.name, "@flightassistant/cli");
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ["@flightassistant/client"]);
    assert.equal(pkg.bin?.fa, "dist/cli.js");
    assert.equal(pkg.bin?.flightassistant, "dist/cli.js");
  });

  it("renders valid Homebrew formula from template", async () => {
    const scriptUrl = pathToFileURL(path.join(cliRoot, "scripts/render-homebrew-formula.mjs")).href;
    const mod = (await import(scriptUrl)) as {
      renderHomebrewFormula: (opts: { version: string; url: string; sha256: string }) => string;
    };

    const ruby = mod.renderHomebrewFormula({
      version: "1.0.0",
      url: "https://registry.npmjs.org/@flightassistant/cli/-/cli-1.0.0.tgz",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    assert.ok(ruby.includes("class Fa < Formula"));
    assert.ok(ruby.includes('version "1.0.0"'));
    assert.ok(ruby.includes('depends_on "node"'));
    assert.ok(ruby.includes("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"));
    assert.ok(!ruby.includes("__VERSION__"));
  });

  it("compares semver and caches update check quietly", async () => {
    assert.equal(isNewerSemver("1.1.0", "1.0.0"), true);
    assert.equal(isNewerSemver("1.0.1", "1.0.0"), true);
    assert.equal(isNewerSemver("1.0.0", "1.0.0"), false);
    assert.equal(isNewerSemver("0.9.0", "1.0.0"), false);

    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "fa-upd-"));
    try {
      let notices = "";
      let fetchCalls = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ version: "1.2.0" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await maybeNotifyUpdate({
        currentVersion: "1.0.0",
        env: { FLIGHTASSISTANT_CONFIG_DIR: cfgDir },
        stderr: (t) => { notices += t; },
        isTty: true,
        json: false,
        fetchImpl: fakeFetch,
      });
      assert.ok(notices.includes("1.0.0 → 1.2.0"));
      assert.equal(fetchCalls, 1);

      // Second call uses cache and does not fetch again
      await maybeNotifyUpdate({
        currentVersion: "1.0.0",
        env: { FLIGHTASSISTANT_CONFIG_DIR: cfgDir },
        stderr: () => {},
        isTty: true,
        json: false,
        fetchImpl: fakeFetch,
      });
      assert.equal(fetchCalls, 1);
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});
