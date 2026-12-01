"use strict";

const state = {
  revision: 0,
  pieces: [],
  firings: [],
  draft: null,
  editingPiece: null,
  editingFiring: null,
  checkin: null,          // {plans: [...], summary: {...}} from the server
  checkinPlanId: null,    // selected confirmed plan
};

const $ = (sel) => document.querySelector(sel);
const pieceList = $("#piece-list");
const firingList = $("#firing-list");
const planOutput = $("#plan-output");
const planStatus = $("#plan-status");
const confirmBtn = $("#confirm-btn");
const planBtn = $("#plan-btn");

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function showBanner(message, kind = "info") {
  const el = $("#banner");
  el.textContent = message;
  el.className = "banner " + kind;
  el.hidden = false;
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => { el.hidden = true; }, 6000);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) {
    const err = new Error((data && data.detail) || `请求失败 (${res.status})`);
    err.status = res.status;
    err.code = data && data.code;
    throw err;
  }
  return data;
}

async function loadState() {
  const data = await api("/api/state");
  Object.assign(state, {
    revision: data.revision,
    pieces: data.pieces,
    firings: data.firings,
    lockedPieces: data.locked_pieces,
    lockedFirings: data.locked_firings,
    draft: data.draft,
    confirmed: data.confirmed,
    limits: data.limits,
  });
  render();
  // Check-in data is independent of the material revision; failure to load it
  // must never blank the rest of the page.
  await loadCheckin().catch(() => {});
}

function render() {
  $("#revision-badge").textContent = `版本 ${state.revision}`;
  $("#piece-count").textContent = `${state.pieces.length} / ${state.limits ? state.limits.pieces : 8}`;
  $("#firing-count").textContent = `${state.firings.length} / ${state.limits ? state.limits.firings : 3}`;
  renderPieces();
  renderFirings();
  renderPlan();
  renderLocked();
  renderCheckin();
}

function renderPieces() {
  if (!state.pieces.length) {
    pieceList.innerHTML = '<div class="empty">还没有待烧作品。</div>';
  } else {
    pieceList.innerHTML = state.pieces.map((p) => `
      <div class="row">
        <div class="row-main">
          <span class="row-title">${escapeHtml(p.name)}</span>
          <span class="row-sub">${p.kiln_slots} 窑位 · ${p.weight_g} g · 曲线 ${escapeHtml(p.curve)} · 釉料 ${escapeHtml(p.glaze_group)} · 交期 ${p.due_date}</span>
        </div>
        <div class="row-actions">
          <button class="small ghost" data-edit-piece="${p.id}">改</button>
          <button class="small ghost danger" data-del-piece="${p.id}">删</button>
        </div>
      </div>`).join("");
  }
  $("#piece-details-label").textContent = state.pieces.length >= (state.limits ? state.limits.pieces : 8)
    ? "+ 添加作品（已达上限）" : "+ 添加作品";
}

function renderFirings() {
  if (!state.firings.length) {
    firingList.innerHTML = '<div class="empty">还没有可用炉次。</div>';
  } else {
    firingList.innerHTML = state.firings.map((f) => `
      <div class="row">
        <div class="row-main">
          <span class="row-title">${f.unload_date} 出炉</span>
          <span class="row-sub">下层 ${f.lower_slots} 窑位 / ${f.lower_load_g} g · 上层 ${f.upper_slots} 窑位 / ${f.upper_load_g} g</span>
        </div>
        <div class="row-actions">
          <button class="small ghost" data-edit-firing="${f.id}">改</button>
          <button class="small ghost danger" data-del-firing="${f.id}">删</button>
        </div>
      </div>`).join("");
  }
  $("#firing-details-label").textContent = state.firings.length >= (state.limits ? state.limits.firings : 3)
    ? "+ 添加炉次（已达上限）" : "+ 添加炉次";
}

