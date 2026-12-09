"use strict";

// ---------- helpers ----------

const $ = (sel, root = document) => root.querySelector(sel);
const app = $("#app");
const sheet = $("#sheet");
const sheetBody = $("#sheet-body");
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const r0 = (n) => Math.round(n || 0);
const r1 = (n) => Math.round((n || 0) * 10) / 10;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// signal: an AbortSignal of the caller's; an aborted request is the user's «стоп», not a lost network.
async function api(path, { method = "GET", json, form, headers = {}, signal } = {}) {
  const opts = { method, headers: { ...headers }, credentials: "same-origin", signal };
  if (json !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(json); }
  if (form) opts.body = form;
  let res;
  try { res = await fetch(path, opts); } catch {
    if (signal?.aborted) throw new ApiError(-1, "Остановлено");
    setNetDown(true); throw new ApiError(0, "Нет связи с сервером");
  }
  setNetDown(false);
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) {
    let msg = data?.detail;
    if (Array.isArray(msg)) msg = "Проверь введённые значения";
    throw new ApiError(res.status, msg || `Ошибка ${res.status}`);
  }
  return data;
}

let toastTimer;
function toast(text, action = null) {
  const t = $("#toast");
  t.textContent = text;
  if (action) {
    const b = document.createElement("button");
    b.textContent = action.label;
    b.onclick = () => { t.hidden = true; action.run(); };
    t.append(" ", b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 6000 : 3500);
}

// ---------- offline: a queue for the quick writes, the last good day to read from ----------
// Only water, weight, new meals and the sets of a workout already started are queued;
// recognition, the coach, search and reports need the network.

const QUEUE_MAX = 50;
const userKey = (kind) => `ft-${kind}:${state.me?.username || ""}`;
function readStored(kind, fallback) {
  try { return JSON.parse(localStorage.getItem(userKey(kind)) || "null") ?? fallback; } catch { return fallback; }
}
function store(kind, value) {
  try { localStorage.setItem(userKey(kind), JSON.stringify(value)); return true; } catch { return false; }
}
const readQueue = () => readStored("queue", []);

let netDown = false; // the last request failed for lack of a connection
function setNetDown(v) {
  if (netDown === v) return;
  netDown = v;
  updateNetBanner();
}
const isOffline = () => netDown || navigator.onLine === false;

const newKey = () => (crypto.randomUUID ? crypto.randomUUID()
  : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""));

// A write that may wait for the network. Resolves with the server's answer, or with
// { queued: true } when it went to the queue: the caller then updates the screen itself.
// HTTP errors are thrown as usual: only a missing connection queues.
// inOrder: while anything waits, this write queues behind it, so a later edit of a set never
// reaches the server before an earlier one still waiting. quiet: no "no network" toast each time.
async function quickWrite(path, { method, json, label, inOrder = false, quiet = false }) {
  const entry = { key: newKey(), method, path, json, at: Date.now(), label };
  if (navigator.onLine !== false && !(inOrder && readQueue().length)) {
    try {
      return await api(path, { method, json, headers: { "Idempotency-Key": entry.key } });
    } catch (err) {
      if (err.status !== 0) throw err;
    }
  }
  // The request may have reached the server before the connection dropped: the same key makes the retry harmless.
  const q = readQueue();
  if (q.length >= QUEUE_MAX) throw new ApiError(0, `Нет сети, а ${QUEUE_MAX} записей уже ждут отправки — дождись связи`);
  q.push(entry);
  if (!store("queue", q)) throw new ApiError(0, "Нет сети, и записать в память телефона не вышло");
  if (!quiet) toast("Нет сети — запишу, когда появится");
  updateNetBanner();
  if (inOrder && !isOffline()) flushQueue();
  return { queued: true };
}

// Strictly in order, one flush at a time. 2xx and 4xx leave the queue (a 4xx would fail
// forever); no connection, 5xx and 401 stop and keep everything for the next try.
let flushing = null;
function flushQueue() {
  if (!flushing) flushing = doFlush().finally(() => { flushing = null; });
  return flushing;
}
async function doFlush() {
  if (!state.me) return;
  let sent = 0, failed = 0;
  for (let q = readQueue(); q.length; q = readQueue()) {
    const e = q[0];
    let res;
    try {
      res = await fetch(e.path, { method: e.method, credentials: "same-origin", body: JSON.stringify(e.json),
        headers: { "Content-Type": "application/json", "Idempotency-Key": e.key } });
    } catch { setNetDown(true); break; }
    setNetDown(false);
    if (res.status === 401) { renderAuth(); break; }
    if (res.status >= 500) break;
    store("queue", readQueue().filter((x) => x.key !== e.key));
    if (res.ok) sent++; else { failed++; toast(`Не удалось записать: ${e.label}`); }
  }
  updateNetBanner();
  if (state.view === "workout" && (sent || failed)) return wkSync();
  if (!sent) return;
  if (state.view === "day") loadDay();
  else if (state.view === "reports") loadStats();
}
window.addEventListener("online", () => { updateNetBanner(); flushQueue(); });
window.addEventListener("offline", updateNetBanner);

// The day as the server last showed it, with what still waits in the queue on top.
const localNow = () => { const d = new Date(); return `${isoDate(d)}T${d.toTimeString().slice(0, 8)}`; };
function dayWithQueue(day) {
  const d = structuredClone(day);
  for (const e of readQueue()) {
    const onDay = isoDate(new Date(e.at)) === d.date;
    if (e.path === "/api/water" && onDay && d.water) {
      d.water.ml = Math.max(0, Math.min(10000, d.water.ml + e.json.delta_ml));
    } else if (e.path === "/api/weight" && onDay) {
      d.weight = d.weight ? { ...d.weight, today: e.json.kg } : { today: e.json.kg, last: { kg: e.json.kg }, trend: e.json.kg, kg_per_week: null };
    } else if (e.path === "/api/meals" && e.json.eaten_at?.startsWith(d.date)) {
      const items = e.json.items.map((i) => ({ ...i }));
      d.meals.push({ id: `q:${e.key}`, queued: true, title: e.json.title, eaten_at: e.json.eaten_at, photo: e.json.photo ?? null, items, totals: totalsOf(items) });
    }
  }
  d.meals.sort((a, b) => new Date(a.eaten_at) - new Date(b.eaten_at));
  const all = d.meals.flatMap((m) => m.items);
  const extra = (k) => (all.some((i) => i[`${k}_100`] != null) ? all.reduce((s, i) => s + ((i[`${k}_100`] || 0) * i.grams) / 100, 0) : null);
  d.totals = { ...totalsOf(all), fiber: extra("fiber"), sugar: extra("sugar"), salt: extra("salt") };
  return d;
}

function netBannerHtml() {
  const n = readQueue().length;
  if (!isOffline() && !n) return "";
  const waits = n ? `${n} ${plural(n, "запись", "записи", "записей")} ${n % 10 === 1 && n % 100 !== 11 ? "ждёт" : "ждут"} отправки` : "";
  return `<div class="net-banner with-ico" role="status">${ICONS.cloudOff}<span>${[isOffline() ? "Нет сети" : "", waits].filter(Boolean).join(" · ")}</span></div>`;
}
function updateNetBanner() {
  const slot = $("#net-slot");
  if (slot) slot.innerHTML = netBannerHtml();
}

function openSheet(html) {
  stopVoice(true); // the textarea it was typing into is about to go
  sheetBody.innerHTML = html;
  sheet.hidden = false;
  document.documentElement.classList.add("sheet-open");
  sheetBody.scrollTop = 0;
}
function closeSheet() {
  stopScan();
  stopVoice(true);
  if (draft && !draft.id && draft.items.length) {
    stashDraft();
    toast("Черновик сохранён — вернёшь его через «+»");
  }
  sheet.hidden = true;
  document.documentElement.classList.remove("sheet-open");
  sheetBody.innerHTML = "";
  draft = null;
  dish = null;
}

// An unsaved new meal survives closing the sheet and the app itself: recognition costs money.
const draftKey = () => `ft-draft:${state.me?.username || ""}`;
function stashDraft() {
  if (!draft || draft.id || !draft.items.length) return;
  try { localStorage.setItem(draftKey(), JSON.stringify({ at: Date.now(), day: state.day, draft })); } catch { /* storage full or off */ }
}
function stashedDraft() {
  try {
    const v = JSON.parse(localStorage.getItem(draftKey()) || "null");
    return v && Date.now() - v.at < 24 * 3600e3 ? v : null;
  } catch { return null; }
}
const dropStash = () => { try { localStorage.removeItem(draftKey()); } catch { /* ignore */ } };
sheet.addEventListener("click", (e) => { if (e.target === sheet) closeSheet(); });

function totalsOf(items) {
  const t = { kcal: 0, protein: 0, fat: 0, carbs: 0 };
  for (const i of items) {
    const k = (Number(i.grams) || 0) / 100;
    t.kcal += i.kcal_100 * k; t.protein += i.protein_100 * k; t.fat += i.fat_100 * k; t.carbs += i.carbs_100 * k;
  }
  return t;
}

const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function dayLabel(iso) {
  const today = isoDate(new Date());
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (iso === today) return "Сегодня";
  if (iso === isoDate(y)) return "Вчера";
  return new Date(iso + "T12:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long", weekday: "short" });
}

// Shrink on the phone: a 4 MB photo becomes ~200 KB before upload.
async function shrinkPhoto(file, maxEdge = 1280) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    return await new Promise((ok) => canvas.toBlob((b) => ok(b || file), "image/jpeg", 0.85));
  } catch {
    return file; // the server shrinks it anyway
  }
}

// ---------- state ----------

const state = { me: null, view: "day", day: isoDate(new Date()), dayData: null, statsDays: 7, stats: null, selected: null, review: null, reviewBusy: false, reviewError: "", gymTab: "today" };

// ---------- auth ----------

function inviteFromUrl() {
  const m = location.hash.match(/invite=([\w-]+)/);
  return m ? m[1] : null;
}

function renderAuth(error = "") {
  const invite = inviteFromUrl();
  setGym(false);
  $("#tabbar").hidden = true;
  app.innerHTML = `
    <div class="brand"><div class="brand-ico">${ICONS.leaf}</div><h1>${invite ? "Регистрация" : "Вход"}</h1><p class="muted small">Калории и БЖУ по фото еды</p></div>
    <form class="card" id="auth-form">
      <label>Логин</label>
      <input name="username" autocomplete="username" autocapitalize="none" required>
      <label>Пароль${invite ? " (не короче 8 символов)" : ""}</label>
      <input name="password" type="password" autocomplete="${invite ? "new-password" : "current-password"}" required>
      <div class="error">${esc(error)}</div>
      <button class="primary block" style="margin-top:14px">${invite ? "Создать аккаунт" : "Войти"}</button>
    </form>
    ${invite ? "" : '<p class="muted small center">Аккаунт создаётся по ссылке-приглашению.</p>'}`;
  $("#auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { username: f.get("username"), password: f.get("password"), timezone: TZ };
    try {
      state.me = invite
        ? await api("/api/auth/register", { method: "POST", json: { ...body, invite } })
        : await api("/api/auth/login", { method: "POST", json: body });
      history.replaceState(null, "", "/");
      try { localStorage.setItem("ft-me", JSON.stringify(state.me)); } catch { /* ignore */ }
      flushQueue(); // this user's writes queued before a sign-out
      if (!state.me.onboarded) renderOnboarding(1); else await loadDay();
    } catch (err) {
      renderAuth(err.message);
    }
  });
}

// ---------- day view ----------

// The days seen in this session, as the server answered (date → { data, json }): arriving at a day
// draws it at once from here, and the fresh answer repaints it only when it differs. Today's is kept
// on this device too (store("day")), so the first screen after a restart is instant.
const dayCache = new Map();
let dayCacheUser = null;
let daySeq = 0; // the newest loadDay: an older answer that comes later is dropped

function daySeen(date, today) {
  const user = state.me?.username || "";
  if (dayCacheUser !== user) { dayCacheUser = user; dayCache.clear(); }
  if (!dayCache.has(date) && date === today) {
    const stored = readStored("day", null);
    if (stored?.date === today) dayCache.set(date, { data: stored, json: JSON.stringify([stored, null]) });
  }
  return dayCache.get(date) || null;
}

async function loadDay() {
  leaveScreenHash();
  showTabs("day");
  const today = isoDate(new Date()), date = state.day, seq = ++daySeq;
  // On the day already shown (a refresh after a write) the screen stays until the answer: an older
  // copy drawn over it would bring back for a moment what was just changed.
  const arriving = state.view !== "day" || state.dayData?.date !== date;
  const seen = daySeen(date, today);
  if (arriving && !seen) showSkeleton("day");
  state.view = "day";
  if (arriving && seen) {
    state.dayData = date === today ? dayWithQueue(seen.data) : structuredClone(seen.data);
    renderDay();
  }
  try {
    const [dayData, streaks] = await Promise.all([api(`/api/day?date=${date}`), api("/api/streaks").catch(() => null)]);
    const json = JSON.stringify([dayData, streaks]);
    dayCache.set(dayData.date, { data: dayData, json });
    if (dayData.date === today) { store("day", dayData); wkForgetIfGone(dayData); }
    if (seq !== daySeq || state.view !== "day") return;
    state.streaks = streaks;
    // Drawn from the same answer already: nothing to repaint.
    if (!(arriving && seen && json === seen.json)) {
      state.dayData = dayData.date === today ? dayWithQueue(dayData) : dayData;
      renderDay();
    }
    celebrate(dayData.streaks);
    if (dayData.date === today) checkBadges();
  } catch (err) {
    if (err.status === 401) return renderAuth();
    if (seq !== daySeq || state.view !== "day") return;
    if (seen && err.status === 0) return; // the copy drawn stays; the banner says there is no network
    const cached = err.status === 0 && date === today ? readStored("day", null) : null;
    if (cached?.date === today) {
      state.dayData = dayWithQueue(cached);
      renderDay();
      return;
    }
    if (!arriving && err.status === 0) return;
    app.innerHTML = `<div id="net-slot">${netBannerHtml()}</div><div class="card error">${esc(err.message)}</div>`;
  }
}

function bar(value, goal, color = "var(--accent)", warnOver = true) {
  const pct = goal > 0 ? Math.min(100, (value / goal) * 100) : 0;
  return `<div class="bar ${warnOver && isOver(value, goal) ? "over" : ""}" style="--c:${color}"><i style="width:${pct}%"></i></div>`;
}

// Stroke icons, 24x24, drawn in currentColor: emoji look different on every platform.
const svgIcon = (d) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICONS = Object.fromEntries(Object.entries({
  diary: '<path d="M6 3.5h10.5A2.5 2.5 0 0 1 19 6v14.5H7.5A2.5 2.5 0 0 1 5 18V4.5a1 1 0 0 1 1-1z"/><path d="M5 18a2.5 2.5 0 0 1 2.5-2.5H19M9 8h6"/>',
  chart: '<path d="M4 20h16M7 16v-5M12 16V6M17 16v-8"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  left: '<path d="M14.5 6l-6 6 6 6"/>',
  right: '<path d="M9.5 6l6 6-6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  up: '<path d="M12 19V5.5M6.5 11L12 5.5l5.5 5.5"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>',
  undo: '<path d="M9 6.5L5 10.5l4 4"/><path d="M5 10.5h9.5a4.5 4.5 0 0 1 0 9H12"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>',
  user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c1.2-3.6 4-5.5 7-5.5s5.8 1.9 7 5.5"/>',
  chat: '<path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16h-6l-4.5 3.5V16H7a2.5 2.5 0 0 1-2.5-2.5z"/><path d="M8.5 9h7M8.5 12h4"/>',
  leaf: '<path d="M5 19c0-8 5-13.5 14-14 .2 9-5.5 14-14 14z"/><path d="M5 19l7.5-7.5"/>',
  flame: '<path d="M12 21c-3.9 0-6.5-2.6-6.5-6.2 0-2.9 1.8-5 3.4-6.6.3 1.9 1.2 3 2.3 3.4C11 8.6 12.4 5.4 15 3c.2 3 1.6 4.6 2.7 6.2 1 1.5 1.8 3 1.8 5 0 3.8-3.2 6.8-7.5 6.8z"/>',
  steps: '<path d="M8 3.5c1.8 0 2.8 2 2.8 4.6 0 2.2-.8 3.9-1.2 5.4H6.4C6 12 5.2 10.3 5.2 8.1 5.2 5.5 6.2 3.5 8 3.5zM6.4 16.5h3.2v1a1.6 1.6 0 0 1-3.2 0z"/><path d="M16 7.5c-1.8 0-2.8 2-2.8 4.6 0 2.2.8 3.9 1.2 5.4h3.2c.4-1.5 1.2-3.2 1.2-5.4 0-2.6-1-4.6-2.8-4.6zM14.4 19.5h3.2v.5a1.6 1.6 0 0 1-3.2 0z"/>',
  scale: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 10.5a5 5 0 0 1 7 0M12 11l1.5-2"/>',
  drop: '<path d="M12 3.5c3 3.6 6 7 6 10.5a6 6 0 0 1-12 0c0-3.5 3-6.9 6-10.5z"/>',
  camera: '<path d="M4 8.5a2 2 0 0 1 2-2h2l1.5-2h5l1.5 2h2a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="3.5"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="9.5" r="1.5"/><path d="M20.5 15.5L16 11l-9.5 8.5"/>',
  barcode: '<path d="M4 7V5.5A1.5 1.5 0 0 1 5.5 4H7M17 4h1.5A1.5 1.5 0 0 1 20 5.5V7M20 17v1.5a1.5 1.5 0 0 1-1.5 1.5H17M7 20H5.5A1.5 1.5 0 0 1 4 18.5V17M8 8v8M11 8v8M14 8v8M16.5 8v8"/>',
  pencil: '<path d="M15.5 4.5l4 4L9 19H5v-4z"/><path d="M13.5 6.5l4 4"/>',
  sparkle: '<path d="M11 3.5l1.8 5 5 1.8-5 1.8-1.8 5-1.8-5-5-1.8 5-1.8z"/><path d="M18 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  bulb: '<path d="M9.5 17.5h5M10.5 20.5h3M12 3.5a6 6 0 0 0-3.5 10.9c.5.4.5.9.5 1.6v1h5v-1c0-.7 0-1.2.5-1.6A6 6 0 0 0 12 3.5z"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 12h.01"/>',
  calendar: '<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  list: '<path d="M9.5 7h10M9.5 12h10M9.5 17h10M5 7h.01M5 12h.01M5 17h.01"/>',
  dumbbell: '<path d="M6.5 7.5v9M17.5 7.5v9M3.5 10v4M20.5 10v4M6.5 12h11"/>',
  snow: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5L12 6l2.5-1.5M9.5 19.5L12 18l2.5 1.5"/>',
  flag: '<path d="M5.5 21V4M5.5 4.5h12l-2.5 3.5 2.5 3.5h-12"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12M10 11v5.5M14 11v5.5"/>',
  bell: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 2h-14z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  heart: '<path d="M12 19.5s-7.5-4.4-7.5-9.7A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6c0 5.3-7.5 9.7-7.5 9.7z"/>',
  shield: '<path d="M12 3.5l7 2.5v5.5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
  logout: '<path d="M14 4.5H7A1.5 1.5 0 0 0 5.5 6v12A1.5 1.5 0 0 0 7 19.5h7M10.5 12h9M16.5 8.5l3.5 3.5-3.5 3.5"/>',
  replay: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9"/><path d="M4.5 4.5V9H9"/>',
  download: '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>',
  mic: '<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5"/>',
  pot: '<path d="M4.5 10h15v6.5a3 3 0 0 1-3 3h-9a3 3 0 0 1-3-3z"/><path d="M2.5 10h19M9 6.5c0-1 .8-1.5.8-2.5M14 6.5c0-1 .8-1.5.8-2.5"/>',
  // Parts of the day for meals without a photo, and the observations from /api/insights.
  cloudOff: '<path d="M7.5 18.5h9.5a3.5 3.5 0 0 0 1-6.86A6 6 0 0 0 7.6 9.1 4.75 4.75 0 0 0 7.5 18.5z"/><path d="M4 4l16 16"/>',
  cup: '<path d="M5 9h11v4.5a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5z"/><path d="M16 10.5h1.5a2.5 2.5 0 0 1 0 5H16M8.5 3.5v2.5M12 3.5v2.5"/>',
  bowl: '<path d="M4 11h16a8 8 0 0 1-16 0z"/><path d="M9.5 21h5M9 7.5c0-1.5 1-1.5 1-3M13.5 7.5c0-1.5 1-1.5 1-3"/>',
  plate: '<circle cx="12" cy="12" r="4.8"/><path d="M3.5 4v4.5a1.5 1.5 0 0 0 3 0V4M5 4v16M20.5 4c-1.2 1-1.8 3-1.8 5.5h1.8V20"/>',
  apple: '<path d="M12 7.5c-1.5-1-3-1.2-4.5-.8C5 7.4 4 10 4.5 13c.6 3.8 3 7 5.2 7 .9 0 1.4-.4 2.3-.4s1.4.4 2.3.4c2.2 0 4.6-3.2 5.2-7 .5-3-.5-5.6-3-6.3-1.5-.4-3-.2-4.5.8z"/><path d="M12 7.5c0-2 1-3.5 3-4"/>',
  moon: '<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z"/>',
  egg: '<path d="M12 3.5c3.3 0 6 5 6 9.5a6 6 0 0 1-12 0c0-4.5 2.7-9.5 6-9.5z"/>',
  wheat: '<path d="M12 21V8"/><path d="M12 12.5c-2.6 0-4-1.6-4-4 2.6 0 4 1.6 4 4zM12 12.5c2.6 0 4-1.6 4-4-2.6 0-4 1.6-4 4zM12 17c-2.6 0-4-1.6-4-4 2.6 0 4 1.6 4 4zM12 17c2.6 0 4-1.6 4-4-2.6 0-4 1.6-4 4zM12 8c-1.2-1-1.2-3.2 0-4.5 1.2 1.3 1.2 3.5 0 4.5z"/>',
  more: '<circle cx="5.5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18.5" cy="12" r="1.2"/>',
  party: '<path d="M4 20l4.5-11 6.5 6.5z"/><path d="M13.5 4.5c.6 1.2.4 2.5-.5 3.5M19.5 10.5c-1.2-.6-2.5-.4-3.5.5M17 3.5h.01M20.5 7h.01M10.5 3.5h.01M20.5 14h.01"/>',
}).map(([k, d]) => [k, svgIcon(d)]));
// A server-sent icon key may be unknown to an old cached shell: draw nothing rather than break.
const iconOf = (key) => (Object.hasOwn(ICONS, key) ? ICONS[key] : "");

// Within 5% of the goal is still "in goal": a few kcal over shouldn't paint the day as a failure.
const OVER_TOLERANCE = 1.05;
const isOver = (value, goal) => goal > 0 && value > goal * OVER_TOLERANCE;

// Rings start from what they showed last time (by key), so a re-render animates the change
// instead of appearing at the final value.
const ringShown = new Map();
function ring(key, value, goal, color, size, width, inner = "", warnOver = false) {
  const r = (size - width) / 2, c = 2 * Math.PI * r, mid = size / 2;
  const frac = goal > 0 ? Math.min(1, value / goal) : 0;
  const over = warnOver && isOver(value, goal);
  const to = `${(c * frac).toFixed(1)} ${c.toFixed(1)}`;
  const from = ringShown.get(key) ?? `0 ${c.toFixed(1)}`;
  ringShown.set(key, to);
  return `<div class="ring" style="width:${size}px;height:${size}px">
    <svg viewBox="0 0 ${size} ${size}" aria-hidden="true">
      <circle class="track" cx="${mid}" cy="${mid}" r="${r}" stroke-width="${width}"/>
      <circle class="val ${over ? "over" : ""}" cx="${mid}" cy="${mid}" r="${r}" stroke-width="${width}" stroke="${color}"
        stroke-linecap="${frac > 0 ? "round" : "butt"}" style="stroke-dasharray:${from}" data-to="${to}" transform="rotate(-90 ${mid} ${mid})"/>
    </svg>
    <div class="ring-in">${inner}</div>
  </div>`;
}

function animateRings(root = app) {
  const circles = [...root.querySelectorAll("circle[data-to]")];
  circles.forEach((el) => getComputedStyle(el).strokeDasharray); // commit the start value first
  requestAnimationFrame(() => circles.forEach((el) => (el.style.strokeDasharray = el.dataset.to)));
}

function topbar(title, subtitle, buttons, back = "") {
  return `<header class="top">
    ${back ? `<button class="icon back" data-act="${back}" aria-label="Назад">${ICONS.left}</button>` : ""}
    <div class="grow"><h1>${esc(title)}</h1><div class="muted small">${esc(subtitle)}</div></div>
    <div class="row tight">${buttons}</div>
  </header>`;
}
// The four tab screens carry the way to the profile on the right of their header.
const profileButton = () => `<button class="icon profile-btn" data-act="profile" aria-label="Профиль">${ICONS.user}</button>`;
const tabTop = (title, subtitle, buttons = "") => topbar(title, subtitle, buttons + profileButton());

// Grey blocks shaped like the screen that is loading, instead of a "Loading…" line.
function skeleton(kind) {
  const b = (h, extra = "") => `<div class="skeleton" style="height:${h}px${extra}"></div>`;
  const head = `<div class="sk-head">${b(30, ";width:46%")}${b(14, ";width:30%;margin-top:8px")}</div>`;
  const body = {
    day: `${b(250, ";border-radius:var(--radius)")}<div class="sk-row">${b(72)}${b(72)}${b(72)}</div>${b(16, ";width:36%;margin:22px 4px 10px")}${b(76)}${b(76)}`,
    reports: `${b(40)}<div class="sk-row">${b(84)}${b(84)}${b(84)}</div>${b(220, ";border-radius:var(--radius)")}${b(180, ";border-radius:var(--radius)")}`,
    coach: `<div class="sk-chat">${b(64, ";width:78%")}${b(44, ";width:55%;align-self:flex-end")}${b(88, ";width:82%")}</div>`,
    profile: `${b(300, ";border-radius:var(--radius)")}${b(56, ";border-radius:var(--radius);margin-top:12px")}`,
    training: `${b(220, ";border-radius:var(--radius)")}<div class="sk-row sk-row2">${b(64)}${b(64)}</div>${b(16, ";width:40%;margin:22px 4px 10px")}${b(64)}${b(64)}`,
    workout: `${b(220, ";border-radius:var(--radius)")}${b(64, ";border-radius:var(--radius)")}${b(64, ";border-radius:var(--radius)")}`,
  }[kind] || "";
  return `<div class="sk" aria-busy="true" aria-label="Загрузка">${head}${body}</div>`;
}
// Placeholders only when arriving from another screen: a refresh of the same one keeps its content.
function showSkeleton(view) {
  if (state.view === view && app.querySelector(".top")) return;
  app.innerHTML = skeleton(view);
}

// «Тренировки» and the workout screen are a mode of their own: always dark, lime (gym.css), own tab bar (gym.js).
let themeColors = null; // the <meta name="theme-color"> values outside the mode
function setGym(on) {
  const root = document.documentElement;
  if (root.classList.contains("gym") === on) return;
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  themeColors ??= [...metas].map((m) => m.content);
  metas.forEach((m, i) => (m.content = on ? "#0b0c0a" : themeColors[i]));
  root.classList.toggle("gym", on);
}

const tabbar = $("#tabbar");
function showTabs(active) {
  stopVoice(true);
  releaseWake(); // every screen but the workout one has the tab bar
  // The coach opened from «Тренировки» stays in the mode: its look, its tab bar (none of the tabs on).
  const gym = active === "training" || (active === "coach" && state.coachGym);
  setGym(gym);
  if (gym) { tabbar.innerHTML = gymTabbar(active === "training"); tabbar.hidden = false; return; }
  const tab = (id, icon, label) => `<button data-tab="${id}" class="${active === id ? "on" : ""}">${icon}<span>${label}</span></button>`;
  tabbar.innerHTML = `
    ${tab("day", ICONS.diary, "Дневник")}
    ${tab("training", ICONS.dumbbell, "Тренировки")}
    <button data-tab="add" class="add" aria-label="Добавить еду">${ICONS.plus}</button>
    ${tab("reports", ICONS.chart, "Отчёты")}
    ${tab("coach", ICONS.chat, "Коуч")}`;
  tabbar.hidden = false;
}
tabbar.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-tab]")?.dataset.tab;
  if (tab === "add") openAdd();
  else if (tab === "day") { state.day = isoDate(new Date()); loadDay(); }
  else if (tab === "training") loadTraining();
  else if (tab === "reports") loadStats();
  else if (tab === "coach") loadCoach(false);
});

// Re-render whatever screen is open after something changed underneath it.
function refreshView() {
  if (state.view === "workout") return renderWorkout();
  if (state.view === "reports") return loadStats();
  if (state.view === "training") return loadTraining();
  if (state.view === "coach") return loadCoach();
  if (state.view === "profile") return loadProfileView(state.profileSection);
  if (state.view === "onboarding") return renderOnboarding(state.onboardingStep + 1);
  return loadDay();
}

function renderDay() {
  const { meals, totals: t, goals: g } = state.dayData;
  const isToday = state.day === isoDate(new Date());
  // Calories set aside for tonight stay out of "left" until the evening comes.
  const reserve = isToday ? state.dayData.reserve || 0 : 0;
  const held = new Date().getHours() < RESERVE_OPENS ? reserve : 0;
  const left = g.kcal - t.kcal - held;
  const d = new Date(state.day + "T12:00");
  const label = dayLabel(state.day);
  const sameWeekday = label !== "Сегодня" && label !== "Вчера";
  showTabs("day");
  openMeal = null;
  app.innerHTML = `
    <div id="net-slot">${netBannerHtml()}</div>
    ${topbar(sameWeekday ? d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" }) : label,
      d.toLocaleDateString("ru-RU", sameWeekday ? { weekday: "long" } : { weekday: "long", day: "numeric", month: "long" }),
      `<button class="icon" data-act="prev" aria-label="Предыдущий день">${ICONS.left}</button>
       <button class="icon" data-act="next" aria-label="Следующий день" ${isToday ? "disabled" : ""}>${ICONS.right}</button>
       ${profileButton()}`)}
    ${isToday ? workoutBanner() : ""}
    <div class="card summary">
      <div class="sum-main">
        ${ring("kcal", t.kcal, g.kcal, "var(--accent)", 136, 13,
          `<b>${r0(Math.abs(left))}</b><span class="muted">${left >= 0 ? "осталось" : "перебор"}</span>`, true)}
        <div class="sum-stats">
          <div><span class="muted small">Съедено</span><b>${r0(t.kcal)} <small>ккал</small></b></div>
          <div><span class="muted small">Норма</span><b>${g.kcal} <small>ккал</small></b></div>
        </div>
      </div>
      ${isToday ? reserveLine(reserve, held) : ""}
      <div class="macros">
        ${[["p", "Белки", t.protein, g.protein, "var(--protein)"], ["f", "Жиры", t.fat, g.fat, "var(--fat)"], ["c", "Углеводы", t.carbs, g.carbs, "var(--carbs)"]]
          .map(([k, n, v, goal, c]) => `<div class="macro">${ring(k, v, goal, c, 62, 7, `<b>${r0(v)}</b>`)}
            <span>${n}</span><span class="muted small">из ${goal} г</span></div>`).join("")}
      </div>
      ${nutrientLine(t, state.dayData.refs)}
      ${activityLine(state.dayData.activity)}
      ${workoutLines(state.dayData.workouts || [], isToday && !!currentWorkoutInfo())}
    </div>
    ${isToday ? quickTiles(state.dayData) : ""}
    ${meals.length
      ? `<h3 class="sub">Приёмы пищи</h3>${meals.map(mealCard).join("")}`
      : `<div class="empty"><div class="empty-ico">${ICONS.camera}</div><b>Пока пусто</b>
          <p>Нажми «+» внизу и сфотографируй еду — посчитаю калории и БЖУ.</p></div>`}
    ${isToday ? suggestRow(state.dayData.suggest, left) : ""}
    ${isToday ? streaksRow(state.streaks, { others: true }) : ""}`;
  animateRings();
}

