// Agent Swarm board: rebuilds state from the event stream and renders it. No framework dependencies.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// All UI text lives in i18n.js. Many places here use t as a local variable (a member), so the translate function is called tr
const tr = (key, vars) => t(key, vars);
const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString(L.locale, { hour12: false });
const when = (ts) => new Date(ts * 1000).toLocaleString(L.locale, { hour12: false });
const money = (n) => "$" + (n || 0).toFixed(2);
async function api(path, body, method) {
  const init = method ? { method } : body === undefined ? {} : { method: "POST" };
  init.headers = { "X-Swarm-Lang": LANG };   // the backend localizes errors and /api/meta with it, and a new run keeps it for its agents
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (res.status === 405) throw new Error(tr("err.oldServer"));
  if (!res.ok) {
    const err = new Error(data.detail ? (typeof data.detail === "string" ? tPlat(data.detail) : tr("err.invalid")) : tr("err.http", { status: res.status }));
    err.status = res.status; err.raw = typeof data.detail === "string" ? data.detail : "";   // raw: the server's untranslated detail text
    throw err;
  }
  return data;
}

// Lookup tables (statuses, kinds, ...) follow the UI language: L is the current language's dictionary from i18n.js

// ---- Review policy (one per project; editable on the project page and the board header, takes effect immediately) ----
function policyHtml(pid, pol) {
  const TASK_MODE = L.TASK_MODE, GATE_MODE = L.GATE_MODE, REQ_MODE = L.REQ_MODE, req = REQ_MODE[pol.requirements] ? pol.requirements : "analyst";
  const analystOff = meta.roles?.analyst?.enabled === false;
  const sel = (key, modes) => `<select data-policy="${key}">${Object.entries(modes).map(([k, v]) => `<option value="${k}"${(key === "requirements" ? req : pol[key]) === k ? " selected" : ""}>${esc(v[1])}</option>`).join("")}</select>`;
  return `<summary>${esc(tr("policy.summary", { eval: req === "analyst" && analystOff ? tr("policy.evalDisabledSum") : REQ_MODE[req][0], task: TASK_MODE[pol.tasks][0], gate: GATE_MODE[pol.gates][0] }))}</summary>
    <div class="policy-body" data-pid="${esc(pid)}">
      <label>${esc(tr("policy.eval"))}${sel("requirements", REQ_MODE)}</label><p class="muted">${esc(REQ_MODE[req][2])}</p>
      ${req === "analyst" && analystOff ? `<p class="muted warn-text">${esc(tr("policy.evalDisabled"))} <a href="#/roles">${esc(tr("policy.evalEnable"))}</a></p>` : ""}
      <label>${esc(tr("policy.tasks"))}${sel("tasks", TASK_MODE)}</label><p class="muted">${esc(TASK_MODE[pol.tasks][2])}</p>
      <label>${esc(tr("policy.gates"))}${sel("gates", GATE_MODE)}</label><p class="muted">${esc(GATE_MODE[pol.gates][2])}</p>
      <p class="muted">${esc(tr("policy.note"))}</p>
      <p class="policy-msg" role="status"></p></div>`;
}
function renderPolicy(el, pid, pol) {
  if (!el || !pid || !pol) return;
  const open = el.open;
  el.innerHTML = policyHtml(pid, pol); el.open = open;
}
document.addEventListener("change", async (e) => {
  const sel = e.target.closest("select[data-policy]"); if (!sel) return;
  const box = sel.closest("[data-pid]"), det = sel.closest("details");
  try {
    const pol = await api(`/api/projects/${encodeURIComponent(box.dataset.pid)}/policy`, { [sel.dataset.policy]: sel.value });
    if (S && S.run?.project_id === box.dataset.pid) S.policy = pol;
    if (P && P.id === box.dataset.pid) P.policy = pol;
    renderPolicy(det, box.dataset.pid, pol);
    det.querySelector(".policy-msg").textContent = tr("policy.saved");
    det.querySelector(`select[data-policy="${sel.dataset.policy}"]`).focus();
  } catch (err) { box.querySelector(".policy-msg").textContent = err.message; }
});
const roleName = (k) => roleLabel(k, meta.roles[k]?.name);
// Role description: unedited built-in descriptions follow the UI language; user-edited ones are shown as is
const roleDesc = (k) => (LANG !== "zh" && !meta.roles[k]?.desc_custom && L.ROLE_DESC[k]) || meta.roles[k]?.description || "";
const fieldList = (fs) => fs.map((f) => L.FIELD[f] || f).join(L.sep);
const fieldLabel = (f) => { const s = L.FIELD[f] || f; return s.charAt(0).toUpperCase() + s.slice(1); };
// Permission template label key: "readonly", or "open" for every role that can edit the workspace
const permKey = (p) => "roles.perm." + (!p || p === "readonly" ? "readonly" : "open");
const isExt = (id) => String(id || "").startsWith("project:");
let meta = { modes: {}, roles: {} };

/* ------------------------------------------------------------ Routing */
let curHash = location.hash, hashRevert = false;
window.addEventListener("hashchange", () => {   // Unsaved role form changes: confirm before leaving; on cancel restore the address
  if (hashRevert) { hashRevert = false; return; }
  if (RP.dirty && /^#\/roles/.test(curHash) && !confirm(tr("rolef.discard"))) { hashRevert = true; location.hash = curHash; return; }
  RP.dirty = false;
  if (/^#\/project\//.test(curHash) && location.hash === "#/roles") sessionStorage.setItem("rolesFrom", JSON.stringify({ hash: curHash, name: P?.name || "" }));
  else if (!/^#\/roles/.test(location.hash)) sessionStorage.removeItem("rolesFrom");
  curHash = location.hash; route();
});
let pageTimer = null;
async function route() {
  const run = location.hash.match(/^#\/run\/([^/]+)(?:\/agent\/([^/]+))?$/), proj = location.hash.match(/^#\/project\/(.+)$/), roles = location.hash.match(/^#\/roles(?:\/([^/]+))?$/);
  const cc = /^#\/cc$/.test(location.hash);
  closeStream(); clearInterval(pageTimer); conStop(); S = null; graphDestroy();
  $("#toasts").replaceChildren(); $("#cmd-note").textContent = "";   // Toasts belong to the page being left
  AP.open = false; AP.shell = ""; $("#agent-panel").hidden = true; $("#agent-panel").replaceChildren(); document.body.classList.remove("panel-open");
  for (const id of ["home", "project", "run", "roles", "cc"]) $("#" + id).hidden = true;
  if (typeof closeCC === "function") closeCC();
  if (!roles) { RP.key = null; rolesStatus(""); }
  if (roles) { $("#roles").hidden = false; openRoles(roles[1] && decodeURIComponent(roles[1])); }
  else if (cc) { $("#cc").hidden = false; openCC(); pageTimer = setInterval(loadCC, 3000); }
  else if (run) { $("#run").hidden = false; openRun(decodeURIComponent(run[1]), run[2] && decodeURIComponent(run[2])); }
  else if (proj) { $("#project").hidden = false; P = null; openProject(decodeURIComponent(proj[1])); pageTimer = setInterval(() => openProject(P?.id), 3000); }
  else { $("#home").hidden = false; loadHome(); pageTimer = setInterval(loadHome, 5000); }
}

/* ------------------------------------------------------------ Home */
const runRow = (r, withProject) => `<li><a href="#/run/${encodeURIComponent(r.run_id)}">
      <span class="muted">${esc(when(r.started))}</span>
      ${withProject && r.project_name ? `<span class="tag">${esc(r.project_name)}</span>` : ""}
      <span class="goal">${esc(r.goal || tr("run.noGoal"))}</span>
      <span class="muted">${esc(r.mode === "demo" ? tr("run.modeDemo") : r.mode)}${L.gap}${esc(L.RUN_STATUS[r.status] || r.status)}</span></a></li>`;
async function loadHome() {
  const [projects, runs] = await Promise.all([api("/api/projects").catch(() => []), api("/api/runs").catch(() => [])]);
  if (typeof ccBadge === "function") ccBadge();
  const nOff = Object.values(meta.roles || {}).filter((r) => r.enabled === false).length;
  $("#roles-open-badge").hidden = !nOff; $("#roles-open-badge").textContent = nOff ? tr("roles.openBadge", { n: nOff }) : "";
  $("#project-empty").hidden = projects.length > 0;
  $("#project-list").innerHTML = projects.map((p) => `<li><a href="#/project/${encodeURIComponent(p.id)}">
      <span class="top"><strong>${esc(p.name)}</strong>
        ${p.live_run ? `<span class="tag run">${esc(L.RUN_STATUS[p.live_run.status] || p.live_run.status)}</span>` : `<span class="tag">${esc(tr("home.noLive"))}</span>`}
        ${p.pending_requirements ? `<span class="tag warn">${esc(tr("eval.homeTag", { n: p.pending_requirements }))}</span>` : ""}
        ${p.pending_reviews ? `<span class="tag warn">${esc(tr("home.pendingReviews", { n: p.pending_reviews }))}</span>` : ""}
        ${p.queued ? `<span class="tag">${esc(tr("home.queued", { n: p.queued }))}</span>` : ""}</span>
      <span class="sub">${esc(p.description || "")}</span>
      <span class="sub">${p.links.length ? esc(tr("home.links", { names: p.links.map((l) => l.other_name).join(L.sep) })) : esc(tr("home.noLinks"))}${L.gap}${esc(tr("home.stackOf", { name: meta.stacks?.[p.stack]?.name || p.stack || tr("home.stackRepo") }))}</span></a></li>`).join("");
  $("#run-empty").hidden = runs.length > 0;
  $("#run-list").innerHTML = runs.slice(0, 15).map((r) => runRow(r, true)).join("");
}
$("#new-project").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target), btn = e.target.querySelector("button");
  btn.disabled = true; $("#new-project-error").textContent = "";
  try {
    const p = await api("/api/projects", { name: f.get("name"), workspace: f.get("workspace") || null, stack: f.get("stack") || null, description: f.get("description") || "" });
    location.hash = "#/project/" + encodeURIComponent(p.id);
  } catch (err) { $("#new-project-error").textContent = err.message; }
  finally { btn.disabled = false; }
});

/* ------------------------------------------------------------ Project page */
let P = null, projKey = "";
const paths = (v) => String(v || "").split(/[,\uFF0C\s]+/).map((x) => x.trim()).filter(Boolean);
async function openProject(pid) {
  if (!pid) return;
  let p;
  try { p = await api(`/api/projects/${encodeURIComponent(pid)}`); } catch (err) { $("#project-name").textContent = err.message; return; }
  if (location.hash !== "#/project/" + encodeURIComponent(pid)) return;
  const first = !P || P.id !== p.id; P = p;
  const key = JSON.stringify([p.live_run, p.links, p.messages.map((m) => m.id + m.status), p.runs.map((r) => r.run_id + r.status)]);
  if (!first && key === projKey) return;
  projKey = key;
  if (first) { $("#new-run").reset(); $("#new-run-error").textContent = ""; $("#new-link").reset(); $("#link-add").open = false; }
  $("#project-name").textContent = p.name; document.title = `${p.name} · ${tr("app.title")}`;
  $("#project-desc").textContent = p.description || "";
  renderPolicy($("#project-policy"), p.id, p.policy);
  $("#project-meta").textContent = tr("project.stack", { name: meta.stacks?.[p.stack]?.name || p.stack || tr("project.stackRepo") });
  $("#project-path").textContent = tr("project.workspace", { path: p.workspace }); $("#project-path").title = p.workspace;
  const live = p.live_run && p.live_run.status !== "stopped" ? p.live_run : null;
  $("#live-note").hidden = !live;
  $("#live-note").innerHTML = live ? esc(tr("project.live", { status: L.RUN_STATUS[live.status] || live.status, link: "\u0000" }))
    .replace("\u0000", `<a href="#/run/${encodeURIComponent(live.run_id)}">${esc(tr("project.liveLink"))}</a>`) : "";
  $("#run-opts").hidden = !!live; $("#auth-note").hidden = !!live;
  $("#open-board").textContent = live ? tr("project.gotoBoard") : tr("project.openBoard");
  renderRoster(first);
  // Links
  $("#link-list").innerHTML = p.links.length ? p.links.map((l) => `<div class="link-row"><div class="grow">
      <strong><a href="#/project/${encodeURIComponent(l.other_id)}">${esc(l.other_name)}</a></strong>${l.review ? `${L.gap}<span class="tag warn">${esc(tr("links.needsReview"))}</span>` : ""}
      <p>${esc(l.relation || tr("links.noRelation"))}</p>
      <p>${esc(tr("links.shares", { mine: l.mine.join(L.sep) || tr("links.nothing"), theirs: l.theirs.join(L.sep) || tr("links.nothing") }))}</p></div>
      <button type="button" class="danger" data-unlink="${esc(l.id)}">${esc(tr("links.unlink"))}</button></div>`).join("") : `<p class="muted">${esc(tr("links.empty"))}</p>`;
  if (first) {
    const others = (await api("/api/projects").catch(() => [])).filter((x) => x.id !== p.id && !p.links.some((l) => l.other_id === x.id));
    $("#link-target").innerHTML = others.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join("");
    $("#link-add").hidden = !others.length;
  }
  // Cross-project messages
  $("#xmsg-list").innerHTML = p.messages.length ? p.messages.map((m) => {
    const out = m.frm === p.id;
    return `<div class="xmsg${m.status === "review" ? " review" : ""}"><span class="head">${esc(when(m.ts))}${L.gap}
        <b>${esc(m.from_name)}</b> → <b>${esc(m.to_name)}</b>${L.gap}${esc(L.XKIND[m.kind] || m.kind)}${L.gap}${esc(L.XSTATUS[m.status] || m.status)}${m.comment ? L.gap + esc(tr("xmsg.comment", { c: m.comment })) : ""}</span>
      <span class="body">${esc(m.content)}</span>
      ${m.status === "review" ? `<form data-xmsg="${esc(m.id)}"><label>${esc(tr("xmsg.commentLabel"))}<input name="comment" type="text"></label>
        <button class="warn" type="submit" value="approve">${esc(tr("xmsg.approve"))}</button><button type="submit" value="reject">${esc(tr("xmsg.block"))}</button></form>` : ""}
      ${!out && m.to_run ? `<a href="#/run/${encodeURIComponent(m.to_run)}" class="muted" style="font-size:12px">${esc(tr("xmsg.viewRun"))}</a>` : ""}</div>`;
  }).join("") : `<p class="muted">${esc(tr("xmsg.empty"))}</p>`;
  $("#project-runs").innerHTML = p.runs.length ? p.runs.map((r) => runRow(r, false)).join("") : `<li class="muted" style="padding:10px 4px">${esc(tr("project.noRuns"))}</li>`;
}
document.addEventListener("submit", async (e) => {
  const f = e.target.closest("[data-xmsg]"); if (!f) return;
  e.preventDefault();
  await api(`/api/xmsgs/${f.dataset.xmsg}`, { approved: e.submitter?.value === "approve", comment: f.comment.value.trim() }).catch((err) => alert(err.message));
  projKey = ""; bannerKey = ""; if (P) openProject(P.id);
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-unlink]"); if (!b) return;
  if (!confirm(tr("links.confirmUnlink"))) return;
  await api(`/api/links/${b.dataset.unlink}/remove`, {}).catch((err) => alert(err.message));
  const id = P.id; P = null; openProject(id);
});
$("#new-link").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target); $("#new-link-error").textContent = "";
  try {
    await api("/api/links", { a: P.id, b: f.get("b"), relation: f.get("relation") || "", share_a: paths(f.get("share_a")), share_b: paths(f.get("share_b")), review: !!f.get("review") });
    e.target.reset(); $("#link-add").open = false; const id = P.id; P = null; openProject(id);
  } catch (err) { $("#new-link-error").textContent = err.message; }
});
// Split text into a task title and details: the first line is the title (truncated if too long, with the full text moved into the details)
function splitTask(text) {
  const t = String(text || "").trim(), nl = t.indexOf("\n"), first = (nl < 0 ? t : t.slice(0, nl)).trim();
  if (first.length <= 80) return { title: first, detail: nl < 0 ? "" : t.slice(nl + 1).trim() };
  return { title: first.slice(0, 60) + "…", detail: t };
}
let dispatchTo = "architect";
function memberState(role) {
  const ms = (P?.live_run?.members || []).filter((m) => m.role === role);
  if (!ms.length) return { text: tr("member.absent"), cls: "absent" };
  if (ms.some((m) => m.busy)) return { text: ms.length > 1 ? tr("member.manyBusy", { n: ms.length }) : tr("member.busy"), cls: "running" };
  return { text: ms.length > 1 ? tr("member.many", { n: ms.length }) : tr("member.idle"), cls: "idle" };
}
function renderRoster(first) {
  const all = Object.entries(meta.roles), roles = all.filter(([, r]) => r.enabled !== false), off = all.filter(([, r]) => r.enabled === false);
  if (first || !roles.some(([k]) => k === dispatchTo)) dispatchTo = "architect";
  $("#roster").innerHTML = roles.map(([k, r]) => {
    const st = memberState(k), on = k === dispatchTo;
    return `<button type="button" role="radio" aria-checked="${on}" class="role-card${k === "architect" ? " lead" : ""}" data-role="${esc(k)}">
      <span class="rc-top"><strong>${esc(roleName(k))}</strong>${r.custom ? `<span class="chip">${esc(tr("roster.custom"))}</span>` : ""}<span class="rc-st ${st.cls}">${esc(st.text)}</span></span>
      <span class="rc-desc">${esc(roleDesc(k))}</span>
      <span class="rc-meta">${esc(modelName(r.model))}${r.on_demand ? L.gap + esc(tr("project.onDemand")) : ""}</span></button>`;
  }).join("");
  const box = $("#roster-off"); box.hidden = !off.length;   // Disabled roles form their own group: not selectable, only a link to enable them
  box.innerHTML = off.length ? `<h3 class="muted">${esc(tr("roster.disabledH"))}</h3><div class="roster">${off.map(([k, r]) => `<div class="role-card off" aria-disabled="true">
      <span class="rc-top"><strong>${esc(roleName(k))}</strong>${r.custom ? `<span class="chip">${esc(tr("roster.custom"))}</span>` : ""}<span class="rc-st">${esc(tr("roster.disabled"))}</span></span>
      <span class="rc-desc">${esc(roleDesc(k))}</span>
      <span class="rc-meta"><a href="#/roles/${encodeURIComponent(k)}">${esc(tr("roster.disabledHint"))}</a></span></div>`).join("")}</div>` : "";
  const sel = $("#dispatch-to"), cur = dispatchTo;
  sel.innerHTML = roles.map(([k]) => `<option value="${esc(k)}">${esc(roleName(k))}${k === "architect" ? esc(tr("project.leadHint")) : ""}</option>`).join("");
  sel.value = cur;
  syncDispatchLabel();
}
function syncDispatchLabel() {
  const name = roleName(dispatchTo);
  $("#dispatch-h").textContent = tr("project.dispatchH", { name });
  $("#dispatch-btn").textContent = tr("project.dispatchBtn", { name });
  $("#new-run [name=goal]").placeholder = dispatchTo === "architect" ? tr("project.goalPhLead") : tr("project.goalPh", { name });
}
function chooseRole(k, focus) {
  dispatchTo = k;
  document.querySelectorAll("#roster .role-card").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.role === k)));
  $("#dispatch-to").value = k; syncDispatchLabel();
  if (focus) $("#new-run [name=goal]").focus();
}
$("#roster").addEventListener("click", (e) => { const b = e.target.closest("[data-role]"); if (b) chooseRole(b.dataset.role, true); });
$("#roster").addEventListener("keydown", (e) => {   // Radio group: arrow keys move the selection
  const cards = [...document.querySelectorAll("#roster .role-card")], i = cards.findIndex((b) => b.dataset.role === dispatchTo);
  const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (!d || i < 0) return;
  e.preventDefault(); const nb = cards[(i + d + cards.length) % cards.length]; chooseRole(nb.dataset.role); nb.focus();
});
$("#dispatch-to").addEventListener("change", (e) => chooseRole(e.target.value));
$("#new-run").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target), btn = $("#dispatch-btn"), { title, detail } = splitTask(f.get("goal"));
  if (title.length < 2) { $("#new-run-error").textContent = tr("project.needGoal"); return; }
  btn.disabled = true; $("#new-run-error").textContent = "";
  try {
    const r = await api(`/api/projects/${encodeURIComponent(P.id)}/dispatch`, { target: dispatchTo, title, detail, mode: f.get("mode"), budget_usd: Number(f.get("budget_usd")) });
    location.hash = `#/run/${encodeURIComponent(r.run_id)}/agent/${encodeURIComponent(r.thread_id || dispatchTo)}`;
  } catch (err) { $("#new-run-error").textContent = err.message; }
  finally { btn.disabled = false; }
});
$("#open-board").addEventListener("click", async () => {
  const live = P?.live_run && P.live_run.status !== "stopped" ? P.live_run : null;
  if (live) { location.hash = "#/run/" + encodeURIComponent(live.run_id); return; }
  const f = $("#new-run");
  try {
    const r = await api("/api/runs", { goal: "", project_id: P.id, mode: f.mode.value, budget_usd: Number(f.budget_usd.value) });
    location.hash = "#/run/" + encodeURIComponent(r.run_id);
  } catch (err) { $("#new-run-error").textContent = err.message; }
});

/* ------------------------------------------------------------ State */
let S = null, ws = null, lastId = 0, renderQueued = false, view = "results";

function fresh(runId) {
  return { runId, run: {}, status: "created", threads: {}, order: [], messages: [], ticks: [], tasks: {}, gates: {}, shots: [],
    feed: {}, memories: {}, ext: {}, xreview: {}, roleProps: {}, reqs: {}, announced: new Set(), results: [], unseen: new Set(), want: null, output: "", cost: 0, sel: "t1", start: null, last: null, live: true, budgetReached: false };
}
function th(id) { return S.threads[id]; }
// Linked-project names in events are the bare project name; older events wrapped it (LEGACY.extName), so unwrap those
function extBare(id) { const s = S.ext[id] || ""; const m = s.match(LEGACY.extName); return m ? m[1] : s; }
function label(id) {
  if (id === "user" || !id) return tr("you");
  if (isExt(id)) return extBare(id) ? tr("ext.name", { name: extBare(id) }) : tr("ext.generic");
  const t = th(id); return t ? tName(t.name, t.role) : id;
}
function pushFeed(tid, item) { (S.feed[tid] ||= []).push(item); }

