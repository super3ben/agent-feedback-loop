/**
 * The dashboard page. A single self-contained HTML document: no external
 * stylesheet, script or font, because it is served by a local process and
 * should work offline. The page polls /api/dashboard and re-renders; the
 * server decides what "now" is, so the page never computes its own clock.
 */

const STYLE = `
:root {
  color-scheme: light;
  --page: #f9f9f7;
  --surface: #fcfcfb;
  --ink: #0b0b0b;
  --ink-2: #52514e;
  --muted: #898781;
  --grid: #e1e0d9;
  --axis: #c3c2b7;
  --border: rgba(11,11,11,0.10);
  --series-1: #2a78d6;
  --good: #0ca30c;
  --warning: #fab219;
  --serious: #ec835a;
  --critical: #d03b3b;
  --hover: rgba(11,11,11,0.045);
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) {
    color-scheme: dark;
    --page: #0d0d0d;
    --surface: #1a1a19;
    --ink: #f0efec;
    --ink-2: #c3c2b7;
    --muted: #898781;
    --grid: #2c2c2a;
    --axis: #383835;
    --border: rgba(255,255,255,0.10);
    --series-1: #3987e5;
    --hover: rgba(255,255,255,0.05);
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --page: #0d0d0d;
  --surface: #1a1a19;
  --ink: #f0efec;
  --ink-2: #c3c2b7;
  --muted: #898781;
  --grid: #2c2c2a;
  --axis: #383835;
  --border: rgba(255,255,255,0.10);
  --series-1: #3987e5;
  --hover: rgba(255,255,255,0.05);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--page);
  color: var(--ink);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 14px;
  line-height: 1.45;
}
.wrap { max-width: 1240px; margin: 0 auto; padding: 20px 16px 48px; }
header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px 20px; margin-bottom: 18px; }
h1 { font-size: 20px; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
.sub { color: var(--muted); font-size: 12px; font-weight: 400; margin-left: 8px; }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-left: auto; }
.controls select, .controls button {
  font: inherit; font-size: 13px; color: var(--ink); background: var(--surface);
  border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px;
}
.controls button { cursor: pointer; }
.controls button:hover { background: var(--hover); }
.live { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2); white-space: nowrap; }
.live .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--good); }
.live.offline .dot { background: var(--critical); }
.live.offline { color: var(--critical); }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(168px, 1fr)); gap: 12px; margin-bottom: 16px; }
.kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; }
.kpi .label { font-size: 12px; color: var(--ink-2); }
.kpi .value { font-size: 26px; font-weight: 650; letter-spacing: -0.02em; margin-top: 2px; font-variant-numeric: tabular-nums; }
.kpi .hint { font-size: 12px; color: var(--muted); margin-top: 2px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; }
.card-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 12px; margin-bottom: 10px; }
.card-head h2 { font-size: 14px; font-weight: 650; margin: 0; }
.card-head .hint { font-size: 12px; color: var(--muted); }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
@media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
.chart { position: relative; }
.chart svg { display: block; width: 100%; height: auto; }
.chart .bar { fill: var(--series-1); }
.chart .bar:hover { fill-opacity: 0.82; }
.chart .gridline { stroke: var(--grid); stroke-width: 1; }
.chart .axis { stroke: var(--axis); stroke-width: 1; }
.chart text { fill: var(--muted); font-size: 11px; }
.tooltip {
  position: fixed; pointer-events: none; z-index: 10; display: none;
  background: var(--surface); color: var(--ink); border: 1px solid var(--border);
  border-radius: 8px; padding: 6px 9px; font-size: 12px;
  box-shadow: 0 4px 14px rgba(0,0,0,0.14);
}
.tooltip strong { display: block; font-size: 13px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th { text-align: left; font-weight: 550; color: var(--muted); font-size: 12px; padding: 6px 8px; border-bottom: 1px solid var(--border); white-space: nowrap; }
td { padding: 6px 8px; border-bottom: 1px solid var(--grid); vertical-align: top; }
tr:hover td { background: var(--hover); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--ink-2); }
.title { color: var(--ink-2); font-size: 12px; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pill { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; white-space: nowrap; }
.pill .icon { font-weight: 700; }
.tone-good { color: var(--good); }
.tone-critical { color: var(--critical); }
.tone-warning { color: var(--warning); }
.tone-muted { color: var(--muted); }
.badge { display: inline-block; font-size: 11px; color: var(--ink-2); border: 1px solid var(--border); border-radius: 6px; padding: 1px 6px; margin-right: 4px; }
.channels { display: flex; gap: 6px; }
details { margin-top: 8px; }
summary { cursor: pointer; color: var(--muted); font-size: 12px; }
details table { margin-top: 6px; }
.empty { color: var(--muted); font-size: 13px; padding: 10px 0; }
footer { color: var(--muted); font-size: 12px; margin-top: 8px; }
`;