const fmtInt = (n) => r0(n).toLocaleString("ru-RU");

// «Резерв на вечер»: calories put aside in the morning for a bar or a dinner out.
const RESERVE_OPENS = 18; // local hour when the reserve joins "left" again
const RESERVE_PICKS = [300, 500, 800];

function reserveLine(reserve, held) {
  if (!reserve && new Date().getHours() >= RESERVE_OPENS) return "";
  const text = !reserve ? "Отложить калории на вечер"
    : held ? `Отложено на вечер: <b>${fmtInt(reserve)} ккал</b>` : `Резерв на вечер открыт: <b>${fmtInt(reserve)} ккал</b>`;
  return `<button class="reserve ${reserve ? "on" : ""}" data-act="reserve">${ICONS.moon}<span class="grow">${text}</span>${ICONS.right}</button>`;
}

function openReserve() {
  const now = state.dayData?.reserve || 0;
  openSheet(`
    <div class="row between"><h2>Резерв на вечер</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small" style="margin:0 0 10px">Вечером бар или ужин в гостях? Отложи калории заранее: до ${RESERVE_OPENS}:00 «осталось» будет считаться без них, а вечером они вернутся. Норма дня не меняется.</p>
    <div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:10px">${RESERVE_PICKS.map((k) => `<button class="chip-btn ${k === now ? "on" : ""}" data-reserve="${k}">${k} ккал</button>`).join("")}</div>
    <form id="reserve-form" class="row">
      <input id="reserve-kcal" type="text" inputmode="numeric" autocomplete="off" placeholder="ккал" value="${now || ""}">
      <button class="primary">Отложить</button>
    </form>
    ${now ? '<button class="block danger" data-reserve="0" style="margin-top:10px">Убрать резерв</button>' : ""}`);
  $("#reserve-form").onsubmit = (e) => { e.preventDefault(); saveReserve(Number($("#reserve-kcal").value.trim())); };
}

async function saveReserve(kcal) {
  if (!Number.isInteger(kcal) || kcal < 0 || kcal > 3000) return toast("Резерв — целое число до 3000 ккал");
  try {
    await api("/api/reserve", { method: "PUT", json: { kcal } });
    state.dayData.reserve = kcal;
    closeSheet();
    renderDay();
    toast(kcal ? `Отложено на вечер: ${kcal} ккал` : "Резерв убран");
  } catch (err) { toast(err.message); }
}

// «Значки»: counted by the server from the diary; this device only remembers which it has announced.
const badgeSeenKey = () => `ft-badges:${state.me?.username || ""}`;

async function checkBadges() {
  let list;
  try { list = (await api("/api/badges")).badges; } catch { return; }
  state.badges = list;
  const have = list.filter((b) => b.earned).map((b) => b.key);
  let seen = null;
  try {
    seen = JSON.parse(localStorage.getItem(badgeSeenKey()) || "null");
    localStorage.setItem(badgeSeenKey(), JSON.stringify(have));
  } catch { return; }
  if (!Array.isArray(seen)) return; // the first look on this device: nothing to announce
  const fresh = list.find((b) => b.earned && !seen.includes(b.key));
  if (fresh) setTimeout(() => toast(`Новый значок: «${fresh.title}»`, { label: "Показать", run: openBadges }), 900);
}

async function openBadges() {
  try {
    if (!state.badges) state.badges = (await api("/api/badges")).badges;
  } catch (err) { return toast(err.message); }
  const list = state.badges;
  openSheet(`
    <div class="row between"><h2>Значки</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small" style="margin:0 0 12px">Получено ${list.filter((b) => b.earned).length} из ${list.length}</p>
    <div class="badges">${list.map((b) => `<div class="badge-tile ${b.earned ? "on" : ""}">
      <span class="badge-ico">${ICONS[b.icon] || ICONS.flag}</span>
      <b>${esc(b.title)}</b>
      <span class="muted small">${esc(b.hint)}</span>
      ${b.earned ? '<span class="badge-state">получен</span>' : b.target > 1 ? `<span class="badge-state">${b.value} / ${b.target}</span>${bar(b.value, b.target)}` : ""}
    </div>`).join("")}</div>`);
}
sheetBody.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-badges]")) return openBadges();
  const pick = e.target.closest("[data-reserve]");
  if (pick) saveReserve(Number(pick.dataset.reserve));
});

const kgFmt = (n) => String(r1(n)).replace(".", ",");

// One row of small tiles: weight, water, streak. Water drops out when it isn't tracked.
function quickTiles(day) {
  const tiles = [weightTile(day.weight), waterTile(day.water), streakTile(day.streaks)].filter(Boolean);
  return `<div class="qtiles" style="--n:${tiles.length}">${tiles.join("")}</div>`;
}

const tile = (act, icon, value, caption, { tint = "", label = "", extra = "", on = false } = {}) => `
  <div class="qt ${tint} ${on ? "on" : ""}">
    <button class="qt-main" data-act="${act}" ${label ? `aria-label="${esc(label)}"` : ""}>
      <span class="qt-top"><span class="qt-ico">${icon}</span><b>${value}</b></span>
      ${caption}
    </button>${extra}
  </div>`;

const paceText = (w) => w.kg_per_week == null ? "" : `${w.kg_per_week < 0 ? "↓" : w.kg_per_week > 0 ? "↑" : "→"}${kgFmt(Math.abs(w.kg_per_week))}/нед`;

function weightTile(w) {
  if (!w) return tile("weigh", ICONS.scale, "Вес", '<span class="qt-cap">взвеситься</span>', { label: "Записать вес" });
  const kg = w.today ?? w.last.kg;
  return tile("weigh", ICONS.scale, `${kgFmt(kg)} кг`, `<span class="qt-cap">${paceText(w) || `тренд ${kgFmt(w.trend)}`}</span>`,
    { label: `Вес ${kgFmt(kg)} кг — записать` });
}

const GLASS_ML = 250;

function waterTile(w) {
  if (!w) return "";
  const pct = w.goal > 0 ? Math.min(100, (100 * w.ml) / w.goal) : 0;
  return tile("water-add", ICONS.drop, `${kgFmt(w.ml / 1000)} / ${kgFmt(w.goal / 1000)} л`,
    `<span class="qt-bar"><i style="width:${pct}%"></i></span>`,
    { tint: "water", label: "Добавить стакан воды", extra: `<button class="qt-more" data-act="water-sheet" aria-label="Вода за сегодня: убрать или добавить стакан">${ICONS.minus}</button>` });
}

function streakTile(st) {
  if (!st) return "";
  const m = st.next_milestone;
  const cap = st.frozen ? "заморозка спасла" : st.days && !st.today ? "ждёт записи" : m && st.days ? `до ${m}: ещё ${m - st.days}` : st.days ? "дней подряд" : "начни серию";
  return tile("streak", ICONS.flame, `${st.days} ${plural(st.days, "день", "дня", "дней")}`, `<span class="qt-cap">${cap}</span>`,
    { tint: "streak", label: `Серия ${st.days} ${plural(st.days, "день", "дня", "дней")} — подробнее`, on: st.today && st.days > 0 });
}

async function addWater(delta) {
  try {
    const r = await quickWrite("/api/water", { method: "POST", json: { delta_ml: delta }, label: `вода ${delta > 0 ? "+" : "−"}${Math.abs(delta)} мл` });
    const w = state.dayData.water;
    state.dayData.water = r.queued ? { ...w, ml: Math.max(0, Math.min(10000, w.ml + delta)) } : r;
    const y = window.scrollY;
    renderDay();
    window.scrollTo(0, y);
    if ($("#water-sheet")) renderWaterSheet();
  } catch (err) { toast(err.message); }
}

// −/+ for the day's water: the tile itself only adds, this is where a glass comes off.
function renderWaterSheet() {
  const w = state.dayData?.water;
  if (!w) return closeSheet();
  const glasses = Math.round(w.ml / GLASS_ML), goal = Math.round(w.goal / GLASS_ML);
  const cells = Array.from({ length: Math.max(goal, glasses) }, (_, i) => `<i class="${i < glasses ? "on" : ""}"></i>`).join("");
  const html = `
    <div class="row between"><h2>Вода сегодня</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="card water" id="water-sheet">
      <div class="grow"><div><b>${kgFmt(w.ml / 1000)} л</b> <span class="muted small">из ${kgFmt(w.goal / 1000)} л · стакан ${GLASS_ML} мл</span></div>
        <div class="glasses" aria-hidden="true">${cells}</div></div>
      <button class="icon-btn" data-water="-1" aria-label="Убрать стакан" ${w.ml ? "" : "disabled"}>${ICONS.minus}</button>
      <button class="icon-btn primary" data-water="1" aria-label="Добавить стакан воды">${ICONS.plus}</button>
    </div>
    <p class="muted small">Цель и отключение — в «Профиль → Вода».</p>`;
  if ($("#water-sheet")) sheetBody.innerHTML = html; else openSheet(html);
}

function suggestRow(list, left) {
  if (!list?.length) return "";
  return `<div class="suggest">
    <div class="small muted">Осталось ~${fmtInt(left)} ккал — подойдёт из твоего обычного:</div>
    <div class="suggest-list">${list.map((m, j) => `<button class="chip" data-suggest="${j}">
      ${esc(m.title || m.items.map((i) => i.name).join(", "))} <b>${r0(m.totals.kcal)}</b></button>`).join("")}</div>
  </div>`;
}

function openWeigh() {
  const w = state.dayData?.weight;
  const goal = !w?.goal ? "" : w.eta === "reached" ? " · цель достигнута"
    : w.eta ? ` · цель ${kgFmt(w.goal)} к ${new Date(w.eta + "T12:00").toLocaleDateString("ru-RU", { day: "numeric", month: "short" })}` : ` · цель ${kgFmt(w.goal)}`;
  openSheet(`
    <div class="row between"><h2>Вес сегодня</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    ${w ? `<p class="small" style="margin:0 0 10px">Тренд <b>${kgFmt(w.trend)} кг</b> ${paceText(w)}<span class="muted">${goal}</span></p>`
      : '<p class="muted small" style="margin:0 0 10px">Запиши вес — покажу тренд и посчитаю реальный расход.</p>'}
    <form id="weigh-form" class="row">
      <input id="weigh-kg" type="text" inputmode="decimal" autocomplete="off" placeholder="кг" value="${w?.today ?? w?.last?.kg ?? ""}" autofocus>
      <button class="primary">Сохранить</button>
    </form>
    <p class="muted small">Лучше взвешиваться утром, после туалета и до еды — так точки ровнее.</p>
    ${w?.today != null ? '<button class="block danger" id="weigh-del">Удалить сегодняшнее взвешивание</button>' : ""}`);
  $("#weigh-form").onsubmit = async (e) => {
    e.preventDefault();
    const kg = Number($("#weigh-kg").value.replace(",", "."));
    if (!(kg >= 20 && kg <= 400)) return toast("Вес — число от 20 до 400 кг");
    try {
      const r = await quickWrite("/api/weight", { method: "PUT", json: { kg }, label: `вес ${kgFmt(kg)} кг` });
      closeSheet();
      if (!r.queued) toast("Вес записан");
      loadDay();
    } catch (err) { toast(err.message); }
  };
  $("#weigh-del")?.addEventListener("click", async () => {
    try { await api("/api/weight", { method: "DELETE" }); closeSheet(); loadDay(); } catch (err) { toast(err.message); }
  });
}

const MILESTONES = [7, 14, 30, 50, 100, 200, 365];

// Everything about runs that used to sit inline on the day screen.
function openStreak() {
  const st = state.dayData?.streaks;
  if (!st) return;
  const days = (n) => `${n} ${plural(n, "день", "дня", "дней")}`;
  const m = st.next_milestone;
  const line = (icon, text, hint = "") => `<li><span class="li-ico">${icon}</span><span>${text}${hint ? `<span class="muted small">${hint}</span>` : ""}</span></li>`;
  const freeze = st.frozen
    ? line(ICONS.snow, `Заморозка спасла ${esc(dayLabel(st.frozen).toLowerCase())}`, "Следующая — через неделю после неё")
    : line(ICONS.snow, st.freeze_ready ? "Заморозка готова" : "Заморозка уже потрачена", "Один пропуск в неделю не обрывает серию");
  openSheet(`
    <div class="row between"><h2>Серия</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="card">
      <div class="streak-big"><b>${days(st.days)}</b> <span class="muted">подряд с записями${st.today ? "" : " · сегодня ещё пусто"}</span></div>
      ${m && st.days ? `<div class="need"><span>До ${days(m)}</span><span>ещё ${m - st.days}</span></div>${bar(st.days, m)}` : ""}
      <ul class="insights">
        ${freeze}
        ${line(ICONS.target, `${days(st.in_goal)} в норме`, "Подряд в коридоре 85–105% нормы")}
        ${line(ICONS.dumbbell, `${days(st.protein)} с белком`, "Подряд с белком от 90% нормы")}
        ${st.guess ? line(ICONS.camera, `Глазомер: промах ${st.guess.off_percent}%`, `Обычный промах в «Угадай калории» за неделю, ${st.guess.n} ${plural(st.guess.n, "тарелка", "тарелки", "тарелок")}`) : ""}
      </ul>
    </div>
    <button class="block" data-open-badges>Значки</button>
    ${duelRow(state.streaks)}
    ${guessRow(state.streaks)}
    ${streaksRow(state.streaks) || '<p class="muted small">Общие серии с друзьями включаются в «Профиль → Уведомления».</p>'}`);
}

// A milestone reached today gets a moment, once.
function celebrate(st) {
  if (!st?.today || !MILESTONES.includes(st.days) || state.day !== isoDate(new Date())) return;
  const key = `ft-milestone:${state.me?.username}`;
  try {
    if (localStorage.getItem(key) === String(st.days)) return;
    localStorage.setItem(key, String(st.days));
  } catch { return; }
  setTimeout(() => toast(`${st.days} ${plural(st.days, "день", "дня", "дней")} подряд! Так держать`), 400);
}

// «Дуэль недели»: Monday to Sunday among those who share streaks, the metric changes every week.
function duelRow(st) {
  const d = st?.joined ? st.duel : null;
  if (!d) return "";
  return `<div class="streaks"><span class="streaks-title">Дуэль недели: ${esc(d.title)}</span>${d.people.map((p) =>
    `<span class="chip ${p.me ? "me" : ""}">${esc(p.me ? "ты" : p.name)} <b>${p.score}</b></span>`).join("")}
    <span class="muted small">Итог — в понедельник</span></div>`;
}

// «Угадай калории» among those who share streaks: the smallest usual miss first.
function guessRow(st) {
  const people = (st?.joined ? st.people : []).filter((p) => p.guess).sort((a, b) => a.guess.off_percent - b.guess.off_percent);
  if (!people.some((p) => !p.me)) return "";
  return `<div class="streaks"><span class="streaks-title">Глазомер за неделю</span>${people.map((p) =>
    `<span class="chip ${p.me ? "me" : ""}" title="${p.guess.n} ${plural(p.guess.n, "тарелка", "тарелки", "тарелок")}">${esc(p.me ? "ты" : p.name)} <b>${p.guess.off_percent}%</b></span>`).join("")}</div>`;
}

// Shared streaks. On the day screen only when someone besides me takes part.
function streaksRow(st, { others = false } = {}) {
  if (!st?.joined || !st.people.length) return "";
  if (others && !st.people.some((p) => !p.me)) return "";
  const chips = st.people.map((p) => `<span class="chip ${p.me ? "me" : ""}" title="${p.today ? "сегодня записано" : "сегодня ещё пусто"}">
    <span class="chip-ico ${p.today ? "ok" : ""}">${p.today ? ICONS.check : ICONS.clock}</span>${esc(p.me ? "ты" : p.name)} <b>${p.streak}</b></span>`).join("");
  return `<div class="streaks"><span class="streaks-title">Общие серии</span>${chips}
    ${st.people.length === 1 ? '<span class="muted small">Пока участвуешь только ты</span>' : ""}</div>`;
}

// Fibre, sugar, salt: a quiet reference line, not a goal to fail. Only the salt limit gets a colour.
const gFmt = (n) => String(r1(n)).replace(".", ",");
function nutrientLine(t, refs) {
  if (t.fiber == null && t.sugar == null && t.salt == null) return "";
  const item = (label, value, cls = "") => `<span class="nut-item ${cls}">${label} <b>${value}</b></span>`;
  return `<div class="nut" aria-label="Клетчатка, сахар и соль">
    ${t.fiber != null ? item("Клетчатка", `${r0(t.fiber)}${refs ? ` / ${refs.fiber}` : ""} г`) : ""}
    ${t.sugar != null ? item("Сахар", `${r0(t.sugar)} г`) : ""}
    ${t.salt != null ? item("Соль", `${gFmt(t.salt)}${refs ? ` / ${refs.salt}` : ""} г`, refs && t.salt > refs.salt ? "over" : "") : ""}
  </div>`;
}

// Footer of the summary card: each value stays whole, the pair may wrap between items.
function activityLine(a) {
  if (!a || (a.active_kcal == null && a.steps == null)) return "";
  const item = (icon, text) => `<span class="move-item"><span class="move-ico">${icon}</span>${text}</span>`;
  return `<div class="move" aria-label="Движение">
    ${a.active_kcal != null ? item(ICONS.flame, `<b>${fmtInt(a.active_kcal)}</b> ккал активности`) : ""}
    ${a.steps != null ? item(ICONS.steps, `<b>${fmtInt(a.steps)}</b> ${plural(r0(a.steps), "шаг", "шага", "шагов")}`) : ""}
  </div>`;
}

// Workouts under the movement line: confirmed in the coach chat, or done on the workout screen
// (those open their sets). Read-only offline: never queued. The one in progress is the banner on
// today's diary, and a line marked «идёт» on its own day otherwise.
// Each value stays whole (a no-break space before its unit); lines wrap only between them.
const workoutText = (w) => [esc(w.kind), `${r0(w.minutes)}\u00a0мин`, w.distance_km != null && `${gFmt(w.distance_km)}\u00a0км`,
  w.kcal != null && `${fmtInt(w.kcal)}\u00a0ккал`, w.avg_hr != null && `пульс\u00a0${r0(w.avg_hr)}`].filter(Boolean).join(" · ");
const workoutSetsText = (w) => [esc(w.kind), `${w.exercises_count}\u00a0упр.`, `${w.sets_count}\u00a0${plural(w.sets_count, "подход", "подхода", "подходов")}`,
  `${r0(w.minutes)}\u00a0мин`, w.kcal != null && `${fmtInt(w.kcal)}\u00a0ккал`].filter(Boolean).join(" · ");
function workoutLines(list, bannerShown = false) {
  list = bannerShown ? list.filter((w) => !w.in_progress) : list;
  if (!list.length) return "";
  const time = (w) => (w.time ? `<span class="muted">${esc(w.time)}</span> ` : "");
  return `<div class="workouts" aria-label="Тренировки">${list.map((w) => w.in_progress
    ? `<div class="wk" data-act="wk-open" role="button" tabindex="0">
        <span class="move-ico">${ICONS.dumbbell}</span>
        <span class="grow">${time(w)}${esc(w.kind)} <span class="badge db">идёт</span></span>
        <span class="move-ico muted">${ICONS.right}</span>
      </div>`
    : `<div class="wk ${w.sets_count ? "wk-open" : ""}" ${w.sets_count ? `data-workout-open="${w.id}" role="button" tabindex="0"` : ""}>
        <span class="move-ico">${ICONS.dumbbell}</span>
        <span class="grow">${time(w)}${w.sets_count ? workoutSetsText(w) : workoutText(w)}${w.source === "watch" ? ' <span class="badge">с часов</span>' : ""}</span>
        <button class="ghost wk-del" data-workout-del="${w.id}" aria-label="Удалить тренировку">${ICONS.trash}</button>
      </div>`).join("")}</div>`;
}

async function deleteWorkout(id) {
  if (!confirm("Удалить эту тренировку?")) return false;
  try {
    await api(`/api/workouts/${id}`, { method: "DELETE" });
    if (wkLoad()?.id === id) wkDrop();
    if (state.view === "training") loadTraining(); else loadDay();
    return true;
  } catch (err) { toast(err.message); return false; }
}

const PART_OF_DAY = [[5, "moon", "Перекус"], [11, "cup", "Завтрак"], [16, "bowl", "Обед"], [22, "plate", "Ужин"], [24, "apple", "Перекус"]];

// The card slides over a delete button: swipe left reveals it, the editor keeps its own.
function mealCard(m) {
  const at = new Date(m.eaten_at);
  const time = at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const [, icon, name] = PART_OF_DAY.find(([until]) => at.getHours() < until);
  // A queued meal isn't on the server yet: nothing to edit or delete until it is.
  if (m.queued) {
    return `<div class="meal-wrap"><div class="card meal queued" aria-label="${esc(m.title || name)}, ${r0(m.totals.kcal)} ккал — ждёт сети">
      <div class="meal-ico">${ICONS[icon]}</div>
      <div class="grow">
        <div class="meal-head"><span class="meal-title">${esc(m.title || name)}</span><span class="meal-kcal">${r0(m.totals.kcal)} <small>ккал</small></span></div>
        <div class="meal-items">${m.items.map((i) => `${esc(i.name)} ${r0(i.grams)} г`).join(" · ")}</div>
        <div class="meal-meta">${time} · <span class="badge wait">ждёт сети</span></div>
      </div>
    </div></div>`;
  }
  return `<div class="meal-wrap">
    <button class="meal-del" data-meal-del="${m.id}" aria-label="Удалить приём пищи" tabindex="-1">${ICONS.trash}<span>Удалить</span></button>
    <div class="card meal" data-meal="${m.id}" role="button" tabindex="0" aria-label="${esc(m.title || name)}, ${r0(m.totals.kcal)} ккал — изменить">
      <div class="meal-ico">${ICONS[icon]}${m.photo ? `<img src="/api/photos/${encodeURIComponent(m.photo)}" loading="lazy" decoding="async" alt="">` : ""}</div>
      <div class="grow">
        <div class="meal-head"><span class="meal-title">${esc(m.title || name)}</span><span class="meal-kcal">${r0(m.totals.kcal)} <small>ккал</small></span></div>
        <div class="meal-items">${m.items.map((i) => `${esc(i.name)} ${r0(i.grams)} г`).join(" · ")}</div>
        <div class="meal-meta">${time} · <i style="--c:var(--protein)"></i>Б ${r0(m.totals.protein)} <i style="--c:var(--fat)"></i>Ж ${r0(m.totals.fat)} <i style="--c:var(--carbs)"></i>У ${r0(m.totals.carbs)}</div>
      </div>
    </div>
  </div>`;
}

// The one delete flow, from the editor and from the swipe: confirm, delete, reload the day.
async function deleteMeal(id) {
  if (!confirm("Удалить этот приём пищи?")) return false;
  try {
    await api(`/api/meals/${id}`, { method: "DELETE" });
    loadDay();
    return true;
  } catch (err) { toast(err.message); return false; }
}

// ---------- day gestures: swipe between days, swipe a meal to delete ----------

const SWIPE_MIN = 60, MEAL_OPEN = -88;
let touch = null, openMeal = null;

function closeOpenMeal() {
  if (!openMeal) return;
  openMeal.style.transform = "";
  openMeal.closest(".meal-wrap")?.classList.remove("open");
  openMeal = null;
}

app.addEventListener("touchstart", (e) => {
  if (state.view !== "day" || e.touches.length !== 1) { touch = null; return; }
  const p = e.touches[0];
  // Leave the screen edges to the system back gesture.
  if (p.clientX < 20 || p.clientX > innerWidth - 20) { touch = null; return; }
  const meal = e.target.closest(".meal");
  touch = { x: p.clientX, y: p.clientY, t: Date.now(), meal, base: meal && meal === openMeal ? MEAL_OPEN : 0, axis: null, dx: 0 };
}, { passive: true });

app.addEventListener("touchmove", (e) => {
  if (!touch) return;
  const p = e.touches[0];
  const dx = p.clientX - touch.x, dy = p.clientY - touch.y;
  // Decide once, after a few pixels: vertical movement is a scroll and is left alone.
  if (!touch.axis && Math.hypot(dx, dy) > 8) touch.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
  if (touch.axis !== "x") return;
  touch.dx = dx;
  if (touch.meal) {
    touch.meal.classList.add("dragging");
    touch.meal.style.transform = `translateX(${Math.max(MEAL_OPEN - 24, Math.min(0, touch.base + dx))}px)`;
  }
}, { passive: true });

app.addEventListener("touchend", () => {
  const t = touch;
  touch = null;
  if (!t || t.axis !== "x") return;
  if (t.meal) {
    t.meal.classList.remove("dragging");
    const pos = t.base + t.dx;
    if (pos < MEAL_OPEN / 2) {
      if (openMeal !== t.meal) closeOpenMeal();
      openMeal = t.meal;
      openMeal.style.transform = `translateX(${MEAL_OPEN}px)`;
      openMeal.closest(".meal-wrap").classList.add("open");
    } else {
      t.meal.style.transform = "";
      if (openMeal === t.meal) closeOpenMeal();
    }
    t.meal.dataset.swiped = "1"; // the click that follows a drag isn't a tap
    setTimeout(() => delete t.meal.dataset.swiped, 50);
    return;
  }
  if (Math.abs(t.dx) < SWIPE_MIN || Date.now() - t.t > 700) return;
  const btn = $(`[data-act="${t.dx < 0 ? "next" : "prev"}"]`, app);
  if (btn && !btn.disabled) { closeOpenMeal(); btn.click(); }
});

app.addEventListener("touchcancel", () => {
  if (touch?.meal) { touch.meal.classList.remove("dragging"); touch.meal.style.transform = touch.meal === openMeal ? `translateX(${MEAL_OPEN}px)` : ""; }
  touch = null;
});

// Long press on the water tile opens the −/+ sheet, like its small button does.
let pressTimer = null, pressFired = false;
app.addEventListener("pointerdown", (e) => {
  if (!e.target.closest('[data-act="water-add"]')) return;
  pressFired = false;
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => { pressFired = true; navigator.vibrate?.(15); renderWaterSheet(); }, 500);
});
["pointerup", "pointercancel", "pointerleave"].forEach((ev) => app.addEventListener(ev, () => clearTimeout(pressTimer)));
app.addEventListener("touchmove", () => clearTimeout(pressTimer), { passive: true });
app.addEventListener("contextmenu", (e) => { if (e.target.closest('[data-act="water-add"]')) e.preventDefault(); });

app.addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  const mealEl = e.target.closest("[data-meal]");
  const sug = e.target.closest("[data-suggest]");
  const del = e.target.closest("[data-meal-del]");
  const wdel = e.target.closest("[data-workout-del]");
  if (wdel) return deleteWorkout(Number(wdel.dataset.workoutDel));
  if (sug) return repeatMeal(state.dayData.suggest[Number(sug.dataset.suggest)]);
  if (del) return deleteMeal(Number(del.dataset.mealDel)).then((done) => { if (!done) closeOpenMeal(); });
  if (mealEl?.dataset.swiped) return;
  // A tap anywhere while a card shows its delete button just closes it.
  if (openMeal) { closeOpenMeal(); if (mealEl) return; }
  if (act === "water-add" && pressFired) { pressFired = false; return; } // the long press already opened the sheet
  if (act === "prev" || act === "next") {
    const d = new Date(state.day + "T12:00");
    d.setDate(d.getDate() + (act === "prev" ? -1 : 1));
    state.day = isoDate(d);
    loadDay();
  } else if (act === "reports") {
    loadStats();
  } else if (act === "back") {
    loadDay();
  } else if (act === "period") {
    state.statsDays = Number(e.target.closest("[data-days]").dataset.days);
    state.selected = null;
    loadStats();
  } else if (act === "bar") {
    state.selected = e.target.closest("[data-date]").dataset.date;
    renderStats();
  } else if (act === "open-day") {
    state.day = state.selected;
    loadDay();
  } else if (act === "coach-stop") {
    stopCoach();
  } else if (act === "coach-fresh") {
    api("/api/coach/fresh", { method: "POST" }).then((r) => {
      if (!state.coach) return;
      state.coach.context_from_id = r.context_from_id;
      if (state.view === "coach") renderCoach();
      toast("Новый разговор: прежнюю переписку коуч не учитывает");
    }).catch((err) => toast(err.message));
  } else if (act === "coach-clear") {
    if (!confirm("Очистить переписку с коучем?")) return;
    api("/api/coach", { method: "DELETE" }).then(() => loadCoach()).catch((err) => toast(err.message));
  } else if (act === "weigh") {
    openWeigh();
  } else if (act === "water-add") {
    addWater(GLASS_ML);
  } else if (act === "water-sheet") {
    renderWaterSheet();
  } else if (act === "streak") {
    openStreak();
  } else if (act === "reserve") {
    openReserve();
  } else if (act === "badges") {
    openBadges();
  } else if (act === "profile-back") {
    profileBack();
  } else if (act?.startsWith("profile:")) {
    openProfileSection(act.slice(8));
  } else if (act === "apply-adaptive") {
    applyGoals(state.stats.energy.adaptive.suggested);
  } else if (act === "review") {
    makeReview();
  } else if (act === "recap") {
    openRecap();
  } else if (act === "save-weight") {
    saveWeight();
  } else if (act === "ex-history") {
    const ex = state.training?.exercises.find((x) => x.id === Number(e.target.closest("[data-ex]").dataset.ex));
    if (ex) openExerciseHistory(ex.id, ex.name, ex.measure);
  } else if (act === "gym-stats") {
    loadTraining("stats");
  } else if (act === "meas-add") {
    openMeasureForm();
  } else if (act === "meas-kind") {
    openMeasureChart(e.target.closest("[data-kind]").dataset.kind);
  } else if (act === "add") {
    openAdd();
  } else if (act === "profile" || act === "settings") {
    openProfile();
  } else if (act === "profile-exit") {
    profileExit();
  } else if (mealEl) {
    const meal = state.dayData.meals.find((m) => m.id === Number(mealEl.dataset.meal));
    if (meal) openEditor({ id: meal.id, title: meal.title, eaten_at: meal.eaten_at, photo: meal.photo, items: meal.items.map((i) => ({ ...i, options: [] })), comment: "" });
  }
});
app.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches(".meal[data-meal], .wk[role=button]")) { e.preventDefault(); e.target.click(); }
});
// A thumbnail that is gone (kept N days) or fails to load leaves the icon under it visible.
document.addEventListener("error", (e) => {
  if (e.target instanceof HTMLImageElement && e.target.matches(".meal-ico img, img.preview")) e.target.remove();
}, true);

// ---------- reports ----------

const PERIODS = [[7, "Неделя"], [30, "Месяц"], [90, "3 месяца"]];
const shortDate = (iso) => new Date(iso + "T12:00").toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};

async function loadStats() {
  leaveScreenHash();
  showTabs("reports");
  showSkeleton("reports");
  state.view = "reports";
  try {
    const [stats, review, found, recap] = await Promise.all([
      api(`/api/stats?days=${state.statsDays}`),
      state.review ? Promise.resolve(state.review) : api("/api/review"),
      api("/api/insights").catch(() => []),
      api("/api/recap").catch(() => null),
    ]);
    state.recap = recap;
    state.stats = stats;
    state.review = review;
    state.insights = found;
    renderStats();
  } catch (err) {
    if (err.status === 401) return renderAuth();
    app.innerHTML = `<div class="card error">${esc(err.message)}</div>`;
  }
}