function apply(e) {
  S.start ??= e.ts; S.last = e.ts;
  const t = e.thread_id && th(e.thread_id);
  switch (e.type) {
    case "run.created": S.run = e; break;
    case "run.status": S.status = e.status; S.budgetReached = e.status === "budget_reached"; break;
    case "run.budget": S.run.budget_usd = e.budget_usd; break;
    case "run.restored":
      for (const id of S.order) pushFeed(id, { ts: e.ts, k: tr("feed.restored"), cls: "gate", text: tr("feed.restoredText", e) });
      S.ticks.push({ ts: e.ts, lane: S.order[0], kind: "spawn", title: tr("feed.restored") });
      break;
    case "run.output": S.output = e.text; break;
    case "thread.created":
      S.threads[e.thread_id] = { id: e.thread_id, name: e.name, role: e.role, model: e.model, parent: e.parent, status: "idle", doing: "", cost: 0, sent: 0,
        writePolicy: e.write_policy, custom: !!e.custom, reason: "" };
      S.order.push(e.thread_id);
      S.ticks.push({ ts: e.ts, lane: e.thread_id, kind: "spawn", title: tr("feed.spawnedTick") });
      if (e.parent) pushFeed(e.parent, { ts: e.ts, k: tr("feed.spawn"), cls: "mine", text: tr("feed.spawnText", { name: tName(e.name, e.role) }) });
      break;
    case "thread.status":
      if (t) {
        const was = t.status;
        t.status = e.status; t.doing = e.doing; t.reason = e.status === "paused" ? e.reason || "user" : "";   // Old events have no reason: treat as a manual pause
        if (S.loaded && e.status === "paused" && was !== "paused" && e.reason === "role_disabled") announce(tr("live.pausedRole", { who: label(t.id) }));
      }
      break;
    case "usage": if (t) t.cost = e.cost_usd; S.cost = e.run_cost_usd; break;
    case "message": {
      const from = e.frm, to = e.to;
      if (isExt(from)) S.ext[from] = e.frm_name || S.ext[from];
      if (isExt(to)) S.ext[to] = e.to_name || S.ext[to];
      S.messages.push({ ts: e.ts, from, to, kind: e.kind, text: e.text });
      if (S.loaded) {
        sparks.push({ key: from + ">" + to, kind: isExt(from) || isExt(to) ? "xproject" : e.kind });
        if (to === "user" && e.kind === "report") announce(tr("live.report", { who: label(from) }));
      }
      if (th(from)) th(from).sent++;
      S.ticks.push({ ts: e.ts, lane: from, kind: e.kind, title: tr("tick.msg", { kind: L.KIND[e.kind] || L.KIND.message, to: label(to), text: e.text }) });
      if (e.xmsg_id) S.xmsgText = { ...(S.xmsgText || {}), [e.xmsg_id]: { text: e.text, to: e.to_name, kind: e.xkind } };
      if (from !== "user") pushFeed(from, { ts: e.ts, k: L.KIND[e.kind] || L.KIND.message, cls: "mine", lead: tr("feed.to", { who: label(to) }), text: e.text });
      if (to !== "user") pushFeed(to, { ts: e.ts, k: tr("feed.received"), cls: "in", lead: tr("feed.from", { who: label(from) }), text: e.text });
      break;
    }
    case "agent.tool_use":
      if (t) {
        if (t.status === "running") t.doing = `${shortTool(e.tool)} ${e.input}`;
        pushFeed(t.id, { ts: e.ts, k: e.denied ? tr("feed.denied") : tr("feed.tool"), cls: e.denied ? "bad" : "tool", text: `${shortTool(e.tool)} ${e.input}${e.denied ? "\n" + e.denied : ""}` });
        S.ticks.push({ ts: e.ts, lane: t.id, kind: e.denied ? "bad" : "tool", title: `${shortTool(e.tool)} ${e.input}` });
      }
      break;
    case "agent.tool_result":
      if (t && !e.ok) { pushFeed(t.id, { ts: e.ts, k: tr("feed.failed"), cls: "bad", text: `${shortTool(e.tool)}${L.colon}${e.output}` }); S.ticks.push({ ts: e.ts, lane: t.id, kind: "bad", title: e.output }); }
      break;
    case "agent.text": if (t) pushFeed(t.id, { ts: e.ts, k: tr("feed.note"), cls: "tool", text: e.text }); break;
    case "agent.screenshot": S.shots.push({ ts: e.ts, tid: e.thread_id, file: e.file }); break;
    case "task.created":
      S.tasks[e.task_id] = { id: e.task_id, title: e.title, owner: e.owner, status: e.status, req: e.req || null, parent: e.parent || null, by: e.thread_id || null, ts: e.ts, log: [{ ts: e.ts, by: e.thread_id || "user", text: e.owner ? tr("task.createdFor", { who: label(e.owner) }) : tr("task.created") }] };
      break;
    case "task.updated": {
      const k = S.tasks[e.task_id]; if (!k) break;
      const moved = k.status !== e.status;
      k.status = e.status; if (e.owner) k.owner = e.owner;
      k.log.push({ ts: e.ts, by: e.thread_id || "user", text: [moved ? tr("task.marked", { status: L.TASK_STATUS[e.status] || e.status }) : "", tPlat(e.note)].filter(Boolean).join(L.colon) || tr("task.updated") });
      break;
    }
    case "thread.result": {
      const r = { ts: e.ts, tid: e.thread_id, text: e.text, tasks: e.tasks || [], trigger: e.trigger, kind: e.trigger_kind, error: e.error };
      // Deliverable: a round you triggered, linked to tasks, or that errored; member-to-member coordination rounds don't count
      r.deliver = !!e.error || !e.trigger || e.trigger === "user" || r.tasks.length > 0;
      r.idx = S.results.length;
      S.results.push(r);
      if (t) t.last = r;
      for (const k of r.tasks) if (S.tasks[k]) S.tasks[k].result = r;
      // The full text goes only into Results; the activity feed gets one line
      if (t) pushFeed(t.id, { ts: e.ts, k: e.error ? tr("feed.error") : tr("feed.done"), cls: e.error ? "bad" : "in", text: e.error ? MD.plain(e.text) : tr("feed.roundDone"), ri: r.idx });
      if (S.loaded && t && r.deliver) S.unseen.add(t.id);
      if (S.loaded && t && r.deliver && (e.trigger === "user" || t.parent === "user")) toast(r);
      break;
    }
    case "role.proposed":
      S.roleProps[e.proposal_id] = { id: e.proposal_id, role: e.role, tid: e.thread_id, fields: e.fields };
      if (t) pushFeed(t.id, { ts: e.ts, k: tr("feed.proposeRole"), cls: "gate", text: tr("feed.proposeRoleText", { role: roleName(e.role), fields: fieldList(e.fields), reason: e.reason || "" }) });
      roleStale(e.role);
      break;
    case "role.updated":
      if (e.proposal_id) delete S.roleProps[e.proposal_id];
      roleStale(e.role);
      roleEvent();
      break;
    case "role.created": case "role.deleted": roleStale(e.role); roleEvent(); break;
    case "role.disabled": case "role.enabled": {
      roleStale(e.role); roleEvent();
      if (S.loaded) {
        const name = tName(e.role_name || e.role, e.role), n = (e.interrupted || e.resumed || []).length;
        if (e.type === "role.disabled" ? n : true) showToast(tr(e.type === "role.disabled" ? "toast.roleDisabled" : "toast.roleEnabled", { name, n }),
          { label: tr("toast.roleManage"), onClick: () => { location.hash = "#/roles"; } }, false, 6000);
      }
      break;
    }
    case "requirement.requested": {
      const old = S.reqs[e.rid]; if (old && old.revision > e.revision) break;
      S.reqs[e.rid] = { rid: e.rid, revision: e.revision, target: e.target, targetName: e.target_name || "", title: e.title || "", detail: e.detail || "", origin: e.origin,
        analyst: e.analyst_thread || e.thread_id, state: "assessing", ts: e.ts, verdict: "", summary: "", reasons: [], questions: [], suggested: "", fallback: false };
      if (S.loaded) announceEval(`start:${e.rid}:${e.revision}`, false, tr("eval.liveStart", { title: e.title }));
      break;
    }
    case "requirement.assessed": {
      const r = S.reqs[e.rid]; if (!r || r.revision !== e.revision) break;
      Object.assign(r, { verdict: e.verdict, summary: e.summary || "", reasons: e.reasons || [], questions: e.questions || [], suggested: e.suggested_goal || "", fallback: !!e.fallback,
        state: e.verdict === "accept" && e.auto_forward ? "forwarding" : "awaiting_user" });
      if (S.loaded && r.state === "awaiting_user") {
        const reason = (r.reasons[0] || r.summary || "").slice(0, 120);
        announceEval(`ask:${e.rid}:${e.revision}:${e.verdict}`, true, tr(e.verdict === "reject" ? "eval.liveReject" : "eval.liveClarify", { reason }));
        sparks.push({ key: r.analyst + ">user", kind: "gate" });
      }
      break;
    }
    case "requirement.resolved": {
      const r = S.reqs[e.rid]; if (!r || r.revision > e.revision) break;
      r.state = "resolved"; r.action = e.action;
      const who = th(e.forwarded_to) ? label(e.forwarded_to) : tName(r.targetName || r.target, r.target);
      if (e.action === "accepted") {
        pushFeed(th(e.forwarded_to) ? e.forwarded_to : r.analyst, { ts: e.ts, k: tr("eval.feedK"), cls: "gate", text: tr("eval.feedAccepted", { summary: r.summary }) });
        if (S.loaded) { showToast(tr("eval.accepted", { name: who }), null, false, 3000); announce(tr("eval.acceptedLive", { name: who })); }
      } else {
        const k = { override: "eval.logProceed", revise: "eval.logResubmit", cancel: "eval.logCancel" }[e.action];
        if (k) pushFeed(th(e.forwarded_to) ? e.forwarded_to : r.analyst, { ts: e.ts, k: tr("eval.feedK"), cls: "gate", text: tr(k) });
      }
      break;
    }
    case "gate.requested":
      S.gates[e.gate_id] = { id: e.gate_id, tid: e.thread_id, title: e.title, summary: e.summary, done: false, mode: e.mode || "user", reviewer: e.reviewer };
      if (S.loaded && (e.mode || "user") === "user") { announce(tr("gate.ask", { who: label(e.thread_id), title: e.title })); sparks.push({ key: e.thread_id + ">user", kind: "gate" }); }
      S.ticks.push({ ts: e.ts, lane: e.thread_id, kind: "gate", title: tr("gate.tick", { title: e.title }) });
      pushFeed(e.thread_id, { ts: e.ts, k: e.mode === "agent" ? tr("gate.toReviewer") : e.mode === "auto" ? tr("gate.auto") : tr("gate.request"), cls: "gate", text: `${e.title}\n${e.summary}` });
      break;
    case "gate.resolved":
      Object.assign(S.gates[e.gate_id] || {}, { done: true, approved: e.approved, comment: e.comment });
      { const by = e.by && e.by !== "user" && e.by !== LEGACY.user ? tName(e.by) : tr("you");
        pushFeed(e.thread_id, { ts: e.ts, k: tr(e.approved ? "gate.approved" : "gate.rejected", { by }), cls: e.approved ? "in" : "bad", text: tPlat(e.comment || "") }); }
      break;
    case "memory.proposed":
      S.memories[e.memory_id] = { id: e.memory_id, tid: e.thread_id, scope: e.scope, role: e.role, content: e.content, reason: e.reason, done: false };
      if (t) pushFeed(t.id, { ts: e.ts, k: tr("feed.proposeMem"), cls: "gate", text: e.content });
      break;
    case "memory.resolved":
      Object.assign(S.memories[e.memory_id] || {}, { done: true, approved: e.approved, content: e.content });
      memKey = ""; memFile = null;
      break;
    case "xproject.status": {
      const info = (S.xmsgText || {})[e.xmsg_id] || {};
      if (e.status === "review") S.xreview[e.xmsg_id] = { id: e.xmsg_id, to: e.to_name, text: info.text || "", kind: info.kind };
      else delete S.xreview[e.xmsg_id];
      if (t) pushFeed(t.id, { ts: e.ts, k: tr("feed.xproject"), cls: e.status === "rejected" ? "bad" : "gate", text: tr("feed.xstatus", { to: e.to_name, status: L.XSTATUS[e.status] || e.status }) + (e.comment ? tr("feed.xcomment", { c: e.comment }) : "") });
      break;
    }
    case "guard.loop": if (t) pushFeed(t.id, { ts: e.ts, k: tr("feed.blocked"), cls: "bad", text: tr("feed.loop", { who: label(e.to) }) }); break;
    case "error":
      if (S.loaded && e.thread_id) sparks.push({ key: e.thread_id + ">" + e.thread_id, kind: "error" });
      if (t) { pushFeed(t.id, { ts: e.ts, k: tr("feed.error"), cls: "bad", text: e.message }); S.ticks.push({ ts: e.ts, lane: t.id, kind: "bad", title: e.message }); }
      break;
  }
}
function shortTool(n) { return String(n || "").replace(/^mcp__playwright__browser_/, tr("tool.browser")).replace(/^mcp__\w+__/, ""); }

function phaseIndex() {
  const roles = Object.values(S.threads).map((t) => t.role);
  const approved = Object.values(S.gates).some((g) => g.approved);
  if (S.output && S.status === "idle" && roles.some((r) => r === "reviewer" || r === "security")) return 4;
  if (roles.includes("reviewer") || roles.includes("security")) return 3;
  if (approved || roles.includes("frontend") || roles.includes("qa")) return 2;
  if (roles.length > 1) return 1;
  return 0;
}

