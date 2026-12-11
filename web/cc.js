// Claude Code sessions page (#/cc): a read-only view of the Claude Code sessions on this computer that run
// outside agent-swarm, grouped by project. Data comes from /api/cc (swarm/ccwatch.py).
// The map reuses the Kineviz renderer (KG) with its own model: a folder node per project, its sessions
// around it, and running or just-finished subagents further out. Tool calls make the session node ripple;
// a new subagent gets a meteor from its session, and a finished one sends a meteor back.
"use strict";

const CC = { data: null, gMode: null, seen: new Map(), subs: new Map(), sel: null, agent: null, detail: null, prompts: false,
             filter: "all", more: 0, tab: "console", groups: new Map(), order: "", returnTo: null, loading: false, resize: null, bodyKey: "" };
const CC_COLOR = { busy: RING.running, waiting: RING.waiting, idle: RING.idle, ended: "#3E5A84" };
const CC_DOT = { busy: "running", waiting: "waiting", idle: "idle", ended: "absent" };
const CC_ORDER = ["waiting", "busy", "idle", "ended"];

const ccNum = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k" : String(n || 0);
const ccCut = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const ccDur = (d) => d == null ? "" : d < 1 ? "<1s" : d < 60 ? d.toFixed(d < 10 ? 1 : 0) + "s" : Math.floor(d / 60) + "m " + Math.round(d % 60) + "s";
const ccEntry = (e) => !e || e === "cli" ? "CLI" : /vscode/.test(e) ? "VS Code" : /jetbrains/.test(e) ? "JetBrains" : e;
const ccTool = (n) => String(n || "").startsWith("mcp__") ? n.split("__").slice(1).join(" · ") : String(n || "");
const ccTitle = (s) => s?.title || tr("cc.untitled");
// Time of day for today, date and time for earlier days.
const ccTime = (ts) => new Date(ts * 1000).toDateString() === new Date().toDateString() ? hhmm(ts)
  : new Date(ts * 1000).toLocaleString(L.locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
function ccAgo(ts) {
  const s = Math.max(0, Date.now() / 1000 - (ts || 0));
  return s < 60 ? tr("cc.agoNow") : s < 3600 ? tr("cc.agoMin", { n: Math.floor(s / 60) })
    : s < 86400 ? tr("cc.agoHour", { n: Math.floor(s / 3600) }) : tr("cc.agoDay", { n: Math.floor(s / 86400) });
}
function ccStateText(s) {
  if (s.state === "busy") return "● " + (s.doing ? ccTool(s.doing) : tr("cc.st.busy"));
  if (s.state === "waiting") return "◌ " + (s.waiting_for ? tr("cc.waitingFor", { what: s.waiting_for }) : tr("cc.st.waiting"));
  if (s.state === "idle") return tr("cc.idleFor", { ago: ccAgo(s.last) });
  return tr("cc.endedAt", { time: hhmm(s.last || 0) });
}
const ccDim = (hex, k) => "#" + [16, 8, 0].map((sh) => Math.round(((parseInt(hex.slice(1), 16) >> sh) & 255) * k).toString(16).padStart(2, "0")).join("");
// Idle sessions grow darker the longer they sit; sessions that ended today fade out over the day.
function ccColor(s, now) {
  const hrs = Math.max(0, now - (s.last || now)) / 3600;
  if (s.state === "idle") return ccDim(RING.idle, Math.max(0.55, 1 - hrs * 0.08));
  if (s.state === "ended") return ccDim("#5B7BA6", Math.max(0.42, 0.85 - hrs * 0.05));
  return CC_COLOR[s.state];
}
const ccCountTags = (c) => CC_ORDER.filter((k) => c?.[k]).map((k) => `<span class="tag ${k === "waiting" ? "warn" : k === "busy" ? "run" : ""}">${esc(tr("cc.count." + k, { n: c[k] }))}</span>`).join("");

/* ------------------------------------------------------------ page */
function openCC() {
  Object.assign(CC, { data: null, gMode: null, seen: new Map(), subs: new Map(), sel: null, agent: null, detail: null, filter: "all", more: 0, order: "", bodyKey: "" });
  CC.groups = new Map(); $("#cc-active").replaceChildren(); $("#cc-quiet").replaceChildren();
  $(".cc-sky").hidden = false; $("#cc-hint").hidden = true; $("#cc-help").setAttribute("aria-expanded", "false");
  loadCC();
}
function closeCC() { CC.resize?.disconnect(); CC.resize = null; CC.gMode = null; CC.sel = null; ccPanelClear(); }
// Empty the session panel, so no stale console markup is left in the page (the console view expects one #con-log)
function ccPanelClear() { const el = $("#cc-panel"); el.hidden = true; el.replaceChildren(); delete el.dataset.sid; conStop(); }

async function loadCC() {
  if ($("#cc").hidden || CC.loading) return;
  CC.loading = true;
  try {
    const d = await api("/api/cc");
    if ($("#cc").hidden) return;
    CC.data = d;
    $("#cc-note").hidden = d.live_source === "agents";
    $("#cc-note").textContent = d.live_source === "agents" ? "" : tr("cc.noLive");
    renderCCSum(); renderCCGroups(); ccGraph();
    if (CC.sel) loadCCSession(CC.sel);
  } catch (e) {
    // 404: this page is newer than the server process behind it (the server reads web/ from disk on every load)
    if (!$("#cc").hidden) { $("#cc-note").hidden = false; $("#cc-note").textContent = e.status === 404 ? tr("err.oldServer") : tr("cc.loadFail", { err: e.message }); }
  } finally { CC.loading = false; }
}

function renderCCSum() {
  const t = CC.data.totals || {}, act = CC.data.groups.filter((g) => g.sessions.length);
  $("#cc-sum").innerHTML = ccCountTags(t) || `<span class="muted">${esc(tr("cc.none"))}</span>`;
  $("#cc-map-sum").textContent = tr("cc.mapSum", { p: act.length, s: act.reduce((a, g) => a + g.sessions.length, 0) });
}

// Home page link: how many sessions are waiting for you or working right now.
async function ccBadge() {
  const b = $("#cc-open-badge"); if (!b) return;
  try {
    const t = (await api("/api/cc")).totals || {};
    b.hidden = !(t.waiting || t.busy);
    b.textContent = t.waiting ? tr("cc.count.waiting", { n: t.waiting }) : tr("cc.count.busy", { n: t.busy || 0 });
    b.classList.toggle("warn", !!t.waiting);
  } catch { b.hidden = true; }
}

/* ------------------------------------------------------------ project cards */
// Each card keeps its history list and settings forms across refreshes; only the summary part is redrawn.
function renderCCGroups() {
  if (!CC.data) return;
  const gs = CC.data.groups, want = new Set(gs.map((g) => g.key));
  for (const [k, el] of CC.groups) if (!want.has(k)) { el.remove(); CC.groups.delete(k); }
  for (const g of gs) {
    let el = CC.groups.get(g.key);
    if (!el) { el = ccGroupEl(g.key); CC.groups.set(g.key, el); }
    const main = el.querySelector(".cc-main"), html = ccGroupMain(g);
    if (main._h !== html) { main.innerHTML = html; main._h = html; }
    el.querySelector(".cc-hist-n").textContent = g.history;
    el.querySelector(".cc-hist").hidden = !g.history;
    el.classList.toggle("quiet", !g.sessions.length);
  }
  const order = gs.map((g) => (g.sessions.length ? "a" : "q") + g.key).join("|");
  if (order !== CC.order) {
    CC.order = order;
    for (const g of gs) (g.sessions.length ? $("#cc-active") : $("#cc-quiet")).appendChild(CC.groups.get(g.key));
  }
  $("#cc-quiet-h").hidden = !gs.some((g) => !g.sessions.length);
  $("#cc-empty").hidden = gs.length > 0;
}

function ccGroupEl(key) {
  const el = document.createElement("article");
  el.className = "panel cc-group"; el.dataset.key = key;
  el.innerHTML = `<div class="cc-main"></div>
    <div class="cc-extra">
      <details class="cc-hist"><summary>${esc(tr("cc.history"))} (<span class="cc-hist-n">0</span>)</summary>
        <label class="cc-hist-q"><span class="sr-only">${esc(tr("cc.histSearch"))}</span><input type="search" placeholder="${esc(tr("cc.histSearch"))}"></label>
        <ul class="cc-sessions cc-hist-list"></ul></details>
      <details class="cc-set"><summary>${esc(tr("cc.groupSet"))}</summary>
        <form class="cc-rename cc-inline"><label><span>${esc(tr("cc.rename"))}</span><input name="gname" maxlength="60"></label><button type="submit" class="small">${esc(tr("cc.save"))}</button></form>
        <form class="cc-merge cc-inline"><label><span>${esc(tr("cc.mergeInto"))}</span><select name="into"></select></label><button type="submit" class="small">${esc(tr("cc.merge"))}</button></form>
        <div class="cc-merged"></div><p class="error" role="alert"></p></details>
    </div>`;
  const hist = el.querySelector(".cc-hist"), q = hist.querySelector("input");
  let t = 0;
  hist.addEventListener("toggle", () => hist.open && ccHistory(el, key, q.value));
  q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => ccHistory(el, key, q.value), 250); });
  el.addEventListener("click", (e) => { const b = e.target.closest("[data-sid]"); if (b) openCCSession(b.dataset.sid); });
  el.querySelector(".cc-set").addEventListener("toggle", (e) => e.target.open && ccSettings(el, key));
  el.querySelector(".cc-rename").addEventListener("submit", (e) => { e.preventDefault(); ccGroupPost(el, { key, name: e.target.querySelector("[name=gname]").value }); });
  el.querySelector(".cc-merge").addEventListener("submit", (e) => { e.preventDefault(); const into = e.target.querySelector("[name=into]").value; if (into) ccGroupPost(el, { key, merge_into: into }); });
  el.querySelector(".cc-merged").addEventListener("click", (e) => { const b = e.target.closest("[data-unmerge]"); if (b) ccGroupPost(el, { key: b.dataset.unmerge, unmerge: true }); });
  return el;
}

