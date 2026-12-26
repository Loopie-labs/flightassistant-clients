import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FlightReport } from "@flightassistant/client";
import { parseCliArgs } from "../args.js";
import {
  evaluateFailOn,
  evaluateGate,
  filterReport,
  matchesIgnorePattern,
  normalizeSeverity,
  parseAspectFilter,
  parseFailIf,
  parseIgnorePatterns,
  parseIgnoreWaivers,
  parseMinSeverity,
  parseSectionFilter,
  parseSeverityFilter,
  severityRank,
  sortFindingsWorstFirst,
} from "../report-filter.js";
import {
  formatFindingsOnly,
  formatHumanReport,
  formatMarkdownReport,
} from "../report-format.js";
import { formatCompareHuman, formatCompareMarkdown } from "../forensics.js";
import { createStyler } from "../ansi.js";

function makeLargeReport(): FlightReport {
  const findings = [
    {
      id: "crash.log_ended_armed_airborne",
      title: "Log ended while armed and airborne",
      severity: "critical",
      aspect: "crash",
      t_start_s: 95.4,
      detail: "Vehicle was still armed and climbing when logging stopped.",
      evidence: { topic: "vehicle_status_0", field: "arming_state", value: 2 },
    },
    {
      id: "estimator.ekf_hagl_fail",
      title: "EKF2 height-above-ground fault",
      severity: "high",
      aspect: "estimator",
      t_start_s: 40.2,
      detail: "Height innovation exceeded threshold.",
    },
    {
      id: "navigation.inflight_failsafe",
      title: "In-flight failsafe triggered",
      severity: "high",
      aspect: "navigation",
      t_start_s: 37.5,
      detail: "Entered Descend failsafe.",
    },
    {
      id: "vibration.high_accel_z",
      title: "Elevated Z-axis vibration",
      severity: "medium",
      aspect: "vibration",
      t_start_s: 22.0,
      detail: "RMS vibration reached 28 m/s^2.",
    },
    {
      id: "electrical.battery_sag",
      title: "Voltage sag under climb",
      severity: "medium",
      aspect: "electrical",
      t_start_s: 30.0,
      detail: "Cell voltage dipped to 3.45V.",
    },
    {
      id: "propulsion.motor_asymmetry",
      title: "Motor 2 higher average output",
      severity: "warning",
      aspect: "propulsion",
      t_start_s: 15.0,
      detail: "Motor 2 averaged 8% above mean.",
    },
    ...Array.from({ length: 9 }, (_, i) => ({
      id: `control.minor_${i + 1}`,
      title: `Minor control tracking deviation #${i + 1}`,
      severity: "low",
      aspect: "control",
      t_start_s: 50 + i,
      detail: `Small tracking delta ${i + 1}`,
    })),
  ];

  return {
    flight_id: "flt-large-1",
    generated_at: "2026-12-08T00:00:00Z",
    verdict: "finding",
    summary: {
      headline: "Expert analysis found 15 supported findings across 5 subsystems.",
      duration_s: 96.0,
      vehicle_type: "Multicopter",
      airframe: "Holybro X500",
    },
    findings,
    observations: [
      {
        id: "estimator.ekf_pos_reset",
        title: "Routine EKF position reset",
        severity: "info",
        aspect: "estimator",
        t_start_s: 5.1,
        detail: "Normal initial GPS lock reset.",
      },
    ],
    recommended_actions: [
      "Inspect IMU mounts and propeller balance.",
      "Check battery internal resistance.",
      "Review failsafe action parameters.",
      "Verify EKF2 RNG aid configuration.",
      "Inspect motor 2 ESC connections.",
      "Re-run hover test after adjustments.",
    ],
    coverage: {
      complete: false,
      evaluated: ["crash", "estimator", "navigation", "vibration", "electrical", "control"],
      not_logged: ["esc_status"],
      incomplete: ["airspeed"],
      not_applicable: ["fixed_wing"],
    },
    limitations: ["ESC telemetry not logged; motor current unverified."],
    boundary: {
      tier: 2,
      stack_profile: "px4_xrce_dds+nav2",
      verdict: {
        origin: "autonomy_side",
        confidence: "high",
        tier: 2,
        first_divergence_t_s: 36.2,
        evidence: ["offboard.stream_gap"],
        contributing: [],
        ruled_out: ["px4_vehicle"],
        not_evaluated: ["vio_latency"],
        rosout_context: [{ t_s: 36.1, node: "controller_server", message: "Control loop missed deadline" }],
      },
      findings: [
        {
          id: "offboard.stream_gap",
          analyzer: "offboard_setpoint_health",
          severity: "high",
          t_start_s: 36.2,
          summary: "Offboard setpoint stream stalled for 620 ms",
          tier: 2,
        },
        {
          id: "tracking.lag",
          analyzer: "setpoint_tracking",
          severity: "low",
          t_start_s: 12.0,
          summary: "Minor setpoint lag during initial ascent",
          tier: 2,
        },
      ],
    },
  };
}