function kcalChart(s) {
  const W = 320, H = 150, top = 8, bottom = 18, n = s.days.length;
  const goal = s.goals.kcal;
  const max = Math.max(goal * 1.15, ...s.days.map((d) => d.kcal));
  const y = (v) => top + (H - top - bottom) * (1 - v / max);
  const slot = W / n, gap = n > 40 ? 1 : 2, bw = Math.min(28, Math.max(1, slot - gap));
  const rx = Math.min(4, bw / 2);
  // Rounded top, square base: a rounded rect plus a square patch over its bottom corners.
  const column = (x, yTop, h, cls = "") => `<rect x="${x}" y="${yTop}" width="${bw}" height="${h}" rx="${Math.min(rx, h / 2)}" class="${cls}"/>
      <rect x="${x}" y="${yTop + h - Math.min(h, rx)}" width="${bw}" height="${Math.min(h, rx)}" class="${cls}"/>`;
  const base = H - bottom, yGoal = y(goal);
  const bars = s.days.map((d, i) => {
    const x = i * slot + (slot - bw) / 2;
    const sel = d.date === state.selected;
    const h = d.kcal > 0 ? Math.max(2, base - y(d.kcal)) : 0;
    // Over the tolerance only the part above the goal line changes colour: the day still had its norm.
    const mark = !h ? "" : isOver(d.kcal, goal)
      ? `<rect x="${x}" y="${yGoal}" width="${bw}" height="${base - yGoal}"/>${column(x, base - h, yGoal - (base - h), "over")}`
      : column(x, base - h, h);
    return `<g class="b ${sel ? "sel" : ""}" data-act="bar" data-date="${d.date}">
      <rect class="hit" x="${i * slot}" y="0" width="${slot}" height="${H}"/>${mark}</g>`;
  }).join("");
  const ticks = [0, Math.floor((n - 1) / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i)
    .map((i) => `<text x="${(i + 0.5) * slot}" y="${H - 4}" text-anchor="${i === 0 ? "start" : i === n - 1 ? "end" : "middle"}">${esc(shortDate(s.days[i].date))}</text>`).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Калории по дням">
    <line class="base" x1="0" x2="${W}" y1="${H - bottom}" y2="${H - bottom}"/>
    ${bars}
    <line class="goal" x1="0" x2="${W}" y1="${y(goal)}" y2="${y(goal)}"/>
    <text class="goal-label" x="${W}" y="${y(goal) - 4}" text-anchor="end">норма ${goal}</text>
    ${ticks}
  </svg>`;
}

function weightChart(s) {
  const pts = s.weights;
  if (pts.length < 2) return `<p class="muted small">${pts.length ? "Ещё одно взвешивание — и появится график." : "За этот период взвешиваний нет."}</p>`;
  const W = 320, H = 120, top = 10, bottom = 18, left = 4, right = 4;
  const t0 = new Date(s.from + "T12:00").getTime(), t1 = new Date(s.to + "T12:00").getTime();
  const kgs = pts.flatMap((p) => [p.kg, p.trend ?? p.kg]);
  const lo = Math.floor(Math.min(...kgs) - 0.5), hi = Math.ceil(Math.max(...kgs) + 0.5);
  const x = (iso) => left + (W - left - right) * (t1 === t0 ? 0.5 : (new Date(iso + "T12:00").getTime() - t0) / (t1 - t0));
  const y = (kg) => top + (H - top - bottom) * (1 - (kg - lo) / (hi - lo));
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(p.date).toFixed(1)},${y(p.trend ?? p.kg).toFixed(1)}`).join(" ");
  const dots = pts.map((p) => `<circle cx="${x(p.date)}" cy="${y(p.kg)}" r="${pts.length > 40 ? 2 : 3}"><title>${esc(shortDate(p.date))}: ${p.kg} кг, тренд ${r1(p.trend ?? p.kg)}</title></circle>`).join("");
  return `<svg class="chart weight" viewBox="0 0 ${W} ${H}" role="img" aria-label="Вес по дням">
    <line class="grid" x1="0" x2="${W}" y1="${y(hi)}" y2="${y(hi)}"/><line class="grid" x1="0" x2="${W}" y1="${y(lo)}" y2="${y(lo)}"/>
    <text x="${W}" y="${y(hi) + 12}" text-anchor="end">${hi} кг</text><text x="${W}" y="${y(lo) - 4}" text-anchor="end">${lo} кг</text>
    <path d="${path}"/>${dots}
    <text x="0" y="${H - 4}">${esc(shortDate(s.from))}</text><text x="${W}" y="${H - 4}" text-anchor="end">${esc(shortDate(s.to))}</text>
  </svg>`;
}

function renderStats() {
  const s = state.stats;
  const g = s.goals, a = s.avg;
  const sel = s.days.find((d) => d.date === state.selected);
  const todayW = s.weights.find((w) => w.date === s.to);
  const tr = (w) => w.trend ?? w.kg;
  const delta = s.weights.length >= 2 ? r1(tr(s.weights.at(-1)) - tr(s.weights[0])) : null;
  showTabs("reports");
  app.innerHTML = `
    ${tabTop("Отчёты", `${shortDate(s.from)} — ${shortDate(s.to)}`)}
    <div class="seg">${PERIODS.map(([d, l]) => `<button data-act="period" data-days="${d}" class="${d === state.statsDays ? "on" : ""}">${l}</button>`).join("")}</div>
    <div class="tiles">
      <div class="tile"><span class="muted small">Серия</span><b>${s.streak}</b><span class="muted small">${plural(s.streak, "день", "дня", "дней")} подряд</span></div>
      <div class="tile"><span class="muted small">В норме</span><b>${s.in_goal_days}<small> / ${s.logged_days}</small></b><span class="muted small">дней с записями</span></div>
      <div class="tile"><span class="muted small">В среднем</span><b>${r0(a.kcal)}</b><span class="muted small">ккал/день</span></div>
    </div>
    ${recapCard(state.recap)}
    ${insightsCard(state.insights)}
    ${reviewCard()}
    <div class="card">
      <div class="row between"><b>Калории</b><span class="muted small">${s.logged_days ? `среднее ${r0(a.kcal)} из ${g.kcal}` : "нет записей"}</span></div>
      ${kcalChart(s)}
      <div class="sel-info small">${sel
        ? `<span><b>${esc(dayLabel(sel.date))}</b>: ${r0(sel.kcal)} ккал · Б ${r0(sel.protein)} Ж ${r0(sel.fat)} У ${r0(sel.carbs)}</span><button class="ghost" data-act="open-day">Открыть ›</button>`
        : '<span class="muted">Нажми на столбик, чтобы увидеть день</span>'}</div>
    </div>
    <div class="card">
      <div class="row between"><b>Вес</b><span class="muted small">${delta === null ? (s.last_weight ? `последний: ${s.last_weight.kg} кг, ${esc(shortDate(s.last_weight.date))}` : "") : `тренд ${delta > 0 ? "+" : delta < 0 ? "−" : ""}${String(Math.abs(delta)).replace(".", ",")} кг за период`}</span></div>
      ${weightChart(s)}
      ${outlookLine(s.outlook)}
      <p class="muted small" style="margin:6px 0 0">Точки — взвешивания, линия — сглаженный тренд: суточные скачки воды почти не двигают её.</p>
      <form class="row" id="weight-form" style="margin-top:10px">
        <input id="weight" type="text" inputmode="decimal" autocomplete="off" placeholder="Вес сегодня, кг" value="${todayW ? todayW.kg : ""}">
        <button class="primary" data-act="save-weight" type="button">${todayW ? "Обновить" : "Записать"}</button>
      </form>
    </div>
    <button class="ghost-line block with-ico meas-empty" data-act="gym-stats">${ICONS.dumbbell}Замеры тела и прогресс в упражнениях — в «Тренировках»</button>
    ${energyCard(s)}
    <div class="card">
      <b>БЖУ в среднем за день</b>
      <div class="macros">
        ${[["Белки", a.protein, g.protein, "var(--protein)"], ["Жиры", a.fat, g.fat, "var(--fat)"], ["Углеводы", a.carbs, g.carbs, "var(--carbs)"]]
          .map(([n, v, goal, c]) => `<div class="macro"><span class="muted small">${n}</span><b>${r0(v)} / ${goal} г</b>${bar(v, goal, c)}</div>`).join("")}
      </div>
      ${extraAverages(a, s.refs)}
      <p class="muted small" style="margin:10px 0 0">Среднее считается только по дням, где есть записи.</p>
    </div>
`;
  $("#weight-form").onsubmit = (e) => { e.preventDefault(); saveWeight(); };
}

// Where the weight is heading, in words: the date it meets the goal at the last four weeks' pace.
function outlookLine(w) {
  if (!w?.goal) return "";
  const goal = `${kgFmt(w.goal)} кг`;
  let text;
  if (w.eta === "reached") text = `Цель ${goal} достигнута`;
  else if (w.eta) text = `При таком темпе ${goal} будет к <b>${new Date(w.eta + "T12:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: new Date(w.eta).getFullYear() === new Date().getFullYear() ? undefined : "numeric" })}</b>`;
  else if (w.kg_per_week == null) text = `Прогноз до ${goal} появится, когда взвешиваний наберётся на неделю`;
  else text = `Сейчас вес к цели ${goal} не движется: ${paceText(w)}`;
  return `<p class="outlook with-ico">${ICONS.flag}<span>${text}</span></p>`;
}

// Fibre and salt against their reference points, sugar as a bare number; each only with data.
function extraAverages(a, refs) {
  if (!refs || (a.fiber == null && a.sugar == null && a.salt == null)) return "";
  const cells = [
    a.fiber != null ? `<div class="macro"><span class="muted small">Клетчатка</span><b>${r0(a.fiber)} / ${refs.fiber} г</b>${bar(a.fiber, refs.fiber, "var(--fiber)", false)}</div>` : "",
    a.salt != null ? `<div class="macro"><span class="muted small">Соль</span><b>${gFmt(a.salt)} / ${refs.salt} г</b>${bar(a.salt, refs.salt, "var(--salt)")}</div>` : "",
    a.sugar != null ? `<div class="macro"><span class="muted small">Сахар</span><b>${r0(a.sugar)} г</b><span class="muted small">весь, не только добавленный</span></div>` : "",
  ].join("");
  return `<div class="macros extra">${cells}</div>`;
}

function energyCard(s) {
  const e = s.energy, ad = e.adaptive, g = s.goals;
  let main;
  if (ad.ready) {
    const kgw = ad.kg_per_week;
    const sug = ad.suggested;
    const differs = sug && Math.abs(sug.kcal - g.kcal) >= 50;
    main = `<div class="energy-big"><b>~${fmtInt(ad.tdee)}</b> <span class="muted">ккал в день</span></div>
      <p class="small muted" style="margin:2px 0 0">Ты ел в среднем ${fmtInt(ad.avg_intake)} ккал, вес ${kgw > 0 ? "+" : kgw < 0 ? "−" : ""}${String(Math.abs(kgw)).replace(".", ",")} кг в неделю — значит, тратишь примерно столько.</p>
      ${differs ? `<div class="calc"><div class="small muted">Норма под твою цель по этому расходу:</div><div>${goalsLine(sug)}</div>
        <button class="block" data-act="apply-adaptive" style="margin-top:8px">Обновить норму</button></div>` : ""}`;
  } else {
    const pct = (have, need) => Math.min(100, Math.round((100 * have) / need));
    main = `<p class="small muted" style="margin:4px 0 8px">Посчитаю твой реальный расход по дневнику и весу, когда наберётся данных за последние 4 недели:</p>
      <div class="need"><span>Дни с записями</span><span>${ad.logged_days} из ${ad.need_logged_days}</span></div>${bar(pct(ad.logged_days, ad.need_logged_days), 100)}
      <div class="need"><span>Взвешивания: разброс дат</span><span>${ad.weigh_in_span_days} из ${ad.need_span_days} дн.</span></div>${bar(pct(ad.weigh_in_span_days, ad.need_span_days), 100)}`;
  }
  const extra = [
    e.formula ? `По формуле: ~${fmtInt(e.formula.tdee)} ккал` : "",
    e.activity ? `Часы: ${[e.activity.active_kcal != null ? `${fmtInt(e.activity.active_kcal)} ккал активности` : "",
      e.activity.steps != null ? `${fmtInt(e.activity.steps)} ${plural(r0(e.activity.steps), "шаг", "шага", "шагов")}` : ""].filter(Boolean).join(" · ")} в среднем за ${e.activity.days} ${plural(e.activity.days, "день", "дня", "дней")}` : "",
  ].filter(Boolean);
  return `<div class="card">
    <b>Расход энергии</b>
    ${main}
    ${extra.length ? `<div class="energy-extra small muted">${extra.map((x) => `<div>${x}</div>`).join("")}</div>` : ""}
  </div>`;
}

// ---- training progress and body measurements on Reports ----

// A line over points [{label, v}] spaced evenly: an exercise's sessions, a measurement's days.
function lineChart(pts, fmt, label) {
  if (pts.length < 2) return `<p class="muted small">${pts.length ? "Ещё одна запись — и появится график." : "Пока нет данных для графика."}</p>`;
  const W = 320, H = 120, top = 12, bottom = 18, left = 6, right = 6;
  const vs = pts.map((p) => p.v), span = Math.max(...vs) - Math.min(...vs) || 1;
  const lo = Math.min(...vs) - span * 0.15, hi = Math.max(...vs) + span * 0.15;
  const x = (i) => left + (W - left - right) * (i / (pts.length - 1));
  const y = (v) => top + (H - top - bottom) * (1 - (v - lo) / (hi - lo));
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const dots = pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.v)}" r="${pts.length > 30 ? 2 : 3}"><title>${esc(p.label)}: ${esc(fmt(p.v))}</title></circle>`).join("");
  const maxI = vs.indexOf(Math.max(...vs));
  return `<svg class="chart line" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">
    <line class="base" x1="0" x2="${W}" y1="${H - bottom}" y2="${H - bottom}"/>
    <path d="${path}"/>${dots}
    <text x="${Math.min(W - 40, Math.max(0, x(maxI) - 20))}" y="${y(vs[maxI]) - 5}">${esc(fmt(vs[maxI]))}</text>
    <text x="0" y="${H - 4}">${esc(pts[0].label)}</text><text x="${W}" y="${H - 4}" text-anchor="end">${esc(pts.at(-1).label)}</text>
  </svg>`;
}

// One number per session, as /api/training/summary compares them.
const EX_VALUE = { weight_reps: "e1rm", reps: "best_reps", time: "max_seconds", distance: "minutes" };
const exValue = (measure, h) => h[EX_VALUE[measure]] ?? (measure === "weight_reps" ? h.best_weight_kg ?? h.best_reps : null) ?? null;
function exFmt(measure, v) {
  if (v == null) return "—";
  if (measure === "weight_reps") return `${dec(v)} кг`;
  if (measure === "reps") return `${r0(v)} повт.`;
  if (measure === "time") return v >= 60 ? clock(v * 1000) : `${r0(v)} с`;
  return `${dec(v)} мин`;
}
const trendCls = (a, b) => (a == null || b == null || a === b ? "flat" : b > a ? "up" : "down");

function weeksChart(weeks) {
  const W = 320, H = 110, top = 14, bottom = 18, n = weeks.length;
  const max = Math.max(3, ...weeks.map((w) => w.workouts));
  const slot = W / n, bw = Math.min(26, slot - 8), base = H - bottom;
  const bars = weeks.map((w, i) => {
    const x = i * slot + (slot - bw) / 2, h = w.workouts ? Math.max(3, (base - top) * (w.workouts / max)) : 0;
    return `<g class="b">${h ? `<rect x="${x}" y="${base - h}" width="${bw}" height="${h}" rx="${Math.min(4, h / 2)}"><title>${w.workouts} · ${w.minutes} мин · ${w.sets} ${setsWord(w.sets)}</title></rect>
      <text x="${x + bw / 2}" y="${base - h - 3}" text-anchor="middle">${w.workouts}</text>` : ""}</g>`;
  }).join("");
  const tick = (i, anchor) => `<text x="${anchor === "start" ? i * slot : anchor === "end" ? (i + 1) * slot : (i + 0.5) * slot}" y="${H - 4}" text-anchor="${anchor}">${esc(shortDate(weeks[i].start))}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Тренировок в неделю">
    <line class="base" x1="0" x2="${W}" y1="${base}" y2="${base}"/>${bars}${tick(0, "start")}${tick(n - 1, "end")}</svg>`;
}

function trainingCard(t) {
  const total = t?.weeks?.reduce((a, w) => a + w.workouts, 0) || 0;
  if (!total) return "";
  return `<div class="card">
    <div class="row between"><b>Прогресс</b><span class="muted small">${total} ${plural(total, "тренировка", "тренировки", "тренировок")} за 8 недель</span></div>
    ${weeksChart(t.weeks)}
    <p class="muted small" style="margin:4px 0 0">Тренировок в неделю</p>
    ${t.exercises.length ? `<div class="ex-progress">${t.exercises.map((e) => `<button class="ex-prog" data-act="ex-history" data-ex="${e.id}">
      <span class="grow">${esc(e.name)}</span>
      <span class="ex-prog-val ${trendCls(e.first, e.last)}">${e.first === e.last ? exFmt(e.measure, e.last) : `${exFmt(e.measure, e.first).replace(/ \S+$/, "")} → ${exFmt(e.measure, e.last)}`}</span>
      <span class="muted">${ICONS.right}</span></button>`).join("")}</div>
      <p class="muted small" style="margin:8px 0 0">За 90 дней, у силовых — расчётный максимум на 1 повтор.</p>` : ""}
  </div>`;
}

let exHistory = null; // { id, name, measure, list }
async function openExerciseHistory(id, name, measure) {
  openSheet(`<div class="row between"><h2>${esc(name)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div id="ex-hist"><div class="skeleton"></div><div class="skeleton"></div></div>`);
  let list;
  try { list = await api(`/api/exercises/${id}/history`); } catch (err) {
    const box = $("#ex-hist");
    if (box) box.innerHTML = `<p class="muted small">${esc(err.status === 0 ? "Нет сети — история откроется, когда появится связь" : err.message)}</p>`;
    return;
  }
  exHistory = { id, name, measure, list };
  const box = $("#ex-hist");
  if (box) box.innerHTML = exHistoryHtml(list, name, measure);
}

// An exercise's sessions from /api/exercises/{id}/history: the chart, then the sets, newest first.
function exHistoryHtml(list, name, measure) {
  if (!list.length) return '<p class="muted small">Завершённых подходов пока нет.</p>';
  const pts = list.map((h) => ({ label: shortDate(h.date), v: exValue(measure, h) })).filter((p) => p.v != null);
  const what = { weight_reps: "расчётный максимум на 1 повтор", reps: "лучший подход", time: "самое долгое удержание", distance: "минут за тренировку" }[measure];
  return `<p class="muted small" style="margin:0">${list.length} ${plural(list.length, "тренировка", "тренировки", "тренировок")} · график: ${what}</p>
    ${lineChart(pts, (v) => exFmt(measure, v), name)}
    <div class="hist-list">${list.slice().reverse().map((h) => `<div class="hist-row"><span class="muted">${esc(shortDate(h.date))}</span><span>${esc(h.sets)}</span></div>`).join("")}</div>`;
}

const cmFmt = (n) => String(r1(n)).replace(".", ",");
const cmDelta = (d) => (Math.abs(d) < 0.05 ? "±0" : `${d > 0 ? "+" : "−"}${cmFmt(Math.abs(d))}`);

function measuresCard(m) {
  if (!m) return "";
  const have = m.kinds.filter((k) => k.last);
  if (!have.length) return `<button class="ghost-line block with-ico meas-empty" data-act="meas-add">${ICONS.plus}Записать замеры тела</button>`;
  return `<div class="card">
    <div class="row between"><b>Замеры</b><span class="muted small">${esc(shortDate(have.map((k) => k.last.date).sort().at(-1)))}</span></div>
    <div class="meas-list">${have.map((k) => `<button class="ex-prog" data-act="meas-kind" data-kind="${k.kind}">
      <span class="grow">${esc(k.label)}</span><b>${cmFmt(k.last.cm)} см</b>
      ${k.previous ? `<span class="muted small meas-delta">${cmDelta(k.last.cm - k.previous.cm)}</span>` : ""}</button>`).join("")}</div>
    <button class="block" data-act="meas-add" style="margin-top:10px">Записать замеры</button>
  </div>`;
}

function openMeasureForm() {
  const today = isoDate(new Date());
  const kinds = state.measures?.kinds || [];
  openSheet(`<div class="row between"><h2>Замеры тела</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small" style="margin:0">Сантиметровой лентой, утром, в одних и тех же местах. Заполни только то, что мерил.</p>
    <label for="meas-date">Дата</label><input id="meas-date" type="date" value="${today}" max="${today}">
    <div class="meas-form">${kinds.map((k) => `<div><label for="meas-${k.kind}">${esc(k.label)}, см</label>
      <input id="meas-${k.kind}" data-meas="${k.kind}" inputmode="decimal" autocomplete="off" placeholder="${k.last ? cmFmt(k.last.cm) : ""}"></div>`).join("")}</div>
    <button class="primary block" data-meas-save style="margin-top:14px">Сохранить</button>`);
}

async function saveMeasures(btn) {
  const values = {};
  for (const input of sheetBody.querySelectorAll("[data-meas]")) {
    const v = num(input.value);
    if (v == null) continue;
    if (!(v >= 10 && v <= 300)) return toast("Замер: от 10 до 300 см");
    values[input.dataset.meas] = v;
  }
  if (!Object.keys(values).length) return toast("Впиши хотя бы один замер");
  btn.disabled = true;
  try {
    state.measures = await api("/api/measurements", { method: "PUT", json: { date: $("#meas-date").value || undefined, values } });
    closeSheet();
    toast("Замеры записаны");
    if (state.view === "reports" && state.stats) renderStats();
    else if (state.view === "training" && state.trainingTab) renderTraining();
  } catch (err) {
    btn.disabled = false;
    toast(err.status === 0 ? "Нужна сеть" : err.message);
  }
}

function openMeasureChart(kind) {
  const k = state.measures?.kinds.find((x) => x.kind === kind);
  if (!k) return;
  const pts = k.points.map((p) => ({ label: shortDate(p.date), v: p.cm }));
  const change = k.first && k.last && k.first.date !== k.last.date ? `${cmDelta(k.last.cm - k.first.cm)} см с ${shortDate(k.first.date)}` : "";
  openSheet(`<div class="row between"><h2>${esc(k.label)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    ${change ? `<p class="muted small" style="margin:0">${esc(change)}</p>` : ""}
    ${lineChart(pts, (v) => `${cmFmt(v)} см`, k.label)}
    <div class="hist-list">${k.points.slice().reverse().slice(0, 12).map((p) => `<div class="hist-row"><span class="muted">${esc(shortDate(p.date))}</span><span>${cmFmt(p.cm)} см</span></div>`).join("")}</div>
    <button class="block" data-meas-new style="margin-top:12px">Записать замеры</button>`);
}

function insightsCard(list) {
  if (!list?.length) return "";
  return `<div class="card"><b>Наблюдения за 2 недели</b>
    <ul class="insights">${list.map((i) => `<li><span class="li-ico">${iconOf(i.icon)}</span><span>${esc(i.text)}</span></li>`).join("")}</ul></div>`;
}

// «Итоги месяца»: counted from the diary, no model. The card on Reports opens the sheet.
const RECAP_MIN_DAYS = 3;
const monthGen = (ym) => new Date(ym + "-15T12:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long" }).replace(/^\d+\s+/, "");
const monthNom = (ym) => { const m = new Date(ym + "-15T12:00").toLocaleDateString("ru-RU", { month: "long" }); return m[0].toUpperCase() + m.slice(1); };
const daysWord = (n) => `${n} ${plural(n, "день", "дня", "дней")}`;

function recapCard(r) {
  if (!r || r.logged_days < RECAP_MIN_DAYS) return "";
  return `<button class="card recap-card" data-act="recap">
    <span class="li-ico">${ICONS.party}</span>
    <span class="grow"><b>${r.complete ? `Итоги ${monthGen(r.month)}` : `${monthNom(r.month)}: месяц идёт`}</b>
      <span class="muted small">${daysWord(r.logged_days)} с записями · ${r.in_goal_days} в норме</span></span>
    ${ICONS.right}
  </button>`;
}

function recapHtml(r) {
  const fact = (icon, text, hint = "") => `<li><span class="li-ico">${icon}</span><span>${text}${hint ? `<span class="muted small">${hint}</span>` : ""}</span></li>`;
  const kg = (n) => String(n).replace(".", ",").replace("-", "−");
  const nav = (ym, icon, label) => ym
    ? `<button class="ghost" data-recap-month="${ym}" aria-label="${label}">${icon}</button>`
    : `<button class="ghost" disabled aria-hidden="true">${icon}</button>`;
  return `
    <div class="row between"><h2>${r.complete ? `Итоги ${monthGen(r.month)}` : `${monthNom(r.month)} — месяц ещё идёт`}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="row between recap-nav">${nav(r.prev, ICONS.left, "Предыдущий месяц")}<span class="muted small">${monthNom(r.month)} ${r.month.slice(0, 4)}</span>${nav(r.next, ICONS.right, "Следующий месяц")}</div>
    ${!r.logged_days ? '<p class="muted center">В этом месяце записей нет.</p>' : `
    ${r.photos.length ? `<div class="collage n${r.photos.length}">${r.photos.map((p) =>
      `<img src="/api/photos/${encodeURIComponent(p.photo)}" loading="lazy" decoding="async" alt="${esc(dayLabel(p.date))}">`).join("")}</div>` : ""}
    <div class="tiles">
      <div class="tile"><span class="muted small">С записями</span><b>${r.logged_days}<small> / ${r.days_total}</small></b><span class="muted small">${plural(r.logged_days, "день", "дня", "дней")}</span></div>
      <div class="tile"><span class="muted small">В норме</span><b>${r.in_goal_days}</b><span class="muted small">${plural(r.in_goal_days, "день", "дня", "дней")}</span></div>
      <div class="tile"><span class="muted small">В среднем</span><b>${r.avg_kcal}</b><span class="muted small">ккал/день</span></div>
    </div>
    <div class="card">
      <ul class="insights" style="margin-top:0">
        ${r.best_day ? fact(ICONS.flag, `Лучший день — ${esc(dayLabel(r.best_day.date).toLowerCase())}`, `${r.best_day.kcal} ккал и ${r.best_day.protein} г белка: в норме и белка больше всего`) : ""}
        ${fact(ICONS.flame, `${daysWord(r.longest_run)} подряд`, "Самая длинная серия записей за месяц")}
        ${fact(ICONS.dumbbell, `${daysWord(r.protein_days)} с белком`, "Белок от 90% нормы")}
        ${fact(ICONS.plate, `${r.meals} ${plural(r.meals, "приём пищи", "приёма пищи", "приёмов пищи")}`)}
        ${r.weight ? fact(ICONS.scale, `Вес: ${r.weight.delta > 0 ? "+" : ""}${kg(r.weight.delta)} кг`, `С ${kg(r.weight.from)} до ${kg(r.weight.to)} кг между первым и последним взвешиванием`) : ""}
        ${r.guess ? fact(ICONS.camera, `Глазомер: промах ${r.guess.off_percent}%`, `Обычный промах в «Угадай калории», ${r.guess.n} ${plural(r.guess.n, "тарелка", "тарелки", "тарелок")}`) : ""}
      </ul>
    </div>
    ${r.top.length ? `<div class="card"><b>Чаще всего в тарелке</b>
      <ol class="recap-top">${r.top.map((t) => `<li><span>${esc(t.name)}</span><span class="muted small">${t.times} ${plural(t.times, "раз", "раза", "раз")}</span></li>`).join("")}</ol></div>` : ""}
    <button class="block" data-recap-share>Поделиться картинкой</button>`}`;
}

// The recap as one picture for a chat: the collage and the main numbers, drawn on this device.
async function recapPicture(r) {
  const W = 1080, PAD = 64, GAP = 12;
  const photos = (await Promise.all(r.photos.slice(0, 9).map(async (p) => {
    const img = new Image();
    img.src = `/api/photos/${encodeURIComponent(p.photo)}`;
    try { await img.decode(); return img; } catch { return null; }
  }))).filter(Boolean);
  const shown = photos.slice(0, photos.length >= 9 ? 9 : photos.length >= 6 ? 6 : photos.length >= 3 ? 3 : 0);
  const cell = (W - 2 * PAD - 2 * GAP) / 3;
  const collageH = shown.length ? (shown.length / 3) * cell + (shown.length / 3 - 1) * GAP : 0;
  const lines = [
    r.best_day ? `Лучший день — ${dayLabel(r.best_day.date).toLowerCase()}` : "",
    `Самая длинная серия — ${daysWord(r.longest_run)}`,
    r.top.length ? `Чаще всего: ${r.top.slice(0, 3).map((t) => t.name.toLowerCase()).join(", ")}` : "",
  ].filter(Boolean);
  const H = PAD + 150 + (collageH ? collageH + 48 : 0) + 190 + lines.length * 58 + PAD + 30;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d");
  const bg = x.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#14532d"); bg.addColorStop(1, "#0b1f14");
  x.fillStyle = bg; x.fillRect(0, 0, W, H);
  const font = (px, weight = 400) => (x.font = `${weight} ${px}px -apple-system, system-ui, "Segoe UI", Roboto, sans-serif`);
  x.textBaseline = "top";
  x.fillStyle = "#fff"; font(78, 700);
  x.fillText(r.complete ? `Итоги ${monthGen(r.month)}` : monthNom(r.month), PAD, PAD);
  x.fillStyle = "rgba(255,255,255,.6)"; font(32);
  x.fillText(`${r.month.slice(0, 4)} · КБЖУ по фото`, PAD, PAD + 96);
  let y = PAD + 150;
  shown.forEach((img, k) => {
    const side = Math.min(img.naturalWidth, img.naturalHeight); // centre crop to a square
    x.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side,
      PAD + (k % 3) * (cell + GAP), y + Math.floor(k / 3) * (cell + GAP), cell, cell);
  });
  if (collageH) y += collageH + 48;
  [[`${r.logged_days} / ${r.days_total}`, "дней с записями"], [String(r.in_goal_days), "дней в норме"], [String(r.avg_kcal), "ккал в среднем"]].forEach(([big, small], k) => {
    const cx = PAD + k * ((W - 2 * PAD) / 3);
    x.fillStyle = "#fff"; font(72, 700); x.fillText(big, cx, y);
    x.fillStyle = "rgba(255,255,255,.6)"; font(30); x.fillText(small, cx, y + 88);
  });
  y += 190;
  x.fillStyle = "rgba(255,255,255,.9)"; font(36);
  for (const line of lines) {
    let text = line;
    while (x.measureText(text).width > W - 2 * PAD && text.length > 10) text = text.slice(0, -2).trimEnd() + "…";
    x.fillText(text, PAD, y); y += 58;
  }
  return new Promise((done) => c.toBlob(done, "image/jpeg", 0.9));
}

async function shareRecap(r, btn) {
  btn.disabled = true;
  try {
    const blob = await recapPicture(r);
    const file = new File([blob], `itogi-${r.month}.jpg`, { type: "image/jpeg" });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] });
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast("Картинка сохранена");
    }
  } catch (err) {
    if (err.name !== "AbortError") toast("Не получилось собрать картинку");
  } finally { btn.disabled = false; }
}

async function openRecap(month = null) {
  try {
    const r = month || !state.recap ? await api(`/api/recap${month ? `?month=${month}` : ""}`) : state.recap;
    state.recapShown = r;
    openSheet(recapHtml(r));
  } catch (err) { toast(err.message); }
}
sheetBody.addEventListener("click", (e) => {
  const nav = e.target.closest("[data-recap-month]");
  if (nav) return openRecap(nav.dataset.recapMonth);
  const share = e.target.closest("[data-recap-share]");
  if (share) shareRecap(state.recapShown, share);
});