/* ------------------------------------------------------------ Connection */
async function openRun(runId, agent) {
  S = fresh(runId); S.want = agent || null; lastId = 0; view = view || "results"; memKey = ""; memFile = null;
  const runs = await api("/api/runs").catch(() => []);
  S.live = !!runs.find((r) => r.run_id === runId && r.live);
  for (const e of await api(`/api/runs/${encodeURIComponent(runId)}/events`)) { apply(e); lastId = e.id; }
  if (!S.live && !["stopped", "interrupted"].includes(S.status)) S.status = "ended";
  S.loaded = true;
  renderAll(true);
  if (S.live) connect();
}
function connect() {
  const runId = S.runId;
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/runs/${encodeURIComponent(runId)}?after=${lastId}`);
  ws.onmessage = (m) => {
    const e = JSON.parse(m.data); if (e.id <= lastId) return; lastId = e.id; apply(e); queueRender();
    if (e.thread_id && e.thread_id === CON.tid && ["agent.tool_use", "agent.tool_result", "agent.text", "thread.status"].includes(e.type)) conKick();
  };
  ws.onclose = () => { if (S && S.runId === runId && ws) setTimeout(() => { if (S && S.runId === runId) connect(); }, 1500); };
}
function closeStream() { if (ws) { const w = ws; ws = null; w.onclose = null; w.close(); } }
function queueRender() { if (!renderQueued) { renderQueued = true; requestAnimationFrame(() => { renderQueued = false; renderAll(false); }); } }

/* ------------------------------------------------------------ Rendering */
function renderAll(full) {
  if (S.want) {   // Arrived from a task assigned on the project page: open the member's panel as soon as it appears
    const t = th(S.want) || S.order.map(th).filter((x) => x.role === S.want).pop();
    if (t) { S.want = null; S.sel = t.id; AP.open = true; AP.tid = t.id; AP.tab = entryTab(t, "tasks"); AP.shell = ""; if (!AP.roles[t.role]) loadRole(t.role); }
  }
  renderHeader(); renderBanners(); renderCmd(); renderStrips(); graphSync(); renderView(); renderPanel(); fitClamps();
}

function renderHeader() {
  $("#run-goal").textContent = S.run.goal || (S.run.project_name ? tr("run.teamOf", { name: S.run.project_name }) : S.runId);
  $("#run-project").textContent = S.run.project_name ? tr("run.project", { name: S.run.project_name }) : "";
  $("#run-project").href = S.run.project_id ? "#/project/" + encodeURIComponent(S.run.project_id) : "#/";
  if (S.run.project_id && S.policyFor !== S.run.project_id) {
    S.policyFor = S.run.project_id;
    api(`/api/projects/${encodeURIComponent(S.run.project_id)}`).then((p) => { if (S?.policyFor === p.id) { S.policy = p.policy; $("#run-policy").hidden = false; renderPolicy($("#run-policy"), p.id, p.policy); } }).catch(() => {});
  }
  $("#run-policy").hidden = !S.policy;
  $("#run-meta").textContent = tr("run.meta", { id: S.runId, mode: S.run.mode === "demo" ? tr("run.demoMode") : "Claude", stack: tPlat(S.run.stack) || tr("run.noStack") });
  $("#run-path").textContent = tr("run.workspace", { path: S.run.workspace || "" }); $("#run-path").title = S.run.workspace || "";
  const pendingMem = Object.values(S.memories).filter((m) => !m.done).length;
  $("#memory-tab").textContent = pendingMem ? tr("run.memoryN", { n: pendingMem }) : tr("run.memory");
  // Phases only make sense when the Architect leads a goal; hidden for direct tasks or when just opening the team
  const led = !!S.run.goal && (S.run.entry || "architect") === "architect";
  $("#phases").hidden = !led;
  const pi = phaseIndex();
  $("#phases").innerHTML = L.PHASES.map((p, i) => `<li class="${i < pi ? "past" : i === pi ? "cur" : ""}"${i === pi ? ' aria-current="step"' : ""}>${p}</li>`).join("");
  const budget = S.run.budget_usd || 0;
  $("#cost-text").textContent = tr("run.cost", { x: money(S.cost) });
  $("#budget-text").textContent = tr("run.budget", { x: money(budget) });
  $("#cost-bar").style.width = budget ? Math.min((S.cost / budget) * 100, 100) + "%" : "0";
  const fresh = S.status === "idle" && !S.results.length && !Object.keys(S.tasks).length;
  $("#run-status").textContent = fresh ? tr("run.ready") : L.RUN_STATUS[S.status] || S.status;
  $("#stop-run").hidden = !S.live || S.status === "stopped";
  document.title = `${S.run.goal || tr("run.titleFallback")} · ${tr("app.title")}`;
}

let bannerKey = "";
function renderBanners() {
  const pending = Object.values(S.gates).filter((g) => !g.done && S.live && S.status !== "stopped");
  const xr = S.live ? Object.values(S.xreview) : [];
  const rp = Object.values(S.roleProps).filter((p) => th(p.tid));
  const evs = evList();
  const key = evKey(evs) + "#" + pending.map((g) => g.id).join(",") + "|" + xr.map((x) => x.id).join(",") + "|" + rp.map((p) => p.id).join(",") + "|" + S.budgetReached + "|" + S.status + "|" + S.live;
  if (key === bannerKey) return;
  bannerKey = key;
  const keep = evKeepFocus();
  let html = evs.map(evCard).join("");
  html += pending.map((g) => `<section class="banner${g.mode === "agent" ? " soft" : ""}" aria-label="${esc(tr(g.mode === "agent" ? "banner.agentAria" : "banner.userAria"))}">
      <div class="grow"><strong>${esc(g.mode === "agent" ? tr("banner.agentReviewing", { who: label(g.reviewer), title: g.title }) : tr("gate.ask", { who: label(g.tid), title: g.title }))}</strong>
        <p>${esc(g.summary)}</p>${g.mode === "agent" ? `<p class="muted">${esc(tr("banner.either"))}</p>` : ""}</div>
      <form class="row" data-gate="${esc(g.id)}">
        <label class="grow">${esc(tr("banner.comment"))}<textarea name="comment" rows="1"></textarea></label>
        <button class="warn" type="submit" name="act" value="approve">${esc(tr("banner.approve"))}</button>
        <button type="submit" name="act" value="reject">${esc(tr("banner.reject"))}</button>
      </form></section>`).join("");
  html += xr.map((x) => `<section class="banner" aria-label="${esc(tr("banner.xAria"))}">
      <div class="grow"><strong>${esc(tr("banner.x", { to: x.to, kind: L.XKIND[x.kind] || L.KIND.message }))}</strong><p>${esc(x.text)}</p></div>
      <form class="row" data-xmsg="${esc(x.id)}"><label class="grow">${esc(tr("banner.xComment"))}<textarea name="comment" rows="1"></textarea></label>
        <button class="warn" type="submit" value="approve">${esc(tr("xmsg.approve"))}</button><button type="submit" value="reject">${esc(tr("xmsg.block"))}</button></form></section>`).join("");
  html += rp.map((p) => `<section class="banner" aria-label="${esc(tr("banner.rpAria"))}">
      <div class="grow"><strong>${esc(tr("banner.rp", { who: label(p.tid), role: roleName(p.role), fields: fieldList(p.fields) }))}</strong><p>${esc(tr("banner.rpNote"))}</p></div>
      <button type="button" class="warn" data-open-rp="${esc((S.order.map(th).find((x) => x.role === p.role) || th(p.tid)).id)}">${esc(tr("banner.rpView"))}</button></section>`).join("");
  if (S.budgetReached && S.live) html += `<section class="banner bad"><div class="grow"><strong>${esc(tr("banner.budget"))}</strong>
      <p>${esc(tr("banner.budgetNote", { cost: money(S.cost) }))}</p></div>
      <form class="row" id="budget-form"><label>${esc(tr("banner.budgetAdd"))}<input name="amount" type="number" min="0.5" step="0.5" value="5"></label>
      <button class="primary" type="submit">${esc(tr("banner.budgetBtn"))}</button></form></section>`;
  if (!S.live) html += `<section class="banner"><div class="grow"><strong>${esc(tr("banner.history"))}</strong><p>${esc(tr("banner.historyNote"))}</p></div>
      <button type="button" class="primary" id="resume-run">${esc(tr("banner.resume"))}</button></section>`;
  $("#banners").innerHTML = html;
  $("#resume-run")?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    try { await api(`/api/runs/${encodeURIComponent(S.runId)}/resume`, {}); await openRun(S.runId, S.want); }
    catch (err) { e.target.disabled = false; alert(err.message); }
  });
  document.querySelectorAll("[data-gate]").forEach((f) => f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const approve = e.submitter?.value === "approve", comment = f.comment.value.trim();
    if (!approve && !comment) { f.comment.focus(); f.comment.placeholder = tr("banner.needComment"); return; }
    await api(`/api/runs/${S.runId}/gates/${f.dataset.gate}`, { approved: approve, comment }).catch((err) => alert(err.message));
  }));
  document.querySelectorAll("[data-open-rp]").forEach((b) => b.addEventListener("click", () => openPanel(b.dataset.openRp, "improve")));
  evAfterRender(keep);
  $("#budget-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await api(`/api/runs/${S.runId}/budget`, { amount_usd: Number(e.target.amount.value) }).catch((err) => alert(err.message));
  });
}

// The member list shows the whole team: joined members first in roster order, unjoined roles below (dashed); click one to assign a task
const roleRank = (k) => { const i = Object.keys(meta.roles).indexOf(k); return i < 0 ? 99 : i; };
function renderStrips() {
  const list = S.order.map(th).sort((a, b) => roleRank(a.role) - roleRank(b.role));
  const n = (s) => list.filter((t) => t.status === s).length;
  const ghosts = ghostIds(true), roles = Object.values(meta.roles).filter((r) => r.enabled !== false).length;
  $("#summary").textContent = tr("strips.summary", { roles, n: list.length, r: n("running"), w: n("waiting") });
  const canAct = S.live && S.status !== "stopped";
  $("#strips").innerHTML = list.map((t) => `<button type="button" class="strip" data-tid="${esc(t.id)}" aria-pressed="${S.sel === t.id && AP.open}">
      <span class="band ${t.status}" aria-hidden="true"></span>
      <span class="who" title="${esc(label(t.id))}"><strong>${esc(label(t.id))}${S.unseen.has(t.id) ? `<i class="new-dot" title="${esc(tr("strips.new"))}"></i><span class="sr-only">${esc(tr("strips.newSr"))}</span>` : ""}</strong><span>${esc(modelName(t.model))}</span></span>
      <span class="what"><span class="st ${t.status}">${t.status === "error" ? "! " : t.status === "paused" ? "⏸ " : ""}${esc(L.STATUS[t.status] || t.status)}</span><span class="doing" title="${esc(stripLine(t))}">${esc(stripLine(t))}</span></span>
      <span class="nums"><span>${money(t.cost)}</span><span>${esc(tr("strips.msgs", { n: t.sent }))}</span></span></button>`).join("")
    + (ghosts.length ? `<p class="rack-sep">${esc(tr("strips.ghosts", { n: ghosts.length }))}${canAct ? esc(tr("strips.ghostsAct")) : ""}</p>` + ghosts.map((id) => {
      const k = id.slice(5), r = meta.roles[k] || {};
      return `<button type="button" class="strip ghost" data-tid="${esc(id)}" aria-pressed="${AP.open && AP.tid === id}">
        <span class="who"><strong>${esc(roleName(k))}</strong><span>${esc(modelName(r.model))}</span></span>
        <span class="what"><span class="st absent">${esc(tr("member.absent"))}</span><span class="doing">${esc(tr(r.on_demand ? "strips.onDemand" : "strips.core"))}${canAct ? esc(tr("strips.willSpawn")) : ""}</span></span></button>`;
    }).join("") : "");
}
// A member's current task: in progress > blocked > awaiting your review > to do > most recently done
function currentTask(t) {
  const order = ["in_progress", "blocked", "review", "todo", "done"];
  return tasksOf(t.id).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || (a.status === "done" ? b.id.localeCompare(a.id, undefined, { numeric: true }) : 0))[0];
}
const taskLine = (k) => `${k.id} ${k.title} · ${k.status === "review" ? tr("task.awaitYou") : L.TASK_STATUS[k.status] || k.status}`;
function stripLine(t) {
  if (t.status === "paused" && t.reason === "role_disabled") return tr("member.pausedRole");
  if (["running", "waiting"].includes(t.status) && t.doing) return tPlat(t.doing);
  const k = currentTask(t);
  return k ? taskLine(k) : tPlat(t.doing) || tr("task.waiting");
}
function modelName(m) { return String(m || "").replace("claude-", "").replace(/-(\d)-(\d)$/, " $1.$2").replace(/^./, (c) => c.toUpperCase()); }

function renderView() {
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === view)));
  for (const v of ["results", "reqs", "flow", "time", "board", "shots", "memory"]) $("#view-" + v).hidden = v !== view;
  const nd = S.results.filter((r) => r.deliver).length;
  $("#results-tab").textContent = nd ? tr("tab.resultsN", { n: nd }) : tr("tab.results");
  if (view === "results") renderResults(); else if (view === "reqs") renderReqs(); else if (view === "flow") renderFlow(); else if (view === "time") renderTimeline(); else if (view === "board") renderBoard();
  else if (view === "shots") renderShots(); else renderMemory();
}
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => { view = b.dataset.view; renderView(); }));
function extIds() { return Object.keys(S.ext); }

/* ------------------------------------------------------------ Results: a summary for every round of work each member completes */
const trigText = (r) => r.trigger === "user" ? (r.kind === "task" ? tr("trig.yourTask") : tr("trig.yourMsg")) : r.trigger ? tr("trig.from", { who: label(r.trigger), kind: L.KIND[r.kind] || L.KIND.message }) : "";
function resultCard(r, withWho) {
  return `<article class="result${r.error ? " bad" : ""}${r.deliver ? "" : " step"}" data-ri="${r.idx}">
    <header>${withWho ? `<button type="button" class="linkish" data-open="${esc(r.tid)}" data-tab="results">${esc(label(r.tid))}</button>` : ""}
      <span class="num muted">${hhmm(r.ts)}</span><span class="muted">${esc(trigText(r))}</span>
      ${r.tasks.map((k) => `<span class="chip ${S.tasks[k]?.status || ""}" title="${esc(S.tasks[k]?.title || "")}">${esc(k)} ${esc(L.TASK_STATUS[S.tasks[k]?.status] || "")}</span>`).join("")}
      <button type="button" class="copy" data-copy="${r.idx}" aria-label="${esc(tr("copy.aria"))}">${esc(tr("copy.btn"))}</button></header>
    ${mdBlock(r.text, "r" + r.idx)}
    ${r.tasks.filter((k) => S.tasks[k]?.status === "review").map((k) => reviewCtl(k)).join("")}</article>`;
}
let resultsKey = "", resFilter = "deliver";
// "Deliverables only / All" filter, shared by the Results tab and the member panel
function resBar(all, nd) {
  if (all === nd) return "";
  return `<div class="seg res-bar" role="group" aria-label="${esc(tr("res.filter"))}">
    <button type="button" data-rf="deliver" aria-pressed="${resFilter === "deliver"}">${esc(tr("res.deliver", { n: nd }))}</button>
    <button type="button" data-rf="all" aria-pressed="${resFilter === "all"}">${esc(tr("res.all", { n: all }))}</button></div>`;
}
function renderResults() {
  const key = [S.results.length, resFilter, S.output.length, Object.values(S.tasks).map((k) => k.status).join()].join("|");
  if (key === resultsKey && $("#view-results").innerHTML) return;
  resultsKey = key;
  const nd = S.results.filter((r) => r.deliver).length;
  const list = S.results.filter((r) => resFilter === "all" || r.deliver).reverse();
  $("#view-results").innerHTML = resBar(S.results.length, nd)
    + (S.output ? `<article class="result final"><header><strong>${esc(tr("res.final"))}</strong>
        <button type="button" class="copy" data-copy="output" aria-label="${esc(tr("res.finalCopy"))}">${esc(tr("copy.btn"))}</button></header>${mdBlock(S.output, "output", "tall")}</article>` : "")
    + (list.length ? list.map((r) => resultCard(r, true)).join("")
      : `<p class="empty">${esc(S.results.length ? tr("res.onlySteps") : tr("res.empty"))}</p>`);
  fitClamps();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-rf]"); if (!b || !S) return;
  resFilter = b.dataset.rf; resultsKey = ""; renderResults(); if (AP.open && AP.tab === "results") { AP.body = ""; renderPanel(); }
});

/* ------------------------------------------------------------ Markdown blocks: collapsed by default, "Show all" only when they overflow; expanded state survives re-renders */
const OPEN = new Set();
function mdBlock(text, key, cls = "") {
  const open = OPEN.has(key);
  return `<div class="md clamp ${cls}${open ? " open" : ""}" data-clamp="${esc(key)}">${MD.render(text)}</div>
    <button type="button" class="more" data-more="${esc(key)}" aria-expanded="${open}" hidden>${esc(open ? tr("md.less") : tr("md.more"))}</button>`;
}
function fitClamps() {
  requestAnimationFrame(() => document.querySelectorAll("[data-clamp]").forEach((el) => {
    const btn = el.nextElementSibling; if (!btn?.matches("[data-more]")) return;
    btn.hidden = !(el.classList.contains("open") || el.scrollHeight > el.clientHeight + 4);
    el.classList.toggle("cut", !btn.hidden && !el.classList.contains("open"));
  }));
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-more]"); if (!b) return;
  const el = b.previousElementSibling, key = b.dataset.more, open = !el.classList.contains("open");
  open ? OPEN.add(key) : OPEN.delete(key);
  el.classList.toggle("open", open); el.classList.toggle("cut", !open);
  b.textContent = open ? tr("md.less") : tr("md.more"); b.setAttribute("aria-expanded", String(open));
});

/* ------------------------------------------------------------ Review: tasks awaiting you can be accepted or sent back */
function reviewCtl(key) {
  if (!S.live || S.status === "stopped") return "";
  return `<div class="review-ctl"><span class="muted">${esc(tr("review.awaits", { key }))}</span>
    <button type="button" class="small primary" data-accept="${esc(key)}">${esc(tr("review.accept"))}</button>
    <button type="button" class="small" data-reject="${esc(key)}">${esc(tr("review.reject"))}</button></div>`;
}
document.addEventListener("click", async (e) => {
  const a = e.target.closest("[data-accept]"); if (!a || !S) return;
  a.disabled = true;
  try { await api(`/api/runs/${S.runId}/tasks/${a.dataset.accept}`, { accept: true }); showToast(tr("review.accepted", { key: a.dataset.accept })); }
  catch (err) { a.disabled = false; alert(err.message); }
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-reject]"); if (!b || !S) return;
  const k = S.tasks[b.dataset.reject], dlg = $("#reject-dlg");
  dlg.dataset.key = k.id;
  $("#reject-title").textContent = tr("review.title", { id: k.id, title: k.title });
  $("#reject-to").textContent = tr("review.to", { who: k.owner ? label(k.owner) : roleName("architect") });
  $("#reject-error").textContent = ""; dlg.querySelector("textarea").value = "";
  dlg.showModal();
});
$("#reject-dlg").addEventListener("submit", async (e) => {
  const dlg = $("#reject-dlg");
  if (e.submitter?.value !== "send") return;
  e.preventDefault();
  const note = dlg.querySelector("textarea").value.trim();
  if (!note) { $("#reject-error").textContent = tr("review.need"); return; }
  try { await api(`/api/runs/${S.runId}/tasks/${dlg.dataset.key}`, { accept: false, note }); dlg.close(); showToast(tr("review.rejected", { key: dlg.dataset.key })); }
  catch (err) { $("#reject-error").textContent = err.message; }
});
document.addEventListener("click", async (e) => {
  const c = e.target.closest("[data-copy]"); if (!c || !S) return;
  const text = c.dataset.copy === "output" ? S.output : S.results[Number(c.dataset.copy)]?.text; if (!text) return;
  try { await navigator.clipboard.writeText(text); c.textContent = tr("copy.done"); setTimeout(() => (c.textContent = tr("copy.btn")), 1500); } catch { c.textContent = tr("copy.fail"); }
});

/* ------------------------------------------------------------ Command bar: send a task or message directly to a member */
let cmdKind = "task", cmdKey = "", cmdSel = null;
function renderCmd() {
  const form = $("#cmd"), can = S.live && S.status !== "stopped";
  form.hidden = !can; if (!can) return;
  const absent = Object.keys(meta.roles).filter((k) => meta.roles[k].enabled !== false && !S.order.some((id) => th(id).role === k));
  const key = S.order.map((id) => id + th(id).status).join() + "|" + absent.join();
  const sel = $("#cmd-to");
  if (key !== cmdKey) {
    cmdKey = key; const cur = sel.value;
    sel.innerHTML = `<optgroup label="${esc(tr("cmd.members"))}">${S.order.map((id) => `<option value="${esc(id)}">${esc(tr("cmd.opt", { name: label(id), status: L.STATUS[th(id).status] || "" }))}</option>`).join("")}</optgroup>`
      + (absent.length ? `<optgroup label="${esc(tr("cmd.absent"))}">${absent.map((k) => `<option value="role:${esc(k)}">${esc(roleName(k))}</option>`).join("")}</optgroup>` : "");
    if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
  }
  if (cmdSel !== S.sel && S.sel) { cmdSel = S.sel; if ([...sel.options].some((o) => o.value === S.sel)) sel.value = S.sel; }
  syncCmd();
}
function syncCmd() {
  const to = $("#cmd-to").value, ghost = to.startsWith("role:");
  if (ghost && cmdKind === "msg") cmdKind = "task";
  document.querySelectorAll("#cmd [data-kind]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.kind === cmdKind));
    b.disabled = b.dataset.kind === "msg" && ghost;
  });
  const name = ghost ? roleName(to.slice(5)) : label(to);
  $("#cmd-text").placeholder = cmdKind === "task" ? tr("cmd.taskPh", { name }) : tr("cmd.msgPh", { name });
  $("#cmd-go").textContent = cmdKind === "task" ? tr("cmd.goTask") : tr("cmd.send");
}
$("#cmd-to").addEventListener("change", () => { const v = $("#cmd-to").value; if (!v.startsWith("role:") && th(v)) { S.sel = v; cmdSel = v; renderStrips(); renderView(); graphSync(); } syncCmd(); });
document.querySelectorAll("#cmd [data-kind]").forEach((b) => b.addEventListener("click", () => { cmdKind = b.dataset.kind; syncCmd(); $("#cmd-text").focus(); }));
$("#cmd-text").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#cmd").requestSubmit(); } });
$("#cmd-text").addEventListener("input", (e) => { e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, 160) + "px"; });
$("#cmd").addEventListener("submit", async (e) => {
  e.preventDefault();
  const to = $("#cmd-to").value, text = $("#cmd-text").value.trim(), note = $("#cmd-note");
  if (!text) { $("#cmd-text").focus(); return; }
  $("#cmd-go").disabled = true; note.className = "cmd-note muted"; note.textContent = "";
  try {
    if (cmdKind === "msg") {
      await api(`/api/runs/${S.runId}/threads/${encodeURIComponent(to)}/message`, { text });
      note.textContent = tr("cmd.sent", { who: label(to) });
    } else {
      const { title, detail } = splitTask(text);
      const r = await api(`/api/runs/${S.runId}/dispatch`, { target: to.startsWith("role:") ? to.slice(5) : to, title, detail });
      const toName = to.startsWith("role:") ? roleName(to.slice(5)) : label(to);
      if (r.requirement_id) note.textContent = tr("eval.sentToAnalyst", { name: toName });   // Goes through review: the task isn't created yet; it goes to the Requirements Analyst first
      else note.textContent = tr("cmd.assigned", { task: r.task_id, who: r.thread_id && label(r.thread_id) !== r.thread_id ? label(r.thread_id) : r.thread_id ? tr("cmd.newMember") : toName });
      if (r.thread_id) { S.sel = r.thread_id; cmdSel = null; }
    }
    $("#cmd-text").value = ""; $("#cmd-text").style.height = "";
    if (document.body.classList.contains("cmd-open")) setTimeout(() => cmdSheet(false), 900);   // On phones, collapse after sending, leaving the note visible briefly
  } catch (err) { note.className = "cmd-note error"; note.textContent = err.message; }
  finally { $("#cmd-go").disabled = false; }
});

/* ------------------------------------------------------------ Completion toasts */
let toastBuf = [], toastTimer = 0;
function toast(r) { toastBuf.push({ ...r, runId: S.runId }); clearTimeout(toastTimer); toastTimer = setTimeout(flushToasts, 1200); }
function flushToasts() {
  if (!S) { toastBuf = []; return; }
  const list = toastBuf.splice(0).filter((r) => r.runId === S.runId);   // Switched to another run: don't pop the old run's completion toasts
  if (!list.length) return;
  if (list.length === 1) {
    const r = list[0];
    showToast(r.error ? tr("toast.problem", { who: label(r.tid) }) : r.tasks.length ? tr("toast.doneTasks", { who: label(r.tid), tasks: r.tasks.join(L.sep) }) : tr("toast.doneRound", { who: label(r.tid) }),
      `<button type="button" class="small" data-open="${esc(r.tid)}" data-tab="results" data-ri="${r.idx}">${esc(tr("toast.view"))}</button>`, r.error);
  } else {
    const who = [...new Set(list.map((r) => label(r.tid)))];
    showToast(tr("toast.many", { who: who.join(L.sep) }), { label: tr("toast.viewResults"), onClick: () => { view = "results"; renderView(); $(".views").scrollIntoView({ behavior: "smooth", block: "start" }); } }, list.some((r) => r.error));
  }
}
// action: { label, onClick }; built with DOM APIs, never takes HTML
function showToast(text, action = null, bad = false, ttl = 6000) {
  const box = $("#toasts"), el = document.createElement("div");
  el.className = "toast" + (bad ? " bad" : "");
  const close = () => el.remove();
  const st = document.createElement("strong"); st.className = "grow"; st.textContent = text; el.append(st);
  if (action?.label) { const ab = document.createElement("button"); ab.type = "button"; ab.className = "small"; ab.textContent = action.label; ab.addEventListener("click", () => { action.onClick?.(); close(); }); el.append(ab); }
  const x = document.createElement("button"); x.type = "button"; x.className = "small ghost-x"; x.setAttribute("aria-label", tr("toast.close")); x.textContent = "×"; x.addEventListener("click", close); el.append(x);
  box.replaceChildren(el);
  setTimeout(close, ttl);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-goto]"); if (!b || !S) return;
  view = b.dataset.goto; renderView(); $(".views").scrollIntoView({ behavior: "smooth", block: "start" });
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-open]"); if (!b || !S) return;
  openPanel(b.dataset.open, b.dataset.tab || undefined);
  // When pointing at a specific result: expand it, scroll to it, flash it
  if (b.dataset.ri) requestAnimationFrame(() => {
    const card = document.querySelector(`#ap-results [data-ri="${b.dataset.ri}"]`); if (!card) return;
    const key = "r" + b.dataset.ri; OPEN.add(key);
    const md = card.querySelector("[data-clamp]"); md?.classList.add("open"); md?.classList.remove("cut");
    const more = card.querySelector("[data-more]"); if (more) { more.hidden = false; more.textContent = tr("md.less"); }
    card.scrollIntoView({ block: "nearest" }); card.classList.add("hl"); setTimeout(() => card.classList.remove("hl"), 1600);
  });
});

/* ------------------------------------------------------------ Context menu (graph nodes, member strips) */
function openMenu(id, x, y) {
  calloutOff = true; KG.hideCallout();
  if (!S) return;
  const ghost = id.startsWith("role:"), t = th(id), canAct = S.live && S.status !== "stopped";
  if (!ghost && !t) return;
  const items = ghost ? [
    ["task", tr("menu.assignGhost", { name: roleName(id.slice(5)) }), canAct], ["settings", tr("menu.roleSettings"), true],
  ] : [
    ["task", tr("menu.assign"), canAct], ["msg", tr("menu.msg"), canAct], ["results", tr("menu.results") + (t.last ? "" : tr("menu.noResults")), true], ["console", tr("menu.console"), true],
    ["tasks", tr("menu.tasks"), true], ["focus", tr("menu.focus"), true],
    t.status === "paused" ? ["resume", tr("menu.resume"), canAct] : ["pause", tr("menu.pause"), canAct && ["running", "waiting"].includes(t.status)],
    ["settings", tr("menu.settings"), true], ["improve", tr("menu.improve"), canAct],
  ];
  const m = $("#ctxmenu");
  m.innerHTML = `<p class="ctx-title">${esc(ghost ? tr("menu.ghostTitle", { name: roleName(id.slice(5)) }) : label(id))}</p>` +
    items.map(([k, text, on]) => `<button type="button" role="menuitem" data-act="${k}" ${on ? "" : "disabled"}>${esc(text)}</button>`).join("");
  m.dataset.id = id; m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + "px"; m.style.top = Math.min(y, innerHeight - r.height - 8) + "px";
  m.querySelector("button:not([disabled])")?.focus();
}
function closeMenu() { $("#ctxmenu").hidden = true; calloutOff = false; }
$("#ctxmenu").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const id = $("#ctxmenu").dataset.id, act = b.dataset.act; closeMenu();
  if (act === "task") openPanel(id, "tasks", "assign");
  else if (act === "msg") openPanel(id, "activity", "message");
  else if (act === "focus") { S.sel = id; renderStrips(); graphFocus(id); }
  else if (act === "resume" && meta.roles[th(id)?.role]?.enabled === false) showToast(tr("err.resumeDisabled"), "", true);
  else if (act === "pause" || act === "resume") api(`/api/runs/${S.runId}/threads/${id}/${act === "pause" ? "interrupt" : "resume"}`, {}).catch((err) => alert(err.message));
  else if (act === "improve") openPanel(id, "improve", "refine");
  else openPanel(id, act);
});
$("#ctxmenu").addEventListener("keydown", (e) => {
  const items = [...$("#ctxmenu").querySelectorAll("button:not([disabled])")], i = items.indexOf(document.activeElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus(); }
  if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeMenu(); }
});
document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#ctxmenu")) closeMenu(); }, true);
window.addEventListener("scroll", closeMenu, true);
// Keyboard focus on a member strip: show the same callout on the graph and announce it; hide on blur
document.addEventListener("focusin", (e) => {
  const b = e.target.closest?.(".strip[data-tid]");
  if (b && S && e.target.matches?.(":focus-visible")) showHover(b.dataset.tid, true);
});
document.addEventListener("focusout", (e) => { if (e.target.closest?.(".strip[data-tid]")) showHover(null); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") KG.hideCallout(); });
document.addEventListener("contextmenu", (e) => {
  const b = e.target.closest(".strip[data-tid]"); if (!b || !S) return;
  e.preventDefault(); openMenu(b.dataset.tid, e.clientX, e.clientY);
});
document.addEventListener("keydown", (e) => {   // Keyboard: Menu key or Shift+F10 on a member strip
  const b = e.target.closest?.(".strip[data-tid]");
  if (!b || !(e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) return;
  e.preventDefault(); const r = b.getBoundingClientRect(); openMenu(b.dataset.tid, r.left + 24, r.bottom - 6);
});

function renderFlow() {
  const sel = S.sel, rel = S.messages.filter((m) => m.from === sel || m.to === sel).slice(-40).reverse();
  $("#log-title").textContent = tr("flow.title", { who: label(sel) });
  $("#log").innerHTML = rel.length ? rel.map((m) => `<div class="msg ${esc(m.kind)}"><span class="head">${hhmm(m.ts)}${L.gap}${esc(tr("flow.head", { from: "\u0001", to: "\u0002" })).replace("\u0001", `<b>${esc(label(m.from))}</b>`).replace("\u0002", `<b>${esc(label(m.to))}</b>`)}${esc(m.kind === "report" ? tr("flow.report") : m.kind === "task" ? tr("flow.task") : m.kind === "xproject" ? tr("flow.x") : "")}</span>
      <div class="body">${mdBlock(m.text, "m" + S.messages.indexOf(m))}</div></div>`).join("") : `<p class="muted">${esc(tr("flow.empty"))}</p>`;
}

/* ------------------------------------------------------------ Swarm graph: members are glowing nodes, messages are sparks flying along edges */
const RING = { running: "#3DD6F5", waiting: "#F5B83D", idle: "#5B7BA6", paused: "#A8495A", error: "#FF5A6E", stopped: "#A8495A", done: "#5EF2A6" };
const SPARK = { task: "#C8F6FF", message: "#C8F6FF", user: "#C8F6FF", report: "#5EF2A6", review: "#5EF2A6", xproject: "#9A86FF" };
const HOT = { task: "#3DD6F5", report: "#5EF2A6", review: "#5EF2A6", xproject: "#9A86FF" };
// Reduced motion: follows the system setting; can also be turned on in the graph's "?" panel (saved locally)
let calm = matchMedia("(prefers-reduced-motion: reduce)").matches || localStorage.getItem("swarm.calm") === "1";
// Edges fade with time since the last message, so refresh periodically even without new events
setInterval(() => { if (S && gMode === "kg" && !document.hidden) graphSync(); }, 10000);
let G = null, gNodes = new Map(), gLinks = new Map(), gKey = "", sparks = [], gFitCount = 0, gObserver = null;

function graphInit() {
  const el = $("#graph"), sky = el.parentElement;
  el.addEventListener("contextmenu", (e) => e.preventDefault());
  G = new ForceGraph(el)
    .backgroundColor("rgba(0,0,0,0)")
    .width(el.clientWidth).height(el.clientHeight)
    .nodeCanvasObject(drawNode)
    .nodePointerAreaPaint((n, color, ctx) => { ctx.fillStyle = color; ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 6, 0, 2 * Math.PI); ctx.fill(); })
    .nodeLabel((n) => nodeTip(n))
    .linkCurvature((l) => l.curve)
    .linkColor((l) => l.hot ? "rgba(61,214,245,.85)" : l.count ? "rgba(110,150,205,.42)" : "rgba(110,150,205,.2)")
    .linkWidth((l) => l.hot ? 2.4 : l.count ? Math.min(0.8 + l.count * 0.3, 3.2) : 0.7)
    .linkLineDash((l) => (l.count ? null : [3, 4]))
    .linkDirectionalArrowLength((l) => (l.count ? 3.5 : 0)).linkDirectionalArrowRelPos(0.92)
    .linkDirectionalArrowColor((l) => (l.hot ? "rgba(61,214,245,.9)" : "rgba(110,150,205,.55)"))
    .linkDirectionalParticleWidth(4.5).linkDirectionalParticleSpeed(0.011)
    .linkDirectionalParticleColor((l) => l.spark || SPARK.message)
    .d3VelocityDecay(0.32).cooldownTicks(260)
    .autoPauseRedraw(false)
    .onNodeClick((n) => { if (n.kind === "thread" || n.kind === "ghost") openPanel(n.id); })
    .onNodeRightClick((n, ev) => { if (n.kind === "thread" || n.kind === "ghost") openMenu(n.id, ev.clientX, ev.clientY); })
    .onNodeHover((n) => { el.style.cursor = n && (n.kind === "thread" || n.kind === "ghost") ? "pointer" : ""; })
    .onEngineStop(() => { if (gFitCount !== gNodes.size) { gFitCount = gNodes.size; G.zoomToFit(500, 70); } });
  G.d3Force("charge").strength(-320);
  G.d3Force("link").distance((l) => (l.parentLink ? 95 : 130));
  let fitTimer = 0;
  gObserver = new ResizeObserver(() => {
    if (!G) return;
    G.width(el.clientWidth).height(el.clientHeight);
    clearTimeout(fitTimer); fitTimer = setTimeout(() => G && G.zoomToFit(300, el.clientWidth < 600 ? 36 : 70), 200);
  });
  gObserver.observe(el);
}
const HINT_2D = () => tr("graph.hint2d"), HINT_3D = () => tr("graph.hint3d");
let gMode = null, kgResize = null;   // null not started / loading / kg (Kineviz GL) / fg (force-graph fallback)
function graphDestroy() {
  KG.destroy(); gMode = null; kgResize?.disconnect(); kgResize = null; $("#dim-toggle").hidden = true;
  if (!G) return;
  gObserver?.disconnect(); G._destructor?.(); G = null;
  gNodes = new Map(); gLinks = new Map(); gKey = ""; sparks = []; gFitCount = 0; $("#graph").innerHTML = "";
}

function graphSync() {
  if (!S) return;
  if (gMode === null) {
    gMode = "loading";
    const runId = S.runId;
    KG.load().then((ok) => {
      if (!S || S.runId !== runId || gMode !== "loading") return;
      let mounted = false;
      if (ok) {
        try {
          mounted = KG.init($("#graph"), { calm, onNodeClick: (id) => (th(id) || isGhost(id)) && openPanel(id),
            onNodeHover: showHover, onNodeMenu: (id, ev) => (th(id) || isGhost(id)) && openMenu(id, ev?.clientX ?? 200, ev?.clientY ?? 200) });
        } catch (e) { console.warn(tr("graph.glFail"), e); }
      }
      gMode = mounted ? "kg" : "fg";
      // Graph size changed (window resize, panel opened, phone rotated): the wide/narrow layout may switch; refit the camera to everything
      if (mounted) {
        let t = 0;
        kgResize = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(() => { graphSync(); KG.fit(); }, 200); });
        kgResize.observe($("#graph"));
      }
      $("#dim-toggle").hidden = !mounted;
      $("#graph-hint-text").textContent = mounted ? HINT_2D() : tr("graph.hintFg");
      graphSync();
    });
    return;
  }
  if (gMode === "loading") return;
  if (gMode === "kg") { KG.sync(kgModel()); return; }
  if (typeof ForceGraph === "undefined") return;
  if (!G) graphInit();
  const ids = ["user", ...extIds(), ...S.order, ...ghostIds()];
  for (const id of [...gNodes.keys()]) if (!ids.includes(id)) gNodes.delete(id);
  for (const id of ids) {
    let n = gNodes.get(id);
    if (!n) {
      const t = th(id), parent = t?.parent && gNodes.get(t.parent);
      n = { id, kind: id === "user" ? "user" : isExt(id) ? "ext" : isGhost(id) ? "ghost" : "thread" };
      if (parent && parent.x !== undefined) { n.x = parent.x + (Math.random() - 0.5) * 40; n.y = parent.y + (Math.random() - 0.5) * 40; }
    
      gNodes.set(id, n);
    }
    const t = th(id);
    n.name = n.kind === "ext" ? extBare(id) : n.kind === "ghost" ? roleName(id.slice(5)) : label(id);
    n.status = t ? t.status : n.kind === "ext" ? "ext" : "user";
    n.r = t ? (t.role === "architect" ? 15 : 11) : n.kind === "ghost" ? 8 : 10;
    n.t = t;
  }
  // Same fixed org-chart positions as the Kineviz renderer
  const P = orgLayout($("#graph").clientWidth, $("#graph").clientHeight);
  for (const n of gNodes.values()) if (P[n.id]) { n.fx = P[n.id][0] * 110; n.fy = -P[n.id][1] * 110; }
  // Edges: directed (who sent to whom); two-way traffic is drawn as two arcs
  const counts = new Map();
  for (const m of S.messages) counts.set(m.from + ">" + m.to, (counts.get(m.from + ">" + m.to) || 0) + 1);
  for (const id of S.order) { const p = th(id).parent; if (p && !counts.has(p + ">" + id)) counts.set(p + ">" + id, 0); }
  const last = S.messages.length ? S.messages[S.messages.length - 1] : null;
  for (const [key, c] of counts) {
    const [a, b] = key.split(">");
    if (!gNodes.has(a) || !gNodes.has(b)) continue;
    let l = gLinks.get(key);
    if (!l) { l = { key, source: a, target: b }; gLinks.set(key, l); }
    l.count = c; l.parentLink = th(b)?.parent === a;
    l.curve = counts.has(b + ">" + a) ? 0.22 : 0;
    l.hot = !!last && key === last.from + ">" + last.to && S.status === "running";
  }
  const key = [...gNodes.keys()].join(",") + "|" + [...gLinks.keys()].join(",");
  if (key !== gKey) { gKey = key; G.graphData({ nodes: [...gNodes.values()], links: [...gLinks.values()] }); }
  if (!calm) for (const sp of sparks.splice(0)) { const l = gLinks.get(sp.key); if (l) { l.spark = SPARK[sp.kind] || SPARK.message; G.emitParticle(l); } }
  else sparks.length = 0;
  const host = $("#graph");
  host.setAttribute("aria-label", tr("graph.aria", { list: S.order.map((id) => tr("graph.nodeAria", { name: label(id), status: L.STATUS[th(id).status] || "" })).join(L.comma) }));
}

