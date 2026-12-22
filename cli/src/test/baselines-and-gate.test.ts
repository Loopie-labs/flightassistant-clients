import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  loadWaiversFile,
  promoteBaselineEntry,
  readBaselineRegistry,
  resolveBaselineTag,
  writeBaselineRegistry,
} from "../baselines.js";
import { parseCliArgs } from "../args.js";

describe("baseline pinning registry & waiver file helpers (#90)", () => {
  it("returns empty registry when file does not exist and promotes deterministically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-baselines-"));
    try {
      const file = join(dir, ".flightassistant", "baselines.json");
      const empty = await readBaselineRegistry(file);
      assert.equal(empty.schema_version, 1);
      assert.deepEqual(empty.baselines, {});

      await promoteBaselineEntry(file, {
        flight_id: "flt_1",
        tag: "main/x500",
        branch: "main",
        airframe: "x500",
        commit_sha: "abc1234",
        verdict: "pass",
        promoted_at: "2026-12-18T00:00:00Z",
      });
      await promoteBaselineEntry(file, {
        flight_id: "flt_2",
        tag: "main/vtol",
        branch: "main",
        airframe: "vtol",
        promoted_at: "2026-12-18T01:00:00Z",
      });

      const loaded = await readBaselineRegistry(file);
      assert.equal(resolveBaselineTag(loaded, "main/x500")?.flight_id, "flt_1");
      assert.equal(resolveBaselineTag(loaded, "main/vtol")?.flight_id, "flt_2");
      assert.equal(resolveBaselineTag(loaded, "missing/tag"), undefined);

      // Overwrite preserves other tags
      await promoteBaselineEntry(file, {
        flight_id: "flt_3",
        tag: "main/x500",
        promoted_at: "2026-12-18T02:00:00Z",
      });
      const updated = await readBaselineRegistry(file);
      assert.equal(resolveBaselineTag(updated, "main/x500")?.flight_id, "flt_3");
      assert.equal(resolveBaselineTag(updated, "main/vtol")?.flight_id, "flt_2");

      // Invalid format raises clear error
      await writeFile(file, '{"bad": true}', "utf8");
      await assert.rejects(() => readBaselineRegistry(file), /Invalid baseline registry format/);

      await writeBaselineRegistry(file, updated);
      assert.equal(resolveBaselineTag(await readBaselineRegistry(file), "main/x500")?.flight_id, "flt_3");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loads waivers JSON arrays and objects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-waivers-"));
    try {
      const file = join(dir, "waivers.json");
      await writeFile(
        file,
        JSON.stringify({
          waivers: [
            "estimator.mag_innovation_disturbance;expires=2027-03-01;issue=#90",
            { pattern: "vib.*", expires: "2027-01-15", issue: "#42", reason: "sitl-rig" },
          ],
        }),
        "utf8"
      );
      const list = await loadWaiversFile(file);
      assert.deepEqual(list, [
        "estimator.mag_innovation_disturbance;expires=2027-03-01;issue=#90",
        "vib.*;expires=2027-01-15;issue=#42;reason=sitl-rig",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses --baseline-file, --promote-baseline, and --waivers-file CLI flags", () => {
    const parsed = parseCliArgs([
      "analyze",
      "flight.ulg",
      "--compare-with",
      "tag:main/x500",
      "--baseline-file",
      "ci/baselines.json",
      "--promote-baseline",
      "main/x500",
      "--waivers-file",
      "ci/waivers.json",
    ]);
    assert.equal(parsed.compareWith, "tag:main/x500");
    assert.equal(parsed.baselineFile, "ci/baselines.json");
    assert.equal(parsed.promoteBaseline, "main/x500");
    assert.equal(parsed.waiversFile, "ci/waivers.json");
  });
});