const SCRIPT = `
(function () {
  "use strict";
  var state = { window: 7, project: "" };
  var tooltip = document.getElementById("tooltip");
  var live = document.getElementById("live");
  var liveText = document.getElementById("live-text");
  var lastSnapshot = null;

  var STATE_LABELS = {
    preempted: { text: "再次遇到 · 未复发", icon: "✓", tone: "good" },
    recurred: { text: "注入后复发", icon: "✕", tone: "critical" },
    dormant: { text: "仅一次机会", icon: "○", tone: "muted" },
    too_early: { text: "观察期未满", icon: "◐", tone: "warning" },
    never_delivered: { text: "未注入", icon: "–", tone: "muted" }
  };

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n)) return "0 B";
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return Math.round(n) + " B";
  }

  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var pad = function (x) { return String(x).padStart(2, "0"); };
    return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function pct(part, total) {
    if (!total) return "0%";
    return Math.round((part / total) * 100) + "%";
  }

  function pill(state) {
    var info = STATE_LABELS[state] || { text: state, icon: "·", tone: "muted" };
    return '<span class="pill tone-' + info.tone + '"><span class="icon">' + info.icon + '</span>' + esc(info.text) + '</span>';
  }

  function outcomePill(outcome) {
    if (outcome === "recurred") {
      return '<span class="pill tone-critical"><span class="icon">✕</span>注入后复发</span>';
    }
    return '<span class="pill tone-good"><span class="icon">✓</span>同会话未复发</span>';
  }

  function renderKpis(s) {
    var t = s.totals;
    var tiles = [
      { label: "注入文档次", value: t.emissions, hint: "覆盖 " + t.sessions + " 个会话 · " + t.families + " 个家族" },
      { label: "注入轮次", value: t.prompts, hint: "命中 " + t.hitPrompts + " 轮 · " + fmtBytes(t.bytes) },
      { label: "同会话未复发", value: t.quietPairs, hint: "占 " + pct(t.quietPairs, t.pairs) + "（共 " + t.pairs + " 对）" },
      { label: "注入后复发", value: t.recurredPairs, hint: "占 " + pct(t.recurredPairs, t.pairs) },
      { label: "再次遇到未复发家族", value: (t.states && t.states.preempted) || 0, hint: "唯一正向证据 · 观察期 30 天" },
      { label: "累计注入", value: t.allTime.emissions, hint: "累计 " + t.allTime.sessions + " 个会话" }
    ];
    document.getElementById("kpis").innerHTML = tiles.map(function (tile) {
      return '<div class="kpi"><div class="label">' + esc(tile.label) + '</div>'
        + '<div class="value">' + esc(tile.value) + '</div>'
        + '<div class="hint">' + esc(tile.hint) + '</div></div>';
    }).join("");
  }

  function renderChart(s) {
    var daily = s.daily || [];
    var width = 720, height = 190, padL = 34, padR = 8, padT = 10, padB = 26;
    var innerW = width - padL - padR, innerH = height - padT - padB;
    var max = Math.max(1, ...daily.map(function (d) { return d.emissions; }));
    var step = innerW / Math.max(1, daily.length);
    var barW = Math.max(4, step - 6);
    var parts = [];
    for (var g = 0; g <= 2; g += 1) {
      var gy = padT + innerH - (g / 2) * innerH;
      parts.push('<line class="gridline" x1="' + padL + '" y1="' + gy + '" x2="' + (width - padR) + '" y2="' + gy + '"></line>');
      parts.push('<text x="' + (padL - 6) + '" y="' + (gy + 4) + '" text-anchor="end">' + Math.round((max * g) / 2) + '</text>');
    }
    parts.push('<line class="axis" x1="' + padL + '" y1="' + (padT + innerH) + '" x2="' + (width - padR) + '" y2="' + (padT + innerH) + '"></line>');
    daily.forEach(function (d, i) {
      var x = padL + i * step + (step - barW) / 2;
      var h = (d.emissions / max) * innerH;
      var y = padT + innerH - h;
      var r = Math.min(4, h);
      var path = "M" + x + "," + (padT + innerH) + " L" + x + "," + (y + r)
        + " Q" + x + "," + y + " " + (x + r) + "," + y
        + " L" + (x + barW - r) + "," + y
        + " Q" + (x + barW) + "," + y + " " + (x + barW) + "," + (y + r)
        + " L" + (x + barW) + "," + (padT + innerH) + " Z";
      parts.push('<path class="bar" d="' + path + '" data-date="' + esc(d.date) + '" data-count="' + d.emissions + '"></path>');
      if (i % 2 === 0 || i === daily.length - 1) {
        parts.push('<text x="' + (padL + i * step + step / 2) + '" y="' + (height - 8) + '" text-anchor="middle">' + esc(d.date.slice(5)) + '</text>');
      }
    });
    var svg = '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="每日注入文档数">' + parts.join("") + '</svg>';
    document.getElementById("chart").innerHTML = svg;

    var rows = daily.slice().reverse().map(function (d) {
      return "<tr><td>" + esc(d.date) + '</td><td class="num">' + d.emissions + "</td></tr>";
    }).join("");
    document.getElementById("daily-table").innerHTML =
      '<table><thead><tr><th>日期</th><th class="num">注入文档次</th></tr></thead><tbody>' + rows + "</tbody></table>";

    Array.prototype.forEach.call(document.querySelectorAll("#chart .bar"), function (bar) {
      bar.addEventListener("mousemove", function (event) {
        tooltip.style.display = "block";
        tooltip.innerHTML = "<strong>" + esc(bar.getAttribute("data-date")) + "</strong>"
          + "注入 " + esc(bar.getAttribute("data-count")) + " 次";
        tooltip.style.left = (event.clientX + 12) + "px";
        tooltip.style.top = (event.clientY - 34) + "px";
      });
      bar.addEventListener("mouseleave", function () { tooltip.style.display = "none"; });
    });
  }

  function renderFeed(s) {
    var rows = (s.feed || []).map(function (item) {
      return "<tr>"
        + '<td class="mono">' + esc(fmtTime(item.at)) + "</td>"
        + "<td>" + esc(item.projectName) + "</td>"
        + '<td class="mono">' + esc(item.sessionShort) + "</td>"
        + "<td>" + esc(item.family) + "</td>"
        + "<td>" + (item.severity ? '<span class="badge">' + esc(item.severity) + "</span>" : "—") + "</td>"
        + "<td>" + (item.channel === "rules-block" ? "规则块" : "选择注入") + "</td>"
        + '<td class="title" title="' + esc(item.title) + '">' + esc(item.title) + "</td>"
        + "<td>" + outcomePill(item.outcome) + "</td>"
        + "</tr>";
    }).join("");
    document.getElementById("feed").innerHTML = rows
      ? '<table><thead><tr><th>时间</th><th>项目</th><th>会话</th><th>家族</th><th>严重度</th><th>通道</th><th>文档</th><th>会话内结果</th></tr></thead><tbody>' + rows + "</tbody></table>"
      : '<div class="empty">这个窗口内还没有注入记录。</div>';
  }

  function renderFamilies(s) {
    var rows = (s.families || []).slice(0, 24).map(function (item) {
      return "<tr>"
        + "<td>" + esc(item.family) + "</td>"
        + "<td>" + (item.severity ? '<span class="badge">' + esc(item.severity) + "</span>" : "—") + "</td>"
        + "<td>" + pill(item.state) + "</td>"
        + '<td class="num">' + item.deliveries + "</td>"
        + '<td class="num">' + item.sessions + "</td>"
        + '<td class="num">' + item.recurrences + "</td>"
        + '<td class="mono">' + esc(fmtTime(item.lastDeliveredAt)) + "</td>"
        + "</tr>";
    }).join("");
    document.getElementById("families").innerHTML = rows
      ? '<table><thead><tr><th>家族</th><th>严重度</th><th>状态</th><th class="num">注入</th><th class="num">会话</th><th class="num">复发</th><th>最近注入</th></tr></thead><tbody>' + rows + "</tbody></table>"
      : '<div class="empty">还没有已注入的家族。</div>';
  }

  function renderSessions(s) {
    var rows = (s.sessions || []).slice(0, 20).map(function (item) {
      return "<tr>"
        + '<td class="mono">' + esc(item.sessionShort) + "</td>"
        + "<td>" + esc(item.cli || "") + "</td>"
        + "<td>" + esc(item.projectName) + "</td>"
        + '<td class="num">' + item.families + "</td>"
        + '<td class="num">' + item.recurred + "</td>"
        + '<td class="mono">' + esc(fmtTime(item.lastAt)) + "</td>"
        + "</tr>";
    }).join("");
    document.getElementById("sessions").innerHTML = rows
      ? '<table><thead><tr><th>会话</th><th>CLI</th><th>项目</th><th class="num">注入家族</th><th class="num">复发</th><th>最近注入</th></tr></thead><tbody>' + rows + "</tbody></table>"
      : '<div class="empty">这个窗口内还没有会话注入记录。</div>';
  }

  function renderProjectSelect(s) {
    var select = document.getElementById("project");
    var current = state.project;
    var options = ['<option value="">全部项目</option>'].concat((s.projects || []).map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === current ? " selected" : "") + ">"
        + esc(p.name) + " (" + p.count + ")</option>";
    }));
    select.innerHTML = options.join("");
  }

  function render(s) {
    lastSnapshot = s;
    renderProjectSelect(s);
    renderKpis(s);
    renderChart(s);
    renderFeed(s);
    renderFamilies(s);
    renderSessions(s);
    document.getElementById("generated").textContent = "数据生成于 " + fmtTime(s.generatedAt) + " · 窗口 " + s.windowDays + " 天";
  }

  function setLive(ok) {
    live.classList.toggle("offline", !ok);
    liveText.textContent = ok ? "实时" : "连接中断，重试中";
  }

  function refresh() {
    var params = new URLSearchParams({ window: String(state.window) });
    if (state.project) params.set("project", state.project);
    fetch("/api/dashboard?" + params.toString(), { cache: "no-store" })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (snapshot) { render(snapshot); setLive(true); })
      .catch(function () { setLive(false); });
  }

  document.getElementById("window").addEventListener("change", function (event) {
    state.window = Number(event.target.value);
    refresh();
  });
  document.getElementById("project").addEventListener("change", function (event) {
    state.project = event.target.value;
    refresh();
  });
  document.getElementById("refresh").addEventListener("click", refresh);

  refresh();
  setInterval(refresh, 3000);
})();
`;