function renderPlan() {
  const draft = state.draft;
  if (!draft) {
    planStatus.innerHTML = '<p class="muted">尚无草案。录入作品与炉次后点「生成排单」。</p>';
    planOutput.innerHTML = "";
    confirmBtn.hidden = true;
    return;
  }
  const s = draft.summary;
  const current = draft.current !== false && draft.status === "draft";
  planStatus.innerHTML = `
    <div class="stats">
      <span class="stat">已排 <b>${s.pieces_scheduled}</b> / ${s.pieces_total} 件</span>
      <span class="stat">用炉 <b>${s.firings_used}</b> / ${s.firings_available} 炉</span>
      <span class="stat ${current ? "" : "muted"}">${current ? "当前草案" : "已作废"}</span>
    </div>`;
  confirmBtn.hidden = false;
  confirmBtn.disabled = !current;

  if (!draft.firings.length) {
    planOutput.innerHTML = '<div class="empty">这一版草案没有排入任何作品。</div>';
  } else {
    planOutput.innerHTML = draft.firings.map((f) => `
      <div class="firing-block">
        <div class="firing-head">
          <span class="tag">${f.unload_date} 出炉</span>
          <span>曲线 ${escapeHtml(f.curve)} · 釉料 ${escapeHtml(f.glaze_group)}</span>
        </div>
        <div class="layers">
          ${layerHtml("下层", f.lower)}
          ${layerHtml("上层", f.upper)}
        </div>
      </div>`).join("");
  }
  if (draft.unscheduled.length) {
    planOutput.innerHTML += `
      <div class="unscheduled">
        <h3 style="font-size:13.5px;margin:6px 0 0">未排作品</h3>
        <ul>${draft.unscheduled.map((p) => `
          <li>${escapeHtml(p.piece_name)}（交期 ${p.due_date}）— ${escapeHtml(p.reason || "未排入")}</li>`).join("")}
        </ul>
      </div>`;
  }
}

function layerHtml(label, layer) {
  const slotsOver = layer.slots_used > layer.slots_cap;
  const loadOver = layer.load_used > layer.load_cap;
  const chips = layer.pieces.length
    ? layer.pieces.map((p) => `<span class="chip">${escapeHtml(p.piece_name)} · ${p.kiln_slots}位/${p.weight_g}g</span>`).join("")
    : '<span class="muted" style="font-size:12.5px">空</span>';
  return `
    <div class="layer">
      <h3>${label}</h3>
      <div class="cap ${slotsOver || loadOver ? "over" : ""}">
        窑位 ${layer.slots_used}/${layer.slots_cap} · 载重 ${layer.load_used}/${layer.load_cap} g
      </div>
      <div class="chips">${chips}</div>
    </div>`;
}

