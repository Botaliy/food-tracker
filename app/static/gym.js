// ---------- the «Тренировки» mode: its own look (gym.css), its own tab bar, four sub-tabs ----------
// Loaded before app.js (both defer): app.js calls start() as it loads, and start() may open this tab.
// So the top level here only declares; app.js bindings (state, $, api, esc, ICONS…) are read
// inside functions, which run after app.js has loaded.

const GYM_TABS = [["today", "calendar", "Сегодня"], ["programs", "list", "Программы"], ["exercises", "dumbbell", "Упражнения"], ["stats", "chart", "Статистика"]];

// The program made with the coach: its days, the one picked to start (the next one by default).
let wkProg = null; // { program, day }
let gymExTimer = null;

function gymTabbar() {
  return GYM_TABS.map(([id, icon, label]) => `<button data-gtab="${id}" class="${state.gymTab === id ? "on" : ""}"${state.gymTab === id ? ' aria-current="page"' : ""}>${ICONS[icon]}<span>${label}</span></button>`).join("");
}

// The header of every sub-tab: the way back to the diary, the profile, the sub-tab's name.
function gymTop(title, subtitle = "") {
  return `<header class="top gym-head">
    <div class="gym-head-row"><button class="gym-exit" data-gym-exit aria-label="Выйти из тренировок в КБЖУ">${ICONS.left}<span>КБЖУ</span></button>${profileButton()}</div>
    <h1>${esc(title)}</h1>${subtitle ? `<div class="muted small">${esc(subtitle)}</div>` : ""}
  </header>`;
}

// A program exercise read like a workout one, with today's suggested weight as the target.
function progTarget(pe) {
  return targetText({ exercise: pe.exercise, target_sets: pe.sets, reps_min: pe.reps_min, reps_max: pe.reps_max,
    target_weight_kg: pe.suggested?.weight_kg ?? pe.weight_kg, target_seconds: pe.seconds, target_distance_km: pe.distance_km });
}

// today: the picked day as the thing to do now, without the program's edit links.
function programCard({ today = false } = {}) {
  const p = wkProg.program, day = p.days.find((d) => d.id === wkProg.day) || p.days[0];
  const n = day.exercises.length;
  return `<div class="card wk-prog${today ? " gym-next" : ""}">
    ${today ? `<div class="muted small">${day.id === p.next_day_id ? "Следующая по программе" : "По программе"} · ${esc(p.name)}</div>
      <div class="gym-next-title">${esc(day.name)}</div>
      <div class="muted small">${n} ${plural(n, "упражнение", "упражнения", "упражнений")}</div>`
    : `<div class="row between"><b>${esc(p.name)}</b><span class="muted small">${p.days.length} ${plural(p.days.length, "день", "дня", "дней")}</span></div>`}
    ${p.days.length > 1 ? `<div class="wk-days">${p.days.map((d) => `<button class="chip-btn ${d.id === day.id ? "on" : ""}" data-wk-day="${d.id}">
      <span>${esc(d.name)}</span>${d.last_done ? `<small>был ${shortDate(d.last_done)}</small>` : ""}</button>`).join("")}</div>` : ""}
    <ul class="act-items wk-prog-list">${day.exercises.map((pe) => `<li><span>${esc(pe.exercise.name)}</span>
      <span class="muted">${esc(progTarget(pe))}${pe.suggested?.reason === "up" ? ` ${upMark(pe.suggested.step)}` : ""}</span></li>`).join("")}</ul>
    <button class="primary block gym-go" data-wk-day-start="${day.id}">Начать: ${esc(day.name)}</button>
    ${today ? "" : `<div class="row wk-prog-links"><button class="link" data-wk-prog-edit>Изменить с коучем</button>
      <button class="link muted" data-wk-prog-stop>Остановить программу</button></div>`}
  </div>`;
}

