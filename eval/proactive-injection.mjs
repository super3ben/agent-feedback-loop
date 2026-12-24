#!/usr/bin/env node
/**
 * 用户表达不满时，对应教训是否已经提前注入？
 *
 * 这是「到底有没有起到效果」里最直接的一半：对每个已发布教训的家族，
 * 在最近 14 天里用户又表达不满的轮次上，看教训是否在模型犯错的轮次
 * （投诉前一轮）或投诉轮次本身被注入（规则块展开正文，或选择器选中）。
 *
 * 三个口径分开报，因为它们的含义不同：
 *   - 出错轮注入：模型在动手之前就看到了教训 —— 真正的「提前纠正」。
 *   - 投诉轮注入：投诉发生时教训才出现 —— 对纠正「下一轮」有帮助，
 *     但没能阻止这一次。
 *   - 都未注入：有教训却没到模型眼前 —— 这是要修的缺口。
 *
 * 注入事实取自 injection_telemetry（规则块实际展开的家族）；对未注入的
 * 投诉轮，再用生产同款 L1 匹配逻辑模拟「把被投诉的助手回复加入匹配文本」
 * 能补回多少，作为修复效果的量化。
 *
 * Usage: node eval/proactive-injection.mjs [--days=14] [--json]
 */

import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const daysArg = args.find((arg) => arg.startsWith("--days="));
const WINDOW_DAYS = daysArg ? Number(daysArg.split("=")[1]) : 14;
const asJson = args.includes("--json");

const HOME = process.env.HOME;
const { EncryptedBlobStore, BlobKeyProvider } = await import(
  path.resolve(import.meta.dirname, "..", "src", "crypto-store.mjs")
);
const { parseLayeredBlock, selectL1Sections } = await import(
  path.resolve(import.meta.dirname, "..", "src", "lesson-layers.mjs")
);

const db = new DatabaseSync(
  path.join(HOME, ".agent/feedback-loop-data/store/control.sqlite3"),
  { readOnly: true }
);
const blobs = new EncryptedBlobStore({
  root: path.join(HOME, ".agent/feedback-loop-data/blobs/sha256"),
  keyProvider: new BlobKeyProvider({ keyRoot: path.join(HOME, ".agent/feedback-loop-keys") })
});

const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();

const telemetryRows = db.prepare("SELECT value FROM store_meta WHERE key LIKE 'injection_telemetry:v1:%'").all();
const telemetry = telemetryRows
  .map((row) => { try { return JSON.parse(row.value); } catch { return null; } })
  .filter(Boolean)
  .map((entry) => ({
    at: Date.parse(entry.at),
    projectId: entry.projectId,
    expanded: entry.expandedFamilies || []
  }))
  .filter((entry) => Number.isFinite(entry.at));

const complaints = db.prepare(`SELECT j.job_id, j.family_key, j.project_id, j.created_at,
    se.session_uid, se.event_uid, se.created_at AS se_at, se.encrypted_raw_ref AS ref,
    j.referent_event_uid
  FROM reviewer_jobs j JOIN session_events se ON se.event_uid = j.source_event_uid
  WHERE j.family_key IS NOT NULL AND j.family_key <> '' AND j.created_at >= ?
  ORDER BY j.created_at`).all(since);

const publishedBefore = db.prepare(`SELECT COUNT(*) c FROM reviewer_jobs p
  WHERE p.family_key=? AND p.published_path IS NOT NULL AND p.completed_at < ?`);
const refStmt = db.prepare("SELECT encrypted_raw_ref AS ref FROM session_events WHERE event_uid=?");
const prevUser = db.prepare(`SELECT event_uid, created_at, encrypted_raw_ref AS ref FROM session_events
  WHERE session_uid=? AND role='user' AND created_at < ? AND event_uid <> ?
  ORDER BY created_at DESC LIMIT 1`);
const recentUsers = db.prepare(`SELECT encrypted_raw_ref AS ref FROM session_events
  WHERE session_uid=? AND role='user' AND created_at < ? ORDER BY created_at DESC LIMIT 4`);