function reviewCard() {
  const r = state.review?.review;
  const list = (title, items) => items?.length ? `<div class="rv-sec"><span class="muted small">${title}</span><ul>${items.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></div>` : "";
  let body;
  if (state.reviewBusy) {
    body = '<div class="spinner"></div><p class="center muted small">Смотрю на неделю…</p>';
  } else if (r) {
    body = `<p class="rv-summary">${esc(r.summary)}</p>
      ${list("Получается", r.good)}${list("Мешает", r.improve)}${list("Советы на неделю", r.tips)}
      ${state.review.fresh ? "" : '<button class="block" data-act="review">Обновить обзор</button>'}`;
  } else {
    body = `<p class="muted small" style="margin:6px 0 10px">ИИ посмотрит на последние 7 дней и подскажет, что поправить. Стоит пару центов из дневного лимита.</p>
      <button class="primary block" data-act="review">Получить обзор</button>`;
  }
  return `<div class="card review">
    <div class="row between"><b class="with-ico">${ICONS.sparkle}Обзор недели</b>${r && !state.reviewBusy ? `<span class="muted small">${esc(dayLabel(r.date))}</span>` : ""}</div>
    ${body}
    ${state.reviewError ? `<div class="error">${esc(state.reviewError)}</div>` : ""}
  </div>`;
}

async function makeReview() {
  state.reviewBusy = true;
  state.reviewError = "";
  renderStats();
  try {
    state.review = await api("/api/review", { method: "POST" });
    state.me = await api("/api/me");
  } catch (err) {
    state.reviewError = err.message;
  }
  state.reviewBusy = false;
  if (state.view === "reports") renderStats();
}

async function saveWeight() {
  const kg = Number($("#weight").value.replace(",", "."));
  if (!(kg >= 20 && kg <= 400)) return toast("Вес — число от 20 до 400 кг");
  try {
    const r = await quickWrite("/api/weight", { method: "PUT", json: { kg }, label: `вес ${kgFmt(kg)} кг` });
    if (r.queued) return;
    toast("Вес записан");
    loadStats();
  } catch (err) { toast(err.message); }
}

// ---------- add: photo / note -> draft ----------

let pendingPhoto = null;
// The just-taken photo, for a draft that has no stored thumbnail (photos switched off on the server).
let localPreview = null;
function dropLocalPreview() {
  if (localPreview) URL.revokeObjectURL(localPreview.url);
  localPreview = null;
}

function openAdd() {
  pendingPhoto = null;
  dropLocalPreview();
  const stash = stashedDraft();
  const stashKcal = stash ? r0(totalsOf(stash.draft.items).kcal) : 0;
  openSheet(`
    <div class="row between"><h2>Что съел?</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    ${workoutAddRow()}
    ${stash ? `<div class="resume"><button class="grow with-ico" id="resume">${ICONS.undo}<span>Вернуться к черновику: ${esc(stash.draft.title || "без названия")} · ${stashKcal} ккал</span></button>
      <button class="ghost" id="resume-drop" aria-label="Выбросить черновик">${ICONS.close}</button></div>` : ""}
    <div class="row add-search">
      <span class="search-field">${ICONS.search}<input id="add-q" type="search" placeholder="Найти продукт" aria-label="Найти продукт" autocomplete="off" enterkeyhint="search"></span>
      <button id="scan" aria-label="Сканировать штрихкод">${ICONS.barcode}</button>
    </div>
    <div class="search-results" id="add-results"></div>
    <div class="pick">
      <label class="btn"><span class="pick-ico">${ICONS.camera}</span><span>Сфотографировать</span><input type="file" accept="image/*" capture="environment" data-photo></label>
      <label class="btn"><span class="pick-ico">${ICONS.image}</span><span>Из галереи</span><input type="file" accept="image/*" data-photo></label>
    </div>
    <details class="describe" id="describe">
      <summary class="with-ico">${ICONS.pencil}Описать словами или уточнить к фото</summary>
      <textarea id="note" placeholder="Например: 2 яйца и тост с маслом. К фото: рис 150 г, жарено на масле"></textarea>
      <div class="row voice-row">${micButton("note")}<button class="primary grow" id="recognize">Посчитать</button></div>
    </details>
    <div class="error" id="add-error"></div>
    <div id="dishes"></div>
    <div id="recent"><h3 class="sub">Часто ешь</h3><div class="skeleton"></div><div class="skeleton"></div></div>
    <div class="row add-more">
      <button class="grow ghost-line" id="manual">Собрать вручную</button>
      <button class="grow ghost-line with-ico" id="dish-new">${ICONS.pot}Новое блюдо</button>
    </div>
    <p class="muted small center" id="spent"></p>`);
  const me = state.me;
  if (me) $("#spent").textContent = `Распознавания сегодня: $${me.spent_today.toFixed(2)} из $${me.daily_limit.toFixed(2)}`;
  loadRecent();
  loadDishes();
}

let recentMeals = [];
// What is usually eaten at this time of day first: breakfasts in the morning, dinners in the evening.
const DAY_PARTS = [["breakfast", "Завтрак", "На завтрак обычно"], ["lunch", "Обед", "На обед обычно"], ["dinner", "Ужин", "На ужин обычно"], ["snack", "Перекус", "На перекус обычно"]];
const partNow = () => { const h = new Date().getHours(); return h < 5 ? "snack" : h < 11 ? "breakfast" : h < 16 ? "lunch" : h < 22 ? "dinner" : "snack"; };
let recentPart = null;

async function loadRecent(part = partNow()) {
  recentPart = part;
  try { recentMeals = await api(`/api/meals/recent?part=${part}`); store(`recent:${part}`, recentMeals); }
  catch (err) { recentMeals = err.status === 0 ? readStored(`recent:${part}`, []) : []; }
  const box = $("#recent");
  if (!box || recentPart !== part) return;
  const row = (m, j) => `
    <div class="recent">
      <button class="recent-main" data-recent="${j}">
        <span class="grow"><b>${esc(m.title || m.items.map((i) => i.name).join(", "))}</b>
          <span class="small muted">${m.title ? esc(m.items.map((i) => `${i.name} ${r0(i.grams)} г`).join(" · ")) : ""}</span></span>
        <span class="small"><b>${r0(m.totals.kcal)}</b> ккал${m.count > 1 ? `<br><span class="muted">×${m.count}</span>` : ""}</span>
      </button>
      <button class="recent-edit" data-recent-edit="${j}" aria-label="Изменить перед записью">${ICONS.pencil}</button>
    </div>`;
  const rows = recentMeals.map((m, j) => [m, row(m, j)]);
  const usual = rows.filter(([m]) => m.part_count > 0).map(([, h]) => h).join("");
  const rest = rows.filter(([m]) => !(m.part_count > 0)).map(([, h]) => h).join("");
  const parts = `<div class="seg parts">${DAY_PARTS.map(([key, label]) => `<button data-recent-part="${key}" class="${key === part ? "on" : ""}">${label}</button>`).join("")}</div>`;
  const hint = '<span class="muted">— тап записывает сразу</span>';
  const title = DAY_PARTS.find(([key]) => key === part)[2];
  if (!recentMeals.length) { box.innerHTML = ""; return; }
  box.innerHTML = parts
    + (usual ? `<h3 class="sub">${title} ${hint}</h3>${usual}` : `<p class="muted small" style="margin:4px 2px 0">${title} пока ничего не записывал — вот что ешь часто.</p>`)
    + (rest ? `<h3 class="sub">${usual ? "Остальное из частого" : `Часто ешь ${hint}`}</h3>${rest}` : "");
}
sheetBody.addEventListener("click", (e) => {
  const part = e.target.closest("[data-recent-part]");
  if (part) loadRecent(part.dataset.recentPart);
});

// One tap: the meal is written as it was, with an undo.
async function logAgain(m) {
  const body = {
    title: m.title,
    eaten_at: localNow(), // now, not whenever a queued copy reaches the server
    items: m.items.map((i) => ({ name: i.name, grams: i.grams, food_id: i.food_id ?? null, source: i.source,
      kcal_100: i.kcal_100, protein_100: i.protein_100, fat_100: i.fat_100, carbs_100: i.carbs_100, ...extrasOf(i) })),
  };
  const label = m.title || m.items[0]?.name || "приём пищи";
  try {
    const saved = await quickWrite("/api/meals", { method: "POST", json: body, label });
    closeSheet();
    state.day = isoDate(new Date());
    await loadDay();
    if (saved.queued) return;
    toast(`Записано: ${label}`, {
      label: "Отменить",
      run: async () => { await api(`/api/meals/${saved.id}`, { method: "DELETE" }).catch(() => {}); loadDay(); },
    });
  } catch (err) { toast(err.message); }
}

const EXTRA_KEYS = ["fiber_100", "sugar_100", "salt_100"];
const extrasOf = (i) => Object.fromEntries(EXTRA_KEYS.map((k) => [k, i[k] ?? null]));

// A copy of an existing meal as a new, unsaved one eaten now. The photo stays with the original.
function repeatMeal(m) {
  // A repeat is the user's own choice, not a recognition: nothing to learn from it.
  openEditor({ title: m.title, items: m.items.map(({ id, ai_grams, ...i }) => ({ ...i, options: [] })), comment: "", today: true });
}

sheetBody.addEventListener("change", async (e) => {
  if (e.target.matches("[data-dish-photo]") && dish) {
    const file = e.target.files?.[0];
    const mine = dish;
    if (!file) return;
    mine.photo = await shrinkPhoto(file);
    mine.note = $("#dish-note")?.value || mine.note;
    if (dish === mine) renderDish();
    return;
  }
  if (!e.target.matches("[data-photo]")) return;
  const file = e.target.files?.[0];
  if (!file) return;
  pendingPhoto = await shrinkPhoto(file);
  recognizeNow();
});

sheetBody.addEventListener("click", async (e) => {
  if (e.target.closest("[data-close]")) return closeSheet();
  if (e.target.closest("#wk-go")) { closeSheet(); return currentWorkoutInfo() ? openWorkoutScreen() : loadTraining(); }
  const water = e.target.closest("[data-water]");
  if (water) return addWater(Number(water.dataset.water) * GLASS_ML);
  if (e.target.id === "manual") return openEditor({ title: "", items: [], comment: "" });
  if (e.target.closest("#scan")) return openScanner();
  if (e.target.closest("#resume")) { const st = stashedDraft(); if (st) openEditor(st.draft); return; }
  if (e.target.closest("#resume-drop")) { dropStash(); e.target.closest(".resume").remove(); return; }
  const rec = e.target.closest("[data-recent]");
  if (rec) { rec.disabled = true; return logAgain(recentMeals[Number(rec.dataset.recent)]); }
  const recEdit = e.target.closest("[data-recent-edit]");
  if (recEdit) return repeatMeal(recentMeals[Number(recEdit.dataset.recentEdit)]);
  const found = e.target.closest("[data-add-found]");
  if (found) {
    const f = addResults[Number(found.dataset.addFound)];
    return openEditor({ title: "", items: [{ ...f, grams: startGrams(f), options: [f] }], comment: "" });
  }
  if (e.target.closest("[data-add-custom]")) return openCustomFood($("#add-q").value.trim());
  if (e.target.id === "recognize") recognizeNow();
});

sheetBody.addEventListener("input", (e) => {
  if (e.target.id === "add-q") searchFoodsInto(e.target.value, "#add-results", "add");
});

// «Угадай калории»: a guess typed while the photo is being recognized, compared with the result.
const GUESS_FORM = `<form class="guess" id="guess-form">
    <label for="guess-kcal">Пока жду — угадай, сколько здесь ккал</label>
    <div class="row"><input id="guess-kcal" type="number" inputmode="numeric" pattern="[0-9]*" min="1" max="10000" placeholder="например, 550" autocomplete="off">
    <button class="primary" id="guess-go" hidden>Проверить</button></div>
    <button type="button" class="ghost small" id="guess-skip" hidden>Пропустить</button>
  </form>`;
const GUESS_WAIT_MS = 20000;

// The answer is here. A guess still being typed gets a moment to be finished; an untouched field is skipped.
function settleGuess(input) {
  const value = () => { const n = Math.round(Number(input.value)); return n >= 1 && n <= 10000 ? n : null; };
  if (document.activeElement !== input) return Promise.resolve(value());
  $("#rec-spinner").hidden = true;
  $("#rec-status").textContent = "Готово. Твоя догадка?";
  $("#guess-go").hidden = $("#guess-skip").hidden = false;
  return new Promise((done) => {
    const timer = setTimeout(() => done(value()), GUESS_WAIT_MS);
    const end = (v) => { clearTimeout(timer); done(v); };
    $("#guess-form").onsubmit = (e) => { e.preventDefault(); end(value()); };
    $("#guess-skip").onclick = () => end(null);
  });
}

const guessOff = (guess, kcal) => Math.round((Math.abs(guess - kcal) / kcal) * 100);
function guessVerdict(guess, kcal) {
  if (!(kcal > 0)) return "";
  const off = guessOff(guess, kcal);
  return `Твоя догадка ${r0(guess)} ккал — ${off <= 10 ? "в точку" : off <= 25 ? "близко" : "мимо"}, промах ${off}%`;
}

let addResults = [];
async function recognizeNow() {
  const note = $("#note")?.value.trim() || "";
  if (!pendingPhoto && !note) { $("#describe").open = true; $("#add-error").textContent = "Добавь фото или опиши еду словами"; return; }
  const form = new FormData();
  if (pendingPhoto) form.append("photo", pendingPhoto, "meal.jpg");
  form.append("note", note);
  stopVoice(true);
  sheetBody.innerHTML = `<div class="spinner" id="rec-spinner"></div><p class="center muted" id="rec-status">Смотрю на тарелку…</p>${pendingPhoto ? GUESS_FORM : ""}`;
  const guessInput = $("#guess-kcal");
  try {
    const d = await api("/api/recognize", { method: "POST", form });
    if (state.me) state.me.spent_today = d.spent_today;
    if (!d.items.length) {
      openAdd();
      $("#add-error").textContent = d.comment || "Не нашёл еды на фото";
      return;
    }
    if (guessInput) {
      const guess = await settleGuess(guessInput);
      if (!sheetBody.contains(guessInput)) return; // the sheet was closed while the guess was awaited
      if (guess) d.guess_kcal = guess;
    }
    openEditor(d);
    if (!d.photo && pendingPhoto) { localPreview = { draft, url: URL.createObjectURL(pendingPhoto) }; renderEditor(); }
  } catch (err) {
    if (err.status === 401) { closeSheet(); return renderAuth(); }
    openAdd();
    $("#note").value = note;
    if (note) $("#describe").open = true;
    $("#add-error").textContent = err.message;
  }
}

// ---------- draft / meal editor ----------

let draft = null;

function openEditor(d) {
  draft = structuredClone(d);
  if (!draft.time) {
    const at = draft.eaten_at ? new Date(draft.eaten_at) : new Date();
    const isPast = !draft.id && !draft.today && state.day !== isoDate(new Date());
    draft.time = isPast ? "13:00" : at.toTimeString().slice(0, 5);
    draft.day = draft.eaten_at ? isoDate(at) : (draft.today ? isoDate(new Date()) : state.day);
  }
  renderEditor();
}

const MEAL_TYPES = [["Завтрак", "08:30"], ["Обед", "13:00"], ["Ужин", "19:00"], ["Перекус", null]];
const typeOf = (time) => { const h = Number(time.slice(0, 2)); return h < 11 ? "Завтрак" : h < 16 ? "Обед" : h < 22 ? "Ужин" : "Перекус"; };

const SOURCE_LABEL = { usda: "база USDA", off: "Open Food Facts", custom: "мой продукт", recipe: "моё блюдо", estimate: "оценка ИИ", manual: "вручную" };
// Where the grams start for a food just picked: last time's helping, one pack, a dish's usual portion, else 100 g.
const startGrams = (f) => r0(f.last_grams || f.package_grams || f.portion_grams || (f.source === "recipe" ? DISH_PORTION : 100));

// A packaged food is counted in packs: «1,5 уп.» of a 500 g can.
const PACK_COUNTS = [0.5, 1, 2, 3];
const packCount = (it) => (Number(it.grams) || 0) / it.package_grams;
const packLabel = (it) => `${String(Math.round(packCount(it) * 100) / 100).replace(".", ",")} уп. по ${r0(it.package_grams)} г`;
// Whoever logs a scanned or hand-added food first can say «this was the whole pack», for everyone.
const canSetPack = (it) => it.food_id != null && (it.source === "off" || it.source === "custom");

function multHtml(it, idx) {
  if (it.package_grams > 0) {
    return `<div class="mult">${PACK_COUNTS.map((k) => `<button data-pack="${k}" data-i="${idx}">${k === 0.5 ? "½" : k} уп.</button>`).join("")}
      <span class="small muted pack-count" data-pack-count="${idx}">${packLabel(it)}</span></div>`;
  }
  return `<div class="mult">${[["½", 0.5], ["×1,5", 1.5], ["×2", 2]].map(([l, k]) => `<button data-mult="${k}" data-i="${idx}">${l}</button>`).join("")}
    ${canSetPack(it) ? `<button class="set-pack" data-set-pack="${idx}">Это вся упаковка</button>` : ""}</div>`;
}

function itemHtml(it, idx) {
  const k = (Number(it.grams) || 0) / 100;
  const badge = it.source === "estimate" || it.source === "manual" ? "" : "db";
  const opts = (it.options || []).map((o, j) =>
    `<option value="${j}" ${o.food_id === it.food_id && o.source === it.source ? "selected" : ""}>${esc(o.source === "estimate" ? "Оценка ИИ" : o.name || o.name_en)} — ${r0(o.kcal_100)} ккал/100 г</option>`).join("");
  return `<div class="item" data-idx="${idx}">
    <div class="row between">
      <div class="grow">
        <input class="item-name" data-name="${idx}" value="${esc(it.name)}" aria-label="Название продукта">
        <div class="small muted">
          <span class="badge ${badge}">${SOURCE_LABEL[it.source] || it.source}</span>
          ${it.confidence === "low" ? '<span class="badge low">не уверен</span>' : ""}
          ${r0(it.kcal_100)} ккал/100 г
        </div>
      </div>
      <button class="ghost danger" data-del="${idx}" aria-label="Убрать">${ICONS.close}</button>
    </div>
    <div class="row between" style="margin-top:6px">
      <div class="grams">
        <button data-step="-10" data-i="${idx}">−</button>
        <input type="number" inputmode="numeric" pattern="[0-9]*" min="1" value="${r0(it.grams)}" data-grams="${idx}"> г
        <button data-step="10" data-i="${idx}">+</button>
      </div>
      <div class="small" data-item-total="${idx}">${itemTotals(it)}</div>
    </div>
    ${multHtml(it, idx)}
    ${opts ? `<select data-opt="${idx}">${opts}</select>` : ""}
  </div>`;
}

function itemTotals(it) {
  const t = totalsOf([it]);
  return `<b>${r0(t.kcal)} ккал</b> · Б ${r1(t.protein)} Ж ${r1(t.fat)} У ${r1(t.carbs)}`;
}

function renderEditor() {
  const photo = draft.photo ? `/api/photos/${encodeURIComponent(draft.photo)}` : localPreview?.draft === draft ? localPreview.url : "";
  openSheet(`
    <div class="row between"><h2>${draft.id ? "Редактирование" : "Проверь и поправь"}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    ${photo ? `<img class="preview" src="${esc(photo)}" alt="" decoding="async">` : ""}
    <div class="when">
      ${MEAL_TYPES.map(([name]) => `<button class="chip-btn ${(draft.title || typeOf(draft.time)) === name ? "on" : ""}" data-type="${name}">${name}</button>`).join("")}
      <input type="time" id="time" value="${draft.time}" aria-label="Время">
    </div>
    <input id="title" value="${esc(draft.title)}" placeholder="Название (необязательно)">
    ${draft.comment ? `<p class="small muted note">${ICONS.bulb}<span>${esc(draft.comment)}</span></p>` : ""}
    ${draft.personal_hints ? `<p class="small muted note">${ICONS.target}<span>Учтены твои прошлые правки порций</span></p>` : ""}
    ${draft.guess_kcal ? `<p class="small note guess-note">${ICONS.camera}<span id="guess-note"></span></p>` : ""}
    <div class="card" style="margin-top:10px" id="items">${draft.items.map(itemHtml).join("") || '<p class="muted small">Добавь продукты через поиск ниже</p>'}</div>
    <div class="card">
      <input id="food-q" placeholder="Добавить продукт: поиск (рус./англ.)" autocomplete="off">
      <div class="search-results" id="food-results"></div>
    </div>
    ${draft.items.length >= 2 ? `<button class="block ghost-line with-ico as-dish" id="as-dish">${ICONS.pot}Сохранить как блюдо</button>` : ""}
    <div class="totals">
      <div class="row between"><b id="draft-total"></b><span class="small muted" id="draft-macros"></span></div>
      <button class="primary block" id="save" style="margin-top:8px">${draft.id ? "Сохранить" : "Съел — записать"}</button>
      ${draft.id ? '<button class="block" id="repeat" style="margin-top:8px">Записать ещё раз сегодня</button><button class="block danger" id="delete" style="margin-top:8px">Удалить приём пищи</button>' : ""}
    </div>`);
  updateDraftTotals();
  stashDraft();
}

function updateDraftTotals() {
  const t = totalsOf(draft.items);
  $("#draft-total").textContent = `${r0(t.kcal)} ккал`;
  $("#draft-macros").textContent = `Б ${r0(t.protein)} · Ж ${r0(t.fat)} · У ${r0(t.carbs)}`;
  const note = $("#guess-note");
  if (note) note.textContent = guessVerdict(draft.guess_kcal, t.kcal);
}

// The item list (itemHtml) is shared by the meal editor and the dish editor: one of them is open.
const editing = () => draft || dish;
const rerender = () => (draft ? renderEditor() : renderDish());

function setGrams(idx, grams) {
  const items = editing().items;
  items[idx].grams = Math.max(0, grams);
  const input = sheetBody.querySelector(`[data-grams="${idx}"]`);
  if (input && Number(input.value) !== items[idx].grams) input.value = r0(items[idx].grams);
  sheetBody.querySelector(`[data-item-total="${idx}"]`).innerHTML = itemTotals(items[idx]);
  const packs = sheetBody.querySelector(`[data-pack-count="${idx}"]`);
  if (packs) packs.textContent = packLabel(items[idx]);
  if (draft) updateDraftTotals(); else updateDishResult();
  stashDraft();
}

sheetBody.addEventListener("input", (e) => {
  const ed = editing();
  if (!ed) return;
  if (e.target.dataset.grams !== undefined) setGrams(Number(e.target.dataset.grams), Number(e.target.value) || 0);
  if (e.target.dataset.name !== undefined) ed.items[Number(e.target.dataset.name)].name = e.target.value;
  if (e.target.id === "food-q") searchFoods(e.target.value);
  if (draft) {
    if (e.target.id === "title") draft.title = e.target.value;
    if (e.target.id === "time") draft.time = e.target.value || draft.time;
    stashDraft();
  }
});

sheetBody.addEventListener("change", (e) => {
  if (!editing() || e.target.dataset.opt === undefined) return;
  const idx = Number(e.target.dataset.opt);
  const it = editing().items[idx];
  const o = it.options[Number(e.target.value)];
  // Same rule as the server's: a database value wins, else the model's estimate stays.
  const est = it.options.find((x) => x.source === "estimate");
  Object.assign(it, { package_grams: o.package_grams || it.package_grams || null, food_id: o.food_id, source: o.source, kcal_100: o.kcal_100, protein_100: o.protein_100, fat_100: o.fat_100, carbs_100: o.carbs_100,
    ...Object.fromEntries(EXTRA_KEYS.map((k) => [k, o[k] ?? est?.[k] ?? null])) });
  rerender();
});

let searchTimer, searchResults = [];
const searchFoods = (q) => searchFoodsInto(q, "#food-results", "editor");

function searchFoodsInto(q, sel, where) {
  clearTimeout(searchTimer);
  const box = $(sel);
  if (q.trim().length < 2) { box.innerHTML = ""; return; }
  searchTimer = setTimeout(async () => {
    try {
      const res = await api(`/api/foods/search?q=${encodeURIComponent(q)}`);
      if (where === "add") addResults = res; else searchResults = res;
      const attr = where === "add" ? "data-add-found" : "data-add-food";
      box.innerHTML = res.map((f, j) =>
        `<button ${attr}="${j}">${esc(f.name)}${f.source === "recipe" ? ' <span class="badge db">блюдо</span>' : ""} <span class="muted">${r0(f.kcal_100)} ккал/100 г${f.last_grams ? ` · обычно ${r0(f.last_grams)} г` : ""}</span></button>`).join("")
        + `<button class="with-ico" ${where === "add" ? "data-add-custom" : "data-custom"}="1">${ICONS.plus}Свой продукт «${esc(q)}»</button>`;
    } catch (err) { box.innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  }, 250);
}

sheetBody.addEventListener("click", async (e) => {
  if (!editing()) return;
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.type) {
    const [name, time] = MEAL_TYPES.find(([n]) => n === t.dataset.type);
    if (time) draft.time = time;
    // The chip names the meal unless the user typed a name of their own.
    if (!draft.title || MEAL_TYPES.some(([n]) => n === draft.title)) draft.title = name === typeOf(draft.time) ? "" : name;
    renderEditor();
  } else if (t.dataset.mult) {
    const idx = Number(t.dataset.i);
    setGrams(idx, Math.round((Number(editing().items[idx].grams) || 0) * Number(t.dataset.mult)));
  } else if (t.dataset.step) {
    const idx = Number(t.dataset.i);
    setGrams(idx, (Number(editing().items[idx].grams) || 0) + Number(t.dataset.step));
  } else if (t.dataset.pack) {
    const idx = Number(t.dataset.i);
    setGrams(idx, Math.round(editing().items[idx].package_grams * Number(t.dataset.pack)));
  } else if (t.dataset.setPack !== undefined) {
    const it = editing().items[Number(t.dataset.setPack)];
    const grams = Number(it.grams) || 0;
    if (grams < 1) return;
    t.disabled = true;
    try {
      await api(`/api/foods/${it.food_id}/package`, { method: "PUT", json: { grams } });
      it.package_grams = grams;
      stashDraft();
      rerender();
    } catch (err) { t.disabled = false; toast(err.message); }
  } else if (t.dataset.del !== undefined) {
    editing().items.splice(Number(t.dataset.del), 1);
    rerender();
  } else if (t.dataset.addFood !== undefined) {
    const f = searchResults[Number(t.dataset.addFood)];
    editing().items.push({ ...f, grams: startGrams(f), options: [f] });
    rerender();
  } else if (t.dataset.custom) {
    openCustomFood($("#food-q").value.trim());
  } else if (t.id === "as-dish" && draft) {
    saveAsDish();
  } else if (t.id === "save") {
    saveDraft(t);
  } else if (t.id === "repeat") {
    repeatMeal(draft);
  } else if (t.id === "delete") {
    const id = draft.id;
    if (await deleteMeal(id) && draft?.id === id) { draft = null; closeSheet(); }
  }
});

async function saveDraft(btn) {
  const items = draft.items.filter((i) => Number(i.grams) > 0);
  if (!items.length) return toast("Добавь хотя бы один продукт");
  btn.disabled = true;
  const body = {
    title: draft.title || "",
    items: items.map((i) => ({
      name: i.name, grams: Number(i.grams), food_id: i.food_id ?? null, source: i.source,
      kcal_100: i.kcal_100, protein_100: i.protein_100, fat_100: i.fat_100, carbs_100: i.carbs_100, ...extrasOf(i),
      ai_grams: i.ai_grams ?? null,
    })),
  };
  // Sent only when there is one: an edit without "photo" keeps the meal's own.
  if (draft.photo) body.photo = draft.photo;
  if (!draft.id && draft.guess_kcal) body.guess_kcal = draft.guess_kcal;
  // The day the meal belongs to (the viewed day for a new one) at the time in the editor.
  body.eaten_at = `${draft.day}T${draft.time}:00`;
  try {
    // A new meal may wait for the network; an edit of a saved one needs it.
    const r = draft.id ? await api(`/api/meals/${draft.id}`, { method: "PUT", json: body })
      : await quickWrite("/api/meals", { method: "POST", json: body, label: body.title || items[0].name });
    if (!draft.id) { dropStash(); state.day = draft.day; }
    draft = null; dropLocalPreview(); closeSheet(); if (!r?.queued) toast("Записано"); loadDay();
  } catch (err) { btn.disabled = false; toast(err.message); }
}

function openCustomFood(name, barcode = null, note = "") {
  const back = draft, backDish = dish;
  openSheet(`
    <div class="row between"><h2>Свой продукт</h2><button class="ghost" id="cf-back" aria-label="${back || backDish ? "Назад" : "Закрыть"}">${back || backDish ? ICONS.left : ICONS.close}</button></div>
    ${note ? `<p class="small">${esc(note)}</p>` : ""}
    <form id="cf">
      <label>Название</label><input name="name" value="${esc(name)}" required>
      <p class="small muted">Значения на 100 г — обычно есть на упаковке. Продукт сохранится, и его найдут все${barcode ? " — и по штрихкоду тоже" : ""}.</p>
      <div class="row"><div class="grow"><label>Ккал</label><input name="kcal_100" type="text" inputmode="decimal" autocomplete="off" required></div>
      <div class="grow"><label>Белки</label><input name="protein_100" type="text" inputmode="decimal" autocomplete="off" required></div></div>
      <div class="row"><div class="grow"><label>Жиры</label><input name="fat_100" type="text" inputmode="decimal" autocomplete="off" required></div>
      <div class="grow"><label>Углеводы</label><input name="carbs_100" type="text" inputmode="decimal" autocomplete="off" required></div></div>
      <label>Вес упаковки, г или мл</label><input name="package_grams" type="text" inputmode="decimal" autocomplete="off" placeholder="Необязательно: банка 500, батончик 50">
      <details class="describe cf-more">
        <summary>Ещё: клетчатка, сахар, соль</summary>
        <div class="row"><div class="grow"><label>Клетчатка</label><input name="fiber_100" type="text" inputmode="decimal" autocomplete="off"></div>
        <div class="grow"><label>Сахар</label><input name="sugar_100" type="text" inputmode="decimal" autocomplete="off"></div>
        <div class="grow"><label>Соль</label><input name="salt_100" type="text" inputmode="decimal" autocomplete="off"></div></div>
        <p class="small muted">Необязательно. Пустое поле — «не знаю», а не ноль.</p>
      </details>
      <button class="primary block" style="margin-top:14px">Добавить</button>
    </form>`);
  draft = null; // keep editor handlers quiet while this form is open
  dish = null;
  $("#cf-back").onclick = () => { if (back) { draft = back; renderEditor(); } else if (backDish) { dish = backDish; renderDish(); } else closeSheet(); };
  $("#cf").onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const num = (v) => +String(v).replace(",", ".");
      const opt = (v) => (String(v ?? "").trim() === "" ? null : num(v));
      const food = await api("/api/foods", { method: "POST", json: {
        name: f.name, kcal_100: num(f.kcal_100), protein_100: num(f.protein_100), fat_100: num(f.fat_100), carbs_100: num(f.carbs_100),
        fiber_100: opt(f.fiber_100), sugar_100: opt(f.sugar_100), salt_100: opt(f.salt_100), package_grams: opt(f.package_grams), barcode } });
      if (back) { draft = back; draft.items.push({ ...food, grams: startGrams(food), options: [food] }); renderEditor(); }
      else if (backDish) { dish = backDish; dish.items.push({ ...food, grams: startGrams(food), options: [food] }); renderDish(); }
      else openEditor({ title: food.name, items: [{ ...food, grams: startGrams(food), options: [food] }], comment: "" });
    } catch (err) { toast(err.message); }
  };
}

// ---------- own dishes (recipes) ----------
// A dish is a food of the user's own whose numbers come from its raw ingredients and the
// weight of the finished pot; logging it is logging a food, with its usual portion.

const DISH_PORTION = 300; // grams, when the dish has no usual portion
const ADD_DISHES = 5; // shown in the add sheet before «Все блюда»
let dish = null; // the dish editor's state while it is open (draft is null then)
let myDishes = [];

const dishGrams = (d) => r0(d.portion_grams || DISH_PORTION);
const dishItem = (d) => ({ food_id: d.id, source: "recipe", name: d.name, kcal_100: d.kcal_100, protein_100: d.protein_100,
  fat_100: d.fat_100, carbs_100: d.carbs_100, ...extrasOf(d), portion_grams: d.portion_grams, grams: dishGrams(d), options: [] });