function gymProgNew() {
  return `<div class="card wk-prog-new">
    <div class="row tight"><span class="wk-banner-ico">${ICONS.sparkle}</span><b class="grow">Программа тренировок</b></div>
    <p class="muted small">Коуч спросит цель, дни и оборудование и соберёт план — под зал, дом или кардио.</p>
    <button class="primary block" data-wk-prog-new>Составить с коучем</button></div>`;
}

function gymFailed(r) {
  return `<p class="muted small wk-fail">${esc(r.reason.status === 0 ? "Нет сети — этот блок появится, когда будет связь" : r.reason.message)}</p>`;
}

function gymRecent(list) {
  return list.map((x) => `<div class="recent">
    <button class="recent-main" data-workout-open="${x.id}"><span class="grow"><b>${esc(x.kind)}</b>
      <span class="small muted">${shortDate(x.day)} · ${r0(x.minutes)} мин · ${x.sets_count} ${setsWord(x.sets_count)}</span>
      <span class="small muted wk-ex-line">${esc(x.exercises.join(", "))}</span></span></button>
    <button class="wk-repeat" data-wk-repeat="${x.id}">Повторить</button></div>`).join("");
}

// ---- loading ----

async function loadTraining() {
  // Coming into the mode from elsewhere starts on «Сегодня»; a refresh, the workout or the profile keep the sub-tab.
  if (!["training", "workout", "profile"].includes(state.view)) {
    state.gymTab = "today";
    state.gymEx = null;
  }
  state.gymTab ||= "today";
  // The exercise list is fetched again when its sub-tab is shown: «Недавние» change after a workout.
  state.gymEx = { q: state.gymEx?.q || "", muscle: state.gymEx?.muscle || "", list: null, error: "" };
  showTabs("training");
  showSkeleton("training");
  state.view = "training";
  if (location.hash !== "#training") history.replaceState(null, "", "#training");
  // Each block lives through its own request failing.
  const [cur, prog, last, sum, meas] = await Promise.allSettled([api("/api/workouts/current"), api("/api/program"),
    api("/api/workouts/last?limit=10"), api("/api/training/summary"), api("/api/measurements")]);
  if ([cur, prog, last, sum, meas].some((r) => r.status === "rejected" && r.reason.status === 401)) return renderAuth();
  if (state.view !== "training") return;
  if (cur.status === "fulfilled") {
    if (cur.value) wkAdopt(cur.value);
    else if (wkLoad()?.in_progress) wkDrop(); // finished or deleted elsewhere
  }
  wkProg = prog.status === "fulfilled" && prog.value ? { program: prog.value, day: prog.value.next_day_id } : null;
  state.training = sum.status === "fulfilled" ? sum.value : null;
  if (meas.status === "fulfilled") state.measures = meas.value;
  state.trainingTab = { cur, prog, last, sum, meas };
  renderTraining();
}

