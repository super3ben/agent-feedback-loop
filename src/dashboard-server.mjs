/**
 * Local HTTP server for the reflection-injection dashboard.
 *
 * Bound to loopback only: the store holds captured user prompts' metadata and
 * lesson text, and this page is for the person at this machine, not a network
 * service. It reads nothing itself — `loadSnapshot` is supplied by the caller
 * so the store access (and its read-only snapshotting) stays where the rest of
 * the CLI already opens stores.
 */
import { createServer } from "node:http";

import { renderDashboardPage } from "./dashboard-page.mjs";

const MAX_WINDOW_DAYS = 365;

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(body);
}

function sendHtml(response, html) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"
  });
  response.end(html);
}

export function parseDashboardQuery(searchParams) {
  const windowRaw = searchParams.get("window");
  let windowDays = 7;
  if (windowRaw !== null && windowRaw !== "") {
    const parsed = Number(windowRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_WINDOW_DAYS) {
      return { error: `window must be an integer between 1 and ${MAX_WINDOW_DAYS}` };
    }
    windowDays = parsed;
  }
  const project = searchParams.get("project");
  return {
    windowDays,
    projectId: project && project.trim() ? project.trim() : null
  };
}

export function createDashboardServer({ loadSnapshot, pageHtml = renderDashboardPage() }) {
  if (typeof loadSnapshot !== "function") {
    throw new TypeError("loadSnapshot must be a function");
  }
  return createServer((request, response) => {
    let url;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(response, 400, { error: "invalid_url" });
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" });
      response.end();
      return;
    }
    if (url.pathname === "/") {
      sendHtml(response, pageHtml);
      return;
    }
    if (url.pathname === "/api/health") {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/dashboard") {
      const query = parseDashboardQuery(url.searchParams);
      if (query.error) {
        sendJson(response, 400, { error: query.error });
        return;
      }
      Promise.resolve()
        .then(() => loadSnapshot({ windowDays: query.windowDays, projectId: query.projectId }))
        .then((snapshot) => sendJson(response, 200, snapshot))
        .catch((error) => {
          sendJson(response, 500, {
            error: "snapshot_failed",
            message: error instanceof Error ? error.message : String(error)
          });
        });
      return;
    }
    sendJson(response, 404, { error: "not_found" });
  });
}