export function renderDashboardPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>反思注入看板 · agent-feedback-loop</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>反思注入看板<span class="sub">agent-feedback-loop</span></h1>
    <div class="controls">
      <select id="project" aria-label="项目"></select>
      <select id="window" aria-label="时间窗口">
        <option value="1">近 1 天</option>
        <option value="7" selected>近 7 天</option>
        <option value="30">近 30 天</option>
      </select>
      <button id="refresh" type="button">刷新</button>
      <span class="live" id="live"><span class="dot"></span><span id="live-text">实时</span></span>
    </div>
  </header>
  <section class="kpis" id="kpis"></section>
  <section class="card">
    <div class="card-head"><h2>每日注入文档数</h2><span class="hint">近 14 天 · 按最后一次注入时间</span></div>
    <div class="chart" id="chart"></div>
    <details><summary>数据表</summary><div id="daily-table"></div></details>
  </section>
  <section class="grid">
    <div class="card">
      <div class="card-head"><h2>最近注入流</h2><span class="hint">每条 = 一次「文档 × 会话」投递</span></div>
      <div id="feed"></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>家族效果</h2><span class="hint">状态来自 lifecycle 分类</span></div>
      <div id="families"></div>
    </div>
  </section>
  <section class="card">
    <div class="card-head"><h2>会话</h2><span class="hint">按最近注入排序</span></div>
    <div id="sessions"></div>
  </section>
  <footer>
    <span id="generated"></span>
    <div>注：「同会话未复发」与「再次遇到未复发」是相关性信号，不是因果证明；「注入后复发」= 同一会话在注入之后又出现同族投诉。</div>
  </footer>
</div>
<div class="tooltip" id="tooltip"></div>
<script>${SCRIPT}</script>
</body>
</html>`;
}