// Fixed layout: an org chart. Row 1 is you (linked projects to the right), row 2 the Architect, row 3 fixed slots for the 8 roles.
// Unjoined roles show a dim placeholder in their slot; multiple members of one role stack downward. On narrow screens the 8 slots use two rows.
// Positions depend only on roles, so members joining or leaving never move anyone else. Coordinates are graph-engine world coordinates, y up.
const SLOTS = ["analyst", "ux", "backend", "frontend", "qa", "reviewer", "security", "devops", "docs"];
// Fan layout: members sit on an arc below the Architect. No three points on an arc are collinear, so member-to-member edges are chords that never cross other nodes;
// in a straight row they would all overlap on one line. Narrow screens open the arc wider and shrink nodes a bit. Each role's slot is fixed; joining or leaving never moves others.
function orgLayout(w = 1000, h = 550) {
  const aspect = Math.max(0.5, Math.min(3, w / Math.max(h, 1))), narrow = w < 700 && aspect < 1.4;
  const pos = {};
  let roles = [...SLOTS, ...Object.keys(meta.roles || {}).filter((r) => r !== "architect" && !SLOTS.includes(r))];
  // Positions change only with the set of enabled roles: a disabled role (with no member present) takes no arc slot and isn't shown as unjoined
  roles = roles.filter((r) => S.order.some((id) => th(id).role === r) || (meta.roles?.[r] && meta.roles[r].enabled !== false));
  // When unjoined roles are hidden, lay out only the members present, leaving no gaps
  if (!ghostsOn()) { const here = roles.filter((r) => S.order.some((id) => th(id).role === r)); if (here.length) roles = here; }
  const leads = S.order.filter((id) => th(id).role === "architect");
  leads.forEach((id, i) => { pos[id] = [(i - (leads.length - 1) / 2) * 0.45, 0]; });
  pos.user = [-0.32, 0.62];   // Slightly left so the edge slopes down without covering the "You" label
  extIds().forEach((id, i) => { pos[id] = [0.4 + i * 0.45, 0.62]; });
  const stacks = {};
  for (const id of S.order) { const r = th(id).role; if (r !== "architect") (stacks[r] ||= []).push(id); }
  const n = roles.length;
  const span = (narrow ? 170 : 156) * Math.PI / 180;
  // Elliptical arc: stretched horizontally by the canvas aspect ratio, so wide screens don't leave big vertical gaps and tiny nodes
  const deep = 1 + 0.4 * Math.max(0, ...Object.values(stacks).map((l) => l.length - 1));   // Deeper outer ring when a role has several instances
  const RY = 0.95, H = 0.62 + RY * deep + 0.25;
  const RX = Math.max(narrow ? 0.85 : 1.1, Math.min(2.4, (aspect * H - 0.4) / (2 * Math.sin(span / 2))));
  const at = (a, r) => [r * RX * Math.sin(a), -r * RY * Math.cos(a)];
  // The arc is steepest at its ends where neighbours crowd together: leave extra room between the first and second
  const gaps = Array.from({ length: Math.max(0, n - 1) }, (_, i) => (i === 0 && n > 3 ? 1.8 : 1)), tot = gaps.reduce((x, y) => x + y, 0) || 1;
  let acc = 0;
  roles.forEach((role, i) => {
    if (i > 0) acc += gaps[i - 1];
    const a = -span / 2 + (n > 1 ? (acc * span) / tot : span / 2);
    const R = 1;
    pos["role:" + role] = at(a, R);
    // A role's second and third instances go further out at a slightly offset angle, so the Architect's edge doesn't pass through the first
    (stacks[role] || []).forEach((id, k) => { pos[id] = at(a + (k ? (k % 2 ? 1 : -1) * 0.07 : 0), R + k * 0.4); });
  });
  return pos;
}
const ICON = (id) => id === "user" ? "user" : isExt(id) ? "ext" : isGhost(id) ? id.slice(5) : th(id)?.role;

function kgModel() {
  const ghosts = ghostIds().map((id) => ({ id, ghost: true, kind: L.KG.ghost, name: "+" + roleName(id.slice(5)), state: "", status: "", size: 0.8, color: "#3E5A84", icon: ICON(id) }));
  const evWait = Object.values(S.reqs).some((r) => r.state === "awaiting_user" && !r.hidden);
  const youWait = Object.values(S.gates).some((g) => !g.done && g.mode === "user") || Object.keys(S.xreview || {}).length > 0 || evWait;
  const nodes = ["user", ...extIds(), ...S.order].map((id) => {
    const t = th(id), ext = isExt(id);
    return { id, icon: ICON(id), custom: !!t?.custom, kind: id === "user" ? L.KG.user : ext ? L.KG.ext : t.role === "architect" ? L.KG.lead : L.KG.member,
      name: ext ? extBare(id) : label(id),
      state: nodeState(id, t, youWait),
      status: t ? t.status : "", size: (t ? (t.role === "architect" ? 1.7 : 1.15) : ext ? 1.2 : 1) * (narrowGraph() ? 0.8 : 1),
      color: t ? RING[t.status] || RING.idle : ext ? "#9A86FF" : "#C9D6E8" };
  });
  // Three kinds of edges: org relations (who spawned whom, whom you lead directly) are dashed and never fade; message edges are solid and fade with time since the last message; cross-project edges are purple
  const now = Date.now() / 1000, edges = new Map();
  // Only one straight edge per node pair: traffic both ways is merged (the engine would bend a pair of opposite edges apart). Direction is taken from whichever appeared first
  const edge = (a, b) => { const key = a + ">" + b; let e = edges.get(key) || edges.get(b + ">" + a); if (!e) edges.set(key, e = { key, source: a, target: b, org: false, count: 0, last: 0, lastKind: "" }); return e; };
  for (const id of S.order) { const p = th(id).parent; if (p) edge(p, id).org = true; }
  // Show the team structure even with no tasks: the Architect reports to you; unjoined roles hang under the Architect (dimmer thin dashes, meaning they can be spawned)
  const lead = S.order.find((id) => th(id).role === "architect" && !th(id).parent);
  if (lead) edge("user", lead).org = true;
  for (const g of ghostIds()) edge(lead || "user", g).ghost = true;
  const open = new Map();   // Tasks handed out with no report back yet: the edge keeps a faint glow
  for (const m of S.messages) {
    const e = edge(m.from, m.to); e.count++; e.last = m.ts; e.lastKind = m.kind;
    if (m.kind === "task" || (m.from === "user" && m.kind !== "message")) open.set(m.from + ">" + m.to, true);
    if (m.kind === "report") open.delete(m.to + ">" + m.from);
  }
  const out = [];
  for (const e of edges.values()) {
    if (!gNodes0(e.source) || !gNodes0(e.target)) continue;
    const ext = isExt(e.source) || isExt(e.target), age = e.count ? now - e.last : Infinity;
    if (!showOrg && !(age < 600) && !ext) continue;   // "Team structure" off: keep only edges with messages in the last 10 minutes
    const peer = !e.org && !e.ghost && e.source !== "user" && e.target !== "user" && th(e.source)?.role !== "architect" && th(e.target)?.role !== "architect";
    if (peer && !ext && !(age < 600)) continue;   // Member-to-member edges are hidden after 10 minutes to avoid a screen full of crossing lines
    const live = S.status === "running" || S.status === "idle";
    const hot = live && age < 60, warm = age < 600;
    const color = ext ? (e.count ? "#7A68D8" : "#5E4FB0")
      : !e.count ? "#3A5680" : hot ? (HOT[e.lastKind] || HOT.task) : warm ? "#3A5F94" : "#2A4570";
    if (e.ghost) { out.push({ key: e.key, source: e.source, target: e.target, count: 0, dashed: true, width: 0.9, color: "#2C4468", glow: 0, kind: L.KG.spawnable }); continue; }
    out.push({ key: e.key, source: e.source, target: e.target, count: e.count, dashed: !e.count,
      width: !e.count ? 1 : !warm ? 1 : Math.min(1 + Math.log2(e.count), 3), color,
      glow: hot ? 0.5 : open.has(e.key) || open.has(e.target + ">" + e.source) ? 0.4 : 0, kind: e.count ? L.KG.message : L.KG.spawned });
  }
  const pendingGates = Object.values(S.gates).filter((g) => !g.done).map((g) => g.tid);
  const mine = Object.values(S.gates).some((g) => !g.done && g.mode === "user");
  const sp = sparks.splice(0).map((x) => ({ key: x.key, from: x.key.split(">")[0], to: x.key.split(">")[1], kind: x.kind }));
  return { nodes: nodes.concat(ghosts), edges: out, events: sp, gates: pendingGates, pos: orgLayout($("#graph").clientWidth, $("#graph").clientHeight),
    waitingOnYou: mine || Object.keys(S.xreview || {}).length > 0 || evWait,
    arch: S.order.find((id) => th(id).role === "architect" && !th(id).parent) || null,
    sel: AP.open ? AP.tid : null, fit: narrowGraph() ? 1.5 : 1.32 };   // Mark the selected member only while the panel is open
}
// Second line under a graph node's name: what it's doing. ● running, ◌ waiting (matching the orbit and pulse effects)
function nodeState(id, t, youWait) {
  if (id === "user") return youWait ? "◌ " + tr("kg.waitYou") : "";
  if (!t) return "";
  const cut = (x) => { x = (x || "").replace(/\s+/g, " ").trim(); return x.length > 16 ? x.slice(0, 15) + "…" : x; };
  const doing = cut(typeof tPlat === "function" ? tPlat(t.doing || "") : t.doing);
  if (t.status === "running") return "● " + (doing || L.STATUS.running);
  if (t.status === "waiting") return "◌ " + (doing || L.STATUS.waiting);
  return L.STATUS[t.status] || t.status || "";
}
const gNodes0 = (id) => id === "user" || isExt(id) || isGhost(id) || !!th(id);

function shapePath(ctx, n) {
  ctx.beginPath();
  if (n.kind === "user") { for (let i = 0; i < 6; i++) { const a = Math.PI / 6 + (i * Math.PI) / 3; ctx.lineTo(n.x + n.r * Math.cos(a), n.y + n.r * Math.sin(a)); } ctx.closePath(); }
  else if (n.kind === "ext") { ctx.moveTo(n.x, n.y - n.r * 1.2); ctx.lineTo(n.x + n.r * 1.2, n.y); ctx.lineTo(n.x, n.y + n.r * 1.2); ctx.lineTo(n.x - n.r * 1.2, n.y); ctx.closePath(); }
  else ctx.arc(n.x, n.y, n.r, 0, 2 * Math.PI);
}
function drawNode(n, ctx, scale) {
  if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
  const color = n.kind === "ext" ? "#9A86FF" : n.kind === "user" ? "#C9D6E8" : n.kind === "ghost" ? GHOST : RING[n.status] || RING.idle;
  const running = n.status === "running", now = performance.now();
  ctx.save();
  // Halo
  if (n.kind === "thread" && n.status !== "idle") {
    const pulse = running && !calm ? 0.5 + 0.5 * Math.sin(now / 420) : 0.4;
    const g = ctx.createRadialGradient(n.x, n.y, n.r * 0.6, n.x, n.y, n.r * 2.6);
    g.addColorStop(0, color + Math.round(40 + pulse * 50).toString(16).padStart(2, "0")); g.addColorStop(1, color + "00");
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 2.6, 0, 2 * Math.PI); ctx.fill();
  }
  // Body
  shapePath(ctx, n);
  { const g = ctx.createRadialGradient(n.x, n.y, n.r * 0.2, n.x, n.y, n.r); const k = n.kind === "ghost" ? 0.5 : 1;
    g.addColorStop(0, color + Math.round(26 * k).toString(16).padStart(2, "0")); g.addColorStop(1, color + Math.round(82 * k).toString(16).padStart(2, "0"));
    ctx.fillStyle = n.kind === "ext" ? "#171436" : "#0B1A30"; ctx.fill(); ctx.fillStyle = g; ctx.fill(); }   // Simplified glass disc: clear centre, denser rim
  ctx.lineWidth = n.kind === "thread" ? 2 : 1.4; ctx.strokeStyle = color;
  ctx.setLineDash(n.status === "waiting" || n.kind === "ext" || n.kind === "ghost" ? [3, 2.5] : []);
  ctx.shadowColor = color; ctx.shadowBlur = running ? 14 : 6; ctx.stroke();
  ctx.shadowBlur = 0; ctx.setLineDash([]);
  // Running: rotating arc around the outside
  if (running) {
    const a = calm ? 0 : now / 520;
    ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 4.5, a, a + Math.PI * 0.7); ctx.lineWidth = 1.6; ctx.strokeStyle = color; ctx.stroke();
    ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 4.5, a + Math.PI, a + Math.PI * 1.35); ctx.stroke();
  }
  if (n.t?.custom) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 2.5, 0, 2 * Math.PI); ctx.lineWidth = 0.8; ctx.strokeStyle = color; ctx.stroke(); }   // Custom role: double outer ring
  if (n.kind !== "ghost") { ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 0.85, Math.PI * 1.1, Math.PI * 1.45); ctx.lineWidth = n.r * 0.08; ctx.strokeStyle = "rgba(255,255,255,.5)"; ctx.stroke(); }   // Top-left highlight arc
  // Selected
  if (S && S.sel === n.id) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 9, 0, 2 * Math.PI); ctx.lineWidth = 1; ctx.strokeStyle = "rgba(228,238,250,.7)"; ctx.setLineDash([2, 3]); ctx.stroke(); ctx.setLineDash([]); }
  // Glyph: the first character of the name
  ctx.fillStyle = color; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.font = `600 ${n.r * 0.95}px "PingFang SC", sans-serif`;
  ctx.fillText(n.kind === "user" ? tr("you").slice(0, 1) : n.kind === "ext" ? "◇" : n.name.slice(0, 1), n.x, n.y + 0.5);
  // Label: stays readable at any zoom
  const fs = Math.max(11 / scale, 3.2);
  ctx.font = `500 ${fs}px "PingFang SC", sans-serif`; ctx.textBaseline = "top";
  ctx.fillStyle = n.kind === "ext" ? "#C7BCFF" : "#E4EEFA";
  ctx.fillText(n.name, n.x, n.y + n.r + (running ? 8 : 5));
  if (n.t && scale > 1.1) {
    ctx.font = `${fs * 0.85}px "PingFang SC", sans-serif`; ctx.fillStyle = color;
    ctx.fillText(L.STATUS[n.status] || n.status, n.x, n.y + n.r + (running ? 8 : 5) + fs * 1.25);
  }
  ctx.restore();
}
function nodeTip(n) {
  if (n.kind === "user") return `<b>${esc(tr("you"))}</b><br>${esc(tr("graph.youTip"))}`;
  if (n.kind === "ext") return `<b>${esc(tr("ext.name", { name: n.name }))}</b><br>${esc(tr("graph.extTip"))}`;
  if (n.kind === "ghost") return `<b>${esc(n.name)}</b>${L.gap}${esc(tr("graph.notJoined"))}<br>${esc(roleDesc(n.id.slice(5)))}<br>${esc(tr("graph.clickAssignShort"))}`;
  const t = n.t;
  return `<b>${esc(label(t.id))}</b>${t.custom ? `${L.gap}<i>${esc(tr("kg.custom"))}</i>` : ""}${L.gap}<span style="color:${RING[t.status] || RING.idle}">${esc(L.STATUS[t.status] || t.status)}</span><br>${esc(modelName(t.model))}${L.gap}${money(t.cost)}${L.gap}${esc(tr("strips.msgs", { n: t.sent }))}<br><span style="opacity:.8">${esc(String(tPlat(t.doing) || "—").slice(0, 80))}</span>`;
}
// On phones: run id and working directory fold into "Run info"; the command bar collapses into a bottom button that opens a bottom sheet
$("#run-info").addEventListener("click", (e) => {
  const open = document.body.classList.toggle("info-open"); e.currentTarget.setAttribute("aria-expanded", String(open));
});
function cmdSheet(open) {
  document.body.classList.toggle("cmd-open", open); $("#cmd-fab").setAttribute("aria-expanded", String(open));
  if (open) $("#cmd-text").focus(); else $("#cmd-fab").focus();
}
$("#cmd-fab").addEventListener("click", () => cmdSheet(true));
$("#cmd-close").addEventListener("click", () => cmdSheet(false));
$("#cmd").addEventListener("keydown", (e) => { if (e.key === "Escape" && document.body.classList.contains("cmd-open")) { e.stopPropagation(); cmdSheet(false); } });
let hoverT = 0, calloutOn = localStorage.getItem("swarm.callout") !== "0";
$("#g-callout").checked = calloutOn;
$("#g-callout").addEventListener("change", (e) => { calloutOn = e.target.checked; localStorage.setItem("swarm.callout", calloutOn ? "1" : "0"); if (!calloutOn) KG.hideCallout(); });
$("#g-calm").checked = calm; document.body.classList.toggle("calm", calm);
$("#g-calm").addEventListener("change", (e) => {
  calm = e.target.checked; localStorage.setItem("swarm.calm", calm ? "1" : "0"); document.body.classList.toggle("calm", calm);
  KG.setCalm(calm); graphSync();
});
// Screen reader announcements: only things that concern you (approval requests, reports to you); those within 3 seconds are merged into one
let liveBuf = [], liveTimer = 0;
function announce(text) {
  liveBuf.push(text);
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { $("#graph-live").textContent = liveBuf.join(L.semi); liveBuf = []; }, 3000);
}
$("#g-help").addEventListener("click", () => {
  const box = $("#graph-hint"), open = box.hidden;
  box.hidden = !open; $("#g-help").setAttribute("aria-expanded", String(open));
});
// Esc closes the help panel and returns focus to "?"
document.addEventListener("keydown", (e) => {
  const box = $("#graph-hint");
  if (e.key !== "Escape" || box.hidden || e.defaultPrevented || document.querySelector("dialog[open]")) return;
  if (!box.contains(document.activeElement) && document.activeElement !== $("#g-help") && !$(".sky").contains(document.activeElement)) return;
  box.hidden = true; $("#g-help").setAttribute("aria-expanded", "false"); $("#g-help").focus();
});
$("#dim-toggle").addEventListener("click", () => {
  const is3D = KG.toggle3D();
  if (is3D !== null) { $("#dim-toggle").textContent = is3D ? tr("graph.to2d") : tr("graph.to3d"); $("#graph-hint-text").textContent = is3D ? HINT_3D() : HINT_2D(); }
});
function selectThread(id) { openPanel(id); }
const GHOST = "#2A4062";   // Unjoined: one step darker than idle, with a "+" on the graph; a dashed box in the member list
let showGhosts = null, showOrg = true;   // null: automatic; narrow screens hide unjoined roles by default (they stay in the side list)
const narrowGraph = () => ($("#graph")?.clientWidth || 1000) < 700;
const ghostsOn = () => showGhosts ?? !narrowGraph();
const isGhost = (id) => String(id || "").startsWith("role:");
// list: for the member list on the right. It ignores the graph width and hides unjoined roles only when you turn them off manually
function ghostIds(list = false) {
  if (!list) $("#g-ghost")?.setAttribute("aria-pressed", String(ghostsOn()));
  if (!(list ? showGhosts !== false : ghostsOn()) || !meta.roles) return [];
  return Object.keys(meta.roles).filter((k) => meta.roles[k].enabled !== false && !S.order.some((id) => th(id).role === k)).map((k) => "role:" + k);
}
function graphFocus(id) {
  if (gMode === "kg") KG.focus(id);
  else if (G) { const n = gNodes.get(id); if (n && Number.isFinite(n.x)) { G.centerAt(n.x, n.y, 600); G.zoom(2.2, 600); } }
}
$("#g-fit").addEventListener("click", () => (gMode === "kg" ? KG.fit() : G?.zoomToFit(500, 60)));
$("#g-focus").addEventListener("click", () => S?.sel && graphFocus(S.sel));
$("#g-ghost").addEventListener("click", (e) => { showGhosts = !ghostsOn(); e.currentTarget.setAttribute("aria-pressed", String(showGhosts)); graphSync(); });
$("#g-org").addEventListener("click", (e) => { showOrg = !showOrg; e.currentTarget.setAttribute("aria-pressed", String(showOrg)); graphSync(); });
// Hover card: Kineviz only says which node is hovered, so position it at the mouse
let mouse = { x: 0, y: 0 };
$(".sky").addEventListener("mousemove", (e) => { const r = e.currentTarget.getBoundingClientRect(); mouse = { x: e.clientX - r.left, y: e.clientY - r.top }; });
$(".sky").addEventListener("mouseleave", () => showHover(null));
// Touch screens (no hover) get no hover callout; tap and long-press menus still work
const noHover = window.matchMedia?.("(hover: none)");
// Graph hover callout content: members with tasks show task id + title (latest 1-2, the rest as "and N more"); otherwise status and current activity
function calloutContent(id) {
  const narrow = narrowGraph();
  if (id === "user") { const w = S.status === "waiting_user" || Object.values(S.gates).some((g) => !g.done && g.mode === "user"); return { title: tr("you"), lines: [tr(w ? "callout.you" : "callout.youNone")], color: "#C9D6E8", narrow }; }
  if (isGhost(id)) { const k = id.slice(5); return { title: roleName(k), lines: [tr("callout.ghost"), tr("graph.clickAssign")], color: "#6F8DB8", narrow }; }
  const t = th(id);
  if (!t) return { title: label(id), lines: [tr("callout.ext")], color: "#9A86FF", narrow };
  const cur = tasksOf(t.id).filter((k) => k.status === "in_progress" || k.status === "review");
  const cut = (x, n) => (x.length > n ? x.slice(0, n - 1) + "…" : x);
  let lines;
  if (cur.length) {
    lines = cur.slice(-2).reverse().map((k) => cut(k.id + " " + k.title, narrow ? 22 : 30));
    if (cur.length > 2) lines.push(tr("callout.more", { n: cur.length - 2 }));
  } else lines = [cut((typeof tPlat === "function" ? tPlat(stripLine(t)) : stripLine(t)) || (L.STATUS[t.status] || t.status), 36)];
  lines.push(tr("callout.state", { st: L.STATUS[t.status] || t.status, cost: money(t.cost) }));
  return { title: label(t.id), lines, color: RING[t.status] || RING.idle, narrow };
}
let calloutOff = false;   // Hidden while a context menu is open, while dragging, or when a narrow-screen panel covers the graph
// Dimming other nodes and the hover callout share one debounce: show 90ms after enter, hide 150ms after leave, so sweeping the mouse doesn't flicker
function showHover(id, fromKey) {
  if (gMode === "kg") {
    $("#hovercard").hidden = true;
    clearTimeout(hoverT);
    if (fromKey && id && S && gNodes0(id)) { const c = calloutContent(id); $("#graph-live").textContent = [c.title, ...c.lines].join(L.semi); }   // Screen reader announcements ignore the toggle and the touch-screen restriction
    if (!id || !S || !calloutOn || noHover?.matches || calloutOff || !gNodes0(id)) { hoverT = setTimeout(() => KG.hideCallout(), id ? 0 : 150); return; }
    hoverT = setTimeout(() => {
      const c = calloutContent(id);
      if (!KG.callout(id, c)) return;
    }, fromKey ? 0 : 90);
    return;
  }
  const card = $("#hovercard");
  if (!id || !S || (!th(id) && !isGhost(id) && !isExt(id) && id !== "user")) { card.hidden = true; return; }
  const t = th(id);
  let html;
  if (isGhost(id)) { const r = meta.roles[id.slice(5)] || {}; html = `<strong>${esc(roleName(id.slice(5)) || r.name)}</strong><span class="muted">${esc(tr("graph.notJoined"))}</span><p>${esc(roleDesc(id.slice(5)))}</p><p class="hint-line">${esc(tr("graph.clickAssign"))}</p>`; }
  else if (!t) html = `<strong>${esc(label(id))}</strong><p>${esc(tr(id === "user" ? "graph.youTip" : "graph.extTip"))}</p>`;
  else {
    const cur = tasksOf(t.id).filter((k) => k.status === "in_progress" || k.status === "todo");
    html = `<strong>${esc(label(t.id))}</strong>${t.custom ? ` <span class="chip">${esc(tr("kg.custom"))}</span>` : ""}<span class="st ${t.status}">${esc(L.STATUS[t.status] || t.status)}</span>
      <p>${esc(stripLine(t)).slice(0, 120)}</p>
      ${cur.length ? `<p class="muted">${esc(tr("graph.tasks", { list: cur.map((k) => k.id + " " + k.title).join(L.semi) }))}</p>` : ""}
      <p class="muted num">${esc(modelName(t.model))}${L.gap}${money(t.cost)}${L.gap}${esc(tr("strips.msgs", { n: t.sent }))}</p><p class="hint-line">${esc(tr("graph.hoverHint"))}</p>`;
  }
  card.innerHTML = html; card.hidden = false;
  const sky = $(".sky"), w = card.offsetWidth, h = card.offsetHeight;
  card.style.left = Math.min(mouse.x + 16, sky.clientWidth - w - 8) + "px";
  card.style.top = Math.min(mouse.y + 16, sky.clientHeight - h - 8) + "px";
}