function ccGroupMain(g) {
  const top = (list, skill) => list.map(([n, k]) => `<span class="chip${skill ? " skill" : ""}">${esc(skill ? n : ccTool(n))} <span class="num">${k}</span></span>`).join("");
  const conf = g.conflicts.map((x) => `<p class="cc-conflict" role="note">${esc(tr("cc.conflict", { file: x.file,
    list: x.sessions.map((id) => ccTitle(g.sessions.find((s) => s.id === id))).join(L.sep) }))}</p>`).join("");
  const stats = g.sessions.length ? `<div class="cc-stats">
      ${g.tokens_today ? `<span class="muted" title="${esc(tr("cc.tokTitle"))}">${esc(tr("cc.tokToday", { n: ccNum(g.tokens_today) }))}</span>` : ""}
      ${g.skills.length ? `<span class="cc-chips"><span class="muted">Skill</span>${top(g.skills, true)}</span>` : ""}
      ${g.tools.length ? `<span class="cc-chips"><span class="muted">${esc(tr("cc.tools"))}</span>${top(g.tools.slice(0, 6))}</span>` : ""}</div>` : "";
  return `<header class="cc-ghead">
      <h3><span class="cc-gname">${esc(g.name)}</span>${g.swarm ? ` <a class="tag" href="#/project/${encodeURIComponent(g.swarm.id)}" title="${esc(tr("cc.swarmLink"))}">${esc(tr("cc.swarmTag"))}</a>` : ""}</h3>
      <span class="cc-counts">${ccCountTags(g.counts)}</span>
      <span class="muted cc-last">${g.last ? esc(tr("cc.lastActive", { ago: ccAgo(g.last) })) : ""}</span></header>
    <p class="muted meta path" title="${esc(g.path)}">${esc(g.path)}${g.merged.length ? L.gap + esc(tr("cc.mergedN", { n: g.merged.length })) : ""}</p>
    ${conf}${stats}
    ${g.sessions.length ? `<ul class="cc-sessions">${g.sessions.map(ccRow).join("")}</ul>` : ""}
    ${g.sdk_live ? `<p class="muted cc-sdk">${esc(tr("cc.sdk", { n: g.sdk_live }))}</p>` : ""}`;
}

