import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { createConvergenceStoreApi } from "./convergence-store.mjs";
import { NO_LESSON_REASON_CODES } from "./reviewer-result.mjs";

import {
  CONVERGENCE_SCHEMA_SQL,
  REVIEWER_FAMILY_KEY_SQL,
  REVIEWER_SEVERITY_SQL,
  CONTROL_SCHEMA_SIGNATURE,
  CONTROL_SCHEMA_SQL_SIGNATURE,
  CONTROL_SCHEMA_V1_SIGNATURE,
  CONTROL_SCHEMA_V1_SQL_SIGNATURE,
  SCHEMA_SQL,
  SCHEMA_VERSION
} from "./control-schema.mjs";

const require = createRequire(import.meta.url);
let DatabaseSync;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const MAX_SQLITE_BUSY_TIMEOUT_MS = 60_000;
const MAX_CONTEXT_EPOCH = 2_147_483_647;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const FAMILY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const NO_LESSON_REASON_CODE_SET = new Set(NO_LESSON_REASON_CODES);
const TIMEZONE_TIMESTAMP = /(?:Z|[+-]\d{2}:\d{2})$/iu;
const MAX_REVIEW_ATTEMPTS = 3;
const DEFAULT_REVIEW_LEASE_MS = 185_000;
const REVIEW_RETRY_DELAYS_MS = Object.freeze([30_000, 120_000]);
const REVIEW_FAILURE_CODES = new Set([
  "provider_unavailable",
  "provider_timeout",
  "provider_invalid",
  "context_invalid",
  "lease_lost",
  "publication_failed",
  "publication_collision"
]);
const CAPTURE_FAIL_OPEN_META_KEY = "capture_fail_open_log";
const MAX_CAPTURE_FAIL_OPEN_RECORDS = 50;
const MAX_RECOVERABLE_REVIEW_JOBS = 8;
const MAX_PRIOR_REVIEW_EVENTS = 6;
const MAX_FOLLOWING_REVIEW_EVENTS = 2;
// How many earlier project messages are scanned when looking for the rule this
// incident broke. Wider than the window the reviewer receives: the requirement
// may be months old, and it has to survive ranking against recent chatter before
// it can be selected.
const PROJECT_PRIOR_SCAN_LIMIT = 64;
const FAMILY_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const EXECUTION_MONITOR_META_PREFIX = "execution_monitor:v1:";
// Why a review declined to publish. Kept in store_meta rather than a new column
// on review_job_events: the row is one record per job, read only by the status
// report, and adding it here avoids a schema migration for a reporting field.
// Bounded and capped, because these accumulate one per declined review.
const REVIEW_DECLINE_META_PREFIX = "review_decline:v1:";
const REVIEW_DECLINE_MAX_STORED = 256;
const REVIEW_DECLINE_MAX_TEXT = 600;
// Why a review FAILED, not why it declined.
//
// A failure used to record only its code — provider_invalid — which says a
// review broke but never what broke. Measured on a live project: 153 reviews
// failed on provider_invalid over three weeks and the cause could not be
// recovered from any stored record, so every diagnosis of it was a guess. The
// message is the evidence, so it is kept even though it is diagnostic prose
// rather than a fact about the user.
const REVIEW_FAILURE_META_PREFIX = "review_failure:v1:";
const REVIEW_FAILURE_MAX_STORED = 256;
const REVIEW_FAILURE_MAX_TEXT = 500;
// What rules block this session has already been sent, and when it was last
// sent in full.
//
// Kept in store_meta for the same reason as the decline ring: this is a
// per-session delivery record, not something queries join on, and adding it as
// a column would force a schema migration for a reporting detail.
//
// Capped, because one row per session accumulates. The cap is generous next to
// REVIEW_DECLINE_MAX_STORED: losing a row costs one extra full injection, while
// losing the whole ledger would restore the repeated-injection problem this
// exists to fix.
const INJECTION_LEDGER_META_PREFIX = "rules_injection:v1:";
// Which families a PreToolUse injection has already shown in this session.
//
// A tool loop runs dozens of commands. Without this, the same lesson arrives on
// every `ssh`, `git`, `npm` call in a row — the repeated-injection problem this
// project already spent a round fixing on the prompt channel, where a 6 KB block
// went out 36 times in one session. Keyed by session, storing the family keys
// only: the text is in the block, and the ledger exists to prevent a repeat, not
// to reconstruct what was sent.
const TOOL_INJECTION_META_PREFIX = "tool_injection:v1:";
const INJECTION_LEDGER_MAX_STORED = 2_048;
// The task fingerprint a rules-block delivery row carries.
//
// It is a sentinel, not a fingerprint: the block delivers the same lesson to
// every turn of a session, and a per-turn key would write one row per turn. A
// value no host can supply collapses the row to (document, session, epoch) under
// the table's existing unique key, so the ledger stays bounded without a new
// column or a migration. It is also readable in the ledger as what it is.
const RULES_BLOCK_TASK_FINGERPRINT = "rules-block";
// What each prompt actually received from the rules block.
//
// This is the record that makes "did the matching work" answerable after the
// fact. The hook already computes it — which families were expanded, at what
// score, how many bytes went out — but only ever wrote it to a debug log that
// production never enables, so every change to the selection had to be judged
// on a 47-row hand-labelled corpus instead of on real traffic. Measured: that
// corpus has 11 rows whose text appears verbatim in the documents being
// searched, so its numbers were optimistic by ~17pp and nothing could be
// trusted to within less than that.
//
// Append-only and capped: one row per prompt accumulates quickly, and the value
// is in the recent past, not the whole history.
const INJECTION_TELEMETRY_META_PREFIX = "injection_telemetry:v1:";
const INJECTION_TELEMETRY_MAX_STORED = 4_096;
const EXECUTION_MONITOR_MAX_STORED = 128;
const EXECUTION_MONITOR_MAX_TOOLS = 64;
const EXECUTION_MONITOR_MAX_TARGETS = 64;
// A direction correction is dispatched, then either answered or given up on.
const EXECUTION_DIAGNOSIS_STATES = new Set(["pending", "ready", "failed"]);
// How many times a run may correct its own direction before a person is asked.
// Two automatic corrections that did not converge is evidence that the problem
// is the plan rather than the execution, and a third self-correction would only
// be a faster way of arriving at the same place.
const EXECUTION_MAX_SELF_CORRECTIONS = 2;
// Escalation without a verdict: how many blocks this run may absorb before the
// direction goes to a person. Each block hands over an instruction to stop and
// attribute; an agent that complies stops writing, so a further write means the
// instruction was read and not followed. Two blocks past the first are allowed
// for writes already in flight when the first one landed — past that, repeating
// the same text a fourth time is not going to work either.
const EXECUTION_MAX_GUARDED_BLOCKS = 3;
const EXECUTION_MONITOR_CLIS = new Set(["codex", "claude", "gemini"]);
const DESIGN_PERMIT_META_PREFIX = "design_permit:";
const READ_ONLY_SOURCE_SUFFIXES = Object.freeze(["", "-wal", "-shm", "-journal"]);
const MAX_READ_ONLY_SNAPSHOT_BYTES = 512 * 1024 * 1024;
const READ_ONLY_COPY_CHUNK_BYTES = 64 * 1024;
const CAPTURE_IDENTITY_FIELDS = Object.freeze([
  "event_uid",
  "source_provider",
  "session_uid",
  "context_epoch",
  "source_namespace",
  "source_id",
  "source_event_id",
  "source_offset",
  "capture_source",
  "native_turn_id",
  "source_timestamp",
  "role",
  "referent_event_uid",
  "content_hash",
  "completeness"
]);
export const CONTROL_STORE_UNAVAILABLE = "control_store_unavailable";
export const CONTROL_SCHEMA_MISMATCH = "control_schema_mismatch";

export class ControlStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function nowIso(now) {
  return now().toISOString();
}

function unavailable() {
  return new ControlStoreError(CONTROL_STORE_UNAVAILABLE, CONTROL_STORE_UNAVAILABLE);
}

function requireDatabase() {
  if (!DatabaseSync) throw unavailable();
}

function assertOwned(info, label) {
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new ControlStoreError(CONTROL_STORE_UNAVAILABLE, `${label} must be owned by the current user`);
  }
}

function ensurePrivateDirectory(directory, label) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) throw unavailable();
  assertOwned(info, label);
  chmodSync(directory, 0o700);
}

function assertExistingPrivateDirectory(directory, label) {
  let info;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") throw unavailable();
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o077) !== 0) throw unavailable();
  assertOwned(info, label);
}

function assertExistingPrivateDatabase(file) {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") throw unavailable();
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o077) !== 0) throw unavailable();
  assertOwned(info, "control database");
}

function assertNoSymlinkPathComponents(target, anchor) {
  const resolved = path.resolve(target);
  const root = path.resolve(anchor);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw unavailable();
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory() || (rootInfo.mode & 0o022) !== 0) throw unavailable();
  assertOwned(rootInfo, "control home");
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") throw unavailable();
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o022) !== 0) throw unavailable();
    assertOwned(info, "control path component");
  }
}

function assertControlDatabasePath(paths) {
  if (!paths?.home || !paths?.dataRoot || !paths?.controlDatabase) throw new TypeError("paths.home, paths.dataRoot and paths.controlDatabase are required");
  const home = path.resolve(paths.home);
  const dataRoot = path.resolve(paths.dataRoot);
  if (dataRoot !== path.join(home, ".agent", "feedback-loop-data")) throw unavailable();
  const storeRoot = path.join(dataRoot, "store");
  const expected = path.join(storeRoot, "control.sqlite3");
  if (path.resolve(paths.controlDatabase) !== expected) throw unavailable();
  assertNoSymlinkPathComponents(storeRoot, home);
  assertExistingPrivateDirectory(dataRoot, "data root");
  assertExistingPrivateDirectory(storeRoot, "control store directory");
  assertExistingPrivateDatabase(expected);
}

function readOnlySourceIdentity(info) {
  return Object.freeze({
    dev: String(info.dev),
    ino: String(info.ino),
    size: String(info.size),
    mode: String(info.mode),
    uid: String(info.uid),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs)
  });
}

function sameReadOnlyIdentity(left, right) {
  return Object.keys(left).every((key) => left[key] === right[key]);
}

function readOnlySnapshotFailure() {
  throw unavailable();
}

function openReadOnlySourceMember(databaseFile, suffix, required) {
  const source = `${databaseFile}${suffix}`;
  let fd;
  try {
    fd = openSync(source, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return null;
    readOnlySnapshotFailure();
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || (info.mode & 0o077n) !== 0n) readOnlySnapshotFailure();
    if (typeof process.getuid === "function" && info.uid !== BigInt(process.getuid())) {
      readOnlySnapshotFailure();
    }
    if (info.size < 0n || info.size > BigInt(MAX_READ_ONLY_SNAPSHOT_BYTES)) {
      readOnlySnapshotFailure();
    }
    return Object.freeze({ suffix, source, fd, identity: readOnlySourceIdentity(info) });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function openReadOnlySourceSet(databaseFile) {
  const members = [];
  try {
    for (const suffix of READ_ONLY_SOURCE_SUFFIXES) {
      const member = openReadOnlySourceMember(databaseFile, suffix, suffix === "");
      if (member) members.push(member);
    }
    const totalBytes = members.reduce((sum, member) => {
      const size = BigInt(member.identity.size);
      return sum + size;
    }, 0n);
    if (totalBytes > BigInt(MAX_READ_ONLY_SNAPSHOT_BYTES)) readOnlySnapshotFailure();
    return members;
  } catch (error) {
    for (const member of members) closeSync(member.fd);
    throw error;
  }
}

function closeReadOnlySourceSet(members) {
  for (const member of members) {
    try { closeSync(member.fd); } catch {}
  }
}

function hashReadOnlyHandle(fd) {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_ONLY_COPY_CHUNK_BYTES);
  let position = 0;
  while (true) {
    const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, position);
    if (bytesRead === 0) break;
    digest.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    if (!Number.isSafeInteger(position) || position > MAX_READ_ONLY_SNAPSHOT_BYTES) {
      readOnlySnapshotFailure();
    }
  }
  return digest.digest("hex");
}

function fingerprintReadOnlySourceSet(members) {
  return Object.freeze(members.map((member) => {
    const before = readOnlySourceIdentity(fstatSync(member.fd, { bigint: true }));
    if (!sameReadOnlyIdentity(member.identity, before)) readOnlySnapshotFailure();
    const digest = hashReadOnlyHandle(member.fd);
    const after = readOnlySourceIdentity(fstatSync(member.fd, { bigint: true }));
    if (!sameReadOnlyIdentity(before, after)) readOnlySnapshotFailure();
    const current = lstatSync(member.source, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink()
        || !sameReadOnlyIdentity(after, readOnlySourceIdentity(current))) {
      readOnlySnapshotFailure();
    }
    return Object.freeze({ suffix: member.suffix, identity: after, digest });
  }));
}

function sameReadOnlyFingerprint(left, right) {
  return left.length === right.length && left.every((member, index) => {
    const other = right[index];
    return member.suffix === other?.suffix
      && member.digest === other.digest
      && sameReadOnlyIdentity(member.identity, other.identity);
  });
}

function currentReadOnlySourceFingerprint(databaseFile) {
  const members = openReadOnlySourceSet(databaseFile);
  try {
    return fingerprintReadOnlySourceSet(members);
  } finally {
    closeReadOnlySourceSet(members);
  }
}

function copyReadOnlySourceMember(member, destination) {
  let destinationFd;
  try {
    destinationFd = openSync(
      destination,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    const destinationInfo = fstatSync(destinationFd, { bigint: true });
    if (!destinationInfo.isFile() || (destinationInfo.mode & 0o077n) !== 0n) {
      readOnlySnapshotFailure();
    }
    const sourceBefore = readOnlySourceIdentity(fstatSync(member.fd, { bigint: true }));
    if (!sameReadOnlyIdentity(member.identity, sourceBefore)) readOnlySnapshotFailure();
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(READ_ONLY_COPY_CHUNK_BYTES);
    let position = 0;
    while (true) {
      const bytesRead = readSync(member.fd, buffer, 0, buffer.byteLength, position);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) {
        const bytesWritten = writeSync(
          destinationFd, buffer, written, bytesRead - written, position + written
        );
        if (bytesWritten <= 0) readOnlySnapshotFailure();
        written += bytesWritten;
      }
      position += bytesRead;
      if (!Number.isSafeInteger(position) || position > MAX_READ_ONLY_SNAPSHOT_BYTES) {
        readOnlySnapshotFailure();
      }
    }
    fsyncSync(destinationFd);
    const sourceAfter = readOnlySourceIdentity(fstatSync(member.fd, { bigint: true }));
    if (!sameReadOnlyIdentity(sourceBefore, sourceAfter)) readOnlySnapshotFailure();
    return digest.digest("hex");
  } finally {
    if (destinationFd !== undefined) closeSync(destinationFd);
  }
}

function createReadOnlyControlSnapshot(databaseFile, logger) {
  const snapshotRoot = mkdtempSync(path.join(tmpdir(), "afl-control-read-"));
  const snapshotId = path.basename(snapshotRoot);
  const snapshotDatabase = path.join(snapshotRoot, "control.sqlite3");
  let members = [];
  try {
    chmodSync(snapshotRoot, 0o700);
    const rootInfo = lstatSync(snapshotRoot, { bigint: true });
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (rootInfo.mode & 0o077n) !== 0n
        || (typeof process.getuid === "function" && rootInfo.uid !== BigInt(process.getuid()))) {
      readOnlySnapshotFailure();
    }
    logger(Object.freeze({
      action: "read_only_snapshot_started", state: "copying", snapshotId
    }));
    members = openReadOnlySourceSet(databaseFile);
    const before = fingerprintReadOnlySourceSet(members);
    for (const [index, member] of members.entries()) {
      const copiedDigest = copyReadOnlySourceMember(
        member, `${snapshotDatabase}${member.suffix}`
      );
      if (copiedDigest !== before[index].digest) readOnlySnapshotFailure();
    }
    logger(Object.freeze({
      action: "read_only_snapshot_copied", state: "verifying", snapshotId
    }));
    const after = fingerprintReadOnlySourceSet(members);
    if (!sameReadOnlyFingerprint(before, after)) readOnlySnapshotFailure();
    const current = currentReadOnlySourceFingerprint(databaseFile);
    if (!sameReadOnlyFingerprint(before, current)) readOnlySnapshotFailure();
    logger(Object.freeze({
      action: "read_only_snapshot_verified", state: "ready", snapshotId
    }));
    return Object.freeze({ snapshotRoot, snapshotDatabase, snapshotId });
  } catch (error) {
    rmSync(snapshotRoot, { recursive: true, force: true });
    if (error instanceof ControlStoreError) throw error;
    throw unavailable();
  } finally {
    closeReadOnlySourceSet(members);
  }
}

function assertString(value, field, maxLength = 4096) {
  if (typeof value !== "string" || !value || value.length > maxLength) {
    throw new TypeError(`${field} must be a bounded non-empty string`);
  }
  return value;
}

function assertOptionalString(value, field, maxLength = 4096) {
  if (value === null || value === undefined) return null;
  return assertString(value, field, maxLength);
}