function renderTimeline() {
  const t0 = S.start || 0, t1 = Math.max(S.last || t0 + 1, t0 + 1);
  const x = (ts) => (2 + ((ts - t0) / (t1 - t0)) * 96).toFixed(2) + "%";
  const lanes = ["user", ...extIds(), ...S.order];
  $("#timeline").innerHTML = `<div class="tl-inner">${lanes.map((id) => `<div class="lane"><span class="name">${esc(label(id))}</span><div class="track">
      ${S.ticks.filter((k) => k.lane === id).map((k) => `<span class="tick ${k.kind}" style="left:${x(k.ts)}" title="${esc(hhmm(k.ts) + " " + k.title)}"></span>`).join("")}
      </div></div>`).join("")}
    <div class="tl-legend"><span><i class="tick message"></i>${esc(tr("tl.sent"))}</span><span><i class="tick report"></i>${esc(tr("tl.report"))}</span><span><i class="tick tool"></i>${esc(tr("tl.tool"))}</span>
      <span><i class="tick spawn"></i>${esc(tr("tl.spawn"))}</span><span><i class="tick bad"></i>${esc(tr("tl.bad"))}</span><span><i class="tick gate"></i>${esc(tr("tl.gate"))}</span></div>
    <p class="muted" style="margin-top:8px">${esc(tr("tl.range", { a: hhmm(t0), b: hhmm(t1) }))}</p></div>`;
}

function renderBoard() {
  const cols = ["todo", "in_progress", "review", "blocked", "done"].map((k) => [k, esc(L.TASK_STATUS[k])]);
  const tasks = Object.values(S.tasks);
  $("#view-board").innerHTML = tasks.length ? cols.map(([k, name]) => {
    const cards = tasks.filter((t) => t.status === k);
    return `<div><h3>${name}${L.gap}<span class="muted">${cards.length}</span></h3>${cards.map((c) => `<div class="card">${esc(c.title)}<span>${esc(c.id)}${L.gap}${c.owner ? `<button type="button" class="linkish" data-open="${esc(c.owner)}" data-tab="tasks">${esc(label(c.owner))}</button>` : esc(tr("board.unassigned"))}</span>${c.status === "review" ? reviewCtl(c.id) : ""}</div>`).join("")}</div>`;
  }).join("") : `<p class="empty">${esc(tr("board.empty"))}</p>`;
}

/* ------------------------------------------------------------ Requirements: what you asked for, the tasks it became, and where they stand */
// A request is the run goal, a requirement the analyst assessed (q1, q2 …), or a task you gave a member directly.
// Tasks name the requirement they serve (req) and the task they were split from (parent), so each request
// shows its tasks as a tree. Tasks no request reaches (for example ones from before this was recorded) go under "Other tasks".
function reqRoots() {
  const roots = [], tasks = Object.values(S.tasks);
  const goalAssessed = Object.values(S.reqs).some((r) => r.origin === "create_run");
  if (S.run?.goal && (!goalAssessed || tasks.some((k) => k.req === "goal"))) roots.push({ id: "goal", kind: "goal", title: S.run.goal, ts: S.run.ts || 0 });
  for (const r of Object.values(S.reqs)) roots.push({ id: r.rid, kind: "req", title: r.title, detail: r.detail, ts: r.ts, r });
  for (const k of tasks) if (!k.by && !k.req && !k.parent) roots.push({ id: k.id, kind: "task", title: k.title, ts: k.ts, task: k });
  return roots.sort((a, b) => b.ts - a.ts);
}
function reqTree(root, seen) {
  const kids = new Map();
  for (const k of Object.values(S.tasks)) if (k.parent && S.tasks[k.parent]) (kids.get(k.parent) || kids.set(k.parent, []).get(k.parent)).push(k);
  const top = root.kind === "task" ? [root.task] : Object.values(S.tasks).filter((k) => k.req === root.id && !(k.parent && S.tasks[k.parent]));
  const rows = [];
  const walk = (k, depth) => {
    if (seen.has(k.id)) return;
    seen.add(k.id); rows.push({ k, depth });
    for (const c of (kids.get(k.id) || []).sort((a, b) => a.ts - b.ts)) walk(c, depth + 1);
  };
  for (const k of top.sort((a, b) => a.ts - b.ts)) walk(k, 0);
  return rows;
}
// Overall status of a request: its assessment while that is open, otherwise the least finished of its tasks
function reqStatus(root, rows) {
  const r = root.r;
  if (r?.state === "assessing" || r?.state === "forwarding") return { cls: "in_progress", text: tr("req.st.assessing") };
  if (r?.state === "awaiting_user") return { cls: "review", text: tr("req.st.waitingYou") };
  if (r?.action === "cancel") return { cls: "", text: tr("req.st.cancelled") };
  if (!rows.length) return { cls: "", text: tr("req.st.noTasks") };
  // blocked > in review > under way (anything started or partly done) > not started > all done
  const has = (s) => rows.some(({ k }) => k.status === s);
  const st = has("blocked") ? "blocked" : has("review") ? "review" : has("in_progress") || (has("done") && has("todo")) ? "in_progress"
    : has("todo") ? "todo" : "done";
  return { cls: st, text: L.TASK_STATUS[st] || st };
}
function reqSource(root) {
  if (root.kind === "goal") return tr("req.src.goal");
  if (root.kind === "task") return tr("req.src.direct", { who: label(root.task.owner) });
  const r = root.r, to = tName(r.targetName || r.target, r.target);
  const src = { create_run: "req.src.goal", dispatch: "req.src.dispatch", project_dispatch: "req.src.dispatch", thread_task: "req.src.thread" }[r.origin] || "req.src.dispatch";
  return tr(src) + " · " + tr("req.to", { who: to });
}
const taskRow = ({ k, depth }) => `<li class="req-task" style="--depth:${depth}">
    <span class="chip ${esc(k.status)}">${esc(L.TASK_STATUS[k.status] || k.status)}</span>
    <span class="req-tid">${esc(k.id)}</span><span class="req-ttl">${esc(k.title)}</span>
    ${k.owner ? `<button type="button" class="linkish" data-open="${esc(k.owner)}" data-tab="tasks">${esc(label(k.owner))}</button>` : `<span class="muted">${esc(tr("board.unassigned"))}</span>`}</li>`;
let reqKey = "";
function renderReqs() {
  const key = S.runId + "|" + L.locale + "|" + JSON.stringify([Object.values(S.tasks).map((k) => [k.id, k.status, k.owner, k.req, k.parent]),
    Object.values(S.reqs).map((r) => [r.rid, r.revision, r.state, r.action, r.summary]), S.run?.goal]);
  if (key === reqKey) return;
  reqKey = key;
  const box = $("#view-reqs"), open = new Set([...box.querySelectorAll("details[open]")].map((d) => d.dataset.root));
  const seen = new Set();
  const cards = reqRoots().map((root) => {
    const rows = reqTree(root, seen), st = reqStatus(root, rows), done = rows.filter(({ k }) => k.status === "done").length;
    const r = root.r, note = r?.action === "override" ? tr("req.override") : r?.summary ? tr("req.analyst", { s: r.summary }) : "";
    return `<article class="req">
      <header><span class="chip ${esc(st.cls)}">${esc(st.text)}</span><strong>${esc(root.title)}</strong>
        <span class="muted req-meta">${esc(reqSource(root))} · ${esc(hhmm(root.ts))}</span></header>
      ${root.detail ? `<details data-root="${esc(root.id)}" ${open.has(root.id) ? "open" : ""}><summary>${esc(tr("req.detail"))}</summary><p class="req-detail">${esc(root.detail)}</p></details>` : ""}
      ${note ? `<p class="muted req-note">${esc(note)}</p>` : ""}
      ${rows.length ? `<div class="req-prog"><progress max="${rows.length}" value="${done}"></progress><span class="muted">${esc(tr("req.progress", { done, n: rows.length }))}</span></div>
        <ul class="req-tasks">${rows.map(taskRow).join("")}</ul>` : ""}</article>`;
  });
  const rest = Object.values(S.tasks).filter((k) => !seen.has(k.id)).sort((a, b) => a.ts - b.ts).map((k) => ({ k, depth: 0 }));
  if (rest.length) cards.push(`<article class="req other"><header><strong>${esc(tr("req.other"))}</strong></header>
      <p class="muted req-note">${esc(tr("req.otherSub"))}</p><ul class="req-tasks">${rest.map(taskRow).join("")}</ul></article>`);
  box.innerHTML = cards.length ? `<p class="muted">${esc(tr("req.intro"))}</p>${cards.join("")}` : `<p class="empty">${esc(tr("req.empty"))}</p>`;
}

function renderShots() {
  $("#view-shots").innerHTML = S.shots.length ? S.shots.slice().reverse().map((s) => `<figure>
      <a href="/api/runs/${encodeURIComponent(S.runId)}/screenshots/${s.tid}/${encodeURI(s.file)}" target="_blank" rel="noopener">
      <img loading="lazy" src="/api/runs/${encodeURIComponent(S.runId)}/screenshots/${s.tid}/${encodeURI(s.file)}" alt="${esc(tr("shots.alt", { who: label(s.tid), file: s.file }))}"></a>
      <figcaption>${esc(hhmm(s.ts))}${L.gap}${esc(label(s.tid))}${L.gap}${esc(s.file)}</figcaption></figure>`).join("") : `<p class="empty">${esc(tr("shots.empty"))}</p>`;
}

let memKey = "", memFile = null, memLoading = false;
function renderMemory() {
  const all = Object.values(S.memories), pending = all.filter((m) => !m.done), done = all.filter((m) => m.done);
  const key = S.runId + "|" + all.map((m) => m.id + (m.done ? "d" : "p")).join(",") + "|" + !!memFile;
  if (key === memKey) return;
  memKey = key;
  if (!memFile && S.live && !memLoading) {
    memLoading = true;
    api(`/api/runs/${encodeURIComponent(S.runId)}/memory`).then((m) => { memFile = m; memKey = ""; if (view === "memory") renderMemory(); })
      .catch(() => {}).finally(() => { memLoading = false; });
  }
  const scopeName = (m) => (m.scope === "project" ? tr("mem.project") : tr("mem.role", { role: roleName(m.role) }));
  const canAct = S.live && S.status !== "stopped";
  let html = `<p class="muted">${esc(tr("mem.intro"))}</p>`;
  html += pending.length ? pending.map((m) => `<form class="proposal" data-mem="${esc(m.id)}">
      <strong>${esc(tr("mem.proposes", { who: label(m.tid), scope: scopeName(m) }))}</strong>
      ${m.reason ? `<span class="muted">${esc(tr("mem.reason", { r: m.reason }))}</span>` : ""}
      <label class="muted" style="display:flex;flex-direction:column;gap:4px">${esc(tr("mem.content"))}<textarea name="content" rows="2">${esc(m.content)}</textarea></label>
      <div class="row"><button class="warn" type="submit" value="approve" ${canAct ? "" : "disabled"}>${esc(tr("mem.approve"))}</button>
        <button type="submit" value="reject" ${canAct ? "" : "disabled"}>${esc(tr("mem.decline"))}</button></div></form>`).join("")
    : `<p class="muted">${esc(tr("mem.none"))}</p>`;
  if (done.length) html += `<div><h3 style="margin-bottom:6px">${esc(tr("mem.handled"))}</h3><div class="done-list">${done.map((m) => `<div class="done-row">
      <span class="k ${m.approved ? "st done" : "st idle"}">${esc(tr(m.approved ? "mem.saved" : "mem.declined"))}</span><span>${esc(m.content)}${L.gap}<span class="muted">${esc(scopeName(m))}</span></span></div>`).join("")}</div></div>`;
  if (memFile) {
    const roleMem = Object.entries(memFile.roles).filter(([, v]) => v.trim());
    html += `<div><h3 style="margin-bottom:6px">${esc(tr("mem.active"))}</h3><p class="muted" style="margin-bottom:6px">${esc(tr("mem.path", { path: memFile.project_path }))}</p>
      <pre>${esc(memFile.project || tr("mem.empty"))}</pre></div>`;
    html += roleMem.map(([k, v]) => `<div><h3 style="margin-bottom:6px">${esc(tr("mem.roleOf", { role: roleName(k) }))}</h3><pre>${esc(v)}</pre></div>`).join("");
  }
  $("#view-memory").innerHTML = html;
  document.querySelectorAll("[data-mem]").forEach((f) => f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const approved = e.submitter?.value === "approve";
    await api(`/api/runs/${S.runId}/memory/${f.dataset.mem}`, { approved, content: f.content.value }).catch((err) => alert(err.message));
  }));
}

/* ------------------------------------------------------------ Member panel: tasks, activity, settings, improve */
// Tab names come from L.AP_TAB in the current language; for unjoined roles the Tasks tab is called Assign
const AP_TABS = [["tasks", "tasks"], ["results", "results"], ["activity", "activity"], ["console", "console"], ["settings", "settings"], ["improve", "improve"]];
// Opening a member without asking for a tab: a member that is working right now opens on its live Console
const entryTab = (t, fallback) => !t.ghost && t.status === "running" ? "console" : fallback;
const GHOST_TABS = [["tasks", "assign"], ["settings", "settings"], ["improve", "improve"]];
const AP = { open: false, tid: null, tab: "tasks", action: null, note: {}, shell: "", body: "", roles: {}, ver: {}, loading: {}, opts: null, returnTo: null };

function roleStale(key) { if (AP.roles[key]) { delete AP.roles[key]; if (AP.open) loadRole(key); } }
async function loadRole(key) {
  if (AP.loading[key]) return;
  AP.loading[key] = true;
  try {
    if (!AP.opts) AP.opts = await api("/api/roles").then((r) => ({ models: r.models, efforts: r.efforts, limits: r.limits || {} }));
    AP.roles[key] = await api(`/api/roles/${encodeURIComponent(key)}`);
    AP.ver[key] = (AP.ver[key] || 0) + 1;
    metaFromView(key, AP.roles[key]);
  } catch (err) { console.warn(err); } finally { AP.loading[key] = false; }
  if (AP.open && S) renderPanel();
}

// The panel's subject: a team member, or a role that hasn't joined yet (role:<role>)
function subject(id) {
  const t = th(id); if (t) return t;
  if (!isGhost(id)) return null;
  const k = id.slice(5), r = meta.roles[k];
  if (!r || S.order.some((x) => th(x).role === k)) return null;
  return { id, ghost: true, disabled: r.enabled === false, role: k, name: r.name, model: r.model, status: "absent", writePolicy: "", cost: 0, sent: 0, doing: "" };
}
function openPanel(id, tab, action) {
  KG.hideCallout();
  if (!S) return;
  const t = subject(id); if (!t) return;
  const fresh = !AP.open || AP.tid !== id;
  if (!AP.open) AP.returnTo = document.activeElement;
  if (AP.tid !== id) { AP.note = {}; if (!tab) AP.tab = t.ghost ? "tasks" : AP.tab; }
  if (tab) AP.tab = tab;
  else if (fresh) AP.tab = entryTab(t, AP.tab);
  if (!(t.ghost ? GHOST_TABS : AP_TABS).some(([k]) => k === AP.tab)) AP.tab = "tasks";
  AP.action = action || (t.ghost ? "assign" : null);
  if (!t.ghost) S.sel = id;
  AP.tid = id; AP.open = true; AP.shell = "";
  if (!AP.roles[t.role]) loadRole(t.role);
  const act = AP.action;   // renderPanel consumes AP.action and moves focus into the matching form
  renderStrips(); renderView(); renderCmd(); renderPanel(); graphSync();
  if (!act) $("#agent-panel").focus({ preventScroll: true });
}
function closePanel() {
  conStop();
  AP.open = false; AP.shell = ""; $("#agent-panel").hidden = true; document.body.classList.remove("panel-open");
  if (S) { renderStrips(); graphSync(); }   // Re-render before restoring focus: the old strip elements are gone after re-rendering
  const back = AP.returnTo?.isConnected ? AP.returnTo : document.querySelector(`.strip[data-tid="${S?.sel}"]`);
  back?.focus?.({ preventScroll: true });
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && AP.open && $("#ctxmenu").hidden && !e.target.closest("textarea,input,select")) closePanel(); });

function tasksOf(tid) { return Object.values(S.tasks).filter((k) => k.owner === tid); }
function propsFor(role) { return AP.roles[role]?.proposals || []; }

function renderPanel() {
  const el = $("#agent-panel");
  if (AP.open && S && isGhost(AP.tid) && !subject(AP.tid)) {   // The role was just spawned: the panel follows the new member
    const joined = S.order.map(th).find((x) => x.role === AP.tid.slice(5));
    if (joined) { AP.tid = joined.id; S.sel = joined.id; AP.shell = ""; }
  }
  const t = AP.open && S ? subject(AP.tid) : null;
  if (!t) { el.hidden = true; document.body.classList.remove("panel-open"); return; }
  const canAct = S.live && S.status !== "stopped", role = AP.roles[t.role], tabs = t.ghost ? GHOST_TABS : AP_TABS;
  el.hidden = false; document.body.classList.add("panel-open");
  el.style.setProperty("--ap", t.ghost ? GHOST : RING[t.status] || RING.idle);
  // Shell: rebuilt only when the subject or its actionable state changes
  const shell = `${t.id}|${canAct}`;
  if (AP.shell !== shell) {
    AP.shell = shell; AP.body = "";
    el.innerHTML = `<header class="ap-head">
        <div class="ap-who"><h2 id="ap-title"></h2><p class="muted" id="ap-sub"></p></div>
        <button type="button" class="ap-close" aria-label="${esc(tr("ap.close"))}">${esc(tr("ap.closeBtn"))}</button></header>
      <div class="ap-now" id="ap-now"></div>
      <div class="tabs ap-tabs" role="tablist" aria-label="${esc(tr("ap.tabsAria"))}">${tabs.map(([k, n]) => `<button type="button" role="tab" data-ap-tab="${k}" id="ap-tab-${k}">${esc(L.AP_TAB[n])}<span class="badge" data-badge="${k}"></span></button>`).join("")}</div>
      <div class="ap-body" id="ap-body" role="tabpanel"></div>`;
    el.querySelector(".ap-close").addEventListener("click", closePanel);
    el.querySelectorAll("[data-ap-tab]").forEach((b) => b.addEventListener("click", () => { AP.tab = b.dataset.apTab; AP.action = null; renderPanel(); }));
  }
  $("#ap-title").innerHTML = `${esc(t.ghost ? roleName(t.role) : label(t.id))}<span class="st ${t.status}">${esc(t.ghost ? tr("ap.notJoined") : L.STATUS[t.status] || t.status)}</span>`;
  if (t.ghost) {
    $("#ap-sub").innerHTML = `${esc(modelName(t.model))}${L.gap}${esc(tr(meta.roles[t.role]?.on_demand ? "strips.onDemand" : "strips.core"))}`;
    $("#ap-now").innerHTML = `<p class="wrap">${esc(roleDesc(t.role))}</p>`;
  } else {
    const lead = t.parent === "user" ? tr("ap.leadYou") : t.parent ? tr("ap.spawnedBy", { who: label(t.parent) }) : "";
    $("#ap-sub").innerHTML = `${esc(roleName(t.role))}${L.gap}${esc(modelName(t.model))}${L.gap}<span class="num">${money(t.cost)}</span>${t.writePolicy === "readonly" ? L.gap + esc(tr("ap.readonly")) : ""}${lead ? L.gap + esc(lead) : ""}`;
    const paused = t.status === "paused";
    const busy = ["running", "waiting"].includes(t.status) && t.doing, cur = currentTask(t);
    $("#ap-now").innerHTML = `<p><span class="muted">${esc(tr(busy ? "ap.doing" : "ap.current"))}</span>${L.gap}${esc(busy ? tPlat(t.doing) : cur ? taskLine(cur) : tr("task.waiting"))}</p>
      ${canAct && (paused || ["running", "waiting"].includes(t.status)) ? `<button type="button" class="${paused ? "" : "danger "}small" id="ap-pause">${esc(tr(paused ? "menu.resume" : "menu.pause"))}</button>` : ""}`;
    $("#ap-pause")?.addEventListener("click", () => paused && meta.roles[t.role]?.enabled === false ? showToast(tr("err.resumeDisabled"), "", true) : api(`/api/runs/${S.runId}/threads/${t.id}/${paused ? "resume" : "interrupt"}`, {}).catch((err) => alert(err.message)));
  }
  el.querySelectorAll("[data-ap-tab]").forEach((b) => { b.setAttribute("aria-selected", String(b.dataset.apTab === AP.tab)); });
  $("#ap-body").setAttribute("aria-labelledby", "ap-tab-" + AP.tab);
  const badge = (k, n, warn) => { const b = el.querySelector(`[data-badge="${k}"]`); if (b) { b.textContent = n || ""; b.classList.toggle("warn", !!warn && !!n); } };
  if (!t.ghost) {
    badge("tasks", (t.role === "architect" ? Object.values(S.tasks) : tasksOf(t.id)).filter((k) => k.status !== "done").length);
    badge("results", S.results.filter((r) => r.tid === t.id).length);
  }
  badge("improve", propsFor(t.role).length, true);
  $("#ap-body").classList.toggle("ap-console", AP.tab === "console");
  if (AP.tab !== "console") conStop();
  ({ tasks: apTasks, results: apResults, activity: apActivity, console: apConsole, settings: apSettings, improve: apImprove })[AP.tab](t, canAct, role);
  // Coming from a context menu, a toast or the project page: land directly in the relevant input
  const act = AP.action; AP.action = null;
  if (act === "assign") { const d = $("#ap-assign"); if (d) { d.open = true; d.querySelector("[name=task_title]")?.focus(); } }
  else if (act === "message") $("#send-form [name=text]")?.focus();
  else if (act === "refine") $("#ap-refine [name=hint]")?.focus();
}

// Rebuild the body skeleton only when the key changes (preserving forms being typed in); dynamic areas refresh every time
function apBody(key, html, bind) {
  if (AP.body === key) return false;
  AP.body = key; $("#ap-body").innerHTML = html; bind?.(); return true;
}