async function readRef(ref) {
  try { return String(await blobs.read(ref) ?? ""); } catch { return ""; }
}

const blockCache = new Map();
async function blockFor(project) {
  if (blockCache.has(project)) return blockCache.get(project);
  let parsed = null;
  try {
    const text = await readFile(path.join(project, ".agent/rules/feedback-loop.md"), "utf8");
    const start = text.indexOf("<!-- afl:rules:start -->") + "<!-- afl:rules:start -->".length;
    const end = text.indexOf("<!-- afl:rules:end -->");
    if (start > 0 && end > start) parsed = parseLayeredBlock(text.slice(start, end).trim());
  } catch {}
  blockCache.set(project, parsed);
  return parsed;
}

function expandedAt(project, family, atMs) {
  return telemetry.some((entry) => entry.projectId === project
    && Math.abs(entry.at - atMs) <= 15_000
    && entry.expanded.includes(family));
}

let withLesson = 0;
let atMistakeTurn = 0;
let atComplaintTurn = 0;
let atEither = 0;
let atNeither = 0;
let referentRecovered = 0;
let referentLost = 0;

for (const c of complaints) {
  if (publishedBefore.get(c.family_key, c.created_at).c === 0) continue;
  withLesson++;
  const complaintAt = Date.parse(c.se_at);
  const prev = prevUser.get(c.session_uid, c.se_at, c.event_uid);
  const mistakeAt = prev ? Date.parse(prev.created_at) : NaN;
  const hitComplaint = expandedAt(c.project_id, c.family_key, complaintAt);
  const hitMistake = Number.isFinite(mistakeAt)
    && expandedAt(c.project_id, c.family_key, mistakeAt);
  if (hitMistake) atMistakeTurn++;
  if (hitComplaint) atComplaintTurn++;
  if (hitMistake || hitComplaint) atEither++;
  else atNeither++;

  // 模拟修复：把被投诉的助手回复（referent）加入规则块匹配文本。
  const parsed = await blockFor(c.project_id);
  if (!parsed) continue;
  const complaintText = await readRef(c.ref);
  const referentText = (c.referent_event_uid ? await readRef(refStmt.get(c.referent_event_uid)?.ref) : "")
    .slice(-1600);
  const users = [];
  for (const row of recentUsers.all(c.session_uid, c.se_at)) users.push(await readRef(row.ref));
  const context = users.join(" ");
  const base = context ? `${context} ${complaintText} ${complaintText}` : complaintText;
  const keysOf = (prompt) => selectL1Sections({ l1: parsed.l1, prompt }).selected
    .map((section) => section.familyKey);
  const before = keysOf(base).includes(c.family_key);
  const after = keysOf(referentText ? `${base} ${referentText}` : base).includes(c.family_key);
  if (!before && after) referentRecovered++;
  if (before && !after) referentLost++;
}

const pct = (part, total) => (total ? `${Math.round((part / total) * 100)}%` : "0%");

if (asJson) {
  console.log(JSON.stringify({
    windowDays: WINDOW_DAYS,
    withLesson,
    atMistakeTurn,
    atComplaintTurn,
    atEither,
    atNeither,
    referentRecovered,
    referentLost
  }, null, 2));
} else {
  console.log(`=== 投诉时教训是否已提前注入（最近 ${WINDOW_DAYS} 天）===`);
  console.log(`有已发布教训的投诉轮: ${withLesson}\n`);
  console.log(`出错轮注入（模型动手前已看到）: ${atMistakeTurn}  ${pct(atMistakeTurn, withLesson)}`);
  console.log(`投诉轮注入（投诉发生时才看到）: ${atComplaintTurn}  ${pct(atComplaintTurn, withLesson)}`);
  console.log(`至少一轮注入:                    ${atEither}  ${pct(atEither, withLesson)}`);
  console.log(`都未注入:                        ${atNeither}  ${pct(atNeither, withLesson)}`);
  console.log(`\n把被投诉的助手回复加入匹配文本后:`);
  console.log(`  补回命中: ${referentRecovered}   丢失: ${referentLost}`);
}