function renderLocked() {
  const lockedPieces = state.lockedPieces || [];
  const lockedFirings = state.lockedFirings || [];
  const card = $("#locked-card");
  const confirmed = state.confirmed || [];
  if (!lockedPieces.length && !lockedFirings.length && !confirmed.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const plans = (confirmed || []).map((plan) => {
    const pieceNames = (plan.scheduled || []).map((s) => escapeHtml(s.piece_name)).join("、");
    return `<div class="locked-plan">
      <b>草案 #${plan.id}</b> 确认于 ${plan.confirmed_at || "?"}<br>
      <span class="muted">锁定作品：</span>${pieceNames || "无"}<br>
      <span class="muted">锁定炉次：</span>${(plan.firings || []).length ? plan.firings.map((f) => f.unload_date + " 出炉").join("、") : "无"}
    </div>`;
  }).join("");
  $("#locked-list").innerHTML = plans || '<div class="empty">没有已确认的排单。</div>';
}

// ---------------------------------------------------------------- check-in
// Offline-first unload check-in.  Every tap is written to localStorage first
// (so a page that is already open keeps working without network), then the
// queue is flushed in entry order.  report_id / resolution_id are generated
// once per entry so the server can de-duplicate re-sends.
const QUEUE_KEY = "kiln.checkin.queue.v1";
const CHECKIN_CACHE_KEY = "kiln.checkin.cache.v1";
const LAYER_LABEL = { lower: "下层", upper: "上层" };

function readQueue() {
  try {
    const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}
function writeQueue(queue) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(queue)); } catch { /* full/blocked */ }
}
function newId(prefix) {
  if (window.crypto && window.crypto.randomUUID) return `${prefix}-${window.crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
function queueFor(planId) { return readQueue().filter((q) => q.plan_id === planId); }
function enqueue(entry) {
  const queue = readQueue();
  queue.push(entry);
  writeQueue(queue);
  return entry;
}
function removeFromQueue(ids) {
  const drop = new Set(ids);
  writeQueue(readQueue().filter((q) => !drop.has(q.id)));
}
function cacheCheckin(data) {
  try { localStorage.setItem(CHECKIN_CACHE_KEY, JSON.stringify(data)); } catch { /* ignore */ }
}
function cachedCheckin() {
  try { return JSON.parse(localStorage.getItem(CHECKIN_CACHE_KEY) || "null"); } catch { return null; }
}

function renderCheckin() {
  const card = $("#checkin-card");
  const data = state.checkin || cachedCheckin();
  if (!data || !data.plans || !data.plans.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const plans = data.plans;
  const select = $("#checkin-plan-select");
  const known = plans.some((p) => p.plan_id === state.checkinPlanId);
  if (!known) state.checkinPlanId = plans[0].plan_id;
  const selected = plans.find((p) => p.plan_id === state.checkinPlanId) || plans[0];

  select.innerHTML = plans.map((p) =>
    `<option value="${p.plan_id}" ${p.plan_id === selected.plan_id ? "selected" : ""}>` +
    `排单 #${p.plan_id}（${p.confirmed_at || "已确认"}）${p.summary.complete ? " · 点收齐全" : ""}</option>`
  ).join("");

  const s = selected.summary;
  const queuedCount = queueFor(selected.plan_id).length;
  $("#checkin-summary").innerHTML = `
    <span class="stat">已入账 <b>${s.pieces_accounted}</b> / ${s.pieces_total} 件</span>
    <span class="stat ${s.complete ? "ok" : "warn"}">${s.complete ? "✔ 点收齐全" : "点收未齐"}</span>
    <span class="stat ${s.pending_review.length ? "warn" : ""}">待核对 <b>${s.pending_review.length}</b></span>
    <span class="stat">与排单不符 ${s.layer_mismatch.length}</span>
    ${queuedCount ? `<span class="stat warn">待传 <b>${queuedCount}</b></span>` : ""}
    <span class="stat">不齐原因 ${s.unchecked.length ? "有未点收" : s.pending_review.length ? "有待核对" : "无"}</span>`;

  $("#checkin-output").innerHTML = selected.firings.map((f) => firingCheckinHtml(selected.plan_id, f)).join("");
  renderIssues(selected);
  renderQueue();

  // Restore previously accounted rows even when refreshed while offline.
  if (!isOnline()) {
    $("#checkin-net").textContent = "离线 · 显示上次已同步结果";
    $("#checkin-net").className = "net-badge offline";
  } else {
    $("#checkin-net").textContent = "在线";
    $("#checkin-net").className = "net-badge online";
  }
}

// Merge the server-side accounted state with reports still queued locally, so
// an offline page shows its own just-entered rows immediately.
function mergedPieceState(planId, firingId, piece) {
  const queue = queueFor(planId);
  const reports = queue.filter(
    (q) => q.kind === "report" && q.firing_id === firingId && q.piece_id === piece.piece_id
  );
  const localResolve = queue.find(
    (q) => q.kind === "resolve" && q.firing_id === firingId && q.piece_id === piece.piece_id
  );
  const layers = new Set(piece.layers_reported);
  reports.forEach((r) => layers.add(r.layer));
  const resolution = piece.resolution || (localResolve ? { confirmed_layer: localResolve.layer, local: true } : null);
  let effective = resolution ? resolution.confirmed_layer : piece.effective_layer;
  if (!effective && layers.size === 1) effective = [...layers][0];
  const pending = !resolution && (layers.size > 1 || piece.pending_review);
  const accounted = piece.accounted || layers.size > 0 || !!localResolve;
  const mismatch = (effective && effective !== piece.planned_layer) ||
    [...layers].some((layer) => layer !== piece.planned_layer);
  return { queue, reports, resolution, layers, effective, pending, accounted, mismatch };
}