function taskCard(k, showOwner) {
  const r = k.result;
  return `<article class="tcard ${k.status}"><div class="tc-top"><span class="num tc-id">${esc(k.id)}</span><strong>${esc(k.title)}</strong>
      <span class="chip ${k.status}">${esc(L.TASK_STATUS[k.status] || k.status)}</span></div>
    ${showOwner ? `<p class="muted tc-owner">${esc(tr("ap.owner"))}${k.owner ? `<button type="button" class="linkish" data-open="${esc(k.owner)}">${esc(label(k.owner))}</button>` : esc(tr("board.unassigned"))}</p>` : ""}
    ${r ? `<p class="tc-result"><span class="muted">${esc(tr("ap.summary", { time: hhmm(r.ts) }))}</span>${L.gap}<button type="button" class="linkish" data-open="${esc(r.tid)}" data-tab="results" data-ri="${r.idx}">${esc(tr("ap.view"))}</button></p>` : ""}
    ${k.status === "review" ? reviewCtl(k.id) : ""}
    <ol class="tc-log">${k.log.slice(-5).map((l) => `<li><span class="num">${hhmm(l.ts)}</span>${esc(label(l.by))}${L.gap}${esc(l.text)}</li>`).join("")}</ol></article>`;
}

function apTasks(t, canAct) {
  const lead = t.role === "architect";
  const nm = t.ghost ? roleName(t.role) : label(t.id);
  const who = t.ghost ? tr("ap.ghostWho", { name: nm }) : nm;
  const keepOpen = $("#ap-assign")?.open;
  if (t.disabled || (!t.ghost && meta.roles[t.role]?.enabled === false)) canAct = canAct && !t.disabled;
  apBody(`tasks|${t.id}|${canAct}|${!!t.disabled}`, `
    <p class="muted" id="ap-evalnote" role="status"></p>
    ${t.disabled ? `<p class="muted warn-text">${esc(tr("rolef.disabledNow"))}</p>` : ""}
    ${canAct ? `<details class="ap-assign" id="ap-assign" ${t.ghost || keepOpen ? "open" : ""}><summary>${esc(tr("ap.assignTo", { name: nm }))}</summary>
      <form id="ap-task-form" class="stack-form">
        <label>${esc(tr("ap.taskTitle"))}<input name="task_title" required minlength="2" maxlength="200" autocomplete="off" placeholder="${esc(tr("ap.taskTitlePh"))}"></label>
        <label>${esc(tr("ap.detail"))}<textarea name="detail" rows="3"></textarea></label>
        <div class="row"><button class="primary" type="submit">${esc(tr("ap.assignBtn", { name: nm }))}</button><span class="error" id="ap-task-error" role="alert"></span></div>
        <p class="muted">${esc(tr("ap.assignNote", { who }))}</p></form></details>`
      : `<p class="muted">${esc(tr("ap.ended"))}</p>`}
    ${t.ghost ? "" : `<section><h3>${esc(tr(lead ? "ap.teamBoard" : "ap.ownTasks"))}</h3><div id="ap-tasks" class="ap-list"></div></section>
    <section><h3>${esc(tr("ap.briefs"))}</h3><div id="ap-briefs" class="ap-list"></div></section>`}`, () => {
    $("#ap-task-form")?.addEventListener("submit", async (e) => {
      e.preventDefault(); const f = e.target, btn = f.querySelector("button");
      btn.disabled = true; $("#ap-task-error").textContent = "";
      try {
        const r = await api(`/api/runs/${S.runId}/dispatch`, { target: t.ghost ? t.role : t.id, title: f.task_title.value.trim(), detail: f.detail.value });
        f.reset(); f.closest("details").open = false;
        if (t.ghost && r.thread_id) { AP.tid = r.thread_id; S.sel = r.thread_id; AP.shell = ""; }
        if (r.requirement_id) { $("#ap-evalnote").textContent = tr("eval.sentToAnalyst", { name: t.ghost ? roleName(t.role) : label(t.id) }); }
      } catch (err) { $("#ap-task-error").textContent = err.message; } finally { btn.disabled = false; }
    });
  });
  const pend = Object.values(S.reqs).filter((r) => r.state === "assessing" && (r.target === t.id || r.target === t.role));   // Tasks targeting this member (or this role) that are under review
  const note = $("#ap-evalnote"); if (note && !note.dataset.keep) note.textContent = pend.length ? tr("eval.pendingPanel", { name: t.ghost ? roleName(t.role) : label(t.id) }) : "";
  if (t.ghost) return;
  const order = ["in_progress", "blocked", "review", "todo", "done"];
  const list = (lead ? Object.values(S.tasks) : tasksOf(t.id)).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  $("#ap-tasks").innerHTML = list.length ? list.map((k) => taskCard(k, lead)).join("")
    : `<p class="muted">${esc(tr(lead ? "ap.noTasksLead" : "ap.noTasks"))}</p>`;
  const briefs = S.messages.filter((m) => m.to === t.id && (m.kind === "task" || (m.from === "user" && m.kind === "user"))).slice(-12).reverse();
  $("#ap-briefs").innerHTML = briefs.length ? briefs.map((m) => `<div class="msg ${m.kind}"><span class="head"><span class="num">${hhmm(m.ts)}</span>${L.gap}${esc(tr(m.kind === "task" ? "ap.briefTask" : "ap.briefMsg", { who: "\u0001" })).replace("\u0001", `<b>${esc(label(m.from))}</b>`)}</span>
      <div class="body">${mdBlock(m.text, "m" + S.messages.indexOf(m))}</div></div>`).join("") : `<p class="muted">${esc(tr("ap.noBriefs"))}</p>`;
}

function apResults(t) {
  apBody(`results|${t.id}`, `<p class="muted">${esc(tr("ap.resultsNote"))}</p><div id="ap-results" class="ap-list"></div>`);
  S.unseen.delete(t.id);
  const list = S.results.filter((r) => r.tid === t.id).reverse();
  const key = list.length + "|" + Object.values(S.tasks).map((k) => k.status).join() + "|" + S.status;
  const box = $("#ap-results");
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.innerHTML = list.length ? list.map((r) => resultCard(r, false)).join("") : `<p class="muted">${esc(tr("ap.noResults"))}</p>`;
}

function apActivity(t, canAct) {
  apBody(`activity|${t.id}|${canAct}`, `
    <form id="send-form" class="ap-send"><label>${esc(tr("ap.msgTo", { name: label(t.id) }))}<input name="text" type="text" autocomplete="off" placeholder="${esc(tr("ap.msgPh"))}" ${canAct ? "" : "disabled"}></label>
      <button class="primary" type="submit" ${canAct ? "" : "disabled"}>${esc(tr("ap.send"))}</button></form>
    <p class="error" id="send-error" role="alert"></p>
    <div id="feed"></div>`, () => {
    $("#send-form").addEventListener("submit", async (e) => {
      e.preventDefault(); const input = e.target.text, text = input.value.trim(); if (!text) return;
      try { await api(`/api/runs/${S.runId}/threads/${t.id}/message`, { text }); input.value = ""; $("#send-error").textContent = ""; }
      catch (err) { $("#send-error").textContent = err.message; }
    });
  });
  const feed = (S.feed[t.id] || []).slice(-60).reverse();
  const all = S.feed[t.id] || [];
  $("#feed").innerHTML = feed.length ? feed.map((f) => `<div class="feed-row"><span class="t">${hhmm(f.ts)}</span><span class="k ${f.cls}">${esc(f.k)}</span><div class="x">${f.ri !== undefined
      ? `${esc(f.text)}${L.gap}<button type="button" class="linkish" data-open="${esc(t.id)}" data-tab="results" data-ri="${f.ri}">${esc(tr("ap.view"))}</button>`
      : `${f.lead ? `<span class="feed-lead">${esc(f.lead)}</span>` : ""}${mdBlock(f.text, `f${t.id}:${all.indexOf(f)}`)}`}</div></div>`).join("")
    : `<p class="muted">${esc(tr("ap.noFeed"))}</p>`;
}

/* ------------------------------------------------------------ Member console: everything the agent received, thought, wrote and ran, read from
   GET /api/runs/{run}/threads/{tid}/console (kept outside the event stream, so it is polled while the Console tab is visible) */
const CON_DOM_MAX = 1500, CON_TRIM_AT = 1800, CON_POLL_MS = 1500, CON_CLAMP_LINES = 6;
// One console view at a time. Its source says where entries come from: a run member (below) or a Claude Code
// session (cc.js). src = { key, url(after), showing(), live(), runId?, tid? }
const CON = { gen: 0, src: null, runId: null, tid: null, entries: [], last: 0, loaded: false, err: "", partial: false, from: 0, busy: false, again: false, timer: 0, kickT: 0,
  drawn: 0, follow: true, atBottom: true, filter: "all", toolEls: new Map(), turnEl: null };
function conReset(src) {
  clearTimeout(CON.timer); clearTimeout(CON.kickT);
  Object.assign(CON, { gen: CON.gen + 1, src, runId: src.runId || null, tid: src.tid || null, entries: [], last: 0, loaded: false, err: "", partial: false,
    from: 0, drawn: 0, busy: false, again: false, timer: 0, kickT: 0, atBottom: true, turnEl: null });
  CON.toolEls = new Map();
}
// Polling runs only while the console of this source is on screen
const conShowing = () => !!(CON.src && !document.hidden && $("#con-log") && CON.src.showing());
function conStop() { clearTimeout(CON.timer); clearTimeout(CON.kickT); CON.timer = CON.kickT = 0; }
// A member event arrived over the WebSocket: fetch right away (debounced) instead of waiting for the next poll
function conKick() { if (!conShowing()) return; clearTimeout(CON.kickT); CON.kickT = setTimeout(conFetch, 200); }
async function conFetch() {
  clearTimeout(CON.timer); CON.timer = 0;
  if (!conShowing()) return;
  if (CON.busy) { CON.again = true; return; }
  CON.busy = true; CON.again = false;
  const gen = CON.gen, first = !CON.loaded, got = [];
  try {
    for (;;) {
      const r = await api(CON.src.url(CON.last));
      if (gen !== CON.gen) return;
      if (r.partial) CON.partial = true;   // a long transcript: only its latest part is shown
      for (const e of r.entries || []) if (e.seq > CON.last) { got.push(e); CON.last = e.seq; }
      if (r.cursor > CON.last) CON.last = r.cursor;   // lines read that gave no entries need not be read again
      if (!r.more) break;
    }
    CON.err = "";
  } catch (err) { if (gen !== CON.gen) return; CON.err = err.message; }
  finally { if (gen === CON.gen) CON.busy = false; }
  CON.entries.push(...got); CON.loaded = true;
  if (!$("#con-log")) return;   // The tab was left meanwhile: the entries are drawn when it is shown again
  if (first || (CON.entries.length - CON.from > CON_TRIM_AT && CON.atBottom)) { CON.from = Math.max(0, CON.entries.length - CON_DOM_MAX); conRenderAll(); }
  else if (CON.drawn < CON.entries.length) conAppend();
  conStatus();
  if (!conShowing()) return;
  if (CON.again || got.length || CON.src.live())
    CON.timer = setTimeout(conFetch, CON.again ? 0 : CON_POLL_MS);
}

