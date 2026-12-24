import os from "node:os";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { doctor, install, pathsFor, uninstall } from "./index.mjs";
import { captureObservedSession, normalizeAssistantReferentEvent, normalizeHookEvent } from "./capture.mjs";
import { initializeControlStore, openControlStore, openControlStoreReadOnly } from "./control-store.mjs";
import { BlobKeyProvider, EncryptedBlobStore } from "./crypto-store.mjs";
import { detectFeedbackCandidate, feedbackSourceIdentity, isNeutralOperationPrompt } from "./feedback-signal.mjs";
import { launchDetachedDirectionReview, launchDetachedLLMClassifier, launchDetachedReviewer, recoverDueClassifiers, recoverDueReviewers } from "./reviewer-launcher.mjs";
import { hardCapFor, startProcessWatchdog } from "./process-watchdog.mjs";
import { buildDirectionContext, readTranscriptTail } from "./direction-review.mjs";
import { lessonGist, listLessons, summarizeGuard, summarizeReviews } from "./status-report.mjs";
import { resolveLanguage, padLabel, strings } from "./language.mjs";
import { runReviewJob } from "./reviewer-runner.mjs";
import { runLLMClassifier } from "./llm-classifier.mjs";
import { planRulesInjection, renderRulesIndex, REANCHOR_TURNS } from "./injection-ledger.mjs";
import { composeInjection, parseLayeredBlock, readsAsProblemOrObjection, selectL1Sections } from "./lesson-layers.mjs";
import { inspectMemoryIndex, renderMemoryDriftNotice, resolveMemoryDir } from "./memory-drift.mjs";
import { maybeUpdateRulesTier } from "./update-rules-tier.mjs";
import { resolveReviewerExecutable, runReviewerProvider } from "./reviewer-provider.mjs";
import { estimateGuidanceTokens, loadReflectionDocuments, selectReflections } from "./selector.mjs";
import { deriveReviewerFamilyId } from "./reviewer-result.mjs";
import { executeLegacyExport, inspectLegacyExport } from "./legacy-export.mjs";
import { executeGuardCli } from "./convergence-cli.mjs";
import { ConvergenceProbeContextStore } from "./convergence-probe-context.mjs";
import { runConvergenceProbeJob } from "./convergence-probe-runner.mjs";
import { ensureRepositoryLineage } from "./convergence-identity.mjs";
import { handleExecutionHook, resetExecutionMonitorForPrompt } from "./execution-hook.mjs";
import { resolveDesignPermit } from "./design-permit.mjs";
import { archiveReflections, selectArchivableReflections, DEFAULT_ARCHIVE_AFTER_DAYS } from "./reflection-archive.mjs";
import { summarizeReflectionEffectiveness } from "./reflection-effectiveness.mjs";
import { classifyProject } from "./reflection-lifecycle.mjs";
import { dreamOverReflections } from "./reflection-dream.mjs";
import { readReflectionCatalog } from "./reflection-document.mjs";
import { selectFamiliesToVerify, verifyFamily, weightForVerdict } from "./lesson-verify.mjs";
import { buildRulesBlock } from "./rules-writer.mjs";
import { buildDashboardSnapshot, firstHeadingTitle } from "./dashboard-data.mjs";
import { createDashboardServer } from "./dashboard-server.mjs";

const CLI_FILE = fileURLToPath(new URL("../bin/agent-feedback-loop.mjs", import.meta.url));
const EXECUTION_HOOK_EVENTS = new Set(["PreToolUse"]);
// Jobs one prompt-time recovery pass may spawn. The hook is synchronous, so this
// trades a little latency per turn for a backlog that actually drains.
const RECOVERY_BATCH = 4;

function optionValue(args, name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

function parseArgs(args) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    return { command: "help", options: { home: os.homedir(), dryRun: false, removeFiles: false, help: true } };
  }
  const command = args[0] || "help";
  const options = { home: os.homedir(), dryRun: false, removeFiles: false, live: false, args: [], cli: null };
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--home") {
      options.home = args[++i];
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--remove-files") {
      options.removeFiles = true;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--cli") {
      options.cli = args[++i];
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      options.args.push(arg);
    }
  }
  return { command, options };
}

function parseLegacyExportArgs(args) {
  let sourceDb = null;
  let outputDir = null;
  let dryRun = null;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--source-db" || argument === "--output-dir") {
      const value = args[index + 1];
      if (typeof value !== "string" || !value || value.startsWith("--")) {
        throw Object.assign(new Error("legacy_export_invalid_arguments"), { code: "legacy_export_invalid_arguments" });
      }
      if ((argument === "--source-db" && sourceDb !== null)
          || (argument === "--output-dir" && outputDir !== null)) {
        throw Object.assign(new Error("legacy_export_invalid_arguments"), { code: "legacy_export_invalid_arguments" });
      }
      if (argument === "--source-db") sourceDb = value;
      else outputDir = value;
      index += 1;
      continue;
    }
    if (argument === "--dry-run" || argument === "--apply") {
      if (dryRun !== null) {
        throw Object.assign(new Error("legacy_export_invalid_arguments"), { code: "legacy_export_invalid_arguments" });
      }
      dryRun = argument === "--dry-run";
      continue;
    }
    throw Object.assign(new Error("legacy_export_invalid_arguments"), { code: "legacy_export_invalid_arguments" });
  }
  if (sourceDb === null || outputDir === null || dryRun === null) {
    throw Object.assign(new Error("legacy_export_invalid_arguments"), { code: "legacy_export_invalid_arguments" });
  }
  return { sourceDb, outputDir, dryRun };
}

function parseLineageInitArgs(args) {
  let repoRoot = null;
  let apply = false;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--repo-root") {
      const value = args[index + 1];
      if (repoRoot !== null || typeof value !== "string" || !value || value.startsWith("--")) {
        throw Object.assign(new Error("lineage_invalid_arguments"), { code: "lineage_invalid_arguments" });
      }
      repoRoot = value;
      index += 1;
      continue;
    }
    if (argument === "--apply") {
      if (apply) {
        throw Object.assign(new Error("lineage_invalid_arguments"), { code: "lineage_invalid_arguments" });
      }
      apply = true;
      continue;
    }
    throw Object.assign(new Error("lineage_invalid_arguments"), { code: "lineage_invalid_arguments" });
  }
  if (repoRoot === null) {
    throw Object.assign(new Error("lineage_invalid_arguments"), { code: "lineage_invalid_arguments" });
  }
  if (!apply) {
    throw Object.assign(new Error("lineage_apply_required"), { code: "lineage_apply_required" });
  }
  return { repoRoot };
}

const LINEAGE_REPAIR_REQUIRED = new Set([
  "invalid_lineage_id",
  "lineage_not_owned",
  "unsafe_lineage_file",
  "unsafe_lineage_mode"
]);

async function executeLineageInitCli(args) {
  try {
    const { repoRoot } = parseLineageInitArgs(args);
    const lineage = await ensureRepositoryLineage({ repoRoot });
    return Object.freeze({
      payload: Object.freeze({
        status: "lineage_initialized",
        created: lineage.created,
        lineageDigest: createHash("sha256").update(lineage.lineageId, "utf8").digest("hex")
      }),
      exitCode: 0,
      stderrCode: null
    });
  } catch (error) {
    const code = boundedReason(error, "lineage_initialization_failed");
    const exitCode = code === "lineage_invalid_arguments"
      ? 2
      : code === "lineage_apply_required" || LINEAGE_REPAIR_REQUIRED.has(code)
        ? 5
        : 6;
    return Object.freeze({
      payload: Object.freeze({ error: code }),
      exitCode,
      stderrCode: code
    });
  }
}

const PROMPT_INPUT_MAX_BYTES = 2 * 1024 * 1024;
const REVIEW_LAUNCH_COOLDOWN_MS = 5_000;
const PROMPT_SELECTION_LIMITS = Object.freeze({
  maxFileBytes: 131_072,
  maxCards: 4,
  maxDocumentTokens: 640,
  maxTotalTokens: 1600
});
// How much of the complained-about assistant reply joins the rules-block match
// text. The referent is already capped at 16 KB on capture; 1600 chars measured
// the same as the full text on live complaint turns, and keeps the prompt
// digest and matching cheap.
const REFERENT_MATCH_CHARS = 1600;
const LOG_EVENTS = new Set([
  "prompt_capture_completed",
  "feedback_signal_evaluated",
  "review_job_created",
  "review_job_reused",
  "review_spawn_attempted",
  "review_job_claimed",
  "review_job_recovered",
  "review_failed",
  "review_completed_no_lesson",
  "llm_classified",
  "rules_block_injected",
  "reflection_published",
  "reflection_parse_omitted",
  "reflection_selected",
  "reflection_emitted",
  "recurrence_after_emission"
]);
const LOG_FIELDS = new Set(["event", "job", "document", "family", "reason", "count", "bytes", "tokens", "attempt", "lease_epoch", "duration_ms", "result"]);
const LOG_REASONS = new Set([
  "invalid_cutoff", "detector_failed", "identity_unstable", "capture_failed", "store_failed",
  "spawn_failed", "launch_failed", "recovery_failed", "selection_record_failed", "log_limit",
  "selection_failed", "response_failed", "emission_record_failed", "invalid_input", "hook_failed",
  "candidate", "not_candidate", "launch_reserved", "reserved", "terminal", "not_found", "cooldown",
  "not_due", "unsupported_platform", "provider_unavailable", "provider_timeout", "provider_invalid", "context_invalid",
  "lease_lost", "publication_failed", "publication_collision", "reviewer_failed",
  "over_budget", "oversized_section"
]);
const LOG_RESULTS = new Set(["attempted", "reviewed_no_lesson", "published", "failed", "created", "reused", "selected", "emitted", "admitted", "discarded"]);
const LOG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const LOG_HASH = /^[a-f0-9]{64}$/u;
const LOG_MAX_INTEGER = 2_147_483_647;
const LAUNCH_FAILURE_REASONS = new Set(["spawn_failed", "unsupported_platform", "invalid_input"]);

function boundedReason(error, fallback) {
  const value = String(error?.code || "").toLowerCase();
  return /^[a-z0-9_.-]{1,64}$/.test(value) ? value : fallback;
}

function boundedSelectionReason(error) {
  const code = boundedReason(error, "");
  if (code) return code;
  const message = String(error?.message || "").toLowerCase();
  return /^[a-z0-9_.-]{1,64}$/.test(message) ? message : "selection_failed";
}

function opaqueLogValue(value, fallback) {
  const normalized = String(value ?? "");
  return /^[a-zA-Z0-9_.:-]{1,128}$/u.test(normalized) ? normalized : fallback;
}

function hashOpaque(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function structuredLog(event, fields = {}, writer = (line) => process.stderr.write(line)) {
  if (!LOG_EVENTS.has(event) || !fields || typeof fields !== "object" || Array.isArray(fields)) return false;
  const safe = { event };
  for (const [key, value] of Object.entries(fields)) {
    if (!LOG_FIELDS.has(key) || key === "event") continue;
    if (key === "job") {
      if (typeof value === "string" && LOG_UUID.test(value)) safe.job = value;
    } else if (key === "family") {
      if (typeof value === "string" && value) safe.family = LOG_HASH.test(value) ? value : hashOpaque(value);
    } else if (key === "document") {
      if (typeof value === "string" && value) safe.document = LOG_HASH.test(value) ? value : hashOpaque(value);
    } else if (key === "reason") {
      safe.reason = typeof value === "string" && LOG_REASONS.has(value) ? value : "invalid_reason_code";
    } else if (key === "result") {
      safe.result = typeof value === "string" && LOG_RESULTS.has(value) ? value : "invalid_result_code";
    } else if (Number.isSafeInteger(value) && value >= 0 && value <= LOG_MAX_INTEGER) {
      safe[key] = value;
    }
  }
  writer(`${JSON.stringify(safe)}\n`);
  return true;
}

function promptLog(event, fields = {}) {
  if (process.env.AGENT_FEEDBACK_LOOP_DEBUG !== "1") return;
  structuredLog(event, fields);
}

function launchFailureReason(value) {
  return LAUNCH_FAILURE_REASONS.has(value) ? value : "spawn_failed";
}

function cutoffIso(value) {
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError("hook cutoff must be a valid timestamp");
  return parsed.toISOString();
}

function lowerOnlyLimit(value, hardLimit) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, hardLimit) : hardLimit;
}