function firingCheckinHtml(planId, firing) {
  const rows = firing.pieces.map((piece) => {
    const m = mergedPieceState(planId, firing.firing_id, piece);
    const statusTag = m.resolution
      ? `<span class="tag ok">已核定 ${LAYER_LABEL[m.resolution.confirmed_layer]}${m.resolution.local ? "（待传）" : ""}</span>`
      : m.pending
        ? '<span class="tag warn">待核对</span>'
        : m.effective
          ? `<span class="tag ${m.mismatch ? "warn" : "ok"}">实取 ${LAYER_LABEL[m.effective]}</span>`
          : '<span class="tag muted">未点收</span>';
    const locked = m.resolution ? "disabled" : "";
    const layerBtn = (layer) => {
      const already = m.layers.has(layer);
      return `<button class="small ${already ? "taken" : "ghost"}" data-report-plan="${planId}" data-firing="${firing.firing_id}" data-piece="${piece.piece_id}" data-layer="${layer}" ${locked} ${already && !m.pending ? "disabled" : ""}>取${LAYER_LABEL[layer]}${already ? " ✓" : ""}</button>`;
    };
    const resolveControls = m.pending
      ? `<div class="resolve-box"><span>窑工核定：</span>
          <button class="small confirm" data-resolve-plan="${planId}" data-firing="${firing.firing_id}" data-piece="${piece.piece_id}" data-layer="lower">确为下层</button>
          <button class="small confirm" data-resolve-plan="${planId}" data-firing="${firing.firing_id}" data-piece="${piece.piece_id}" data-layer="upper">确为上层</button></div>`
      : "";
    const queued = m.queue.filter((q) => q.firing_id === firing.firing_id && q.piece_id === piece.piece_id).length
      ? `<span class="mini-queued">待传 ${m.queue.filter((q) => q.firing_id === firing.firing_id && q.piece_id === piece.piece_id).length}</span>`
      : "";
    return `<div class="checkin-row ${m.pending ? "pending" : ""} ${m.mismatch ? "mismatch" : ""}">
      <div class="row-main">
        <span class="row-title">${escapeHtml(piece.piece_name)} ${queued}</span>
        <span class="row-sub">排单层位 ${LAYER_LABEL[piece.planned_layer]} · 状态 ${statusTag}</span>
      </div>
      ${m.mismatch ? '<span class="flag warn">与排单层位不符</span>' : ""}
      <div class="row-actions">${layerBtn("lower")}${layerBtn("upper")}</div>
      ${resolveControls}
    </div>`;
  }).join("");
  // "点收齐全" is judged on accounted (server) records only; local queue
  // entries are shown separately as 待传 and never count as accounted.
  const done = firing.pieces.filter((p) => mergedPieceState(planId, firing.firing_id, p).accounted && p.accounted).length;
  const allDone = firing.pieces.length > 0 && done === firing.pieces.length
    && !firing.pieces.some((p) => p.pending_review);
  return `<div class="firing-block checkin-firing">
    <div class="firing-head">
      <span class="tag">${firing.unload_date} 出炉</span>
      <span>曲线 ${escapeHtml(firing.curve)} · 釉料 ${escapeHtml(firing.glaze_group)}</span>
      <span class="tag ${allDone ? "ok" : "muted"}">${allDone ? "本炉点收齐全" : `已点收 ${done}/${firing.pieces.length}`}</span>
    </div>
    <div class="checkin-rows">${rows || '<div class="empty">无排单作品</div>'}</div>
  </div>`;
}

function renderIssues(selected) {
  const lists = { unchecked: [], mismatch: [], pending: [] };
  for (const f of selected.firings) {
    for (const p of f.pieces) {
      const m = mergedPieceState(selected.plan_id, f.firing_id, p);
      const label = `${escapeHtml(p.piece_name)}（排单${LAYER_LABEL[p.planned_layer]}）`;
      if (!m.accounted) lists.unchecked.push(label);
      if (m.mismatch) lists.mismatch.push(label);
      if (m.pending) lists.pending.push(label);
    }
  }
  for (const [key, items] of Object.entries(lists)) {
    const el = { unchecked: "#issue-unchecked", mismatch: "#issue-mismatch", pending: "#issue-pending" }[key];
    $(el).innerHTML = items.length
      ? items.map((t) => `<li>${t}</li>`).join("")
      : '<li class="muted">无</li>';
  }
}

function renderQueue() {
  const queue = readQueue();
  const box = $("#checkin-queue");
  const count = $("#queue-count");
  if (!queue.length) {
    box.hidden = true;
    $("#checkin-sync-btn").hidden = true;
    return;
  }
  box.hidden = false;
  $("#checkin-sync-btn").hidden = false;
  count.textContent = String(queue.length);
  $("#queue-note").textContent = isOnline()
    ? "联网中，点「补传待传项」按录入顺序上传"
    : "离线：已保存在本机，联网后自动按录入顺序补传";
  const names = new Map();
  (state.checkin ? state.checkin.plans : cachedCheckin()?.plans || []).forEach((plan) => {
    plan.firings.forEach((f) => f.pieces.forEach((p) => names.set(`${plan.plan_id}:${p.piece_id}`, p.piece_name)));
  });
  $("#queue-list").innerHTML = queue.map((q, index) => {
    const kind = q.kind === "report" ? "点收" : "核定";
    const name = names.get(`${q.plan_id}:${q.piece_id}`) || `作品 ${q.piece_id}`;
    const when = (q.reported_at || q.created_at || "").replace("T", " ").slice(0, 16);
    return `<li><span class="queue-idx">${index + 1}</span>${kind} ${escapeHtml(name)} · ${LAYER_LABEL[q.layer] || q.layer}+ <span class="muted">${when}</span></li>`;
  }).join("");
}