function dishRow(d, j) {
  const n = d.ingredient_count;
  return `<div class="recent">
    <button class="recent-main" data-dish="${j}">
      <span class="grow"><b>${esc(d.name)}</b>
        <span class="small muted">порция ${dishGrams(d)} г · ${n} ${plural(n, "продукт", "продукта", "продуктов")}</span></span>
      <span class="small"><b>${r0((d.kcal_100 * dishGrams(d)) / 100)}</b> ккал</span>
    </button>
    <button class="recent-edit" data-dish-edit="${j}" aria-label="Изменить блюдо «${esc(d.name)}»">${ICONS.pencil}</button>
  </div>`;
}

async function loadDishes() {
  try { myDishes = await api("/api/recipes"); store("dishes", myDishes); }
  catch (err) { myDishes = err.status === 0 ? readStored("dishes", []) : []; }
  const box = $("#dishes");
  if (!box || !myDishes.length) return;
  box.innerHTML = `<h3 class="sub">Мои блюда <span class="muted">— тап открывает порцию</span></h3>`
    + myDishes.slice(0, ADD_DISHES).map(dishRow).join("")
    + (myDishes.length > ADD_DISHES ? `<button class="block ghost-line" id="dish-all">Все блюда · ${myDishes.length}</button>` : "");
}

async function openDishList() {
  openSheet(`
    <div class="row between"><h2>Мои блюда</h2><button class="ghost" id="dishes-back" aria-label="Назад">${ICONS.left}</button></div>
    <div id="dish-list"><div class="skeleton"></div><div class="skeleton"></div></div>
    <button class="primary block with-ico center-ico" id="dish-new" style="margin-top:14px">${ICONS.plus}Новое блюдо</button>`);
  try { myDishes = await api("/api/recipes"); store("dishes", myDishes); } catch (err) {
    if (err.status === 0 && (myDishes = readStored("dishes", [])).length) { const box = $("#dish-list"); if (box) box.innerHTML = myDishes.map(dishRow).join(""); return; }
    const box = $("#dish-list");
    if (box) box.innerHTML = `<div class="error">${esc(err.message)}</div>`;
    return;
  }
  const box = $("#dish-list");
  if (!box) return;
  box.innerHTML = myDishes.length ? myDishes.map(dishRow).join("")
    : '<p class="muted small">Пока нет блюд. Сохрани суп, плов или запеканку один раз — дальше записывай порцию в одно касание.</p>';
}

// The dish at its usual portion in the meal editor: grams adjusted there, saved like any meal.
const logDish = (d) => openEditor({ title: d.name, items: [dishItem(d)], comment: "" });

function openDish(d, back) {
  draft = null;
  dish = { id: null, name: "", items: [], cooked_grams: null, portion_grams: null, note: "", photo: null, comment: "", error: "", ...d, back };
  renderDish();
}

async function editDish(id, back) {
  openSheet('<div class="spinner"></div>');
  try {
    const d = await api(`/api/recipes/${id}`);
    openDish({ id: d.id, name: d.name, cooked_grams: d.cooked_grams, portion_grams: d.portion_grams,
      items: d.items.map(({ id: _, ...i }) => ({ ...i, options: [] })) }, back);
  } catch (err) {
    if (err.status === 401) { closeSheet(); return renderAuth(); }
    back ? back() : closeSheet();
    toast(err.message);
  }
}

// A meal of several parts becomes a dish: what was eaten is one portion of it.
function saveAsDish() {
  const back = draft;
  const items = structuredClone(back.items.filter((i) => Number(i.grams) > 0));
  const sum = r0(items.reduce((s, i) => s + Number(i.grams), 0));
  openDish({ name: MEAL_TYPES.some(([n]) => n === back.title) ? "" : back.title || "", items, cooked_grams: sum, portion_grams: sum },
    () => { dish = null; draft = back; renderEditor(); });
}

const rawGrams = (d) => d.items.reduce((s, i) => s + (Number(i.grams) || 0), 0);

function dishPer100(d) {
  const weight = Number(d.cooked_grams) || rawGrams(d);
  if (!(weight > 0)) return null;
  const t = totalsOf(d.items);
  return { kcal: (t.kcal / weight) * 100, protein: (t.protein / weight) * 100, fat: (t.fat / weight) * 100, carbs: (t.carbs / weight) * 100 };
}

function updateDishResult() {
  const box = $("#dish-result");
  if (!box || !dish) return;
  const v = dishPer100(dish);
  const cooked = $("#dish-cooked");
  if (cooked) cooked.placeholder = rawGrams(dish) ? `${r0(rawGrams(dish))} — сумма продуктов` : "";
  if (!v) { box.innerHTML = '<span class="muted small">Добавь продукты — посчитаю блюдо</span>'; return; }
  const portion = dishGrams(dish);
  box.innerHTML = `<div><b>На 100 г: ${r0(v.kcal)} ккал</b> <span class="muted small">· Б ${r0(v.protein)} · Ж ${r0(v.fat)} · У ${r0(v.carbs)}</span></div>
    <div class="small muted">Порция ${portion} г: <b class="ink">${r0((v.kcal * portion) / 100)} ккал</b>${dish.portion_grams ? "" : " (обычная порция не задана)"}</div>`;
}

function renderDish() {
  const d = dish;
  openSheet(`
    <div class="row between"><h2>${d.id ? "Блюдо" : "Новое блюдо"}</h2>
      <button class="ghost" id="dish-back" aria-label="${d.back ? "Назад" : "Закрыть"}">${d.back ? ICONS.left : ICONS.close}</button></div>
    <input id="dish-name" value="${esc(d.name)}" placeholder="Название, например «Борщ»" aria-label="Название блюда" maxlength="200" autocomplete="off">
    <details class="card dish-ai" ${d.items.length ? "" : "open"}>
      <summary class="with-ico">${ICONS.sparkle}Собрать по описанию или фото</summary>
      <textarea id="dish-note" placeholder="Опиши рецепт: продукты и сколько" maxlength="2000" aria-label="Опиши рецепт: продукты и сколько">${esc(d.note)}</textarea>
      ${d.photo ? `<div class="row small dish-photo"><span class="li-ico">${ICONS.image}</span><span class="grow">Фото добавлено</span>
        <button class="ghost" id="dish-photo-drop" aria-label="Убрать фото">${ICONS.close}</button></div>` : ""}
      <div class="row voice-row">
        <label class="btn icon-pick" aria-label="${d.photo ? "Заменить фото" : "Добавить фото ингредиентов или рецепта"}">${ICONS.camera}<input type="file" accept="image/*" data-dish-photo></label>
        ${micButton("dish-note")}
        <button class="primary grow" id="dish-ai">Собрать</button>
      </div>
      <div class="error" id="dish-error">${esc(d.error)}</div>
    </details>
    ${d.comment ? `<p class="small muted note">${ICONS.bulb}<span>${esc(d.comment)}</span></p>` : ""}
    <h3 class="sub">Продукты <span class="muted">— сырые, на всё блюдо</span></h3>
    <div class="card" id="items">${d.items.map(itemHtml).join("") || '<p class="muted small">Найди продукты ниже или собери их из описания</p>'}</div>
    <div class="card">
      <input id="food-q" placeholder="Добавить продукт: поиск (рус./англ.)" autocomplete="off" aria-label="Добавить продукт">
      <div class="search-results" id="food-results"></div>
    </div>
    <div class="card">
      <label for="dish-cooked" style="margin-top:0">Вес готового блюда, г</label>
      <input id="dish-cooked" type="number" inputmode="numeric" min="1" value="${d.cooked_grams ? r0(d.cooked_grams) : ""}">
      <p class="small muted" style="margin:6px 0 0">Взвесь кастрюлю с едой и вычти вес пустой. Пусто — считаю по сумме продуктов</p>
      <label for="dish-portion">Обычная порция, г</label>
      <input id="dish-portion" type="number" inputmode="numeric" min="1" value="${d.portion_grams ? r0(d.portion_grams) : ""}" placeholder="${DISH_PORTION}">
    </div>
    <div class="totals">
      <div id="dish-result"></div>
      <button class="primary block" id="dish-save" style="margin-top:8px">Сохранить блюдо</button>
      ${d.id ? '<button class="block danger" id="dish-delete" style="margin-top:8px">Удалить блюдо</button>' : ""}
    </div>`);
  updateDishResult();
}

function dishBack() {
  const back = dish?.back;
  dish = null;
  back ? back() : closeSheet();
}

async function buildDishWithAi() {
  const mine = dish;
  mine.note = $("#dish-note")?.value.trim() || "";
  if (!mine.note && !mine.photo) { mine.error = "Опиши рецепт словами или добавь фото"; return renderDish(); }
  if (mine.items.length && !confirm("Заменить продукты в списке собранными заново?")) return;
  const form = new FormData();
  if (mine.photo) form.append("photo", mine.photo, "recipe.jpg");
  form.append("note", mine.note);
  stopVoice(true);
  sheetBody.innerHTML = '<div class="spinner"></div><p class="center muted">Собираю рецепт…</p>';
  try {
    const r = await api("/api/recipes/draft", { method: "POST", form });
    if (state.me) state.me.spent_today = r.spent_today;
    if (dish !== mine) return; // the sheet was closed meanwhile
    if (!r.items.length) mine.error = r.comment || "Не нашёл в описании продуктов";
    else {
      Object.assign(mine, { items: r.items, comment: r.comment, error: "", photo: null });
      if (!mine.name.trim()) mine.name = r.title;
      if (r.cooked_grams) mine.cooked_grams = r.cooked_grams;
    }
  } catch (err) {
    if (err.status === 401) { closeSheet(); return renderAuth(); }
    if (dish !== mine) return;
    mine.error = err.message;
  }
  renderDish();
}

async function saveDish(btn) {
  const d = dish;
  const items = d.items.filter((i) => Number(i.grams) > 0);
  if (!d.name.trim()) { toast("Назови блюдо"); return $("#dish-name")?.focus(); }
  if (!items.length) return toast("Добавь хотя бы один продукт");
  const num = (v) => (Number(v) > 0 ? Number(v) : null);
  const body = {
    name: d.name.trim(), cooked_grams: num(d.cooked_grams), portion_grams: num(d.portion_grams),
    items: items.map((i) => ({ name: i.name, grams: Number(i.grams), food_id: i.food_id ?? null, source: i.source,
      kcal_100: i.kcal_100, protein_100: i.protein_100, fat_100: i.fat_100, carbs_100: i.carbs_100, ...extrasOf(i) })),
  };
  btn.disabled = true;
  try {
    await api(d.id ? `/api/recipes/${d.id}` : "/api/recipes", { method: d.id ? "PUT" : "POST", json: body });
    toast(d.id ? "Блюдо сохранено" : "Блюдо сохранено — найдёшь его в «Мои блюда»");
    dishBack();
  } catch (err) { btn.disabled = false; toast(err.message); }
}

async function deleteDish(btn) {
  if (!confirm("Удалить это блюдо? Уже записанные приёмы пищи останутся.")) return;
  btn.disabled = true;
  try { await api(`/api/recipes/${dish.id}`, { method: "DELETE" }); toast("Блюдо удалено"); dishBack(); }
  catch (err) { btn.disabled = false; toast(err.message); }
}

sheetBody.addEventListener("input", (e) => {
  if (!dish) return;
  const id = e.target.id;
  if (id === "dish-name") dish.name = e.target.value;
  else if (id === "dish-note") dish.note = e.target.value;
  else if (id === "dish-cooked" || id === "dish-portion") {
    dish[id === "dish-cooked" ? "cooked_grams" : "portion_grams"] = Number(e.target.value) > 0 ? Number(e.target.value) : null;
    updateDishResult();
  }
});

sheetBody.addEventListener("click", (e) => {
  if (!dish) return;
  const t = e.target.closest("button");
  if (!t) return;
  if (t.id === "dish-back") dishBack();
  else if (t.id === "dish-ai") buildDishWithAi();
  else if (t.id === "dish-save") saveDish(t);
  else if (t.id === "dish-delete") deleteDish(t);
  else if (t.id === "dish-photo-drop") { dish.photo = null; renderDish(); }
});

// Opening a dish from the add sheet or the full list, and coming back to where it was opened.
sheetBody.addEventListener("click", (e) => {
  if (dish || draft) return;
  const fromList = !!$("#dish-list");
  const back = fromList ? openDishList : openAdd;
  const row = e.target.closest("[data-dish]");
  if (row) return logDish(myDishes[Number(row.dataset.dish)]);
  const edit = e.target.closest("[data-dish-edit]");
  if (edit) return editDish(myDishes[Number(edit.dataset.dishEdit)].id, back);
  if (e.target.closest("#dish-all")) return openDishList();
  if (e.target.closest("#dishes-back")) return openAdd();
  if (e.target.closest("#dish-new")) return openDish({}, back);
});

// ---------- voice input ----------
// The browser's own speech recognition, where there is one: nothing is recorded or sent by us.
// Without it there is no button; the keyboard's dictation still works.

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let voiceDenied = false; // no microphone access: the buttons stay hidden for the session
let voice = null; // { rec, btn, ta }

const micButton = (targetId) => (SpeechRec && !voiceDenied
  ? `<button type="button" class="mic" data-mic="${targetId}" aria-label="Диктовать" aria-pressed="false">${ICONS.mic}</button>` : "");

function setMicState(btn, on) {
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", String(on));
  btn.setAttribute("aria-label", on ? "Остановить диктовку" : "Диктовать");
}

// abort drops what is still being recognized (the field is going away); stop keeps it.
function stopVoice(abort = false) {
  if (!voice) return;
  const v = voice;
  voice = null;
  setMicState(v.btn, false);
  try { abort ? v.rec.abort() : v.rec.stop(); } catch { /* already ended */ }
}

function startVoice(btn) {
  const ta = document.getElementById(btn.dataset.mic);
  if (!ta || ta.disabled) return;
  const rec = new SpeechRec();
  rec.lang = "ru-RU";
  rec.interimResults = true;
  rec.continuous = false;
  // Appended to what is already typed; interim words show live and are replaced by the final ones.
  const base = ta.value;
  const sep = base && !/\s$/.test(base) ? " " : "";
  const v = { rec, btn, ta };
  rec.onresult = (e) => {
    if (!ta.isConnected) return stopVoice(true);
    const said = Array.from(e.results, (r) => r[0].transcript).join("").trim();
    ta.value = base + (said ? sep + said : "");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      voiceDenied = true;
      document.querySelectorAll("[data-mic]").forEach((b) => b.remove());
      toast("Нет доступа к микрофону");
    } else if (e.error === "network") toast("Диктовка не работает без сети");
    // no-speech, aborted: just stop
  };
  rec.onend = () => { if (voice === v) { voice = null; setMicState(btn, false); } };
  try { rec.start(); } catch { return; }
  voice = v;
  setMicState(btn, true);
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-mic]");
  if (!btn) return;
  e.preventDefault();
  if (voice?.btn === btn) return stopVoice();
  stopVoice(true);
  startVoice(btn);
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "visible") stopVoice(true); });

// ---------- barcode ----------

let scanStream = null, scanTimer = null;
function stopScan() {
  clearTimeout(scanTimer);
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
}

const ZXING_SRC = "/static/vendor/zxing-0.23.0.min.js";
let zxingLoading = null;
function loadZxing() {
  if (window.ZXing) return Promise.resolve();
  zxingLoading ??= new Promise((ok, fail) => {
    const el = document.createElement("script");
    el.src = ZXING_SRC;
    el.onload = ok;
    el.onerror = () => { zxingLoading = null; fail(new Error("zxing")); };
    document.head.appendChild(el);
  });
  return zxingLoading;
}

// A function that reads one video frame: the browser's own detector where there is one,
// else zxing on a canvas (Safari on iPhone has no BarcodeDetector).
async function frameReader() {
  if ("BarcodeDetector" in window) {
    const formats = (await BarcodeDetector.getSupportedFormats()).filter((f) => ["ean_13", "ean_8", "upc_a", "upc_e"].includes(f));
    if (formats.length) {
      const detector = new BarcodeDetector({ formats });
      return async (video) => (await detector.detect(video))[0]?.rawValue || null;
    }
  }
  await loadZxing();
  const Z = window.ZXing;
  const reader = new Z.MultiFormatReader();
  reader.setHints(new Map([
    [Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]],
    [Z.DecodeHintType.TRY_HARDER, true],
  ]));
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return async (video) => {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w || !h) return null;
    // The middle band of the frame, where the guide line is, at most 800 px wide.
    const bandH = Math.round(h * 0.4), scale = Math.min(1, 800 / w);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(bandH * scale);
    ctx.drawImage(video, 0, Math.round((h - bandH) / 2), w, bandH, 0, 0, canvas.width, canvas.height);
    try {
      const bitmap = new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(canvas)));
      return reader.decodeWithState(bitmap).getText();
    } catch {
      return null; // nothing readable in this frame
    }
  };
}

async function openScanner() {
  const live = !!navigator.mediaDevices?.getUserMedia;
  openSheet(`
    <div class="row between"><h2>Штрихкод</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    ${live ? '<div class="scan-box"><video id="scan-video" playsinline muted autoplay></video><i class="scan-line"></i></div><p class="small muted center">Наведи камеру на штрихкод</p>' : ""}
    <form id="code-form" class="row" style="margin-top:8px">
      <input name="code" inputmode="numeric" autocomplete="off" placeholder="${live ? "Или введи цифры под штрихкодом" : "Цифры под штрихкодом"}" required>
      <button class="primary">Найти</button>
    </form>
    <div class="error" id="scan-error"></div>`);
  $("#code-form").onsubmit = (e) => { e.preventDefault(); findBarcode(e.target.code.value); };
  if (!live) return;
  try {
    const [read, stream] = await Promise.all([
      frameReader(),
      navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } } }),
    ]);
    scanStream = stream;
    const video = $("#scan-video");
    if (!video) return stopScan(); // the sheet was closed while the camera started
    video.srcObject = stream;
    await video.play();
    const tick = async () => {
      if (!scanStream) return;
      let code = null;
      try { code = await read(video); } catch { /* a frame that couldn't be read */ }
      if (code) { stopScan(); navigator.vibrate?.(60); return findBarcode(code); }
      scanTimer = setTimeout(tick, 150);
    };
    tick();
  } catch {
    stopScan();
    $(".scan-box")?.remove();
    const err = $("#scan-error");
    if (err) err.textContent = "Камера недоступна — введи цифры вручную";
  }
}

async function findBarcode(raw) {
  const code = String(raw).replace(/\D/g, "");
  if (code.length < 6) { $("#scan-error").textContent = "Нужны цифры под штрихкодом"; return; }
  stopScan();
  sheetBody.innerHTML = '<div class="spinner"></div><p class="center muted">Ищу продукт…</p>';
  try {
    const food = await api(`/api/foods/barcode/${code}`);
    openEditor({ title: food.name, items: [{ ...food, grams: startGrams(food), options: [food] }], comment: food.package_grams || food.last_grams ? "" : "Проверь вес порции — по умолчанию 100 г." });
  } catch (err) {
    if (err.status === 401) { closeSheet(); return renderAuth(); }
    const note = err.status === 404
      ? `Штрихкода ${code} ещё нет в базе. Перепиши значения с этикетки — в следующий раз продукт найдётся сразу.`
      : err.message;
    openCustomFood("", code, note);
  }
}

// ---------- settings & admin ----------

// The profile opens from the header of a tab screen at #profile, a list of sections; each opens
// as a sub-screen at #profile/<key>, so the browser's Back returns to the list, then to that tab.
const IS_ANDROID = /Android/i.test(navigator.userAgent);
const PROFILE_SECTIONS = {
  goals: { icon: "target", title: "Норма и цель" },
  water: { icon: "drop", title: "Вода" },
  health: { icon: "heart", title: "Apple Health" },
  mcp: { icon: "sparkle", title: "Своя нейронка" },
  notify: { icon: "bell", title: "Уведомления" },
  data: { icon: "download", title: "Данные" },
  admin: { icon: "shield", title: "Админка", admin: true },
};
const profileHash = () => location.hash.match(/^#profile\/(\w+)/)?.[1] || null;

// The tab screens other than «Тренировки» live at "/": a hash left by the profile or that tab goes.
function leaveScreenHash() {
  if (location.hash.startsWith("#profile") || location.hash === "#training") history.replaceState(null, "", "/");
}

const TAB_VIEWS = { day: () => loadDay(), training: () => loadTraining(), reports: () => loadStats(), coach: () => loadCoach() };
let profileFrom = "day"; // the tab the profile was opened from: its Back returns there
function openProfile() {
  if (state.view !== "profile") profileFrom = TAB_VIEWS[state.view] ? state.view : "day";
  if (!location.hash.startsWith("#profile")) history.pushState({ profile: true }, "", "#profile");
  loadProfileView();
}
function profileExit() {
  if (history.state?.profile) return history.back(); // popstate goes on to the tab
  leaveScreenHash();
  TAB_VIEWS[profileFrom]();
}

function openProfileSection(key) {
  if (!PROFILE_SECTIONS[key]) return;
  history.pushState({ profileSub: key }, "", `#profile/${key}`);
  renderProfileScreen(key);
}

function profileBack() {
  // Our own entry sits on top of the list: going back keeps the history tidy.
  if (history.state?.profileSub) return history.back();
  history.replaceState({ profile: true }, "", "#profile");
  renderProfileScreen(null);
}

window.addEventListener("popstate", () => {
  if (state.view !== "profile") return;
  if (!sheet.hidden) closeSheet();
  if (location.hash.startsWith("#profile")) return loadProfileView(profileHash());
  TAB_VIEWS[location.hash === "#training" ? "training" : profileFrom]();
});

async function loadProfileView(section = null) {
  if (!section && profileHash()) history.replaceState({ profile: true }, "", "#profile");
  showTabs("profile");
  showSkeleton("profile");
  state.view = "profile";
  try {
    [state.me, state.profile] = await Promise.all([api("/api/me"), api("/api/profile")]);
  } catch (err) {
    if (err.status === 401) return renderAuth();
    app.innerHTML = `<div class="card error">${esc(err.message)}</div>`;
    return;
  }
  if (state.view !== "profile") return;
  renderProfileScreen(section);
}

function profileValue(key, me, p) {
  const g = me.goals, n = p.notify;
  if (key === "goals") return `${g.kcal} ккал · Б ${g.protein} · Ж ${g.fat} · У ${g.carbs}`;
  if (key === "water") return p.track_water ? `${kgFmt(p.water_goal_ml / 1000)} л в день` : "выключено";
  if (key === "health") return p.health.connected ? "подключено" : "не подключено";
  if (key === "mcp") return p.mcp?.connected ? `подключено · ${p.mcp.calls_today} запросов за сутки` : "Claude, ChatGPT и др.";
  if (key === "notify") {
    const on = [n.evening ? `вечером в ${n.hour}:00` : "", n.weekly ? "обзор недели" : "", n.share_streak ? "серии" : ""].filter(Boolean);
    return on.length ? on.join(" · ") : "выключены";
  }
  if (key === "data") return "выгрузка в CSV";
  return "пользователи, приглашения, лимиты";
}

function renderProfileScreen(section) {
  const me = state.me, p = state.profile;
  if (!me || !p) return loadProfileView(section);
  state.profileSection = section && PROFILE_SECTIONS[section] && (!PROFILE_SECTIONS[section].admin || me.is_admin) ? section : null;
  showTabs("profile");
  if (!state.profileSection) return renderProfileList(me, p);
  const key = state.profileSection;
  const body = {
    goals: () => `
      <form class="card" id="goals">
        <b>Норма в день</b>
        <div class="row"><div class="grow"><label>Ккал</label><input name="kcal" type="number" inputmode="numeric" value="${me.goals.kcal}"></div>
        <div class="grow"><label>Белки, г</label><input name="protein" type="number" inputmode="numeric" value="${me.goals.protein}"></div></div>
        <div class="row"><div class="grow"><label>Жиры, г</label><input name="fat" type="number" inputmode="numeric" value="${me.goals.fat}"></div>
        <div class="grow"><label>Углеводы, г</label><input name="carbs" type="number" inputmode="numeric" value="${me.goals.carbs}"></div></div>
        <button class="primary block" style="margin-top:12px">Сохранить</button>
      </form>
      <div class="card" id="profile-card"></div>`,
    water: () => '<div class="card" id="water-card"></div>',
    health: () => '<div class="card" id="health-card"></div>',
    mcp: () => '<div class="card" id="mcp-card"></div>',
    notify: () => '<div class="card" id="notify-card"></div>',
    // A plain link: the session cookie goes with it, and an iPhone home-screen app can download it.
    data: () => `<div class="card">
        <b>Выгрузка дневника</b>
        <p class="muted small" style="margin:4px 0 12px">Архив с таблицами CSV: все приёмы пищи по продуктам (граммы, КБЖУ, клетчатка, сахар, соль), вес, вода и активность. Открывается в Excel, Numbers и Google Таблицах.</p>
        <a class="btn primary block with-ico" href="/api/export" download>${ICONS.download}Скачать архив CSV</a>
      </div>`,
    admin: () => '<div class="card" id="admin"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>',
  }[key]();
  app.innerHTML = `${topbar(PROFILE_SECTIONS[key].title, me.username, "", "profile-back")}${body}`;
  window.scrollTo(0, 0);
  if (key === "goals") {
    $("#goals").onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      try {
        state.me = await api("/api/me", { method: "PUT", json: { kcal: +f.kcal, protein: +f.protein, fat: +f.fat, carbs: +f.carbs, timezone: TZ } });
        toast("Норма сохранена");
      } catch (err) { toast(err.message); }
    };
  }
  if (key === "admin") renderAdmin();
  else renderProfile(p);
}

function renderProfileList(me, p) {
  const row = (key) => {
    const s = PROFILE_SECTIONS[key];
    return `<button class="lrow" data-act="profile:${key}">
      <span class="lrow-ico">${ICONS[s.icon]}</span>
      <span class="grow"><span class="lrow-title">${s.title}</span><span class="lrow-value">${esc(profileValue(key, me, p))}</span></span>
      <span class="lrow-chev">${ICONS.right}</span>
    </button>`;
  };
  app.innerHTML = `
    ${topbar("Профиль", me.username, "", "profile-exit")}
    <div class="card list">${Object.keys(PROFILE_SECTIONS).filter((k) => !PROFILE_SECTIONS[k].admin || me.is_admin).map(row).join("")}</div>
    <div class="card list">
      <button class="lrow" data-act="badges"><span class="lrow-ico">${ICONS.party}</span><span class="grow"><span class="lrow-title">Значки</span><span class="lrow-value">${state.badges ? `${state.badges.filter((b) => b.earned).length} из ${state.badges.length}` : "За серии, тарелки и точный глазомер"}</span></span><span class="lrow-chev">${ICONS.right}</span></button>
      ${p.android_apk ? `<button class="lrow" id="android-apk"><span class="lrow-ico">${ICONS.download}</span><span class="grow"><span class="lrow-title">Приложение для Android</span><span class="lrow-value">${IS_ANDROID ? "Скачать APK" : "Отправить ссылку на APK"}</span></span></button>` : ""}
      <button class="lrow" id="replay-onboarding"><span class="lrow-ico">${ICONS.replay}</span><span class="grow"><span class="lrow-title">Пройти первые шаги заново</span></span></button>
      <button class="lrow danger" id="logout"><span class="lrow-ico">${ICONS.logout}</span><span class="grow"><span class="lrow-title">Выйти</span></span></button>
    </div>
    <p class="muted small center">Распознавания и ИИ сегодня: $${me.spent_today.toFixed(2)} из $${me.daily_limit.toFixed(2)}</p>`;
  // The offline queue stays (it is per user and goes out after this user's next sign-in); the device forgets who was here.
  $("#logout").onclick = async () => {
    await api("/api/auth/logout", { method: "POST" });
    try { localStorage.removeItem("ft-me"); } catch { /* ignore */ }
    state.me = null; renderAuth();
  };
  $("#replay-onboarding").onclick = () => renderOnboarding(1);
  // On Android the file itself; anywhere else the link, to pass on to a friend with an Android phone.
  if ($("#android-apk")) $("#android-apk").onclick = async () => {
    const url = location.origin + "/app.apk";
    if (IS_ANDROID) { location.href = url; return; }
    try {
      if (navigator.share) await navigator.share({ title: "КБЖУ по фото для Android", url });
      else { await navigator.clipboard.writeText(url); toast("Ссылка на APK скопирована"); }
    } catch { /* the share sheet was closed */ }
  };
}

// ---------- coach ----------

const COACH_STARTERS = ["Что съесть на ужин, чтобы добрать белок?", "Оцени мой сегодняшний день", "Запиши: омлет из 3 яиц и кофе с молоком", "Составь программу тренировок", "Дай тренировку на сегодня",
  "Почему вес стоит на месте?", "Как мне меньше есть вечером?"];

// What the coach proposes to write: a card under its reply; nothing is saved until the tap.
const ACTION_UI = {
  log_meal: { icon: "plate", title: "Записать приём пищи" },
  set_goals: { icon: "target", title: "Изменить норму" },
  add_water: { icon: "drop", title: "Добавить воду" },
  log_weight: { icon: "scale", title: "Записать вес" },
  log_workout: { icon: "dumbbell", title: "Записать тренировку" },
  log_activity: { icon: "steps", title: "Записать активность" },
  save_program: { icon: "dumbbell", title: "Сохранить программу", go: "Сохранить", done: "Программа сохранена", noDay: true },
  plan_workout: { icon: "dumbbell", title: "Начать тренировку", go: "Начать", done: "Тренировка начата", noDay: true },
};

// «Жим штанги лёжа — 3×8–12 · 60 кг»: the name, and the target in grey.
const planRow = (line) => {
  const i = line.lastIndexOf(" — ");
  return i < 0 ? `<li><span>${esc(line)}</span></li>` : `<li><span>${esc(line.slice(0, i))}</span><span class="muted">${esc(line.slice(i + 3))}</span></li>`;
};

function actionBody(a) {
  const s = a.summary;
  const macros = (t) => `Б ${r0(t.protein)} · Ж ${r0(t.fat)} · У ${r0(t.carbs)}`;
  if (a.type === "log_meal") {
    return `<div class="act-sub">${esc(s.title || "Приём пищи")}${s.time ? ` · ${esc(s.time)}` : ""}</div>
      <ul class="act-items">${s.items.map((i) => `<li><span>${esc(i.name)}</span><span class="muted">${r0(i.grams)} г</span></li>`).join("")}</ul>
      <div class="act-total"><b>${r0(s.totals.kcal)} ккал</b> · ${macros(s.totals)}</div>`;
  }
  if (a.type === "set_goals") {
    return `<div class="act-total">${r0(s.old.kcal)} → <b>${r0(s.new.kcal)} ккал</b> · ${macros(s.new)}</div>
      ${s.reason ? `<p class="small muted act-reason">${esc(s.reason)}</p>` : ""}`;
  }
  if (a.type === "add_water") return `<div class="act-total"><b>+${r0(s.ml)} мл</b></div>`;
  if (a.type === "log_weight") return `<div class="act-total"><b>${kgFmt(s.kg)} кг</b></div>`;
  if (a.type === "log_workout") {
    const rest = [s.distance_km != null && `${gFmt(s.distance_km)} км`, s.kcal != null && `${fmtInt(s.kcal)} ккал`,
      s.avg_hr != null && `пульс ${r0(s.avg_hr)}`].filter(Boolean);
    return `<div class="act-sub">${esc(s.kind)}${s.time ? ` · ${esc(s.time)}` : ""}</div>
      <div class="act-total"><b>${r0(s.minutes)} мин</b>${rest.map((x) => ` · ${x}`).join("")}</div>`;
  }
  if (a.type === "log_activity") {
    return `<div class="act-total">${[
      s.steps != null && `<b>${fmtInt(s.steps)}</b> ${plural(r0(s.steps), "шаг", "шага", "шагов")}`,
      s.active_kcal != null && `<b>${fmtInt(s.active_kcal)}</b> ккал активности`].filter(Boolean).join(" · ")}</div>`;
  }
  if (a.type === "save_program") {
    // A long program folds by day, the first one open.
    const fold = s.days.length > 2 || s.days.reduce((n, d) => n + d.exercises.length, 0) > 8;
    return `<div class="act-sub">${esc(s.name)}</div>${s.goal ? `<p class="small muted act-reason">${esc(s.goal)}</p>` : ""}
      ${s.days.map((d, i) => fold
        ? `<details class="act-day" ${i ? "" : "open"}><summary><b>${esc(d.name)}</b><span class="muted small">${d.exercises.length} упр.</span></summary>
            <ul class="act-items">${d.exercises.map(planRow).join("")}</ul></details>`
        : `<div class="act-day"><b>${esc(d.name)}</b><ul class="act-items">${d.exercises.map(planRow).join("")}</ul></div>`).join("")}`;
  }
  if (a.type === "plan_workout") {
    return `<div class="act-sub">${esc(s.kind)}</div><ul class="act-items">${s.exercises.map(planRow).join("")}</ul>`;
  }
  return "";
}