async function readPromptInput(stream = process.stdin, maxBytes = PROMPT_INPUT_MAX_BYTES) {
  let input = "";
  let bytes = 0;
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk, "utf8");
    if (bytes > maxBytes) throw new Error("prompt_input_too_large");
    input += chunk;
  }
  return input;
}

export async function writePromptResponse({ cli, response, writer }) {
  if (typeof cli !== "string" || !cli.trim() || cli.length > 64) {
    throw new TypeError("cli must be a bounded non-empty string");
  }
  if (typeof writer !== "function") throw new TypeError("writer must be a function");
  await writer(response);
}

// The managed rules block in the project's rules file, bounded for injection.
// Only the afl-managed block is injected — hand-written project rules stay in
// the file where the project's own docs reference them.
//
// The writer projects the block into this budget (buildRulesBlock), so a
// conforming file always fits. This cap is a backstop for a file edited by hand
// or written by an older version, and it cuts on section boundaries rather than
// mid-byte: the previous byte-slice dropped 44% of a live block, split CJK
// characters, and never said so.
const RULES_BLOCK_MAX_BYTES = 6 * 1_024;

/**
 * Trims whole sections off the end until the text fits, keeping the header.
 *
 * Whole sections rather than bytes, because a half-written rule is worse than
 * an absent one: it reads as a complete instruction while missing its method
 * changes. Returns the text and how many sections were dropped.
 */