function isOnline() {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

// The actual network call is isolated so it can be replaced/failed in tests.
async function postCheckin(path, body) {
  return api(path, { method: "POST", body: JSON.stringify(body) });
}

let syncing = false;
async function flushQueue() {
  if (syncing || !isOnline()) return;
  const queue = readQueue();
  if (!queue.length) return;
  syncing = true;
  $("#checkin-sync-btn").disabled = true;
  const done = [];
  const updates = new Map();
  try {
    for (const entry of queue) {
      // Entries are sent strictly in the order they were entered.  On a
      // transient failure we stop, keeping the rest (and their order) queued.
      const apply = (response) => {
        if (response && response.checkin) updates.set(response.checkin.plan_id, response.checkin);
      };
      if (entry.kind === "report") {
        try {
          apply(await postCheckin(`/api/checkin/${entry.plan_id}/reports`, {
            reports: [{
              report_id: entry.report_id,
              firing_id: entry.firing_id,
              piece_id: entry.piece_id,
              layer: entry.layer,
              operator: entry.operator,
              reported_at: entry.reported_at,
            }],
          }));
          done.push(entry.id);
        } catch (err) {
          if (err.status === 409 || err.status === 404) {
            // Permanently rejected: clear it so it never blocks the queue.
            done.push(entry.id);
            showBanner(`${entry.report_id}：${err.message}`, "warn");
            try { await loadCheckin(); } catch { /* offline */ }
          } else throw err;
        }
      } else {
        try {
          apply(await postCheckin(`/api/checkin/${entry.plan_id}/resolve`, {
            firing_id: entry.firing_id,
            piece_id: entry.piece_id,
            layer: entry.layer,
            resolution_id: entry.resolution_id,
            operator: entry.operator,
          }));
          done.push(entry.id);
        } catch (err) {
          if (err.status === 409 || err.status === 404) {
            done.push(entry.id);
            showBanner(`核定：${err.message}`, "warn");
            try { await loadCheckin(); } catch { /* offline */ }
          } else throw err;
        }
      }
      removeFromQueue(done);
    }
    if (updates.size) {
      const plans = (state.checkin ? state.checkin.plans : cachedCheckin()?.plans || [])
        .map((p) => updates.get(p.plan_id) || p);
      setCheckinData({ plans });
    }
    if (done.length) showBanner(`已补传 ${done.length} 项。`, "info");
  } catch (err) {
    showBanner(`补传中断：${err.message}（剩余项目保留在本机，联网后可再试）`, "warn");
  } finally {
    syncing = false;
    $("#checkin-sync-btn").disabled = false;
    renderCheckin();
  }
}

function setCheckinData(data) {
  const merged = { ...(state.checkin || {}), ...data };
  merged.plans = data.plans || (state.checkin && state.checkin.plans) || [];
  merged.plans = merged.plans.map((p) => ({ ...p }));
  state.checkin = merged;
  cacheCheckin(merged);
  renderCheckin();
}

async function loadCheckin() {
  try {
    const data = await api("/api/checkin");
    setCheckinData({ plans: data.plans });
  } catch (err) {
    const cached = cachedCheckin();
    if (cached) { state.checkin = cached; renderCheckin(); }
    throw err;
  }
}

$("#checkin-plan-select").addEventListener("change", (e) => {
  state.checkinPlanId = Number(e.target.value);
  renderCheckin();
});
$("#checkin-operator") &&
  $("#checkin-operator").addEventListener("change", () => { /* operator is read at report time */ });

$("#checkin-card").addEventListener("click", async (e) => {
  const reportBtn = e.target.closest("[data-report-plan]");
  const resolveBtn = e.target.closest("[data-resolve-plan]");
  if (!reportBtn && !resolveBtn) return;
  const btn = reportBtn || resolveBtn;
  const planId = Number(btn.dataset.reportPlan || btn.dataset.resolvePlan);
  const firingId = Number(btn.dataset.firing);
  const pieceId = Number(btn.dataset.piece);
  const layer = btn.dataset.layer;
  const operator = ($("#checkin-operator").value || "").trim() || null;
  const now = new Date().toISOString();
  const plan = (state.checkin ? state.checkin.plans : cachedCheckin()?.plans || []).find((p) => p.plan_id === planId);
  const piece = plan && plan.firings.flatMap((f) => f.pieces).find((p) => p.piece_id === pieceId);
  const plannedLayer = piece && piece.planned_layer;

  if (reportBtn) {
    if (plannedLayer && layer !== plannedLayer) {
      if (!confirm(`这件作品排单在${LAYER_LABEL[plannedLayer]}，却登记为取${LAYER_LABEL[layer]}。仍要登记吗？（会标为待核对）`)) return;
    }
    enqueue({
      id: newId("q"),
      kind: "report",
      report_id: newId("rep"),
      plan_id: planId,
      firing_id: firingId,
      piece_id: pieceId,
      layer,
      operator,
      reported_at: now,
      created_at: now,
    });
    showBanner(`已登记取${LAYER_LABEL[layer]}，等待上传。`, "info");
  } else {
    enqueue({
      id: newId("q"),
      kind: "resolve",
      resolution_id: newId("res"),
      plan_id: planId,
      firing_id: firingId,
      piece_id: pieceId,
      layer,
      operator,
      reported_at: now,
      created_at: now,
    });
    showBanner(`已登记窑工核定：${LAYER_LABEL[layer]}，等待上传。`, "info");
  }
  // Immediate local feedback; flush when online.
  renderCheckin();
  await flushQueue();
});

$("#checkin-sync-btn").addEventListener("click", () => flushQueue());
$("#checkin-refresh-btn").addEventListener("click", async () => {
  try {
    await loadCheckin();
    showBanner("点收结果已刷新。", "info");
  } catch (err) {
    showBanner("刷新失败，正在显示上次已同步结果。", "warn");
  }
});


// ---------------------------------------------------------------- forms
const pieceForm = $("#piece-form");
const firingForm = $("#firing-form");

pieceForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(pieceForm);
  const body = {
    name: form.get("name"),
    kiln_slots: Number(form.get("kiln_slots")),
    weight_g: Number(form.get("weight_g")),
    curve: form.get("curve"),
    glaze_group: form.get("glaze_group"),
    due_date: form.get("due_date"),
    expected_revision: state.revision,
  };
  const id = form.get("id");
  try {
    await api(id ? `/api/pieces/${id}` : "/api/pieces", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(body),
    });
    pieceForm.reset();
    pieceForm.querySelector('[name="id"]').value = "";
    $("#piece-cancel").hidden = true;
    showBanner(id ? "作品已更新，旧草案已作废。" : "作品已添加，旧草案已作废。", "info");
    await loadState();
  } catch (err) {
    handleError(err);
  }
});

firingForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(firingForm);
  const body = {
    unload_date: form.get("unload_date"),
    lower_slots: Number(form.get("lower_slots")),
    lower_load_g: Number(form.get("lower_load_g")),
    upper_slots: Number(form.get("upper_slots")),
    upper_load_g: Number(form.get("upper_load_g")),
    expected_revision: state.revision,
  };
  const id = form.get("id");
  try {
    await api(id ? `/api/firings/${id}` : "/api/firings", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(body),
    });
    firingForm.reset();
    firingForm.querySelector('[name="id"]').value = "";
    $("#firing-cancel").hidden = true;
    showBanner(id ? "炉次已更新，旧草案已作废。" : "炉次已添加，旧草案已作废。", "info");
    await loadState();
  } catch (err) {
    handleError(err);
  }
});

function fillPieceForm(piece) {
  state.editingPiece = piece.id;
  $("#piece-details").open = true;
  const form = pieceForm;
  form.querySelector('[name="id"]').value = piece.id;
  form.querySelector('[name="name"]').value = piece.name;
  form.querySelector('[name="kiln_slots"]').value = piece.kiln_slots;
  form.querySelector('[name="weight_g"]').value = piece.weight_g;
  form.querySelector('[name="curve"]').value = piece.curve;
  form.querySelector('[name="glaze_group"]').value = piece.glaze_group;
  form.querySelector('[name="due_date"]').value = piece.due_date;
  $("#piece-cancel").hidden = false;
}