function renderTraining() {
  const { cur, prog, last, sum, meas } = state.trainingTab;
  const list = last.status === "fulfilled" ? last.value : [];
  const total = state.training?.weeks?.reduce((a, w) => a + w.workouts, 0) || 0;
  const w = cur.status === "fulfilled" ? cur.value : currentWorkoutInfo();
  const tab = state.gymTab;
  showTabs("training");
  let body;
  if (tab === "programs") {
    body = `${gymTop("Программы", wkProg ? "собрана с коучем" : "")}
      <div id="wk-prog">${wkProg ? programCard() : prog.status === "fulfilled" ? gymProgNew() : gymFailed(prog)}</div>
      ${wkProg ? '<p class="muted small gym-note">Программу меняет коуч: напиши, что поменять, — он пересоберёт дни и упражнения.</p>' : ""}`;
  } else if (tab === "exercises") {
    const ex = state.gymEx;
    body = `${gymTop("Упражнения", "история и прогресс по каждому")}
      <span class="search-field">${ICONS.search}<input id="gex-q" type="search" value="${esc(ex.q)}" placeholder="Найти упражнение" aria-label="Найти упражнение" autocomplete="off" enterkeyhint="search"></span>
      <div class="gym-chips">${[["", "Все"], ...MUSCLES.map((m) => [m, m])].map(([v, l]) => `<button class="chip-btn ${ex.muscle === v ? "on" : ""}" data-gmuscle="${esc(v)}">${esc(l)}</button>`).join("")}</div>
      <div id="gex-list">${gymExHtml()}</div>`;
  } else if (tab === "stats") {
    const measHas = meas.status === "fulfilled" && meas.value?.kinds?.some((k) => k.last);
    const empty = sum.status === "fulfilled" && !total && last.status === "fulfilled" && !list.length && meas.status === "fulfilled" && !measHas;
    body = `${gymTop("Статистика", "за 8 недель")}
      ${empty ? `<div class="empty"><div class="empty-ico">${ICONS.chart}</div><b>Пока пусто</b>
        <p>Заверши первую тренировку — здесь появятся тренировки по неделям и рост в упражнениях.</p></div>` : ""}
      ${sum.status === "rejected" ? `<h3 class="sub">Прогресс</h3>${gymFailed(sum)}` : trainingCard(state.training)}
      ${meas.status === "rejected" ? `<h3 class="sub">Замеры</h3>${gymFailed(meas)}` : measuresCard(state.measures)}
      ${last.status === "rejected" ? `<h3 class="sub">Последние тренировки</h3>${gymFailed(last)}`
        : list.length ? `<h3 class="sub">Последние тренировки</h3>${gymRecent(list)}` : ""}`;
  } else {
    // Nothing yet: how it works instead of empty blocks. Only when every answer says so.
    const fresh = prog.status === "fulfilled" && !prog.value && last.status === "fulfilled" && !list.length && sum.status === "fulfilled" && !total;
    const weekNow = state.training?.weeks?.at(-1)?.workouts || 0;
    body = `${gymTop("Сегодня", new Date().toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" }))}
      ${w ? workoutBanner(w) : ""}
      ${gymWeek(list, w)}
      ${fresh ? `<div class="card wk-steps"><b>Как это устроено</b><ol>
        <li>Составь программу с коучем или начни пустую тренировку</li>
        <li>Отмечай подходы: секундомер и отдых считаются сами</li>
        <li>После — разбор с коучем и прогресс здесь</li></ol></div>` : ""}
      <div id="wk-prog">${wkProg ? programCard({ today: true }) : prog.status === "fulfilled" ? gymProgNew() : gymFailed(prog)}</div>
      <div class="wk-quick">
        <button class="with-ico" data-wk-new>${ICONS.plus}<span>Пустая тренировка</span></button>
        <button class="with-ico" data-wk-coach-today>${ICONS.chat}<span>Тренировка на сегодня от коуча</span></button>
      </div>
      ${sum.status === "fulfilled" && !fresh ? `<div class="gym-tiles">
        <div class="card gym-tile ${weekNow ? "hot" : ""}"><b>${weekNow}</b><span>На этой неделе</span></div>
        <div class="card gym-tile"><b>${total}</b><span>За 8 недель</span></div></div>` : ""}
      ${last.status === "rejected" ? `<h3 class="sub">Последние тренировки</h3>${gymFailed(last)}`
        : list.length ? `<div class="gym-sub"><h3 class="sub">Последние тренировки</h3>${list.length > 3 ? '<button class="link" data-gtab-go="stats">Все</button>' : ""}</div>${gymRecent(list.slice(0, 3))}` : ""}`;
  }
  app.innerHTML = `<div id="net-slot">${netBannerHtml()}</div>${body}`;
  showPickedDay();
  if (tab === "exercises" && !state.gymEx.list && !state.gymEx.error) gymExLoad(state.gymEx.q);
}

