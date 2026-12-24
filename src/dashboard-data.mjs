/**
 * Turns the store's injection records into the numbers a dashboard shows.
 *
 * Three sources, each answering a different question:
 *
 *   - reflection_emissions — which lesson reached which session, and when.
 *     The rules-block channel refreshes emitted_at on every later turn while
 *     selected_at stays at the first delivery, so "first shown" is the earlier
 *     of the two and "last shown" is the later.
 *   - reviewer_jobs (complaints) — when the same family came back. A complaint
 *     in the SAME session after the lesson was already shown there is the one
 *     failure signal this system can attribute: the lesson was on screen and
 *     the same complaint happened anyway.
 *   - injection telemetry — one row per prompt the rules block ran on: whether
 *     lesson text was expanded, how many bytes went out, full or index mode.
 *
 * What it deliberately does NOT do is call "no recurrence" effectiveness. A
 * family that was injected and then never came up again might have prevented
 * something or might never have been tested. The lifecycle states keep those
 * apart, and the snapshot reports them as states, not as a verdict.
 */
import path from "node:path";

import { classifyProject } from "./reflection-lifecycle.mjs";

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_WINDOW_DAYS = 7;
const DEFAULT_DAILY_DAYS = 14;
const DEFAULT_FEED_LIMIT = 50;
const DEFAULT_SESSION_LIMIT = 30;
const SEVERITY_RANK = Object.freeze({ Blocker: 4, Critical: 3, Major: 2, Minor: 1 });