function assertMilliseconds(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a bounded non-negative integer`);
  }
  return value;
}

function assertLimit(value, field, defaultValue, maximum) {
  const resolved = value ?? defaultValue;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new TypeError(`${field} must be a bounded non-negative integer`);
  }
  return Math.min(resolved, maximum);
}

function explicitNow(value, fallback, field = "now") {
  const resolved = value === undefined ? fallback() : value;
  const date = new Date(resolved);
  if (!Number.isFinite(date.getTime())) throw new TypeError(`${field} must be a valid date`);
  return date;
}

function timezoneTimestamp(value, field) {
  if (typeof value !== "string" || !TIMEZONE_TIMESTAMP.test(value)) {
    throw new TypeError(`${field} must include a timezone`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new TypeError(`${field} must be a valid timestamp`);
  return new Date(milliseconds).toISOString();
}

function requiredEpoch(value, field) {
  const epoch = assertOptionalEpoch(value, field);
  if (epoch === null) throw new TypeError(`${field} is required`);
  return epoch;
}

function emissionId(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("emissionId must be a positive integer");
  }
  return value;
}

function reviewCandidateCollision() {
  return new ControlStoreError("review_candidate_collision", "review candidate collision");
}

function reviewLeaseLost() {
  return new ControlStoreError("review_lease_lost", "review lease lost");
}

function executionProbeLeaseLost() {
  return new ControlStoreError("execution_probe_lease_lost", "execution probe lease lost");
}

function executionMonitorId(value) {
  const monitorId = assertString(value, "monitorId", 64);
  if (!SHA256_PATTERN.test(monitorId)) throw new TypeError("monitorId must be an opaque sha256");
  return monitorId;
}

const VALID_DESIGN_PERMIT_SOURCES = new Set(["comet", "openspec", "convention"]);

function validateDesignPermit(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.phase !== "string" || !value.phase) return null;
  if (!VALID_DESIGN_PERMIT_SOURCES.has(value.source)) return null;
  return { phase: value.phase, source: value.source };
}

function executionMonitorState(value, monitorId) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || value.monitorId !== monitorId
      || !EXECUTION_MONITOR_CLIS.has(value.cli)
      || !Number.isSafeInteger(value.count) || value.count < 0 || value.count > MAX_CONTEXT_EPOCH
      || typeof value.overLimit !== "boolean"
      || !value.seenTools || typeof value.seenTools !== "object" || Array.isArray(value.seenTools)
      || (value.rework !== undefined
          && (!value.rework || typeof value.rework !== "object" || Array.isArray(value.rework)))) {
    throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
  }
  const seenTools = {};
  for (const [label, seen] of Object.entries(value.seenTools)) {
    if (label.length < 1 || label.length > 64 || !/^[A-Za-z0-9_.:-]+$/u.test(label)
        || !Number.isSafeInteger(seen) || seen < 0 || seen > MAX_CONTEXT_EPOCH) {
      throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
    }
    seenTools[label] = seen;
  }
  const rework = {};
  for (const [target, seen] of Object.entries(value.rework ?? {})) {
    if (!/^[a-f0-9]{1,64}$/u.test(target)
        || !Number.isSafeInteger(seen) || seen < 0 || seen > MAX_CONTEXT_EPOCH) {
      throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
    }
    rework[target] = seen;
  }
  // How many times the direction has already been corrected in this session,
  // and the verdict currently being waited on or delivered.
  const corrections = value.corrections ?? 0;
  if (!Number.isSafeInteger(corrections) || corrections < 0 || corrections > MAX_CONTEXT_EPOCH) {
    throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
  }
  // Blocks absorbed in this session. Defaults to 0 so a record written by an
  // older runtime stays readable rather than tripping the invalid-state path.
  const blocks = value.blocks ?? 0;
  if (!Number.isSafeInteger(blocks) || blocks < 0 || blocks > MAX_CONTEXT_EPOCH) {
    throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
  }
  let diagnosis = null;
  if (value.diagnosis !== undefined && value.diagnosis !== null) {
    const source = value.diagnosis;
    if (!source || typeof source !== "object" || Array.isArray(source)
        || !EXECUTION_DIAGNOSIS_STATES.has(source.state)) {
      throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
    }
    diagnosis = {
      state: source.state,
      requestedAt: assertOptionalString(source.requestedAt, "requestedAt", 64),
      verdict: assertOptionalString(source.verdict, "verdict", 4096)
    };
  }
  // Soft-signal advisories count. Defaults to 0 for older records.
  const advisories = value.advisories ?? 0;
  if (!Number.isSafeInteger(advisories) || advisories < 0 || advisories > MAX_CONTEXT_EPOCH) {
    throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
  }
  // When a verdict was delivered, the next trip should escalate to a hard block.
  const verdictFreePass = value.verdictFreePass === true;
  return {
    monitorId,
    cli: value.cli,
    count: value.count,
    overLimit: value.overLimit,
    seenTools,
    rework,
    corrections,
    blocks,
    advisories,
    verdictFreePass,
    diagnosis
  };
}

function observationKey(provider, sessionUid, contextEpoch, sourceNamespace, sourceId) {
  return JSON.stringify([provider, sessionUid, contextEpoch, sourceNamespace, sourceId]);
}

function observationUid(key) {
  return `observation:${createHash("sha256").update(key).digest("hex")}`;
}

function captureIdentitySignature(identity) {
  return createHash("sha256").update(JSON.stringify([
    ...CAPTURE_IDENTITY_FIELDS.map((field) => identity[field])
  ])).digest("hex");
}

function assertOptionalEpoch(value, field) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONTEXT_EPOCH) {
    throw new TypeError(`${field} must be a bounded positive integer`);
  }
  return value;
}

function assertOptionalSourceOffset(value, field) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a bounded non-negative integer`);
  }
  return value;
}

function collision() {
  return new ControlStoreError("control_observation_collision", "control observation collision");
}

function readAliasGroup(input, aliases, normalize, {
  defaultValue = null,
  conflict = () => new TypeError(`${aliases.join("/")} aliases must identify the same value`)
} = {}) {
  let resolved = defaultValue;
  let supplied = false;
  for (const alias of aliases) {
    const rawValue = input[alias];
    if (rawValue === null || rawValue === undefined) continue;
    const normalizedValue = normalize(rawValue, alias);
    if (supplied && normalizedValue !== resolved) throw conflict();
    resolved = normalizedValue;
    supplied = true;
  }
  return resolved;
}

function normalizedCaptureSource(input, provider, sourceNamespace) {
  return readAliasGroup(
    input,
    ["capture_source", "captureSource"],
    (value, alias) => assertString(value, alias, 256),
    {
      defaultValue: `${provider}:${sourceNamespace}`,
      conflict: () => new TypeError("capture_source and captureSource must identify the same capture source")
    }
  );
}

function normalizedCompleteness(input) {
  return readAliasGroup(
    input,
    ["completeness", "capture_completeness"],
    (value, alias) => assertString(value, alias, 64)
  );
}

function normalizedEncryptedRawRef(input) {
  return readAliasGroup(
    input,
    ["encrypted_raw_ref", "encryptedRawRef"],
    (value, alias) => assertString(value, alias, 4096),
    { conflict: collision }
  );
}

function normalizeSourceTimestamp(value) {
  const timestamp = assertOptionalString(value, "source_timestamp", 128);
  if (timestamp === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)) {
    throw new TypeError("source_timestamp must be an RFC3339 timestamp with an explicit timezone");
  }
  const epoch = Date.parse(timestamp);
  if (!Number.isFinite(epoch)) {
    throw new TypeError("source_timestamp must be an RFC3339 timestamp with an explicit timezone");
  }
  return new Date(epoch).toISOString();
}

export function normalizeCaptureIdentity(input, { requireEventIdentity = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("capture identity input must be an object");
  }
  const provider = assertString(readAliasGroup(
    input,
    ["source_provider", "provider", "cli"],
    (value) => assertString(value, "source_provider", 64)
  ), "source_provider", 64);
  const sessionUid = assertString(readAliasGroup(
    input,
    ["session_uid", "sessionUid"],
    (value) => assertString(value, "session_uid", 512)
  ), "session_uid", 512);
  const contextEpochValue = readAliasGroup(
    input,
    ["context_epoch", "contextEpoch"],
    (value) => assertOptionalEpoch(value, "context_epoch")
  );
  const contextEpoch = assertOptionalEpoch(contextEpochValue, "context_epoch");
  if (requireEventIdentity && contextEpoch === null) {
    throw new TypeError("context_epoch must be a bounded positive integer");
  }
  const sourceEventValue = readAliasGroup(
    input,
    ["source_event_id", "sourceEventId"],
    (value) => assertOptionalString(value, "source_event_id", 1024)
  );
  const sourceEventId = requireEventIdentity
    ? assertString(sourceEventValue, "source_event_id", 1024)
    : assertOptionalString(sourceEventValue, "source_event_id", 1024);
  const sourceNamespaceValue = readAliasGroup(
    input,
    ["source_namespace", "sourceNamespace"],
    (value) => assertString(value, "source_namespace", 128)
  );
  const sourceNamespace = sourceNamespaceValue == null && requireEventIdentity
    ? "hook"
    : assertString(sourceNamespaceValue, "source_namespace", 128);
  const sourceIdValue = readAliasGroup(
    input,
    ["source_id", "sourceId", "observation_source_id"],
    (value) => assertString(value, "source_id", 1024)
  );
  const sourceId = sourceIdValue == null && requireEventIdentity
    ? sourceEventId
    : assertString(sourceIdValue, "source_id", 1024);
  const eventUidValue = readAliasGroup(
    input,
    ["event_uid", "eventUid"],
    (value) => assertOptionalString(value, "event_uid", 512)
  );
  const completenessValue = normalizedCompleteness(input);
  const identity = {
    event_uid: requireEventIdentity
      ? assertString(eventUidValue, "event_uid", 512)
      : assertOptionalString(eventUidValue, "event_uid", 512),
    source_provider: provider,
    session_uid: sessionUid,
    context_epoch: contextEpoch,
    source_namespace: sourceNamespace,
    source_id: sourceId,
    source_event_id: sourceEventId,
    source_offset: readAliasGroup(
      input,
      ["source_offset", "sourceOffset"],
      (value) => assertOptionalSourceOffset(value, "source_offset")
    ),
    capture_source: normalizedCaptureSource(input, provider, sourceNamespace),
    native_turn_id: readAliasGroup(
      input,
      ["native_turn_id", "nativeTurnId", "native_turn"],
      (value) => assertOptionalString(value, "native_turn_id", 512)
    ),
    source_timestamp: readAliasGroup(
      input,
      ["source_timestamp", "sourceTimestamp"],
      (value) => normalizeSourceTimestamp(value)
    ),
    role: assertString(input.role, "role", 64),
    referent_event_uid: readAliasGroup(
      input,
      ["referent_event_uid", "referentEventUid"],
      (value) => assertOptionalString(value, "referent_event_uid", 512)
    ),
    content_hash: assertString(readAliasGroup(
      input,
      ["content_hash", "contentHash"],
      (value) => assertString(value, "content_hash", 128)
    ), "content_hash", 128),
    completeness: requireEventIdentity
      ? assertString(completenessValue, "completeness", 64)
      : assertOptionalString(completenessValue, "completeness", 64)
  };
  return Object.freeze(identity);
}

function eventFields(event) {
  if (!event || typeof event !== "object") throw new TypeError("event must be an object");
  for (const field of ["raw_text", "rawText", "report", "card", "lesson"]) {
    if (event[field] !== undefined && event[field] !== null) throw new TypeError(`raw text field is not allowed: ${field}`);
  }
  const identity = normalizeCaptureIdentity(event, { requireEventIdentity: true });
  const key = observationKey(
    identity.source_provider,
    identity.session_uid,
    identity.context_epoch,
    identity.source_namespace,
    identity.source_id
  );
  if (event.source_identity != null && assertString(event.source_identity, "source_identity", 2048) !== key) throw collision();
  return {
    identity,
    ...identity,
    cli: identity.source_provider,
    project_id: assertOptionalString(event.project_id, "project_id", 1024),
    source_identity: key,
    observation_key: key,
    observation_uid: observationUid(key),
    observation_source_id: identity.source_id,
    encrypted_raw_ref: normalizedEncryptedRawRef(event)
  };
}

export function prepareCapture({ event, rawText }) {
  const fields = eventFields(event);
  const identity = Object.freeze({ ...fields.identity });
  return Object.freeze({
    identity,
    signature: captureIdentitySignature(identity),
    projectId: fields.project_id,
    sourceIdentity: fields.source_identity,
    observationKey: fields.observation_key,
    observationUid: fields.observation_uid,
    suppliedEncryptedRawRef: fields.encrypted_raw_ref,
    blobContentHash: createHash("sha256").update(String(rawText)).digest("hex")
  });
}

function observationFields(input) {
  const identity = normalizeCaptureIdentity(input);
  const key = identity.context_epoch == null ? null : observationKey(
    identity.source_provider,
    identity.session_uid,
    identity.context_epoch,
    identity.source_namespace,
    identity.source_id
  );
  return {
    identity,
    ...identity,
    signature: captureIdentitySignature(identity),
    observation_key: key,
    observation_uid: key == null ? null : observationUid(key),
    encrypted_raw_ref: normalizedEncryptedRawRef(input)
  };
}

function eventObservations(database, fields) {
  const where = fields.context_epoch == null ? "" : " AND o.context_epoch=?";
  return database.prepare(`SELECT o.observation_uid, o.observation_key, o.observation_signature,
      o.observed_event_uid, o.event_uid, o.capture_source, o.observed_at,
      o.source_provider AS observation_source_provider,
      o.session_uid AS observation_session_uid, o.context_epoch AS observation_context_epoch,
      o.source_namespace AS observation_source_namespace, o.source_id AS observation_source_id,
      e.encrypted_raw_ref, e.session_uid, e.context_epoch, e.source_provider, e.source_namespace,
      e.observation_source_id AS event_observation_source_id, e.source_identity, e.role, e.native_turn_id, e.content_hash,
      e.source_timestamp, e.completeness, e.created_at
    FROM event_observations o JOIN session_events e ON e.event_uid=o.event_uid
    WHERE o.source_provider=? AND o.session_uid=? AND o.source_namespace=? AND o.source_id=?${where}`).all(
    fields.source_provider, fields.session_uid, fields.source_namespace, fields.source_id,
    ...(fields.context_epoch == null ? [] : [fields.context_epoch])
  );
}

function eventObservation(database, fields) {
  const rows = eventObservations(database, fields);
  if (rows.length > 1) throw collision();
  return rows[0] || null;
}

function sameEncryptedRawRef(row, fields) {
  return (row.encrypted_raw_ref ?? null) === fields.encrypted_raw_ref;
}

function sameObservationBinding(row, fields) {
  const boundKey = observationKey(
    fields.source_provider,
    fields.session_uid,
    Number(row.observation_context_epoch),
    fields.source_namespace,
    fields.source_id
  );
  return row.observation_key === boundKey
    && row.observation_signature === (fields.signature ?? captureIdentitySignature(fields.identity))
    && (!fields.event_uid || row.observed_event_uid === fields.event_uid)
    && row.observation_source_provider === fields.source_provider
    && row.observation_session_uid === fields.session_uid
    && (fields.context_epoch == null || Number(row.observation_context_epoch) === fields.context_epoch)
    && row.observation_source_namespace === fields.source_namespace
    && row.observation_source_id === fields.source_id
    && row.capture_source === fields.capture_source;
}

function targetCompatibility(fields, timestampFallback) {
  return {
    session_uid: fields.session_uid,
    source_provider: fields.source_provider,
    context_epoch: fields.context_epoch,
    role: fields.role,
    content_hash: fields.content_hash,
    native_turn_id: fields.native_turn_id,
    source_timestamp: fields.source_timestamp ?? timestampFallback,
    completeness: fields.completeness
  };
}

function sameTargetEvent(row, target, {
  exactNativeTurn = false,
  exactTimestamp = false
} = {}) {
  const incomingTimestampValue = target.source_timestamp;
  const persistedTimestampValue = row.source_timestamp ?? row.created_at;
  const incomingTimestamp = Date.parse(incomingTimestampValue);
  const persistedTimestamp = Date.parse(persistedTimestampValue);
  const timestampMatches = exactTimestamp
    ? (row.source_timestamp ?? null) === incomingTimestampValue
    : persistedTimestampValue === incomingTimestampValue
      || (Number.isFinite(incomingTimestamp)
        && Number.isFinite(persistedTimestamp)
        && Math.abs(incomingTimestamp - persistedTimestamp) <= 5 * 60 * 1000);
  const nativeTurnMatches = (row.native_turn_id ?? null) === target.native_turn_id
    || (!exactNativeTurn && row.native_turn_id == null && target.native_turn_id != null);
  return row.session_uid === target.session_uid
    && row.source_provider === target.source_provider
    && (target.context_epoch == null || Number(row.context_epoch) === target.context_epoch)
    && row.role === target.role
    && row.content_hash === target.content_hash
    && nativeTurnMatches
    && timestampMatches
    && (target.completeness == null || row.completeness === target.completeness);
}

function samePreparedCaptureBinding(row, fields) {
  return sameObservationBinding(row, fields)
    && sameTargetEvent(row, targetCompatibility(fields, row.observed_at));
}

function sameObservationTarget(row, fields) {
  return (!fields.event_uid || row.observed_event_uid === fields.event_uid)
    && sameTargetEvent(row, targetCompatibility(fields, fields.source_timestamp), {
      exactNativeTurn: true,
      exactTimestamp: true
    });
}

function requireCompatibleDirectRef(row, fields) {
  if (fields.encrypted_raw_ref !== null && !sameEncryptedRawRef(row, fields)) throw collision();
}

function captureFields(preparedCapture, authoritativeEncryptedRef) {
  if (!preparedCapture || !Object.isFrozen(preparedCapture)
      || !preparedCapture.identity || !Object.isFrozen(preparedCapture.identity)) {
    throw new TypeError("preparedCapture must be a frozen prepared capture");
  }
  const identity = preparedCapture.identity;
  const key = observationKey(
    identity.source_provider,
    identity.session_uid,
    identity.context_epoch,
    identity.source_namespace,
    identity.source_id
  );
  if (preparedCapture.signature !== captureIdentitySignature(identity)
      || preparedCapture.sourceIdentity !== key
      || preparedCapture.observationKey !== key
      || preparedCapture.observationUid !== observationUid(key)) {
    throw collision();
  }
  return {
    identity,
    ...identity,
    signature: preparedCapture.signature,
    cli: identity.source_provider,
    project_id: assertOptionalString(preparedCapture.projectId, "projectId", 1024),
    source_identity: preparedCapture.sourceIdentity,
    observation_key: preparedCapture.observationKey,
    observation_uid: preparedCapture.observationUid,
    observation_source_id: identity.source_id,
    encrypted_raw_ref: authoritativeEncryptedRef
  };
}