describe("severity ranking, filtering & fail-on", () => {
  it("normalizes and ranks severities identically to web UI", () => {
    assert.equal(severityRank("critical"), 4);
    assert.equal(severityRank("high"), 3);
    assert.equal(severityRank("medium"), 2);
    assert.equal(severityRank("low"), 1);
    assert.equal(severityRank("warning"), 1);
    assert.equal(severityRank("info"), 0);

    assert.equal(normalizeSeverity("warning"), "low");
    assert.equal(normalizeSeverity("CRITICAL"), "critical");
  });

  it("sorts findings worst-first, then earliest timestamp", () => {
    const report = makeLargeReport();
    const sorted = sortFindingsWorstFirst(report.findings);
    assert.equal(sorted[0].severity, "critical");
    assert.equal(sorted[1].id, "navigation.inflight_failsafe"); // high at 37.5s before high at 40.2s
    assert.equal(sorted[2].id, "estimator.ekf_hagl_fail");
  });

  it("supports --severity high (exact with hidden critical warning) vs high+ vs --min-severity", () => {
    const report = makeLargeReport();

    const exactHigh = parseSeverityFilter("high");
    assert.equal(exactHigh.exactHighWithoutCritical, true);
    const resExact = filterReport(report, exactHigh);
    assert.equal(resExact.filteredFindings.length, 2);
    assert.equal(resExact.hiddenCriticalCount, 1);

    const highPlus = parseSeverityFilter("high+");
    assert.equal(highPlus.exactHighWithoutCritical, false);
    const resPlus = filterReport(report, highPlus);
    assert.equal(resPlus.filteredFindings.length, 3);
    assert.equal(resPlus.hiddenCriticalCount, 0);

    const minMed = filterReport(report, { minSeverityRank: parseMinSeverity("medium") });
    assert.equal(minMed.filteredFindings.length, 5);

    const allSpec = parseSeverityFilter("all");
    const resAll = filterReport(report, allSpec);
    assert.equal(resAll.filteredFindings.length, 15);
  });

  it("filters across both regular and boundary findings by --aspect", () => {
    const report = makeLargeReport();
    const est = filterReport(report, { aspects: parseAspectFilter("estimator,offboard") });
    assert.equal(est.filteredFindings.length, 1);
    assert.equal(est.filteredFindings[0].id, "estimator.ekf_hagl_fail");
    assert.equal(est.filteredBoundaryFindings.length, 1);
    assert.equal(est.filteredBoundaryFindings[0].id, "offboard.stream_gap");
  });

  it("evaluates --fail-on across both main and boundary findings", () => {
    const report = makeLargeReport();
    assert.equal(evaluateFailOn(report, "critical").failed, true);
    assert.equal(evaluateFailOn(report, "high").matchingFindings.length, 4); // 1 critical + 2 high + 1 boundary high
    assert.equal(evaluateFailOn(report, "none").failed, false);

    const boundaryOnlyHigh: FlightReport = {
      ...makeLargeReport(),
      findings: [{ title: "Minor note", severity: "low", detail: "ok" }],
    };
    assert.equal(evaluateFailOn(boundaryOnlyHigh, "high").failed, true);
    assert.equal(evaluateFailOn(boundaryOnlyHigh, "critical").failed, false);
  });
});