// A save_program card that changes the current program says so.
const PROGRAM_EDIT_UI = { title: "Изменить программу", go: "Изменить", done: "Программа изменена" };

function actionCard(m, a) {
  if (!ACTION_UI[a.type]) return ""; // a type an old cached shell doesn't know
  const ui = a.type === "save_program" && a.summary?.edit ? { ...ACTION_UI[a.type], ...PROGRAM_EDIT_UI } : ACTION_UI[a.type];
  const foot = a.status === "pending"
    ? `<div class="act-btns"><button class="primary grow" data-action-go="1">${ui.go || "Записать"}</button><button class="grow" data-action-go="0">Не надо</button></div>`
    : a.status === "done"
      ? `<div class="act-status"><span class="with-ico">${ICONS.check}${a.summary?.merged_into ? "Добавлено к тренировке" : ui.done || "Записано в дневник"}</span>
          ${ui.noDay ? "" : `<button class="link" data-action-day="${esc(a.summary.date || isoDate(new Date()))}">Открыть день</button>`}</div>`
      : '<div class="act-status"><span>Отклонено</span></div>';
  return `<div class="act ${a.status}" data-msg="${m.id}" data-action="${esc(a.id)}">
    <div class="act-head"><span class="act-ico">${ICONS[ui.icon]}</span><b>${ui.title}</b></div>
    ${actionBody(a)}${foot}
  </div>`;
}

async function decideAction(card, accept) {
  const msgId = Number(card.dataset.msg), actionId = card.dataset.action;
  card.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    const m = await api(`/api/coach/actions/${msgId}/${encodeURIComponent(actionId)}`, { method: "POST", json: { accept } });
    const list = state.coach?.messages || [];
    const i = list.findIndex((x) => x.id === msgId);
    if (i >= 0) list[i] = m;
    const a = m.actions.find((x) => x.id === actionId);
    if (a && card.isConnected) card.outerHTML = actionCard(m, a);
    if (a?.status === "done") {
      // The diary and the norm changed underneath: the other tabs load fresh, the header numbers too.
      state.dayData = null; state.stats = null; state.profile = null;
      api("/api/me").then((me) => (state.me = me)).catch(() => {});
      if (a.type === "save_program") toast(a.summary?.edit ? "Программа изменена" : "Программа сохранена. Она на вкладке „Тренировки“");
      if (a.type === "log_workout" && m.merged_into) toast("Добавлено к тренировке, записанной в приложении");
      if (a.type === "plan_workout") openWorkoutScreen();
    }
  } catch (err) {
    if (err.status === 401) return renderAuth();
    card.querySelectorAll("button").forEach((b) => (b.disabled = false));
    toast(err.message);
  }
}

app.addEventListener("click", (e) => {
  if (state.view !== "coach") return;
  const go = e.target.closest("[data-action-go]");
  if (go) return decideAction(go.closest(".act"), go.dataset.actionGo === "1");
  const day = e.target.closest("[data-action-day]");
  if (day) { state.day = day.dataset.actionDay; loadDay(); }
});

// Coach replies use **bold** and "- " lists; everything else is plain text.
function coachHtml(text) {
  const lines = esc(text).split("\n");
  let html = "", inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
    const item = line.match(/^\s*[-•]\s+(.*)/);
    if (item) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${item[1]}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    if (line.trim()) html += `<p>${line}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

// gym: opened from «Тренировки» (kept through a refresh and the profile): the mode's look and a way back there.
const coachTop = (subtitle, buttons = "") => (state.coachGym ? gymCoachTop(subtitle, buttons) : tabTop("Коуч", subtitle, buttons));

async function loadCoach(gym = !!state.coachGym && ["coach", "profile"].includes(state.view)) {
  state.coachGym = gym;
  coachTopic = null;
  leaveScreenHash();
  showTabs("coach");
  showSkeleton("coach");
  state.view = "coach";
  try { state.coach = await api("/api/coach"); } catch (err) {
    if (err.status === 401) return renderAuth();
    app.innerHTML = `${coachTop("чат о питании и привычках")}<div class="card error">${esc(err.message)}</div>`;
    return;
  }
  renderCoach();
}

// A screenshot to go with the next message: shrunk on the phone, sent once, never kept on the server.
let coachImage = null; // { data: data: URL, url: object URL for the preview }
const MAX_COACH_IMAGE = 2_400_000; // the server takes up to 2.5 MB of base64

function dropCoachImage() {
  if (coachImage) URL.revokeObjectURL(coachImage.url);
  coachImage = null;
}

// What a picture is usually for: one tap sends it with the question.
const ATTACH_ASKS = [["Что взять из меню?", "Что взять из этого меню под мой остаток на сегодня?"], ["Что приготовить?", "Что приготовить из этих продуктов под мой остаток на сегодня?"], ["Запиши это", "Запиши это"]];
const attachChip = () => coachImage
  ? `<span class="chip attach-chip"><img src="${coachImage.url}" alt="">Фото
      <button type="button" class="ghost" data-attach-drop aria-label="Убрать фото">${ICONS.close}</button></span>
      ${ATTACH_ASKS.map(([label], j) => `<button type="button" class="chip attach-ask" data-attach-ask="${j}">${label}</button>`).join("")}` : "";

const imageMark = `<span class="bubble-img">${ICONS.image}фото</span>`;
const userBubble = (text, hasImage) => `<div class="bubble user">${hasImage ? imageMark : ""}${text ? `<p>${esc(text)}</p>` : ""}</div>`;

async function attachCoachImage(file) {
  const blob = await shrinkPhoto(file, 1568); // the small print of a menu needs more pixels than a plate
  const data = await new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = () => fail(r.error);
    r.readAsDataURL(blob);
  }).catch(() => null);
  if (!data || data.length > MAX_COACH_IMAGE) return toast(data ? "Картинка слишком большая" : "Не получилось прочитать картинку");
  dropCoachImage();
  coachImage = { data, url: URL.createObjectURL(blob) };
  const slot = $("#coach-attach");
  if (slot) slot.innerHTML = attachChip();
}

// pending: the message on its way, { text, image }.
function renderCoach(pending = coachSending?.pending || null) {
  stopVoice(true);
  const c = state.coach;
  const left = Math.max(0, c.per_day - c.used_today);
  const open = left && !pending;
  // The coach reads the chat from context_from_id on: a long silence or «Новый разговор» cuts what was before.
  // null = nothing is read any more, the next message starts a new talk.
  const from = c.context_from_id, cutAt = from == null ? -1 : c.messages.findIndex((m) => m.id === from);
  const cutLine = '<div class="chat-cut" role="separator"><span>Новый разговор — что выше, коуч не учитывает</span></div>';
  const bubbles = c.messages.map((m, i) => (i === cutAt && i > 0 ? cutLine : "")
    + (m.role === "assistant" ? `<div class="bubble assistant">${coachHtml(m.text)}</div>` : userBubble(m.text, m.has_image))
    + (m.actions || []).map((a) => actionCard(m, a)).join("")).join("")
    + (c.messages.length && !pending ? (from == null ? cutLine
      : '<button class="link chat-fresh" data-act="coach-fresh">Начать новый разговор</button>') : "");
  app.innerHTML = `
    ${coachTop(left ? `осталось ${left} ${plural(left, "сообщение", "сообщения", "сообщений")} сегодня` : "сообщения на сегодня закончились",
      c.messages.length ? `<button class="icon" data-act="coach-clear" aria-label="Очистить чат">${ICONS.trash}</button>` : "")}
    <div class="chat" id="chat">
      ${c.messages.length ? bubbles : `<div class="empty"><div class="empty-ico">${ICONS.chat}</div><b>Спроси что угодно о питании</b>
        <p>Коуч видит твой дневник: норму, что съедено сегодня, неделю, вес, тренировки и серии. Можно приложить фото меню в кафе — подскажет, что взять, или скриншот тренировки из приложения часов — предложит её записать.</p></div>
        <div class="starters">${COACH_STARTERS.map((q, j) => `<button class="chip" data-starter="${j}">${esc(q)}</button>`).join("")}</div>`}
      ${pending ? `${userBubble(pending.text, pending.image)}${liveBubble(pending.reply)}` : ""}
    </div>
    <form class="composer" id="coach-form">
      <div id="coach-attach">${open ? attachChip() : ""}</div>
      ${open ? `<label class="btn icon-pick" aria-label="Приложить фото или скриншот">${ICONS.image}<input type="file" accept="image/*" id="coach-file"></label>` : ""}
      <textarea id="coach-text" rows="1" placeholder="${left ? "Напиши коучу…" : "Продолжим завтра"}" ${open ? "" : "disabled"} maxlength="2000"></textarea>
      ${open ? micButton("coach-text") : ""}
      ${pending ? `<button type="button" class="primary coach-stop" data-act="coach-stop" aria-label="Остановить">${ICONS.stop}</button>`
        : `<button class="primary" ${open ? "" : "disabled"} aria-label="Отправить">${ICONS.up}</button>`}
    </form>
    <div id="coach-error" class="error"></div>`;
  window.scrollTo(0, document.body.scrollHeight);
  const ta = $("#coach-text");
  ta.oninput = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 140) + "px"; };
  ta.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover: hover)").matches) { e.preventDefault(); $("#coach-form").requestSubmit(); } };
  $("#coach-form").onsubmit = (e) => { e.preventDefault(); sendCoach(ta.value); };
  const file = $("#coach-file");
  if (file) file.onchange = () => { if (file.files[0]) attachCoachImage(file.files[0]); file.value = ""; };
  $("#coach-attach").onclick = (e) => {
    const ask = e.target.closest("[data-attach-ask]");
    if (ask) return sendCoach(ATTACH_ASKS[Number(ask.dataset.attachAsk)][1]);
    if (!e.target.closest("[data-attach-drop]")) return;
    dropCoachImage();
    $("#coach-attach").innerHTML = "";
  };
  app.querySelectorAll("[data-starter]").forEach((b) => b.addEventListener("click", () => sendCoach(COACH_STARTERS[Number(b.dataset.starter)])));
}

// The message on its way: «стоп» aborts the wait and tells the server to keep nothing of it.
let coachSending = null; // { rid, ctl, pending: { text, image, reply } }
// What the button that opened the chat asked about (program | analysis): it goes with the next message
// and keeps the talk on the heavy model. Typing in the chat by itself sends none.
let coachTopic = null;

// The answer as it is being written; dots until its first words.
const liveBubble = (text) => text
  ? `<div class="bubble assistant" id="coach-live">${coachHtml(text)}</div>`
  : '<div class="bubble assistant typing" id="coach-live"><i></i><i></i><i></i></div>';

function showCoachPiece(text) {
  const live = state.view === "coach" && $("#coach-live");
  if (!live) return;
  const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;
  live.outerHTML = liveBubble(text);
  if (atBottom) window.scrollTo(0, document.body.scrollHeight);
}

// POST /api/coach/stream: one JSON object per line, {"text"} pieces and {"reset"} until {"done"} or {"error"}.
async function coachStream(json, signal, onText) {
  let res;
  try {
    res = await fetch("/api/coach/stream", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(json), credentials: "same-origin", signal });
  } catch {
    if (signal.aborted) throw new ApiError(-1, "Остановлено");
    setNetDown(true); throw new ApiError(0, "Нет связи с сервером");
  }
  setNetDown(false);
  if (!res.ok) {
    let msg = (await res.json().catch(() => null))?.detail;
    if (Array.isArray(msg)) msg = "Проверь введённые значения";
    throw new ApiError(res.status, msg || `Ошибка ${res.status}`);
  }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "", text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let nl; (nl = buf.indexOf("\n")) >= 0;) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.done) return ev.done;
        if (ev.error) throw new ApiError(ev.status || 502, ev.error);
        text = ev.reset ? "" : text + ev.text;
        onText(text);
      }
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (signal.aborted) throw new ApiError(-1, "Остановлено");
  }
  throw new ApiError(0, "Связь прервалась — ответ не дошёл, отправь ещё раз");
}

function stopCoach() {
  const s = coachSending;
  if (!s) return;
  s.ctl.abort();
  // The server may already be writing the answer down: this takes it back out. A failure here costs
  // nothing but a stray message in the chat, which loadCoach shows next time.
  api("/api/coach/stop", { method: "POST", json: { rid: s.rid } }).catch(() => {});
}

async function sendCoach(text) {
  text = text.trim();
  const image = coachImage;
  if ((!text && !image) || coachSending) return;
  coachImage = null; // the composer is cleared while the message is on its way; restored if it fails
  const topic = coachTopic;
  coachTopic = null;
  const mine = coachSending = { rid: crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    ctl: new AbortController(), pending: { text, image: !!image, reply: "" } };
  renderCoach();
  try {
    const r = await coachStream({ text, rid: mine.rid, ...(image && { image: image.data }), ...(topic && { topic }) }, mine.ctl.signal,
      (reply) => { mine.pending.reply = reply; showCoachPiece(reply); }).finally(() => { coachSending = null; });
    if (image) URL.revokeObjectURL(image.url);
    state.coach.messages.push(...r.messages);
    state.coach.used_today = r.used_today;
    state.coach.context_from_id = r.context_from_id;
    if (state.me) state.me.spent_today = r.spent_today;
    if (state.view === "coach") renderCoach();
  } catch (err) {
    if (image && !coachImage) coachImage = image;
    coachTopic ??= topic; // the text goes back into the field, and so does what it was about
    const stopped = err.status === -1 || err.status === 409;
    if (state.view !== "coach") return stopped ? undefined : toast(err.message);
    renderCoach();
    const ta = $("#coach-text");
    ta.value = text;
    ta.oninput();
    if (!stopped) $("#coach-error").textContent = err.message;
  }
}

// ---------- first run: goal, Home Screen, reminders ----------

async function renderOnboarding(step = 1) {
  state.view = "onboarding";
  state.onboardingStep = step;
  if (step === 2 && (isStandalone() || !isIOS)) step = state.onboardingStep = 3; // already installed, or not an iPhone
  if (step > 3) return finishOnboarding();
  setGym(false);
  tabbar.hidden = true;
  const dots = [1, 2, 3].map((n) => `<i class="${n === step ? "on" : n < step ? "done" : ""}"></i>`).join("");
  const head = (title, text) => `<div class="onb-head"><div class="onb-dots">${dots}</div><h1>${title}</h1><p class="muted">${text}</p></div>`;
  const foot = (next = "Дальше") => `<div class="onb-foot"><button class="primary block" id="onb-next">${next}</button>
    <button class="block ghost-line" id="onb-skip">Пропустить настройку</button></div>`;
  if (step === 1) {
    app.innerHTML = `${head("Твоя норма", "Посчитаю калории и БЖУ под твой вес и цель. Потом их уточнит твой же дневник.")}
      <div class="card" id="profile-card"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>${foot()}`;
    loadProfile();
  } else if (step === 2) {
    app.innerHTML = `${head("Поставь на экран «Домой»", "Так приложение открывается как обычное и может присылать напоминания.")}
      <div class="card"><ol class="howto">
        <li>Открой этот сайт в Safari.</li>
        <li>Нажми «Поделиться» <span class="muted">(квадрат со стрелкой вверх)</span>.</li>
        <li>Выбери «На экран «Домой»» → «Добавить».</li>
        <li>Дальше открывай приложение с иконки на экране «Домой».</li>
      </ol></div>${foot("Сделал, дальше")}`;
  } else {
    let n = { evening: true, hour: 21, weekly: true, monthly: true, share_streak: false };
    try { n = (await api("/api/profile")).notify; } catch { /* defaults */ }
    app.innerHTML = `${head("Напоминания и серии", "Вечером напомню, если день пустой. А в общих сериях видно, кто сегодня уже записал — так держаться проще.")}
      <div class="card" id="notify-card"></div>${foot("Готово")}`;
    await renderNotify({ ...n, share_streak: true }, { autosave: false });
  }
  $("#onb-next").onclick = async () => {
    if (step === 3) {
      const f = $("#notify-form");
      await api("/api/profile/notify", { method: "PUT", json: {
        evening: f.evening.checked, hour: +f.hour.value, weekly: f.weekly.checked, monthly: f.monthly.checked, share_streak: f.share_streak.checked } }).catch(() => {});
    }
    renderOnboarding(step + 1);
  };
  $("#onb-skip").onclick = finishOnboarding;
}

async function finishOnboarding() {
  try { state.me = await api("/api/profile/onboarded", { method: "POST" }); } catch { /* not critical */ }
  state.day = isoDate(new Date());
  loadDay();
}

// ---------- profile: goal calculator & Apple Health ----------

const goalsLine = (s) => `<b>${s.kcal} ккал</b> · Б ${s.protein} · Ж ${s.fat} · У ${s.carbs}`;

async function applyGoals(s) {
  try {
    state.me = await api("/api/me", { method: "PUT", json: { kcal: s.kcal, protein: s.protein, fat: s.fat, carbs: s.carbs, timezone: TZ } });
    toast("Норма обновлена");
    refreshView();
  } catch (err) { toast(err.message); }
}

async function loadProfile() {
  try { renderProfile(await api("/api/profile")); }
  catch (err) { const b = $("#profile-card"); if (b) b.innerHTML = `<div class="error">${esc(err.message)}</div>`; }
}

// Fills whichever profile boxes the current screen has.
function renderProfile(p) {
  state.profile = p;
  renderCalculator(p);
  renderHealth(p.health);
  if (p.mcp) renderMcp(p.mcp);
  renderNotify(p.notify);
  renderWaterSettings(p);
}

function renderCalculator(p) {
  const box = $("#profile-card");
  if (!box) return;
  const opt = (list, cur) => list.map((o) => `<option value="${o.value}" ${o.value === cur ? "selected" : ""}>${esc(o.label)}</option>`).join("");
  const f = p.formula;
  box.innerHTML = `
    <b>Рассчитать норму</b>
    <p class="muted small" style="margin:4px 0 0">По формуле Миффлина — Сан Жеора. Потом её уточнит твой дневник: см. «Расход энергии» в отчётах.</p>
    <form id="profile-form">
      <div class="row">
        <div class="grow"><label>Пол</label><select name="sex"><option value="f" ${p.sex === "f" ? "selected" : ""}>Женский</option><option value="m" ${p.sex === "m" ? "selected" : ""}>Мужской</option></select></div>
        <div class="grow"><label>Год рождения</label><input name="birth_year" type="number" inputmode="numeric" value="${p.birth_year ?? ""}" required></div>
      </div>
      <div class="row">
        <div class="grow"><label>Рост, см</label><input name="height_cm" type="text" inputmode="decimal" value="${p.height_cm ?? ""}" required></div>
        <div class="grow"><label>Вес, кг</label><input name="weight_kg" type="text" inputmode="decimal" autocomplete="off" value="${p.weight_kg ?? ""}" required></div>
      </div>
      <label>Цель по весу, кг <span class="muted">(необязательно)</span></label>
      <input name="goal_weight_kg" type="text" inputmode="decimal" autocomplete="off" value="${p.goal_weight_kg ?? ""}">
      <label>Активность</label><select name="activity">${opt(p.activity_levels, p.activity)}</select>
      <label>Цель</label><select name="rate_kg_week">${opt(p.rates, p.rate_kg_week)}</select>
      <button class="block" style="margin-top:12px">Рассчитать</button>
    </form>
    ${f ? `<div class="calc">
      <div class="small muted">Базовый обмен ~${f.bmr} ккал, расход с активностью ~${f.tdee} ккал</div>
      <div style="margin-top:4px">${goalsLine(f.suggested)}</div>
      ${f.suggested.capped ? '<div class="small muted">Норма поднята до безопасного минимума — худеть быстрее не стоит без врача.</div>' : ""}
      <button class="primary block" id="apply-formula" style="margin-top:10px">Сделать моей нормой</button>
    </div>` : ""}`;
  $("#profile-form").onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    try {
      renderProfile(await api("/api/profile", { method: "PUT", json: {
        sex: v.sex, birth_year: +v.birth_year, height_cm: +String(v.height_cm).replace(",", "."),
        weight_kg: +String(v.weight_kg).replace(",", "."), activity: +v.activity, rate_kg_week: +v.rate_kg_week,
        goal_weight_kg: v.goal_weight_kg ? +String(v.goal_weight_kg).replace(",", ".") : null,
      } }));
    } catch (err) { toast(err.message); }
  };
  if (f) $("#apply-formula").onclick = () => applyGoals(f.suggested);
}

function renderWaterSettings(p) {
  const box = $("#water-card");
  if (!box) return;
  const goals = [1500, 2000, 2500, 3000].map((ml) => `<option value="${ml}" ${ml === p.water_goal_ml ? "selected" : ""}>${kgFmt(ml / 1000)} л</option>`).join("");
  box.innerHTML = `<b>Вода на экране дня</b>
    <form id="water-form" class="toggles">
      <label class="check"><input type="checkbox" name="track" ${p.track_water ? "checked" : ""}> Считать стаканы на экране дня, цель <select name="goal">${goals}</select></label>
    </form>`;
  $("#water-form").onchange = async (e) => {
    const f = e.currentTarget;
    try { await api("/api/profile/water", { method: "PUT", json: { track_water: f.track.checked, water_goal_ml: +f.goal.value } }); toast("Сохранено"); }
    catch (err) { toast(err.message); }
  };
}

function renderHealth(h, token = null) {
  const box = $("#health-card");
  if (!box) return;
  const url = `${location.origin}/api/health`;
  if (token) {
    box.innerHTML = `
      <b>Подключение Apple Watch</b>
      <p class="small">Ключ показывается один раз — скопируй его в команду.</p>
      <label>Адрес</label><div class="row"><input readonly value="${esc(url)}"><button data-copy-text="${esc(url)}">Копировать</button></div>
      <label>Заголовок Authorization</label><div class="row"><input readonly value="Bearer ${esc(token)}"><button data-copy-text="Bearer ${esc(token)}">Копировать</button></div>
      <ol class="howto small">
        <li>«Команды» → «Автоматизация» → «+» → «Время суток»: ежедневно, «Запускать сразу». Время выбери такое, когда телефон обычно в руках, например 21:30: пока iPhone заблокирован, команда не может прочитать «Здоровье» и молча не отправит ничего. Можно добавить вторую такую же автоматизацию позже вечером — тот же день просто обновится.</li>
        <li>«Найти образцы здоровья»: тип «Активная энергия», дата начала — «Сегодня». Затем «Вычислить статистику» → «Сумма».</li>
        <li>То же для типа «Шаги».</li>
        <li><i>Необязательно, тренировки с часов:</i> «Найти тренировки» за сегодня → «Повторять с каждым» → внутри «Словарь»: <code>type</code> — Тип, <code>start</code> — Дата начала, <code>duration</code> — Длительность, <code>kcal</code> — Активная энергия, <code>distance</code> — Расстояние → «Добавить в переменную» <code>workouts</code>.</li>
        <li>«Получить содержимое URL»: адрес выше, метод POST, заголовок Authorization со значением выше, тело JSON: <code>active_kcal</code> — первая сумма, <code>steps</code> — вторая (оба «Число»); если делал шаг с тренировками — ещё <code>workouts</code>: переменная <code>workouts</code> («Массив»).</li>
      </ol>
      <button class="block" id="health-done">Готово</button>`;
    box.querySelectorAll("[data-copy-text]").forEach((b) => b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(b.dataset.copyText); toast("Скопировано"); } catch { toast("Не удалось скопировать"); }
    }));
    $("#health-done").onclick = () => loadProfile();
    return;
  }
  box.innerHTML = `
    <b>Apple Watch и «Здоровье»</b>
    <p class="muted small" style="margin:4px 0 10px">${h.connected
      ? (h.last_day ? `Подключено. Последние данные — ${esc(dayLabel(h.last_day).toLowerCase())}.` : "Ключ выдан, данных пока не было.")
      : "Команда на iPhone раз в день отправляет активные калории и шаги, а по желанию и тренировки с часов. Они появятся в дневнике, отчётах и обзоре недели; тренировка с часов приклеится к той, что записана в приложении. Вес пиши в приложении."}</p>
    <button class="block" id="health-token">${h.connected ? "Выдать новый ключ" : "Подключить"}</button>
    ${h.connected ? '<button class="block danger" id="health-off" style="margin-top:8px">Отключить</button>' : ""}`;
  $("#health-token").onclick = async () => {
    try { renderHealth(h, (await api("/api/profile/health-token", { method: "POST" })).token); } catch (err) { toast(err.message); }
  };
  if (h.connected) $("#health-off").onclick = async () => {
    if (!confirm("Отключить? Команда на телефоне перестанет работать.")) return;
    try { await api("/api/profile/health-token", { method: "DELETE" }); renderHealth({ connected: false, last_day: h.last_day }); } catch (err) { toast(err.message); }
  };
}

// Your own assistant (Claude, ChatGPT, Cursor) reads the diary over MCP with a personal key (app/mcp_server.py);
// a custom GPT reads the same tools as REST actions (app/routers/ext.py), which works on any paid ChatGPT plan.
const GPT_INSTRUCTIONS = `Ты мой нутрициолог и тренер. Отвечай по-русски, коротко и по делу.
Мои данные — в действиях (Actions): сначала вызови getProfile, чтобы узнать сегодняшнюю дату и норму; потом бери нужное: getDay, getMeals, getDiary, getWeight, getWorkouts, getProgram, getTrainingStats, getExerciseHistory, getMeasurements.
Опирайся только на мои данные; чего в них нет (сна, пульса вне тренировок, состава тела), не придумывай — так и скажи.
День без записей — не записан, а не голодовка. Активные калории из Apple Health уже включают тренировки.`;

function renderMcp(m, token = null) {
  const box = $("#mcp-card");
  if (!box) return;
  if (token) {
    const url = `${location.origin}/mcp/k/${token}`, bare = `${location.origin}/mcp`, schema = `${location.origin}/api/ext/openapi.json`;
    const field = (label, value, area = false) => `<label>${label}</label><div class="row">${area
      ? `<textarea readonly rows="4">${esc(value)}</textarea>` : `<input readonly value="${esc(value)}">`}<button data-copy-text="${esc(value)}">Копировать</button></div>`;
    box.innerHTML = `
      <b>Ключ выдан</b>
      <p class="small">Он показывается один раз — подключи всё нужное сейчас. Ключ и адрес с ним — как пароль от дневника: не публикуй и не делись своим GPT.</p>

      <p style="margin:14px 0 4px"><b>ChatGPT — свой GPT</b> <span class="muted small">(любой платный тариф, потом и на телефоне)</span></p>
      <ol class="howto small">
        <li>На компьютере открой chatgpt.com → «GPTs» → «Создать» → вкладка «Настроить».</li>
        <li>Название — например «Мой дневник». В «Инструкции» вставь текст ниже.</li>
        <li>Внизу «Создать новое действие» → «Импортировать из URL» → вставь ссылку на схему.</li>
        <li>«Аутентификация» → «Ключ API», тип «Bearer» → вставь ключ.</li>
        <li>«Создать» → доступ «Только мне». Спроси: «Что я ел вчера?» — и разреши доступ к сайту.</li>
      </ol>
      ${field("Ссылка на схему", schema)}
      ${field("Ключ", token)}
      ${field("Инструкции", GPT_INSTRUCTIONS, true)}

      <p style="margin:14px 0 4px"><b>Claude</b> <span class="muted small">(сайт, Desktop, телефон)</span></p>
      <ol class="howto small">
        <li>«Настройки» → «Коннекторы» → «Добавить свой коннектор» → вставь адрес ниже, OAuth-поля оставь пустыми.</li>
        <li>В чате включи коннектор в меню инструментов.</li>
      </ol>
      ${field("Адрес коннектора (ключ внутри)", url)}
      <p class="muted small">Тот же адрес подходит для «Add custom MCP server» в ChatGPT на тарифах Pro и Business (chatgpt.com/plugins, авторизация «No authentication»).</p>

      <p style="margin:14px 0 4px"><b>Cursor, Claude Code и другие</b> <span class="muted small">(адрес и заголовок)</span></p>
      ${field("Адрес", bare)}
      ${field("Заголовок Authorization", `Bearer ${token}`)}
      <p class="muted small">Claude Code: <code>claude mcp add --transport http kbju ${esc(bare)} --header "Authorization: Bearer ${esc(token)}"</code></p>
      <button class="block" id="mcp-done">Готово</button>`;
    box.querySelectorAll("[data-copy-text]").forEach((b) => b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(b.dataset.copyText); toast("Скопировано"); } catch { toast("Не удалось скопировать"); }
    }));
    $("#mcp-done").onclick = () => loadProfile();
    return;
  }
  box.innerHTML = `
    <b>Подключить к своей нейронке</b>
    <p class="muted small" style="margin:4px 0 10px">${m.connected
      ? `Ключ выдан. Запросов за последние сутки: ${m.calls_today}. Новый ключ заменит старый — коннектор придётся добавить заново.`
      : "Твой ChatGPT, Claude или Cursor сможет читать дневник: еду и КБЖУ, вес, шаги, тренировки, программу и замеры — и отвечать по твоим данным. Только чтение: записать или удалить он ничего не может. После ключа будет пошаговая инструкция для каждой нейронки."}</p>
    <button class="block" id="mcp-token">${m.connected ? "Выдать новый ключ" : "Получить ключ"}</button>
    ${m.connected ? '<button class="block danger" id="mcp-off" style="margin-top:8px">Отозвать ключ</button>' : ""}`;
  $("#mcp-token").onclick = async () => {
    try { renderMcp(m, (await api("/api/profile/mcp-token", { method: "POST" })).token); } catch (err) { toast(err.message); }
  };
  if (m.connected) $("#mcp-off").onclick = async () => {
    if (!confirm("Отозвать ключ? Подключённые нейронки перестанут видеть дневник.")) return;
    try { await api("/api/profile/mcp-token", { method: "DELETE" }); renderMcp({ connected: false, calls_today: 0 }); } catch (err) { toast(err.message); }
  };
}

// ---------- push reminders ----------

const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

function b64ToBytes(b64) {
  const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function deviceSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function enablePush() {
  const { public_key: key } = await api("/api/push/key");
  if (!key) throw new Error("Уведомления на сервере пока не настроены");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Уведомления запрещены — разреши их в настройках телефона");
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
  await api("/api/push/subscribe", { method: "POST", json: sub.toJSON() });
}

async function renderNotify(n, { autosave = true } = {}) {
  const box = $("#notify-card");
  if (!box) return;
  let device;
  if (!pushSupported()) {
    device = isIOS && !isStandalone()
      ? '<p class="small">Чтобы получать напоминания на iPhone, добавь приложение на экран «Домой»: «Поделиться» → «На экран «Домой»», и открой его оттуда.</p>'
      : '<p class="small muted">Этот браузер не поддерживает уведомления.</p>';
  } else {
    const sub = await deviceSubscription().catch(() => null);
    device = sub
      ? `<p class="small">Уведомления на этом устройстве включены.</p>
         <div class="row"><button class="grow" id="push-test">Проверить</button><button class="grow danger" id="push-off">Выключить</button></div>`
      : '<button class="primary block" id="push-on">Включить уведомления</button>';
  }
  const hours = [17, 18, 19, 20, 21, 22, 23].map((h) => `<option value="${h}" ${h === n.hour ? "selected" : ""}>${h}:00</option>`).join("");
  box.innerHTML = `
    <b>Напоминания и серии</b>
    <div style="margin:8px 0 4px">${device}</div>
    <form id="notify-form" class="toggles">
      <label class="check"><input type="checkbox" name="evening" ${n.evening ? "checked" : ""}> Напомнить вечером, если день пустой, в <select name="hour">${hours}</select></label>
      <label class="check"><input type="checkbox" name="weekly" ${n.weekly ? "checked" : ""}> Обзор недели по понедельникам</label>
      <label class="check"><input type="checkbox" name="monthly" ${n.monthly ? "checked" : ""}> Итоги месяца первого числа</label>
      <label class="check"><input type="checkbox" name="share_streak" ${n.share_streak ? "checked" : ""}> Участвовать в общих сериях <span class="muted small">— твою серию увидят те, кто тоже участвует</span></label>
    </form>`;
  $("#notify-form").onchange = async (e) => {
    if (!autosave) return;
    const f = e.currentTarget;
    try {
      const p = await api("/api/profile/notify", { method: "PUT", json: {
        evening: f.evening.checked, hour: +f.hour.value, weekly: f.weekly.checked, monthly: f.monthly.checked, share_streak: f.share_streak.checked } });
      toast("Сохранено");
      if (e.target.name === "share_streak") state.streaks = await api("/api/streaks").catch(() => null);
      n = p.notify;
    } catch (err) { toast(err.message); }
  };
  $("#push-on")?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    try { await enablePush(); toast("Уведомления включены"); } catch (err) { toast(err.message); }
    renderNotify(n, { autosave });
  });
  $("#push-test")?.addEventListener("click", async () => {
    try { await api("/api/push/test", { method: "POST" }); toast("Отправил — проверь уведомления"); } catch (err) { toast(err.message); }
  });
  $("#push-off")?.addEventListener("click", async () => {
    const sub = await deviceSubscription();
    if (sub) { await api("/api/push/unsubscribe", { method: "POST", json: { endpoint: sub.endpoint } }).catch(() => {}); await sub.unsubscribe(); }
    renderNotify(n, { autosave });
  });
}

async function renderAdmin() {
  const box = $("#admin");
  if (!box) return;
  try {
    const [u, inv] = await Promise.all([api("/api/admin/users"), api("/api/admin/invites")]);
    const free = inv.filter((i) => !i.used_by);
    box.innerHTML = `
      <b>Админка</b>
      <p class="small muted">За месяц: $${u.month_total.toFixed(2)} из $${u.monthly_limit.toFixed(2)}</p>
      <table><tr><th>Кто</th><th>Сегодня</th><th>Месяц</th><th>Лимит/день</th></tr>
        ${u.users.map((x) => `<tr><td>${esc(x.username)}</td><td>$${x.spent_today.toFixed(2)}</td><td>$${x.spent_month.toFixed(2)}</td>
          <td><input style="width:72px;padding:4px" type="number" step="0.05" value="${x.daily_limit}" data-limit="${x.id}"></td></tr>`).join("")}
      </table>
      <button class="block" id="new-invite" style="margin-top:12px">Создать приглашение</button>
      ${free.map((i) => `<div class="row" style="margin-top:6px"><input readonly value="${location.origin}/#invite=${esc(i.code)}"><button data-copy="${esc(i.code)}">Копировать</button></div>`).join("")}`;
    box.querySelectorAll("[data-limit]").forEach((el) => el.addEventListener("change", async () => {
      try { await api(`/api/admin/users/${el.dataset.limit}`, { method: "PATCH", json: { daily_limit_usd: el.value === "" ? null : +el.value } }); toast("Лимит обновлён"); }
      catch (err) { toast(err.message); }
    }));
    $("#new-invite").onclick = async () => { await api("/api/admin/invites", { method: "POST" }); renderAdmin(); };
    box.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
      const link = `${location.origin}/#invite=${b.dataset.copy}`;
      try { await navigator.clipboard.writeText(link); toast("Ссылка скопирована"); } catch { toast(link); }
    }));
  } catch (err) { box.innerHTML = `<div class="error">${esc(err.message)}</div>`; }
}