// Monday to Sunday of this week: a filled circle on a day with a workout, a ring around today.
function gymWeek(list, going) {
  const now = new Date(), today = isoDate(now);
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const done = new Set(list.map((x) => x.day));
  if (going?.day) done.add(going.day);
  else if (going) done.add(today);
  const names = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
  const days = names.map((n, i) => {
    const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i), iso = isoDate(d);
    const cls = [done.has(iso) && "done", iso === today && "today", iso > today && "later"].filter(Boolean).join(" ");
    return `<div class="gym-wd ${cls}"><span>${n}</span><i>${d.getDate()}</i></div>`;
  }).join("");
  return `<div class="card gym-week" role="img" aria-label="Тренировки на этой неделе: ${[...done].filter((d) => d >= isoDate(mon) && d <= today).length}">${days}</div>`;
}

// The picked day's chip in view: the next day may sit past the edge of the row.
function showPickedDay() {
  const row = $(".wk-days"), on = row?.querySelector(".on");
  if (!on) return;
  const over = on.getBoundingClientRect().right - row.getBoundingClientRect().right;
  if (over > 0) row.scrollLeft += over + 4;
}

function gymSwitch(tab) {
  if (state.view !== "training" || !state.trainingTab || !GYM_TABS.some(([id]) => id === tab)) return;
  state.gymTab = tab;
  if (tab === "exercises" && state.gymEx?.error) state.gymEx.error = ""; // try the list again
  renderTraining();
  window.scrollTo(0, 0);
}

// ---- «Упражнения»: the catalog by name from the server, by muscle here ----

function gymExLoad(q) {
  clearTimeout(gymExTimer);
  gymExTimer = setTimeout(async () => {
    let found;
    try { found = await api(`/api/exercises?q=${encodeURIComponent(q)}`); } catch (err) {
      if (state.gymEx.q !== q) return;
      if (err.status === 401) return renderAuth();
      state.gymEx.error = err.status === 0 ? "Нет сети — список откроется, когда появится связь" : err.message;
      return gymExPaint();
    }
    if (state.gymEx.q !== q) return;
    Object.assign(state.gymEx, { list: found, error: "" });
    gymExPaint();
  }, q ? 250 : 0);
}

function gymExPaint() {
  const box = $("#gex-list");
  if (box && state.view === "training" && state.gymTab === "exercises") box.innerHTML = gymExHtml();
}

function gymExHtml() {
  const { list, q, muscle, error } = state.gymEx;
  if (error) return `<p class="muted small wk-fail">${esc(error)}</p>`;
  if (!list) return '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
  const row = (e) => `<button class="ex-row gym-ex" data-gex="${e.id}"><span class="grow"><b>${esc(e.name)}</b>
    <span class="small muted">${esc(e.muscle)} · ${esc(e.equipment)}${e.own ? " · моё" : ""}</span></span><span class="muted">${ICONS.right}</span></button>`;
  const shown = muscle ? list.filter((e) => e.muscle === muscle) : list;
  if (!shown.length) return `<p class="muted small gym-note">${q ? "Такого в списке нет" : "В этой группе пока пусто"}</p>`;
  if (q || muscle) return shown.map(row).join("");
  const recent = shown.filter((e) => e.recent);
  return (recent.length ? `<h3 class="sub">Недавние</h3>${recent.slice(0, 8).map(row).join("")}` : "")
    + MUSCLES.map((m) => { const l = shown.filter((e) => e.muscle === m); return l.length ? `<h3 class="sub">${esc(m)}</h3>${l.map(row).join("")}` : ""; }).join("");
}

// ---- an exercise's card: records, how to do it, the history; from «Упражнения» and the workout screen ----

let excSeq = 0; // the card open now: an answer for an earlier one is dropped