describe("report formatting modes", () => {
  it("caps default human output at 10 findings with refine hint, and respects --all and --limit", () => {
    const report = makeLargeReport();
    const def = formatHumanReport(report, { color: false });
    assert.ok(def.includes("[CRITICAL]"));
    assert.ok(def.includes("15 total (1 critical · 2 high · 2 medium · 10 low)"));
    assert.ok(def.includes("... and 5 more finding(s)"));
    // Generic headline should be suppressed like on web
    assert.ok(!def.includes("Expert analysis found 15 supported findings"));

    const all = formatHumanReport(report, { color: false, showAll: true });
    assert.ok(!all.includes("more finding(s)"));
    assert.ok(all.includes("Minor control tracking deviation #9"));

    const lim = formatHumanReport(report, { color: false, filterOptions: { limit: 3 } });
    assert.ok(lim.includes("showing 3 matching"));
    assert.ok(!lim.includes("Elevated Z-axis vibration"));
  });

  it("warns when --severity high hides critical findings", () => {
    const report = makeLargeReport();
    const parsed = parseCliArgs(["report", "flt-large-1", "--severity", "high"]);
    const out = formatHumanReport(report, { color: false, filterOptions: parsed.filterOptions });
    assert.ok(out.includes("1 critical finding(s) hidden by --severity high"));
    assert.ok(out.includes("EKF2 height-above-ground fault"));
    assert.ok(!out.includes("Log ended while armed and airborne"));
  });

  it("supports --summary, --full, --section, --md, and findings-only formatting", () => {
    const report = makeLargeReport();

    const summary = formatHumanReport(report, { mode: "summary", color: false });
    assert.ok(summary.includes("... and 12 more finding(s)"));
    assert.ok(!summary.includes("Recommended actions:"));

    const full = formatHumanReport(report, { mode: "full", color: false });
    assert.ok(full.includes("id=crash.log_ended_armed_airborne"));
    assert.ok(full.includes("Observations (1):"));
    assert.ok(full.includes("Limitations (1):"));
    assert.ok(full.includes("Companion /rosout markers (1):"));
    assert.ok(full.includes("evidence:"));

    const secOnly = formatHumanReport(report, {
      sections: parseSectionFilter("coverage"),
      color: false,
    });
    assert.ok(secOnly.includes("Coverage gaps"));
    assert.ok(!secOnly.includes("FlightAssistant Report"));

    const md = formatMarkdownReport(report, {
      filterOptions: { minSeverityRank: parseMinSeverity("high") },
    });
    assert.ok(md.includes("# FlightAssistant Report"));
    assert.ok(md.includes("| Severity | Time | Aspect | Finding |"));
    assert.ok(!md.includes("Elevated Z-axis vibration"));

    const fOnly = formatFindingsOnly(report, {
      format: "json",
      filterOptions: { minSeverityRank: parseMinSeverity("high"), limit: 2 },
    });
    const parsedJson = JSON.parse(fOnly);
    assert.equal(parsedJson.findings.length, 2);
    assert.equal(parsedJson.total_findings, 15);
  });

  it("names a chain step once, with the capability only when the id has no area", () => {
    const report: FlightReport = {
      ...makeLargeReport(),
      synthesis: {
        causal_chains: [
          {
            summary: "Estimator degradation preceded a failsafe",
            steps: [
              { capability: "estimator", id: "estimator.mag_innovation_disturbance" },
              { capability: "sensor_health", id: "sensor.accel_clipping" },
              { capability: "crash", id: "no_area" },
            ],
          },
        ],
      },
    };
    const chain = "(estimator.mag_innovation_disturbance -> sensor.accel_clipping -> crash.no_area)";
    assert.ok(formatHumanReport(report, { color: false }).includes(chain));
    assert.ok(formatMarkdownReport(report).includes(chain));
  });

  it("counts info and low items in a comparison apart from findings", () => {
    const row = (id: string, severity: string) => ({ id, title: id, severity, severity_a: severity, severity_b: severity });
    const result = {
      flight_id_a: "a",
      flight_id_b: "b",
      findings_diff: {
        resolved_in_b: [row("fixed.note", "low")],
        new_in_b: [row("new.high", "high"), row("new.note", "info")],
        persistent_in_both: [row("both.info", "info"), row("both.info2", "info"), { ...row("both.worse", "medium"), severity_a: "info" }],
      },
    };
    const md = formatCompareMarkdown(result);
    assert.ok(md.includes("**Findings:** 0 fixed in B, 1 new in B, 1 in both"));
    assert.ok(md.includes("**Notes** (info and low): 1 fixed in B, 1 new in B, 2 in both"));
    assert.ok(md.includes("| In both | `INFO` | both.info |"), "notes stay in the table");
    const human = formatCompareHuman(result, createStyler(false));
    assert.ok(human.includes("Findings: 0 fixed in B, 1 new in B, 1 in both"));
    assert.ok(human.includes("Notes (info and low): 1 fixed in B, 1 new in B, 2 in both"));

    const none = formatCompareMarkdown({ findings_diff: { persistent_in_both: [] } });
    assert.ok(none.includes("**Findings:** 0 fixed in B, 0 new in B, 0 in both"));
    assert.ok(!none.includes("**Notes**"));
  });

  it("shows what flight B could not test apart from what it fixed", () => {
    const reason = "The later flight cannot show this: it was not logged.";
    const row = (id: string, severity: string) => ({ id, title: id, severity, reason });
    const result = { findings_diff: { not_tested_in_b: [row("vibration.sustained", "medium"), row("offboard.exit_cause", "info")] } };

    const md = formatCompareMarkdown(result);
    assert.ok(md.includes("**Findings:** 0 fixed in B, 0 new in B, 0 in both"), "not tested is not fixed");
    assert.ok(md.includes("**Not tested in B** (not counted as fixed): 1 finding, 1 note"));
    assert.ok(md.includes(`| Not tested in B | \`MEDIUM\` | vibration.sustained<br>${reason} |`));

    const human = formatCompareHuman(result, createStyler(false));
    assert.ok(human.includes("Not tested in B (not counted as fixed): 1 finding, 1 note"));
    assert.ok(human.includes(`[NOT TESTED] vibration.sustained (${reason})`));

    assert.ok(!formatCompareMarkdown({ findings_diff: {} }).includes("Not tested"));
  });

  it("renders cross-subsystem synthesis causal chains and hypotheses in human, markdown, and --section synthesis", () => {
    const withSyn: FlightReport = {
      ...makeLargeReport(),
      synthesis: {
        causal_chains: [
          {
            chain_id: "chain_1",
            pattern: "propulsion_to_incident",
            summary: "Propulsion or control-allocation loss preceded failsafe or crash signature",
            start_t_rel_s: 19.2,
            steps: [
              { capability: "propulsion", id: "critical_low_thrust_margin", t_rel_s: 19.2 },
              { capability: "crash", id: "explicit_px4_failure_trigger", t_rel_s: 19.7 },
            ],
          },
        ],
        hypotheses: [
          {
            id: "propulsion_authority_loss",
            title: "Native propulsion/ESC failure reducing thrust or torque authority",
            confidence: "high",
            recommended_verification: ["Inspect the affected motor/ESC/propeller assembly."],
          },
        ],
      },
    };
    const human = formatHumanReport(withSyn, { color: false });
    assert.ok(human.includes("Cross-Subsystem Synthesis:"));
    assert.ok(human.includes("T+19.2s"));
    assert.ok(human.includes("[HIGH] Native propulsion/ESC failure"));
    assert.ok(human.includes("verify: Inspect the affected motor/ESC/propeller assembly."));

    const md = formatMarkdownReport(withSyn);
    assert.ok(md.includes("## Cross-Subsystem Synthesis"));
    assert.ok(md.includes("**[HIGH]** Native propulsion/ESC failure"));

    const synOnly = formatHumanReport(withSyn, {
      sections: parseSectionFilter("synthesis"),
      color: false,
    });
    assert.ok(synOnly.includes("Cross-Subsystem Synthesis:"));
    assert.ok(!synOnly.includes("FlightAssistant Report"));
  });

  it("evaluates compound --fail-if, --ignore globs, and --fail-on-not-evaluated CI gates", () => {
    const report: FlightReport = {
      ...makeLargeReport(),
      flight_id: "flt-gate",
      verdict: "finding",
      findings: [
        { id: "vib.z_excess", severity: "high", title: "Elevated Z-axis vibration", t_start_s: 12.0, detail: "Z RMS 4.2 m/s^2" },
        { id: "ekf.innov", severity: "medium", title: "Velocity innovation spike", t_start_s: 20.5, detail: "XY innovation peak" },
      ],
      boundary: {
        tier: 1,
        verdict: {
          origin: "autonomy_side",
          confidence: "high",
          tier: 1,
          evidence: ["boundary.offboard_gap"],
          contributing: [],
          ruled_out: [],
          not_evaluated: [],
        },
        findings: [
          {
            id: "boundary.offboard_gap",
            analyzer: "offboard",
            tier: 1,
            severity: "high",
            summary: "Offboard stream stalled",
            t_start_s: 31.2,
          },
        ],
      },
      coverage: { complete: false, evaluated: [], not_applicable: [], not_logged: ["battery_status"], incomplete: [] },
    };

    const parsedRules = parseFailIf("critical>=1, high>=2");
    assert.equal(parsedRules.length, 2);
    assert.throws(() => parseFailIf("fatal>=1"), /Invalid --fail-if/);

    // Without ignore: 2 high findings (1 main + 1 boundary) -> fails high>=2
    const ev1 = evaluateGate(report, { failIf: "high>=2" });
    assert.equal(ev1.failed, true);
    assert.equal(ev1.verdict, "fail");
    assert.equal(ev1.finding_counts.high, 2);
    assert.equal(ev1.annotations.length, 2);

    // Ignore vib.* via glob -> only 1 high remains -> passes high>=2
    const ignores = parseIgnorePatterns("vib.*, *innovation*");
    assert.equal(matchesIgnorePattern({ id: "vib.z_excess", title: "" }, ignores), true);
    const ev2 = evaluateGate(report, { failIf: "critical>=1, high>=2", ignore: ignores });
    assert.equal(ev2.failed, false);
    assert.equal(ev2.finding_counts.high, 1);
    assert.equal(ev2.finding_counts.medium, 0);
    assert.equal(ev2.ignored_findings.length, 2);

    // --fail-on-not-evaluated catches coverage gap
    const ev3 = evaluateGate(report, { ignore: ignores, failOnNotEvaluated: true });
    assert.equal(ev3.failed, true);
    assert.deepEqual(ev3.not_evaluated, ["battery_status"]);
    assert.ok(ev3.failure_reasons[0].includes("battery_status"));
  });

  it("supports expiring --ignore waivers with linked issues and warnings", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const parsed = parseIgnoreWaivers(
      [
        "vib.*;expires=2026-12-01;issue=#42;reason=bench-rig",
        "ekf.innov@expires=2026-12-25@issue=#99",
        "control.*@expires=2027-06-01",
      ],
      now
    );
    assert.equal(parsed[0].expired, true);
    assert.equal(parsed[0].issue, "#42");
    assert.equal(parsed[0].reason, "bench-rig");
    assert.equal(parsed[1].expired, false);
    assert.equal(parsed[1].days_until_expiry, 7);
    assert.equal(parsed[2].expired, false);
    assert.throws(() => parseIgnoreWaivers(["vib.*;expires=2026-02-30"], now), /Invalid calendar date/);

    const report: FlightReport = {
      ...makeLargeReport(),
      flight_id: "flt-waiver",
      verdict: "finding",
      boundary: undefined,
      findings: [
        { id: "vib.z_excess", severity: "high", title: "Elevated Z vibration", t_start_s: 12.0, detail: "" },
        { id: "ekf.innov", severity: "medium", title: "Velocity innovation spike", t_start_s: 20.5, detail: "" },
      ],
    };

    const ev = evaluateGate(report, {
      failIf: "high>=1",
      ignore: [
        "vib.*;expires=2026-12-01;issue=#42;reason=bench-rig",
        "ekf.innov;expires=2026-12-25;issue=#99",
      ],
      now,
    });
    // Expired waiver does NOT suppress vib.z_excess -> gate fails!
    assert.equal(ev.failed, true);
    assert.equal(ev.finding_counts.high, 1);
    assert.equal(ev.expired_waivers.length, 1);
    assert.equal(ev.expired_waivers[0].pattern, "vib.*");
    // Expiring-soon waiver DOES suppress ekf.innov, with warning
    assert.equal(ev.finding_counts.medium, 0);
    assert.equal(ev.ignored_findings.length, 1);
    assert.equal(ev.ignored_findings[0].waiver?.issue, "#99");
    assert.equal(ev.waiver_warnings.length, 2);
    assert.ok(ev.waiver_warnings[0].includes("expired on 2026-12-01"));
    assert.ok(ev.waiver_warnings[1].includes("expires in 7 days"));

    const md = formatMarkdownReport(report, { evaluation: ev });
    assert.ok(md.includes("⚠️ Waiver 'vib.*' expired on 2026-12-01 (#42)"));
    assert.ok(md.includes("expires 2026-12-25, issue #99"));
  });
});