function captureResolution(kind, eventRow, observationRow) {
  const eventView = Object.freeze({
    event_uid: eventRow.event_uid,
    session_uid: eventRow.session_uid,
    source_event_id: eventRow.source_event_id,
    source_identity: eventRow.source_identity,
    role: eventRow.role,
    referent_event_uid: eventRow.referent_event_uid ?? null,
    content_hash: eventRow.content_hash,
    encrypted_raw_ref: eventRow.encrypted_raw_ref ?? null,
    completeness: eventRow.completeness
  });
  const observation = Object.freeze({
    observation_uid: observationRow.observation_uid,
    observation_key: observationRow.observation_key,
    observed_event_uid: observationRow.observed_event_uid,
    event_uid: observationRow.event_uid,
    capture_source: observationRow.capture_source
  });
  return {
    kind,
    duplicate: kind !== "new",
    eventUid: eventView.event_uid,
    blobPath: eventView.encrypted_raw_ref,
    eventView,
    observation
  };
}

function withCaptureAliases(resolution) {
  return {
    ...resolution,
    event_uid: resolution.eventUid,
    event: resolution.eventView
  };
}

function createStore(database, now) {
  const transaction = (fn) => {
    database.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;");
    try {
      const result = fn();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch {}
      throw error;
    }
  };

  const insertObservation = (fields, eventUid, timestamp) => {
    database.prepare(`INSERT INTO event_observations
      (observation_uid, observation_key, observation_signature, source_provider, session_uid, context_epoch,
       source_namespace, source_id, observed_event_uid, event_uid, capture_source, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      fields.observation_uid, fields.observation_key, fields.signature,
      fields.source_provider, fields.session_uid, fields.context_epoch,
      fields.source_namespace, fields.observation_source_id,
      fields.event_uid, eventUid, fields.capture_source, timestamp
    );
    return database.prepare("SELECT * FROM event_observations WHERE observation_key=?").get(fields.observation_key);
  };

  const selectCompatibleTargetCandidates = (target, nativeTurnId) => database.prepare(`SELECT e.*
    FROM session_events e
    WHERE e.session_uid = ?
      AND e.source_provider = ?
      AND e.role = ?
      AND e.content_hash = ?
      AND (? IS NULL OR e.context_epoch = ?)
      AND (? IS NULL OR e.completeness = ?)
      AND COALESCE(e.native_turn_id, '') = COALESCE(?, '')
      AND julianday(COALESCE(e.source_timestamp, e.created_at))
          BETWEEN julianday(?) - (5.0 / 1440.0)
              AND julianday(?) + (5.0 / 1440.0)
    ORDER BY COALESCE(e.source_timestamp, e.created_at), e.event_uid
    LIMIT 2`).all(
    target.session_uid, target.source_provider, target.role, target.content_hash,
    target.context_epoch, target.context_epoch,
    target.completeness, target.completeness,
    nativeTurnId, target.source_timestamp, target.source_timestamp
  );

  const compatibleTargetCandidates = (target) => {
    let candidates = selectCompatibleTargetCandidates(target, target.native_turn_id);
    if (!candidates.length && target.native_turn_id != null) {
      candidates = selectCompatibleTargetCandidates(target, null);
    }
    return candidates;
  };

  const resolveOrInsertCapture = ({ preparedCapture, authoritativeEncryptedRef }) => {
    const authoritativeRef = authoritativeEncryptedRef == null
      ? null
      : assertString(authoritativeEncryptedRef, "authoritativeEncryptedRef", 4096);
    const fields = captureFields(preparedCapture, authoritativeRef);
    return transaction(() => {
      const existingObservation = eventObservation(database, fields);
      if (existingObservation) {
        if (!samePreparedCaptureBinding(existingObservation, fields)
            || !sameEncryptedRawRef(existingObservation, fields)) {
          throw collision();
        }
        const eventRow = database.prepare("SELECT * FROM session_events WHERE event_uid=?")
          .get(existingObservation.event_uid);
        return captureResolution("exact_replay", eventRow, existingObservation);
      }

      const byUid = database.prepare("SELECT * FROM session_events WHERE event_uid=?").get(fields.event_uid);
      const byIdentity = database.prepare("SELECT * FROM session_events WHERE source_identity=?").get(fields.source_identity);
      if (byUid || byIdentity) throw collision();

      const existingSession = database.prepare("SELECT cli FROM sessions WHERE session_uid=?").get(fields.session_uid);
      if (existingSession && existingSession.cli !== fields.cli) throw collision();

      const timestamp = nowIso(now);
      const candidates = compatibleTargetCandidates(targetCompatibility(fields, timestamp));
      if (candidates.length === 1 && sameEncryptedRawRef(candidates[0], fields)) {
        const observation = insertObservation(fields, candidates[0].event_uid, timestamp);
        return captureResolution("alias", candidates[0], observation);
      }

      database.prepare(`INSERT INTO sessions
        (session_uid, cli, project_id, context_epoch, started_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_uid) DO UPDATE SET
          project_id=excluded.project_id, context_epoch=excluded.context_epoch,
          updated_at=excluded.updated_at`).run(
        fields.session_uid, fields.cli, fields.project_id, fields.context_epoch, timestamp, timestamp
      );
      database.prepare(`INSERT INTO session_events
        (event_uid, session_uid, context_epoch, source_provider, source_event_id, source_namespace,
         observation_source_id, source_identity, role, referent_event_uid, native_turn_id,
         content_hash, encrypted_raw_ref, completeness, source_timestamp, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        fields.event_uid, fields.session_uid, fields.context_epoch, fields.source_provider,
        fields.source_event_id, fields.source_namespace, fields.observation_source_id,
        fields.source_identity, fields.role, fields.referent_event_uid, fields.native_turn_id,
        fields.content_hash, fields.encrypted_raw_ref, fields.completeness, fields.source_timestamp, timestamp
      );
      const eventRow = database.prepare("SELECT * FROM session_events WHERE event_uid=?").get(fields.event_uid);
      const observation = insertObservation(fields, fields.event_uid, timestamp);
      return captureResolution("new", eventRow, observation);
    });
  };

  const reviewTimestamp = (value) => explicitNow(value, now);
  const getReviewJob = (jobId) => database.prepare("SELECT * FROM reviewer_jobs WHERE job_id=?")
    .get(assertString(jobId, "jobId", 512)) || null;
  const getReflectionEmission = (id) => database.prepare("SELECT * FROM reflection_emissions WHERE id=?")
    .get(emissionId(id)) || null;
  const insertReviewJobEvent = ({ jobId, eventType, reasonCode = null, leaseEpoch = null, timestamp }) => {
    database.prepare(`INSERT INTO review_job_events
      (job_id, event_type, reason_code, lease_epoch, created_at) VALUES (?, ?, ?, ?, ?)`).run(
      jobId,
      assertString(eventType, "eventType", 128),
      assertOptionalString(reasonCode, "reasonCode", 128),
      leaseEpoch,
      timestamp
    );
  };
  const eventContextColumns = `event_uid, session_uid, source_provider, role, referent_event_uid,
    content_hash, encrypted_raw_ref, completeness, source_timestamp, created_at`;
  const recurrenceEventContextColumns = `historic_event.event_uid, historic_event.session_uid,
    historic_event.source_provider, historic_event.role, historic_event.referent_event_uid,
    historic_event.content_hash, historic_event.encrypted_raw_ref, historic_event.completeness,
    historic_event.source_timestamp, historic_event.created_at`;
  const readContextEvent = (eventUid) => {
    if (eventUid === null || eventUid === undefined) return null;
    return database.prepare(`SELECT ${eventContextColumns} FROM session_events WHERE event_uid=?`)
      .get(assertString(eventUid, "eventUid", 512)) || null;
  };
  const requireCurrentReviewLease = ({ jobId, ownerId, leaseEpoch, timestamp }) => {
    const row = database.prepare(`SELECT * FROM reviewer_jobs
      WHERE job_id=? AND state='running' AND owner_id=? AND lease_epoch=?
        AND lease_until IS NOT NULL AND lease_until>?`).get(jobId, ownerId, leaseEpoch, timestamp);
    if (!row) throw reviewLeaseLost();
    return row;
  };

  return {
    ...createConvergenceStoreApi({ database, transaction, now }),
    database,
    getReflectionEmission(id) {
      const row = getReflectionEmission(id);
      return row ? { ...row } : null;
    },
    recordReflectionSelected({ document, familyId, sessionUid, contextEpoch, taskFingerprint }) {
      if (!document || typeof document !== "object" || Array.isArray(document)) {
        throw new TypeError("document must be a selected catalog document");
      }
      const documentPath = assertString(document.path, "document.path", 4096);
      if (!path.isAbsolute(documentPath) || documentPath.includes("\0")) {
        throw new TypeError("document.path must be an absolute path");
      }
      const documentSha256 = assertString(document.documentHash, "document.documentHash", 64);
      if (!SHA256_PATTERN.test(documentSha256)) {
        throw new TypeError("document.documentHash must be an exact lowercase sha256");
      }
      const documentFamilyId = assertString(document.familyId, "document.familyId", 128);
      const safeFamilyId = assertString(familyId, "familyId", 128);
      if (!FAMILY_ID_PATTERN.test(documentFamilyId) || !FAMILY_ID_PATTERN.test(safeFamilyId)
          || documentFamilyId !== safeFamilyId) {
        throw new TypeError("familyId must match document.familyId");
      }
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      const safeContextEpoch = requiredEpoch(contextEpoch, "contextEpoch");
      const safeTaskFingerprint = assertString(taskFingerprint, "taskFingerprint", 2048);
      return transaction(() => {
        database.prepare(`INSERT INTO reflection_emissions
          (document_path, document_sha256, family_id, session_uid, context_epoch,
           task_fingerprint, selected_at, emitted_at, outcome, reason_code)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'selected', NULL)
          ON CONFLICT(document_sha256, session_uid, context_epoch, task_fingerprint) DO NOTHING`).run(
          documentPath,
          documentSha256,
          safeFamilyId,
          safeSessionUid,
          safeContextEpoch,
          safeTaskFingerprint,
          nowIso(now)
        );
        const row = database.prepare(`SELECT * FROM reflection_emissions
          WHERE document_sha256=? AND session_uid=? AND context_epoch=? AND task_fingerprint=?`).get(
          documentSha256,
          safeSessionUid,
          safeContextEpoch,
          safeTaskFingerprint
        );
        if (!row || row.family_id !== safeFamilyId) {
          throw new ControlStoreError("reflection_emission_collision", "reflection emission collision");
        }
        return Number(row.id);
      });
    },
    markReflectionEmitted({ emissionId: id }) {
      const safeEmissionId = emissionId(id);
      return transaction(() => {
        const row = database.prepare(`UPDATE reflection_emissions
          SET emitted_at=COALESCE(emitted_at, ?), outcome='emitted', reason_code=NULL
          WHERE id=? RETURNING *`).get(nowIso(now), safeEmissionId);
        if (!row) throw new TypeError("emissionId was not found");
        return { ...row };
      });
    },
    // Records that the every-turn rules block put this family's lesson in front
    // of the model in this session.
    //
    // Only the selection channel wrote a delivery row before this. The block
    // channel — which is where the families that recurred >= 3 times live, the
    // ones that matter most — wrote nothing at all, so `findPriorFamilyEmission`
    // could never see a block delivery, lifecycle classified those families
    // `never_delivered` forever, and demotion never fired for them. The block
    // still delivered the text; only the accounting was missing.
    //
    // Identity: the published document the block rendered, plus this session and
    // context epoch, plus the sentinel task fingerprint 'rules-block'. The
    // sentinel cannot collide with a real per-turn fingerprint (those are the
    // host's, `project:session` by default), so the row collapses to one per
    // (document, session, epoch) no matter how many turns carry it: later turns
    // only advance emitted_at. Growth is therefore bounded by the number of
    // families the block delivers in a session, not by the number of turns.
    recordRulesBlockDelivery({ document, familyId, sessionUid, contextEpoch }) {
      if (!document || typeof document !== "object" || Array.isArray(document)) {
        throw new TypeError("document must be a delivered catalog document");
      }
      const documentPath = assertString(document.path, "document.path", 4096);
      if (!path.isAbsolute(documentPath) || documentPath.includes("\0")) {
        throw new TypeError("document.path must be an absolute path");
      }
      const documentSha256 = assertString(document.documentHash, "document.documentHash", 64);
      if (!SHA256_PATTERN.test(documentSha256)) {
        throw new TypeError("document.documentHash must be an exact lowercase sha256");
      }
      const documentFamilyId = assertString(document.familyId, "document.familyId", 128);
      const safeFamilyId = assertString(familyId, "familyId", 128);
      if (!FAMILY_ID_PATTERN.test(documentFamilyId) || !FAMILY_ID_PATTERN.test(safeFamilyId)
          || documentFamilyId !== safeFamilyId) {
        throw new TypeError("familyId must match document.familyId");
      }
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      const safeContextEpoch = requiredEpoch(contextEpoch, "contextEpoch");
      const timestamp = nowIso(now);
      return transaction(() => {
        database.prepare(`INSERT INTO reflection_emissions
          (document_path, document_sha256, family_id, session_uid, context_epoch,
           task_fingerprint, selected_at, emitted_at, outcome, reason_code)
          VALUES (?, ?, ?, ?, ?, '${RULES_BLOCK_TASK_FINGERPRINT}', ?, ?, 'emitted', NULL)
          ON CONFLICT(document_sha256, session_uid, context_epoch, task_fingerprint)
          DO UPDATE SET emitted_at=MAX(emitted_at, excluded.emitted_at)`).run(
          documentPath,
          documentSha256,
          safeFamilyId,
          safeSessionUid,
          safeContextEpoch,
          timestamp,
          timestamp
        );
        const row = database.prepare(`SELECT * FROM reflection_emissions
          WHERE document_sha256=? AND session_uid=? AND context_epoch=? AND task_fingerprint=?`).get(
          documentSha256,
          safeSessionUid,
          safeContextEpoch,
          RULES_BLOCK_TASK_FINGERPRINT
        );
        return row ? { ...row } : null;
      });
    },
    listPriorReflectionEmissions({ sessionUid, contextEpoch, taskFingerprint }) {
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      const safeContextEpoch = requiredEpoch(contextEpoch, "contextEpoch");
      const safeTaskFingerprint = assertString(taskFingerprint, "taskFingerprint", 2048);
      return database.prepare(`SELECT * FROM reflection_emissions
        WHERE session_uid=? AND context_epoch=? AND task_fingerprint=?
          AND outcome='emitted' AND emitted_at IS NOT NULL
        ORDER BY emitted_at, id`).all(
        safeSessionUid,
        safeContextEpoch,
        safeTaskFingerprint
      ).map((row) => ({ ...row, documentHash: row.document_sha256 }));
    },
    findPriorFamilyEmission({ familyId, before }) {
      const safeFamilyId = assertString(familyId, "familyId", 128);
      if (!FAMILY_ID_PATTERN.test(safeFamilyId)) throw new TypeError("familyId has an invalid format");
      const cutoff = timezoneTimestamp(before, "before");
      const row = database.prepare(`SELECT * FROM reflection_emissions
        WHERE family_id=? AND outcome='emitted' AND emitted_at IS NOT NULL AND emitted_at<?
        ORDER BY emitted_at DESC, id DESC LIMIT 1`).get(safeFamilyId, cutoff);
      return row ? { ...row } : null;
    },
    getReviewJob(jobId) {
      const row = getReviewJob(jobId);
      return row ? { ...row } : null;
    },
    createReviewCandidate({ sourceEventUid, referentEventUid = null, sourceIdentity, projectId = null, reasonCode = "explicit_feedback", initialState = "pending", userText = null, referentText = null }) {
      const safeSourceEventUid = assertString(sourceEventUid, "sourceEventUid", 512);
      const safeReferentEventUid = assertOptionalString(referentEventUid, "referentEventUid", 512);
      const safeSourceIdentity = assertString(sourceIdentity, "sourceIdentity", 2048);
      const safeProjectId = assertOptionalString(projectId, "projectId", 1024);
      const safeReasonCode = assertString(reasonCode, "reasonCode", 128);
      return transaction(() => {
        const existing = database.prepare("SELECT * FROM reviewer_jobs WHERE source_identity=?")
          .get(safeSourceIdentity);
        if (existing) {
          if (existing.source_event_uid !== safeSourceEventUid
              || (existing.referent_event_uid ?? null) !== safeReferentEventUid
              || (existing.project_id ?? null) !== safeProjectId) {
            throw reviewCandidateCollision();
          }
          return { jobId: existing.job_id, created: false };
        }
        const timestamp = nowIso(now);
        const jobId = randomUUID();
        database.prepare(`INSERT INTO reviewer_jobs
          (job_id, source_identity, source_event_uid, referent_event_uid, project_id, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          jobId, safeSourceIdentity, safeSourceEventUid, safeReferentEventUid, safeProjectId, initialState, timestamp
        );
        insertReviewJobEvent({
          jobId,
          eventType: "candidate_created",
          reasonCode: safeReasonCode,
          timestamp
        });
        return { jobId, created: true };
      });
    },
    getReviewCandidateEvent(jobId) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const rows = database.prepare(`SELECT * FROM review_job_events
        WHERE job_id=? AND event_type='candidate_created'
        ORDER BY id LIMIT 1`).all(safeJobId);
      return rows.length === 1 ? { ...rows[0] } : null;
    },
    // A candidate admitted by the LLM fallback path, waiting on the classifier.
    // The classifier claims it like a reviewer would, reads the source text,
    // and flips it to 'pending' (admit) or 'discarded' (drop).
    listPendingLLMClassifications({ limit = MAX_RECOVERABLE_REVIEW_JOBS, now: at } = {}) {
      const safeLimit = assertLimit(limit, "limit", MAX_RECOVERABLE_REVIEW_JOBS, MAX_RECOVERABLE_REVIEW_JOBS);
      if (safeLimit === 0) return [];
      return database.prepare(`SELECT * FROM reviewer_jobs
        WHERE state='llm_pending'
        ORDER BY created_at, job_id LIMIT ?`).all(safeLimit).map((row) => ({ ...row }));
    },
    // llm_pending jobs a classifier may retry: never claimed, released (lease
    // cleared after a failed call), or the previous claim's lease lapsed.
    // A released job honors the backoff its release scheduled, so a failed
    // classifier is not re-fired on every subsequent hook.
    listDueLLMClassifications({ limit = MAX_RECOVERABLE_REVIEW_JOBS, now: at } = {}) {
      const safeLimit = assertLimit(limit, "limit", MAX_RECOVERABLE_REVIEW_JOBS, MAX_RECOVERABLE_REVIEW_JOBS);
      if (safeLimit === 0) return [];
      const timestamp = reviewTimestamp(at).toISOString();
      // Jobs that already spent their attempts are excluded: they are failed on
      // the next claim, and leaving them in the due set would let them sit at
      // the head of an age-ordered queue and starve everything behind them.
      return database.prepare(`SELECT * FROM reviewer_jobs
        WHERE state='llm_pending'
          AND attempt<?
          AND (next_launch_at IS NULL OR next_launch_at<=?)
          AND (lease_until IS NULL OR lease_until<=?)
        ORDER BY created_at, job_id LIMIT ?`).all(
        MAX_REVIEW_ATTEMPTS, timestamp, timestamp, safeLimit
      ).map((row) => ({ ...row }));
    },
    claimLLMClassification({ jobId, ownerId, leaseMs = DEFAULT_REVIEW_LEASE_MS }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseMs = assertMilliseconds(leaseMs, "leaseMs");
      const current = reviewTimestamp();
      const timestamp = current.toISOString();
      const leaseUntil = new Date(current.getTime() + safeLeaseMs).toISOString();
      return transaction(() => {
        // A job is claimable when it is llm_pending and its lease is free or
        // expired. The lease alone is the guard: requiring owner_id IS NULL as
        // well left a job whose classifier died mid-call unreclaimable forever,
        // because the dead owner id outlives the lease it took.
        // attempt is incremented here for the same reason claimReviewJob
        // increments it: without a count a classifier that keeps failing is
        // retried forever and the queue never reports a terminal state. The
        // bound is what lets releaseLLMClassification fail the job instead of
        // re-queuing it indefinitely.
        const claimed = database.prepare(`UPDATE reviewer_jobs
          SET state='llm_pending', owner_id=?, attempt=attempt+1,
              lease_epoch=lease_epoch+1, lease_until=?,
              claimed_at=?, next_attempt_at=NULL
          WHERE job_id=? AND state='llm_pending' AND attempt<?
            AND (lease_until IS NULL OR lease_until<=?)
          RETURNING *`).get(
          safeOwnerId, leaseUntil, timestamp, safeJobId, MAX_REVIEW_ATTEMPTS, timestamp
        );
        if (!claimed) {
          // Same terminal transition claimReviewJob makes: a job that has spent
          // its attempts is failed rather than left claimable, so the backlog
          // count stops including work that can never succeed.
          const exhausted = database.prepare(`UPDATE reviewer_jobs
            SET state='failed', owner_id=NULL, lease_until=NULL, next_attempt_at=NULL,
                next_launch_at=NULL, completed_at=?, error_code='attempts_exhausted'
            WHERE job_id=? AND state='llm_pending' AND attempt>=?
            RETURNING *`).get(timestamp, safeJobId, MAX_REVIEW_ATTEMPTS);
          if (exhausted) {
            insertReviewJobEvent({
              jobId: safeJobId,
              eventType: "failed",
              reasonCode: "attempts_exhausted",
              leaseEpoch: Number(exhausted.lease_epoch),
              timestamp
            });
          }
          return null;
        }
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "llm_claimed",
          leaseEpoch: Number(claimed.lease_epoch),
          timestamp
        });
        return { job: { ...claimed }, leaseEpoch: Number(claimed.lease_epoch) };
      });
    },
    releaseLLMClassification({ jobId, ownerId, leaseEpoch, backoffMs = 0, errorCode = null }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      const safeBackoffMs = assertMilliseconds(backoffMs, "backoffMs");
      const safeErrorCode = errorCode === null ? null : assertString(errorCode, "errorCode", 128);
      const timestamp = nowIso(now);
      const current = reviewTimestamp();
      const nextLaunchAt = new Date(current.getTime() + safeBackoffMs).toISOString();
      return transaction(() => {
        // A classifier that exhausts its attempts becomes a terminal failure
        // carrying the last error, so the backlog distinguishes "retrying" from
        // "given up" and doctor can report a real failure count. Without this
        // the job stayed llm_pending forever and every failure was invisible.
        if (safeErrorCode !== null) {
          const exhausted = database.prepare(`UPDATE reviewer_jobs
            SET state='failed', owner_id=NULL, lease_until=NULL, next_attempt_at=NULL,
                next_launch_at=NULL, completed_at=?, result_code=NULL, error_code=?
            WHERE job_id=? AND state='llm_pending' AND owner_id=? AND lease_epoch=?
              AND attempt>=?
            RETURNING *`).get(
            timestamp, safeErrorCode, safeJobId, safeOwnerId, safeLeaseEpoch, MAX_REVIEW_ATTEMPTS
          );
          if (exhausted) {
            insertReviewJobEvent({
              jobId: safeJobId,
              eventType: "failed",
              reasonCode: safeErrorCode,
              leaseEpoch: safeLeaseEpoch,
              timestamp
            });
            return { released: true, exhausted: true, attempts: Number(exhausted.attempt) };
          }
        }
        const released = database.prepare(`UPDATE reviewer_jobs
          SET owner_id=NULL, lease_until=NULL, next_launch_at=?, error_code=COALESCE(?, error_code)
          WHERE job_id=? AND state='llm_pending' AND owner_id=? AND lease_epoch=?
          RETURNING job_id, attempt`).get(nextLaunchAt, safeErrorCode, safeJobId, safeOwnerId, safeLeaseEpoch);
        if (!released) return { released: false };
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "llm_released",
          reasonCode: safeErrorCode ?? undefined,
          leaseEpoch: safeLeaseEpoch,
          timestamp
        });
        return { released: true, exhausted: false, attempts: Number(released.attempt) };
      });
    },
    // The classifier's verdict. admission=true flips the job to 'pending' so the
    // reviewer can claim it; admission=false drops it to 'discarded' and clears
    // the lease. Only the owner who claimed the classification may resolve it.
    resolveLLMAdmission({ jobId, ownerId, leaseEpoch, admission, reasonCode }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      const safeAdmission = Boolean(admission);
      const safeReasonCode = assertString(reasonCode, "reasonCode", 128);
      const timestamp = nowIso(now);
      return transaction(() => {
        const target = safeAdmission ? "pending" : "discarded";
        const resolved = database.prepare(`UPDATE reviewer_jobs
          SET state=?, owner_id=NULL, lease_until=NULL, next_attempt_at=NULL, completed_at=?,
              result_code=?
          WHERE job_id=? AND state='llm_pending' AND owner_id=? AND lease_epoch=?
          RETURNING *`).get(
          target, timestamp, safeReasonCode, safeJobId, safeOwnerId, safeLeaseEpoch
        );
        if (!resolved) {
          throw new Error(String(reasonCode ?? "llm_release_lost"));
        }
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: safeAdmission ? "llm_admitted" : "llm_discarded",
          reasonCode: safeReasonCode,
          leaseEpoch: safeLeaseEpoch,
          timestamp
        });
        return { ...resolved };
      });
    },
    reserveReviewLaunch({ jobId, cooldownMs }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeCooldownMs = assertMilliseconds(cooldownMs, "cooldownMs");
      const current = reviewTimestamp();
      const timestamp = current.toISOString();
      const nextLaunchAt = new Date(current.getTime() + safeCooldownMs).toISOString();
      return transaction(() => {
        const exhausted = database.prepare(`UPDATE reviewer_jobs
          SET state='failed', owner_id=NULL, lease_until=NULL, next_attempt_at=NULL,
              next_launch_at=NULL, completed_at=?, result_code=NULL,
              error_code='attempts_exhausted'
          WHERE job_id=? AND state='running' AND attempt>=?
            AND lease_until IS NOT NULL AND lease_until<=?
          RETURNING *`).get(timestamp, safeJobId, MAX_REVIEW_ATTEMPTS, timestamp);
        if (exhausted) {
          insertReviewJobEvent({
            jobId: safeJobId,
            eventType: "failed",
            reasonCode: "attempts_exhausted",
            leaseEpoch: Number(exhausted.lease_epoch),
            timestamp
          });
          return {
            launch: false,
            launchEpoch: Number(exhausted.launch_epoch),
            reason: "terminal"
          };
        }
        const reserved = database.prepare(`UPDATE reviewer_jobs
          SET launch_epoch=launch_epoch+1, next_launch_at=?
          WHERE job_id=? AND attempt<?
            AND (next_launch_at IS NULL OR next_launch_at<=?)
            AND (
              (state IN ('pending','retryable') AND (next_attempt_at IS NULL OR next_attempt_at<=?))
              OR (state='running' AND lease_until IS NOT NULL AND lease_until<=?)
            )
          RETURNING *`).get(
          nextLaunchAt, safeJobId, MAX_REVIEW_ATTEMPTS, timestamp, timestamp, timestamp
        );
        if (reserved) {
          insertReviewJobEvent({
            jobId: safeJobId,
            eventType: "launch_reserved",
            leaseEpoch: Number(reserved.launch_epoch),
            timestamp
          });
          return { launch: true, launchEpoch: Number(reserved.launch_epoch), reason: "reserved" };
        }
        const currentJob = getReviewJob(safeJobId);
        if (!currentJob) return { launch: false, launchEpoch: null, reason: "not_found" };
        if (["reviewed_no_lesson", "published", "failed"].includes(currentJob.state)
            || Number(currentJob.attempt) >= MAX_REVIEW_ATTEMPTS) {
          return { launch: false, launchEpoch: Number(currentJob.launch_epoch), reason: "terminal" };
        }
        if (currentJob.next_launch_at && currentJob.next_launch_at > timestamp) {
          return { launch: false, launchEpoch: Number(currentJob.launch_epoch), reason: "cooldown" };
        }
        return { launch: false, launchEpoch: Number(currentJob.launch_epoch), reason: "not_due" };
      });
    },
    recordReviewLaunchFailure({ jobId, launchEpoch, reasonCode }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeLaunchEpoch = assertOptionalEpoch(launchEpoch, "launchEpoch");
      const safeReasonCode = assertString(reasonCode, "reasonCode", 128);
      const timestamp = nowIso(now);
      return transaction(() => {
        const released = database.prepare(`UPDATE reviewer_jobs
          SET next_launch_at=NULL, error_code=?
          WHERE job_id=? AND launch_epoch=? AND next_launch_at IS NOT NULL
            AND attempt<? AND (
              state IN ('pending','retryable')
              OR (state='running' AND lease_until IS NOT NULL AND lease_until<=?)
            )
          RETURNING job_id`).get(
          safeReasonCode, safeJobId, safeLaunchEpoch, MAX_REVIEW_ATTEMPTS, timestamp
        );
        if (!released) return { released: false };
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "launch_failed",
          reasonCode: safeReasonCode,
          leaseEpoch: safeLaunchEpoch,
          timestamp
        });
        return { released: true };
      });
    },
    // Why recent reviews declined to publish, newest first. Keyed by job id, so a
    // caller can join these onto the job list. Reviews recorded before declines
    // were kept simply have no entry.
    listReviewDeclines({ limit = 64 } = {}) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, REVIEW_DECLINE_MAX_STORED)
        : 64;
      const rows = database.prepare(
        "SELECT value FROM store_meta WHERE key LIKE ? ORDER BY rowid DESC LIMIT ?"
      ).all(`${REVIEW_DECLINE_META_PREFIX}%`, safeLimit);
      const declines = [];
      for (const row of rows) {
        try {
          declines.push(JSON.parse(row.value));
        } catch {}
      }
      return declines;
    },
    // The most recent decline for each family in this project. What a review
    // declined and the condition it set for changing its mind have to reach the
    // NEXT review of the same family, or every review is the first one: five
    // stored declines each said "would qualify if the family recurs", the family
    // recurred, and the next review — never shown that promise — declined again.
    // Keyed per family and per project, so it generalises to every family rather
    // than the one that exposed the gap.
    // A family's declines are returned as a list, newest first, not just the
    // newest one. Four declines for stored-credential-lookup each read as an
    // isolated question about Keychain permissions; side by side they show one
    // root cause — the user says a password works, the agent keeps diverting to
    // credential management. A reviewer shown one of them cannot see the pattern
    // it is being asked to prove, which is why every review declined for
    // insufficient evidence while the evidence sat in the store.
    listLatestDeclinesByFamily({ projectId, limit = 32, perFamily = 6 } = {}) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 128) : 32;
      const safePerFamily = Number.isSafeInteger(perFamily) && perFamily > 0
        ? Math.min(perFamily, 16)
        : 6;
      const rows = database.prepare(
        "SELECT value FROM store_meta WHERE key LIKE ? ORDER BY rowid DESC"
      ).all(`${REVIEW_DECLINE_META_PREFIX}%`);
      const byFamily = new Map();
      for (const row of rows) {
        let decline;
        try {
          decline = JSON.parse(row.value);
        } catch {
          continue;
        }
        if (!decline?.familyKey) continue;
        const collected = byFamily.get(decline.familyKey);
        if (collected && collected.length >= safePerFamily) continue;
        if (!collected && byFamily.size >= safeLimit) continue;
        // Declines are stored globally but promises are per project: a condition
        // set while reviewing one project must not bind another.
        const job = getReviewJob(String(decline.jobId ?? ""));
        if (!job || job.project_id !== safeProjectId) continue;
        const entry = {
          familyKey: decline.familyKey,
          reasonCode: decline.reasonCode ?? null,
          declinedAt: decline.declinedAt ?? null,
          incidentSummary: decline.incidentSummary ?? null,
          wouldQualifyIf: decline.wouldQualifyIf ?? null
        };
        if (collected) collected.push(entry);
        else byFamily.set(decline.familyKey, [entry]);
      }
      return [...byFamily.values()].flat();
    },
    // Recent reviewer jobs, newest first. Unlike monitor records these carry real
    // timestamps, so a report built on them can say when something happened.
    // The rules tier needs the severity a family was last published at, and the
    // document that carries its method changes. Recurrence is counted elsewhere;
    // this only answers "what did the newest published lesson for this family
    // decide", which is what the tier gate reads.
    getLatestPublishedJobForFamily({ projectId, familyKey }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) return null;
      return database.prepare(`SELECT job_id, family_key, final_severity, published_path, completed_at
        FROM reviewer_jobs
        WHERE project_id=? AND family_key=? AND state='published' AND published_path IS NOT NULL
        ORDER BY completed_at DESC LIMIT 1`).get(safeProjectId, safeFamilyKey) ?? null;
    },
    // Every published document for a family, not just the newest.
    //
    // A family that recurs gets a new document each time, and each one records
    // the trigger conditions of the incident it came from. Taking only the
    // newest throws the rest away: measured on a live project,
    // remote-server-log-diagnosis had six published documents, and the phrase
    // users actually type — 「更新失败了」「看下日志是什么问题」 — lived in the
    // 2026-08-21 one. The newest document described normalize_diff_scalar and
    // state.json, so the family could not be matched by the words a user uses
    // for it. The union is what a family knows; the latest document is only the
    // most recent thing it learned.
    listPublishedJobsForFamily({ projectId, familyKey, limit = 32 }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) throw new TypeError("familyKey is not a controlled key");
      const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 128) : 32;
      return database.prepare(`SELECT job_id, family_key, final_severity, published_path, completed_at
        FROM reviewer_jobs
        WHERE project_id=? AND family_key=? AND state='published' AND published_path IS NOT NULL
        ORDER BY completed_at DESC LIMIT ?`)
        .all(safeProjectId, safeFamilyKey, safeLimit)
        .map((row) => ({ ...row }));
    },
    // Absolute paths of reflection documents that actually reached a session.
    // The archive pass uses this to decide what may be retired: a document that
    // was delivered is doing its job regardless of its age, and a document that
    // never was may simply not have matched yet.
    listEmittedReflectionPaths({ projectDir }) {
      const safeProjectDir = assertString(projectDir, "projectDir", 4096);
      const prefix = `${safeProjectDir.replace(/\/+$/u, "")}/.agent/reflections/`;
      return database.prepare(`SELECT DISTINCT document_path FROM reflection_emissions
        WHERE outcome='emitted' AND document_path LIKE ?`)
        .all(`${prefix}%`)
        .map((row) => row.document_path);
    },
    // The same shape for every family at once, which is what a per-turn lifecycle
    // lookup needs: one query per prompt instead of one per document.
    //
    // Joined through the publishing job rather than reflection_emissions.family_id,
    // for the same reason listReflectionEmissionsByFamily does: the two namespaces
    // differ and joining them directly matches nothing.
    listProjectEmissionOccasions({ projectId }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      return database.prepare(`SELECT job.family_key AS family, emission.session_uid, emission.emitted_at
        FROM reflection_emissions AS emission
        JOIN reviewer_jobs AS job ON job.published_path = emission.document_path
        WHERE job.project_id=? AND emission.outcome='emitted' AND emission.emitted_at IS NOT NULL
          AND job.family_key IS NOT NULL AND job.family_key <> ''
        ORDER BY emission.emitted_at`).all(safeProjectId).map((row) => ({ ...row }));
    },
    // Every review this project ran, by family, with the session it came from.
    // A complaint inside a session that had already been shown the lesson is
    // what the lifecycle classifier counts as a recurrence.
    listProjectComplaintOccasions({ projectId }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      return database.prepare(`SELECT job.family_key AS family, event.session_uid, job.created_at
        FROM reviewer_jobs AS job
        JOIN session_events AS event ON event.event_uid = job.source_event_uid
        WHERE job.project_id=? AND job.family_key IS NOT NULL AND job.family_key <> ''
        ORDER BY job.created_at`).all(safeProjectId).map((row) => ({ ...row }));
    },
    // The dashboard feed: every delivered lesson with the project and CLI it
    // reached and the reviewer family it belongs to, newest first. projectId
    // scopes it to one project; null means every project. The family comes from
    // the publishing job joined on the document path (the same join the
    // effectiveness report uses — reflection_emissions.family_id is a derived
    // document identity and does not match reviewer_jobs.family_key).
    listDashboardEmissions({ projectId = null } = {}) {
      const safeProjectId = projectId === null ? null : assertString(projectId, "projectId", 4096);
      return database.prepare(`SELECT emission.document_path, emission.family_id,
          emission.session_uid, emission.context_epoch, emission.task_fingerprint,
          emission.selected_at, emission.emitted_at, emission.outcome,
          session.project_id AS project_id, session.cli AS cli,
          job.family_key AS family_key, job.final_severity AS final_severity
        FROM reflection_emissions AS emission
        LEFT JOIN sessions AS session ON session.session_uid = emission.session_uid
        LEFT JOIN reviewer_jobs AS job ON job.job_id = (
          SELECT latest.job_id FROM reviewer_jobs AS latest
          WHERE latest.published_path = emission.document_path
          ORDER BY latest.completed_at DESC, latest.job_id DESC LIMIT 1
        )
        WHERE emission.outcome='emitted' AND emission.emitted_at IS NOT NULL
          AND (? IS NULL OR session.project_id = ?)
        ORDER BY emission.emitted_at DESC`).all(safeProjectId, safeProjectId)
        .map((row) => ({ ...row }));
    },
    // Complaints that can be attributed to a session, for the dashboard's
    // same-session recurrence check. Newest first; projectId scopes, null means
    // every project.
    listDashboardComplaints({ projectId = null } = {}) {
      const safeProjectId = projectId === null ? null : assertString(projectId, "projectId", 4096);
      return database.prepare(`SELECT job.family_key, event.session_uid, job.project_id, job.created_at
        FROM reviewer_jobs AS job
        JOIN session_events AS event ON event.event_uid = job.source_event_uid
        WHERE job.family_key IS NOT NULL AND job.family_key <> ''
          AND (? IS NULL OR job.project_id = ?)
        ORDER BY job.created_at DESC`).all(safeProjectId, safeProjectId)
        .map((row) => ({ ...row }));
    },
    // Every emission for this project's documents, newest first, with the family
    // it belongs to. Effectiveness is a per-family question: how often was THIS
    // lesson delivered, and did the problem come back afterwards.
    listReflectionEmissionsByFamily({ projectDir }) {
      const safeProjectDir = assertString(projectDir, "projectDir", 4096);
      const prefix = `${safeProjectDir.replace(/\/+$/u, "")}/.agent/reflections/`;
      // The family comes from the publishing job, joined on the document path.
      // reflection_emissions.family_id is a derived document identity
      // (legacy-family-…) while reviewer_jobs.family_key is the reviewer's key
      // for the recurring problem. They are different namespaces: joining them
      // directly matched nothing and reported every lesson as never delivered.
      return database.prepare(`SELECT job.family_key AS family, emission.document_path, emission.emitted_at
        FROM reflection_emissions AS emission
        JOIN reviewer_jobs AS job ON job.published_path = emission.document_path
        WHERE emission.outcome='emitted' AND emission.emitted_at IS NOT NULL
          AND emission.document_path LIKE ? AND job.project_id=?
        ORDER BY emission.emitted_at`).all(`${prefix}%`, safeProjectDir)
        .map((row) => ({ ...row }));
    },
    // Published lessons with the family they were filed under and when. Paired
    // with the emission log this answers "was this lesson ever delivered", which
    // is the half of effectiveness the emission log cannot answer alone.
    listPublishedJobsWithFamily({ projectId }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      return database.prepare(`SELECT family_key, published_path, completed_at, final_severity
        FROM reviewer_jobs
        WHERE project_id=? AND published_path IS NOT NULL
        ORDER BY completed_at`).all(safeProjectId).map((row) => ({ ...row }));
    },
    // How often each family was declined, from the permanent table. The decline
    // ring in store_meta is capped and evicted across families, so it cannot
    // answer this; reviewer_jobs is never evicted.
    listFamilyDeclineCounts({ projectId }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      return database.prepare(`SELECT family_key, COUNT(*) AS declines,
          MIN(created_at) AS first_declined_at, MAX(created_at) AS last_declined_at
        FROM reviewer_jobs
        WHERE project_id=? AND family_key IS NOT NULL AND state='reviewed_no_lesson'
        GROUP BY family_key`).all(safeProjectId).map((row) => ({ ...row }));
    },
    // The complaints behind a family's reviews, newest first.
    //
    // A family that keeps being declined never publishes, so it has no lesson
    // document to project from — and the decline prose that would describe it
    // lives in a capped store_meta ring that has usually evicted it by the time
    // anyone looks. The captured turn is the durable copy: it is written before
    // the review exists and nothing prunes it. Returning the blob reference
    // rather than the text keeps decryption with the caller that owns the key.
    listFamilySourceEvents({ projectId, familyKey, limit = 6 }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) throw new TypeError("familyKey is not a controlled key");
      const safeLimit = assertLimit(limit, "limit", 6, 32);
      if (safeLimit === 0) return [];
      return database.prepare(`SELECT job.job_id, job.created_at, job.result_code,
          event.role, event.encrypted_raw_ref
        FROM reviewer_jobs AS job
        JOIN session_events AS event ON event.event_uid = job.source_event_uid
        WHERE job.project_id=? AND job.family_key=?
        ORDER BY job.created_at DESC, job.job_id LIMIT ?`)
        .all(safeProjectId, safeFamilyKey, safeLimit)
        .map((row) => ({ ...row }));
    },
    listRecentReviewJobs({ limit = 64 } = {}) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 512) : 64;
      return database.prepare(`SELECT job_id, state, created_at, completed_at, published_path
        FROM reviewer_jobs ORDER BY created_at DESC LIMIT ?`).all(safeLimit);
    },
    listRecoverableReviewJobs({ limit = MAX_RECOVERABLE_REVIEW_JOBS, now: at } = {}) {
      const safeLimit = assertLimit(limit, "limit", MAX_RECOVERABLE_REVIEW_JOBS, MAX_RECOVERABLE_REVIEW_JOBS);
      if (safeLimit === 0) return [];
      const timestamp = reviewTimestamp(at).toISOString();
      return database.prepare(`SELECT * FROM reviewer_jobs
        WHERE (next_launch_at IS NULL OR next_launch_at<=?) AND (
          (state IN ('pending','retryable') AND attempt<?
            AND (next_attempt_at IS NULL OR next_attempt_at<=?))
          OR (state='running' AND lease_until IS NOT NULL AND lease_until<=?)
        )
        ORDER BY created_at, job_id LIMIT ?`).all(
        timestamp, MAX_REVIEW_ATTEMPTS, timestamp, timestamp, safeLimit
      ).map((row) => ({ ...row }));
    },
    claimReviewJob({ jobId, ownerId, leaseMs = DEFAULT_REVIEW_LEASE_MS }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseMs = assertMilliseconds(leaseMs, "leaseMs");
      const current = reviewTimestamp();
      const timestamp = current.toISOString();
      const leaseUntil = new Date(current.getTime() + safeLeaseMs).toISOString();
      return transaction(() => {
        const claimed = database.prepare(`UPDATE reviewer_jobs
          SET state='running', owner_id=?, attempt=attempt+1, lease_epoch=lease_epoch+1,
              lease_until=?, next_attempt_at=NULL, claimed_at=?, completed_at=NULL,
              result_code=NULL, error_code=NULL
          WHERE job_id=? AND attempt<? AND (
            (state IN ('pending','retryable') AND (next_attempt_at IS NULL OR next_attempt_at<=?))
            OR (state='running' AND lease_until IS NOT NULL AND lease_until<=?)
          )
          RETURNING *`).get(
          safeOwnerId, leaseUntil, timestamp, safeJobId, MAX_REVIEW_ATTEMPTS, timestamp, timestamp
        );
        if (claimed) {
          insertReviewJobEvent({
            jobId: safeJobId,
            eventType: "claimed",
            leaseEpoch: Number(claimed.lease_epoch),
            timestamp
          });
          return { job: { ...claimed }, leaseEpoch: Number(claimed.lease_epoch) };
        }
        const exhausted = database.prepare(`UPDATE reviewer_jobs
          SET state='failed', owner_id=NULL, lease_until=NULL, next_attempt_at=NULL,
              completed_at=?, error_code='attempts_exhausted'
          WHERE job_id=? AND attempt>=? AND (
            (state IN ('pending','retryable') AND (next_attempt_at IS NULL OR next_attempt_at<=?))
            OR (state='running' AND lease_until IS NOT NULL AND lease_until<=?)
          )
          RETURNING *`).get(timestamp, safeJobId, MAX_REVIEW_ATTEMPTS, timestamp, timestamp);
        if (exhausted) {
          insertReviewJobEvent({
            jobId: safeJobId,
            eventType: "failed",
            reasonCode: "attempts_exhausted",
            leaseEpoch: Number(exhausted.lease_epoch),
            timestamp
          });
        }
        return { job: null, leaseEpoch: null };
      });
    },
    assertReviewLease({ jobId, ownerId, leaseEpoch }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      return { ...requireCurrentReviewLease({
        jobId: safeJobId,
        ownerId: safeOwnerId,
        leaseEpoch: safeLeaseEpoch,
        timestamp: nowIso(now)
      }) };
    },
    renewReviewLease({ jobId, ownerId, leaseEpoch, leaseMs = DEFAULT_REVIEW_LEASE_MS }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      const safeLeaseMs = assertMilliseconds(leaseMs, "leaseMs");
      const current = reviewTimestamp();
      const timestamp = current.toISOString();
      const leaseUntil = new Date(current.getTime() + safeLeaseMs).toISOString();
      return transaction(() => {
        const renewed = database.prepare(`UPDATE reviewer_jobs SET lease_until=?
          WHERE job_id=? AND state='running' AND owner_id=? AND lease_epoch=?
            AND lease_until IS NOT NULL AND lease_until>?
          RETURNING *`).get(leaseUntil, safeJobId, safeOwnerId, safeLeaseEpoch, timestamp);
        if (!renewed) throw reviewLeaseLost();
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "lease_renewed",
          leaseEpoch: safeLeaseEpoch,
          timestamp
        });
        return { ...renewed, leaseEpoch: safeLeaseEpoch };
      });
    },
    completeReviewNoLesson({ jobId, ownerId, leaseEpoch, reasonCode, familyKey,
      incidentSummary = null, whyNotALesson = null, wouldQualifyIf = null }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      const safeReasonCode = assertString(reasonCode, "reasonCode", 64);
      if (!NO_LESSON_REASON_CODE_SET.has(safeReasonCode)) {
        throw new TypeError("reasonCode is not controlled for reviewed_no_lesson");
      }
      // The family key is what makes a repeat complaint countable later, so it
      // is recorded even though this review produced no lesson.
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) throw new TypeError("familyKey is not a controlled key");
      const timestamp = nowIso(now);
      return transaction(() => {
        const completed = database.prepare(`UPDATE reviewer_jobs
          SET state='reviewed_no_lesson', owner_id=NULL, lease_until=NULL,
              next_attempt_at=NULL, completed_at=?, result_code='reviewed_no_lesson', error_code=NULL,
              family_key=?
          WHERE job_id=? AND state='running' AND owner_id=? AND lease_epoch=?
            AND lease_until IS NOT NULL AND lease_until>?
          RETURNING *`).get(timestamp, safeFamilyKey, safeJobId, safeOwnerId, safeLeaseEpoch, timestamp);
        if (!completed) throw reviewLeaseLost();
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "reviewed_no_lesson",
          reasonCode: safeReasonCode,
          leaseEpoch: safeLeaseEpoch,
          timestamp
        });
        // A reason code alone is a black box: it says a review declined, not what
        // it declined or why, so a person cannot tell a correct decline from a
        // threshold set too high. Written only when the reviewer supplied the
        // prose, so reviews recorded before this existed stay readable and
        // readers must handle a missing record.
        if (incidentSummary || whyNotALesson || wouldQualifyIf) {
          const decline = {
            jobId: safeJobId,
            reasonCode: safeReasonCode,
            familyKey: safeFamilyKey,
            declinedAt: timestamp,
            incidentSummary: assertOptionalString(incidentSummary, "incidentSummary", REVIEW_DECLINE_MAX_TEXT),
            whyNotALesson: assertOptionalString(whyNotALesson, "whyNotALesson", REVIEW_DECLINE_MAX_TEXT),
            wouldQualifyIf: assertOptionalString(wouldQualifyIf, "wouldQualifyIf", REVIEW_DECLINE_MAX_TEXT)
          };
          database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
            .run(`${REVIEW_DECLINE_META_PREFIX}${safeJobId}`, JSON.stringify(decline));
          const retained = database.prepare(
            "SELECT key FROM store_meta WHERE key LIKE ? ORDER BY rowid"
          ).all(`${REVIEW_DECLINE_META_PREFIX}%`);
          if (retained.length > REVIEW_DECLINE_MAX_STORED) {
            const remove = database.prepare("DELETE FROM store_meta WHERE key=?");
            for (const stale of retained.slice(0, retained.length - REVIEW_DECLINE_MAX_STORED)) {
              remove.run(stale.key);
            }
          }
        }
        return { ...completed };
      });
    },
    // Exact count of prior reviews that landed on the same family in this
    // project. This is an indexed lookup over all history: no window to fall
    // outside of, and no need to decrypt and re-compare past complaints.
    //
    // Counting is per distinct source identity because the same prompt can be
    // captured more than once, and a single complaint must not reach the
    // recurrence threshold on its own.
    countReviewFamilyRecurrence({ jobId, familyKey }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) throw new TypeError("familyKey is not a controlled key");
      const currentJob = getReviewJob(safeJobId);
      if (!currentJob?.project_id) return 0;
      const row = database.prepare(`SELECT COUNT(DISTINCT source_event.content_hash) AS total
        FROM reviewer_jobs AS historic_job
        JOIN session_events AS source_event ON source_event.event_uid=historic_job.source_event_uid
        WHERE historic_job.project_id=? AND historic_job.job_id<>? AND historic_job.family_key=?`)
        .get(currentJob.project_id, safeJobId, safeFamilyKey);
      return Number(row?.total ?? 0);
    },
    // How often each family has been reached in this project, keyed the way a
    // published document identifies its family. A lesson the user has hit five
    // times deserves to outrank one seen once, and that ordering is only
    // possible if the count survives past the review that produced it.
    listFamilyRecurrenceByProject({ projectId, limit = 128 }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeLimit = assertLimit(limit, "limit", 128, 512);
      if (safeLimit === 0) return [];
      // lastSeenAt travels with the count because a fact's age decides whether
      // it is still true: the SSH credential fact was correct in November and
      // wrong in October, when key auth still worked. A count alone cannot tell
      // a live fact from a stale one.
      return database.prepare(`SELECT historic_job.family_key AS familyKey,
          COUNT(DISTINCT source_event.content_hash) AS occurrences,
          MAX(historic_job.created_at) AS lastSeenAt,
          MIN(historic_job.created_at) AS firstSeenAt
        FROM reviewer_jobs AS historic_job
        JOIN session_events AS source_event ON source_event.event_uid=historic_job.source_event_uid
        WHERE historic_job.project_id=? AND historic_job.family_key IS NOT NULL
        GROUP BY historic_job.family_key
        ORDER BY occurrences DESC, historic_job.family_key
        LIMIT ?`)
        .all(safeProjectId, safeLimit)
        .map((row) => ({
          familyKey: row.familyKey,
          occurrences: Number(row.occurrences),
          lastSeenAt: row.lastSeenAt ?? null,
          firstSeenAt: row.firstSeenAt ?? null
        }));
    },
    // How many times a family has been DECLINED, from the permanent job table.
    //
    // The decline records in store_meta are capped at REVIEW_DECLINE_MAX_STORED
    // and evicted oldest-first across ALL families, so a busy project silently
    // loses most of them: one family had 53 declined reviews and only 2
    // surviving records. The escalation gate counted those records, saw 2, and
    // concluded the family was not recurring. reviewer_jobs is never evicted,
    // so the count belongs here.
    countFamilyDeclines({ projectId, familyKey }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) throw new TypeError("familyKey is not a controlled key");
      const row = database.prepare(`SELECT
          COUNT(*) AS declines,
          MIN(created_at) AS firstDeclinedAt,
          MAX(created_at) AS lastDeclinedAt
        FROM reviewer_jobs
        WHERE project_id=? AND family_key=? AND state='reviewed_no_lesson'`)
        .get(safeProjectId, safeFamilyKey);
      return {
        declines: Number(row?.declines ?? 0),
        firstDeclinedAt: row?.firstDeclinedAt ?? null,
        lastDeclinedAt: row?.lastDeclinedAt ?? null
      };
    },
    // Total review jobs started in a window, including the ones that never
    // reached a family. The ratio against listRecentUnclassifiedEvents is what
    // says whether silence from a family means "stopped happening" or just
    // "the review pipeline is down".
    countRecentReviewJobs({ projectId, since }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const cutoff = timezoneTimestamp(since, "since");
      const row = database.prepare(
        "SELECT COUNT(*) AS total FROM reviewer_jobs WHERE project_id=? AND created_at>=?"
      ).get(safeProjectId, cutoff);
      return Number(row?.total ?? 0);
    },
    // Complaints captured recently that never reached a family.
    //
    // Activity used to be measured only from jobs that completed a review, so a
    // family whose reviews kept failing looked dormant. Measured on a live
    // project: 34 SSH complaints in three months, zero of them classified,
    // because 82 review jobs died on provider_invalid before naming a family.
    // The capture happens before the review exists, so this is the only signal
    // that survives the review being broken — and the only thing standing
    // between a live family and being faded out for looking dead.
    listRecentUnclassifiedEvents({ projectId, since, limit = 200 }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const cutoff = timezoneTimestamp(since, "since");
      const safeLimit = assertLimit(limit, "limit", 200, 1000);
      if (safeLimit === 0) return [];
      return database.prepare(`SELECT job.job_id, job.created_at, event.role, event.encrypted_raw_ref
        FROM reviewer_jobs AS job
        JOIN session_events AS event ON event.event_uid = job.source_event_uid
        WHERE job.project_id=? AND job.family_key IS NULL AND job.created_at>=?
        ORDER BY job.created_at DESC LIMIT ?`)
        .all(safeProjectId, cutoff, safeLimit)
        .map((row) => ({ ...row }));
    },
    // How often each REASON has already been used to decline this family.
    //
    // This is the read that makes "look before you decline again" a fact rather
    // than a request. It answers one question, per reason: has this family been
    // turned away for this same stated reason before? A reviewer that says
    // "insufficient evidence" for the fifth time is not making a fresh
    // judgement, it is repeating one, and the count is what proves it.
    //
    // Source is review_job_events, not the store_meta decline ring: the ring is
    // capped at REVIEW_DECLINE_MAX_STORED and evicted oldest-first across ALL
    // families, so the family that most needs the history is exactly the one
    // whose records it loses. review_job_events is append-only.
    //
    // Unwindowed on purpose. ESCALATION_WINDOW_MS assumes recurrence is fast,
    // and a lesson worth keeping is by nature slow: the SSH family was declined
    // across four months, which is 0 hits inside any 14-day lookback. A slow
    // repeat is still a repeat, so this counts the whole history and reports
    // firstSeen/lastSeen for callers that want to judge pace themselves.
    listFamilyReasonDeclines({ projectId, familyKey, excludeJobId = null }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeFamilyKey = assertString(familyKey, "familyKey", 128);
      if (!FAMILY_KEY_PATTERN.test(safeFamilyKey)) throw new TypeError("familyKey is not a controlled key");
      const safeExclude = excludeJobId === null
        ? null
        : assertString(excludeJobId, "excludeJobId", 512);
      return database.prepare(`SELECT event.reason_code AS reasonCode,
          COUNT(*) AS declines,
          MIN(event.created_at) AS firstSeen,
          MAX(event.created_at) AS lastSeen
        FROM review_job_events AS event
        JOIN reviewer_jobs AS job ON job.job_id=event.job_id
        WHERE job.project_id=? AND job.family_key=?
          AND event.event_type='reviewed_no_lesson'
          AND event.reason_code IS NOT NULL
          AND (? IS NULL OR event.job_id<>?)
        GROUP BY event.reason_code
        ORDER BY declines DESC, event.reason_code`)
        .all(safeProjectId, safeFamilyKey, safeExclude, safeExclude)
        .map((row) => ({
          reasonCode: row.reasonCode,
          declines: Number(row.declines ?? 0),
          firstSeen: row.firstSeen ?? null,
          lastSeen: row.lastSeen ?? null
        }));
    },
    // Records that a published family's lesson did not hold: the problem came
    // back. Append-only, and deliberately not a new job state — the lesson is
    // still published, this only says the lesson needs rewriting.
    recordLessonRecurred({ jobId, reasonCode = null, familyKey = null }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeReason = reasonCode === null
        ? null
        : assertString(reasonCode, "reasonCode", 64);
      const job = getReviewJob(safeJobId);
      if (!job) throw new TypeError("jobId does not identify a review job");
      const timestamp = nowIso(now);
      return transaction(() => {
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "recurred_after_lesson",
          reasonCode: safeReason,
          leaseEpoch: job.lease_epoch ?? 0,
          timestamp
        });
        return { jobId: safeJobId, familyKey, reasonCode: safeReason };
      });
    },
    // What this session was last sent from the rules block, and when it was
    // last sent in full.
    //
    // The every-turn channel used to re-paste the whole block on every prompt:
    // measured on live sessions, a 6 KB block went out 36 times in a 31-turn
    // session, 224.7 KB cumulative. The block was under its cap the whole time,
    // which is why the cap never noticed.
    getRulesInjectionLedger({ sessionUid }) {
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      let row;
      try {
        row = database.prepare("SELECT value FROM store_meta WHERE key=?")
          .get(`${INJECTION_LEDGER_META_PREFIX}${safeSessionUid}`);
      } catch {
        return null;
      }
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.value);
        if (!parsed || typeof parsed !== "object") return null;
        return {
          digest: typeof parsed.digest === "string" ? parsed.digest : null,
          turn: Number.isSafeInteger(parsed.turn) ? parsed.turn : 0,
          lastFullTurn: Number.isSafeInteger(parsed.lastFullTurn) ? parsed.lastFullTurn : 0,
          lastFullAt: typeof parsed.lastFullAt === "string" ? parsed.lastFullAt : null
        };
      } catch {
        // A ledger row that no longer parses is treated as absent, which costs
        // one full injection. Throwing here would fail the whole prompt hook for
        // a delivery detail.
        return null;
      }
    },
    // Which lesson families a PreToolUse injection has already shown in this
    // session, so one lesson cannot repeat on every command of a tool loop.
    getToolInjectionLedger({ sessionUid }) {
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      let row;
      try {
        row = database.prepare("SELECT value FROM store_meta WHERE key=?")
          .get(`${TOOL_INJECTION_META_PREFIX}${safeSessionUid}`);
      } catch {
        return [];
      }
      if (!row) return [];
      try {
        const parsed = JSON.parse(row.value);
        return Array.isArray(parsed?.families)
          ? parsed.families.filter((family) => typeof family === "string")
          : [];
      } catch {
        // A ledger that no longer parses is treated as empty, which costs one
        // repeat. Throwing here would fail a command over a delivery detail.
        return [];
      }
    },
    recordToolInjection({ sessionUid, families }) {
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      if (!Array.isArray(families)) throw new TypeError("families must be an array");
      const incoming = families
        .map((family) => assertString(family, "family", 128))
        .filter(Boolean);
      if (!incoming.length) return [];
      return transaction(() => {
        const key = `${TOOL_INJECTION_META_PREFIX}${safeSessionUid}`;
        let prior = [];
        try {
          const row = database.prepare("SELECT value FROM store_meta WHERE key=?").get(key);
          if (row) {
            const parsed = JSON.parse(row.value);
            if (Array.isArray(parsed?.families)) prior = parsed.families.filter((f) => typeof f === "string");
          }
        } catch {
          prior = [];
        }
        const merged = [...new Set([...prior, ...incoming])].slice(-64);
        database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
          .run(key, JSON.stringify({ families: merged }));
        return merged;
      });
    },
    recordRulesInjection({ sessionUid, digest, turn, mode, lastFullTurn = null }) {
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      const safeDigest = assertString(digest, "digest", 256);
      const safeTurn = Number.isSafeInteger(turn) && turn >= 0 ? turn : 0;
      const safeMode = assertString(mode, "mode", 32);
      if (safeMode !== "full" && safeMode !== "compact") {
        throw new TypeError("mode must be full or compact");
      }
      // The planner already decided where the anchor sits; recording its value
      // rather than recomputing keeps one source of truth. Recomputing from mode
      // alone is how the cadence silently stops advancing when a caller supplies
      // a stale turn.
      const explicitFullTurn = Number.isSafeInteger(lastFullTurn) && lastFullTurn >= 0
        ? lastFullTurn
        : null;
      const timestamp = nowIso(now);
      return transaction(() => {
        const existing = database.prepare("SELECT value FROM store_meta WHERE key=?")
          .get(`${INJECTION_LEDGER_META_PREFIX}${safeSessionUid}`);
        let prior = null;
        try {
          prior = existing ? JSON.parse(existing.value) : null;
        } catch {
          prior = null;
        }
        const record = {
          digest: safeDigest,
          turn: safeTurn,
          lastFullTurn: explicitFullTurn ?? (safeMode === "full"
            ? safeTurn
            : (Number.isSafeInteger(prior?.lastFullTurn) ? prior.lastFullTurn : 0)),
          lastFullAt: safeMode === "full"
            ? timestamp
            : (typeof prior?.lastFullAt === "string" ? prior.lastFullAt : null)
        };
        database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
          .run(`${INJECTION_LEDGER_META_PREFIX}${safeSessionUid}`, JSON.stringify(record));
        // Oldest-first eviction, like every other ring here: the sessions being
        // written now are the ones still running.
        const retained = database.prepare(
          "SELECT key FROM store_meta WHERE key LIKE ? ORDER BY rowid"
        ).all(`${INJECTION_LEDGER_META_PREFIX}%`);
        if (retained.length > INJECTION_LEDGER_MAX_STORED) {
          const remove = database.prepare("DELETE FROM store_meta WHERE key=?");
          for (const stale of retained.slice(0, retained.length - INJECTION_LEDGER_MAX_STORED)) {
            remove.run(stale.key);
          }
        }
        return record;
      });
    },
    // Records what one prompt actually received from the rules block.
    //
    // The point is not logging for its own sake. Every previous change to the
    // selection logic had to be judged on a hand-labelled corpus, and that corpus
    // turned out to contain 11 of 47 rows whose text appears verbatim inside the
    // documents being searched — the measurement flattered itself by ~17pp, and
    // no smaller difference was distinguishable from noise. Real traffic is the
    // only place the answer exists, so it has to be written down as it happens.
    recordInjectionTelemetry({
      projectId,
      promptDigest,
      expandedFamilies = [],
      topScores = [],
      indexCount = 0,
      sectionCount = 0,
      injectedBytes = 0,
      mode = "full",
      reason = null
    }) {
      const safeProjectId = assertString(projectId, "projectId", 4096);
      const safeDigest = assertString(promptDigest, "promptDigest", 256);
      const safeMode = assertString(mode, "mode", 32);
      const timestamp = nowIso(now);
      const families = (Array.isArray(expandedFamilies) ? expandedFamilies : [])
        .filter((value) => typeof value === "string" && FAMILY_KEY_PATTERN.test(value))
        .slice(0, 16);
      const scores = (Array.isArray(topScores) ? topScores : [])
        .filter((entry) => entry && typeof entry.family === "string" && FAMILY_KEY_PATTERN.test(entry.family))
        .slice(0, 8)
        .map((entry) => ({ family: entry.family, score: Number(entry.score) || 0 }));
      const record = {
        projectId: safeProjectId,
        promptDigest: safeDigest,
        expandedFamilies: families,
        topScores: scores,
        indexCount: Number.isSafeInteger(indexCount) ? indexCount : 0,
        sectionCount: Number.isSafeInteger(sectionCount) ? sectionCount : 0,
        injectedBytes: Number.isSafeInteger(injectedBytes) ? injectedBytes : 0,
        mode: safeMode,
        reason: typeof reason === "string" ? reason.slice(0, 64) : null,
        at: timestamp
      };
      return transaction(() => {
        database.prepare("INSERT INTO store_meta(key, value) VALUES (?, ?)")
          .run(`${INJECTION_TELEMETRY_META_PREFIX}${safeDigest}:${timestamp}`, JSON.stringify(record));
        // Oldest-first eviction. The recent past is what a person reasons about
        // after a change; the whole history would grow without bound on a busy
        // project and nobody would read it.
        const retained = database.prepare(
          "SELECT key FROM store_meta WHERE key LIKE ? ORDER BY rowid"
        ).all(`${INJECTION_TELEMETRY_META_PREFIX}%`);
        if (retained.length > INJECTION_TELEMETRY_MAX_STORED) {
          const remove = database.prepare("DELETE FROM store_meta WHERE key=?");
          for (const stale of retained.slice(0, retained.length - INJECTION_TELEMETRY_MAX_STORED)) {
            remove.run(stale.key);
          }
        }
        return record;
      });
    },
    // The telemetry rows, newest first, optionally scoped to one project.
    listInjectionTelemetry({ projectId = null, limit = 200 } = {}) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, 2_000)
        : 200;
      const rows = database.prepare(
        "SELECT value FROM store_meta WHERE key LIKE ? ORDER BY rowid DESC LIMIT ?"
      ).all(`${INJECTION_TELEMETRY_META_PREFIX}%`, safeLimit * 4);
      const out = [];
      for (const row of rows) {
        let parsed;
        try {
          parsed = JSON.parse(row.value);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        if (projectId && parsed.projectId !== projectId) continue;
        out.push(parsed);
        if (out.length >= safeLimit) break;
      }
      return out;
    },

    // reached. Feeding these back is what lets a later review recognise a
    // repeat instead of inventing a fresh key for the same problem.
    listReviewFamilyKeys({ jobId, limit = 32 }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeLimit = assertLimit(limit, "limit", 32, 128);
      if (safeLimit === 0) return [];
      const currentJob = getReviewJob(safeJobId);
      if (!currentJob?.project_id) return [];
      return database.prepare(`SELECT historic_job.family_key AS familyKey,
          COUNT(DISTINCT source_event.content_hash) AS occurrences
        FROM reviewer_jobs AS historic_job
        JOIN session_events AS source_event ON source_event.event_uid=historic_job.source_event_uid
        WHERE historic_job.project_id=? AND historic_job.job_id<>? AND historic_job.family_key IS NOT NULL
        GROUP BY historic_job.family_key
        ORDER BY occurrences DESC, historic_job.family_key
        LIMIT ?`)
        .all(currentJob.project_id, safeJobId, safeLimit)
        .map((row) => ({ familyKey: row.familyKey, occurrences: Number(row.occurrences) }));
    },
    completeReviewPublished({ jobId, ownerId, leaseEpoch, path: publishedPath, sha256, familyKey = null, severity = null }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      const safePublishedPath = assertString(publishedPath, "path", 4096);
      const safeSha256 = assertString(sha256, "sha256", 64);
      // A published lesson records its family too, so how often the problem has
      // recurred stays countable after it becomes a lesson.
      const safeFamilyKey = familyKey === null ? null : assertString(familyKey, "familyKey", 128);
      if (safeFamilyKey !== null && !FAMILY_KEY_PATTERN.test(safeFamilyKey)) {
        throw new TypeError("familyKey is not a controlled key");
      }
      const safeSeverity = severity === null ? null : assertString(severity, "severity", 16);
      if (safeSeverity !== null && !["Major", "Critical", "Blocker"].includes(safeSeverity)) {
        throw new TypeError("severity is not a valid value");
      }
      if (!/^[a-f0-9]{64}$/.test(safeSha256)) throw new TypeError("sha256 must be lowercase hexadecimal");
      const timestamp = nowIso(now);
      return transaction(() => {
        const completed = database.prepare(`UPDATE reviewer_jobs
          SET state='published', owner_id=NULL, lease_until=NULL, next_attempt_at=NULL,
              completed_at=?, result_code='published', error_code=NULL,
              published_path=?, published_sha256=?, family_key=COALESCE(?, family_key),
              final_severity=COALESCE(?, final_severity)
          WHERE job_id=? AND state='running' AND owner_id=? AND lease_epoch=?
            AND lease_until IS NOT NULL AND lease_until>?
          RETURNING *`).get(
          timestamp, safePublishedPath, safeSha256, safeFamilyKey, safeSeverity,
          safeJobId, safeOwnerId, safeLeaseEpoch, timestamp
        );
        if (!completed) throw reviewLeaseLost();
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: "published",
          leaseEpoch: safeLeaseEpoch,
          timestamp
        });
        return { ...completed };
      });
    },
    failReviewJob({ jobId, ownerId, leaseEpoch, reasonCode, detail = null }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safeOwnerId = assertString(ownerId, "ownerId", 512);
      const safeLeaseEpoch = assertOptionalEpoch(leaseEpoch, "leaseEpoch");
      const safeReasonCode = assertString(reasonCode, "reasonCode", 128);
      // The message that explains the code. Optional, and never required for the
      // failure to be recorded: losing the job matters more than losing the note.
      const safeDetail = detail === null
        ? null
        : String(detail).replace(/\s+/gu, " ").trim().slice(0, REVIEW_FAILURE_MAX_TEXT) || null;
      if (!REVIEW_FAILURE_CODES.has(safeReasonCode)) {
        throw new TypeError("reasonCode is not a supported review failure reason");
      }
      const current = reviewTimestamp();
      const timestamp = current.toISOString();
      const retryAfterFirst = new Date(current.getTime() + REVIEW_RETRY_DELAYS_MS[0]).toISOString();
      const retryAfterSecond = new Date(current.getTime() + REVIEW_RETRY_DELAYS_MS[1]).toISOString();
      return transaction(() => {
        const failed = database.prepare(`UPDATE reviewer_jobs
          SET state=CASE WHEN attempt>=? THEN 'failed' ELSE 'retryable' END,
              owner_id=NULL, lease_until=NULL,
              next_attempt_at=CASE attempt WHEN 1 THEN ? WHEN 2 THEN ? ELSE NULL END,
              completed_at=CASE WHEN attempt>=? THEN ? ELSE NULL END,
              result_code=NULL, error_code=?
          WHERE job_id=? AND state='running' AND owner_id=? AND lease_epoch=?
            AND attempt BETWEEN 1 AND ? AND lease_until IS NOT NULL AND lease_until>?
          RETURNING *`).get(
          MAX_REVIEW_ATTEMPTS, retryAfterFirst, retryAfterSecond,
          MAX_REVIEW_ATTEMPTS, timestamp, safeReasonCode,
          safeJobId, safeOwnerId, safeLeaseEpoch, MAX_REVIEW_ATTEMPTS, timestamp
        );
        if (!failed) throw reviewLeaseLost();
        insertReviewJobEvent({
          jobId: safeJobId,
          eventType: failed.state === "failed" ? "failed" : "retry_scheduled",
          reasonCode: safeReasonCode,
          leaseEpoch: safeLeaseEpoch,
          timestamp
        });
        if (safeDetail) {
          database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
            .run(`${REVIEW_FAILURE_META_PREFIX}${safeJobId}`, JSON.stringify({
              jobId: safeJobId,
              reasonCode: safeReasonCode,
              detail: safeDetail,
              at: timestamp
            }));
          const retained = database.prepare(
            "SELECT key FROM store_meta WHERE key LIKE ? ORDER BY rowid"
          ).all(`${REVIEW_FAILURE_META_PREFIX}%`);
          if (retained.length > REVIEW_FAILURE_MAX_STORED) {
            const remove = database.prepare("DELETE FROM store_meta WHERE key=?");
            for (const stale of retained.slice(0, retained.length - REVIEW_FAILURE_MAX_STORED)) {
              remove.run(stale.key);
            }
          }
        }
        return { ...failed };
      });
    },
    getReviewContext({ jobId, priorLimit = MAX_PRIOR_REVIEW_EVENTS, followingLimit = MAX_FOLLOWING_REVIEW_EVENTS }) {
      const safeJobId = assertString(jobId, "jobId", 512);
      const safePriorLimit = assertLimit(priorLimit, "priorLimit", MAX_PRIOR_REVIEW_EVENTS, MAX_PRIOR_REVIEW_EVENTS);
      const safeFollowingLimit = assertLimit(
        followingLimit,
        "followingLimit",
        MAX_FOLLOWING_REVIEW_EVENTS,
        MAX_FOLLOWING_REVIEW_EVENTS
      );
      const job = getReviewJob(safeJobId);
      if (!job) return null;
      const source = readContextEvent(job.source_event_uid);
      if (!source) throw reviewCandidateCollision();
      const referent = readContextEvent(job.referent_event_uid);
      const prior = safePriorLimit === 0 ? [] : database.prepare(`SELECT ${eventContextColumns}
        FROM session_events
        WHERE session_uid=?
          AND (created_at<? OR (created_at=? AND event_uid<?))
          AND event_uid<>? AND (? IS NULL OR event_uid<>?)
        ORDER BY created_at DESC, event_uid DESC LIMIT ?`).all(
        source.session_uid,
        source.created_at,
        source.created_at,
        source.event_uid,
        source.event_uid,
        job.referent_event_uid,
        job.referent_event_uid,
        safePriorLimit
      ).reverse();
      // The user corrects the same mistake across SEPARATE sessions, and the
      // evidence they gave lives in whichever session they gave it in. A window
      // scoped to one session sees the complaint and not the requirement, so the
      // reviewer keeps concluding "not the agent's fault" about a mistake the
      // user had already stated a rule for.
      //
      // Measured on one project: the user said "use the password, not the key"
      // in four different sessions over four months, and complained ten times in
      // six others. No single review ever saw both halves, which is why a lesson
      // about it was never written.
      //
      // Scoped to the PROJECT, never wider: another repository's history is a
      // different codebase with different constraints, and mixing them would let
      // one project's rule fire on another's work.
      // `session_uid` exists on both sides of the join, so the shared column
      // list has to be qualified or SQLite rejects the query as ambiguous.
      const projectEventColumns = eventContextColumns
        .split(",")
        .map((column) => `event.${column.trim()}`)
        .join(", ");
      // The project's earlier user messages. A plain "most recent N" window drops
      // the one that matters: a rule stated four months ago is the evidence that
      // decides today's complaint, and it loses its place to whatever was said
      // yesterday. SQLite cannot classify text, so a wider window is fetched here
      // and ranked below by `rankProjectPrior` — requirement-shaped messages
      // first, then recency.
      const projectPriorWindow = safePriorLimit === 0 || !job.project_id ? [] : database.prepare(`
        SELECT ${projectEventColumns}
        FROM session_events AS event
        JOIN sessions AS session ON session.session_uid = event.session_uid
        WHERE session.project_id=?
          AND event.session_uid<>?
          AND event.role='user'
          AND (event.created_at<? OR (event.created_at=? AND event.event_uid<?))
          AND event.event_uid<>?
        ORDER BY event.created_at DESC, event.event_uid DESC LIMIT ?`).all(
        job.project_id,
        source.session_uid,
        source.created_at,
        source.created_at,
        source.event_uid,
        source.event_uid,
        PROJECT_PRIOR_SCAN_LIMIT
      ).reverse();
      const following = safeFollowingLimit === 0 ? [] : database.prepare(`SELECT ${eventContextColumns}
        FROM session_events
        WHERE session_uid=?
          AND (created_at>? OR (created_at=? AND event_uid>?))
          AND event_uid<>? AND (? IS NULL OR event_uid<>?)
        ORDER BY created_at, event_uid LIMIT ?`).all(
        source.session_uid,
        source.created_at,
        source.created_at,
        source.event_uid,
        source.event_uid,
        job.referent_event_uid,
        job.referent_event_uid,
        safeFollowingLimit
      );
      return {
        job: { ...job },
        source: { ...source },
        referent: referent ? { ...referent } : null,
        prior: prior.map((row) => ({ ...row })),
        following: following.map((row) => ({ ...row })),
        // Earlier user messages from OTHER sessions of the same project, as a
        // wider window than the reviewer ultimately sees. Ranking needs the text
        // and the text is encrypted, so the caller decrypts and ranks; this layer
        // only bounds how much is read.
        projectPrior: projectPriorWindow.map((row) => ({ ...row }))
      };
    },
    assertCaptureAllowed(event) {
      return eventFields(event);
    },
    resolveOrInsertCapture,
    captureSessionEvent(event) {
      const preparedCapture = prepareCapture({ event, rawText: "" });
      return withCaptureAliases(resolveOrInsertCapture({
        preparedCapture,
        authoritativeEncryptedRef: preparedCapture.suppliedEncryptedRawRef
      }));
    },
    resolveEventObservation(input) {
      const fields = observationFields(input);
      return transaction(() => {
        const existing = eventObservation(database, fields);
        if (existing) {
          if (!samePreparedCaptureBinding(existing, fields)) throw collision();
          requireCompatibleDirectRef(existing, fields);
          return { ...existing, duplicate: true };
        }
        if (fields.event_uid) {
          const target = database.prepare("SELECT * FROM session_events WHERE event_uid=?").get(fields.event_uid);
          if (target) {
            if (!sameObservationTarget({ ...target, observed_event_uid: target.event_uid }, fields)) throw collision();
            requireCompatibleDirectRef(target, fields);
            const contextEpoch = fields.context_epoch ?? Number(target.context_epoch);
            const key = observationKey(fields.source_provider, fields.session_uid, contextEpoch, fields.source_namespace, fields.source_id);
            database.prepare(`INSERT INTO event_observations
              (observation_uid, observation_key, observation_signature, source_provider, session_uid, context_epoch,
               source_namespace, source_id, observed_event_uid, event_uid, capture_source, observed_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              observationUid(key), key, captureIdentitySignature(fields.identity), fields.source_provider, fields.session_uid, contextEpoch,
              fields.source_namespace, fields.source_id, fields.event_uid, fields.event_uid, fields.capture_source, nowIso(now)
            );
            return {
              ...eventObservation(database, { ...fields, context_epoch: contextEpoch }),
              duplicate: false
            };
          }
        }
        const incomingTimestamp = fields.source_timestamp || nowIso(now);
        if (!Number.isFinite(Date.parse(incomingTimestamp))) return null;
        const candidates = compatibleTargetCandidates(targetCompatibility(fields, incomingTimestamp));
        if (candidates.length !== 1) return null;
        const candidate = candidates[0];
        requireCompatibleDirectRef(candidate, fields);
        const contextEpoch = Number(candidate.context_epoch);
        const key = observationKey(fields.source_provider, fields.session_uid, contextEpoch, fields.source_namespace, fields.source_id);
        database.prepare(`INSERT INTO event_observations
          (observation_uid, observation_key, observation_signature, source_provider, session_uid, context_epoch,
           source_namespace, source_id, observed_event_uid, event_uid, capture_source, observed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          observationUid(key), key, captureIdentitySignature(fields.identity), fields.source_provider, fields.session_uid, contextEpoch,
          fields.source_namespace, fields.source_id, fields.event_uid || candidate.event_uid,
          candidate.event_uid, fields.capture_source, nowIso(now)
        );
        return { ...eventObservation(database, { ...fields, context_epoch: contextEpoch }), duplicate: false };
      });
    },
    getEventObservation(provider, sourceNamespace, sourceId) {
      const rows = database.prepare(`SELECT o.observation_uid, o.event_uid, o.capture_source,
          e.encrypted_raw_ref, e.session_uid, e.role, e.content_hash
        FROM event_observations o JOIN session_events e ON e.event_uid=o.event_uid
        WHERE o.source_provider=? AND o.source_namespace=? AND o.source_id=?`).all(
        assertString(provider, "provider", 64), assertString(sourceNamespace, "sourceNamespace", 128), assertString(sourceId, "sourceId", 1024)
      );
      return rows.length === 1 ? rows[0] : null;
    },
    getSessionEvent(eventUid) {
      const row = database.prepare(`SELECT event_uid, session_uid, source_event_id, source_identity, role,
        referent_event_uid, content_hash, encrypted_raw_ref, completeness
        FROM session_events WHERE event_uid=?`).get(assertString(eventUid, "event_uid", 512));
      return row ? { ...row } : null;
    },
    /**
     * The last few user messages of a session, oldest first.
     *
     * Selection used to match a lesson against the CURRENT prompt alone, which
     * cannot work for short turns: 「部署上去」 shares one term with anything.
     * Measured on a real session, that message hit 1 lesson term on its own and
     * 19 when the four preceding messages were included — the topic was in the
     * conversation, not in the four characters.
     *
     * Only user messages: the assistant's own text is what the lesson may be
     * about, and matching against it would find every lesson that describes an
     * agent mistake.
     */
    listRecentUserMessages({ sessionUid, before = null, limit = 4 }) {
      const safeSessionUid = assertString(sessionUid, "sessionUid", 512);
      const safeLimit = assertLimit(limit, "limit", 4, 16);
      if (safeLimit === 0) return [];
      const safeBefore = before === null ? null : assertString(before, "before", 64);
      const rows = safeBefore === null
        ? database.prepare(`SELECT event_uid, encrypted_raw_ref, created_at FROM session_events
            WHERE session_uid=? AND role='user'
            ORDER BY created_at DESC, event_uid DESC LIMIT ?`).all(safeSessionUid, safeLimit)
        : database.prepare(`SELECT event_uid, encrypted_raw_ref, created_at FROM session_events
            WHERE session_uid=? AND role='user' AND created_at<?
            ORDER BY created_at DESC, event_uid DESC LIMIT ?`).all(safeSessionUid, safeBefore, safeLimit);
      return rows.reverse().map((row) => ({ ...row }));
    },
    getExecutionMonitor({ monitorId }) {
      const safeMonitorId = executionMonitorId(monitorId);
      const row = database.prepare("SELECT value FROM store_meta WHERE key=?")
        .get(`${EXECUTION_MONITOR_META_PREFIX}${safeMonitorId}`);
      if (!row) return null;
      let parsed;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
      }
      return executionMonitorState(parsed, safeMonitorId);
    },
    // Every monitor record, newest first. Rows carry no timestamp — store_meta is
    // key/value only — so insertion order is the only chronology available, and
    // callers must not present it as a time. A record whose JSON no longer parses
    // is skipped rather than thrown on: a summary that dies on one bad row is
    // worse than one that reports the rest.
    listExecutionMonitors({ limit = EXECUTION_MONITOR_MAX_STORED } = {}) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, EXECUTION_MONITOR_MAX_STORED)
        : EXECUTION_MONITOR_MAX_STORED;
      const rows = database.prepare(
        "SELECT key, value FROM store_meta WHERE key LIKE ? ORDER BY rowid DESC LIMIT ?"
      ).all(`${EXECUTION_MONITOR_META_PREFIX}%`, safeLimit);
      const monitors = [];
      for (const row of rows) {
        const monitorId = row.key.slice(EXECUTION_MONITOR_META_PREFIX.length);
        try {
          monitors.push(executionMonitorState(JSON.parse(row.value), monitorId));
        } catch {}
      }
      return monitors;
    },
    // Counts one tool call for a session and reports whether the run has passed
    // the point where the user should be handed control back. The count is
    // "tool calls since the user last spoke", so the prompt hook resets it.
    // Counts how many times one artifact has been rewritten while the user has
    // stayed silent. Activity alone is not the signal: a task that runs many
    // tools and finishes is healthy, while one that rewrites the same file over
    // and over without new input is circling.
    recordExecutionToolCall({ monitorId, cli, mutating, toolLabel, target = null, tested = false,
      limit, spreadLimit, canReview = false, diagnosisExpired = () => false,
      designPermit = null }) {
      const safeMonitorId = executionMonitorId(monitorId);
      const safeCli = assertString(cli, "cli", 64);
      if (!EXECUTION_MONITOR_CLIS.has(safeCli)) throw new TypeError("cli is unsupported");
      if (typeof mutating !== "boolean") throw new TypeError("mutating must be boolean");
      const safeLabel = assertString(toolLabel, "toolLabel", 64);
      const safeTarget = target === null ? null : assertString(target, "target", 64);
      if (safeTarget !== null && !/^[a-f0-9]{1,64}$/u.test(safeTarget)) {
        throw new TypeError("target must be an opaque digest");
      }
      if (typeof tested !== "boolean") throw new TypeError("tested must be boolean");
      if (typeof canReview !== "boolean") throw new TypeError("canReview must be boolean");
      if (typeof diagnosisExpired !== "function") throw new TypeError("diagnosisExpired must be a function");
      const safeDesignPermit = validateDesignPermit(designPermit);
      const safeLimit = assertLimit(limit, "limit", 2, 4096);
      if (safeLimit < 1) throw new TypeError("limit must be positive");
      const safeSpreadLimit = assertLimit(spreadLimit, "spreadLimit", 8, EXECUTION_MONITOR_MAX_TARGETS);
      if (safeSpreadLimit < 1) throw new TypeError("spreadLimit must be positive");
      const key = `${EXECUTION_MONITOR_META_PREFIX}${safeMonitorId}`;
      return transaction(() => {
        const existingRow = database.prepare("SELECT value FROM store_meta WHERE key=?").get(key);
        let state = null;
        if (existingRow) {
          let parsed;
          try {
            parsed = JSON.parse(existingRow.value);
          } catch {
            throw new ControlStoreError("execution_monitor_state_invalid", "execution monitor state invalid");
          }
          state = executionMonitorState(parsed, safeMonitorId);
          if (state.cli !== safeCli) {
            throw new ControlStoreError("execution_monitor_collision", "execution monitor collision");
          }
        }
        const count = Math.min(MAX_CONTEXT_EPOCH, (state?.count ?? 0) + 1);
        const seenTools = { ...(state?.seenTools ?? {}) };
        if (Object.hasOwn(seenTools, safeLabel) || Object.keys(seenTools).length < EXECUTION_MONITOR_MAX_TOOLS) {
          seenTools[safeLabel] = Math.min(MAX_CONTEXT_EPOCH, (seenTools[safeLabel] ?? 0) + 1);
        }
        // A suite that ran clears the tally: the rewrites that preceded it were
        // a red-green cycle closing, not a run circling. This is the only thing
        // besides the user speaking that forgives rework, and it is deliberately
        // an action rather than a claim — an agent cannot talk its way out of
        // the counter, it has to run the tests.
        const rework = tested ? {} : { ...(state?.rework ?? {}) };
        let reworkCount = 0;
        if (safeTarget !== null) {
          if (Object.hasOwn(rework, safeTarget) || Object.keys(rework).length < EXECUTION_MONITOR_MAX_TARGETS) {
            reworkCount = Math.min(MAX_CONTEXT_EPOCH, (rework[safeTarget] ?? 0) + 1);
            rework[safeTarget] = reworkCount;
          } else {
            reworkCount = rework[safeTarget] ?? 0;
          }
        }
        // Two shapes of non-convergence, counted separately. One artifact coming
        // back repeatedly is circling in place; many artifacts each rewritten
        // once or twice is a direction that keeps widening. The second kind
        // holds every per-file counter below its limit, so it needs its own.
        const spreadCount = Object.keys(rework).length;
        const tripped = reworkCount > safeLimit || spreadCount > safeSpreadLimit;
        const corrections = state?.corrections ?? 0;
        let diagnosis = state?.diagnosis ?? null;
        // A review that never returned must not hold the run forever. Blocks
        // while one is pending do not advance the escalation counter, so without
        // a deadline a dead provider would make "ask a person" unreachable — the
        // shape that left one session waiting 2h20m. Treating it as failed puts
        // ordinary counting back in charge.
        if (diagnosis?.state === "pending" && diagnosisExpired(diagnosis)) {
          diagnosis = { state: "failed", requestedAt: diagnosis.requestedAt, verdict: null };
        }
        const intervention = tripped && mutating && !safeDesignPermit;
        // Armed by the verdict that was already handed over. It buys exactly
        // one escalation block and is then spent, because leaving it set made
        // the latch one-way: `warned` stayed false for the rest of the session,
        // so every later trip hard-blocked. Observed live at count=108 with
        // advisories=3 and verdictFreePass still true — the run had been told
        // nothing new for a hundred calls and could only keep being refused.
        const armed = state?.verdictFreePass ?? false;
        let verdictFreePass = armed;
        // First trip: warn only (soft signal), let the agent continue while
        // the review runs in the background.  Only escalate to a hard block
        // after the verdict has been delivered and the agent still circles —
        // or when no review is available to produce a verdict at all.
        const warned = intervention && canReview && !armed;
        const blocking = intervention && !warned;
        if (blocking && armed) verdictFreePass = false;
        const waiting = blocking && diagnosis?.state === "pending";
        // This call is itself a block when the counters have tripped, so it is
        // counted before the escalation test — otherwise the first block would
        // be judged against a count that does not yet include it. A block spent
        // waiting is exempt: escalating for the guard's own latency would hand
        // the run to a person for the crime of waiting.
        const blocks = blocking && !waiting
          ? Math.min(MAX_CONTEXT_EPOCH, (state?.blocks ?? 0) + 1)
          : state?.blocks ?? 0;
        const advisories = warned
          ? Math.min(MAX_CONTEXT_EPOCH, (state?.advisories ?? 0) + 1)
          : state?.advisories ?? 0;
        // Two routes reach a person: corrections that did not converge, or
        // enough blocks to show the attribution text is being ignored.
        const exhausted = corrections >= EXECUTION_MAX_SELF_CORRECTIONS
          || blocks > EXECUTION_MAX_GUARDED_BLOCKS;
        let outcome = null;
        if (warned || blocking) {
          // Order matters. A verdict in hand is delivered even at the limit: it
          // was earned before the limit was reached, and withholding it would
          // waste the review and tell the run nothing about what to narrow.
          if (diagnosis?.state === "ready" && diagnosis.verdict) outcome = "correct";
          else if (blocking && exhausted) outcome = "human";
          else if (diagnosis?.state === "pending") outcome = "await";
          else if (canReview) outcome = "dispatch";
        }
        if (outcome === "dispatch") {
          diagnosis = { state: "pending", requestedAt: nowIso(now), verdict: null };
        }
        // After delivering a verdict, arm the free pass so the next trip
        // escalates to a hard block — the agent has been told what to narrow.
        if (outcome === "correct") verdictFreePass = true;
        // Handed over once, then cleared, so the next block reviews where the run
        // got to rather than repeating an answer it has already acted on.
        const delivered = outcome === "correct" ? diagnosis.verdict : null;
        if (outcome === "correct") diagnosis = null;
        const next = {
          monitorId: safeMonitorId,
          cli: safeCli,
          count,
          seenTools,
          // Narrowing means editing the artifact the block was about, so a block
          // that leaves the counters tripped forbids the one action it just
          // demanded: the corrective write is refused for the same reason as the
          // circling it was meant to end, and the run can only hand back to the
          // user. Observed exactly that — an agent named the over-reach, gave a
          // minimal scope, then stopped, because rewriting the plan it had just
          // agreed to shrink was still blocked.
          //
          // So delivering the attribution text also grants a fresh budget. The
          // block is the interruption, not a lock: each one costs a full
          // stop-and-attribute, and a run that keeps circling pays it again and
          // ends up at a person. Escalation is deliberately excluded — that text
          // says do not retry the write, so granting a budget alongside it would
          // contradict the instruction being given.
          // "dispatch" and "await" are excluded as well. Granting a budget when
          // the review is launched would clear the counters that trip the next
          // block, so the run would sail through the whole wait unguarded and no
          // second block would ever collect the verdict. Measured: the call
          // after a dispatch came back allowed instead of waiting.
          // A verdict is granted one too: it names what to withdraw, and
          // withdrawing means rewriting the artifact the block was about, so
          // refusing that write would deadlock the verdict path exactly as it
          // deadlocked the attribution path.
          //
          // "dispatch" and "await" are refused. Granting a budget when the
          // review is launched would clear the counters that trip the next
          // block, so the run would sail through the whole wait unguarded and no
          // later block would ever collect the verdict. Measured: the call after
          // a dispatch came back allowed instead of waiting.
          rework: (blocking || warned) && (outcome === null || outcome === "correct") ? {} : rework,
          overLimit: blocking && (outcome === null || outcome === "correct") ? false : tripped,
          corrections,
          blocks,
          advisories,
          verdictFreePass,
          diagnosis
        };
        database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify(next));
        const retainedRows = database.prepare("SELECT key FROM store_meta WHERE key LIKE ? ORDER BY key")
          .all(`${EXECUTION_MONITOR_META_PREFIX}%`);
        if (retainedRows.length > EXECUTION_MONITOR_MAX_STORED) {
          const deleteRow = database.prepare("DELETE FROM store_meta WHERE key=?");
          for (const stale of retainedRows.slice(0, retainedRows.length - EXECUTION_MONITOR_MAX_STORED)) {
            if (stale.key !== key) deleteRow.run(stale.key);
          }
        }
        // Reads always run, so the agent can still inspect and hand back. Which
        // signal tripped is reported, because the two shapes need different
        // instructions: narrow one artifact, or narrow the whole direction.
        const shape = reworkCount > safeLimit ? "rework" : spreadCount > safeSpreadLimit ? "spread" : null;
        return {
          ...next,
          // What this call did, which is not what was stored: a granted block
          // stores fresh counters for the corrective write that follows, while
          // the caller still has to be told this call was refused.
          rework,
          overLimit: tripped,
          reworkCount,
          spreadCount,
          shape,
          // warned = soft signal (let agent continue), stop = hard block.
          // warned is true on the first trip while a review is pending;
          // stop becomes true after the verdict free pass is consumed.
          warned,
          // What the caller should do about this block: "dispatch" launches a
          // review and says so, "await" reports one already running, "correct"
          // hands over the verdict below, "human" stops correcting and asks a
          // person, and null asks the run to attribute the over-reach itself.
          outcome,
          verdict: delivered,
          stop: blocking
        };
      });
    },
    // Where a finished review writes its answer. Called by the detached process,
    // never by the guard. The correction is counted on arrival rather than on
    // dispatch, so a review that dies costs the run nothing: it does not consume
    // one of the two attempts before a person is asked.
    recordExecutionDiagnosis({ monitorId, verdict, failed = false }) {
      const safeMonitorId = executionMonitorId(monitorId);
      const safeVerdict = failed ? null : assertString(verdict, "verdict", 4096);
      const key = `${EXECUTION_MONITOR_META_PREFIX}${safeMonitorId}`;
      return transaction(() => {
        const existingRow = database.prepare("SELECT value FROM store_meta WHERE key=?").get(key);
        if (!existingRow) return { recorded: false };
        let state;
        try {
          state = executionMonitorState(JSON.parse(existingRow.value), safeMonitorId);
        } catch {
          return { recorded: false };
        }
        // Only a review this run actually asked for can be answered, so a verdict
        // cannot be planted against a session that never dispatched one.
        if (state.diagnosis?.state !== "pending") return { recorded: false };
        const next = {
          ...state,
          corrections: failed
            ? state.corrections
            : Math.min(MAX_CONTEXT_EPOCH, state.corrections + 1),
          diagnosis: failed
            ? { state: "failed", requestedAt: state.diagnosis.requestedAt, verdict: null }
            : { state: "ready", requestedAt: state.diagnosis.requestedAt, verdict: safeVerdict }
        };
        database.prepare("UPDATE store_meta SET value=? WHERE key=?").run(JSON.stringify(next), key);
        return { recorded: true, corrections: next.corrections };
      });
    },
    // The user speaking is new evidence, so the monitor starts over. Nothing is
    // carried, including the correction count. That count exists to decide when
    // a run needs a person, and a person just spoke; carrying it left monitors
    // sitting at the limit with no review ever dispatched, so `exhausted` was
    // true before `canReview` was reached and every later block went straight to
    // "ask a person" while the independent review never ran.
    resetExecutionMonitor({ monitorId }) {
      const safeMonitorId = executionMonitorId(monitorId);
      const key = `${EXECUTION_MONITOR_META_PREFIX}${safeMonitorId}`;
      return transaction(() => {
        const existingRow = database.prepare("SELECT value FROM store_meta WHERE key=?").get(key);
        if (!existingRow) return { reset: false };
        // Soft-signal state must reset when the user speaks: a new prompt is
        // fresh evidence, so the warn→block cycle starts over.
        database.prepare("DELETE FROM store_meta WHERE key=?").run(key);
        return { reset: true, corrections: 0 };
      });
    },
    recordCaptureFailOpen({ eventType, reasonCode, sourceProvider = null, sessionUid = null, eventUid = null, createdAt }) {
      const record = {
        event_type: assertString(eventType, "eventType", 128),
        reason_code: assertString(reasonCode, "reasonCode", 128),
        source_provider: assertOptionalString(sourceProvider, "sourceProvider", 64),
        session_uid: assertOptionalString(sessionUid, "sessionUid", 512),
        event_uid: assertOptionalString(eventUid, "eventUid", 512),
        created_at: assertString(createdAt, "createdAt", 128)
      };
      return transaction(() => {
        const existing = database.prepare("SELECT value FROM store_meta WHERE key=?").get(CAPTURE_FAIL_OPEN_META_KEY);
        let records = [];
        if (existing) {
          try {
            const parsed = JSON.parse(existing.value);
            if (Array.isArray(parsed)) records = parsed;
          } catch {
            records = [];
          }
        }
        records = [...records, record].slice(-MAX_CAPTURE_FAIL_OPEN_RECORDS);
        database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(
          CAPTURE_FAIL_OPEN_META_KEY,
          JSON.stringify(records)
        );
        return record;
      });
    },
    listCaptureFailOpen() {
      const row = database.prepare("SELECT value FROM store_meta WHERE key=?").get(CAPTURE_FAIL_OPEN_META_KEY);
      if (!row) return [];
      try {
        const parsed = JSON.parse(row.value);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },
    designPermitCache: {
      get(key) {
        const row = database.prepare("SELECT value FROM store_meta WHERE key=?").get(key);
        return row ? row.value : undefined;
      },
      set(key, value) {
        database.prepare(`INSERT INTO store_meta(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
      },
      delete(key) {
        database.prepare("DELETE FROM store_meta WHERE key=?").run(key);
      },
      countPrefix(prefix) {
        const rows = database.prepare("SELECT COUNT(*) as cnt FROM store_meta WHERE key LIKE ?")
          .get(`${prefix}%`);
        return rows ? rows.cnt : 0;
      },
      oldestKey(prefix) {
        const row = database.prepare("SELECT key FROM store_meta WHERE key LIKE ? ORDER BY rowid ASC LIMIT 1")
          .get(`${prefix}%`);
        return row ? row.key : undefined;
      }
    },

    close() {
      database.close();
    }
  };
}

export function listUserTables(database) {
  return database.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map((row) => row.name);
}

function verifyControlSchema(
  database,
  requireSchemaVersion,
  expectedSignature = CONTROL_SCHEMA_SIGNATURE,
  expectedSqlSignature = CONTROL_SCHEMA_SQL_SIGNATURE
) {
  let versions;
  try {
    versions = database.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => Number(row.version));
  } catch {
    throw new ControlStoreError(CONTROL_SCHEMA_MISMATCH, CONTROL_SCHEMA_MISMATCH);
  }
  if (versions.length !== 1 || versions[0] !== requireSchemaVersion) {
    throw new ControlStoreError(CONTROL_SCHEMA_MISMATCH, CONTROL_SCHEMA_MISMATCH);
  }
  const expected = Object.keys(expectedSignature);
  if (JSON.stringify(listUserTables(database)) !== JSON.stringify(expected)) {
    throw new ControlStoreError(CONTROL_SCHEMA_MISMATCH, CONTROL_SCHEMA_MISMATCH);
  }
  const schemaObjects = database.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE type IN ('table', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
  const expectedSchemaObjects = Object.entries(expectedSqlSignature).map(([name, sql]) => ({
    type: "table",
    name,
    tbl_name: name,
    sql
  })).sort((left, right) => left.name.localeCompare(right.name));
  if (JSON.stringify(schemaObjects) !== JSON.stringify(expectedSchemaObjects)) {
    throw new ControlStoreError(CONTROL_SCHEMA_MISMATCH, CONTROL_SCHEMA_MISMATCH);
  }
  for (const [table, signature] of Object.entries(expectedSignature)) {
    const escapedTable = table.replaceAll("'", "''");
    const columns = database.prepare(`PRAGMA table_xinfo('${escapedTable}')`).all().map((row) => [
      row.name, row.type, Number(row.notnull), row.dflt_value, Number(row.pk), Number(row.hidden)
    ]);
    const indexes = database.prepare(`PRAGMA index_list('${escapedTable}')`).all().map((row) => {
      const escapedIndex = row.name.replaceAll("'", "''");
      const indexedColumns = database.prepare(`PRAGMA index_xinfo('${escapedIndex}')`).all().map((column) => [
        Number(column.seqno), Number(column.cid), column.name, Number(column.desc), column.coll, Number(column.key)
      ]);
      return [Number(row.unique), row.origin, Number(row.partial), indexedColumns];
    }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    const foreignKeys = database.prepare(`PRAGMA foreign_key_list('${escapedTable}')`).all().map((row) => [
      row.table, row.from, row.to, row.on_update, row.on_delete, row.match
    ]).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    const actual = { columns, indexes, foreignKeys };
    if (JSON.stringify(actual) !== JSON.stringify(signature)) {
      throw new ControlStoreError(CONTROL_SCHEMA_MISMATCH, CONTROL_SCHEMA_MISMATCH);
    }
  }
}

function boundedBusyTimeoutMs(value = SQLITE_BUSY_TIMEOUT_MS) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_SQLITE_BUSY_TIMEOUT_MS) {
    throw new TypeError("busyTimeoutMs must be a bounded non-negative integer");
  }
  return value;
}