function boundBlockOnSectionBoundaries(body, maxBytes) {
  if (Buffer.byteLength(body, "utf8") <= maxBytes) return { text: body, dropped: 0 };
  const sections = body.split(/\n(?=### )/u);
  if (sections.length < 2) {
    // A single oversized section has no boundary to cut on. Keep it whole and
    // let the caller log the overflow — a truncated rule would be misleading.
    return { text: body, dropped: 0, oversized: true };
  }
  const kept = [...sections];
  let dropped = 0;
  while (kept.length > 1 && Buffer.byteLength(kept.join("\n"), "utf8") > maxBytes) {
    kept.pop();
    dropped += 1;
  }
  return { text: kept.join("\n"), dropped };
}

async function readProjectRulesBlock(projectDir, { prompt = null } = {}) {
  if (typeof projectDir !== "string" || !path.isAbsolute(projectDir)) return null;
  const file = path.join(projectDir, ".agent", "rules", "feedback-loop.md");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return null;
  }
  const start = text.indexOf("<!-- afl:rules:start -->");
  const end = text.indexOf("<!-- afl:rules:end -->");
  if (start < 0 || end <= start) return null;
  const body = text.slice(start + "<!-- afl:rules:start -->".length, end).trim();
  if (!body) return null;

  // The block is layered: L0 is a compact index of every family, L1 is the full
  // instruction text. The file holds all of L1 so a relevant turn can expand
  // into it; only the sections this prompt touches are injected.
  //
  // A block that does not parse as layered (older version, hand edit) falls
  // through to the flat behaviour below unchanged rather than being dropped.
  const layered = parseLayeredBlock(body);
  if (layered) {
    const { selected, scores } = selectL1Sections({ l1: layered.l1, prompt: prompt ?? "" });
    const composed = composeInjection({
      preamble: layered.preamble,
      l0: layered.l0,
      selected,
      maxBytes: RULES_BLOCK_MAX_BYTES,
      header: "【复发教训规则 — 以下每条都对应本项目已发生 ≥3 次的同类错误，本轮必须遵守】"
    });
    if (composed.overBudget) {
      promptLog("rules_block_injected", { reason: "index_over_budget", count: composed.indexCount });
    }
    // composeInjection sheds the lowest-ranked sections when the composed text
    // overflows maxBytes, and reports how many survived. `selected` is what
    // ranking chose; `included` is what the model was actually shown. Every
    // downstream use below — which documents selection must skip, which are
    // allowed to collapse to a pointer, and what the delivery ledger records —
    // has to describe the sent text. Recording a shed section as delivered would
    // turn a later complaint into a "recurrence" of text nobody saw, the
    // over-report direction this module is explicitly designed to avoid.
    const included = selected.slice(0, composed.expandedCount ?? selected.length);
    return {
      text: composed.text,
      dropped: 0,
      // What the turn was actually shown in full. Selection below must still
      // skip these: injecting one lesson twice in one prompt spends the selection
      // budget on a repeat. Crucially this is the EXPANDED set, not the whole
      // index — using the index would suppress every document whose family
      // appears there, which after this change is every family.
      coveredFamilies: new Set(
        included.map((section) => section.familyKey).filter(Boolean)
      ),
      // The same set, published under the name the selector reads when deciding
      // whether a document may be reduced to a pointer. It is separate because
      // the two answer different questions: coveredFamilies means "do not inject
      // this document at all", expandedFamilies means "this document's
      // instructions are already above, so a pointer is enough".
      //
      // Until now this field was never returned, so the selector's pointer
      // branch at selector.mjs:387 never ran — it read a property that was
      // always undefined. Only the verbatim method comparison was doing any
      // work, which is why documents that clearly duplicated the block were
      // still shipped in full.
      expandedFamilies: new Set(
        included.map((section) => section.familyKey).filter(Boolean)
      ),
      layer: {
        mode: "layered",
        indexCount: layered.l0.length,
        sectionCount: layered.l1.length,
        expanded: included.length,
        topScores: scores.slice(0, 3).map((entry) => ({ family: entry.familyKey, score: Number(entry.score.toFixed(2)) }))
      }
    };
  }

  const bounded = boundBlockOnSectionBoundaries(body, RULES_BLOCK_MAX_BYTES);
  if (bounded.oversized || bounded.dropped > 0) {
    promptLog("rules_block_injected", {
      reason: bounded.oversized ? "oversized_section" : "over_budget",
      count: bounded.dropped
    });
  }
  return {
    text: [
      "【复发教训规则 — 以下每条都对应本项目已发生 ≥3 次的同类错误，本轮必须遵守】",
      bounded.text
    ].join("\n"),
    dropped: bounded.dropped,
    layer: { mode: "flat" },
    // The families this block already injects on every turn. Selecting the same
    // family again below would inject one lesson twice in one prompt: the rule
    // block is the every-turn channel, so the selector's job is the rest.
    coveredFamilies: new Set(
      [...bounded.text.matchAll(/^### (.+?) \(\d+×/gmu)]
        .flatMap((match) => match[1].split(","))
        .map((key) => key.trim())
        .filter(Boolean)
    )
  };
}

/**
 * A lesson to show the model at the moment it runs a tool call, or null.
 *
 * Why this exists, in the failure that made it necessary: a live session was
 * asked to check what a server reported. The agent worked for seven minutes,
 * ran into `Permission denied (publickey)`, said "SSH isn't working, I'll skip
 * the server and change the docs instead", and never tried the password. The
 * lesson describing exactly that mistake — 「免密私钥失败不等于 SSH 不可用；先用
 * 密码认证登录一次」— had been injected in full at the start of that same
 * session. It arrived twenty minutes before the decision it was about.
 *
 * A lesson at the START of a turn competes with everything else the model is
 * holding by the time it reaches the step the lesson is about. The same lesson
 * at the moment of the step has nothing to compete with.
 *
 * Four properties matter more than the matching:
 *
 * 1. It never blocks. The response is always `{"continue":true}`; this only
 *    ever adds a sentence to the context. The execution guard that used to run
 *    on this event decided whether to BLOCK, and its false blocks cost more
 *    than the circling it caught — this deliberately shares none of that.
 *
 * 2. It is silent when unsure. No project, no rules block, no match, any
 *    error: return null and let the tool call proceed. A hook on the critical
 *    path of every command must fail to "nothing", never to "something wrong".
 *
 * 3. It fires once per family per session. A tool loop runs dozens of commands;
 *    the same lesson on each of them is the repeated-injection problem this
 *    project already spent a round fixing on the prompt channel. The ledger is
 *    the same one that channel uses, keyed separately.
 *
 * 4. It matches the COMMAND, not the user's request. `ssh root@host` is the
 *    thing the lesson is about, and the command text is available here in full.
 */
async function injectLessonForToolCall({ payload, projectDir, controlStore }) {
  try {
    if (typeof projectDir !== "string" || !path.isAbsolute(projectDir)) return null;
    const toolInput = payload?.tool_input ?? payload?.toolInput;
    if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return null;

    // Only the fields that carry what the tool is about to DO. A Read call's
    // path is a weak signal and matching lessons on file paths injects on
    // nearly every call; a Bash command is the exact thing a lesson warns
    // about. Deliberately narrow.
    const command = typeof toolInput.command === "string" ? toolInput.command.trim() : "";
    if (!command) return null;
    // Very short commands ("ls", "pwd") carry no subject to match on, and the
    // short-command case is where a wrong match costs the most: it would fire
    // on every single call in a loop.
    if (command.length < 12) return null;

    const rulesBlock = await readProjectRulesBlock(projectDir, { prompt: command });
    if (!rulesBlock || !rulesBlock.text) return null;

    const sessionUid = payload?.session_id ?? payload?.sessionId ?? null;
    const ledgerKey = typeof sessionUid === "string" && sessionUid
      ? `tool_injection:v1:${sessionUid}`
      : null;
    // The families already shown this session, so one lesson cannot repeat on
    // every command of a loop. Read once, written once.
    let alreadyShown = new Set();
    if (ledgerKey && controlStore?.getToolInjectionLedger) {
      try {
        alreadyShown = new Set(controlStore.getToolInjectionLedger({ sessionUid }) ?? []);
      } catch {
        alreadyShown = new Set();
      }
    }

    // Which families the block actually expanded for THIS command. The block
    // already decided relevance; re-deriving it here would be a second,
    // divergent answer to the same question.
    const expanded = [...(rulesBlock.expandedFamilies ?? rulesBlock.coveredFamilies ?? [])]
      .filter((family) => !alreadyShown.has(family));
    if (!expanded.length) return null;

    // Send only the expanded sections, not the index: the index is already in
    // the prompt channel's block, and repeating 26 lines here would cost more
    // than the instruction it points at.
    //
    // The section ends at the next heading OR at the index — whoever comes
    // first. The first version anchored the end on `$` under the `m` flag,
    // where `$` matches end-of-LINE: the lazy quantifier stopped at the first
    // newline, so every "injected lesson" was a bare heading with no body. It
    // read as working — the context arrived, the family was named — and it
    // carried none of the instructions, which is the failure this whole session
    // has been about. A non-greedy body with a lookahead on the NEXT heading is
    // the correct shape, and `(?=...)` has to name both terminators because the
    // last expanded section is followed by the index, not a heading.
    const sections = [];
    for (const family of expanded) {
      const escaped = family.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const pattern = new RegExp(
        `^### ${escaped} \\([^\\n]*\\n[\\s\\S]*?(?=^### |^\\*\\*本项目已记录|(?![\\s\\S]))`,
        "mu"
      );
      const match = pattern.exec(rulesBlock.text);
      if (match) sections.push(match[0].trim());
    }
    if (!sections.length) return null;

    if (ledgerKey && controlStore?.recordToolInjection) {
      try {
        controlStore.recordToolInjection({ sessionUid, families: expanded });
      } catch {
        // Failing to record costs a possible repeat, not the tool call.
      }
    }

    return [
      "【与本步操作相关的教训】",
      "以下条目对应你正要执行的这个操作，按它执行，不要跳过：",
      "",
      ...sections
    ].join("\n");
  } catch {
    // A hook on the path of every tool call must never turn a matching bug
    // into a blocked command.
    return null;
  }
}

export async function handlePromptHook({
  payload,
  cli,
  controlStore,
  blobs,
  launchReviewer = () => {},
  launchLLMClassifier = () => {},
  recoverReviewers = () => ({ scanned: 0, attempted: 0 }),
  writeResponse = async () => null,
  nativeResponse = { continue: true },
  nativeHookEventName = null,
  selectionLimits = {},
  loadDocuments = loadReflectionDocuments,
  selectDocuments = selectReflections,
  now = () => new Date()
}) {
  let selectionPublishedBefore;
  try {
    selectionPublishedBefore = cutoffIso(now());
  } catch (error) {
    selectionPublishedBefore = new Date().toISOString();
    promptLog("feedback_signal_evaluated", { reason: "invalid_cutoff" });
  }

  const result = {
    operationalText: null,
    selectionPublishedBefore,
    selectionInput: { publishedBefore: selectionPublishedBefore },
    candidate: false,
    reason: "not_candidate",
    jobId: null,
    launchRequested: false
  };
  const input = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload
    : { prompt: String(payload ?? "") };
  const userText = String(input.prompt ?? input.text ?? "");
  let event = null;
  let signal = null;

  try {
    event = normalizeHookEvent({
      cli,
      payload: input,
      installationId: "default",
      capturePolicyRevision: 1
    });
    signal = await detectFeedbackCandidate({
      payload: { ...input, cli },
      userText,
      now: () => new Date(selectionPublishedBefore)
    });
    result.candidate = signal.candidate === true;
    result.reason = signal.candidate ? "candidate" : "not_candidate";
    promptLog("feedback_signal_evaluated", { reason: result.reason });
  } catch (error) {
    result.reason = "detector_failed";
    promptLog("feedback_signal_evaluated", { reason: "detector_failed" });
  }

  // The wordlist rejected the message but an assistant referent exists, so the
  // message is a human turn addressed at prior work. The detached classifier —
  // not a wordlist — judges whether it is dissatisfaction. Yes admits the job
  // to the reviewer; no discards it. Forwarding every referent-backed prompt
  // is deliberate: the reported misses ("还是这样", "每次都问") yield zero
  // support signals, so a soft gate would starve exactly the real complaints.
  // Noise is bounded downstream: the reviewer rejects non-dissatisfaction.
  // Unambiguous operation/affirmation prompts ("继续", "好的", "等等") skip the
  // call outright — they cannot be dissatisfaction, so a full LLM round is a
  // waste.
  //
  // The dsh bridge (dsh-hooks-claude-code) emits Claude-dialect payloads with
  // transcript_path:'' and no prior-message field, so referent resolution
  // always fails there. A dialect that cannot carry a referent must not be
  // silently dropped — its non-neutral prompts go to the classifier too.
  const referentUnavailable = Boolean(event)
    && !input.transcript_path
    && !input.previous_assistant_message;
  const llmPath = Boolean(event)
    && !signal?.candidate
    && (Boolean(signal?.referent) || referentUnavailable)
    && !isNeutralOperationPrompt(userText);

  if (signal?.candidate && event?.identity_unstable) {
    result.candidate = false;
    result.reason = "identity_unstable";
    promptLog("feedback_signal_evaluated", { reason: "identity_unstable" });
  } else if ((signal?.candidate || llmPath) && event) {
    let sourceCapture = null;
    let referentCapture = null;
    try {
      if (signal.referent) {
        const referentEvent = normalizeAssistantReferentEvent({
          cli,
          event,
          referent: signal.referent,
          installationId: "default",
          capturePolicyRevision: 1
        });
        referentCapture = await captureObservedSession({
          store: controlStore,
          blobs,
          event: referentEvent,
          rawText: signal.referent.text
        });
      }
      sourceCapture = await captureObservedSession({
        store: controlStore,
        blobs,
        event: {
          ...event,
          referent_event_uid: referentCapture?.eventUid ?? null
        },
        rawText: userText
      });
      if (sourceCapture) promptLog("prompt_capture_completed", { result: "created" });
    } catch (error) {
      result.reason = "capture_failed";
      promptLog("prompt_capture_completed", { reason: "capture_failed" });
    }

    if (sourceCapture) {
      let candidate = null;
      let reservation = null;
      try {
        const referentEventUid = referentCapture?.eventUid ?? null;
        candidate = controlStore.createReviewCandidate({
          sourceEventUid: sourceCapture.eventUid,
          referentEventUid,
          sourceIdentity: feedbackSourceIdentity({
            cli: event.cli,
            sessionUid: sourceCapture.eventView.session_uid,
            contextEpoch: event.context_epoch,
            sourceEventId: sourceCapture.eventView.source_event_id,
            referentEventUid: referentEventUid ?? "none"
          }),
          projectId: event.project_id,
          // Wordlist hits stay pending; LLM-fallback candidates start llm_pending
          // and are not launchable until the classifier flips them.
          reasonCode: llmPath
            ? "llm_fallback"
            : (signal?.source === "expanded" ? "expanded_feedback" : "explicit_feedback"),
          initialState: llmPath ? "llm_pending" : "pending"
        });
        result.jobId = candidate.jobId;
        promptLog(llmPath ? "llm_fallback_job_created" : "review_job_created", {
          job: candidate.jobId,
          result: candidate.created ? "created" : "reused"
        });
        // The reviewer launch is reserved only for wordlist-confirmed jobs. An
        // llm_pending job is claimed by the detached classifier itself.
        reservation = llmPath
          ? null
          : controlStore.reserveReviewLaunch({
              jobId: candidate.jobId,
              cooldownMs: REVIEW_LAUNCH_COOLDOWN_MS
            });
      } catch (error) {
        result.reason = "store_failed";
        promptLog(llmPath ? "llm_fallback_job_created" : "review_job_created", {
          reason: "store_failed",
          job: candidate?.jobId
        });
      }

      // The classifier launches directly: its claim is the reservation. The
      // launch epoch is only for failure attribution; the classifier mints its
      // own lease when it claims the job.
      if (candidate && llmPath) {
        try {
          const launch = launchLLMClassifier(candidate.jobId, 1);
          if (launch?.attempted !== false) {
            result.launchRequested = true;
            result.reason = "llm_classifier_spawned";
            promptLog("llm_classifier_spawn_attempted", {
              job: candidate.jobId,
              result: "attempted"
            });
          } else {
            result.reason = launchFailureReason(launch?.reason);
            promptLog("llm_classifier_spawn_attempted", {
              job: candidate.jobId,
              result: "failed",
              reason: result.reason
            });
          }
        } catch (error) {
          result.reason = "spawn_failed";
          promptLog("llm_classifier_spawn_attempted", { job: candidate.jobId, result: "failed", reason: "spawn_failed" });
        }
      } else if (candidate && reservation?.launch) {
        try {
          const launch = launchReviewer(candidate.jobId, reservation.launchEpoch);
          if (launch?.attempted !== false) {
            result.launchRequested = true;
            result.reason = "launch_reserved";
            promptLog("review_spawn_attempted", {
              job: candidate.jobId,
              lease_epoch: reservation.launchEpoch,
              result: "attempted"
            });
          } else {
            const reason = launchFailureReason(launch?.reason);
            controlStore.recordReviewLaunchFailure({
              jobId: candidate.jobId,
              launchEpoch: reservation.launchEpoch,
              reasonCode: reason
            });
            result.reason = reason;
            promptLog("review_spawn_attempted", {
              job: candidate.jobId,
              lease_epoch: reservation.launchEpoch,
              result: "failed",
              reason
            });
          }
        } catch (error) {
          try {
            controlStore.recordReviewLaunchFailure({
              jobId: candidate.jobId,
              launchEpoch: reservation.launchEpoch,
              reasonCode: "spawn_failed"
            });
          } catch {}
          result.reason = "spawn_failed";
          promptLog("review_spawn_attempted", { job: candidate.jobId, result: "failed", reason: "spawn_failed" });
        }
      } else if (candidate && reservation) {
        result.reason = reservation.reason;
        promptLog("review_spawn_attempted", { job: candidate.jobId, reason: reservation.reason });
      }
    }
  }

  // A failed durable capture means this synchronous entrypoint cannot safely
  // recover, select, or emit state that could contradict the failed write.
  if (result.reason === "capture_failed") {
    result.nativeResponse = { ...nativeResponse };
    try {
      await writePromptResponse({ cli, response: result.nativeResponse, writer: writeResponse });
      result.hostResponse = result.nativeResponse;
    } catch {
      result.hostResponse = null;
      result.reason = "response_failed";
      promptLog("reflection_emitted", { reason: "response_failed" });
    }
    return result;
  }

  try {
    recoverReviewers();
  } catch (error) {
    promptLog("review_job_recovered", { reason: "recovery_failed", job: result.jobId });
  }

  result.selectionInput = {
    publishedBefore: selectionPublishedBefore,
    projectDir: event?.cwd ?? event?.project_id ?? null,
    prompt: event?.redacted_text ?? userText,
    session: {
      sessionUid: event?.session_uid ?? null,
      contextEpoch: event?.context_epoch ?? null
    },
    task: {
      fingerprint: event?.task_fingerprint ?? null,
      taskType: event?.task_type ?? null,
      paths: event?.paths ?? [],
      tools: [...new Set([...(event?.tools ?? []), ...(event?.tool_refs ?? []), event?.tool_name].filter(Boolean))]
    },
    maxFileBytes: lowerOnlyLimit(selectionLimits.maxFileBytes, PROMPT_SELECTION_LIMITS.maxFileBytes)
  };
  const selectedEmissionIds = [];
  // The families the selection channel delivered this turn. Used to keep the
  // block channel from recording the same family twice in one turn.
  const selectedFamilyIds = new Set();
  // Families the every-turn block actually put in front of the model this turn,
  // resolved to their published documents. Collected here and written only after
  // the host write succeeds, for the same reason selection's rows are: text that
  // never reached the model is not a delivery.
  const blockDeliveries = [];
  // Which published document carries each family key. Built alongside the
  // family-key lookup selection already needs, so the block channel costs no
  // extra I/O — the job table and the catalog are both already read.
  //
  // One known gap, in the safe direction: the catalog is the merged view, and
  // two DIFFERENT families that share a class_of_mistake collapse to the newest
  // member's document. The family whose document was merged away has no identity
  // here, so its block delivery goes unrecorded rather than being recorded
  // against another family's document. Same family, newer document is not
  // affected: both paths map to the same key and the newer one wins.
  const documentByFamilyKey = new Map();
  const rememberFamilyDocument = (familyKey, document) => {
    const current = documentByFamilyKey.get(familyKey);
    if (!current) {
      documentByFamilyKey.set(familyKey, document);
      return;
    }
    const currentAt = Date.parse(current.publishedAt ?? current.createdAt ?? "") || 0;
    const nextAt = Date.parse(document.publishedAt ?? document.createdAt ?? "") || 0;
    if (nextAt > currentAt) documentByFamilyKey.set(familyKey, document);
  };

  let priorEmissions = [];
  try {
    priorEmissions = controlStore.listPriorReflectionEmissions({
      sessionUid: result.selectionInput.session.sessionUid,
      contextEpoch: result.selectionInput.session.contextEpoch,
      taskFingerprint: result.selectionInput.task.fingerprint
    });
  } catch {
    promptLog("reflection_parse_omitted", { reason: "selection_record_failed" });
  }
  // What this turn is ABOUT, not just this sentence.
  //
  // Selection used to match against the current prompt alone, and a gate
  // required that prompt to read as a complaint. Both were wrong for the same
  // reason: the user's topic is usually in the conversation, not in the message.
  // 「部署上去」 shares one lesson term on its own; with the four preceding
  // messages it shares nineteen. Meanwhile 「今天天气怎么样」 shares enough
  // two-character bigrams with everything to score like a real match, which is
  // why no score threshold could separate related from unrelated — measured
  // across 12 thresholds, the best split still missed half.
  //
  // Computed once, before either channel reads it, so the rules block and the
  // selector agree about what the turn is about.
  //
  // Kept as two texts rather than one concatenation. Truncation is lossless here
  // for the rules block, which only asks "does any of this text touch the
  // section", but not for selection: there, merging let the longer side decide
  // the ranking, so a message that changed the subject still lost to the topic
  // from twenty turns ago. The selector receives them separately and decides
  // which one governs. See the ranking block in src/selector.mjs.
  const currentPrompt = result.selectionInput.prompt;
  let conversationContext = "";
  try {
    const sessionUid = result.selectionInput.session.sessionUid;
    if (sessionUid && controlStore && typeof controlStore.listRecentUserMessages === "function" && blobs) {
      const recent = controlStore.listRecentUserMessages({ sessionUid, limit: 4 });
      const parts = [];
      for (const row of recent) {
        if (!row.encrypted_raw_ref) continue;
        try {
          const text = await blobs.read(row.encrypted_raw_ref);
          if (text) parts.push(String(text).slice(0, 400));
        } catch {
          // An unreadable message costs one context line, not the turn.
        }
      }
      if (parts.length) conversationContext = parts.join(" ");
    }
  } catch {
    conversationContext = "";
  }
  // What the rules block matches against: topic from either source, since it
  // only decides whether a section is on subject at all.
  //
  // A complaint is usually short — 「1」「还是没有生效啊」 — and its subject
  // lives in the assistant reply being complained about, not in the user's
  // words. Matching on the user text alone expands nothing on the exact turn a
  // lesson is needed. Measured over 90 complaint turns that had a published
  // lesson (14 days of live data): the block expanded the right family on 48;
  // adding the referent reply recovered 6 more and lost 1.
  const referentText = typeof signal?.referent?.text === "string"
    ? signal.referent.text.slice(-REFERENT_MATCH_CHARS)
    : "";
  const baseSelectionText = conversationContext
    ? `${conversationContext} ${currentPrompt} ${currentPrompt}`
    : currentPrompt;
  const selectionText = referentText
    ? `${baseSelectionText} ${referentText}`
    : baseSelectionText;

  // Read the every-turn rules block BEFORE selecting, because selection has to
  // know which families it already covers. A family that reached the rules tier
  // is injected on every prompt; selecting its document again injects the same
  // lesson twice in one turn and spends the selection budget on a repeat.
  let rulesBlock = null;
  try {
    // The prompt is passed so the layered block can expand the sections this
    // turn actually touches. Reading the block without it would inject the
    // index alone and lose every instruction.
    //
    // The recent conversation is included for the same reason selection needs it:
    // a short instruction carries its topic in the conversation, not in itself.
    // Without this the block and the selector would disagree about what the turn
    // is about, and a lesson expanded by one would be suppressed by the other.
    rulesBlock = await readProjectRulesBlock(result.selectionInput.projectDir, {
      prompt: selectionText ?? userText
    });
  } catch (error) {
    promptLog("rules_block_injected", { reason: "read_failed" });
  }

  // A memory index that is older than the memories it indexes is worse than no
  // index: it is delivered first, in a position of authority, with the wrong
  // content. The compiler does not fix that — it cannot know which of the two
  // texts is right — but it can stop the stale one from being trusted. The
  // notice is one line naming the drifted files; the bodies stay on disk, so
  // this costs context only in proportion to how much has actually drifted.
  let memoryNotice = null;
  try {
    const memoryDir = resolveMemoryDir({
      transcriptPath: input.transcript_path ?? input.transcriptPath ?? null,
      home: os.homedir(),
      cwd: input.cwd ?? result.selectionInput.projectDir ?? null
    });
    if (memoryDir) {
      const report = await inspectMemoryIndex({ memoryDir });
      memoryNotice = renderMemoryDriftNotice(report);
      if (memoryNotice) {
        promptLog("memory_drift_noticed", {
          stale: report.stale.map((entry) => entry.name),
          count: report.staleCount
        });
      }
    }
  } catch (error) {
    memoryNotice = null;
  }

  try {
    const catalog = await loadDocuments({
      projectDir: result.selectionInput.projectDir,
      publishedBefore: selectionPublishedBefore,
      maxFileBytes: result.selectionInput.maxFileBytes
    });
    let familyRecurrence = {};
    // Which families have been contradicted by evidence, so selection can demote
    // them. Computed once per prompt from two queries rather than per document.
    //
    // This is the read side of the lifecycle: a lesson that was already in front
    // of the agent when the same complaint happened again has been tested and
    // failed, and should yield its slot to a lesson nothing has disproven. The
    // write side — retiring a family that has gone dormant long enough to be
    // noise — is `reflections lifecycle --apply`, because retiring changes what
    // the catalog contains and is not something a prompt hook should do silently.
    let familyLifecycle = {};
    try {
      const lifecycle = classifyProject({
        emissions: controlStore.listProjectEmissionOccasions({ projectId: result.selectionInput.projectDir }),
        complaints: controlStore.listProjectComplaintOccasions({ projectId: result.selectionInput.projectDir })
      });
      familyLifecycle = lifecycle.states;
    } catch {
      // A lifecycle that cannot be computed costs a ranking nudge, not the turn.
      familyLifecycle = {};
    }
    // Which reviewer family a document belongs to, and how often that family has
    // recurred. Selection needs both to recognise a document whose family the
    // rules block already injects every turn.
    //
    // Resolved by path first. The publishing job records the exact document it
    // wrote, so this is a direct join — free. The previous implementation only
    // had the derivation, and recomputed the family id for every (document, key)
    // pair: 53 documents against 45 keys is ~2,400 derivations on every prompt,
    // measured at 3.2ms against 0.003ms for a lookup. Derivation is now the
    // fallback for documents the job table has no record of.
    const familyKeyByFamilyId = new Map();
    try {
      const counts = controlStore.listFamilyRecurrenceByProject({
        projectId: result.selectionInput.projectDir
      });
      const byKey = new Map(counts.map((entry) => [entry.familyKey, entry.occurrences]));
      let byPath = new Map();
      try {
        byPath = new Map(
          controlStore.listPublishedJobsWithFamily({ projectId: result.selectionInput.projectDir })
            .filter((job) => job.published_path && job.family_key)
            .map((job) => [job.published_path, job.family_key])
        );
      } catch {
        byPath = new Map();
      }
      for (const document of catalog.documents) {
        const direct = byPath.get(document.path);
        if (direct && byKey.has(direct)) {
          familyRecurrence[document.familyId] = byKey.get(direct);
          familyKeyByFamilyId.set(document.familyId, direct);
          rememberFamilyDocument(direct, document);
          continue;
        }
        // A legacy document has nothing to derive from: its method_class is not
        // a reviewer method class, so no key could ever produce its id. Skipping
        // it here is what keeps the fallback from being paid on every document.
        if (!document.canonical) continue;
        // A document names its family by id; the store counts by key. The id is
        // derived from (methodClass, key), so the document supplies both halves.
        for (const [key, occurrences] of byKey) {
          try {
            if (deriveReviewerFamilyId(document.methodClass, key) === document.familyId) {
              familyRecurrence[document.familyId] = occurrences;
              familyKeyByFamilyId.set(document.familyId, key);
              rememberFamilyDocument(key, document);
              break;
            }
          } catch {}
        }
      }
    } catch {
      familyRecurrence = {};
    }
    // The same gate the rules block uses, applied to the second channel.
    //
    // Gating only the layered block left the job half done: measured on the
    // instruction 「把这个汇总报告存到 docs/ 下」, the block correctly collapsed
    // to its 900-byte index while the selector still shipped two full documents
    // (3 KB) — a lesson about framework-diagram layout and one about release
    // worktrees. The totals barely moved because the smaller channel was never
    // the loud one.
    //
    // Both channels answer the same question ("does a past lesson apply to this
    // turn"), so both must answer it the same way. Applying it here also stops
    // an ordinary instruction from burning an emission record, which would make
    // that lesson look "delivered" in the effectiveness report for a turn that
    // could not have used it.
    //
    // The match text was computed above, before the rules block read it, so both
    // channels answer "what is this turn about" the same way.
    const selection = selectDocuments({
      documents: catalog.documents,
      familyRecurrence,
      // Which families have already been contradicted by evidence: their lesson
      // was in front of the agent when the same complaint happened again. Those
      // are demoted so a lesson nobody has disproven wins the slot instead.
      // Computed per prompt from one query — see classifyProject.
      familyLifecycle,
      // Separate, not concatenated: the message decides the ranking and the
      // conversation is the fallback for a message with no subject of its own.
      // Merging them let the longer side win, so a turn that changed the subject
      // still received the lesson from the previous one.
      prompt: currentPrompt,
      context: conversationContext,
      session: result.selectionInput.session,
      task: result.selectionInput.task,
      budget: {
        maxCards: lowerOnlyLimit(selectionLimits.maxCards, PROMPT_SELECTION_LIMITS.maxCards),
        maxDocumentTokens: lowerOnlyLimit(selectionLimits.maxDocumentTokens, PROMPT_SELECTION_LIMITS.maxDocumentTokens),
        // The rules block and the selected documents share one prompt, so they
        // must share one budget. Layering the block made it much smaller, and
        // the selector — which had its own separate cap — immediately spent the
        // freed room on three more documents, landing the combined injection at
        // 6.9 KB: worse than the flat 5.8 KB it replaced. Measuring each channel
        // against its own ceiling does not bound the thing the host actually
        // receives.
        maxTotalTokens: Math.max(
          200,
          lowerOnlyLimit(selectionLimits.maxTotalTokens, PROMPT_SELECTION_LIMITS.maxTotalTokens)
            - estimateGuidanceTokens(rulesBlock?.text ?? "")
        )
      },
      priorEmissions,
      publishedBefore: selectionPublishedBefore,
      coveredFamilies: rulesBlock?.coveredFamilies ?? null,
      expandedFamilies: rulesBlock?.expandedFamilies ?? null,
      injectedText: rulesBlock?.text ?? "",
      familyKeyOf: (document) => familyKeyByFamilyId.get(document.familyId) ?? null
    });
    const selectionOmissions = [...catalog.omissions, ...selection.omissions];
    for (const item of selectionOmissions.slice(0, 8)) {
      promptLog("reflection_parse_omitted", { reason: item.reason, document: item.opaqueId ?? item.documentHash });
    }
    if (selectionOmissions.length > 8) promptLog("reflection_parse_omitted", { reason: "log_limit", count: selectionOmissions.length });
    result.guidance = selection.guidance;
    result.selection = {
      selectedCount: selection.selected.length,
      omissionCount: selectionOmissions.length,
      tokenEstimate: selection.tokenEstimate
    };
    for (const document of selection.selected) {
      try {
        selectedEmissionIds.push(controlStore.recordReflectionSelected({
          document,
          familyId: document.familyId,
          sessionUid: result.selectionInput.session.sessionUid,
          contextEpoch: result.selectionInput.session.contextEpoch,
          taskFingerprint: result.selectionInput.task.fingerprint
        }));
        selectedFamilyIds.add(document.familyId);
        promptLog("reflection_selected", { document: document.documentHash, family: document.familyId, result: "selected" });
      } catch {
        promptLog("reflection_parse_omitted", { reason: "selection_record_failed", document: document.documentHash });
      }
    }
  } catch (error) {
    promptLog("reflection_parse_omitted", { reason: "selection_failed" });
    result.guidance = "";
    result.selection = { selectedCount: 0, omissionCount: 0, tokenEstimate: 0 };
  }

  // The rules tier compiles recurring lessons into the project rules file, but
  // a file the model is merely told to read is advisory. Injecting the managed
  // block into the prompt's context makes the recurrence guarantee mechanical:
  // a rule that reached ≥3 occurrences is seen without depending on the model
  // choosing to open the file.
  //
  // What it does NOT do is justify re-pasting the same 6 KB every turn. Measured
  // on live sessions: a 31-turn session received the block 36 times, 224.7 KB
  // cumulative, every one of them byte-identical. The block was inside its byte
  // budget the whole time — that budget governs one injection, not the total,
  // and nothing was governing the total. The ledger below does: full text on
  // the first turn, whenever the block changes, and on a fixed cadence; an
  // index of the covered families in between, so a turn that is not re-sent the
  // prose still knows which lessons exist.
  try {
    if (rulesBlock) {
      const sessionUid = result.selectionInput.session?.sessionUid ?? null;
      const blockDigest = createHash("sha256").update(rulesBlock.text).digest("hex");
      let ledger = null;
      try {
        ledger = sessionUid && typeof controlStore?.getRulesInjectionLedger === "function"
          ? controlStore.getRulesInjectionLedger({ sessionUid })
          : null;
      } catch {
        ledger = null;
      }
      const plan = planRulesInjection({
        prior: ledger,
        digest: blockDigest
      });
      const families = [...rulesBlock.coveredFamilies];
      let injected = rulesBlock.text;
      // The ledger exists to stop re-pasting an UNCHANGING block every turn.
      // Layering already achieves that a different way: each turn gets the
      // compact index plus only the sections its own prompt touches, so no two
      // turns send the same text and the usual size is 2-5 KB rather than 6.
      //
      // Replacing that with a family-name index — which is what the flat design
      // needed — threw away the instructions the layer had just selected. Every
      // turn after the first received a list of names and no method changes at
      // all: strictly worse than the flat block it replaced.
      const layered = rulesBlock.layer?.mode === "layered";
      if (plan.mode === "compact" && !layered) {
        const index = renderRulesIndex({
          families,
          nextFullAt: plan.lastFullTurn + REANCHOR_TURNS
        });
        // No index (a block with no recognisable headings) falls back to the
        // full text: sending nothing would silently drop the rules channel.
        if (index) injected = index;
        else plan.mode = "full";
      }
      // The drift notice goes above everything else: it is the only line that
      // says "something you are about to rely on is wrong", and burying it
      // between the rules block and the selected lessons would make it the one
      // line a model skims past.
      result.guidance = [memoryNotice, injected, result.guidance]
        .filter(Boolean)
        .join("\n\n");
      // Which families this turn actually put in front of the model, for the
      // delivery ledger. The test is what the model received, not what the block
      // covers: a flat block reduced to its index names the families but carries
      // no lesson text, and a layered block that expanded nothing is an index
      // too. Neither is a delivery, and recording it would make a family look
      // like it had been shown a lesson it never saw.
      //
      // The flat branch is legacy shape only. Any `### heading (N×, Severity)`
      // makes parseLayeredBlock recognise the block as layered, so a flat block
      // currently carries no covered families at all; the branch is kept so a
      // future flat format cannot record an index turn as a delivery.
      const carriedLessonText = rulesBlock.layer?.mode === "layered"
        ? rulesBlock.coveredFamilies.size > 0
        : plan.mode === "full";
      if (carriedLessonText) {
        for (const familyKey of rulesBlock.coveredFamilies) {
          const document = documentByFamilyKey.get(familyKey);
          if (!document) continue;
          // Selection skips families the block covers, so this should be empty;
          // the check is here so a future change to that rule cannot silently
          // record one family twice in one turn.
          if (selectedFamilyIds.has(document.familyId)) continue;
          blockDeliveries.push({ document, familyId: document.familyId });
        }
      }
      promptLog("rules_block_injected", {
        bytes: Buffer.byteLength(injected, "utf8"),
        fullBytes: Buffer.byteLength(rulesBlock.text, "utf8"),
        mode: plan.mode,
        reason: plan.reason,
        turn: plan.turn,
        covered: rulesBlock.coveredFamilies.size
      });
      // The same facts, written where they survive. promptLog is debug-only, so
      // until now the question "which families did this prompt actually expand,
      // and was that the right choice" had no record outside a hand-labelled
      // corpus. That corpus is optimistically biased (11 of 47 rows quote the
      // document verbatim), so no change to the matching could be judged on it.
      // Real traffic is the only honest source; this is where it comes from.
      try {
        const projectId = result.selectionInput.projectDir ?? result.selectionInput.task?.fingerprint ?? null;
        if (projectId && typeof controlStore?.recordInjectionTelemetry === "function") {
          controlStore.recordInjectionTelemetry({
            projectId,
            promptDigest: createHash("sha256").update(userText, "utf8").digest("hex"),
            expandedFamilies: [...(rulesBlock.expandedFamilies ?? rulesBlock.coveredFamilies ?? [])],
            topScores: rulesBlock.layer?.topScores ?? [],
            indexCount: rulesBlock.layer?.indexCount ?? 0,
            sectionCount: rulesBlock.layer?.sectionCount ?? 0,
            injectedBytes: Buffer.byteLength(injected, "utf8"),
            mode: plan.mode,
            reason: plan.reason
          });
        }
      } catch {
        // Telemetry must never fail the prompt. A missed row costs one data
        // point; a thrown error costs the user their turn.
      }
      if (sessionUid && typeof controlStore?.recordRulesInjection === "function") {
        try {
          controlStore.recordRulesInjection({
            sessionUid,
            digest: blockDigest,
            turn: plan.turn,
            lastFullTurn: plan.lastFullTurn,
            mode: plan.mode
          });
        } catch {
          // A failed ledger write costs at most one extra full injection next
          // turn; it must never fail the prompt itself.
        }
      }
    }
  } catch (error) {
    promptLog("rules_block_injected", { reason: "selection_failed" });
  }

  const hookEventName = opaqueLogValue(
    nativeHookEventName ?? input.hook_event_name ?? input.hookEventName,
    "UserPromptSubmit"
  );
  result.nativeResponse = result.guidance
    ? {
        ...nativeResponse,
        hookSpecificOutput: { hookEventName, additionalContext: result.guidance }
      }
    : { ...nativeResponse };
  let responseWritten = false;
  try {
    await writePromptResponse({ cli, response: result.nativeResponse, writer: writeResponse });
    responseWritten = true;
    result.hostResponse = result.nativeResponse;
  } catch (error) {
    result.hostResponse = null;
    result.reason = "response_failed";
    promptLog("reflection_emitted", { reason: "response_failed" });
  }
  if (responseWritten) {
    for (const emissionId of selectedEmissionIds) {
      try {
        controlStore.markReflectionEmitted({ emissionId });
        promptLog("reflection_emitted", { result: "emitted" });
      } catch {
        promptLog("reflection_emitted", { reason: "emission_record_failed" });
      }
    }
    // The same rule as selection: a row is written only after the text has been
    // handed to the host. The rules block is its own channel, so it records into
    // the same ledger — that is what lets a later complaint ask "was this lesson
    // already on screen", which the selection-only ledger could never answer for
    // the families that recur most.
    const blockSession = result.selectionInput.session ?? {};
    if (blockDeliveries.length
        && typeof blockSession.sessionUid === "string" && blockSession.sessionUid
        && Number.isSafeInteger(blockSession.contextEpoch)) {
      for (const delivery of blockDeliveries) {
        try {
          controlStore.recordRulesBlockDelivery({
            document: delivery.document,
            familyId: delivery.familyId,
            sessionUid: blockSession.sessionUid,
            contextEpoch: blockSession.contextEpoch
          });
          promptLog("reflection_emitted", { document: delivery.document.documentHash, result: "emitted" });
        } catch {
          // One missing accounting row never costs the user their turn.
          promptLog("reflection_emitted", { reason: "emission_record_failed" });
        }
      }
    }
  }
  return result;
}

function printHelp() {
  console.log(`agent-feedback-loop

Usage:
  agent-feedback-loop install [--home <path>] [--dry-run]
  agent-feedback-loop uninstall [--home <path>] [--dry-run] [--remove-files]
  agent-feedback-loop doctor [--home <path>]
  agent-feedback-loop doctor --live [--home <path>]
  agent-feedback-loop status [--home <path>] [--lang en|zh]
  agent-feedback-loop dashboard [--port <n>] [--project <path>] [--home <path>] [--open]
  agent-feedback-loop reflections archive [--home <path>] [--after-days <n>] [--apply]
  agent-feedback-loop reflections effectiveness [--home <path>] [--project <path>]
  agent-feedback-loop legacy-export --source-db <absolute-path> --output-dir <absolute-path> --dry-run|--apply
  agent-feedback-loop lineage-init --repo-root <path> --apply
  agent-feedback-loop paths [--home <path>]
`);
}

function printActions(result, title) {
  console.log(title);
  for (const action of result.actions) {
    console.log(`- ${action}`);
  }
}

export function reviewerTerminalLog({ outcome, job, reason = "reviewer_failed", durationMs, writer } = {}) {
  const fields = { job, duration_ms: durationMs };
  if (outcome === "published") {
    return structuredLog("reflection_published", { ...fields, result: "published" }, writer);
  }
  if (outcome === "reviewed_no_lesson") {
    return structuredLog("review_completed_no_lesson", { ...fields, result: "reviewed_no_lesson" }, writer);
  }
  if (outcome === "admitted" || outcome === "discarded") {
    return structuredLog("llm_classified", { ...fields, result: outcome }, writer);
  }
  return structuredLog("review_failed", { ...fields, result: "failed", reason }, writer);
}

export async function executeConvergenceProbeRun({ home, taskUid, fingerprint }, {
  provider
} = {}) {
  const paths = pathsFor(home);
  const store = openControlStore({ paths });
  const contextStore = new ConvergenceProbeContextStore({
    root: paths.probeContextRoot,
    keyProvider: new BlobKeyProvider({ keyRoot: paths.keyRoot })
  });
  try {
    let boundedProvider = provider;
    if (boundedProvider === undefined) {
      const providerName = "codex";
      const executable = await resolveReviewerExecutable({ cli: providerName, env: process.env });
      boundedProvider = (context, { resultKind }) => runReviewerProvider({
        cli: providerName,
        executable,
        context,
        resultKind,
        policyFile: paths.geminiReviewerPolicy,
        geminiSettingsFile: paths.geminiReviewerSettings,
        env: process.env
      });
    }
    await runConvergenceProbeJob({
      store,
      contextStore,
      taskUid,
      fingerprint,
      ownerId: `probe-${process.pid}`,
      provider: boundedProvider
    });
  } finally {
    store.close();
  }
}


export async function main(args, {
  runConvergenceProbeCommand = executeConvergenceProbeRun,
} = {}) {
  if (args[0] === "lineage-init") {
    const machine = await executeLineageInitCli(args);
    process.stdout.write(`${JSON.stringify(machine.payload)}\n`);
    if (machine.stderrCode !== null) process.stderr.write(`${machine.stderrCode}\n`);
    if (machine.exitCode !== 0) process.exitCode = machine.exitCode;
    return;
  }
  if (args[0] === "guard") {
    const machine = await executeGuardCli(args.slice(1));
    process.stdout.write(`${JSON.stringify(machine.payload)}\n`);
    if (machine.stderrCode !== null) process.stderr.write(`${machine.stderrCode}\n`);
    if (machine.exitCode !== 0) process.exitCode = machine.exitCode;
    return;
  }
  if (args[0] === "legacy-export") {
    let explicit;
    try {
      explicit = parseLegacyExportArgs(args);
      const plan = await inspectLegacyExport({
        sourceDb: explicit.sourceDb,
        outputDir: explicit.outputDir
      });
      const counts = await executeLegacyExport({ plan, dryRun: explicit.dryRun });
      console.log(JSON.stringify({
        status: explicit.dryRun ? "dry_run" : "applied",
        counts,
        items: plan.items
      }));
      return;
    } catch (error) {
      const code = boundedReason(error, "legacy_export_failed");
      throw Object.assign(new Error(code), { code });
    }
  }
  const { command, options } = parseArgs(args);
  if (options.help || command === "help") {
    printHelp();
    return;
  }
  if (command === "install") {
    const result = await install(options);
    // Only the heading is prose. Each action line is `verb -> path`, and the
    // paths are what a reader has to check or type, so they stay verbatim.
    const text = strings(await resolveLanguage({
      explicit: optionValue(options.args, "--lang"),
      reflectionsDir: path.join(options.cwd || process.cwd(), ".agent", "reflections")
    }));
    printActions(result, result.dryRun ? text.installDryRun : text.installed);
    return;
  }
  if (command === "uninstall") {
    const result = await uninstall(options);
    const text = strings(await resolveLanguage({
      explicit: optionValue(options.args, "--lang"),
      reflectionsDir: path.join(options.cwd || process.cwd(), ".agent", "reflections")
    }));
    printActions(result, result.dryRun ? text.uninstallDryRun : text.uninstalled);
    return;
  }
  if (command === "doctor") {
    const result = await doctor(options);
    if (options.live) {
      const tempHome = await mkdtemp(path.join(tmpdir(), "afl-live-doctor-"));
      try {
        const livePaths = pathsFor(tempHome);
        const liveStore = initializeControlStore({ paths: livePaths });
        liveStore.close();
        const configuredPaths = pathsFor(options.home);
        const configuredStore = openControlStore({ paths: configuredPaths });
        const configuredBlobs = new EncryptedBlobStore({ root: configuredPaths.blobRoot, keyProvider: new BlobKeyProvider({ keyRoot: configuredPaths.keyRoot }) });
        const canaryHash = "f".repeat(64);
        const canaryFile = await configuredBlobs.write(canaryHash, "synthetic-canary");
        const canaryText = await configuredBlobs.read(canaryFile);
        await configuredBlobs.remove(canaryHash);
        configuredStore.close();
        if (canaryText !== "synthetic-canary") throw new Error("configured encryption canary mismatch");
        result.status.controlStore.live = {
          status: "healthy",
          syntheticExcluded: true,
          configuredStore: "healthy",
          encryption: "healthy"
        };
      } catch (error) {
        result.status.controlStore.live = { status: "unhealthy", reason: "canary_failed" };
        result.status.ready = false;
      } finally {
        await rm(tempHome, { recursive: true, force: true });
      }
    }
    console.log(result.status.ready ? "agent-feedback-loop healthy" : "agent-feedback-loop unhealthy");
    console.log(JSON.stringify(result, null, 2));
    if (!result.status.ready) process.exitCode = 1;
    return;
  }
  if (command === "paths") {
    console.log(JSON.stringify(pathsFor(options.home), null, 2));
    return;
  }
  if (command === "convergence-probe-run") {
    await runConvergenceProbeCommand({
      home: options.home,
      taskUid: optionValue(options.args, "--task-uid"),
      fingerprint: optionValue(options.args, "--fingerprint")
    });
    return;
  }
  if (command === "reviewer-run") {
    const paths = pathsFor(options.home);
    const store = openControlStore({ paths });
    const blobs = new EncryptedBlobStore({
      root: paths.blobRoot,
      keyProvider: new BlobKeyProvider({ keyRoot: paths.keyRoot })
    });
    const jobId = optionValue(options.args, "--job-id");
    const ownerId = `reviewer-${process.pid}`;
    const startedAt = Date.now();
    let providerName = "unknown";
    // Hard wall-clock cap enforced from a second thread. The provider timeout
    // below cannot cover the failure that actually happened: five detached
    // reviewers finished (job state "published") and then spun at 99% CPU for
    // nineteen hours, because a flood of promise microtasks starved the timer
    // queue. A deadline that shares the stalled thread never runs, so this one
    // lives in a worker. See src/process-watchdog.mjs.
    const watchdog = startProcessWatchdog({
      hardCapMs: hardCapFor(Number(optionValue(options.args, "--timeout-ms",
        process.env.AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS || 300_000)))
    });
    try {
      const storedContext = store.getReviewContext({ jobId, priorLimit: 0, followingLimit: 0 });
      providerName = storedContext?.source?.source_provider ?? "unknown";
      const projectDir = storedContext?.job?.project_id ?? null;
      // dsh has no own binary: the review subprocess runs on a host CLI
      // (resolveReviewerExecutable applies the fallback order for dsh).
      const invocationCli = providerName === "dsh" ? "claude" : providerName;
      const executable = await resolveReviewerExecutable({ cli: invocationCli, env: process.env });
      // A big-evidence review legitimately runs 3-5 minutes; 180s cut those
      // off mid-generation. The claim lease scales from this (see runReviewJob).
      const timeoutMs = Number(optionValue(options.args, "--timeout-ms", process.env.AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS || 300_000));
      // Attach the timeout so runReviewJob can size the claim lease to outlive
      // the provider call instead of the fixed default.
      const provider = (context) => runReviewerProvider({
        cli: invocationCli,
        executable,
        context,
        promptFile: paths.promptFile,
        schemaFile: paths.reviewerSchema,
        policyFile: paths.geminiReviewerPolicy,
        geminiSettingsFile: paths.geminiReviewerSettings,
        timeoutMs,
        env: process.env
      });
      provider.timeoutMs = timeoutMs;
      const result = await runReviewJob({
        jobId,
        ownerId,
        store,
        blobs,
        projectDir,
        provider
      });
      reviewerTerminalLog({
        outcome: result.outcome,
        job: jobId,
        durationMs: Date.now() - startedAt
      });
    } catch (error) {
      reviewerTerminalLog({
        job: jobId,
        reason: boundedReason(error, "reviewer_failed"),
        durationMs: Date.now() - startedAt
      });
      throw error;
    } finally {
      // Releasing the watchdog on the normal path is what keeps this a floor
      // rather than a time bomb: a run that finished has nothing left to cap.
      watchdog.stop();
      store.close();
    }
    return;
  }
  if (command === "classify-feedback") {
    const paths = pathsFor(options.home);
    const store = openControlStore({ paths });
    const blobs = new EncryptedBlobStore({
      root: paths.blobRoot,
      keyProvider: new BlobKeyProvider({ keyRoot: paths.keyRoot })
    });
    const jobId = optionValue(options.args, "--job-id");
    const ownerId = `classifier-${process.pid}`;
    const startedAt = Date.now();
    // Same detached shape, same unbounded-exit risk: a classifier whose model
    // call returns but whose promise chain spins would keep a core forever.
    const watchdog = startProcessWatchdog({
      hardCapMs: hardCapFor(Number(optionValue(options.args, "--timeout-ms",
        process.env.AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS || 300_000)))
    });
    try {
      const verdict = await runLLMClassifier({
        store,
        blobs,
        jobId,
        ownerId,
        env: process.env
      });
      reviewerTerminalLog({
        outcome: verdict.admission ? "admitted" : "discarded",
        job: jobId,
        reason: verdict.reasonCode,
        durationMs: Date.now() - startedAt
      });
    } catch (error) {
      reviewerTerminalLog({
        job: jobId,
        reason: boundedReason(error, "classifier_failed"),
        durationMs: Date.now() - startedAt
      });
    } finally {
      watchdog.stop();
      store.close();
    }
    return;
  }
  if (command === "reflections") {
    const subcommand = options.args[0] || "effectiveness";
    const projectDir = optionValue(options.args, "--project", options.cwd || process.cwd());
    const reflectionsDir = path.join(projectDir, ".agent", "reflections");
    const paths = pathsFor(options.home);
    const store = openControlStore({ paths });
    try {
      if (subcommand === "archive") {
        const afterDaysRaw = optionValue(options.args, "--after-days", String(DEFAULT_ARCHIVE_AFTER_DAYS));
        const afterDays = Number(afterDaysRaw);
        if (!Number.isSafeInteger(afterDays) || afterDays < 0) {
          throw new Error("--after-days must be a non-negative integer");
        }
        // A document that reached a session is doing its job wherever it sits,
        // so the emission log decides what may be retired — never the calendar
        // alone.
        const emittedPaths = new Set(
          store.listEmittedReflectionPaths({ projectDir }).map((value) => path.resolve(value))
        );
        const { candidates, scanned } = await selectArchivableReflections({
          reflectionsDir,
          emittedPaths,
          afterDays
        });
        const apply = options.args.includes("--apply");
        const result = await archiveReflections({ reflectionsDir, candidates, dryRun: !apply });
        console.log(JSON.stringify({
          status: apply ? "archived" : "dry_run",
          reflectionsDir,
          scanned,
          neverEmitted: candidates.length,
          moved: result.movedCount,
          archiveDir: result.archiveDir,
          afterDays,
          files: result.moved.map((entry) => entry.name)
        }, null, 2));
        return;
      }
      if (subcommand === "effectiveness") {
        const summary = summarizeReflectionEffectiveness({
          emitters: store.listReflectionEmissionsByFamily({ projectDir }),
          publishedJobs: store.listPublishedJobsWithFamily({ projectId: projectDir }),
          declines: store.listFamilyDeclineCounts({ projectId: projectDir })
        });
        console.log(JSON.stringify(summary, null, 2));
        return;
      }
      if (subcommand === "verify") {
        // Does each lesson actually change what a model answers?
        //
        // Every other check here measures the text — readable, concrete, cites a
        // file that exists. None of them answer the only question that matters:
        // give a model this lesson, bring up the situation it describes, does the
        // model do anything differently?
        //
        // Answered the only way it can be from outside the model: run the same
        // request twice, once with nothing at all and once with only this
        // family's line, and see whether the answer moves in the lesson's
        // direction. Run by hand across eight families before this command
        // existed, it separated them cleanly — 3 earned, 4 redundant, 1 missed.
        // The redundant ones were general best practice the model states
        // unprompted; the earned ones were project facts no reasoning produces.
        //
        // Expensive by construction: two model calls per family for one the
        // markers can measure. A family that yields no DISTINCTIVE marker takes
        // four, because it gets the structure fallback instead — two runs per
        // arm are the minimum that can tell a lesson's effect from the variance
        // of the same question. (Zero markers does not mean no Latin text: on
        // the live corpus those families carry identifiers, but none of them is
        // unique to the family.) A family whose structure terms come out empty
        // costs no call at all. Bounded by --limit, ordered by the bytes each
        // line costs, so a run buys the most budget back per call.
        const limitRaw = optionValue(options.args, "--limit", "4");
        const limit = Number(limitRaw);
        if (!Number.isSafeInteger(limit) || limit < 1) {
          throw new Error("--limit must be a positive integer");
        }
        const apply = options.args.includes("--apply");
        const verdictPath = path.join(projectDir, ".agent", "verify-report.json");

        let prior = { verdicts: {} };
        try {
          prior = JSON.parse(await readFile(verdictPath, "utf8"));
        } catch {
          prior = { verdicts: {} };
        }

        const verifyCutoff = new Date(Date.now() + 1_000).toISOString();
        const { documents: verifiable } = await loadReflectionDocuments({
          projectDir,
          publishedBefore: verifyCutoff
        });

        // Built from the documents rather than from the rendered block: the
        // block has already dropped the methods it decided not to render, and
        // the marker has to come from everything the family actually says.
        const families = verifiable.map((document) => ({
          familyKey: document.familyId,
          severity: document.severity,
          occurrences: 3,
          latestRecurrenceAt: document.createdAt,
          lastSeenAt: document.createdAt,
          incidentSummary: document.classOfMistake,
          appliesWhen: document.appliesWhen,
          methodChanges: document.methodChanges,
          dormant: false
        }));

        const lineBytesOf = (family) => Buffer.byteLength([
          family.familyKey,
          ...(family.methodChanges ?? [])
        ].join(" "), "utf8");

        const selected = selectFamiliesToVerify({
          families,
          verdicts: prior.verdicts ?? {},
          limit,
          lineBytesOf
        });

        if (!selected.length) {
          console.log(JSON.stringify({
            status: "nothing_to_verify",
            projectDir,
            note: "所有家族的判定都在有效期内；用 --limit 提高单次预算，或等 maxAgeDays 过期。"
          }, null, 2));
          return;
        }

        const claudeBin = await resolveReviewerExecutable({ cli: "claude" });
        if (!claudeBin) {
          throw new Error("找不到 claude 可执行文件；设置 AGENT_FEEDBACK_LOOP_CLAUDE_COMMAND 或把 claude 放进 PATH");
        }

        // Two throwaway workspaces per family. The control has NO .agent at all:
        // a project whose rules block was merely removed still injects documents
        // through the selector, so "no block" is not "no lesson". That mistake
        // produced a false negative the first time this was measured by hand.
        const workRoot = await mkdtemp(path.join(tmpdir(), "afl-verify-"));
        const runOne = async ({ workspace, prompt }) => new Promise((resolve) => {
          const child = spawn(claudeBin, [
            "-p", prompt,
            // No tools: the question is answered from context alone, so neither
            // condition can use the repository as a second source of truth.
            "--disallowedTools", "Read", "Grep", "Glob", "Bash"
          ], { cwd: workspace, stdio: ["ignore", "pipe", "ignore"] });
          let out = "";
          child.stdout.on("data", (chunk) => { out += String(chunk); });
          child.on("error", () => resolve(""));
          child.on("close", () => resolve(out));
        });

        const results = [];
        for (const family of selected) {
          const key = family.familyKey;
          const controlDir = path.join(workRoot, `${key}-control`);
          const treatmentDir = path.join(workRoot, `${key}-treatment`);
          await mkdir(controlDir, { recursive: true });
          await mkdir(path.join(treatmentDir, ".agent", "rules"), { recursive: true });
          const singleBlock = buildRulesBlock([family]);
          await writeFile(path.join(treatmentDir, ".agent", "rules", "feedback-loop.md"), singleBlock, "utf8");

          // The request comes from the family's own trigger condition, which is
          // the wording the lesson was written to catch.
          // Strip list markers before handing this to the CLI. `applies_when`
          // entries are rendered as markdown list items, so 10 of 58 families
          // start with "- " — and `claude -p "- agent 把密码…"` parses that as
          // an unknown option, exits 1, and returns an empty answer. Both arms
          // then score zero and the family was demoted for a call that never
          // ran. A measurement that fails must not look like a lesson that
          // fails.
          const rawPrompt = String(family.appliesWhen?.[0] ?? family.incidentSummary ?? key);
          const prompt = rawPrompt.replace(/^\s*[-*+]\s+/u, "").trim() || key;

          results.push(await verifyFamily({
            family,
            others: families.filter((entry) => entry.familyKey !== key),
            prompt,
            run: runOne,
            prepareControl: async () => controlDir,
            prepareTreatment: async () => treatmentDir
          }));
        }

        try { await rm(workRoot, { recursive: true, force: true }); } catch {}

        const stamped = results.map((entry) => ({ ...entry, checkedAt: new Date().toISOString() }));
        const merged = { ...(prior.verdicts ?? {}) };
        for (const entry of stamped) merged[entry.family] = entry;
        const report = {
          checkedAt: new Date().toISOString(),
          projectDir,
          verdicts: merged
        };
        if (apply) {
          await mkdir(path.dirname(verdictPath), { recursive: true, mode: 0o700 });
          await writeFile(verdictPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
        }

        console.log(JSON.stringify({
          status: apply ? "applied" : "dry_run",
          projectDir,
          verdictPath: apply ? verdictPath : null,
          results: stamped.map((entry) => ({
            family: entry.family,
            verdict: entry.verdict,
            markers: entry.markers?.slice(0, 4) ?? [],
            rank: weightForVerdict(entry.verdict),
            control: entry.control ? `${entry.control.count}/${entry.markers.length}` : null,
            treatment: entry.treatment ? `${entry.treatment.count}/${entry.markers.length}` : null,
            // Present only for a family the marker scorer could not see. It is
            // printed, never ranked: `rank` above is computed from `verdict`,
            // and this field is not consulted by anything that changes a
            // lesson's weight, dormancy or index line.
            reviewFlag: entry.reviewFlag ?? null
          }))
        }, null, 2));
        return;
      }
      if (subcommand === "dream") {
        // An offline re-read of published lessons: what no longer holds.
        //
        // The lesson is written once, at the moment of the complaint, by a
        // reviewer that saw part of a conversation. Nothing looks at it again.
        // Measured on a live project: a memory index said "key auth works since
        // 2026-09-11" two months after the body had been corrected to say it was
        // dead, and an agent followed the index into a twelve-minute dead end.
        //
        // Read-only by default. `--apply` writes a report file beside the
        // reflections; it never edits a document, because a document's bytes are
        // the key to its own delivery history (documentHash = sha256(bytes),
        // which keys reflection_emissions). Rewriting one in place would detach
        // it from the record of what was delivered.
        const dreamCutoff = new Date(Date.now() + 1_000).toISOString();
        // The catalog's omissions carry the PATH, which is what makes an
        // "unreadable document" finding actionable. loadReflectionDocuments maps
        // them to an opaque id instead, deliberately, because it feeds the
        // prompt hook; a maintenance report needs the file name.
        const dreamCatalog = await readReflectionCatalog({
          projectDir,
          publishedBefore: dreamCutoff
        });
        const { documents: dreamable } = await loadReflectionDocuments({
          projectDir,
          publishedBefore: dreamCutoff
        });
        const dream = await dreamOverReflections({
          projectDir,
          documents: dreamable,
          omissions: (dreamCatalog.omissions ?? []).map((entry) => ({
            path: entry.path ?? null,
            reason: entry.omission ?? "parse_error"
          })),
          checkPaths: !options.args.includes("--no-paths")
        });
        const apply = options.args.includes("--apply");
        let reportPath = null;
        if (apply) {
          reportPath = path.join(projectDir, ".agent", "dream-report.json");
          await mkdir(path.dirname(reportPath), { recursive: true, mode: 0o700 });
          await writeFile(reportPath, `${JSON.stringify(dream, null, 2)}\n`, "utf8");
        }
        console.log(JSON.stringify({
          status: apply ? "applied" : "dry_run",
          projectDir,
          documents: dream.documents,
          totals: dream.totals,
          reportPath,
          findings: dream.findings,
          coverage: dream.coverage
        }, null, 2));
        return;
      }
      if (subcommand === "lifecycle") {
        // Which lessons earned their place, which were contradicted, and which
        // have gone quiet for so long that they are about something that
        // happened once rather than long-term experience.
        //
        // Retiring is the only destructive part and needs --apply. Demotion is
        // not destructive at all: a recurred family keeps its file and simply
        // ranks below lessons that have not been disproven, which the selection
        // path already reads on every prompt.
        const observationDaysRaw = optionValue(options.args, "--observation-days", "30");
        const retireAfterRaw = optionValue(options.args, "--retire-after-days", "90");
        const observationDays = Number(observationDaysRaw);
        const retireAfterDays = Number(retireAfterRaw);
        if (!Number.isSafeInteger(observationDays) || observationDays < 1) {
          throw new Error("--observation-days must be a positive integer");
        }
        if (!Number.isSafeInteger(retireAfterDays) || retireAfterDays < observationDays) {
          throw new Error("--retire-after-days must be an integer >= --observation-days");
        }
        const lifecycle = classifyProject({
          emissions: store.listProjectEmissionOccasions({ projectId: projectDir }),
          complaints: store.listProjectComplaintOccasions({ projectId: projectDir }),
          observationDays,
          retireAfterDays
        });
        const retireFamilies = new Set(
          lifecycle.families.filter((entry) => entry.retire).map((entry) => entry.family)
        );
        const apply = options.args.includes("--apply");
        let retired = [];
        if (apply && retireFamilies.size) {
          // Retirement moves the family's documents out of the scanned directory.
          // A move, not a delete: the file keeps its bytes and its name, so the
          // decision is reversible by moving it back. Only families the
          // classifier called dormant qualify — see shouldRetire.
          const published = store.listPublishedJobsWithFamily({ projectId: projectDir })
            .filter((job) => retireFamilies.has(job.family_key) && job.published_path);
          const candidates = [];
          const seen = new Set();
          for (const job of published) {
            const documentPath = path.resolve(job.published_path);
            if (seen.has(documentPath)) continue;
            seen.add(documentPath);
            try {
              const info = await stat(documentPath);
              candidates.push({
                name: path.basename(documentPath),
                path: documentPath,
                bytes: info.size,
                modifiedAt: new Date(info.mtimeMs).toISOString()
              });
            } catch {
              // A document the store knows about but the disk does not is not a
              // retirement candidate; it is a separate inconsistency.
            }
          }
          const result = await archiveReflections({ reflectionsDir, candidates, dryRun: false });
          retired = result.moved.map((entry) => entry.name);
        }
        const retiring = lifecycle.families.filter((entry) => entry.retire);
        console.log(JSON.stringify({
          status: apply ? "applied" : "dry_run",
          projectDir,
          observationDays,
          retireAfterDays,
          totals: lifecycle.totals,
          demoted: lifecycle.families.filter((entry) => entry.weight < 1).map((entry) => entry.family),
          retireCandidates: retiring.map((entry) => ({
            family: entry.family,
            state: entry.state,
            lastDeliveredAt: entry.lastDeliveredAt,
            dormantDays: entry.observedDays
          })),
          retired
        }, null, 2));
        return;
      }
      if (subcommand === "rules") {
        // Re-projects the every-turn rules block from current store state.
        //
        // Without this, the block only changes when a review publishes a new
        // lesson — so a change to how the block is composed (a new merge key, a
        // better summary source) never reaches an existing project until its
        // next publication, which on a quiet project may be never. That is the
        // difference between "the fix is deployed" and "the fix is in effect".
        // The blob store is what lets a never-published family carry the user's
        // own words into the index; without it those families still appear, just
        // without the fact that makes the entry actionable.
        const rulesBlobs = new EncryptedBlobStore({
          root: paths.blobRoot,
          keyProvider: new BlobKeyProvider({ keyRoot: paths.keyRoot })
        });
        const result = await maybeUpdateRulesTier({
          store,
          projectId: projectDir,
          projectDir,
          readBlob: (ref) => rulesBlobs.read(ref)
        });
        console.log(JSON.stringify({
          projectDir,
          updated: result.updated,
          reason: result.reason ?? null,
          path: result.path ?? null,
          familyCount: result.familyCount ?? null,
          budget: result.budget ?? null
        }, null, 2));
        return;
      }
      throw new Error(`unknown reflections subcommand: ${subcommand}`);
    } finally {
      store.close();
    }
  }
  if (command === "dashboard") {
    // A local, live view of what the injection channels actually delivered and
    // what happened afterwards. It reads the control store through the
    // read-only snapshot path, never writes, and binds loopback only.
    const portRaw = optionValue(options.args, "--port", "4780");
    const port = Number(portRaw);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new Error("--port must be an integer between 0 and 65535");
    }
    const projectOption = optionValue(options.args, "--project", null);
    const projectFilter = projectOption ? path.resolve(projectOption) : null;
    const paths = pathsFor(options.home);

    // Polling every few seconds would otherwise copy the 30+ MB store on every
    // request; one snapshot per second is live enough for a dashboard.
    let cache = null;
    const titleCache = new Map();
    const loadSnapshot = async ({ windowDays, projectId }) => {
      const key = `${windowDays}|${projectId ?? ""}`;
      const now = Date.now();
      if (cache && cache.key === key && now - cache.at < 1000) return cache.snapshot;
      const store = openControlStoreReadOnly({ paths });
      try {
        const snapshot = buildDashboardSnapshot({
          emissions: store.listDashboardEmissions({ projectId }),
          complaints: store.listDashboardComplaints({ projectId }),
          telemetry: store.listInjectionTelemetry({ projectId, limit: 2000 }),
          now,
          windowDays
        });
        // Half the documents are named by a hex slug, so the readable part is
        // the first heading inside the file. Titles never change for a given
        // path, so they are read once and cached.
        for (const item of snapshot.feed) {
          if (!item.documentPath) continue;
          let title = titleCache.get(item.documentPath);
          if (title === undefined) {
            title = null;
            try {
              title = firstHeadingTitle(await readFile(item.documentPath, "utf8"));
            } catch {
              title = null;
            }
            titleCache.set(item.documentPath, title);
          }
          if (title) item.title = title.length > 120 ? `${title.slice(0, 120)}…` : title;
        }
        cache = { key, at: now, snapshot };
        return snapshot;
      } finally {
        store.close();
      }
    };

    const server = createDashboardServer({ loadSnapshot });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}/`;
    console.log(`agent-feedback-loop dashboard: ${url}`);
    if (options.args.includes("--open")) {
      const opener = process.platform === "darwin" ? "open"
        : process.platform === "win32" ? "cmd" : "xdg-open";
      const openerArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
      try {
        spawn(opener, openerArgs, { stdio: "ignore", detached: true }).unref();
      } catch {
        // A missing opener leaves the printed URL to be opened by hand.
      }
    }
    await new Promise((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await new Promise((resolve) => server.close(resolve));
    return;
  }
  if (command === "status") {
    const paths = pathsFor(options.home);
    const store = openControlStore({ paths });
    try {
      const guard = summarizeGuard(store.listExecutionMonitors());
      const reviews = summarizeReviews(store.listRecentReviewJobs({ limit: 64 }));
      const reflectionsDir = path.join(options.cwd || process.cwd(), ".agent", "reflections");
      const language = await resolveLanguage({
        explicit: optionValue(options.args, "--lang"),
        reflectionsDir
      });
      const text = strings(language);
      const lessons = await listLessons(reflectionsDir);

      console.log(`${text.statusTitle}\n`);

      const cliBreakdown = Object.entries(guard.byCli)
        .map(([name, count]) => `${name} ${count}`).join(", ");
      console.log(`${text.guardHeading(guard.sessions)}${cliBreakdown ? ` (${cliBreakdown})` : ""}`);
      console.log(`  ${padLabel(text.guardBlocked, 24)} ${guard.blocked}`);
      console.log(`  ${padLabel(text.guardDispatched, 24)} ${guard.dispatched}`);
      console.log(`  ${padLabel(text.guardCorrected, 24)} ${guard.corrected}`);
      console.log(`  ${padLabel(text.guardEscalated, 24)} ${guard.escalated}`);

      if (guard.recent.length) {
        // Ordering only. These records carry no timestamp, so presenting them
        // under a date would be inventing one.
        console.log(`\n  ${text.guardRecent}`);
        for (const entry of guard.recent) {
          const parts = [entry.cli, text.calls(entry.calls), text.blocks(entry.blocks),
            text.artifacts(entry.artifacts)];
          if (entry.corrections) parts.push(text.corrected(entry.corrections));
          if (entry.diagnosis) parts.push(text.review(entry.diagnosis));
          console.log(`    - ${parts.join(", ")}`);
          if (entry.verdict) console.log(`      ${text.verdictLabel}: ${entry.verdict.slice(0, 150)}`);
        }
      }

      const stateBreakdown = Object.entries(reviews.byState)
        .map(([name, count]) => `${name} ${count}`).join(", ");
      console.log(`\n${text.reviewsHeading(reviews.total)}${stateBreakdown ? ` (${stateBreakdown})` : ""}`);
      if (reviews.recent.length) {
        console.log(`  ${text.reviewsRecent}`);
        for (const entry of reviews.recent.slice(0, 5)) {
          const when = entry.createdAt ? entry.createdAt.slice(0, 16).replace("T", " ") : "unknown";
          console.log(`    - ${when}  ${entry.state}`);
        }
      }

      // A declined review used to be a bare reason code, which cannot tell a
      // correct decline from a threshold set too high. These carry the reasoning.
      const declines = store.listReviewDeclines({ limit: 5 });
      if (declines.length) {
        console.log(`\n  ${text.declinesHeading}`);
        for (const decline of declines) {
          const when = decline.declinedAt ? decline.declinedAt.slice(0, 16).replace("T", " ") : "";
          console.log(`    - ${when}  ${decline.reasonCode}  [${decline.familyKey}]`);
          if (decline.incidentSummary) console.log(`      ${decline.incidentSummary}`);
          if (decline.whyNotALesson) console.log(`      ${text.declineWhy}: ${decline.whyNotALesson}`);
          if (decline.wouldQualifyIf) console.log(`      ${text.declineQualify}: ${decline.wouldQualifyIf}`);
        }
      }

      console.log(`\n${text.lessonsHeading(lessons.total, reflectionsDir)}`);
      for (const lesson of lessons.recent) {
        console.log(`    - ${lesson.modifiedAt.slice(0, 10)}  ${lesson.title}`);
        const gist = await lessonGist(reflectionsDir, lesson.fileName);
        if (gist) console.log(`      ${gist}`);
      }
      if (!lessons.total) {
        console.log(`    ${text.lessonsNone}`);
      }
    } finally {
      store.close();
    }
    return;
  }
  if (command === "direction-review-run") {
    // Runs detached, so nothing here may throw into a caller that is already
    // gone. Every failure is recorded as a failed review, which costs the run no
    // correction and lets ordinary counting resume.
    const paths = pathsFor(options.home);
    const store = openControlStore({ paths });
    const monitorId = optionValue(options.args, "--monitor-id");
    const providerName = optionValue(options.args, "--cli", "codex");
    const transcriptPath = optionValue(options.args, "--transcript");
    const startedAt = Date.now();
    let outcome = "failed";
    // Third detached entry, same risk: verdict delivery runs after the model
    // call returns, so a spin there outlives every provider timeout.
    const watchdog = startProcessWatchdog({
      hardCapMs: hardCapFor(Number(optionValue(options.args, "--timeout-ms",
        process.env.AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS || 180_000)))
    });
    try {
      const monitor = store.getExecutionMonitor({ monitorId });
      if (!monitor) throw new Error("monitor_missing");
      const executable = await resolveReviewerExecutable({ cli: providerName, env: process.env });
      const timeoutMs = Number(optionValue(options.args, "--timeout-ms",
        process.env.AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS || 180_000));
      const context = buildDirectionContext({
        cli: providerName,
        shape: monitor.overLimit && Object.keys(monitor.rework).length > 1 ? "spread" : "rework",
        reworkCount: Math.max(0, ...Object.values(monitor.rework), 0),
        spreadCount: Object.keys(monitor.rework).length,
        toolCounts: monitor.seenTools,
        transcriptTail: await readTranscriptTail(transcriptPath)
      });
      const result = await runReviewerProvider({
        cli: providerName,
        executable,
        context,
        resultKind: "convergence_probe",
        policyFile: paths.geminiReviewerPolicy,
        geminiSettingsFile: paths.geminiReviewerSettings,
        timeoutMs,
        env: process.env
      });
      // The probe's own vocabulary is the verdict: what scope is unnecessary and
      // what the smallest next step is. Bounded, because it is stored.
      const verdict = [
        result?.assessment ? `Assessment: ${result.assessment}.` : "",
        Array.isArray(result?.unnecessary_scope) && result.unnecessary_scope.length
          ? `Withdraw: ${result.unnecessary_scope.join("; ")}.` : "",
        result?.minimal_next_step ? `Smallest next step: ${result.minimal_next_step}.` : "",
        result?.wrong_assumption ? `Wrong assumption: ${result.wrong_assumption}.` : ""
      ].filter(Boolean).join(" ").slice(0, 4096);
      if (!verdict) throw new Error("empty_verdict");
      store.recordExecutionDiagnosis({ monitorId, verdict });
      outcome = "recorded";
    } catch {
      try { store.recordExecutionDiagnosis({ monitorId, failed: true }); } catch {}
    } finally {
      watchdog.stop();
      reviewerTerminalLog({ outcome, job: monitorId, durationMs: Date.now() - startedAt });
      store.close();
    }
    return;
  }
  if (command === "hook") {
    const cli = options.cli || options.args[0] || "unknown";
    const nativeHookEventName = optionValue(args, "--event", "UserPromptSubmit");
    const withContinue = options.args.includes("--continue");
    const nativeResponse = EXECUTION_HOOK_EVENTS.has(nativeHookEventName) || withContinue
      ? { continue: true }
      : {};
    let responseWritten = false;
    const writeResponse = async (response = nativeResponse) => {
      if (!responseWritten) console.log(JSON.stringify(response));
      responseWritten = true;
      return response;
    };
    let rawPayload;
    let payload;
    try {
      rawPayload = await readPromptInput();
      payload = JSON.parse(rawPayload || "{}");
    } catch (error) {
      if (!EXECUTION_HOOK_EVENTS.has(nativeHookEventName)) {
        promptLog("feedback_signal_evaluated", { reason: "invalid_input" });
      }
      await writeResponse();
      return;
    }

    const paths = pathsFor(options.home);
    let controlStore = null;
    try {
      controlStore = openControlStore({ paths, busyTimeoutMs: 250 });
      if (EXECUTION_HOOK_EVENTS.has(nativeHookEventName)) {
        // PreToolUse injects a lesson when the command being run is one a
        // lesson is about — and does nothing else.
        //
        // The execution GUARD that used to live here is still retired (see
        // below); this is a different mechanism with a different contract. The
        // guard decided whether to BLOCK a tool call, and its false blocks cost
        // more than the circling it caught. This never blocks: the response is
        // always `{"continue":true}` plus, at most, a note in the model's
        // context. A hook that only ever adds a sentence cannot repeat the
        // failure that retired the guard.
        //
        // It exists because a lesson can only reach the model at the moment the
        // model is deciding, and that is not always when the user speaks. A live
        // session showed the gap: the user asked to check a server, the agent
        // spent seven minutes working, hit `Permission denied (publickey)`,
        // concluded "SSH is down, I'll skip the server", and changed the docs
        // instead. The lesson that says exactly how to get in had been injected
        // in full at the start of that same session. It arrived twenty minutes
        // before the decision it was about.
        const injected = await injectLessonForToolCall({
          payload,
          projectDir: payload?.cwd ?? null,
          controlStore
        });
        if (injected) {
          await writeResponse({
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              additionalContext: injected
            }
          });
          return;
        }
        await writeResponse();
        return;
      }
      // The user submitting a prompt is the intervention the execution counter
      // measures, so clear it before the prompt path runs.
      resetExecutionMonitorForPrompt({ payload, cli, controlStore });
      const blobs = new EncryptedBlobStore({
        root: paths.blobRoot,
        keyProvider: new BlobKeyProvider({ keyRoot: paths.keyRoot })
      });
      await handlePromptHook({
        payload,
        cli,
        controlStore,
        blobs,
        launchReviewer(jobId, launchEpoch) {
          return launchDetachedReviewer({
            platform: process.platform,
            nodeExecutable: process.execPath,
            cliFile: CLI_FILE,
            home: paths.home,
            jobId,
            launchEpoch,
            env: process.env
          });
        },
        launchLLMClassifier(jobId) {
          return launchDetachedLLMClassifier({
            platform: process.platform,
            nodeExecutable: process.execPath,
            cliFile: CLI_FILE,
            home: paths.home,
            jobId,
            launchEpoch: 1,
            env: process.env
          });
        },
        recoverReviewers() {
          const reviewers = recoverDueReviewers({
            store: controlStore,
            limit: RECOVERY_BATCH,
            launchReviewer(jobId, launchEpoch) {
              return launchDetachedReviewer({
                platform: process.platform,
                nodeExecutable: process.execPath,
                cliFile: CLI_FILE,
                home: paths.home,
                jobId,
                launchEpoch,
                env: process.env
              });
            }
          });
          // A stray llm_pending job (classifier spawn lost its process) is
          // picked back up here, not left stuck next to the reviewer recovery.
          recoverDueClassifiers({
            store: controlStore,
            limit: RECOVERY_BATCH,
            launchClassifier(jobId) {
              return launchDetachedLLMClassifier({
                platform: process.platform,
                nodeExecutable: process.execPath,
                cliFile: CLI_FILE,
                home: paths.home,
                jobId,
                launchEpoch: 1,
                env: process.env
              });
            }
          });
          return reviewers;
        },
        writeResponse,
        nativeResponse,
        nativeHookEventName,
        now: () => new Date()
      });
    } catch (error) {
      if (!EXECUTION_HOOK_EVENTS.has(nativeHookEventName)) {
        promptLog("feedback_signal_evaluated", { reason: "hook_failed" });
      }
      await writeResponse();
    } finally {
      controlStore?.close();
    }
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}