// ---- Rendering ----
const conLines = (s) => String(s ?? "").split("\n").length;
const conLong = (s) => conLines(s) > CON_CLAMP_LINES || String(s ?? "").length > CON_CLAMP_LINES * 90;
// Long text: the first lines, and a toggle that shows the rest
function conClamp(text, cls) {
  const long = conLong(text);
  return `<pre class="con-pre ${cls}${long ? " con-clamp" : ""}">${esc(text)}</pre>${long ? `<button type="button" class="con-more" data-con-more aria-expanded="false">${esc(tr("con.more", { n: conLines(text) }))}</button>` : ""}`;
}
// One-line summary of a tool input: the command, file or pattern when the input is structured, otherwise its first line
function conSummary(input) {
  const s = String(input ?? "");
  let v = null;
  try { v = JSON.parse(s); } catch {}
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const k = ["command", "file_path", "pattern", "path", "url", "query", "notebook_path", "title", "description", "to", "role"].find((x) => typeof v[x] === "string" && v[x].trim());
    const val = k ? v[k] : Object.values(v).find((x) => typeof x === "string" && x.trim());
    if (val) return val.trim().split("\n")[0];
  }
  return s.trim().split("\n")[0];
}
// A member turn has a number; a Claude Code session's turn is a message the person sent, or a slash command
const conTurnLabel = (e) => { const time = e.ts ? hhmm(e.ts) : ""; return e.command ? tr("con.command", { name: e.command, time }) : e.n != null ? tr("con.turn", { n: e.n, time }) : tr("con.prompt", { time }); };
const conTurnHead = (e) => `<div class="con-th">${esc(conTurnLabel(e))}</div>`;
function conEnd(e) {
  const secs = e.seconds != null ? Number(e.seconds).toFixed(1) : null, cost = e.cost_usd != null ? " · $" + Number(e.cost_usd).toFixed(2) : "";
  if (e.ok) return (secs ? tr("con.doneIn", { s: secs }) : tr("con.done")) + cost;
  const reason = e.reason === "interrupted" ? tr("con.interrupted") : tPlat(e.reason) || tr("con.unknown");
  return tr("con.failed", { reason }) + (secs ? " · " + tr("con.secs", { s: secs }) : "") + cost;
}
function conEntryHtml(e) {
  switch (e.kind) {
    case "turn": return `${e.prompt ? `<details class="ce k-in"><summary>${esc(tr("con.received"))}</summary><pre class="con-pre">${esc(e.prompt)}</pre></details>`
        : e.len ? `<div class="ce k-in con-faint">${esc(tr("cc.promptLine", { n: e.len }))}</div>` : ""}
      ${e.system ? `<details class="ce k-in"><summary>${esc(tr("con.system"))}</summary><pre class="con-pre">${esc(e.system)}</pre></details>` : ""}`;
    case "thinking": return `<div class="ce k-thinking">${conClamp(e.text, "con-think")}</div>`;
    case "text": return e.text ? `<div class="ce k-text md">${MD.render(e.text)}</div>` : "";
    case "tool": return `<div class="ce k-tool" data-call="${esc(e.id || "")}"><details class="con-call"><summary><span class="con-dot" aria-hidden="true">●</span> <b>${esc(e.tool)}</b> <span class="con-sum">${esc(conSummary(e.input))}</span></summary>
      <pre class="con-pre con-input">${esc(e.input)}</pre></details></div>`;
    case "result": return `<div class="ce k-tool con-res${e.ok === false ? " bad" : ""}"><span class="con-elbow" aria-hidden="true">⎿</span><div class="con-out">${e.output ? conClamp(e.output, "") : `<span class="con-faint">${esc(tr("con.noOutput"))}</span>`}</div></div>`;
    case "end": return `<div class="ce k-end${e.ok ? "" : " bad"}">${esc(conEnd(e))}</div>`;
    default: return "";
  }
}
// Append entries to the log: a turn opens a new section; a result goes right under its call
function conPut(list) {
  const log = $("#con-log"); if (!log) return;
  for (const e of list) {
    if (e.kind === "turn" || !CON.turnEl) {
      CON.turnEl = document.createElement("section"); CON.turnEl.className = "con-turn";
      if (e.kind === "turn") CON.turnEl.insertAdjacentHTML("beforeend", conTurnHead(e));
      log.append(CON.turnEl);
    }
    const html = conEntryHtml(e); if (!html) continue;
    const call = e.kind === "result" && e.id ? CON.toolEls.get(e.id) : null;
    if (call) {
      call.insertAdjacentHTML("beforeend", html);
      call.classList.add(e.ok === false ? "bad" : "ok");
      CON.toolEls.delete(e.id);
      continue;
    }
    CON.turnEl.insertAdjacentHTML("beforeend", html);
    if (e.kind === "tool" && e.id) CON.toolEls.set(e.id, CON.turnEl.lastElementChild);
  }
}
function conRenderAll() {
  const log = $("#con-log"); if (!log) return;
  log.replaceChildren(); CON.turnEl = null; CON.toolEls = new Map();
  if (CON.from > 0) log.insertAdjacentHTML("beforeend", `<p class="con-earlier"><button type="button" class="small" data-con-earlier>${esc(tr("con.earlier", { n: CON.from }))}</button></p>`);
  conPut(CON.entries.slice(CON.from)); CON.drawn = CON.entries.length;
  if (CON.atBottom) log.scrollTop = log.scrollHeight;
}
function conAppend() {
  const log = $("#con-log");
  conPut(CON.entries.slice(CON.drawn)); CON.drawn = CON.entries.length;
  if (CON.follow && CON.atBottom) log.scrollTop = log.scrollHeight;
  else $("#con-new").hidden = false;
}
// Empty / error line and the "new output" button
function conStatus() {
  const st = $("#con-state"); if (!st) return;
  st.className = CON.err ? "error con-state" : "muted con-state";
  st.textContent = CON.err ? tr("con.loadFail", { msg: CON.err }) : !CON.loaded ? tr("con.loading") : !CON.entries.length ? tr(CON.src?.empty || "con.empty")
    : CON.partial ? tr("con.partial") : "";
  st.hidden = !st.textContent;
}
// Plain-text transcript for "Copy all"
function conPlain() {
  const out = [];
  for (const e of CON.entries) {
    if (e.kind === "turn") { out.push("", `== ${conTurnLabel(e)} ==`); if (e.system) out.push(`[${tr("con.system")}]`, e.system); if (e.prompt) out.push(`[${tr("con.received")}]`, e.prompt); }
    else if (e.kind === "thinking") out.push(`[${tr("con.f.thinking")}]`, e.text || "");
    else if (e.kind === "text") out.push(e.text || "");
    else if (e.kind === "tool") out.push(`● ${e.tool}(${conSummary(e.input)})`);
    else if (e.kind === "result") out.push(String(e.output ?? "").split("\n").map((l, i) => (i ? "     " : "  ⎿  ") + l).join("\n"));
    else if (e.kind === "end") out.push(conEnd(e));
  }
  return out.join("\n").trim() + "\n";
}
async function conCopy() {
  const msg = $("#con-msg"), text = conPlain();
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.append(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove();
    if (!ok) { if (msg) msg.textContent = tr("con.copyFail"); return; }
  }
  if (msg) { msg.textContent = tr("con.copied"); setTimeout(() => { if (msg.isConnected) msg.textContent = ""; }, 2500); }
}
const CON_FILTERS = [["all", "con.f.all"], ["text", "con.f.text"], ["tool", "con.f.tools"], ["thinking", "con.f.thinking"]];
// The console markup and its event handlers, shared by the member panel and the Claude Code session panel
function conMarkup(name) {
  return `<div class="con-bar">
      <div class="tool-group" role="radiogroup" aria-label="${esc(tr("con.filter"))}">${CON_FILTERS.map(([k, key]) => `<button type="button" role="radio" data-con-f="${k}" aria-checked="${CON.filter === k}" tabindex="${CON.filter === k ? 0 : -1}">${esc(tr(key))}</button>`).join("")}</div>
      <span class="grow"></span>
      <span class="muted con-msg" id="con-msg" role="status"></span>
      <button type="button" class="small" id="con-copy">${esc(tr("con.copy"))}</button>
      <button type="button" class="small" id="con-follow" aria-pressed="${CON.follow}" title="${esc(tr("con.followTitle"))}">${esc(tr("con.follow"))}</button>
    </div>
    <p class="con-state muted" id="con-state"></p>
    <div class="con-wrap">
      <div class="con-log" id="con-log" role="log" tabindex="0" data-filter="${CON.filter}" aria-label="${esc(tr("con.logAria", { name }))}"></div>
      <button type="button" class="small con-new" id="con-new" hidden>${esc(tr("con.newOutput"))}</button>
    </div>`;
}
function conBind() {
    const log = $("#con-log");
    log.addEventListener("scroll", () => {
      CON.atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
      if (CON.atBottom) $("#con-new").hidden = true;
    });
    log.addEventListener("click", (e) => {
      const more = e.target.closest("[data-con-more]");
      if (more) { const pre = more.previousElementSibling, open = !pre.classList.contains("open"); pre.classList.toggle("open", open); more.setAttribute("aria-expanded", String(open)); more.textContent = open ? tr("con.less") : tr("con.more", { n: conLines(pre.textContent) }); return; }
      if (e.target.closest("[data-con-earlier]")) {
        const h = log.scrollHeight, top = log.scrollTop;
        CON.from = Math.max(0, CON.from - CON_DOM_MAX); CON.atBottom = false; conRenderAll();
        log.scrollTop = top + (log.scrollHeight - h);
      }
    });
    $("#con-new").addEventListener("click", () => { CON.atBottom = true; log.scrollTop = log.scrollHeight; $("#con-new").hidden = true; log.focus({ preventScroll: true }); });
    $("#con-copy").addEventListener("click", conCopy);
    $("#con-follow").addEventListener("click", (e) => {
      CON.follow = !CON.follow; e.currentTarget.setAttribute("aria-pressed", String(CON.follow));
      if (CON.follow) { CON.atBottom = true; log.scrollTop = log.scrollHeight; $("#con-new").hidden = true; }
    });
    const bar = document.querySelector(".con-bar [role=radiogroup]");
    const setF = (k, focus) => {
      CON.filter = k; log.dataset.filter = k;
      bar.querySelectorAll("[data-con-f]").forEach((b) => { const on = b.dataset.conF === k; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
      if (CON.follow && CON.atBottom) log.scrollTop = log.scrollHeight;
    };
    bar.addEventListener("click", (e) => { const b = e.target.closest("[data-con-f]"); if (b) setF(b.dataset.conF); });
    bar.addEventListener("keydown", (e) => {
      const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (!d) return;
      e.preventDefault(); const i = CON_FILTERS.findIndex(([k]) => k === CON.filter); setF(CON_FILTERS[(i + d + CON_FILTERS.length) % CON_FILTERS.length][0], true);
    });
}
// After the markup was (re)built: redraw the latest entries from memory, then make sure a fetch is under way
function conShown(built) {
  if (built) {
    CON.atBottom = true;
    if (CON.entries.length - CON.from > CON_TRIM_AT) CON.from = Math.max(0, CON.entries.length - CON_DOM_MAX);
    if (CON.loaded) conRenderAll();
    conStatus();
  }
  if (!CON.busy && !CON.timer) conFetch();
}
function apConsole(t) {
  if (CON.src?.key !== `run|${S.runId}|${t.id}`) {
    const runId = S.runId, tid = t.id;
    conReset({ key: `run|${runId}|${tid}`, runId, tid,
      url: (after) => `/api/runs/${encodeURIComponent(runId)}/threads/${encodeURIComponent(tid)}/console?after=${after}&limit=1000`,
      showing: () => !!(S && AP.open && AP.tab === "console" && AP.tid === tid && S.runId === runId),
      live: () => !!(S?.live && ["running", "waiting"].includes(th(tid)?.status)) });
  }
  conShown(apBody(`console|${t.id}`, conMarkup(label(t.id)), conBind));
}
document.addEventListener("visibilitychange", () => { if (document.hidden) conStop(); else conKick(); });

const opt = (v, cur, text) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(text)}</option>`;

/* ------------------------------------------------------------ Role settings form (shared by the member panel's Settings tab and the role management page) */
// o: { id, opts (models/efforts/limits), note (initial text of the save row), dirtyMark (show "unsaved changes") }
function roleFormHtml(role, o) {
  const c = role.current, changed = new Set(role.changed || []), custom = !!role.is_custom, lim = o.opts.limits || {};
  const mark = (f) => changed.has(f) ? `<span class="chip changed">${esc(tr("ap.changed"))}</span>` : "";
  const fl = (f) => esc(fieldLabel(f));
  return `<form id="${esc(o.id)}" class="stack-form role-form" data-rolekey="${esc(role.key)}">
    ${custom ? `<label>${esc(tr("rolef.name"))}<input name="name" value="${esc(c.name ?? role.name)}" maxlength="${lim.name_max || 20}" required autocomplete="off"></label>` : ""}
    <label>${fl("description")} ${mark("description")}<textarea name="description" rows="2" maxlength="${lim.description_max || 400}">${esc(c.description)}</textarea></label>
    <div class="ap-pair">
      <label>${fl("model")} ${mark("model")}<select name="model">${Object.entries(o.opts.models).map(([k, n]) => opt(k, c.model, n)).join("")}</select></label>
      <label>${fl("effort")} ${mark("effort")}<select name="effort">${opt("", c.effort || "", tr("ap.default"))}${o.opts.efforts.map((k) => opt(k, c.effort, k)).join("")}</select></label>
    </div>
    ${custom ? `<label class="check"><input type="checkbox" name="on_demand" ${role.on_demand ? "checked" : ""}><span>${esc(tr("rolef.onDemand"))}</span></label><p class="hint" data-od-hint>${esc(tr(role.on_demand ? "rolef.onDemandOn" : "rolef.onDemandOff"))}</p>` : ""}
    <label>${fl("system")} ${mark("system")}<textarea name="system" rows="14" class="code" spellcheck="false">${esc(c.system)}</textarea></label>
    ${custom ? `<p class="hint">${esc(tr("rolef.systemHint"))}</p>` : ""}
    <div class="row save-row"><button class="primary" type="submit">${esc(tr("ap.save"))}</button>
      ${!custom && changed.size ? `<button type="button" data-role-reset>${esc(tr("ap.reset"))}</button>` : ""}
      <span class="muted" data-role-dirty role="status"></span>
      <span class="muted" data-role-msg role="status">${esc(o.note || "")}</span></div>
  </form>`;
}
// Turn the form values into a save request
function roleFormBody(f, role) {
  const body = { description: f.description.value, model: f.model.value, effort: f.effort.value || null, system: f.system.value };
  if (role.is_custom) { body.name = f.name.value.trim(); body.on_demand = f.on_demand.checked; }
  return body;
}
// Wire up save and restore. onDone(view, noteText) lets the caller decide how to refresh
function roleFormBind(f, role, opts) {
  const msg = f.querySelector("[data-role-msg]"), lim = opts.limits || {}, key = role.key;
  const fail = (text, el) => { msg.className = "error"; msg.textContent = text; el?.focus(); };
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = roleFormBody(f, role), btn = f.querySelector("button[type=submit]");
    if (role.is_custom && (!body.name || body.name.length > (lim.name_max || 20))) return fail(tr("rolef.errName", { max: lim.name_max || 20 }), f.name);
    if (lim.description_max && body.description.length > lim.description_max) return fail(tr("rolef.errDesc", { max: lim.description_max, n: body.description.length }), f.description);
    if (!body.system.trim() || (lim.system_max && body.system.length > lim.system_max)) return fail(tr("rolef.errSystem", { max: lim.system_max || 20000 }), f.system);
    msg.className = "muted"; msg.textContent = tr("rolef.saving"); btn.disabled = true;
    try { const v = await api(`/api/roles/${encodeURIComponent(key)}`, body); await opts.onDone(v, tr("ap.saved")); }
    catch (err) { fail(tr("rolef.saveFail", { msg: err.message })); }
    finally { btn.disabled = false; }
  });
  f.querySelector("[data-role-reset]")?.addEventListener("click", async () => {
    if (!confirm(tr("ap.confirmReset", { role: roleName(key) }))) return;
    try { const v = await api(`/api/roles/${encodeURIComponent(key)}/reset`, {}); await opts.onDone(v, tr("ap.resetDone")); }
    catch (err) { fail(tr("rolef.saveFail", { msg: err.message })); }
  });
  f.on_demand?.addEventListener("change", () => { const h = f.querySelector("[data-od-hint]"); if (h) h.textContent = tr(f.on_demand.checked ? "rolef.onDemandOn" : "rolef.onDemandOff"); });
  if (opts.onDirty) f.addEventListener("input", opts.onDirty);
}

function apSettings(t, canAct, role) {
  if (!role) { apBody(`settings|${t.id}|loading`, `<p class="muted">${esc(tr("ap.loadingRole"))}</p>`); return; }
  const ro = role.write_policy === "readonly";
  apBody(`settings|${t.id}|${canAct}|${AP.ver[t.role]}`, `
    ${t.ghost ? "" : `<section class="ap-sec"><h3>${esc(tr("ap.thisMember"))}</h3>
      <p class="muted">${esc(tr("ap.thisMemberNote", { model: modelName(t.model) }))}</p>
      ${t.writePolicy === "readonly" ? `<p>${esc(tr("ap.readonlyRole"))}</p>` : ""}
    </section>`}
    <section class="ap-sec"><h3>${esc(tr("ap.roleSettings", { role: roleName(t.role) }))}${role.is_custom ? ` <span class="chip">${esc(tr("roles.custom"))}</span>` : ""}</h3>
      <p class="muted">${esc(tr("ap.roleNote", { policy: tr(ro ? "ap.policyRo" : "ap.policyOpen") }))}</p>
      <p><a href="#/roles/${encodeURIComponent(t.role)}">${esc(tr("rolef.openFromPanel"))}</a></p>
      ${roleFormHtml(role, { id: "ap-role", opts: AP.opts, note: AP.note.role })}
      ${role.history.length ? `<details class="ap-hist"><summary>${esc(tr("ap.history", { n: role.history.length }))}</summary><ol>${role.history.map((h) => `<li><span class="num">${esc(when(h.ts))}</span>${L.gap}${esc(tPlat(h.source))}${L.colon}${esc(fieldList(h.fields))}</li>`).join("")}</ol></details>` : ""}
    </section>`, () => {
    roleFormBind($("#ap-role"), role, { limits: AP.opts.limits, onDone: (v, text) => { AP.roles[t.role] = v; AP.note.role = text; AP.ver[t.role]++; metaFromView(t.role, v); renderPanel(); } });
  });
}

// Simple line diff: added lines, removed lines
function lineDiff(before, after) {
  const a = String(before ?? "").split("\n"), b = String(after ?? "").split("\n"), sa = new Set(a), sb = new Set(b);
  const rows = [...a.filter((l) => !sb.has(l) && l.trim()).map((l) => `<del>${esc(l)}</del>`), ...b.filter((l) => !sa.has(l) && l.trim()).map((l) => `<ins>${esc(l)}</ins>`)];
  return rows.length ? rows.join("") : `<span class="muted">${esc(tr("ap.wsOnly"))}</span>`;
}
const showVal = (f, v) => Array.isArray(v) ? v.join(L.sep) || L.none : f === "model" ? modelName(v) : v || tr("ap.default");

function apImprove(t, canAct, role) {
  const lead = Object.values(S.threads).find((x) => x.role === "architect");
  const props = propsFor(t.role);
  apBody(`improve|${t.id}|${canAct}|${AP.ver[t.role] || 0}`, `
    <section class="ap-sec"><h3>${esc(tr("ap.improveH", { role: roleName(t.role) }))}</h3>
      <p class="muted">${esc(tr("ap.improveNote"))}</p>
      ${canAct && !t.ghost ? `<form id="ap-refine" class="stack-form"><label>${esc(tr("ap.focus"))}<textarea name="hint" rows="2" placeholder="${esc(tr("ap.focusPh"))}"></textarea></label>
        <div class="row"><button class="primary" type="submit" value="self">${esc(tr("ap.selfReview", { name: label(t.id) }))}</button>
        ${lead && lead.id !== t.id ? `<button type="submit" value="lead">${esc(tr("ap.leadReview"))}</button>` : ""}
        <span class="muted" id="ap-refine-msg" role="status">${esc(AP.note.refine || "")}</span></div></form>` : `<p class="muted">${esc(tr(t.ghost ? "ap.ghostImprove" : "ap.endedImprove"))}</p>`}
    </section>
    <section class="ap-sec"><h3>${esc(tr("ap.pending"))}</h3>
      ${!role ? `<p class="muted">${esc(tr("ap.loading"))}</p>` : props.length ? props.map((p) => `<form class="proposal" data-rp="${esc(p.id)}">
        <strong>${esc(tr("ap.proposes", { who: tName(p.by, t.role), fields: fieldList(Object.keys(p.changes)) }))}</strong>
        ${p.reason ? `<span class="muted">${esc(tr("ap.reason", { r: p.reason }))}</span>` : ""}
        ${Object.entries(p.changes).map(([f, v]) => `<div class="rp-field"><h4>${esc(fieldLabel(f))}</h4>
          ${f === "system" || f === "description" ? `<div class="diff">${lineDiff(p.before[f], v)}</div>
            <details><summary>${esc(tr("ap.editFirst"))}</summary><textarea name="${esc(f)}" rows="${f === "system" ? 12 : 2}" class="code" spellcheck="false">${esc(v)}</textarea></details>`
            : `<p>${esc(tr("ap.changeTo", { a: "\u0001", b: "\u0002" })).replace("\u0001", esc(showVal(f, p.before[f]))).replace("\u0002", `<b>${esc(showVal(f, v))}</b>`)}</p>`}</div>`).join("")}
        <div class="row"><button class="warn" type="submit" value="approve">${esc(tr("ap.approve"))}</button><button type="submit" value="reject">${esc(tr("ap.decline"))}</button></div></form>`).join("")
        : `<p class="muted">${esc(tr("ap.noProps"))}</p>`}
    </section>`, () => {
    $("#ap-refine")?.addEventListener("submit", async (e) => {
      e.preventDefault(); const by = e.submitter?.value || "self";
      try { const r = await api(`/api/runs/${S.runId}/threads/${t.id}/refine`, { by, focus: e.target.hint.value });
        e.target.hint.value = ""; AP.note.refine = tr("ap.asked", { who: label(r.to) }); $("#ap-refine-msg").textContent = AP.note.refine; }
      catch (err) { $("#ap-refine-msg").textContent = err.message; }
    });
    document.querySelectorAll("[data-rp]").forEach((f) => f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const approved = e.submitter?.value === "approve", changes = {};
      f.querySelectorAll("textarea[name]").forEach((x) => { changes[x.name] = x.value; });
      try { AP.roles[t.role] = await api(`/api/role-proposals/${f.dataset.rp}`, { approved, changes }); AP.ver[t.role]++; renderPanel(); }
      catch (err) { alert(err.message); }
    }));
  });
}


document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-tid]");
  if (b && S) selectThread(b.dataset.tid);
});
$("#stop-run").addEventListener("click", async () => {
  if (!confirm(tr("run.confirmStop"))) return;
  await api(`/api/runs/${S.runId}/stop`, {}).catch((err) => alert(err.message));
});

/* ------------------------------------------------------------ Role table (meta) sync */
// Turn a role view (/api/roles or /api/roles/{key}) into a meta.roles entry for the roster, dropdowns and graph
function metaFromView(key, v) {
  const old = meta.roles[key] || {};
  meta.roles[key] = { ...old, name: v.name || old.name, description: v.current?.description ?? old.description, model: v.current?.model ?? old.model,
    on_demand: v.on_demand ?? old.on_demand, custom: !!v.is_custom, enabled: v.enabled !== false, internal: !!v.internal, permission: v.permission || old.permission,
    desc_custom: !!v.is_custom || (v.changed || []).includes("description") };
}
async function refreshMeta() {
  try { const m = await api("/api/meta"); Object.assign(meta, m); } catch (err) { console.warn(err); return; }
  if (P) { renderRoster(false); renderPolicy($("#project-policy"), P.id, P.policy); }
  if (S?.loaded) { cmdKey = ""; if (S.policy) renderPolicy($("#run-policy"), S.policyFor, S.policy); renderAll(false); }
}
let roleEventTimer = 0;
function roleEvent() { if (!S?.loaded) return; clearTimeout(roleEventTimer); roleEventTimer = setTimeout(refreshMeta, 150); }

/* ------------------------------------------------------------ Requirement review: in-progress banner, verdict cards */
const evUi = {};   // rid -> { busy, err, arm } (UI state only; facts come from events)
const evDraft = {};   // rid:revision -> draft text in the textarea
const evOpen = new Set();
let evPending = null, evArmTimer = 0;
const evList = () => Object.values(S.reqs).filter((r) => !r.hidden && (r.state === "assessing" || r.state === "awaiting_user")).sort((a, b) => a.ts - b.ts);
const evKey = (list) => list.map((r) => [r.rid, r.revision, r.state, r.verdict, evUi[r.rid]?.busy ? "b" : "", evUi[r.rid]?.err || "", evUi[r.rid]?.arm ? "a" : "", [...evOpen].filter((k) => k.startsWith(r.rid + ":")).join("+")].join(".")).join(",");
const evTarget = (r) => th(r.target) ? label(r.target) : meta.roles[r.target] ? roleName(r.target) : tName(r.targetName || r.target, r.target);
const evOriginal = (r) => r.detail ? r.title + "\n" + r.detail : r.title;
const evDraftKey = (r) => r.rid + ":" + r.revision;
function announceEval(id, assertive, text) {
  if (S.announced.has(id)) return; S.announced.add(id);
  if (!assertive) { announce(text); return; }
  const el = $("#eval-live"); el.textContent = ""; setTimeout(() => { el.textContent = text; }, 60);
}
function evText(r, kind, text, lines) {   // Text block: collapsed beyond a few lines; expanded state survives re-renders
  const k = r.rid + ":" + kind, open = evOpen.has(k), long = text.length > lines * 60 || text.split("\n").length > lines;
  return `<div class="ev-text${long && !open ? " clamp-" + lines : ""}">${esc(text)}</div>` + (long ? `<button type="button" class="linkish" data-ev-more="${esc(k)}" aria-expanded="${open}" data-evf="${esc(k)}">${esc(tr(open ? "eval.collapse" : "eval.expand"))}</button>` : "");
}
function evCard(r) {
  const ui = evUi[r.rid] || {}, canAct = S.live && S.status !== "stopped", rid = esc(r.rid), who = evTarget(r);
  if (r.state === "assessing") {
    return `<section class="banner soft ev" data-ev="${rid}" aria-labelledby="ev-h-${rid}" tabindex="-1">
      <div class="grow"><strong id="ev-h-${rid}"><i class="spin" aria-hidden="true"></i>${esc(tr("eval.pendingBanner", { title: r.title }))}</strong>
        <p class="muted">${esc(tr("eval.pendingSub", { who, text: (r.detail || r.title).replace(/\s+/g, " ").slice(0, 80) }))}</p></div>
      ${canAct ? `<div class="ev-side"><button type="button" class="small" data-ev-cancel="${rid}" data-evf="${rid}:cancel" ${ui.busy ? "disabled" : ""}>${esc(tr(ui.arm ? "eval.cancelConfirm" : "eval.cancel"))}</button>
        <p class="hint">${esc(tr("eval.cancelAssessing"))}</p>${ui.err ? `<p class="error" role="alert">${esc(ui.err)}</p>` : ""}</div>` : ""}</section>`;
  }
  const stuck = r.verdict === "accept", reject = r.verdict === "reject";
  const reason = r.fallback ? tr("eval.failedReason", { reason: r.reasons[0] || "" }) : r.reasons.join("\n") || r.summary;
  const draft = evDraft[evDraftKey(r)] ?? (r.suggested || evOriginal(r));
  const dis = ui.busy ? "disabled" : "";
  return `<section class="banner ev${reject ? " bad" : ""}" data-ev="${rid}" aria-labelledby="ev-h-${rid}" tabindex="-1">
    <div class="grow">
      <p class="ev-head"><span class="chip ev-chip${reject ? " bad" : ""}">${esc(tr(stuck ? "eval.chipStuck" : reject ? "eval.chipReject" : "eval.chipClarify"))}</span>
        <strong id="ev-h-${rid}">${esc(tr(stuck ? "eval.stuckTitle" : reject ? "eval.rejectTitle" : "eval.clarifyTitle"))}</strong></p>
      <p class="muted">${esc(tr("eval.target", { who }))}${L.gap}${esc(hhmm(r.ts))}</p>
      <h4>${esc(tr("eval.original"))}</h4><blockquote class="evq">${evText(r, "q", evOriginal(r), 4)}</blockquote>
      ${reason ? `<h4>${esc(tr("eval.reason"))}</h4>${evText(r, "r", reason, 6)}` : ""}
      ${r.questions.length ? `<h4>${esc(tr("eval.questions"))}</h4><ol class="ev-qs">${r.questions.map((q) => `<li>${esc(q)}</li>`).join("")}</ol>` : ""}
    </div>
    ${canAct ? `<form class="ev-form" data-ev-form="${rid}" aria-label="${esc(tr("eval.aria"))}">
      <label for="ev-t-${rid}">${esc(tr(r.suggested ? "eval.rewrite" : "eval.rewritePlain"))}</label>
      <textarea id="ev-t-${rid}" class="ev-ta" data-rid="${rid}" data-evf="${rid}:ta" rows="4" aria-describedby="ev-e-${rid}" ${dis}>${esc(draft)}</textarea>
      <p class="error field-error" id="ev-e-${rid}" role="alert">${esc(ui.err || "")}</p>
      <div class="ev-btns">
        <button class="primary" type="submit" data-evf="${rid}:sub" ${dis}${ui.busy ? ' aria-busy="true"' : ""}>${esc(tr(ui.busy ? "eval.submitting" : "eval.resubmit"))}</button>
        <button type="button" class="warn" data-ev-proceed="${rid}" data-evf="${rid}:go" ${dis}>${esc(tr("eval.proceed"))}</button>
        <button type="button" data-ev-cancel="${rid}" data-evf="${rid}:cancel" ${dis}>${esc(tr(ui.arm ? "eval.cancelConfirm" : "eval.cancel"))}</button>
      </div>
      <p class="hint">${esc(tr("eval.proceedHint", { who }))}</p></form>`
    : `<p class="muted ev-end">${esc(tr("eval.historyEnded"))}</p>`}</section>`;
}
// Remember focus (textarea caret position, which button) before re-rendering banners and restore it afterwards
function evKeepFocus() {
  const a = document.activeElement; if (!a || !a.closest?.("#banners") || !a.dataset?.evf) return null;
  return { id: a.dataset.evf, s: a.selectionStart, e: a.selectionEnd };
}
function evAfterRender(keep) {
  if (keep) { const el = document.querySelector(`#banners [data-evf="${CSS.escape(keep.id)}"]`); if (el) { el.focus({ preventScroll: true }); if (keep.s != null && el.setSelectionRange) try { el.setSelectionRange(keep.s, keep.e); } catch {} } }
  const pn = evPending; if (!pn) return;
  const r = S.reqs[pn.rid];
  if (pn.mode === "resubmit" && r?.state === "assessing") { document.querySelector(`#banners [data-ev="${CSS.escape(pn.rid)}"]`)?.focus(); evPending = null; $("#eval-live").textContent = tr("eval.resubmitted"); }
  else if (pn.mode === "done" && r && !evList().some((x) => x.rid === pn.rid)) {
    evPending = null;
    const next = document.querySelector("#banners .ev-ta") || document.querySelector("#banners .ev [tabindex]");
    const fab = $("#cmd-fab"); (next || (fab.offsetParent ? fab : $("#cmd-text")))?.focus();
  }
}
function evRefresh() { bannerKey = ""; renderBanners(); }
async function evAct(rid, action, extra = {}) {
  const r = S.reqs[rid], ui = (evUi[rid] ||= {}); if (!r || ui.busy) return;
  ui.busy = true; ui.err = ""; ui.arm = false; clearTimeout(evArmTimer); evRefresh();
  const who = evTarget(r);
  try {
    await api(`/api/runs/${encodeURIComponent(S.runId)}/requirements/${encodeURIComponent(rid)}`, { action, ...extra });
    ui.busy = false;
    evPending = { rid, mode: action === "revise" ? "resubmit" : "done" };
    if (action === "revise") delete evDraft[evDraftKey(r)];
    if (action === "override") showToast(tr("eval.proceeded", { who }));
    if (action === "cancel") showToast(tr("eval.cancelled", { who }));
    evRefresh();
    setTimeout(() => { if (evPending?.rid === rid) evPending = null; }, 4000);
  } catch (err) {
    ui.busy = false;
    if (err.status === 409) { ui.err = tr("eval.alreadyDone"); setTimeout(() => { if (S?.reqs[rid]) { S.reqs[rid].hidden = true; evRefresh(); } }, 1500); }   // 409: already handled
    else ui.err = tr("eval.fail", { msg: err.message });
    evRefresh();
    if (!r.hidden) document.querySelector(`#banners [data-ev="${CSS.escape(rid)}"] .field-error`)?.focus?.();
  }
}
$("#banners").addEventListener("input", (e) => {
  const ta = e.target.closest(".ev-ta"); if (!ta || !S) return;
  const r = S.reqs[ta.dataset.rid]; if (r) evDraft[evDraftKey(r)] = ta.value;
  ta.removeAttribute("aria-invalid"); const er = $(`#ev-e-${CSS.escape(ta.dataset.rid)}`); if (er && !evUi[ta.dataset.rid]?.err) er.textContent = "";
});
$("#banners").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && e.target.closest(".ev-ta")) { e.preventDefault(); e.target.closest("form").requestSubmit(); }
});
$("#banners").addEventListener("submit", (e) => {
  const f = e.target.closest("[data-ev-form]"); if (!f || !S) return;
  e.preventDefault();
  const rid = f.dataset.evForm, ta = f.querySelector(".ev-ta"), { title, detail } = splitTask(ta.value);
  if (title.length < 2) { f.querySelector(".field-error").textContent = tr("eval.tooShort"); ta.setAttribute("aria-invalid", "true"); ta.focus(); return; }
  evAct(rid, "revise", { title, detail });
});
$("#banners").addEventListener("click", (e) => {
  const more = e.target.closest("[data-ev-more]");
  if (more) { const k = more.dataset.evMore; evOpen.has(k) ? evOpen.delete(k) : evOpen.add(k); evRefresh(); return; }
  const go = e.target.closest("[data-ev-proceed]"); if (go && S) { evAct(go.dataset.evProceed, "override"); return; }
  const c = e.target.closest("[data-ev-cancel]"); if (!c || !S) return;
  const rid = c.dataset.evCancel, ui = (evUi[rid] ||= {});
  if (!ui.arm) {   // Cancelling discards the original text: the first click only arms "click again to confirm", which resets after 3 seconds
    ui.arm = true; evRefresh(); $("#eval-live").textContent = tr("eval.cancelLive");
    clearTimeout(evArmTimer); evArmTimer = setTimeout(() => { ui.arm = false; if (S) evRefresh(); }, 3000);
    return;
  }
  evAct(rid, "cancel");
});

/* ------------------------------------------------------------ Confirmation dialog (disable, delete) */
// action is the async operation run on confirm; if it throws, the message is shown in the dialog and it stays open. Returns true on success
function askDlg({ title, body, okText, danger = true, noOk = false, cancelText, action }) {
  const dlg = $("#confirm-dlg"), ok = $("#confirm-ok"), cancel = $("#confirm-cancel"), back = document.activeElement;
  $("#confirm-title").textContent = title; $("#confirm-body").textContent = body; $("#confirm-error").textContent = "";
  ok.hidden = noOk; ok.disabled = false; ok.textContent = okText || ""; ok.className = danger ? "danger" : "primary";
  cancel.textContent = cancelText || tr("rolef.cancel");
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; ok.onclick = cancel.onclick = null; dlg.removeEventListener("close", onClose); if (dlg.open) dlg.close(); resolve(v); };
    const onClose = () => finish(false);
    dlg.addEventListener("close", onClose);
    cancel.onclick = () => finish(false);
    ok.onclick = async () => {
      ok.disabled = true; ok.setAttribute("aria-busy", "true");
      try { await action(); finish(true); }
      catch (err) { $("#confirm-error").textContent = err.message; ok.disabled = false; ok.removeAttribute("aria-busy"); }
    };
    dlg.showModal(); cancel.focus();   // Destructive action: initial focus on Cancel
  }).then((v) => { setTimeout(() => (back?.isConnected ? back.focus() : null), 0); return v; });
}