function fillFiringForm(firing) {
  state.editingFiring = firing.id;
  $("#firing-details").open = true;
  const form = firingForm;
  form.querySelector('[name="id"]').value = firing.id;
  form.querySelector('[name="unload_date"]').value = firing.unload_date;
  form.querySelector('[name="lower_slots"]').value = firing.lower_slots;
  form.querySelector('[name="lower_load_g"]').value = firing.lower_load_g;
  form.querySelector('[name="upper_slots"]').value = firing.upper_slots;
  form.querySelector('[name="upper_load_g"]').value = firing.upper_load_g;
  $("#firing-cancel").hidden = false;
}

$("#piece-cancel").addEventListener("click", () => {
  pieceForm.reset();
  pieceForm.querySelector('[name="id"]').value = "";
  $("#piece-cancel").hidden = true;
  state.editingPiece = null;
});
$("#firing-cancel").addEventListener("click", () => {
  firingForm.reset();
  firingForm.querySelector('[name="id"]').value = "";
  $("#firing-cancel").hidden = true;
  state.editingFiring = null;
});

pieceList.addEventListener("click", async (e) => {
  const editId = e.target.dataset.editPiece;
  const delId = e.target.dataset.delPiece;
  if (editId) {
    const piece = state.pieces.find((p) => p.id === Number(editId));
    if (piece) fillPieceForm(piece);
    return;
  }
  if (delId) {
    if (!confirm("删除这件作品？旧草案会随之作废。")) return;
    try {
      await api(`/api/pieces/${delId}?expected_revision=${state.revision}`, { method: "DELETE" });
      showBanner("作品已删除，旧草案已作废。", "info");
      await loadState();
    } catch (err) { handleError(err); }
  }
});

firingList.addEventListener("click", async (e) => {
  const editId = e.target.dataset.editFiring;
  const delId = e.target.dataset.delFiring;
  if (editId) {
    const firing = state.firings.find((f) => f.id === Number(editId));
    if (firing) fillFiringForm(firing);
    return;
  }
  if (delId) {
    if (!confirm("删除这个炉次？旧草案会随之作废。")) return;
    try {
      await api(`/api/firings/${delId}?expected_revision=${state.revision}`, { method: "DELETE" });
      showBanner("炉次已删除，旧草案已作废。", "info");
      await loadState();
    } catch (err) { handleError(err); }
  }
});

// ---------------------------------------------------------------- planning
planBtn.addEventListener("click", async () => {
  try {
    const params = state.draft && state.draft.current
      ? `?from_draft_id=${state.draft.id}` : "";
    await api(`/api/plans${params}`, {
      method: "POST",
      body: JSON.stringify({ expected_revision: state.revision }),
    });
    showBanner("已生成新草案。", "info");
    await loadState();
  } catch (err) { handleError(err); }
});

confirmBtn.addEventListener("click", async () => {
  if (!state.draft) return;
  if (!confirm("确认这一版草案？排上的作品与用到的炉次会被锁定。")) return;
  try {
    await api(`/api/plans/${state.draft.id}/confirm`, {
      method: "POST",
      body: JSON.stringify({ expected_revision: state.revision }),
    });
    showBanner("已确认，作品与炉次已锁定。", "info");
    await loadState();
  } catch (err) {
    handleError(err);
    await loadState().catch(() => {});
  }
});

$("#refresh-btn").addEventListener("click", async () => {
  try {
    await loadState();
    showBanner("资料已刷新。", "info");
  } catch (err) { handleError(err); }
});

function handleError(err) {
  if (err.status === 409 && (err.code === "revision_conflict" || err.code === "stale_draft")) {
    showBanner(err.message, "warn");
  } else {
    showBanner(err.message, "error");
  }
}

window.addEventListener("online", () => {
  showBanner("网络已恢复，开始按录入顺序补传。", "info");
  flushQueue();
});
window.addEventListener("offline", () => {
  showBanner("网络已断开：已打开的网页仍可登记，记录保存在本机。", "warn");
  renderCheckin();
});

loadState()
  .catch((err) => {
    showBanner(err.message, "error");
    const cached = cachedCheckin();
    if (cached) { state.checkin = cached; renderCheckin(); }
  })
  .then(() => flushQueue());