function openExerciseCard(id, name, measure) {
  const seq = ++excSeq;
  openSheet(`<div class="row between"><h2>${esc(name)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small exc-meta" id="exc-meta"></p>
    <div id="exc-main"><div class="exc-tiles"><div class="skeleton"></div><div class="skeleton"></div></div><div class="skeleton"></div></div>
    <h3 class="sub">История</h3>
    <div id="exc-hist"><div class="skeleton"></div></div>`);
  const paint = (sel, html) => { const box = $(sel); if (box && seq === excSeq) box.innerHTML = html; };
  const auth = () => { if (seq === excSeq) closeSheet(); renderAuth(); };
  const fail = (err, what) => `<p class="muted small wk-fail">${esc(err.status === 0 ? `Нет сети — ${what} появится, когда будет связь` : err.message)}</p>`;
  // Each block lives through the other's request failing.
  api(`/api/exercises/${id}`).then((c) => {
    paint("#exc-meta", esc([c.muscle, c.equipment, c.own && "моё"].filter(Boolean).join(" · ")));
    paint("#exc-main", excRecordsHtml(c.measure, c.records) + excGuideHtml(c.guide));
  }, (err) => err.status === 401 ? auth() : paint("#exc-main", fail(err, "этот блок")));
  api(`/api/exercises/${id}/history`).then((list) => paint("#exc-hist", exHistoryHtml(list, name, measure)),
    (err) => err.status === 401 ? auth() : paint("#exc-hist", fail(err, "история")));
}

// One tile per record: the number large, the unit small, the day it was set below.
function excRecordsHtml(measure, r) {
  if (!r.sessions) return '<p class="muted small exc-none">Ещё не делал — рекорды появятся после первой тренировки</p>';
  const tile = (x, label, big, unit) => x ? `<div class="card gym-tile exc-tile"><b>${big}<small>${esc(unit)}</small></b>
    <span>${label}</span><em>${esc(shortDate(x.date))}</em></div>` : "";
  const tiles = {
    weight_reps: () => [tile(r.best_weight, "Лучший вес", dec(r.best_weight?.weight_kg), ` кг × ${r.best_weight?.reps}`),
      tile(r.best_e1rm, "Расчётный максимум", dec(r.best_e1rm?.value), " кг"),
      tile(r.best_volume, "Объём за тренировку", fmtInt(r.best_volume?.kg), " кг"),
      tile(r.best_reps, "Лучший подход", r.best_reps?.reps, " повт.")],
    reps: () => [tile(r.best_reps, "Лучший подход", r.best_reps?.reps, " повт."),
      tile(r.best_total_reps, "Повторов за тренировку", r.best_total_reps?.reps, " повт.")],
    time: () => [tile(r.best_seconds, "Самое долгое", ...excTime(r.best_seconds?.seconds))],
    distance: () => [tile(r.best_distance, "Дистанция за тренировку", dec(r.best_distance?.km), " км"),
      tile(r.best_minutes, "Время за тренировку", dec(r.best_minutes?.minutes), " мин")],
  }[measure]().join("");
  return `${tiles ? `<div class="exc-tiles">${tiles}</div>` : ""}
    <p class="muted small exc-count">${r.sessions} ${plural(r.sessions, "тренировка", "тренировки", "тренировок")}${r.last_date ? ` · последняя ${esc(shortDate(r.last_date))}` : ""}</p>`;
}

// A hold: «1:30» with no unit from a minute on, «45 с» below.
const excTime = (s) => (s >= 60 ? [clock(s * 1000), ""] : [r0(s), " с"]);