function ccRow(s) {
  const sel = CC.sel === s.id;
  return `<li><button type="button" class="cc-row st-${s.state}${sel ? " sel" : ""}" data-sid="${esc(s.id)}" aria-pressed="${sel}">
    <i class="dot ${CC_DOT[s.state]}" aria-hidden="true"></i>
    <span class="cc-rt"><strong>${esc(ccTitle(s))}</strong><span class="muted">${esc(ccEntry(s.entrypoint))}${s.branch ? " · " + esc(s.branch) : ""}</span></span>
    <span class="cc-doing"><span class="sr-only">${esc(tr("cc.st." + s.state))}: </span>${esc(ccStateText(s))}</span>
    <span class="cc-nums muted">${esc(tr("cc.rowNums", { calls: s.calls, subs: s.subagents.length }))}${s.skills.length ? " · Skill: " + esc(s.skills.map(([n]) => n).join(", ")) : ""}</span>
  </button></li>`;
}

async function ccHistory(el, key, q) {
  const list = el.querySelector(".cc-hist-list");
  try {
    const rows = await api(`/api/cc/history?group=${encodeURIComponent(key)}&q=${encodeURIComponent(q || "")}`);
    list.innerHTML = rows.length ? rows.map((s) => `<li><button type="button" class="cc-row st-ended${CC.sel === s.id ? " sel" : ""}" data-sid="${esc(s.id)}">
        <i class="dot absent" aria-hidden="true"></i>
        <span class="cc-rt"><strong>${esc(ccTitle(s))}</strong><span class="muted">${esc(ccEntry(s.entrypoint))}${s.branch ? " · " + esc(s.branch) : ""}</span></span>
        <span class="cc-doing muted">${esc(when(s.last))}</span>
        <span class="cc-nums muted">${esc(tr("cc.rowNums", { calls: s.calls, subs: s.subagents }))}${s.skills.length ? " · Skill: " + esc(s.skills.map(([n]) => n).join(", ")) : ""}</span>
      </button></li>`).join("") : `<li class="muted">${esc(tr("cc.histEmpty"))}</li>`;
  } catch (e) { list.innerHTML = `<li class="error">${esc(e.message)}</li>`; }
}

function ccSettings(el, key) {
  const g = CC.data?.groups.find((x) => x.key === key); if (!g) return;
  el.querySelector("[name=gname]").value = g.name;
  const others = CC.data.groups.filter((x) => x.key !== key && !g.merged.includes(x.key));
  el.querySelector("[name=into]").innerHTML = `<option value="">${esc(tr("cc.mergeNone"))}</option>` +
    others.map((x) => `<option value="${esc(x.key)}">${esc(x.name)} — ${esc(x.path)}</option>`).join("");
  el.querySelector(".cc-merged").innerHTML = g.merged.length ? `<p class="muted">${esc(tr("cc.mergedList"))}</p><ul>${g.merged.map((k) =>
    `<li><span class="path">${esc(k)}</span> <button type="button" class="small" data-unmerge="${esc(k)}">${esc(tr("cc.unmerge"))}</button></li>`).join("")}</ul>` : "";
}

async function ccGroupPost(el, body) {
  const err = el.querySelector(".cc-set .error"); err.textContent = "";
  try { await api("/api/cc/groups", body); CC.order = ""; await loadCC(); if (el.isConnected) ccSettings(el, el.dataset.key); }
  catch (e) { err.textContent = e.message; }
}