function parseTime(value) {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function pickSeverity(left, right) {
  if (!right) return left ?? null;
  if (!left) return right;
  return (SEVERITY_RANK[right] ?? 0) > (SEVERITY_RANK[left] ?? 0) ? right : left;
}

/**
 * Readable name for a reflection document: the slug between the timestamp and
 * the hash suffix of "<timestamp>-<slug>-<hash>.md".
 */
export function documentTitle(documentPath) {
  const base = path.basename(String(documentPath ?? "")).replace(/\.md$/u, "");
  const withoutStamp = base.replace(/^\d{8}-\d{6}-/u, "");
  const withoutHash = withoutStamp.replace(/-[a-f0-9]{12}$/u, "");
  const title = withoutHash.replace(/-/gu, " ").trim();
  return title || base || "(unknown)";
}

/** The short, human-scannable tail of a session uid ("claude:default:<uuid>"). */
export function shortSession(sessionUid) {
  const text = String(sessionUid ?? "");
  const tail = text.split(":").pop() ?? text;
  return tail.length > 8 ? tail.slice(0, 8) : tail;
}

/**
 * Readable title from a reflection document's first heading. Published
 * documents lead with "# 反思报告：…" (or a plain "# …"), which is the only
 * human text a hash-named document carries — half the live documents have a
 * hex slug instead of a readable one.
 */
export function firstHeadingTitle(text) {
  const line = String(text ?? "").split("\n").find((entry) => entry.trim().startsWith("# "));
  if (!line) return null;
  const title = line.replace(/^#\s+/u, "").replace(/^反思报告[：:]\s*/u, "").trim();
  return title || null;
}

function projectName(projectId) {
  if (!projectId || projectId === "(unknown)") return "(未知项目)";
  return path.basename(projectId) || projectId;
}

export function buildDashboardSnapshot({
  emissions = [],
  complaints = [],
  telemetry = [],
  now = Date.now(),
  windowDays = DEFAULT_WINDOW_DAYS,
  dailyDays = DEFAULT_DAILY_DAYS,
  feedLimit = DEFAULT_FEED_LIMIT,
  sessionLimit = DEFAULT_SESSION_LIMIT
} = {}) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const safeWindowDays = Number.isSafeInteger(windowDays) && windowDays > 0
    ? windowDays
    : DEFAULT_WINDOW_DAYS;
  const safeDailyDays = Number.isSafeInteger(dailyDays) && dailyDays > 0
    ? dailyDays
    : DEFAULT_DAILY_DAYS;
  const cutoff = nowMs - safeWindowDays * DAY_MS;

  // Normalise emissions into delivery rows. `selected_at` is the first time the
  // document was recorded for this session/epoch (rules-block rows keep it
  // while emitted_at advances); `emitted_at` is the latest actual delivery.
  const rows = [];
  for (const row of emissions) {
    const emittedAt = parseTime(row.emitted_at);
    const selectedAt = parseTime(row.selected_at);
    const times = [emittedAt, selectedAt].filter((value) => value !== null);
    if (!times.length) continue;
    const firstMs = Math.min(...times);
    const lastMs = Math.max(...times);
    rows.push({
      documentPath: row.document_path ?? "",
      familyId: row.family_id ?? "",
      family: row.family_key || row.family_id || "(unknown)",
      severity: row.final_severity ?? null,
      sessionUid: row.session_uid ?? null,
      projectId: row.project_id ?? null,
      cli: row.cli ?? null,
      channel: row.task_fingerprint === "rules-block" ? "rules-block" : "selection",
      firstMs,
      lastMs
    });
  }

  // One pair per (session, family): the unit that "was the lesson shown and
  // did the complaint come back in the same conversation" is asked about.
  const pairs = new Map();
  for (const row of rows) {
    const key = `${row.sessionUid ?? ""}::${row.family}`;
    let pair = pairs.get(key);
    if (!pair) {
      pair = {
        sessionUid: row.sessionUid,
        family: row.family,
        firstMs: row.firstMs,
        lastMs: row.lastMs,
        recurred: false,
        severity: row.severity,
        projectId: row.projectId,
        cli: row.cli
      };
      pairs.set(key, pair);
    } else {
      pair.firstMs = Math.min(pair.firstMs, row.firstMs);
      pair.lastMs = Math.max(pair.lastMs, row.lastMs);
      pair.severity = pickSeverity(pair.severity, row.severity);
    }
  }

  const complaintRows = [];
  for (const row of complaints) {
    const family = row.family_key;
    const createdAt = parseTime(row.created_at);
    if (!family || createdAt === null) continue;
    complaintRows.push({
      family,
      sessionUid: row.session_uid ?? null,
      projectId: row.project_id ?? null,
      createdAt
    });
    if (row.session_uid) {
      const pair = pairs.get(`${row.session_uid}::${family}`);
      // A complaint before the lesson was shown in this session is what
      // produced the lesson, not a recurrence.
      if (pair && createdAt > pair.firstMs) pair.recurred = true;
    }
  }

  // Lifecycle uses the FIRST delivery time in each session, so a complaint
  // between the first and last rules-block turn is not missed.
  const lifecycle = classifyProject({
    emissions: rows.map((row) => ({
      family: row.family,
      session_uid: row.sessionUid,
      emitted_at: new Date(row.firstMs).toISOString()
    })),
    complaints: complaintRows.map((row) => ({
      family: row.family,
      session_uid: row.sessionUid,
      created_at: new Date(row.createdAt).toISOString()
    })),
    now: nowMs
  });

  const familyStats = new Map();
  for (const row of rows) {
    let entry = familyStats.get(row.family);
    if (!entry) {
      entry = { family: row.family, severity: null, deliveries: 0, sessions: new Set() };
      familyStats.set(row.family, entry);
    }
    entry.deliveries += 1;
    if (row.sessionUid) entry.sessions.add(row.sessionUid);
    entry.severity = pickSeverity(entry.severity, row.severity);
  }

  const families = lifecycle.families
    .filter((detail) => familyStats.has(detail.family))
    .map((detail) => {
      const stats = familyStats.get(detail.family);
      return {
        family: detail.family,
        severity: stats.severity,
        state: detail.state,
        deliveries: stats.deliveries,
        sessions: stats.sessions.size,
        recurrences: detail.recurrences ?? 0,
        firstDeliveredAt: detail.firstDeliveredAt ?? null,
        lastDeliveredAt: detail.lastDeliveredAt ?? null,
        observedDays: detail.observedDays ?? 0,
        silentDays: detail.silentDays ?? 0,
        weight: detail.weight ?? 1
      };
    })
    .sort((left, right) => (right.deliveries - left.deliveries)
      || (right.recurrences - left.recurrences)
      || left.family.localeCompare(right.family));

  // Daily series: the last N UTC days, oldest first, zero-filled.
  const end = new Date(nowMs);
  const startOfToday = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  const daily = [];
  for (let index = safeDailyDays - 1; index >= 0; index -= 1) {
    daily.push({
      date: new Date(startOfToday - index * DAY_MS).toISOString().slice(0, 10),
      emissions: 0
    });
  }
  const dailyByDate = new Map(daily.map((entry) => [entry.date, entry]));
  for (const row of rows) {
    const date = new Date(row.lastMs).toISOString().slice(0, 10);
    const entry = dailyByDate.get(date);
    if (entry) entry.emissions += 1;
  }

  const feed = [...rows]
    .sort((left, right) => right.lastMs - left.lastMs)
    .slice(0, feedLimit)
    .map((row) => {
      const pair = pairs.get(`${row.sessionUid ?? ""}::${row.family}`);
      return {
        at: new Date(row.lastMs).toISOString(),
        firstAt: new Date(row.firstMs).toISOString(),
        project: row.projectId,
        projectName: projectName(row.projectId),
        session: row.sessionUid,
        sessionShort: shortSession(row.sessionUid),
        cli: row.cli,
        family: row.family,
        severity: row.severity,
        channel: row.channel,
        title: documentTitle(row.documentPath),
        documentPath: row.documentPath,
        outcome: pair?.recurred ? "recurred" : "quiet"
      };
    });

  const sessionMap = new Map();
  for (const row of rows) {
    const uid = row.sessionUid ?? "(unknown)";
    let entry = sessionMap.get(uid);
    if (!entry) {
      entry = {
        sessionUid: uid,
        cli: row.cli,
        projectId: row.projectId,
        families: new Set(),
        recurred: new Set(),
        lastMs: 0
      };
      sessionMap.set(uid, entry);
    }
    entry.families.add(row.family);
    if (row.cli) entry.cli = row.cli;
    if (row.projectId) entry.projectId = row.projectId;
    entry.lastMs = Math.max(entry.lastMs, row.lastMs);
  }
  for (const pair of pairs.values()) {
    if (!pair.recurred) continue;
    const entry = sessionMap.get(pair.sessionUid ?? "(unknown)");
    if (entry) entry.recurred.add(pair.family);
  }
  const sessions = [...sessionMap.values()]
    .sort((left, right) => right.lastMs - left.lastMs)
    .slice(0, sessionLimit)
    .map((entry) => ({
      sessionUid: entry.sessionUid,
      sessionShort: shortSession(entry.sessionUid),
      cli: entry.cli,
      project: entry.projectId,
      projectName: projectName(entry.projectId),
      lastAt: new Date(entry.lastMs).toISOString(),
      families: entry.families.size,
      recurred: entry.recurred.size
    }));

  const windowRows = rows.filter((row) => row.lastMs >= cutoff);
  const windowPairs = [...pairs.values()].filter((pair) => pair.lastMs >= cutoff);
  const recurredPairs = windowPairs.filter((pair) => pair.recurred).length;

  const telemetryRows = telemetry.filter((entry) => {
    const at = parseTime(entry?.at);
    return at !== null && at >= cutoff;
  });
  const hitPrompts = telemetryRows.filter((entry) =>
    Array.isArray(entry.expandedFamilies) && entry.expandedFamilies.length > 0).length;
  const bytes = telemetryRows.reduce((sum, entry) =>
    sum + (Number.isFinite(entry.injectedBytes) ? entry.injectedBytes : 0), 0);
  const modes = { full: 0, compact: 0 };
  for (const entry of telemetryRows) {
    if (entry.mode === "full") modes.full += 1;
    else if (entry.mode === "compact") modes.compact += 1;
  }

  const projectCounts = new Map();
  for (const row of rows) {
    const id = row.projectId ?? "(unknown)";
    projectCounts.set(id, (projectCounts.get(id) ?? 0) + 1);
  }
  const projects = [...projectCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([id, count]) => ({
      id,
      name: projectName(id),
      count
    }));

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowDays: safeWindowDays,
    dailyDays: safeDailyDays,
    totals: {
      emissions: windowRows.length,
      sessions: new Set(windowRows.map((row) => row.sessionUid).filter(Boolean)).size,
      families: new Set(windowRows.map((row) => row.family)).size,
      prompts: telemetryRows.length,
      hitPrompts,
      bytes,
      modes,
      pairs: windowPairs.length,
      recurredPairs,
      quietPairs: windowPairs.length - recurredPairs,
      states: lifecycle.totals.byState,
      allTime: {
        emissions: rows.length,
        sessions: sessionMap.size,
        families: familyStats.size
      }
    },
    daily,
    feed,
    families,
    sessions,
    projects
  };
}