/* ------------------------------------------------------------ Role management page */
const RP = { data: null, err: "", filter: "all", key: null, cur: null, curErr: "", dirty: false, focus: "", busy: {}, rowErr: {}, perm: "readonly", prev: null };
const rname = (k, r) => roleLabel(k, r?.name);
const rdesc = (k) => roleDesc(k);
const limits = () => RP.data?.limits || {};
const customCount = () => Object.values(RP.data?.roles || {}).filter((r) => r.is_custom).length;
function rolesSyncMeta() { for (const [k, v] of Object.entries(RP.data.roles)) metaFromView(k, v); for (const k of Object.keys(meta.roles)) if (!RP.data.roles[k]) delete meta.roles[k]; }
function rolesStatus(text) { $("#roles-status").textContent = text || ""; }
async function loadRoles() {
  try { RP.data = await api("/api/roles"); RP.err = ""; rolesSyncMeta(); AP.opts = { models: RP.data.models, efforts: RP.data.efforts, limits: RP.data.limits }; }
  catch (err) { RP.err = err.message; }
  if ($("#roles").hidden) return;
  renderRolesHead(); renderRolesList();
  // Re-render the detail pane only when needed: background refreshes must not wipe a form being filled in
  if (!RP.key || (RP.key === "new" && !$("#new-role")) || (RP.key !== "new" && !$("#rd-form"))) renderRoleDetail();
  if (RP.key === "new") focusRoles();
}
async function openRoles(sub) {
  const prev = RP.key;
  Object.assign(RP, { key: sub || null, cur: null, curErr: "", dirty: false, prev });
  document.title = `${tr("roles.title")} · ${tr("app.title")}`;
  const from = JSON.parse(sessionStorage.getItem("rolesFrom") || "null"), a = $("#roles-from");
  a.hidden = !from; if (from) { a.href = from.hash; a.textContent = tr("roles.backProject", { name: from.name || "" }); }
  $("#roles-cols").classList.toggle("has-detail", !!sub);
  if (!RP.focus && !sub) RP.focus = prev && prev !== "new" ? "row:" + prev : "h1";
  renderRolesHead(); renderRolesList(); renderRoleDetail();
  if (sub && sub !== "new") loadRoleDetail(sub);
  if (!RP.data) await loadRoles(); else loadRoles();
  if (sub === "new") focusRoles();
  if (!sub) focusRoles();
}
function focusRoles() {
  const f = RP.focus; RP.focus = ""; if (!f) return;
  requestAnimationFrame(() => {
    if (f === "h1") $("#roles-h").focus({ preventScroll: true });
    else if (f === "detail") $("#roles-detail-pane h2")?.focus({ preventScroll: true });
    else if (f === "listh") $("#roles-list-h")?.focus({ preventScroll: true });
    else if (f.startsWith("row:")) ($(`#roles-list-pane a[data-k="${CSS.escape(f.slice(4))}"]`) || $("#roles-h")).focus({ preventScroll: true });
  });
}
async function loadRoleDetail(key) {
  try { const v = await api(`/api/roles/${encodeURIComponent(key)}`); if (RP.key !== key) return; RP.cur = v; RP.curErr = ""; if (RP.data) { RP.data.roles[key] = v; metaFromView(key, v); } }
  catch (err) { if (RP.key !== key) return; RP.curErr = err.message; }
  renderRolesList(); renderRoleDetail();
  if (RP.key === key) { RP.focus = RP.focus || "detail"; focusRoles(); }
}
function renderRolesHead() {
  const d = RP.data, roles = Object.entries(d?.roles || {});
  const n = { all: roles.length, builtin: roles.filter(([, r]) => r.is_builtin).length, custom: roles.filter(([, r]) => r.is_custom).length, disabled: roles.filter(([, r]) => !r.enabled).length };
  const items = [["all", "roles.fAll"], ["builtin", "roles.fBuiltin"], ["custom", "roles.fCustom"], ["disabled", "roles.fDisabled"]];
  const box = $("#roles-filter");
  box.innerHTML = items.map(([k, key]) => `<button type="button" role="radio" aria-checked="${RP.filter === k}" tabindex="${RP.filter === k ? 0 : -1}" data-f="${k}">${esc(tr(key, { n: n[k] }))}</button>`).join("");
  const full = d && customCount() >= (limits().max_custom || 8);
  $("#roles-new").disabled = !!full; $("#roles-new").setAttribute("aria-describedby", "roles-new-note");
  $("#roles-new-note").textContent = full ? tr("roles.max", { n: limits().max_custom || 8 }) : "";
}
$("#roles-filter").addEventListener("click", (e) => { const b = e.target.closest("[data-f]"); if (b) { RP.filter = b.dataset.f; renderRolesHead(); renderRolesList(); $(`#roles-filter [data-f="${RP.filter}"]`).focus(); } });
$("#roles-filter").addEventListener("keydown", (e) => {
  const bs = [...$("#roles-filter").querySelectorAll("[data-f]")], i = bs.findIndex((b) => b.dataset.f === RP.filter);
  const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (!d) return;
  e.preventDefault(); const nb = bs[(i + d + bs.length) % bs.length]; RP.filter = nb.dataset.f; renderRolesHead(); renderRolesList(); $(`#roles-filter [data-f="${RP.filter}"]`).focus();
});
$("#roles-new").addEventListener("click", () => { location.hash = "#/roles/new"; RP.focus = "detail"; });
function roleRow(k, r) {
  const sel = RP.key === k, blocked = !!r.disable_blocked, busy = !!RP.busy[k], name = rname(k, r);
  const chips = [r.is_custom ? `<span class="chip cus">${esc(tr("roles.custom"))}</span>` : `<span class="chip">${esc(tr("roles.builtin"))}</span>`,
    r.internal ? `<span class="chip">${esc(tr("roles.internal"))}</span>` : "", !r.enabled ? `<span class="chip off">${esc(tr("roles.disabledChip"))}</span>` : "",
    (r.changed || []).length ? `<span class="chip changed">${esc(tr("ap.changed"))}</span>` : "", `<span class="chip">${esc(tr(r.on_demand ? "roles.onDemand" : "roles.resident"))}</span>`].join("");
  return `<li class="rrow${r.enabled ? "" : " off"}${sel ? " sel" : ""}">
    <div class="rr-top"><a class="rr-name" data-k="${esc(k)}" href="#/roles/${encodeURIComponent(k)}"${sel ? ' aria-current="page"' : ""}>${esc(name)}</a>${chips}
      <span class="rr-act"><button type="button" class="small${r.enabled ? "" : " primary"}" data-rtoggle="${esc(k)}" data-src="list" aria-label="${esc(tr(r.enabled ? "roles.disableAria" : "roles.enableAria", { name }))}"
        ${blocked || busy ? "disabled" : ""}${blocked ? ` aria-describedby="rr-note-${esc(k)}"` : ""}${busy ? ' aria-busy="true"' : ""}>${esc(tr(r.enabled ? "roles.disable" : "roles.enable"))}</button></span></div>
    ${blocked ? `<p class="muted rr-note" id="rr-note-${esc(k)}">${esc(tr("roles.leadNoDisable"))}</p>` : ""}
    <p class="rr-desc" title="${esc(rdesc(k))}">${esc(rdesc(k))}</p>
    ${r.internal ? `<p class="muted rr-note">${esc(tr("roles.internalNote"))}</p>` : ""}
    <p class="rr-meta">${esc(r.model_label || modelName(r.current?.model))} · ${esc(tr(permKey(r.permission)))} · <span class="num">${esc(tr("roles.key", { key: k }))}</span></p>
    ${RP.rowErr[k] ? `<p class="error" role="alert">${esc(RP.rowErr[k])}</p>` : ""}</li>`;
}
function renderRolesList() {
  const pane = $("#roles-list-pane"), d = RP.data;
  let html = `<h2 class="sr-only" id="roles-list-h" tabindex="-1">${esc(tr("roles.listAria"))}</h2>`;
  if (!d) html += RP.err ? `<p class="error" role="alert">${esc(tr("roles.loadFail", { msg: RP.err }))} <button type="button" class="small" data-roles-retry>${esc(tr("roles.retry"))}</button></p>`
    : `<p class="muted pad" aria-busy="true">${esc(tr("roles.loading"))}</p>`;
  else {
    const list = Object.entries(d.roles).filter(([, r]) => RP.filter === "all" || (RP.filter === "builtin" ? r.is_builtin : RP.filter === "custom" ? r.is_custom : !r.enabled));
    if (RP.err) html += `<p class="error" role="alert">${esc(tr("roles.refreshFail", { msg: RP.err }))}</p>`;
    html += list.length ? `<ul class="rlist">${list.map(([k, r]) => roleRow(k, r)).join("")}</ul>`
      : `<p class="muted pad">${esc(tr(RP.filter === "custom" ? "roles.emptyCustom" : "roles.emptyDisabled"))}</p>${RP.filter === "custom" ? `<p class="pad"><button type="button" class="primary" data-roles-newbtn>${esc(tr("roles.new"))}</button></p>` : ""}`;
  }
  const ae = document.activeElement, keep = ae?.dataset?.rtoggle ? { k: ae.dataset.rtoggle, src: ae.dataset.src } : null;
  pane.innerHTML = html;
  if (keep && keep.src === "list") $(`#roles-list-pane [data-rtoggle="${CSS.escape(keep.k)}"]`)?.focus({ preventScroll: true });
}
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-roles-retry]")) { RP.err = ""; renderRolesList(); loadRoles(); }
  if (e.target.closest("[data-roles-newbtn]")) { location.hash = "#/roles/new"; RP.focus = "detail"; }
  const t = e.target.closest("[data-rtoggle]"); if (t && !$("#roles").hidden) toggleRole(t.dataset.rtoggle, t.dataset.src);
  if (e.target.closest("[data-role-delete]")) deleteRole(RP.key);
  if (e.target.closest("[data-roles-retry-detail]")) { RP.curErr = ""; renderRoleDetail(); loadRoleDetail(RP.key); }
});
async function toggleRole(k, src) {
  const r = RP.data.roles[k], name = rname(k, r); if (!r || RP.busy[k]) return;
  rolesStatus(""); RP.rowErr[k] = "";
  const refocus = () => { renderRolesList(); renderRoleDetail(); requestAnimationFrame(() => $(`[data-rtoggle="${CSS.escape(k)}"][data-src="${src}"]`)?.focus({ preventScroll: true })); };
  if (r.enabled) {
    let active = r.active_members || 0;
    try { const v = await api(`/api/roles/${encodeURIComponent(k)}`); active = v.active_members || 0; RP.data.roles[k] = v; } catch {}
    if (active > 0) {
      const ok = await askDlg({ title: tr("rolef.disableTitle", { name }), body: tr("rolef.disableBody", { n: active, name }), okText: tr("roles.disable"), action: () => doToggle(k, false, name) });
      refocus(); return;
    }
  }
  RP.busy[k] = true; renderRolesList();
  try { await doToggle(k, !r.enabled, name); } catch (err) { RP.rowErr[k] = tr(r.enabled ? "rolef.toggleFail" : "rolef.enableFail", { msg: err.message }); }
  RP.busy[k] = false; refocus();
}
async function doToggle(k, enable, name) {
  const v = await api(`/api/roles/${encodeURIComponent(k)}/enabled`, { enabled: enable });
  RP.data.roles[k] = v; if (RP.cur && RP.key === k) RP.cur = v; metaFromView(k, v);
  const n = ((enable ? v.resumed : v.interrupted) || []).length;
  rolesStatus(enable ? (n ? tr("rolef.enabledResumed", { name, n }) : tr("rolef.enabled", { name })) : tr("rolef.disabled", { name }));
  renderRolesHead();
}
async function deleteRole(k) {
  const name = rname(k, RP.data.roles[k]); let active = RP.cur?.active_members || 0;
  rolesStatus("");
  try { const v = await api(`/api/roles/${encodeURIComponent(k)}`); active = v.active_members || 0; } catch {}
  const busy = active > 0;
  const ok = await askDlg({ title: tr("rolef.deleteTitle", { name }), body: busy ? tr("rolef.deleteBusy", { n: active, name }) : tr("rolef.deleteBody"), okText: tr("rolef.deleteBtn"), noOk: busy, cancelText: busy ? tr("rolef.gotIt") : undefined,
    action: async () => { await api(`/api/roles/${encodeURIComponent(k)}`, undefined, "DELETE"); } });
  if (!ok) return;
  delete RP.data.roles[k]; delete meta.roles[k]; RP.dirty = false; RP.focus = "listh";
  rolesStatus(tr("rolef.deleted", { name })); location.hash = "#/roles";
}
function roleChips(k, r) {
  return [r.is_custom ? `<span class="chip cus">${esc(tr("roles.custom"))}</span>` : `<span class="chip">${esc(tr("roles.builtin"))}</span>`, r.internal ? `<span class="chip">${esc(tr("roles.internal"))}</span>` : "",
    !r.enabled ? `<span class="chip off">${esc(tr("roles.disabledChip"))}</span>` : "", `<span class="chip">${esc(tr(r.on_demand ? "roles.onDemand" : "roles.resident"))}</span>`].join("");
}
function renderRoleDetail() {
  const pane = $("#roles-detail-pane"), k = RP.key;
  $("#roles-cols").classList.toggle("has-detail", !!k);
  const back = `<p class="back-link"><a href="#/roles" id="roles-back">${esc(tr("roles.back"))}</a></p>`;
  if (!k) { pane.innerHTML = `<p class="muted pad">${esc(tr("roles.pickOne"))}</p>`; return; }
  if (k === "new") { renderNewRole(pane, back); return; }
  if (RP.curErr) { pane.innerHTML = `${back}<p class="error pad" role="alert">${esc(tr("roles.detailFail", { msg: RP.curErr }))} <button type="button" class="small" data-roles-retry-detail>${esc(tr("roles.retry"))}</button></p>`; return; }
  const r = RP.cur;
  if (!r || !RP.data) { pane.innerHTML = `${back}<p class="muted pad" aria-busy="true">${esc(tr("roles.loadingDetail"))}</p>`; return; }
  const opts = { models: RP.data.models, efforts: RP.data.efforts, limits: RP.data.limits }, name = rname(k, r), ro = r.write_policy === "readonly";
  const blocked = !!r.disable_blocked;
  pane.innerHTML = `${back}<div class="rd">
    <h2 tabindex="-1" id="rd-h">${esc(name)}</h2>
    <p class="rd-chips">${roleChips(k, r)} <span class="num muted">${esc(tr("roles.key", { key: k }))}</span></p>
    ${r.internal ? `<p class="muted">${esc(tr("roles.internalNote"))}</p>` : ""}
    ${r.enabled ? "" : `<p class="muted warn-text">${esc(tr("roles.disabledNote"))}</p>`}
    <p class="muted">${esc(tr("ap.roleNote", { policy: tr(ro ? "ap.policyRo" : "ap.policyOpen") }))}</p>
    ${r.is_custom ? `<p class="muted">${esc(tr("rolef.permShown", { perm: tr(permKey(r.permission)) }))}</p>` : ""}
    ${roleFormHtml(r, { id: "rd-form", opts })}
    <section class="ap-sec danger-zone"><h3>${esc(tr("rolef.dangerH"))}</h3>
      <p class="muted">${esc(tr("rolef.toggleNote"))}</p>
      <div class="row"><button type="button" class="small${r.enabled ? "" : " primary"}" data-rtoggle="${esc(k)}" data-src="detail" ${blocked ? "disabled" : ""}>${esc(tr(r.enabled ? "roles.disable" : "roles.enable"))}</button>
        ${blocked ? `<span class="muted">${esc(tr("roles.leadNoDisable"))}</span>` : ""}</div>
      ${r.is_custom ? `<div class="row"><button type="button" class="danger" data-role-delete ${r.deletable === false ? 'disabled aria-describedby="rd-delnote"' : ""}>${esc(tr("rolef.delete"))}</button>
        ${r.deletable === false ? `<span class="muted" id="rd-delnote">${esc(tr("rolef.deleteBusy", { n: r.active_members, name }))}</span>` : ""}</div>` : `<p class="muted">${esc(tr("rolef.builtinNoDelete"))}</p>`}
    </section></div>`;
  const f = $("#rd-form"), dirtyEl = f.querySelector("[data-role-dirty]");
  roleFormBind(f, r, { limits: opts.limits, onDirty: () => { RP.dirty = true; dirtyEl.textContent = tr("rolef.dirty"); },
    onDone: async (v, text) => { RP.dirty = false; RP.data.roles[k] = v; RP.cur = v; metaFromView(k, v); renderRolesList(); renderRoleDetail(); const m = $("#rd-form [data-role-msg]"); if (m) m.textContent = text; } });
}
/* ---- New custom role ---- */
const NEW_FIELDS = ["key", "name", "description", "system"];
function renderNewRole(pane, back) {
  const lim = limits(), d = RP.data; RP.perm = "readonly";
  if (!d) { pane.innerHTML = `${back}<p class="muted pad" aria-busy="true">${esc(tr("roles.loading"))}</p>`; return; }
  const fld = (name, label, hint, ctl, count) => `<div class="fld"><label for="nf-${name}">${label}${count ? ` <span class="muted num" id="nc-${name}"></span>` : ""}</label>${ctl}
    ${hint ? `<p class="hint" id="nh-${name}">${esc(hint)}</p>` : ""}<p class="error field-error" id="ne-${name}"></p></div>`;
  const ds = (n) => `aria-describedby="nh-${n} ne-${n}"`;
  pane.innerHTML = `${back}<form id="new-role" class="stack-form" novalidate><h2 tabindex="-1">${esc(tr("rolef.newTitle"))}</h2>
    <p class="muted">${esc(tr("rolef.newNote"))}</p>
    <p class="error" id="new-summary" role="alert" tabindex="-1"></p>
    ${fld("key", esc(tr("rolef.key")), tr("rolef.keyHint"), `<input id="nf-key" name="key" class="code" maxlength="24" autocapitalize="off" spellcheck="false" autocomplete="off" required ${ds("key")}>`)}
    ${fld("name", esc(tr("rolef.name")), tr("rolef.nameHint"), `<input id="nf-name" name="name" maxlength="${lim.name_max || 20}" autocomplete="off" required ${ds("name")}>`)}
    ${fld("description", esc(tr("rolef.desc", { max: lim.description_max || 400 })), tr("rolef.descHint"), `<textarea id="nf-description" name="description" rows="2" ${ds("description")}></textarea>`, true)}
    <fieldset class="perm"><legend>${esc(tr("rolef.perm"))}</legend>
      <div class="perm-cards" role="radiogroup" aria-label="${esc(tr("rolef.perm"))}" aria-describedby="perm-fixed">
        <button type="button" role="radio" class="role-card" aria-checked="true" tabindex="0" data-perm="readonly"><span class="rc-top"><strong>${esc(tr("roles.perm.readonly"))}</strong></span><span class="rc-desc">${esc(tr("rolef.permRoD"))}</span></button>
        <button type="button" role="radio" class="role-card" aria-checked="false" tabindex="-1" data-perm="open"><span class="rc-top"><strong>${esc(tr("roles.perm.open"))}</strong></span><span class="rc-desc">${esc(tr("rolef.permOpenD"))}</span></button>
      </div><p class="hint" id="perm-fixed">${esc(tr("rolef.permFixed"))}</p></fieldset>
    <div class="ap-pair">
      <label>${esc(L.FIELD.model.charAt(0).toUpperCase() + L.FIELD.model.slice(1))}<select name="model">${Object.entries(d.models).map(([k, n]) => opt(k, "claude-sonnet-5-5", n)).join("")}</select></label>
      <label>${esc(L.FIELD.effort.charAt(0).toUpperCase() + L.FIELD.effort.slice(1))}<select name="effort">${opt("", "", tr("ap.default"))}${d.efforts.map((k) => opt(k, "", k)).join("")}</select></label>
    </div>
    <label class="check"><input type="checkbox" name="on_demand" checked><span>${esc(tr("rolef.onDemand"))}</span></label><p class="hint" id="od-hint">${esc(tr("rolef.onDemandOn"))}</p>
    ${fld("system", esc(tr("rolef.system", { max: lim.system_max || 20000 })), tr("rolef.systemHint"), `<textarea id="nf-system" name="system" rows="14" class="code" spellcheck="false" ${ds("system")}></textarea>`, true)}
    <p class="error" id="new-formerr" role="alert" tabindex="-1"></p>
    <div class="row save-row"><button class="primary" type="submit" id="new-submit">${esc(tr("rolef.create"))}</button><a class="btn-link" href="#/roles">${esc(tr("rolef.cancel"))}</a></div></form>`;
  const f = $("#new-role");
  const count = (n, max) => { const el = $("#nc-" + n); if (el) el.textContent = tr("rolef.count", { n: f[n].value.length, max }); };
  count("description", lim.description_max || 400); count("system", lim.system_max || 20000);
  const check = () => {
    const errs = {}, key = f.key.value, name = f.name.value.trim(), desc = f.description.value, sys = f.system.value;
    let re = null; try { re = new RegExp(lim.key_pattern || "^[a-z][a-z0-9_-]{1,23}$"); } catch {}
    if (!re || !re.test(key)) errs.key = tr("rolef.errKeyFmt"); else if (/^(user|project|lead|all|system|any|new)$/.test(key) || /^t\d+$/.test(key)) errs.key = tr("rolef.errKeyReserved", { key }); else if (d.roles[key]) errs.key = tr("rolef.errKeyDup", { key });
    if (!name || name.length > (lim.name_max || 20)) errs.name = tr("rolef.errName", { max: lim.name_max || 20 });
    else if (Object.values(d.roles).some((r) => String(r.name).trim().toLowerCase() === name.toLowerCase())) errs.name = tr("rolef.errNameDup", { name });
    if (!desc.trim()) errs.description = tr("rolef.errDescEmpty"); else if (desc.length > (lim.description_max || 400)) errs.description = tr("rolef.errDesc", { max: lim.description_max || 400, n: desc.length });
    if (!sys.trim() || sys.length > (lim.system_max || 20000)) errs.system = tr("rolef.errSystem", { max: lim.system_max || 20000 });
    return errs;
  };
  const show = (n, msg) => { const el = $("#ne-" + n), inp = f[n]; if (!el) return; el.textContent = msg || ""; msg ? inp.setAttribute("aria-invalid", "true") : inp.removeAttribute("aria-invalid"); };
  for (const n of NEW_FIELDS) {
    f[n].addEventListener("blur", () => show(n, check()[n]));
    f[n].addEventListener("input", () => { RP.dirty = true; if (n === "description") count(n, lim.description_max || 400); if (n === "system") count(n, lim.system_max || 20000); if (f[n].getAttribute("aria-invalid")) show(n, check()[n]); });
  }
  f.addEventListener("input", () => { RP.dirty = true; });
  f.on_demand.addEventListener("change", () => { $("#od-hint").textContent = tr(f.on_demand.checked ? "rolef.onDemandOn" : "rolef.onDemandOff"); });
  const setPerm = (v, focus) => {
    RP.perm = v; f.querySelectorAll("[data-perm]").forEach((b) => { const on = b.dataset.perm === v; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
    RP.dirty = true;
  };
  f.querySelector(".perm-cards").addEventListener("click", (e) => { const b = e.target.closest("[data-perm]"); if (b) setPerm(b.dataset.perm); });
  f.querySelector(".perm-cards").addEventListener("keydown", (e) => {
    const dlt = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (!dlt) return;
    e.preventDefault(); setPerm(RP.perm === "readonly" ? "open" : "readonly", true);
  });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errs = check(), bad = NEW_FIELDS.filter((n) => errs[n]);
    for (const n of NEW_FIELDS) show(n, errs[n]);
    $("#new-formerr").textContent = "";
    $("#new-summary").textContent = bad.length ? tr("rolef.errCount", { n: bad.length }) : "";
    if (bad.length) { f[bad[0]].focus(); return; }
    const btn = $("#new-submit"), ctl = [...f.querySelectorAll("input,textarea,select")];
    btn.disabled = true; btn.textContent = tr("rolef.creating"); ctl.forEach((c) => { if (c.type === "checkbox" || c.tagName === "SELECT") c.disabled = true; else c.readOnly = true; });
    const body = { key: f.key.value, name: f.name.value.trim(), description: f.description.value, system: f.system.value, model: f.model.value, effort: f.effort.value || null,
      permission: RP.perm, on_demand: f.on_demand.checked };
    try {
      const v = await api("/api/roles", body);
      RP.dirty = false; rolesStatus(tr("rolef.created", { name: v.name }));
      await refreshMeta(); await loadRoles(); RP.focus = "detail"; location.hash = "#/roles/" + encodeURIComponent(v.key);
    } catch (err) {
      btn.disabled = false; btn.textContent = tr("rolef.create"); ctl.forEach((c) => { c.readOnly = false; c.disabled = false; });
      const fe = $("#new-formerr"); fe.textContent = tr("rolef.formError", { msg: err.message }); fe.focus();
    }
  });
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("#roles").hidden && !RP.dirty && RP.key !== "new") loadRoles(); });

/* ------------------------------------------------------------ Startup */
(async () => {
  meta = await api("/api/meta").catch(() => meta);
  // Default to a real run when credentials exist; remember the last choice
  const saved = localStorage.getItem("swarm.mode");
  const defMode = saved && meta.modes[saved] ? saved : (meta.modes.claude && (meta.auth_ok ?? (meta.auth && meta.auth !== LEGACY.noAuth)) ? "claude" : "demo");
  $("#mode").addEventListener("change", (e) => localStorage.setItem("swarm.mode", e.target.value));
  fillStatic(defMode);
  route();
})();
// Dropdowns and notes that depend on /api/meta: filled once at startup and again on language change (keeping the current selection)
function fillStatic(cur) {
  const mode = cur || $("#mode").value, stack = $("#stack").value;
  $("#mode").innerHTML = Object.entries(meta.modes).map(([k, v]) => `<option value="${esc(k)}" ${k === mode ? "selected" : ""}>${esc((LANG !== "zh" && L.MODES[k]) || v)}</option>`).join("");
  $("#auth-note").textContent = tr("boot.auth", { auth: tPlat(meta.auth) || L.unknown });
  $("#stack").innerHTML = `<option value="">${esc(tr("boot.stackRepo"))}</option>` +
    Object.entries(meta.stacks || {}).map(([k, v]) => `<option value="${esc(k)}">${esc(v.name)}</option>`).join("");
  $("#stack").value = stack;
}
// UI language changed: i18n.js has swapped the static text; clear caches here and re-render the current page
window.addEventListener("langchange", () => {
  projKey = ""; bannerKey = ""; resultsKey = ""; cmdKey = ""; memKey = "";
  fillStatic();
  $("#dim-toggle").textContent = tr("graph.to3d");
  if (P) renderRoster(false);
  route();
  refreshMeta().then(() => fillStatic());   // role names, descriptions and the auth note are localized by the server
});