/* ------------------------------------------------------------ map */
function ccGraph() {
  if (!CC.data || $("#cc").hidden) return;
  if (CC.gMode === null) {
    CC.gMode = "loading";
    KG.load().then((ok) => {
      if ($("#cc").hidden || CC.gMode !== "loading") return;
      let mounted = false;
      if (ok) {
        try { mounted = KG.init($("#cc-graph"), { calm, onNodeClick: ccNodeClick, onNodeHover: ccHover, onNodeMenu: () => {} }); }
        catch (e) { console.warn(tr("graph.glFail"), e); }
      }
      CC.gMode = mounted ? "kg" : "none";
      $(".cc-sky").hidden = !mounted;   // no WebGL: the project cards below still show everything
      if (mounted) {
        let t = 0;
        CC.resize = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(() => { ccGraph(); KG.fit(); }, 200); });
        CC.resize.observe($("#cc-graph"));
      }
      ccGraph();
    });
    return;
  }
  if (CC.gMode === "kg") KG.sync(ccModel());
}

function ccGroupState(g) {
  const c = g.counts;
  if (!g.sessions.length) return g.last ? ccAgo(g.last) : "";
  return [c.waiting && "◌ " + tr("cc.count.waiting", { n: c.waiting }), c.busy && "● " + tr("cc.count.busy", { n: c.busy }),
    !c.waiting && !c.busy && tr("cc.count.idleOrEnded", { n: (c.idle || 0) + (c.ended || 0) })].filter(Boolean).join(" ");
}

// Each project is laid out on its own: the folder at the origin, its sessions on a circle around it and
// running or just-finished subagents just outside their session. Names are drawn under each node, so no
// session sits straight below its folder (that spot falls midway between two sessions; one session goes right).
// The projects are then packed in rows by their real extent, choosing the row width that lets the camera
// zoom in furthest for this panel's shape. Projects with no session today follow in rows of small folders.
function ccModel() {
  const el = $("#cc-graph"), w = el.clientWidth || 1000, h = el.clientHeight || 500;
  const aspect = Math.max(0.6, Math.min(4, w / Math.max(h, 1))), k = w < 700 ? 0.85 : 1;
  const nodes = [], edges = [], events = [], now = Date.now() / 1000;
  const gs = CC.data.groups, act = gs.filter((g) => g.sessions.length), quiet = gs.filter((g) => !g.sessions.length);
  const shownSubs = (s) => s.subagents.filter((a) => a.state === "running" || now - (a.last || 0) < 900).slice(-6);
  const boxes = act.map((g) => {
    const loc = {}, gid = "g:" + g.key, c = g.counts, n = g.sessions.length;
    const r = 1.4 + 0.1 * Math.max(0, n - 4), start = n === 1 ? 0 : -Math.PI / 2 + Math.PI / n;
    loc[gid] = [0, 0];
    nodes.push({ id: gid, icon: "folder", kind: tr("cc.kind.group"), name: ccCut(g.name, 18), state: ccCut(ccGroupState(g), 22), status: "",
      size: 1.25 * k, color: c.waiting ? RING.waiting : c.busy ? "#9FD8F0" : "#9FB3C8" });
    g.sessions.forEach((s, j) => {
      const a = start + (j * 2 * Math.PI) / n, sid = "s:" + s.id, st = s.state;
      loc[sid] = [r * Math.cos(a), r * Math.sin(a)];
      nodes.push({ id: sid, icon: /vscode/.test(s.entrypoint) ? "vscode" : "terminal", kind: tr("cc.kind.session"),
        name: ccCut(ccTitle(s), 18), state: ccCut(ccStateText(s), 22),
        status: st === "busy" ? "running" : st === "waiting" ? "waiting" : st === "idle" ? "idle" : "ended",
        ghost: st === "ended", size: (st === "ended" ? 0.8 : 1) * k, color: ccColor(s, now) });
      edges.push({ key: gid + ">" + sid, source: gid, target: sid, count: 0, dashed: true, width: 1,
        color: st === "ended" ? "#22385A" : "#3A5680", glow: 0, kind: tr("cc.kind.session") });
      const subs = shownSubs(s);
      subs.forEach((x, m) => {
        const aa = a + (m - (subs.length - 1) / 2) * 0.24, rr = r + 0.9, id = "a:" + s.id + ":" + x.id, run = x.state === "running";
        loc[id] = [rr * Math.cos(aa), rr * Math.sin(aa)];
        nodes.push({ id, icon: "subagent", kind: tr("cc.kind.sub"), name: ccCut(x.type, 14),
          state: run ? "● " + tr("cc.subCalls", { n: x.calls }) : tr("cc.subDone"), status: run ? "running" : "idle", ghost: !run,
          size: 0.62 * k, color: run ? RING.running : "#3E5A84" });
        edges.push({ key: sid + ">" + id, source: sid, target: id, count: run ? 1 : 0, dashed: !run, width: run ? 1.4 : 1,
          color: run ? "#3A5F94" : "#22385A", glow: run ? 0.4 : 0, kind: tr("cc.kind.sub") });
      });
      events.push(...ccEvents(s, sid));
    });
    const xs = Object.values(loc).map((p) => p[0]), ys = Object.values(loc).map((p) => p[1]);
    // margins: half a node each side, room for the two caption lines underneath
    return { loc, x0: Math.min(...xs) - 0.7, x1: Math.max(...xs) + 0.7, y0: Math.min(...ys) - 1.1, y1: Math.max(...ys) + 0.6 };
  });
  for (const g of quiet) {
    const id = "g:" + g.key;
    nodes.push({ id, icon: "folder", kind: tr("cc.kind.group"), name: ccCut(g.name, 16), state: ccGroupState(g), status: "", ghost: true,
      size: 0.75 * k, color: "#3E5A84" });
    boxes.push({ loc: { [id]: [0, 0] }, x0: -0.6, x1: 0.6, y0: -0.75, y1: 0.35, quiet: true });
  }
  // Pack into rows no wider than `limit`; quiet folders always start a row of their own.
  const pack = (limit) => {
    const rows = []; let row = null;
    for (const b of boxes) {
      const bw = b.x1 - b.x0;
      if (!row || row.w + bw > limit + 1e-6 || (b.quiet && !row.quiet)) rows.push(row = { items: [], w: 0, h: 0, quiet: !!b.quiet });
      row.items.push(b); row.w += bw; row.h = Math.max(row.h, b.y1 - b.y0);
    }
    const W = Math.max(...rows.map((r) => r.w)), H = rows.reduce((a, r) => a + r.h, 0);
    return { rows, W, H, zoom: Math.min(aspect / W, 1 / H) };
  };
  const widths = [...new Set(boxes.map((_, i) => boxes.slice(0, i + 1).reduce((a, b) => a + b.x1 - b.x0, 0)))];
  let best = pack(Infinity);
  for (const lim of widths) { const p = pack(lim); if (p.zoom > best.zoom) best = p; }
  const pos = {};
  let y = best.H / 2;
  for (const r of best.rows) {
    let x = -r.w / 2;
    for (const b of r.items) {
      const ox = x - b.x0, oy = y - (r.h - (b.y1 - b.y0)) / 2 - b.y1;   // centred vertically in its row
      for (const [id, p] of Object.entries(b.loc)) pos[id] = [(ox + p[0]) * 0.42, (oy + p[1]) * 0.42];
      x += b.x1 - b.x0;
    }
    y -= r.h;
  }
  // The 0.42 keeps the world size close to the run board's layout, which the node and caption sizes are tuned for.
  return { nodes, edges, events, gates: [], pos, waitingOnYou: false, arch: null, sel: CC.sel ? "s:" + CC.sel : null, fit: w < 700 ? 1.5 : 1.32 };
}