function excGuideHtml(g) {
  if (!g) return "";
  return `<h3 class="sub">Техника</h3>
    <div class="card wk-steps exc-guide">
      ${g.muscles ? `<p class="small exc-muscles"><span class="muted">Работают:</span> ${esc(g.muscles)}</p>` : ""}
      <ol>${g.steps.map((s) => `<li><span>${esc(s)}</span></li>`).join("")}</ol>
      ${g.mistakes?.length ? `<b class="exc-mist-title">Частые ошибки</b>
        <ul class="exc-mistakes">${g.mistakes.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}
    </div>`;
}

async function stopProgram(btn) {
  if (!confirm("Остановить программу? Тренировки по ней останутся в дневнике.")) return;
  btn.disabled = true;
  try {
    await api("/api/program", { method: "DELETE" });
    toast("Программа остановлена");
    loadTraining();
  } catch (err) {
    btn.disabled = false;
    toast(err.status === 0 ? "Нужна сеть" : err.message);
  }
}

// ---- events (on elements that exist before any script runs) ----

document.getElementById("tabbar").addEventListener("click", (e) => {
  const tab = e.target.closest("[data-gtab]")?.dataset.gtab;
  if (tab) gymSwitch(tab);
});

// The program's day chips, its buttons, the quick starts, the sub-tabs' own controls.
document.getElementById("app").addEventListener("click", (e) => {
  if (state.view !== "training") return;
  const t = e.target;
  if (t.closest("[data-gym-exit]")) { state.day = isoDate(new Date()); leaveScreenHash(); return loadDay(); }
  const go = t.closest("[data-gtab-go]");
  if (go) return gymSwitch(go.dataset.gtabGo);
  if (t.closest("[data-wk-new]")) return startWorkout({}, t.closest("button"));
  if (t.closest("[data-wk-coach-today]")) return openCoachWith("Дай тренировку на сегодня", true);
  const pday = t.closest("[data-wk-day]");
  if (pday && wkProg) {
    const left = $(".wk-days")?.scrollLeft || 0; // the row stays where it was scrolled
    wkProg.day = Number(pday.dataset.wkDay);
    $("#wk-prog").innerHTML = programCard({ today: state.gymTab === "today" });
    $(".wk-days").scrollLeft = left;
    return;
  }
  const pgo = t.closest("[data-wk-day-start]");
  if (pgo) return startWorkout({ program_day_id: Number(pgo.dataset.wkDayStart) }, pgo);
  if (t.closest("[data-wk-prog-new]")) return openCoachWith("Хочу составить программу тренировок", true);
  if (t.closest("[data-wk-prog-edit]")) return openCoachWith("Хочу поменять программу: ", false);
  if (t.closest("[data-wk-prog-stop]")) return stopProgram(t.closest("button"));
  const rep = t.closest("[data-wk-repeat]");
  if (rep) return startWorkout({ repeat_of: Number(rep.dataset.wkRepeat) }, rep);
  const mus = t.closest("[data-gmuscle]");
  if (mus && state.gymEx) {
    state.gymEx.muscle = mus.dataset.gmuscle;
    for (const b of document.querySelectorAll("[data-gmuscle]")) b.classList.toggle("on", b === mus);
    return gymExPaint();
  }
  const ex = t.closest("[data-gex]");
  if (ex) {
    const found = state.gymEx?.list?.find((x) => x.id === Number(ex.dataset.gex));
    if (found) openExerciseCard(found.id, found.name, found.measure);
  }
});

// The sheet is shared: app.js has its own listeners on it, this one answers only its own attributes.
document.getElementById("sheet-body").addEventListener("click", (e) => {
  const b = e.target.closest("[data-ex-card]");
  if (b) openExerciseCard(Number(b.dataset.exCard), b.dataset.exName, b.dataset.exMeasure);
});

document.getElementById("app").addEventListener("input", (e) => {
  if (e.target.id !== "gex-q" || state.view !== "training" || !state.gymEx) return;
  const q = e.target.value.trim();
  if (q === state.gymEx.q) return;
  Object.assign(state.gymEx, { q, error: "" });
  gymExLoad(q);
});

// Back from the profile or another tab's entry onto #training.
window.addEventListener("popstate", () => {
  if (location.hash === "#training" && state.me && ["day", "reports", "coach"].includes(state.view)) loadTraining();
});