function configureConnection(database, busyTimeoutMs = SQLITE_BUSY_TIMEOUT_MS) {
  const timeoutMs = boundedBusyTimeoutMs(busyTimeoutMs);
  database.exec(`PRAGMA busy_timeout = ${timeoutMs}; PRAGMA foreign_keys = ON;`);
}

// Severity is needed by the rules-tier gate: Major + 3, Critical + 2, Blocker + 1.
export function migrateControlSchemaV3ToV4(database, now = () => new Date()) {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(REVIEWER_SEVERITY_SQL);
    database.prepare("DELETE FROM schema_migrations").run();
    database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
      .run(SCHEMA_VERSION, nowIso(now));
    verifyControlSchema(database, SCHEMA_VERSION);
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

export function migrateControlSchemaV2ToV3(database, now = () => new Date()) {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(REVIEWER_FAMILY_KEY_SQL);
    database.prepare("DELETE FROM schema_migrations").run();
    database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
      .run(3, nowIso(now));
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

export function migrateControlSchemaV1ToV2(database, now = () => new Date()) {
  database.exec("BEGIN IMMEDIATE");
  try {
    verifyControlSchema(database, 1, CONTROL_SCHEMA_V1_SIGNATURE, CONTROL_SCHEMA_V1_SQL_SIGNATURE);
    database.exec(CONVERGENCE_SCHEMA_SQL);
    database.prepare("DELETE FROM schema_migrations").run();
    database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
      .run(2, nowIso(now));
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function initializeOrMigrateSchema(database, now) {
  const hasMigrationTable = database.prepare(`SELECT 1 AS present FROM sqlite_schema
    WHERE type='table' AND name='schema_migrations'`).get();
  if (!hasMigrationTable) {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(SCHEMA_SQL);
      database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
        .run(SCHEMA_VERSION, nowIso(now));
      verifyControlSchema(database, SCHEMA_VERSION);
      database.exec("COMMIT");
      return;
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  const versions = database.prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all().map((row) => Number(row.version));
  if (versions.length === 1 && versions[0] === SCHEMA_VERSION) {
    verifyControlSchema(database, SCHEMA_VERSION);
    return;
  }
  if (versions.length === 1 && versions[0] === 3) {
    migrateControlSchemaV3ToV4(database, now);
    verifyControlSchema(database, SCHEMA_VERSION);
    return;
  }
  if (versions.length === 1 && versions[0] === 2) {
    migrateControlSchemaV2ToV3(database, now);
    return initializeOrMigrateSchema(database, now);
  }
  if (versions.length !== 1 || versions[0] !== 1) {
    throw new ControlStoreError(CONTROL_SCHEMA_MISMATCH, CONTROL_SCHEMA_MISMATCH);
  }

  migrateControlSchemaV1ToV2(database, now);
  initializeOrMigrateSchema(database, now);
}

export function initializeControlStore({ paths, now = () => new Date() }) {
  requireDatabase();
  if (!paths?.controlDatabase || !paths?.dataRoot) throw new TypeError("paths.controlDatabase and paths.dataRoot are required");
  ensurePrivateDirectory(paths.dataRoot, "data root");
  ensurePrivateDirectory(path.dirname(paths.controlDatabase), "control store directory");
  if (existsSync(paths.controlDatabase)) assertExistingPrivateDatabase(paths.controlDatabase);
  const database = new DatabaseSync(paths.controlDatabase);
  try {
    chmodSync(paths.controlDatabase, 0o600);
    configureConnection(database);
    initializeOrMigrateSchema(database, now);
    return createStore(database, now);
  } catch (error) {
    database.close();
    throw error;
  }
}

export function openControlStore({
  paths,
  now = () => new Date(),
  requireSchemaVersion = SCHEMA_VERSION,
  busyTimeoutMs = SQLITE_BUSY_TIMEOUT_MS
}) {
  requireDatabase();
  assertControlDatabasePath(paths);
  const timeoutMs = boundedBusyTimeoutMs(busyTimeoutMs);
  const database = new DatabaseSync(paths.controlDatabase);
  try {
    configureConnection(database, timeoutMs);
    verifyControlSchema(database, requireSchemaVersion);
    return createStore(database, now);
  } catch (error) {
    database.close();
    throw error;
  }
}

export function openControlStoreReadOnly({
  paths,
  now = () => new Date(),
  busyTimeoutMs = SQLITE_BUSY_TIMEOUT_MS,
  logger = () => {}
}) {
  requireDatabase();
  if (typeof logger !== "function") throw new TypeError("logger must be a function");
  assertControlDatabasePath(paths);
  const timeoutMs = boundedBusyTimeoutMs(busyTimeoutMs);
  const snapshot = createReadOnlyControlSnapshot(paths.controlDatabase, logger);
  let database;
  try {
    database = new DatabaseSync(snapshot.snapshotDatabase, { readOnly: true });
    configureConnection(database, timeoutMs);
    verifyControlSchema(database, SCHEMA_VERSION);
    logger(Object.freeze({
      action: "read_only_snapshot_opened", state: "active", snapshotId: snapshot.snapshotId
    }));
    const store = createStore(database, now);
    let closed = false;
    store.close = () => {
      if (closed) return;
      closed = true;
      let closeError = null;
      try {
        database.close();
      } catch (error) {
        closeError = error;
      } finally {
        rmSync(snapshot.snapshotRoot, { recursive: true, force: true });
      }
      logger(Object.freeze({
        action: "read_only_snapshot_cleaned", state: "closed", snapshotId: snapshot.snapshotId
      }));
      if (closeError) throw closeError;
    };
    return store;
  } catch (error) {
    try { database?.close(); } catch {}
    rmSync(snapshot.snapshotRoot, { recursive: true, force: true });
    throw error instanceof ControlStoreError ? error : unavailable();
  }
}