// What changed since the last refresh: tool calls ripple the node that made them (the session or one of its
// subagents); a subagent that appears gets a meteor from its session, one that finishes sends one back.
// The first refresh only records where things stand.
function ccEvents(s, sid) {
  const out = [], last = CC.seen.get(s.id), known = last !== undefined;
  CC.seen.set(s.id, s.seq);
  for (const a of s.subagents) {
    const key = s.id + ":" + a.id, prev = CC.subs.get(key);
    CC.subs.set(key, a.state);
    if (!known) continue;
    if (prev === undefined && a.state === "running") out.push({ key: sid + ">a:" + key, from: sid, to: "a:" + key, kind: "task" });
    else if (prev === "running" && a.state === "done") out.push({ key: "a:" + key + ">" + sid, from: "a:" + key, to: sid, kind: "report" });
  }
  if (!known) return out;
  for (const e of s.recent) {
    if (e.seq <= last) continue;
    const to = e.agent ? "a:" + s.id + ":" + e.agent : sid;
    out.push({ key: "~>" + to, from: "~", to, kind: e.ok === false ? "error" : "message" });   // no such edge: the target ripples
  }
  return out;
}

function ccFind(id) {
  if (!CC.data || !id) return null;
  if (id.startsWith("g:")) { const g = CC.data.groups.find((x) => "g:" + x.key === id); return g && { type: "group", g }; }
  const [kind, rest] = [id.slice(0, 2), id.slice(2)];
  const sid = kind === "a:" ? rest.split(":")[0] : rest, aid = kind === "a:" ? rest.slice(sid.length + 1) : null;
  for (const g of CC.data.groups) {
    const s = g.sessions.find((x) => x.id === sid);
    if (s) return { type: aid ? "sub" : "session", g, s, a: aid ? s.subagents.find((x) => x.id === aid) : null };
  }
  return null;
}

function ccNodeClick(id) {
  const f = ccFind(id); if (!f) return;
  if (f.type === "group") {
    const el = CC.groups.get(f.g.key);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    el?.classList.add("flash"); setTimeout(() => el?.classList.remove("flash"), 1200);
  } else openCCSession(f.s.id, f.type === "sub" ? f.a?.id : null);
}

function ccHover(id) {
  if (!id || (typeof calloutOn !== "undefined" && !calloutOn)) { KG.hideCallout(); return; }
  const f = ccFind(id); if (!f) { KG.hideCallout(); return; }
  const narrow = ($("#cc-graph")?.clientWidth || 1000) < 700;
  if (f.type === "group") {
    const c = f.g.counts;
    KG.callout(id, { title: f.g.name, narrow, color: c.waiting ? RING.waiting : "#9FB3C8",
      lines: [CC_ORDER.filter((k) => c[k]).map((k) => tr("cc.count." + k, { n: c[k] })).join(L.sep) || tr("cc.noToday"), ccCut(f.g.path, 46)] });
  } else if (f.type === "session") {
    const s = f.s;
    KG.callout(id, { title: ccCut(ccTitle(s), 40), narrow, color: CC_COLOR[s.state],
      lines: [ccCut(ccStateText(s), 46), [ccEntry(s.entrypoint), s.branch, modelName(s.model)].filter(Boolean).join(" · "),
        tr("cc.hoverNums", { calls: s.calls, subs: s.subagents.length }) + (s.skills.length ? " · Skill: " + s.skills.map(([n]) => n).join(", ") : ""),
        tr("cc.lastActive", { ago: ccAgo(s.last) })] });
  } else if (f.a) {
    KG.callout(id, { title: f.a.type, narrow, color: f.a.state === "running" ? RING.running : "#5B7BA6",
      lines: [ccCut(f.a.desc, 46), tr(f.a.state === "running" ? "cc.subRunning" : "cc.subDone") + " · " + tr("cc.subCalls", { n: f.a.calls })] });
  }
}