// ---------- workout: sets, a stopwatch, rest ----------
// The workout in progress lives on this device too (localStorage): the server's copy with the sets
// still in the offline queue on top, plus where the user is in the cycle. Every clock is computed
// from a stored moment (workout start, set start, end of rest), so a reload or a locked screen
// loses nothing. Sets are written by a key made here (PUT …/sets/<key>): a retry is harmless,
// so they go through the offline queue; starting, adding exercises and finishing need the network.

const MUSCLES = ["грудь", "спина", "ноги", "плечи", "руки", "кор", "всё тело", "кардио"];
const MEASURE_LABEL = { weight_reps: "Вес × повторы", reps: "Повторы", time: "Время", distance: "Кардио" };
const REST_CHOICES = [30, 45, 60, 90, 120, 180, 240];
const REST_STEP = 30;
const BEEP_LATE_MS = 30000; // coming back long after the rest ended: no stale beep

let wk = null;   // the workout in progress, as this device knows it
let wkUi = {};   // { active, setStart, setWe, entry: { we, started, finished }, restUntil, restTotal, restBeeped }
let wkPushed = false; // this page pushed #workout onto the history, so Back can pop it

const clock = (ms) => {
  const t = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(sec).padStart(2, "0")}`;
};
const dec = (n) => (n == null || n === "" ? "" : String(Math.round(n * 100) / 100).replace(".", ","));
const num = (v) => { const t = String(v ?? "").trim().replace(",", "."); return t ? Number(t) : null; };
const isoOf = (ms) => (ms ? new Date(ms).toISOString() : null);
const restLabel = (s) => (s < 60 ? `${s} сек` : s % 60 ? clock(s * 1000) : `${s / 60} мин`);
const setsWord = (n) => plural(n, "подход", "подхода", "подходов");

function wkSave() { store("workout", wk ? { data: wk, ui: wkUi } : null); }
function wkLoad() {
  if (!wk) { const s = readStored("workout", null); if (s?.data) { wk = s.data; wkUi = s.ui || {}; } }
  return wk;
}
function wkDrop() { wk = null; wkUi = {}; wkSave(); }

// The server's workout with this device's unsent set writes applied, like dayWithQueue.
function withQueuedSets(data) {
  const d = structuredClone(data);
  const prefix = `/api/workouts/${d.id}/sets/`;
  for (const e of readQueue()) {
    if (!e.path.startsWith(prefix)) continue;
    const key = e.path.slice(prefix.length);
    for (const x of d.exercises) x.sets = x.sets.filter((st) => st.client_key !== key);
    if (e.method === "PUT") d.exercises.find((x) => x.id === e.json.workout_exercise_id)?.sets.push({ ...e.json, client_key: key, queued: true });
  }
  for (const x of d.exercises) x.sets.sort((a, b) => a.set_no - b.set_no);
  return d;
}

function wkAdopt(data) {
  const same = wkLoad() && wk.id === data.id && wk.started_at === data.started_at;
  wk = withQueuedSets(data);
  if (!same) wkUi = {};
  wkSave();
}

// What the diary and the «+» sheet show as going on: today's day data, else this device's copy.
function currentWorkoutInfo() {
  const fromDay = state.dayData?.workouts?.find((w) => w.in_progress && w.started_at);
  if (fromDay) return fromDay;
  const local = wkLoad();
  return local?.in_progress ? local : null;
}
// A fresh day from the server without this device's workout on it: it was finished or deleted elsewhere.
function wkForgetIfGone(day) {
  const local = wkLoad();
  if (local && local.day === day.date && !day.workouts.some((w) => w.id === local.id && w.in_progress)) wkDrop();
}

const sinceHtml = (iso) => `<span data-from="${Date.parse(iso)}">${clock(Date.now() - Date.parse(iso))}</span>`;
function workoutBanner(w = currentWorkoutInfo()) {
  if (!w) return "";
  return `<button class="card wk-banner" data-act="wk-open">
    <span class="wk-banner-ico">${ICONS.dumbbell}</span>
    <span class="grow"><b>Идёт тренировка</b><span class="muted small">${esc(w.kind)} · ${sinceHtml(w.started_at)}</span></span>
    <span class="wk-banner-go">Продолжить</span>
  </button>`;
}
function workoutAddRow() {
  const w = currentWorkoutInfo();
  return `<button class="wk-add with-ico" id="wk-go">${ICONS.dumbbell}<span class="grow">${w ? `Продолжить тренировку · ${sinceHtml(w.started_at)}` : "Тренировка"}</span>${ICONS.right}</button>`;
}

// ---- clocks, sound, screen ----

let audioCtx = null;
function wakeAudio() { // a sound may only start after a tap: unlock it on every tap on the screen
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch { audioCtx = null; }
}
function beep() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  for (const [at, f] of [[0, 880], [0.22, 880], [0.44, 1320]]) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = f;
    o.connect(g).connect(audioCtx.destination);
    g.gain.setValueAtTime(0.0001, t + at);
    g.gain.exponentialRampToValueAtTime(0.35, t + at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.16);
    o.start(t + at);
    o.stop(t + at + 0.18);
  }
}

// The rest ring: the share of the rest still left, from its full length (kept with ±30 too).
const HERO_R = 80, HERO_C = 2 * Math.PI * HERO_R;
function restFrac(now = Date.now()) {
  const left = wkUi.restUntil - now;
  if (left <= 0) return 1; // over: the ring is full again, in the «go» colour
  const total = Math.max(left, wkUi.restTotal || left);
  return left / total;
}

function tickClocks() {
  const now = Date.now();
  for (const el of document.querySelectorAll("[data-from]")) {
    el.textContent = clock(now - Number(el.dataset.from));
    if (el.classList.contains("wkf-clock")) { el.classList.toggle("long", el.textContent.length === 5); el.classList.toggle("xlong", el.textContent.length > 5); }
  }
  if (!wk || !wkUi.restUntil) return;
  const left = wkUi.restUntil - now;
  const text = left > 0 ? clock(left + 999) : `+${clock(-left)}`;
  for (const el of document.querySelectorAll("[data-rest]")) { el.textContent = text; el.classList.toggle("long", text.length === 5); el.classList.toggle("xlong", text.length > 5); }
  const ring = $("[data-rest-ring]");
  if (ring) ring.style.strokeDashoffset = (HERO_C * (1 - restFrac(now))).toFixed(1);
  const cap = $("[data-rest-cap]");
  if (cap) cap.textContent = left > 0 ? "Отдых" : "Пора начинать";
  $("#wk-rest")?.classList.toggle("over", left <= 0);
  if (left <= 0 && !wkUi.restBeeped) {
    wkUi.restBeeped = true;
    wkSave();
    if (-left < BEEP_LATE_MS) { beep(); navigator.vibrate?.([200, 100, 200]); }
  }
}
setInterval(tickClocks, 1000);

let wakeLock = null;
async function holdWake() {
  if (state.view !== "workout" || document.visibilityState !== "visible" || wakeLock) return;
  try {
    wakeLock = (await navigator.wakeLock?.request("screen")) ?? null;
    wakeLock?.addEventListener("release", () => { wakeLock = null; });
  } catch { wakeLock = null; }
}
function releaseWake() { wakeLock?.release().catch(() => {}); wakeLock = null; }
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || state.view !== "workout") return;
  holdWake(); // the system drops the lock whenever the page hides
  tickClocks();
});

// ---- the screen ----

async function openWorkoutScreen(fresh = null) {
  if (location.hash !== "#workout") { history.pushState({ workout: true }, "", "#workout"); wkPushed = true; }
  stopVoice(true);
  setGym(true);
  tabbar.hidden = true;
  state.view = "workout";
  if (fresh) wkAdopt(fresh);
  else {
    const had = wkLoad();
    if (had) renderWorkout(); else app.innerHTML = skeleton("workout");
    try {
      const cur = await api("/api/workouts/current");
      if (!cur) { wkDrop(); toast("Тренировка уже завершена"); return wkExit(); }
      wkAdopt(cur);
    } catch (err) {
      if (err.status === 401) return renderAuth();
      if (err.status !== 0 || !had) { toast(err.status === 0 ? "Нет сети — открыть тренировку не вышло" : err.message); return wkExit(); }
    }
  }
  if (state.view !== "workout") return;
  renderWorkout();
  holdWake();
}

// What to show over the «Тренировки» tab once the workout screen is left (the summary after «Завершить»):
// leaving may go through popstate, which closes any open sheet.
let wkAfterExit = null;
function runAfterExit() { const f = wkAfterExit; wkAfterExit = null; f?.(); }

function wkExit() {
  releaseWake();
  if (wkPushed && history.state?.workout) { wkPushed = false; history.back(); return; } // popstate opens «Тренировки»
  history.replaceState(null, "", "#training");
  loadTraining();
  runAfterExit();
}
window.addEventListener("popstate", () => {
  if (state.view === "workout" && location.hash !== "#workout") {
    wkPushed = false;
    releaseWake();
    if (!sheet.hidden) closeSheet();
    loadTraining();
    runAfterExit();
  } else if (state.view !== "workout" && location.hash === "#workout" && state.me) {
    openWorkoutScreen();
  }
});

async function wkSync() {
  if (!wkLoad()) return;
  try {
    const data = await api(`/api/workouts/${wk.id}`);
    if (!data.in_progress) throw new ApiError(404, "");
    wkAdopt(data);
    if (state.view === "workout" && !wkUi.entry && sheet.hidden) renderWorkout();
  } catch (err) {
    if (err.status !== 404) return;
    wkDrop();
    if (state.view === "workout") { toast("Тренировка уже завершена или удалена"); wkExit(); }
  }
}

const wkBusyWe = () => (wkUi.setStart ? wkUi.setWe : wkUi.entry?.we) ?? null;
function wkActive() {
  const list = wk.exercises, busy = wkBusyWe();
  if (busy != null && list.some((x) => x.id === busy)) wkUi.active = busy;
  let a = list.find((x) => x.id === wkUi.active);
  if (!a) {
    a = list.find((x) => !x.skipped && x.sets.length < (x.target_sets || 1)) || list.find((x) => !x.skipped) || list[0];
    wkUi.active = a?.id;
  }
  return a;
}

function setText(m, st) {
  if (m === "weight_reps") return st.weight_kg != null ? `${dec(st.weight_kg)}×${st.reps ?? "–"}` : `${st.reps ?? "–"}`;
  if (m === "reps") return `${st.reps ?? "–"}`;
  if (m === "time") return clock((st.seconds || 0) * 1000);
  return [st.seconds != null && (st.seconds < 60 ? clock(st.seconds * 1000) : `${r0(st.seconds / 60)} мин`), st.distance_km != null && `${dec(st.distance_km)} км`].filter(Boolean).join(" · ") || "–";
}

function targetText(x) {
  const m = x.exercise.measure;
  const reps = x.reps_min != null && x.reps_max != null && x.reps_min !== x.reps_max ? `${x.reps_min}–${x.reps_max}` : x.reps_max ?? x.reps_min;
  if (m === "time") return [x.target_sets, x.target_seconds != null && clock(x.target_seconds * 1000)].filter(Boolean).join("×");
  if (m === "distance") return [x.target_distance_km != null && `${dec(x.target_distance_km)} км`, x.target_seconds != null && `${r0(x.target_seconds / 60)} мин`].filter(Boolean).join(" · ");
  const count = x.target_sets && reps != null ? `${x.target_sets}×${reps}` : x.target_sets ? `${x.target_sets} ${setsWord(x.target_sets)}` : reps != null ? `${reps} повт.` : "";
  return [count, m === "weight_reps" && x.target_weight_kg != null && `${dec(x.target_weight_kg)} кг`].filter(Boolean).join(" · ");
}

// The entry fields, shared by the panel after «Закончил» and the set editor sheet.
function entryFields(m, v) {
  const field = (f, label, value, step, mode = "numeric", extra = "") => `<div class="st-field"><span class="muted small">${label}</span>
    <div class="stepper"><button type="button" data-step="${-step}" aria-label="Меньше">${ICONS.minus}</button>
    <input data-f="${f}" inputmode="${mode}" value="${esc(value ?? "")}" autocomplete="off" aria-label="${label}" ${extra}>
    <button type="button" data-step="${step}" aria-label="Больше">${ICONS.plus}</button></div></div>`;
  if (m === "weight_reps") return field("reps", "Повторы", v.reps, 1) + field("weight", "Вес, кг", dec(v.weight_kg), 2.5, "decimal");
  if (m === "reps") return field("reps", "Повторы", v.reps, 1);
  if (m === "time") return field("sec", "Секунды", v.seconds, 5);
  // Minutes shown rounded; left as they are, the exact stopwatch seconds are kept.
  return field("min", "Минуты", v.seconds != null ? dec(v.seconds / 60) : "", 1, "decimal", v.seconds != null ? `data-exact="${r0(v.seconds)}"` : "")
    + field("km", "Км (необязательно)", dec(v.distance_km), 0.5, "decimal");
}

function readEntry(root, m) {
  const input = (f) => root.querySelector(`[data-f="${f}"]`);
  const bad = (msg) => { toast(msg); return null; };
  const out = { weight_kg: null, reps: null, seconds: null, distance_km: null };
  if (m === "weight_reps" || m === "reps") {
    out.reps = num(input("reps").value);
    if (!(Number.isInteger(out.reps) && out.reps >= 1 && out.reps <= 1000)) return bad("Повторы: целое число от 1 до 1000");
    if (m === "weight_reps") {
      out.weight_kg = num(input("weight").value);
      if (out.weight_kg != null && !(out.weight_kg >= 0 && out.weight_kg <= 1000)) return bad("Вес: от 0 до 1000 кг");
    }
  } else if (m === "time") {
    out.seconds = num(input("sec").value);
    if (!(out.seconds >= 1 && out.seconds <= 86400)) return bad("Укажи секунды");
    out.seconds = Math.round(out.seconds);
  } else {
    const mi = input("min"), min = num(mi.value);
    out.seconds = mi.dataset.exact && mi.value === mi.defaultValue ? Number(mi.dataset.exact) : min == null ? null : Math.round(min * 60);
    out.distance_km = num(input("km").value);
    if (out.seconds != null && !(out.seconds >= 0 && out.seconds <= 86400)) return bad("Время: до 24 часов");
    if (out.distance_km != null && !(out.distance_km >= 0 && out.distance_km <= 1000)) return bad("Расстояние: до 1000 км");
    if (!out.seconds && !out.distance_km) return bad("Укажи время или расстояние");
  }
  return out;
}

document.addEventListener("click", (e) => {
  const b = e.target.closest(".stepper [data-step]");
  if (!b) return;
  const input = b.closest(".stepper").querySelector("input");
  const v = num(input.value);
  const next = Math.max(0, Math.round(((Number.isFinite(v) ? v : 0) + Number(b.dataset.step)) * 100) / 100);
  input.value = input.inputMode === "decimal" ? dec(next) : String(next);
});

// What the entry panel starts from: the same set last time, else this time's previous set, else the target.
function entryDefaults(x, entry) {
  const own = x.sets.at(-1), prev = x.previous || [], same = prev[x.sets.length] || null;
  const run = entry.started && entry.finished ? Math.round((entry.finished - entry.started) / 1000) : null;
  return {
    reps: same?.reps ?? own?.reps ?? x.reps_max ?? x.reps_min ?? "",
    weight_kg: own?.weight_kg ?? x.target_weight_kg ?? same?.weight_kg ?? prev.at(-1)?.weight_kg ?? null,
    seconds: run ?? (x.exercise.measure === "time" ? own?.seconds ?? x.target_seconds ?? same?.seconds : null) ?? null,
    distance_km: null,
  };
}

// Questions to the coach between sets, one tap each: [chip, the message, the only measure it suits].
const WK_ASKS = [
  ["Какой вес?", (n) => `Какой вес взять сейчас в упражнении «${n}»?`, "weight_reps"],
  ["Чем заменить?", (n) => `Чем заменить упражнение «${n}» в этой тренировке?`],
  ["Отдых?", (n) => `Сколько отдыхать между подходами в упражнении «${n}»?`],
];

// ---- one exercise on the whole screen: big numbers, big buttons, nothing to aim at with shaking hands ----

const setsDone = (x) => x.target_sets && x.sets.length >= x.target_sets;
// Every exercise not skipped has its target sets: «Всё выполнено» instead of another rest.
const wkAllDone = () => wk.exercises.some((x) => !x.skipped) && wk.exercises.every((x) => x.skipped || setsDone(x));
const repsRange = (x) => (x.reps_min != null && x.reps_max != null && x.reps_min !== x.reps_max ? `${x.reps_min}–${x.reps_max}` : x.reps_max ?? x.reps_min);

// A set still to do, read from the exercise's target: «60 кг × 8–12».
function targetRowText(x) {
  const m = x.exercise.measure, reps = repsRange(x);
  if (m === "weight_reps") return [x.target_weight_kg != null && `${dec(x.target_weight_kg)} кг`, reps != null && (x.target_weight_kg != null ? `× ${reps}` : `${reps} повт.`)].filter(Boolean).join(" ");
  if (m === "reps") return reps != null ? `${reps} повт.` : "";
  if (m === "time") return x.target_seconds != null ? clock(x.target_seconds * 1000) : "";
  return targetText(x);
}

// «Подход 2 из 4», or «Подход 5» past the target or without one.
const setOf = (x, k) => (x.target_sets && k <= x.target_sets ? `Подход <b>${k}</b> из ${x.target_sets}` : `Подход <b>${k}</b>`);

// The target as big numbers: [[value, unit], …], joined by «×».
function goalParts(x) {
  const m = x.exercise.measure, reps = repsRange(x);
  if (m === "weight_reps") return [x.target_weight_kg != null && [dec(x.target_weight_kg), "кг"], reps != null && [String(reps), "повторов"]].filter(Boolean);
  if (m === "reps") return reps != null ? [[String(reps), "повторов"]] : [];
  if (m === "time") return x.target_seconds != null ? [[clock(x.target_seconds * 1000), "время"]] : [];
  return [x.target_distance_km != null && [dec(x.target_distance_km), "км"], x.target_seconds != null && [r0(x.target_seconds / 60), "мин"]].filter(Boolean);
}
function goalHtml(x) {
  const parts = goalParts(x);
  if (!parts.length) return "";
  const long = parts.map((p) => p[0]).join("").length > 5;
  return `<div class="wkf-goal">${parts.map(([v, u]) => `<div><span class="wkf-num ${long ? "long" : ""}">${esc(v)}</span><span class="wkf-unit">${u}</span></div>`)
    .join('<span class="wkf-x">×</span>')}</div>`;
}

// The sets as tiles: the done ones open the editor, the ones left are numbers.
function setTilesHtml(x, nowCap) {
  const m = x.exercise.measure, n = x.sets.length;
  const todo = !x.skipped && x.target_sets > n ? x.target_sets - n : 0;
  const tiles = x.sets.map((st, i) => {
    const t = setText(m, st);
    return `<button class="wkf-set ${st.queued ? "queued" : ""}" data-act="wk-set" data-key="${esc(st.client_key)}" aria-label="Подход ${i + 1}: ${esc(t)}">
      <small>${st.queued ? "ждёт сети" : i + 1}</small><b class="${t.length > 5 ? "long" : ""}">${esc(t)}</b></button>`;
  });
  for (let i = 0; i < todo; i++) {
    tiles.push(i === 0 && nowCap ? `<div class="wkf-set now"><small>${nowCap}</small><b>${n + 1}</b></div>` : `<div class="wkf-set todo"><b>${n + i + 1}</b></div>`);
  }
  return tiles.length ? `<div class="wkf-sets">${tiles.join("")}</div>` : "";
}

const ringSvg = (attrs = "") => `<svg class="wk-ring" viewBox="0 0 180 180" aria-hidden="true">
  <circle class="track" cx="90" cy="90" r="${HERO_R}"/>
  <circle class="val" cx="90" cy="90" r="${HERO_R}" stroke-dasharray="${HERO_C.toFixed(1)}" transform="rotate(-90 90 90)" ${attrs}/></svg>`;

// What the screen shows for the exercise on it, in order: the set going on, its entry, the rest, the end, the target.
function wkMode(x) {
  if (!x) return "empty";
  if (x.skipped) return "skipped";
  if (wkUi.setStart && wkUi.setWe === x.id) return "run";
  if (wkUi.entry?.we === x.id) return "entry";
  if (wkUi.restUntil) return "rest";
  if (wkAllDone()) return "done";
  return "ready";
}

function wkCardHtml(x, mode) {
  if (mode === "empty") {
    return `<div class="wkf-card"><div class="wkf-big-ico quiet">${ICONS.dumbbell}</div><div class="wkf-h">Пока без упражнений</div>
      <p class="wkf-p">Добавь первое — и начинай подход.</p></div>`;
  }
  const n = x.sets.length;
  if (mode === "skipped") {
    return `<div class="wkf-card"><div class="wkf-big-ico quiet">${ICONS.close}</div><div class="wkf-h">Упражнение пропущено</div>
      <p class="wkf-p">${esc([targetText(x), n ? `${n} ${setsWord(n)}` : "подходов нет"].filter(Boolean).join(" · "))}</p></div>`;
  }
  if (mode === "run") {
    const aim = targetRowText(x);
    return `<div class="wkf-card run"><div class="wkf-cap wkf-live">${setOf(x, n + 1)}</div>
      <b class="wkf-clock" data-from="${wkUi.setStart}">${clock(Date.now() - wkUi.setStart)}</b>
      ${aim ? `<div class="wkf-aim"><span>цель</span> ${esc(aim)}</div>` : ""}</div>`;
  }
  if (mode === "entry") {
    const ent = wkUi.entry, took = ent.started && ent.finished ? ` · длился ${clock(ent.finished - ent.started)}` : "";
    return `<div class="wkf-card entry"><div class="wkf-cap">${setOf(x, n + 1)}${took}</div>
      <div class="wk-entry wkf-entry">${entryFields(x.exercise.measure, entryDefaults(x, ent))}</div></div>`;
  }
  if (mode === "rest") {
    const over = wkUi.restUntil <= Date.now(), aim = targetRowText(x);
    const next = x.exercise.measure === "distance" ? "" : `<div class="wkf-next"><span>Дальше:</span> <b>${setOf(x, n + 1).replace(/<\/?b>/g, "").toLowerCase()}</b>${aim ? ` · ${esc(aim)}` : ""}</div>`;
    return `<div class="wkf-card wk-rest ${over ? "over" : ""}" id="wk-rest">
      <div class="wk-dial">${ringSvg(`data-rest-ring style="stroke-dashoffset:${(HERO_C * (1 - restFrac())).toFixed(1)}"`)}
        <div class="wk-dial-in"><span class="wk-dial-cap" data-rest-cap>${over ? "Пора начинать" : "Отдых"}</span><b class="wk-dial-time" data-rest></b></div></div>
      <div class="wk-rest-btns"><button data-act="wk-rest-minus" aria-label="Отдых на ${REST_STEP} секунд меньше">−${REST_STEP}</button>
        <button data-act="wk-rest-plus" aria-label="Отдых на ${REST_STEP} секунд больше">+${REST_STEP}</button><button data-act="wk-rest-skip">Пропустить</button></div>
      ${next}</div>`;
  }
  if (mode === "done") {
    const all = wk.exercises.flatMap((o) => o.sets.map((st) => ({ ...st, m: o.exercise.measure })));
    const tonnage = all.reduce((a, st) => a + (st.m === "weight_reps" ? (st.weight_kg || 0) * (st.reps || 0) : 0), 0);
    const ex = wk.exercises.filter((o) => o.sets.length).length;
    const third = tonnage ? [fmtInt(tonnage), "кг тоннаж"] : [ex, plural(ex, "упражнение", "упражнения", "упражнений")];
    return `<div class="wkf-card"><div class="wkf-big-ico">${ICONS.check}</div><div class="wkf-h">Всё выполнено</div>
      <div class="wkf-tiles"><div><b>${sinceHtml(wk.started_at)}</b><span>время</span></div><div><b>${all.length}</b><span>${setsWord(all.length)}</span></div>
        <div><b>${third[0]}</b><span>${third[1]}</span></div></div></div>`;
  }
  const prev = x.previous?.length ? x.previous.map((st) => setText(x.exercise.measure, st)).join(" · ") : "";
  const goal = goalHtml(x);
  return `<div class="wkf-card"><div class="wkf-cap">${setsDone(x) ? `Цель выполнена · подход <b>${n + 1}</b>` : setOf(x, n + 1)}</div>
    ${goal || (prev ? "" : `<p class="wkf-p">${esc(x.exercise.muscle)}</p>`)}
    ${x.progress ? `<span class="wkf-up">↑ +${dec(x.progress.step)} кг к прошлому разу</span>` : ""}
    ${prev ? `<div class="wkf-prev"><span>В прошлый раз${x.previous_date ? ` · ${shortDate(x.previous_date)}` : ""}</span><b>${esc(prev)}</b></div>` : ""}
    ${x.note ? `<div class="wkf-note">${esc(x.note)}</div>` : ""}</div>`;
}

// The one thing to do now, under the thumb; the second one quieter above it.
function wkBarHtml(x, mode) {
  const go = (act, text) => `<button class="wkf-go" data-act="${act}">${text}</button>`;
  const second = (act, text, ico = "") => `<button class="wkf-2nd" data-act="${act}">${ico}${text}</button>`;
  // «Завершить» is always one tap away, except mid-set: the workout can end before every exercise is done.
  const finish = second("wk-finish", "Завершить", ICONS.flag);
  const pair = (a, b) => `<div class="wkf-pair">${a}${b}</div>`;
  let html;
  if (mode === "empty") html = second("wk-coach", "Спросить коуча", ICONS.chat) + go("wk-add-ex", "Добавить упражнение");
  else if (mode === "skipped") html = finish + go("wk-unskip", "Вернуть упражнение");
  else if (mode === "run") html = go("wk-end", "Закончил");
  else if (mode === "entry") html = second("wk-entry-cancel", "Отмена") + go("wk-entry-save", "Записать");
  else if (mode === "done") html = second("wk-start", "Ещё подход", ICONS.plus) + go("wk-finish", "Завершить тренировку");
  else {
    const m = x.exercise.measure, n = x.sets.length;
    const start = m === "distance" ? "Начать" : n ? `Начать подход ${n + 1}` : "Начать подход";
    html = (mode === "rest" ? finish : pair(second("wk-manual", '<span class="wkf-long">Записать вручную</span><span class="wkf-short">Вручную</span>', ICONS.pencil), finish)) + go("wk-start", start);
  }
  return `<div class="wkf-bar">${html}</div>`;
}

// One segment per exercise in the header: filled — done, outlined with a share — the one on screen, dashed — skipped.
function wkSegsHtml(active) {
  return `<span class="wkf-segs">${wk.exercises.map((x) => {
    if (x.skipped) return '<i class="skip"></i>';
    if (setsDone(x)) return '<i class="done"></i>';
    const share = x.target_sets ? Math.min(100, Math.round((x.sets.length / x.target_sets) * 100)) : x.sets.length ? 100 : 0;
    return `<i class="${x === active ? "cur" : ""}" style="--p:${share}%"></i>`;
  }).join("")}</span>`;
}

function renderWorkout() {
  if (state.view !== "workout" || !wkLoad()) return;
  const x = wkActive(), mode = wkMode(x), list = wk.exercises, i = x ? list.indexOf(x) : -1;
  const locked = mode === "run" || mode === "entry";
  const done = wkUi.justDone != null && wkUi.justDone !== x?.id ? list.find((o) => o.id === wkUi.justDone) : null;
  const nowCap = { run: "идёт", entry: "пишем", rest: "дальше", ready: "сейчас" }[mode] || "";
  app.innerHTML = `<div class="wkf ${x?.skipped ? "skipped" : ""} is-${mode}" ${x ? `data-wkx="${x.id}"` : ""}>
    <div id="net-slot">${netBannerHtml()}</div>
    <div class="wkf-top">
      <button class="wkf-ib wkf-down" data-act="wk-back" aria-label="Свернуть тренировку">${ICONS.left}</button>
      <button class="wkf-ov" data-act="wk-overview" aria-label="Обзор тренировки">
        <span class="wkf-ov-row"><b>${esc(wk.kind)}</b><span class="wkf-ov-time">${sinceHtml(wk.started_at)}</span></span>${list.length ? wkSegsHtml(x) : ""}</button>
      <button class="wkf-ib" data-act="wk-more" aria-label="Ещё: техника, отдых, коуч" ${x ? "" : "hidden"}>${ICONS.more}</button>
    </div>
    ${x ? `<div class="wkf-title">
      <button class="wkf-ib" data-act="wk-prev" aria-label="Предыдущее упражнение" ${i > 0 && !locked ? "" : "disabled"}>${ICONS.left}</button>
      <div><div class="wkf-at">Упражнение ${i + 1} из ${list.length}</div><h2 class="wkf-name">${esc(x.exercise.name)}</h2></div>
      <button class="wkf-ib" data-act="wk-next" aria-label="Следующее упражнение" ${i < list.length - 1 && !locked ? "" : "disabled"}>${ICONS.right}</button>
    </div>` : ""}
    <div class="wkf-main">
      ${done ? `<div class="wkf-done">${ICONS.check}<span>${esc(done.exercise.name)} — ${done.sets.length} из ${done.target_sets || done.sets.length}</span></div>` : ""}
      ${wkCardHtml(x, mode)}
      ${x && mode !== "skipped" ? setTilesHtml(x, nowCap) : ""}
    </div>
    ${wkBarHtml(x, mode)}
  </div>`;
  wkTyping();
  tickClocks();
}

// While a number is typed the rest of the screen steps aside: the keyboard would cover the fields.
const wkTyping = () => document.documentElement.classList.toggle("wk-typing", !!document.activeElement?.closest?.(".wkf .wk-entry"));
app.addEventListener("focusin", wkTyping);
app.addEventListener("focusout", () => setTimeout(wkTyping, 0));
app.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches(".wkf .wk-entry input")) { e.preventDefault(); e.target.blur(); }
});

// The whole workout in a sheet: where it stands, a tap goes to an exercise.
function openWorkoutOverview() {
  const active = wkActive(), list = wk.exercises.filter((x) => !x.skipped);
  const done = list.reduce((a, x) => a + x.sets.length, 0);
  const total = list.reduce((a, x) => a + Math.max(x.target_sets || 0, x.sets.length), 0);
  const row = (x, i) => {
    const n = x.sets.length, met = !x.skipped && setsDone(x);
    const meta = x.skipped ? "пропущено" : n ? x.sets.map((st) => setText(x.exercise.measure, st)).join(" · ") : targetText(x) || x.exercise.muscle;
    const cnt = x.skipped ? "" : x.target_sets ? `<span class="ov-cnt">${n}/${x.target_sets}</span>` : n ? `<span class="ov-cnt">${n}</span>` : "";
    return `<button class="ov-row ${x === active ? "on" : ""} ${met ? "done" : ""} ${x.skipped ? "skipped" : ""}" data-act="wk-pick" data-wkx="${x.id}">
      <span class="ov-n">${met ? ICONS.check : i + 1}</span><span class="ov-t"><span class="ov-name">${esc(x.exercise.name)}</span><span class="ov-meta">${esc(meta)}</span></span>${cnt}</button>`;
  };
  openSheet(`
    <div class="sh-head"><h2>${esc(wk.kind)}</h2><button class="wkf-ib" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="sh-stat"><span>${sinceHtml(wk.started_at)}</span><span><b>${done}</b>${total ? ` из ${total}` : ""} ${setsWord(total || done)}</span></div>
    <div class="sh-bar"><i style="width:${total ? Math.min(100, Math.round((done / total) * 100)) : 0}%"></i></div>
    ${wk.exercises.map(row).join("")}
    <button class="sh-btn" data-act="wk-add-ex">${ICONS.plus}Добавить упражнение</button>
    <button class="sh-btn" data-act="wk-coach">${ICONS.chat}Спросить коуча по тренировке</button>
    <button class="sh-btn strong" data-act="wk-finish">Завершить тренировку</button>`);
}

// A set on the screen at once, to the server when it can (the queue keeps the order).
function wkPutSet(st) {
  const set = { ...st };
  delete set.queued;
  for (const x of wk.exercises) x.sets = x.sets.filter((o) => o.client_key !== set.client_key);
  const x = wk.exercises.find((o) => o.id === set.workout_exercise_id);
  if (!x) return;
  x.sets.push(set);
  x.sets.sort((a, b) => a.set_no - b.set_no);
  wkSave();
  const json = { ...set };
  delete json.client_key;
  quickWrite(`/api/workouts/${wk.id}/sets/${set.client_key}`, { method: "PUT", json, label: "подход", inOrder: true, quiet: true })
    .then(() => updateNetBanner()).catch((err) => toast(err.message));
}
function wkDeleteSet(key) {
  for (const x of wk.exercises) x.sets = x.sets.filter((o) => o.client_key !== key);
  wkSave();
  quickWrite(`/api/workouts/${wk.id}/sets/${key}`, { method: "DELETE", label: "удаление подхода", inOrder: true, quiet: true })
    .catch((err) => toast(err.message));
}

function saveEntry(x) {
  const vals = readEntry(app.querySelector(".wk-entry"), x.exercise.measure);
  if (!vals) return;
  const ent = wkUi.entry;
  wkPutSet({ client_key: newKey(), workout_exercise_id: x.id, set_no: Math.max(0, ...x.sets.map((st) => st.set_no)) + 1, ...vals,
    started_at: isoOf(ent.started), finished_at: isoOf(ent.finished) });
  wkUi.entry = null;
  wkUi.justDone = null;
  if (x.exercise.measure !== "distance" && x.rest_s > 0 && !wkAllDone()) { // the last set: «Всё выполнено», no rest
    Object.assign(wkUi, { restUntil: Date.now() + x.rest_s * 1000, restTotal: x.rest_s * 1000, restBeeped: false });
  }
  if (x.target_sets && x.sets.length >= x.target_sets) {
    const next = wk.exercises.find((o) => o !== x && !o.skipped && o.sets.length < (o.target_sets || 1));
    if (next) { wkUi.active = next.id; wkUi.justDone = x.id; } // the next screen says this one is done
  }
  wkSave();
  renderWorkout();
}

// Changes to the exercise list go to the server first: they need the network.
async function wkChange(path, method, json, okText = "") {
  try {
    wkAdopt(await api(path, { method, json }));
    if (okText) toast(okText);
    return true;
  } catch (err) {
    toast(err.status === 0 ? "Нужна сеть — подходы при этом можно записывать и без неё" : err.message);
    return false;
  }
}

app.addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "wk-open") return openWorkoutScreen();
  const log = e.target.closest("[data-workout-open]");
  if (log && !e.target.closest("[data-workout-del]")) return openWorkoutLog(Number(log.dataset.workoutOpen));
  wkAct(e, act);
});
// The overview and «Ещё» sheets carry the same wk-* actions as the screen.
sheetBody.addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act?.startsWith("wk-")) wkAct(e, act);
});

// Another exercise on the screen: not while a set goes on or waits to be written.
function wkGoTo(x) {
  const busy = wkBusyWe();
  if (busy != null && busy !== x.id) return toast("Сначала закончи подход");
  Object.assign(wkUi, { active: x.id, justDone: null });
  wkSave();
  if (!sheet.hidden) closeSheet();
  renderWorkout();
}

function wkAct(e, act) {
  if (state.view !== "workout" || !act?.startsWith("wk-") || !wk) return;
  wakeAudio();
  const card = e.target.closest("[data-wkx]");
  const x = card && wk.exercises.find((o) => o.id === Number(card.dataset.wkx));
  if (act === "wk-back") return wkExit();
  if (act === "wk-overview") return openWorkoutOverview();
  if (act === "wk-finish") return openWorkoutFinish();
  if (act === "wk-coach") return openCoachWith("", false);
  if (act === "wk-ask") {
    const q = e.target.closest("[data-act]").dataset;
    return openCoachWith(WK_ASKS[Number(q.q)][1](q.name), true);
  }
  if (act === "wk-add-ex") return openExercisePicker();
  if (act === "wk-rest-plus" || act === "wk-rest-minus") {
    const now = Date.now(), step = REST_STEP * 1000, total = wkUi.restTotal || Math.max(0, wkUi.restUntil - now);
    if (act === "wk-rest-plus" && wkUi.restUntil <= now) Object.assign(wkUi, { restUntil: now + step, restTotal: step }); // over: a fresh 30 s
    else if (act === "wk-rest-plus") Object.assign(wkUi, { restUntil: wkUi.restUntil + step, restTotal: total + step });
    else Object.assign(wkUi, { restUntil: wkUi.restUntil - step, restTotal: Math.max(step, total - step) });
    if (wkUi.restUntil > now) wkUi.restBeeped = false;
    wkSave();
    return tickClocks();
  }
  if (act === "wk-rest-skip") { Object.assign(wkUi, { restUntil: null, restTotal: null, justDone: null }); wkSave(); return renderWorkout(); }
  if (!x) return;
  if (act === "wk-more") return openExerciseMenu(x);
  if (act === "wk-pick") return wkGoTo(x);
  if (act === "wk-prev" || act === "wk-next") {
    const to = wk.exercises[wk.exercises.indexOf(x) + (act === "wk-next" ? 1 : -1)];
    return to && wkGoTo(to);
  }
  if (act === "wk-unskip") return wkChange(`/api/workouts/${wk.id}/exercises/${x.id}`, "PUT", { skipped: false }).then(renderWorkout);
  if (act === "wk-start") {
    Object.assign(wkUi, { setStart: Date.now(), setWe: x.id, entry: null, restUntil: null, restTotal: null, justDone: null }); // a new set ends the rest
  } else if (act === "wk-end") {
    wkUi.entry = { we: x.id, started: wkUi.setStart, finished: Date.now() };
    wkUi.setStart = null;
  } else if (act === "wk-manual") {
    wkUi.entry = { we: x.id, started: null, finished: null };
  } else if (act === "wk-entry-cancel") {
    wkUi.entry = null;
  } else if (act === "wk-entry-save") {
    return saveEntry(x);
  } else if (act === "wk-set") {
    const st = x.sets.find((o) => o.client_key === e.target.closest("[data-key]").dataset.key);
    return st && openSetEditor(wk, x, st);
  } else return;
  wkSave();
  renderWorkout();
}

// ---- sheets: add an exercise, exercise menu, a set, finish, the log ----

async function startWorkout(json, btn) {
  btn.disabled = true;
  try {
    const w = await api("/api/workouts", { method: "POST", json });
    closeSheet();
    if (w.resumed) toast("Тренировка уже идёт — продолжаем её");
    await openWorkoutScreen(w);
    if (!w.exercises.length) openExercisePicker();
  } catch (err) {
    btn.disabled = false;
    toast(err.status === 0 ? "Чтобы начать тренировку, нужна сеть" : err.message);
  }
}

// «↑ +2,5 кг» on the workout screen and in the program card (gym.js).
const upMark = (step, tail = "") => `<span class="wk-up">↑ +${dec(step)} кг${tail}</span>`;

// To the coach from a sheet or the «Тренировки» tab: a question sent at once (a new program, a workout review), or text left to finish typing.
async function openCoachWith(text, send, topic = null) {
  closeSheet();
  if (state.view !== "coach") state.coachBack = state.view === "workout" ? "workout" : null; // where «назад» leads from the mode's coach
  await loadCoach(["training", "workout"].includes(state.view) || (state.view === "coach" && !!state.coachGym));
  if (state.view !== "coach") return;
  coachTopic = topic; // after loadCoach, which drops a topic left from an earlier visit
  if (send) return sendCoach(text);
  const ta = $("#coach-text");
  if (!ta || ta.disabled) return;
  ta.value = text;
  ta.oninput?.();
  ta.focus();
  ta.setSelectionRange(text.length, text.length);
}

let exResults = [], exTimer = null, exQuery = "";
function openExercisePicker() {
  openSheet(`
    <div class="row between"><h2>Упражнение</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <span class="search-field">${ICONS.search}<input id="ex-q" type="search" placeholder="Найти упражнение" aria-label="Найти упражнение" autocomplete="off" enterkeyhint="search"></span>
    <div id="ex-results" class="ex-results"><div class="skeleton"></div><div class="skeleton"></div></div>`);
  searchExercises("");
}
function searchExercises(q) {
  clearTimeout(exTimer);
  exQuery = q;
  exTimer = setTimeout(async () => {
    try {
      const found = await api(`/api/exercises?q=${encodeURIComponent(q)}`);
      if (exQuery !== q) return;
      exResults = found;
    } catch (err) {
      const box = $("#ex-results");
      if (box) box.innerHTML = `<p class="muted small">${esc(err.status === 0 ? "Нет сети — добавить упражнение можно, когда появится связь" : err.message)}</p>`;
      return;
    }
    renderExercises(q);
  }, q ? 250 : 0);
}
function renderExercises(q) {
  const box = $("#ex-results");
  if (!box) return;
  const row = (e) => `<button class="ex-row" data-ex-pick="${e.id}"><b>${esc(e.name)}</b>
    <span class="small muted">${esc(e.muscle)} · ${esc(e.equipment)}${e.own ? " · моё" : ""}</span></button>`;
  let html;
  if (q) html = exResults.map(row).join("") || '<p class="muted small">Такого в списке нет</p>';
  else {
    const recent = exResults.filter((e) => e.recent);
    html = (recent.length ? `<h3 class="sub">Недавние</h3>${recent.slice(0, 8).map(row).join("")}` : "")
      + MUSCLES.map((m) => { const list = exResults.filter((e) => e.muscle === m); return list.length ? `<h3 class="sub">${m}</h3>${list.map(row).join("")}` : ""; }).join("");
  }
  const key = q.trim().toLowerCase();
  if (key && !exResults.some((e) => e.name.toLowerCase() === key)) {
    html += `<button class="ghost-line block with-ico ex-new-btn" data-ex-new>${ICONS.plus}<span>Создать «${esc(q.trim())}»</span></button>`;
  }
  box.innerHTML = html;
}
function exCreateForm(name, attr = "data-ex-create") {
  return `<div class="card ex-new" data-name="${esc(name)}"><b>${esc(name)}</b>
    <label>Как считать</label>
    <div class="seg seg4">${Object.entries(MEASURE_LABEL).map(([k, l], i) => `<button type="button" data-measure="${k}" class="${i ? "" : "on"}">${l}</button>`).join("")}</div>
    <label>Группа мышц</label>
    <select id="ex-muscle">${MUSCLES.map((m) => `<option>${m}</option>`).join("")}</select>
    <button class="primary block" ${attr} style="margin-top:14px">Создать и добавить</button></div>`;
}
async function addExerciseToWorkout(id, btn) {
  if (btn) btn.disabled = true;
  if (!(await wkChange(`/api/workouts/${wk.id}/exercises`, "POST", { exercise_id: id }))) { if (btn) btn.disabled = false; return; }
  if (wkBusyWe() == null) wkUi.active = wk.exercises.at(-1).id;
  wkSave();
  closeSheet();
  renderWorkout();
}

let menuWe = null;
function openExerciseMenu(x) {
  menuWe = x;
  const m = x.exercise.measure;
  openSheet(`
    <div class="sh-head"><h2>${esc(x.exercise.name)}</h2><button class="wkf-ib" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="sh-grid c2"><button data-ex-card="${x.exercise.id}" data-ex-name="${esc(x.exercise.name)}" data-ex-measure="${m}">${ICONS.bulb}Техника и рекорды</button>
      <button data-we-history>${ICONS.chart}История</button></div>
    <div class="sh-label"><span>Отдых</span><b>${restLabel(x.rest_s)}</b></div>
    <div class="sh-grid c4">${REST_CHOICES.map((sec) => `<button data-rest-set="${sec}" class="${x.rest_s === sec ? "on" : ""}">${restLabel(sec)}</button>`).join("")}</div>
    ${x.skipped ? "" : `<div class="sh-label"><span>Спросить коуча</span></div>
    <div class="sh-grid c2 tall">${WK_ASKS.filter((q) => !q[2] || q[2] === m).map((q) =>
      `<button data-act="wk-ask" data-q="${WK_ASKS.indexOf(q)}" data-name="${esc(x.exercise.name)}">${q[0]}</button>`).join("")}
      <button data-act="wk-coach">${ICONS.chat}Свой вопрос</button></div>`}
    <div class="sh-gap"></div>
    <button class="sh-btn" data-we-skip>${x.skipped ? "Вернуть упражнение" : "Пропустить упражнение"}</button>
    <button class="sh-btn danger" data-we-del>${ICONS.trash}Убрать из тренировки</button>`);
}

// One set, from the workout screen or from a finished workout's log.
let setEdit = null; // { w, x, st }
function openSetEditor(w, x, st) {
  setEdit = { w, x, st };
  openSheet(`
    <div class="row between"><h2>${esc(x.exercise.name)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small">Подход ${x.sets.indexOf(st) + 1}</p>
    <div class="wk-entry wkf-entry">${entryFields(x.exercise.measure, st)}</div>
    <button class="primary block" data-set-save>Сохранить</button>
    <button class="block danger with-ico wk-sheet-btn" data-set-del>${ICONS.trash}Удалить подход</button>`);
}
async function saveSetEdit(remove) {
  const { w, x, st } = setEdit;
  const vals = remove ? null : readEntry(sheetBody.querySelector(".wk-entry"), x.exercise.measure);
  if (!remove && !vals) return;
  if (remove && !confirm("Удалить этот подход?")) return;
  if (wk && w.id === wk.id && wk.in_progress) { // the live workout: works offline
    if (remove) wkDeleteSet(st.client_key); else wkPutSet({ ...st, ...vals });
    closeSheet();
    return renderWorkout();
  }
  try {
    const path = `/api/workouts/${w.id}/sets/${st.client_key}`;
    if (remove) await api(path, { method: "DELETE" });
    else await api(path, { method: "PUT", json: { ...st, ...vals } }); // extra keys are ignored by the server
    openWorkoutLog(w.id);
    if (state.view === "day") loadDay();
    else if (state.view === "training") loadTraining();
  } catch (err) { toast(err.status === 0 ? "Нет сети — поправить можно, когда появится связь" : err.message); }
}

function openWorkoutFinish() {
  const sets = wk.exercises.flatMap((x) => x.sets.map((st) => ({ ...st, m: x.exercise.measure })));
  const done = wk.exercises.filter((x) => x.sets.length).length;
  const tonnage = sets.reduce((a, st) => a + (st.m === "weight_reps" ? (st.weight_kg || 0) * (st.reps || 0) : 0), 0);
  const tileHtml = (value, caption) => `<div class="tile"><b>${value}</b><span class="muted small">${caption}</span></div>`;
  openSheet(`
    <div class="row between"><h2>Завершить тренировку?</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    ${sets.length ? `<div class="tiles">${tileHtml(sinceHtml(wk.started_at), "длительность")}${tileHtml(done, plural(done, "упражнение", "упражнения", "упражнений"))}${tileHtml(sets.length, setsWord(sets.length))}</div>
      ${tonnage ? `<p>Тоннаж: <b>${fmtInt(tonnage)} кг</b></p>` : ""}
      <label for="wk-kcal">Калории за тренировку, если знаешь</label>
      <input id="wk-kcal" inputmode="numeric" placeholder="например, 300 — с часов" autocomplete="off">
      <p class="muted small" style="margin:4px 0 0">Если носишь часы — оставь пустым, подтянутся сами или пришли скриншот коучу.</p>`
    : '<p class="muted">Подходов нет — тренировка не сохранится.</p>'}
    <button class="primary block" data-wk-finish style="margin-top:14px">Завершить</button>
    <button class="ghost-line block" data-close>Продолжить тренировку</button>`);
}
async function finishWorkout(btn) {
  const kcal = num($("#wk-kcal")?.value);
  if (kcal != null && !(kcal > 0 && kcal <= 5000)) return toast("Калории: число от 1 до 5000");
  btn.disabled = true;
  await flushQueue();
  if (readQueue().some((e) => e.path.startsWith(`/api/workouts/${wk.id}/`))) {
    btn.disabled = false;
    return toast("Нет сети — подходы ещё не отправлены. Заверши, когда появится связь");
  }
  try {
    const res = await api(`/api/workouts/${wk.id}/finish`, { method: "POST", json: kcal ? { kcal } : {} });
    wkDrop();
    closeSheet();
    state.day = res.day || isoDate(new Date());
    wkAfterExit = res.deleted ? () => toast("Тренировка без подходов не сохранена") : () => openWorkoutSummary(res);
    wkExit();
  } catch (err) {
    btn.disabled = false;
    toast(err.status === 0 ? "Нет сети — завершить можно, когда появится связь" : err.message);
  }
}

// Did a finished exercise reach its target? Only asked when there was one; a miss shows nothing.
function targetMet(x) {
  const m = x.exercise.measure, sets = x.sets;
  if (!sets.length) return false;
  if (m === "weight_reps" || m === "reps") {
    const need = x.reps_min ?? x.reps_max, n = x.target_sets || sets.length;
    if (need == null && !x.target_sets) return false;
    const work = sets.slice(0, n);
    return sets.length >= n && work.every((st) => (st.reps || 0) >= (need || 1)
      && (m !== "weight_reps" || x.target_weight_kg == null || (st.weight_kg || 0) >= x.target_weight_kg - 0.01));
  }
  if (m === "time") return x.target_seconds != null && sets.length >= (x.target_sets || 1) && sets.slice(0, x.target_sets || 1).every((st) => (st.seconds || 0) >= x.target_seconds);
  const km = sets.reduce((a, st) => a + (st.distance_km || 0), 0), sec = sets.reduce((a, st) => a + (st.seconds || 0), 0);
  if (x.target_distance_km == null && x.target_seconds == null) return false;
  return (x.target_distance_km == null || km >= x.target_distance_km - 0.01) && (x.target_seconds == null || sec >= x.target_seconds);
}

const reviewText = (w) => `Разбери мою тренировку «${w.kind}» за ${shortDate(w.day)}`;

// After «Завершить»: what was done, and the way to the coach's review.
let summaryShown = null;
function openWorkoutSummary(w) {
  summaryShown = w;
  const done = w.exercises.filter((x) => x.sets.length);
  const sets = done.reduce((a, x) => a + x.sets.length, 0);
  const tonnage = done.reduce((a, x) => a + (x.exercise.measure === "weight_reps" ? x.sets.reduce((b, st) => b + (st.weight_kg || 0) * (st.reps || 0), 0) : 0), 0);
  const tileHtml = (value, caption) => `<div class="tile"><b>${value}</b><span class="muted small">${caption}</span></div>`;
  openSheet(`
    <div class="row between"><h2>Тренировка записана</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small" style="margin:0 0 10px">${[esc(w.kind), shortDate(w.day), w.time, w.kcal != null && `${fmtInt(w.kcal)} ккал`,
      w.avg_hr != null && `пульс ${r0(w.avg_hr)}`].filter(Boolean).join(" · ")}</p>
    <div class="tiles">${tileHtml(r0(w.minutes), "мин")}${tileHtml(done.length, plural(done.length, "упражнение", "упражнения", "упражнений"))}${tileHtml(sets, setsWord(sets))}</div>
    ${tonnage ? `<p style="margin:0 0 6px">Тоннаж: <b>${fmtInt(tonnage)} кг</b></p>` : ""}
    ${w.exercises.map((x) => {
      const target = targetText(x), met = target && targetMet(x);
      return `<div class="wl-ex"><div class="row between"><b>${esc(x.exercise.name)}</b>${x.skipped ? '<span class="badge">пропущено</span>' : met ? `<span class="wk-met" title="Цель выполнена">${ICONS.check}</span>` : ""}</div>
        ${x.sets.length ? `<div class="small">${x.sets.map((st) => setText(x.exercise.measure, st)).join(" · ")}</div>` : ""}
        ${target && !x.skipped ? `<div class="small muted">Цель: ${esc(target)}${met ? " — выполнена" : ""}</div>` : ""}</div>`;
    }).join("")}
    <button class="primary block with-ico" data-wk-review style="margin-top:14px">${ICONS.sparkle}Разобрать с коучем</button>
    <button class="ghost-line block" data-close>Готово</button>`);
}

let logShown = null;
async function openWorkoutLog(id) {
  try { logShown = await api(`/api/workouts/${id}`); } catch (err) { return toast(err.message); }
  const w = logShown;
  openSheet(`
    <div class="row between"><h2>${esc(w.kind)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small">${[shortDate(w.day), w.time, `${r0(w.minutes)} мин`, w.distance_km != null && `${gFmt(w.distance_km)} км`,
      w.kcal != null && `${fmtInt(w.kcal)} ккал`, w.avg_hr != null && `пульс ${r0(w.avg_hr)}`].filter(Boolean).join(" · ")}${w.source === "watch" ? ' <span class="badge">с часов</span>' : ""}</p>
    ${w.exercises.map((x) => `<div class="wl-ex"><b data-ex-card="${x.exercise.id}" data-ex-name="${esc(x.exercise.name)}" data-ex-measure="${x.exercise.measure}" role="button" tabindex="0">${esc(x.exercise.name)}</b>${x.skipped ? ' <span class="badge">пропущено</span>' : ""}
      ${x.sets.length ? `<div class="wk-sets">${x.sets.map((st, i) => `<button class="wk-set" data-log-set="${x.id}" data-key="${esc(st.client_key)}">
        <span class="muted">${i + 1}</span> ${setText(x.exercise.measure, st)}</button>`).join("")}</div>` : ""}</div>`).join("")}
    ${w.sets_count ? `<button class="block with-ico wk-sheet-btn" data-log-review>${ICONS.sparkle}Разобрать с коучем</button>` : ""}
    <button class="block danger with-ico wk-sheet-btn" data-log-del="${w.id}">${ICONS.trash}Удалить тренировку</button>`);
}

sheetBody.addEventListener("click", (e) => {
  const t = e.target;
  const pick = t.closest("[data-ex-pick]");
  if (pick) return addExerciseToWorkout(Number(pick.dataset.exPick), pick);
  const nb = t.closest("[data-ex-new]");
  if (nb) { nb.outerHTML = exCreateForm($("#ex-q").value.trim()); return; }
  const meas = t.closest("[data-measure]");
  if (meas) {
    meas.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === meas));
    if (meas.dataset.measure === "distance") $("#ex-muscle").value = "кардио";
    return;
  }
  const create = t.closest("[data-ex-create]");
  if (create) {
    const form = create.closest(".ex-new"), measure = form.querySelector("[data-measure].on").dataset.measure;
    create.disabled = true;
    return api("/api/exercises", { method: "POST", json: { name: form.dataset.name, muscle: $("#ex-muscle").value, measure,
      equipment: measure === "distance" ? "кардио" : "другое" } })
      .then((ex) => addExerciseToWorkout(ex.id))
      .catch((err) => { create.disabled = false; toast(err.status === 0 ? "Нужна сеть" : err.message); });
  }
  const rest = t.closest("[data-rest-set]");
  if (rest && menuWe) {
    return wkChange(`/api/workouts/${wk.id}/exercises/${menuWe.id}`, "PUT", { rest_s: Number(rest.dataset.restSet) })
      .then((ok) => { if (ok) { closeSheet(); renderWorkout(); } });
  }
  if (t.closest("[data-we-skip]") && menuWe) {
    return wkChange(`/api/workouts/${wk.id}/exercises/${menuWe.id}`, "PUT", { skipped: !menuWe.skipped })
      .then((ok) => { if (ok) { if (wkUi.active === menuWe.id && !menuWe.skipped) wkUi.active = null; closeSheet(); renderWorkout(); } });
  }
  if (t.closest("[data-we-del]") && menuWe) {
    const n = menuWe.sets.length;
    if (n && !confirm(`Убрать упражнение вместе с ${n} ${plural(n, "подходом", "подходами", "подходами")}?`)) return;
    if (wkBusyWe() === menuWe.id) Object.assign(wkUi, { setStart: null, entry: null });
    return wkChange(`/api/workouts/${wk.id}/exercises/${menuWe.id}`, "DELETE")
      .then((ok) => { if (ok) { closeSheet(); renderWorkout(); } });
  }
  if (t.closest("[data-we-history]") && menuWe) return openExerciseHistory(menuWe.exercise.id, menuWe.exercise.name, menuWe.exercise.measure);
  if (t.closest("[data-wk-review]") && summaryShown) return openCoachWith(reviewText(summaryShown), true, "analysis");
  if (t.closest("[data-log-review]") && logShown) return openCoachWith(reviewText(logShown), true, "analysis");
  if (t.closest("[data-meas-save]")) return saveMeasures(t.closest("button"));
  if (t.closest("[data-meas-new]")) return openMeasureForm();
  if (t.closest("[data-set-save]")) return saveSetEdit(false);
  if (t.closest("[data-set-del]")) return saveSetEdit(true);
  if (t.closest("[data-wk-finish]")) return finishWorkout(t.closest("button"));
  const ls = t.closest("[data-log-set]");
  if (ls && logShown) {
    const x = logShown.exercises.find((o) => o.id === Number(ls.dataset.logSet));
    const st = x?.sets.find((o) => o.client_key === ls.dataset.key);
    return st && openSetEditor(logShown, x, st);
  }
  const ld = t.closest("[data-log-del]");
  if (ld) return deleteWorkout(Number(ld.dataset.logDel)).then((done) => { if (done) closeSheet(); });
});
sheetBody.addEventListener("input", (e) => {
  if (e.target.id === "ex-q") searchExercises(e.target.value.trim());
});

// ---------- start ----------

async function start() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  if (inviteFromUrl()) return renderAuth();
  try {
    try {
      state.me = await api("/api/me");
      try { localStorage.setItem("ft-me", JSON.stringify(state.me)); } catch { /* ignore */ }
    } catch (err) {
      // No network: open the diary as last seen, if someone was signed in on this device.
      let last = null;
      try { last = JSON.parse(localStorage.getItem("ft-me") || "null"); } catch { /* ignore */ }
      if (err.status !== 0 || !last) throw err;
      state.me = last;
      return await loadDay();
    }
    flushQueue();
    if (state.me.timezone !== TZ) api("/api/me", { method: "PUT", json: { ...state.me.goals, timezone: TZ } }).then((m) => (state.me = m)).catch(() => {});
    // A tap on the weekly review notification opens /#reports.
    // …and on the monthly recap one, /#recap: Reports with the recap on top.
    if (location.hash === "#reports" || location.hash === "#recap") {
      const recap = location.hash === "#recap";
      history.replaceState(null, "", "/");
      await loadStats();
      if (recap) openRecap();
    }
    else if (location.hash.startsWith("#profile")) await loadProfileView(profileHash());
    else if (location.hash === "#workout") await openWorkoutScreen();
    else if (location.hash === "#training") await loadTraining();
    else if (!state.me.onboarded) renderOnboarding(1);
    else await loadDay();
  } catch (err) {
    if (err.status === 401) renderAuth();
    else app.innerHTML = `<div class="card error">${esc(err.message)}</div>`;
  }
}

// Coming back to the app on a new day should show the new day.
let todayAtStart = isoDate(new Date());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") flushQueue();
  if (document.visibilityState !== "visible" || !state.dayData || !sheet.hidden) return;
  const today = isoDate(new Date());
  if (state.day === todayAtStart) state.day = today;
  if (todayAtStart !== today) state.review = null;
  todayAtStart = today;
  // Only the live screens refresh, and they stay where they were scrolled.
  if (state.view !== "day" && state.view !== "reports") return;
  const y = window.scrollY;
  (state.view === "reports" ? loadStats() : loadDay()).then(() => window.scrollTo(0, y));
});

start();
