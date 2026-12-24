#!/usr/bin/env node
/**
 * The whole effectiveness picture, in one run.
 *
 * Answers four different questions, because they fail independently:
 *
 *   1. RECALL      — when the user hits a known problem, does the lesson get
 *                    selected into the prompt at all?
 *   2. PRECISION   — does it stay out of unrelated work?
 *   3. DELIVERY    — once published, does it actually reach sessions?
 *   4. BEHAVIOUR   — does recurrence actually fall after delivery, against a
 *                    baseline that rules out the project simply going quiet?
 *
 * Each is measured here. Nothing is reported as "working" on the strength of a
 * different number: a lesson can be selected and still change nothing, and a
 * falling recurrence rate can be the project's trend rather than the lesson.
 *
 * Usage: node eval/run-all.mjs [--real]
 *
 * --real also runs eval/loop-sim-real.mjs: the whole loop with the real claude
 * CLI (complaint → reviewer → published lesson → recurrence injection → A/B
 * behaviour against a project with no .agent). It takes minutes and spends real
 * model calls, so it is opt-in; every other section is local data analysis.
 */

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname);
const withRealModel = process.argv.includes("--real");

async function run(name, file, args = []) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, file), ...args], {
      maxBuffer: 32 * 1024 * 1024
    });
    return { name, ok: true, output: stdout.trim() };
  } catch (error) {
    return { name, ok: false, output: String(error?.stderr ?? error?.message ?? error) };
  }
}

const sections = [];

// 1 + 2. Recall and precision, from the labelled corpus.
sections.push(await run("召回率 / 精确率", "recall-precision.mjs"));

// 3. Delivery: was the lesson ever actually emitted to a session?
sections.push(await run("投递覆盖", "delivery.mjs"));

// 4. Behaviour: recurrence before vs after delivery, per session, with the
// project-wide drift reported alongside so the two can be compared.
sections.push(await run("复发变化（14 天）", "session-recurrence.mjs", ["--days=14"]));
sections.push(await run("复发变化（30 天）", "session-recurrence.mjs", ["--days=30"]));
sections.push(await run("项目整体漂移（对照）", "project-drift.mjs"));
sections.push(await run("净效果（扣除项目趋势）", "net-effect.mjs"));

// 4b. Proactive injection: when the user complains again about a family that
// already has a lesson, was that lesson in front of the model BEFORE it made
// the mistake (or at least on the complaint turn)? This is the half of
// "did it work" that recurrence rates cannot answer: a lesson that never
// reached the model cannot have prevented anything.
sections.push(await run("投诉时是否已提前注入", "proactive-injection.mjs", ["--days=14"]));

// 5. Lifecycle: does demoting a contradicted family change a turn, in the right
// direction, and only where it should? Separate from the four above because it
// answers a narrower question — not "did recurrence fall" but "does the
// mechanism reach the ranking at all". This one exits non-zero on a failed
// assertion, so it is a regression guard rather than a report.
sections.push(await run("生命周期降权效果", "lifecycle-effect.mjs"));

// 6. End-to-end loop (deterministic, scripted reviewer): complaint → job →
// published lesson + rules block → recurrence turn → injected context, plus
// "nothing before publication", "same session next turn", and the negative
// case (unrelated prompt expands nothing). The only section that exercises the
// whole chain in one process.
sections.push(await run("端到端闭环（确定性，脚本化 reviewer）", "../test/loop-simulation.test.mjs"));

// 7. End-to-end loop with the REAL claude CLI (opt-in, minutes of model calls):
// complaint → real classifier → real reviewer → published lesson → recurrence
// injection → A/B behaviour against a copy with NO .agent. Only run with --real.
if (withRealModel) {
  sections.push(await run("真实模型闭环（含行为 A/B）", "loop-sim-real.mjs"));
}

let failed = 0;
for (const section of sections) {
  console.log(`\n${"█".repeat(68)}`);
  console.log(`█ ${section.name}`);
  console.log("█".repeat(68));
  if (!section.ok) {
    failed += 1;
    console.log(section.output);
    continue;
  }
  console.log(section.output);
}
if (failed) console.log(`\n${failed} 个度量失败`);