/* ------------------------------------------------------------ session panel */
async function openCCSession(sid, agent) {
  KG.hideCallout();
  if (!CC.sel) CC.returnTo = document.activeElement;
  if (CC.sel !== sid) { CC.detail = null; CC.more = 0; }
  CC.sel = sid; CC.agent = agent || null; CC.filter = "all"; CC.bodyKey = "";
  renderCCGroups(); ccGraph(); renderCCPanel();
  $("#cc-panel").focus({ preventScroll: true });
  await loadCCSession(sid);
}
async function loadCCSession(sid) {
  try {
    const d = await api(`/api/cc/sessions/${encodeURIComponent(sid)}${CC.prompts ? "?prompts=1" : ""}`);
    if (CC.sel === sid) { CC.detail = d; renderCCPanel(); }
  } catch (e) { if (CC.sel === sid) { CC.detail = { error: e.message }; renderCCPanel(); } }
}
function closeCCPanel() {
  CC.sel = null; CC.detail = null; CC.agent = null;
  ccPanelClear(); document.body.classList.remove("panel-open");
  renderCCGroups(); ccGraph();
  if (CC.returnTo?.isConnected) CC.returnTo.focus({ preventScroll: true });
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && CC.sel && !$("#cc").hidden && !e.target.closest("textarea,select,input:not([type=checkbox])")) closeCCPanel();
});

const CC_FILTERS = ["all", "tools", "skills", "agents", "errors"];
const CC_TABS = ["console", "overview"];
function ccFilterFn(f) {
  if (CC.agent) return (e) => e.agent === CC.agent;
  return { all: () => true, tools: (e) => e.kind === "tool", skills: (e) => e.kind === "skill" || e.kind === "command",
    agents: (e) => e.kind === "agent" || !!e.agent, errors: (e) => e.ok === false }[f] || (() => true);
}

function renderCCPanel() {
  const el = $("#cc-panel");
  if (!CC.sel || $("#cc").hidden) { el.hidden = true; return; }
  el.hidden = false; document.body.classList.add("panel-open");
  if (el.dataset.sid !== CC.sel) {
    el.dataset.sid = CC.sel; CC.bodyKey = "";
    el.innerHTML = `<header class="ap-head">
        <div class="ap-who"><h2 id="ccp-title"></h2><p class="muted" id="ccp-sub"></p></div>
        <button type="button" class="ap-close" aria-label="${esc(tr("ap.close"))}">${esc(tr("ap.closeBtn"))}</button></header>
      <div class="ap-now" id="ccp-now"></div>
      <div class="tabs ap-tabs" role="tablist" aria-label="${esc(tr("cc.tabsAria"))}">${CC_TABS.map((k) =>
        `<button type="button" role="tab" data-cc-tab="${k}" id="ccp-tab-${k}">${esc(tr("cc.tab." + k))}</button>`).join("")}</div>
      <div class="ap-body" id="ccp-body" role="tabpanel"></div>`;
    el.querySelector(".ap-close").addEventListener("click", closeCCPanel);
    el.querySelectorAll("[data-cc-tab]").forEach((b) => b.addEventListener("click", () => { CC.tab = b.dataset.ccTab; CC.bodyKey = ""; renderCCPanel(); }));
    el.querySelector("#ccp-body").addEventListener("click", ccPanelClick);
    el.querySelector("#ccp-body").addEventListener("change", (e) => {
      if (e.target.id === "ccp-prompts") { CC.prompts = e.target.checked; CC.bodyKey = ""; loadCCSession(CC.sel); }
      if (e.target.id === "ccp-agent") { CC.agent = e.target.value || null; renderCCPanel(); }
    });
  }
  const d = CC.detail;
  if (!d || d.error) { CC.bodyKey = ""; conStop(); }
  if (!d) { $("#ccp-title").textContent = tr("cc.loading"); $("#ccp-sub").textContent = ""; $("#ccp-now").textContent = ""; $("#ccp-body").innerHTML = ""; return; }
  if (d.error) { $("#ccp-title").textContent = tr("cc.loading"); $("#ccp-body").innerHTML = `<p class="error">${esc(d.error)}</p>`; return; }
  el.style.setProperty("--ap", CC_COLOR[d.state] || RING.idle);
  $("#ccp-title").innerHTML = `${esc(ccTitle(d))}<span class="st ${CC_DOT[d.state]}">${esc(tr("cc.st." + d.state))}</span>`;
  $("#ccp-sub").textContent = [d.group?.name, ccEntry(d.entrypoint), modelName(d.model), d.branch].filter(Boolean).join(L.gap);
  $("#ccp-now").innerHTML = `<p>${esc(ccStateText(d))}</p>`;
  el.querySelectorAll("[data-cc-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.ccTab === CC.tab)));
  const body0 = $("#ccp-body");
  body0.setAttribute("aria-labelledby", "ccp-tab-" + CC.tab);
  body0.classList.toggle("ap-console", CC.tab === "console");
  if (CC.tab === "console") return ccConsole(d);
  if (CC.bodyKey.startsWith("console|")) { conStop(); CC.bodyKey = ""; }
  const key = [d.id, d.seq, d.state, d.waiting_for, d.last, CC.filter, CC.more, CC.prompts, CC.agent, d.subagents.map((a) => a.state + a.calls).join()].join("|");
  if (key === CC.bodyKey) return;
  CC.bodyKey = key;
  const body = $("#ccp-body"), focused = document.activeElement?.closest?.("#ccp-body [data-f], #ccp-body #ccp-prompts, #ccp-body [data-more]");
  const fsel = focused ? (focused.dataset.f ? `[data-f="${focused.dataset.f}"]` : focused.id ? "#" + focused.id : "[data-more]") : null;
  body.innerHTML = ccPanelBody(d);
  if (fsel) body.querySelector(fsel)?.focus({ preventScroll: true });
}

function ccPanelBody(d) {
  const dl = (rows) => `<dl class="cc-dl">${rows.filter((r) => r[1] !== "" && r[1] != null).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
  const t = d.tokens || {};
  const over = dl([
    [tr("cc.m.cwd"), `<span class="path">${esc(d.cwd)}</span>`],
    [tr("cc.m.started"), d.started ? esc(when(d.started)) : ""],
    [tr("cc.m.last"), d.last ? esc(tr("cc.m.lastAgo", { time: when(d.last), ago: ccAgo(d.last) })) : ""],
    [tr("cc.m.pid"), d.pid ? esc(d.pid) : ""],
    [tr("cc.m.calls"), esc(d.calls) + (d.errors ? ` <span class="bad">${esc(tr("cc.errorsN", { n: d.errors }))}</span>` : "")],
    [tr("cc.m.prompts"), esc(d.prompts)],
    [tr("cc.m.context"), d.context ? esc(ccNum(d.context) + " tokens") : ""],
    [tr("cc.m.tokens"), t.out != null ? esc(tr("cc.tokSplit", { i: ccNum((t.in || 0) + (t.cache_write || 0)), c: ccNum(t.cache_read || 0), o: ccNum(t.out || 0) })) : ""],
    [tr("cc.m.cost"), d.cost != null ? esc(money(d.cost)) + ` <span class="muted">${esc(tr("cc.costNote"))}</span>` : ""],
  ]);
  const chips = (list, cls, fmt = (x) => x) => list.map(([n, k]) => `<span class="chip ${cls}">${esc(fmt(n))} <span class="num">${k}</span></span>`).join("");
  const skills = d.skills.length || d.commands.length ? `<section class="ap-sec"><h3>${esc(tr("cc.sec.skills"))}</h3>
      <div class="cc-chips">${chips(d.skills, "skill")}${chips(d.commands, "cmd")}</div></section>` : "";
  const tools = d.tools.length ? `<section class="ap-sec"><h3>${esc(tr("cc.sec.tools"))}</h3><div class="cc-chips">${chips(d.tools, "", ccTool)}</div></section>` : "";
  const subs = d.subagents.length ? `<section class="ap-sec"><h3>${esc(tr("cc.sec.subs"))}</h3><ul class="cc-subs">${d.subagents.slice().reverse().map((a) =>
      `<li><button type="button" class="cc-sub${CC.agent === a.id ? " sel" : ""}" data-agent="${esc(a.id)}" aria-pressed="${CC.agent === a.id}">
        <i class="dot ${a.state === "running" ? "running" : "absent"}" aria-hidden="true"></i><strong>${esc(a.type)}</strong>
        <span class="muted">${esc(a.desc)}</span><span class="num muted">${esc(tr("cc.subCalls", { n: a.calls }))}${a.errors ? " · " + esc(tr("cc.errorsN", { n: a.errors })) : ""}</span></button></li>`).join("")}</ul></section>` : "";
  const files = d.file_list.length ? `<section class="ap-sec"><h3>${esc(tr("cc.sec.files", { n: d.file_list.length }))}</h3><ul class="cc-files">${d.file_list.slice(0, 40).map(([f, ts]) =>
      `<li><span class="path">${esc(f)}</span><span class="num muted">${esc(ccTime(ts))}</span></li>`).join("")}</ul></section>` : "";
  const subName = Object.fromEntries(d.subagents.map((a) => [a.id, a.type]));
  const evs = d.events.filter(ccFilterFn(CC.filter)).reverse(), lim = 200 + CC.more;
  const row = (e) => {
    const who = e.agent ? `<span class="cc-who">${esc(subName[e.agent] || tr("cc.kind.sub"))}</span>` : "";
    let what;
    if (e.kind === "prompt") what = `<span class="cc-ek prompt">${esc(tr("cc.promptLine", { n: e.len }))}</span>${e.text ? `<blockquote class="cc-prompt">${esc(e.text)}${e.len > e.text.length ? "…" : ""}</blockquote>` : ""}`;
    else if (e.kind === "command") what = `<span class="cc-ek cmd">${esc(e.name)}</span>`;
    else if (e.kind === "skill") what = `<span class="cc-ek skill">Skill</span><strong>${esc(e.skill || e.sum)}</strong>`;
    else if (e.kind === "agent") what = `<span class="cc-ek agent">${esc(tr("cc.kind.sub"))}</span><span>${esc(e.sum)}</span>`;
    else what = `<span class="cc-ek">${esc(ccTool(e.name))}</span><span class="cc-es">${esc(e.sum)}</span>`;
    return `<li class="cc-ev${e.agent ? " in-sub" : ""}${e.ok === false ? " bad" : ""}"><span class="num muted">${esc(e.ts ? ccTime(e.ts) : "")}</span>
      <span class="cc-ew">${who}${what}</span><span class="num muted">${esc(ccDur(e.dur))}${e.ok === false ? ` <span class="bad">${esc(tr("cc.failed"))}</span>` : ""}</span></li>`;
  };
  const filters = CC.agent ? `<p class="cc-only">${esc(tr("cc.onlyAgent", { name: subName[CC.agent] || CC.agent }))} <button type="button" class="small" data-clear-agent>${esc(tr("cc.clearAgent"))}</button></p>`
    : `<div class="seg cc-filter" role="radiogroup" aria-label="${esc(tr("cc.sec.timeline"))}">${CC_FILTERS.map((f) =>
      `<button type="button" role="radio" data-f="${f}" aria-checked="${CC.filter === f}">${esc(tr("cc.f." + f))}</button>`).join("")}</div>`;
  const timeline = `<section class="ap-sec"><h3>${esc(tr("cc.sec.timeline"))}</h3>${filters}
      <label class="check cc-pcheck"><input type="checkbox" id="ccp-prompts" ${CC.prompts ? "checked" : ""}> <span>${esc(tr("cc.showPrompts"))}</span></label>
      ${d.truncated ? `<p class="muted">${esc(tr("cc.truncated"))}</p>` : ""}
      ${evs.length ? `<ol class="cc-events">${evs.slice(0, lim).map(row).join("")}</ol>` : `<p class="muted">${esc(tr("cc.noEvents"))}</p>`}
      ${evs.length > lim ? `<button type="button" class="small" data-more>${esc(tr("cc.more", { n: evs.length - lim }))}</button>` : ""}</section>`;
  return `<section class="ap-sec">${over}</section>${skills}${subs}${timeline}${tools}${files}`;
}

// Console tab: the session's own output, read from its transcript (or one subagent's), drawn by the console view in app.js.
// The options row is redrawn when the subagent list changes; the console itself only when its source changes.
function ccConsole(d) {
  const body = $("#ccp-body"), sid = d.id;
  if (!CC.bodyKey.startsWith("console|")) {
    body.innerHTML = `<div class="cc-conopts" id="ccp-conopts"></div><div class="cc-con" id="ccp-con"></div>`;
    CC.bodyKey = "console|";
  }
  if (CC.agent && !d.subagents.some((a) => a.id === CC.agent)) CC.agent = null;
  const optsKey = "console|" + [CC.agent, CC.prompts, d.subagents.map((a) => a.id + a.state).join()].join("|");
  if (CC.bodyKey !== optsKey) {
    CC.bodyKey = optsKey;
    const focused = document.activeElement?.id;
    $("#ccp-conopts").innerHTML = `${d.subagents.length ? `<label class="cc-conwho"><span class="muted">${esc(tr("cc.conWho"))}</span>
        <select id="ccp-agent"><option value="">${esc(tr("cc.conMain"))}</option>${d.subagents.slice().reverse().map((a) =>
          `<option value="${esc(a.id)}" ${CC.agent === a.id ? "selected" : ""}>${esc(a.type + (a.desc ? " · " + ccCut(a.desc, 50) : "") + (a.state === "running" ? " · " + tr("cc.subRunning") : ""))}</option>`).join("")}</select></label>` : ""}
      <label class="check cc-pcheck"><input type="checkbox" id="ccp-prompts" ${CC.prompts ? "checked" : ""}> <span>${esc(tr("cc.showPrompts"))}</span></label>`;
    if (focused === "ccp-agent" || focused === "ccp-prompts") $("#" + focused)?.focus({ preventScroll: true });
  }
  const agent = CC.agent, prompts = CC.prompts, key = `cc|${sid}|${agent || ""}|${prompts ? 1 : 0}`;
  if (CON.src?.key !== key)
    conReset({ key, empty: "cc.conEmpty",
      url: (after) => `/api/cc/sessions/${encodeURIComponent(sid)}/console?after=${after}${prompts ? "&prompts=1" : ""}${agent ? "&agent=" + encodeURIComponent(agent) : ""}`,
      showing: () => !$("#cc").hidden && CC.sel === sid && CC.tab === "console" && (CC.agent || "") === (agent || "") && CC.prompts === prompts,
      live: () => true });   // a transcript can grow at any time, also of a session that looks idle
  const con = $("#ccp-con"), built = con.dataset.key !== key || !$("#con-log");
  if (built) {
    const name = agent ? d.subagents.find((a) => a.id === agent)?.type || agent : ccTitle(d);
    con.dataset.key = key; con.innerHTML = conMarkup(name); conBind();
  }
  conShown(built);
}

function ccPanelClick(e) {
  const f = e.target.closest("[data-f]"), a = e.target.closest("[data-agent]");
  if (f) { CC.filter = f.dataset.f; renderCCPanel(); }
  else if (a) { CC.agent = CC.agent === a.dataset.agent ? null : a.dataset.agent; renderCCPanel(); }
  else if (e.target.closest("[data-clear-agent]")) { CC.agent = null; renderCCPanel(); }
  else if (e.target.closest("[data-more]")) { CC.more += 300; renderCCPanel(); }
}

/* ------------------------------------------------------------ map toolbar */
$("#cc-fit").addEventListener("click", () => KG.fit());
$("#cc-help").addEventListener("click", (e) => {
  const open = $("#cc-hint").hidden; $("#cc-hint").hidden = !open; e.currentTarget.setAttribute("aria-expanded", String(open));
});
