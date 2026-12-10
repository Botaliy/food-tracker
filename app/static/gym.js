// ---------- the «Тренировки» mode: its own look (gym.css), its own tab bar, four sub-tabs ----------
// Loaded before app.js (both defer): app.js calls start() as it loads, and start() may open this tab.
// So the top level here only declares; app.js bindings (state, $, api, esc, ICONS…) are read
// inside functions, which run after app.js has loaded.

const GYM_TABS = [["today", "calendar", "Сегодня"], ["programs", "list", "Программы"], ["exercises", "dumbbell", "Упражнения"], ["stats", "chart", "Статистика"]];

// The program made with the coach: its days, the one picked to start (the next one by default).
let wkProg = null; // { program, day, picked }: picked — the day chosen on the card, not the program's next
let gymExTimer = null;

// on: false under the coach opened from the mode, where none of the tabs is the current one.
function gymTabbar(on = true) {
  return GYM_TABS.map(([id, icon, label]) => `<button data-gtab="${id}" class="${on && state.gymTab === id ? "on" : ""}"${on && state.gymTab === id ? ' aria-current="page"' : ""}>${ICONS[icon]}<span>${label}</span></button>`).join("");
}

// The mode's header: a pill back (to the diary, «Тренировки» or a level up), the profile, the title.
// back: [attribute, label, aria-label?]; buttons: extra ones before the profile (the coach's).
function gymHead(title, subtitle, [attr, label, aria], buttons = "") {
  return `<header class="top gym-head">
    <div class="gym-head-row"><button class="gym-exit" ${attr}${aria ? ` aria-label="${esc(aria)}"` : ""}>${ICONS.left}<span>${esc(label)}</span></button>${buttons ? `<span class="row tight">${buttons}${profileButton()}</span>` : profileButton()}</div>
    <h1>${esc(title)}</h1>${subtitle ? `<div class="muted small">${esc(subtitle)}</div>` : ""}
  </header>`;
}

// A sub-tab's header: the way back to the diary.
const gymTop = (title, subtitle = "") => gymHead(title, subtitle, ["data-gym-exit", "КБЖУ", "Выйти из тренировок в КБЖУ"]);

// The coach opened from the mode: the way back to «Тренировки» (or the workout) in place of the exit.
function gymCoachTop(subtitle, buttons = "") {
  const toWorkout = state.coachBack === "workout";
  return gymHead("Коуч", subtitle, ["data-gym-back", toWorkout ? "К тренировке" : "Тренировки", toWorkout ? "Назад к тренировке" : "Назад в тренировки"], buttons);
}

// A program exercise read like a workout one, with today's suggested weight as the target.
function progTarget(pe) {
  return targetText({ exercise: pe.exercise, target_sets: pe.sets, reps_min: pe.reps_min, reps_max: pe.reps_max,
    target_weight_kg: pe.suggested?.weight_kg ?? pe.weight_kg, target_seconds: pe.seconds, target_distance_km: pe.distance_km });
}

// A program exercise's line: the name (a tap opens its card: how to do it, the records), the target,
// «↑ +2,5 кг» when the weight goes up today.
const progItem = (pe) => `<li><button class="gym-exlink" data-ex-card="${pe.exercise.id}" data-ex-name="${esc(pe.exercise.name)}" data-ex-measure="${pe.exercise.measure}"><span>${esc(pe.exercise.name)}</span>${ICONS.right}</button>
  <span class="muted">${esc(progTarget(pe))}${pe.suggested?.reason === "up" ? ` ${upMark(pe.suggested.step)}` : ""}</span></li>`;

// «Сегодня»: the picked day of the active program as the thing to do now.
function programCard() {
  const p = wkProg.program, day = p.days.find((d) => d.id === wkProg.day) || p.days[0];
  const n = day.exercises.length;
  return `<div class="card wk-prog gym-next">
    <div class="muted small">${day.id === p.next_day_id ? "Следующая по программе" : "По программе"} · ${esc(p.name)}</div>
    <div class="gym-next-title">${esc(day.name)}</div>
    <div class="muted small">${n} ${plural(n, "упражнение", "упражнения", "упражнений")}</div>
    ${p.days.length > 1 ? `<div class="wk-days">${p.days.map((d) => `<button class="chip-btn ${d.id === day.id ? "on" : ""}" data-wk-day="${d.id}">
      <span>${esc(d.name)}</span>${d.last_done ? `<small>был ${shortDate(d.last_done)}</small>` : ""}</button>`).join("")}</div>` : ""}
    <ul class="act-items wk-prog-list">${day.exercises.map(progItem).join("")}</ul>
    <button class="primary block gym-go" data-wk-day-start="${day.id}">Начать: ${esc(day.name)}</button>
  </div>`;
}

function gymProgNew() {
  return `<div class="card wk-prog-new">
    <div class="row tight"><span class="wk-banner-ico">${ICONS.sparkle}</span><b class="grow">Программа тренировок</b></div>
    <p class="muted small">Коуч спросит цель, дни и оборудование и соберёт план — под зал, дом или кардио.</p>
    <button class="primary block" data-wk-prog-new>Составить с коучем</button></div>`;
}

// What failed to load, in its place: «Нет сети — <what> появится…» or the server's message.
const gymFail = (err, what) => (err.status === 0 ? `Нет сети — ${what} появится, когда будет связь` : err.message);
const gymFailP = (err, what) => `<p class="muted small wk-fail">${esc(gymFail(err, what))}</p>`;
const gymFailed = (r) => gymFailP(r.reason, "этот блок");

function gymRecent(list) {
  return list.map((x) => `<div class="recent">
    <button class="recent-main" data-workout-open="${x.id}"><span class="grow"><b>${esc(x.kind)}</b>
      <span class="small muted">${shortDate(x.day)} · ${r0(x.minutes)} мин · ${x.sets_count} ${setsWord(x.sets_count)}</span>
      <span class="small muted wk-ex-line">${esc(x.exercises.join(", "))}</span></span></button>
    <button class="wk-repeat" data-wk-repeat="${x.id}">Повторить</button></div>`).join("");
}

// ---- loading ----

// The last answer of /api/training/overview: the screen is drawn from it at once, and the fresh one
// repaints it quietly. Kept on this device too (per user), so the first entry after a restart is instant.
let gymOverview = null; // { user, data, json }
let gymListsUser = null; // whose lists state.gymPg, state.gymEx and gymProgSeen hold
let gymLoadSeq = 0; // the newest loadTraining: an older answer that comes later is dropped
const GYM_BLOCKS = [["cur", "current"], ["prog", "program"], ["last", "last"], ["sum", "summary"], ["meas", "measurements"], ["st", "stats"], ["quick", "quick"]];

// A write that does not reload the mode changes the kept answer too, so the next entry does not draw
// the old value for a moment. Without a block's name the whole answer is dropped.
function gymOverviewPatch(name, value) {
  const seen = gymOverviewSeen();
  if (!seen) return;
  if (!name) { gymOverview = null; try { localStorage.removeItem(userKey("gym-overview")); } catch { /* ignore */ } return; }
  seen.data[name] = { value };
  seen.json = JSON.stringify(seen.data);
  store("gym-overview", seen.data);
}

function gymOverviewSeen() {
  const user = state.me?.username || "";
  if (gymOverview?.user === user) return gymOverview;
  const data = readStored("gym-overview", null);
  return data ? (gymOverview = { user, data, json: JSON.stringify(data) }) : null;
}

// The overview's blocks as Promise.allSettled answers, the shape renderTraining reads.
// local: the workout going on is the one on this device (an old answer may name one finished since).
function gymBlocks(data, local = false) {
  const r = Object.fromEntries(GYM_BLOCKS.map(([k, name]) => {
    const b = data[name];
    if (b === undefined && name === "quick") return [k, { status: "fulfilled", value: null }]; // an answer kept from before it came
    return [k, b && "value" in b ? { status: "fulfilled", value: b.value } : { status: "rejected", reason: new ApiError(b?.status ?? 500, b?.error || "Не удалось загрузить") }];
  }));
  if (local) r.cur = { status: "local" };
  return r;
}

// One request failed whole (no network, the server down): every block says so.
function gymBlocksFailed(err) {
  return Object.fromEntries(GYM_BLOCKS.map(([k]) => [k, { status: "rejected", reason: err }]));
}

function gymApply(r, fresh) {
  const { cur, prog, sum, meas, st } = r;
  if (fresh && cur.status === "fulfilled") {
    if (cur.value) wkAdopt(cur.value);
    else if (wkLoad()?.in_progress) wkDrop(); // finished or deleted elsewhere
  }
  // A day picked on the program card stays through a refresh while the program has it and its next day
  // is the same; a workout done since moves the card on to the new next day.
  const p = prog.status === "fulfilled" ? prog.value : null;
  const keep = p && wkProg?.picked && wkProg.program.id === p.id && wkProg.program.next_day_id === p.next_day_id
    && p.days.some((d) => d.id === wkProg.day);
  wkProg = p ? { program: p, day: keep ? wkProg.day : p.next_day_id, picked: !!keep } : null;
  if (p && fresh) gymProgSeen.set(p.id, p); // the same answer as /api/programs/{id}: the active one opens at once
  state.training = sum.status === "fulfilled" ? sum.value : null;
  if (meas.status === "fulfilled") state.measures = meas.value;
  state.gymStats = st.status === "fulfilled" ? st.value : null;
  // The day's sets: a fresh answer for another day (past midnight) starts empty, the local ones stay till then.
  if (r.quick.status === "fulfilled") state.gymQuick = r.quick.value;
  state.trainingTab = r;
}

// tab: the sub-tab to land on when coming from outside (the coach opened from the mode goes back to where it was).
async function loadTraining(tab = "today") {
  const seq = ++gymLoadSeq;
  // Another user signed in on this device: nothing of the previous one's is shown, even for a moment.
  const user = state.me?.username || "";
  if (gymListsUser !== user) {
    gymListsUser = user;
    gymProgSeen.clear();
    state.gymPg = state.gymEx = null;
  }
  // Coming into the mode from elsewhere starts on «Сегодня»; a refresh, the workout or the profile keep the sub-tab.
  const outside = !["training", "workout", "profile"].includes(state.view);
  const pg = outside ? null : state.gymPg, ex = state.gymEx;
  if (outside) state.gymTab = GYM_TABS.some(([id]) => id === tab) ? tab : "today";
  state.gymTab ||= "today";
  // «Программы» keeps its level (a program, the editor); its list and program stay on screen while
  // they are fetched again (stale).
  state.gymPg = { level: pg?.level || "list", id: pg?.id ?? null, list: state.gymPg?.list ?? null, listStale: true, listError: "",
    prog: pg?.prog ?? null, progStale: true, progError: "" };
  // The exercise list too, fetched again when its sub-tab is shown: «Недавние» change after a workout.
  // From outside the search starts empty, and the list kept is only the one for no search.
  const q = outside ? "" : ex?.q || "";
  state.gymEx = { q, muscle: outside ? "" : ex?.muscle || "", list: ex?.q === q ? ex.list : null, stale: true, error: "" };
  showTabs("training");
  if (gymEdShown()) tabbar.hidden = true; // the editor has none
  const seen = gymOverviewSeen();
  if (!seen) showSkeleton("training");
  state.view = "training";
  if (location.hash !== "#training" || (outside && history.state?.gymDepth)) history.replaceState(null, "", "#training");
  if (seen) {
    gymApply(gymBlocks(seen.data, true), false);
    if (!gymEdShown()) renderTraining(); // a refresh under the editor: what is typed stays
  }
  let r, json = null;
  try {
    const data = await api("/api/training/overview");
    json = JSON.stringify(data);
    r = gymBlocks(data);
    if ((state.me?.username || "") !== user) return; // signed out meanwhile: not kept for the next one
    if (seq === gymLoadSeq) {
      gymOverview = { user, data, json };
      store("gym-overview", data);
    }
  } catch (err) {
    if (err.status === 401) return renderAuth();
    if (seen) { // the last answer stays on screen; for no network the banner says so
      if (err.status && seq === gymLoadSeq && state.view === "training") toast(err.message);
      return;
    }
    r = gymBlocksFailed(err);
  }
  if (seq !== gymLoadSeq || state.view !== "training") return;
  const hadWk = !!currentWorkoutInfo(); // the banner drawn
  gymApply(r, true);
  // Repainted only when the answer differs from the one drawn, or the workout's banner (the local one)
  // went or came with it; and not under the editor, where what is typed stays. «Программы» and
  // «Упражнения» show none of it: their lists come by their own requests.
  const wkChanged = r.cur.status === "fulfilled" && hadWk !== !!currentWorkoutInfo();
  if (!gymEdShown() && (!seen || ((json !== seen.json || wkChanged) && ["today", "stats"].includes(state.gymTab)))) renderTraining();
  gymPrefetch();
}

// The lists of «Программы» and «Упражнения» fetched once in the background, so their first opening
// has them already. Not again: a sub-tab shown refreshes its own list (stale).
function gymPrefetch() {
  const pg = state.gymPg, ex = state.gymEx;
  if (!pg.list && !pg.listBusy && !pg.listError) {
    pg.listBusy = true;
    api("/api/programs").then((list) => { if (!pg.list) Object.assign(pg, { list, listStale: false }); }, () => {})
      .finally(() => {
        pg.listBusy = false;
        if (state.gymPg !== pg || state.view !== "training" || state.gymTab !== "programs" || pg.level !== "list" || gymEdShown()) return;
        if (pg.list) renderTraining(); else gymPgFetch(); // opened meanwhile: shown now, or asked again for its error
      });
  }
  if (!ex.list && !ex.q) {
    api("/api/exercises?q=").then((list) => {
      if (state.gymEx !== ex || ex.q || ex.list) return;
      Object.assign(ex, { list, stale: false });
      gymExPaint();
    }, () => {});
  }
}

function renderTraining() {
  const { cur, prog, last, sum, meas, st } = state.trainingTab;
  const list = last.status === "fulfilled" ? last.value : [];
  const stats = st?.status === "fulfilled" ? state.gymStats : null;
  const total = state.training?.weeks?.reduce((a, w) => a + w.workouts, 0) || 0;
  const w = cur.status === "fulfilled" ? cur.value : currentWorkoutInfo();
  const tab = state.gymTab;
  showTabs("training");
  let body;
  if (tab === "programs") {
    body = gymProgramsHtml();
  } else if (tab === "exercises") {
    const ex = state.gymEx;
    body = `${gymTop("Упражнения", "история и прогресс по каждому")}
      <span class="search-field">${ICONS.search}<input id="gex-q" type="search" value="${esc(ex.q)}" placeholder="Найти упражнение" aria-label="Найти упражнение" autocomplete="off" enterkeyhint="search"></span>
      ${muscleChips("data-gmuscle", ex.muscle)}
      <div id="gex-list">${gymExHtml()}</div>`;
  } else if (tab === "stats") {
    const measHas = meas.status === "fulfilled" && meas.value?.kinds?.some((k) => k.last);
    const none = stats ? !stats.totals.workouts : sum.status === "fulfilled" && !total;
    const empty = none && last.status === "fulfilled" && !list.length && meas.status === "fulfilled" && !measHas;
    body = `${gymTop("Статистика", "за 12 недель")}
      ${empty ? `<div class="empty"><div class="empty-ico">${ICONS.chart}</div><b>Пока пусто</b>
        <p>Заверши первую тренировку — здесь появятся тренировки по неделям и рост в упражнениях.</p></div>` : ""}
      ${stats ? (stats.totals.workouts ? gstHtml(stats) : "") : st ? `<h3 class="sub">Тренировки</h3>${gymFailed(st)}` : ""}
      ${sum.status === "rejected" ? `<h3 class="sub">Рост в упражнениях</h3>${gymFailed(sum)}` : gstGrowth(state.training)}
      ${meas.status === "rejected" ? `<h3 class="sub">Замеры</h3>${gymFailed(meas)}` : measuresCard(state.measures)}
      ${last.status === "rejected" ? `<h3 class="sub">Последние тренировки</h3>${gymFailed(last)}`
        : list.length ? `<h3 class="sub">Последние тренировки</h3>${gymRecent(list)}` : ""}
      ${empty ? "" : `<button class="block with-ico gst-coach" data-gst-coach>${ICONS.chat}<span>Разобрать прогресс с коучем</span></button>`}`;
  } else {
    // Nothing yet: how it works instead of empty blocks. Only when every answer says so.
    const fresh = prog.status === "fulfilled" && !prog.value && last.status === "fulfilled" && !list.length && sum.status === "fulfilled" && !total;
    body = `${gymTop("Сегодня", new Date(`${gymToday()}T12:00`).toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" }))}
      ${w ? workoutBanner(w) : ""}
      ${gymWeek(stats ? stats.calendar.map((c) => c.date) : list.map((x) => x.day), w, list)}
      ${fresh ? `<div class="card wk-steps"><b>Как это устроено</b><ol>
        <li>Составь программу с коучем или начни пустую тренировку</li>
        <li>Отмечай подходы: секундомер и отдых считаются сами</li>
        <li>После — разбор с коучем и прогресс здесь</li></ol></div>` : ""}
      <div id="wk-prog">${wkProg ? programCard() : prog.status === "fulfilled" ? gymProgNew() : gymFailed(prog)}</div>
      ${w ? "" : `<div id="gqs">${gqsCard()}</div>`}
      <div class="wk-quick">
        <button class="with-ico" data-wk-new>${ICONS.plus}<span>Пустая тренировка</span></button>
        <button class="with-ico" data-wk-coach-today>${ICONS.chat}<span>Тренировка на сегодня от коуча</span></button>
      </div>
      ${stats && !fresh ? gstTodayTiles(stats) : ""}
      ${last.status === "rejected" ? `<h3 class="sub">Последние тренировки</h3>${gymFailed(last)}`
        : list.length ? `<div class="gym-sub"><h3 class="sub">Последние тренировки</h3>${list.length > 3 ? '<button class="link" data-gtab-go="stats">Все</button>' : ""}</div>${gymRecent(list.slice(0, 3))}` : ""}`;
  }
  app.innerHTML = `<div id="net-slot">${netBannerHtml()}</div>${body}`;
  if (tab === "programs" && state.gymPg.level === "edit" && gymEd) tabbar.hidden = true;
  gymEdTyping();
  showPickedDay();
  if (tab === "exercises" && (!state.gymEx.list || state.gymEx.stale) && !state.gymEx.error) {
    state.gymEx.stale = false;
    gymExLoad(state.gymEx.q);
  }
  if (tab === "programs") gymPgFetch();
}

// The day the server calls today (the profile's time zone), so the marks agree with the counted weeks;
// the phone's own date until the statistics are here.
const gymToday = () => state.gymStats?.today || isoDate(new Date());

// Monday to Sunday of this week: a filled circle on a day with a workout, a ring around today.
// dates: the days with a finished workout (the stats' calendar, or the recent list without it).
// A day opens its workout's log when the recent list has it (the newest of the day), else «Статистика».
function gymWeek(dates, going, recent = []) {
  const today = gymToday(), now = new Date(`${today}T12:00`);
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const done = new Set(dates);
  if (going?.day) done.add(going.day);
  else if (going) done.add(today);
  const names = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
  const days = names.map((n, i) => {
    const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i), iso = isoDate(d);
    const cls = [done.has(iso) && "done", iso === today && "today", iso > today && "later"].filter(Boolean).join(" ");
    const w = recent.find((x) => x.day === iso);
    const what = `${d.toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" })}${done.has(iso) ? ", была тренировка" : ""}`;
    return `<button class="gym-wd ${cls}" ${w ? `data-workout-open="${w.id}"` : 'data-gtab-go="stats"'} aria-label="${esc(what)}" ${iso > today ? "disabled" : ""}><span>${n}</span><i>${d.getDate()}</i></button>`;
  }).join("");
  return `<div class="card gym-week" role="group" aria-label="Тренировки на этой неделе: ${[...done].filter((d) => d >= isoDate(mon) && d <= today).length}">${days}</div>`;
}

// The picked day's chip in view: the next day may sit past the edge of the row.
function showPickedDay() {
  const row = $(".wk-days"), on = row?.querySelector(".on");
  if (!on) return;
  const over = on.getBoundingClientRect().right - row.getBoundingClientRect().right;
  if (over > 0) row.scrollLeft += over + 4;
}

// ---- «Статистика» (and two tiles of «Сегодня») from /api/training/stats ----

const GST_MODES = [["workouts", "Тренировки"], ["volume", "Объём"]];
const gstOne = (n) => n.toLocaleString("ru-RU", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
// A tonnage: tonnes with one decimal from 1000 kg, kilograms below; [number, unit].
const gstKg = (kg) => (kg >= 1000 ? [gstOne(Math.round(kg / 100) / 10), "т"] : [fmtInt(kg), "кг"]);
const gstSum = (weeks, key) => weeks.slice(-4).reduce((a, w) => a + w[key], 0);
const gstDelta = (d) => (d > 0 ? `+${d}` : d < 0 ? `−${-d}` : "±0");
const gstExAttrs = (e) => `data-gst-ex="${e.id}" data-gst-name="${esc(e.name)}" data-gst-measure="${esc(e.measure)}"`;

// A fresh record in words: { big, unit, what } for the value, prev for the one it beat.
function gstRec(r) {
  const v = r.value, p = r.previous;
  switch (r.kind) {
    case "e1rm": return { big: dec(v), unit: "кг", what: "расчётный максимум", prev: `${dec(p)} кг` };
    case "weight": return { big: dec(v), unit: `кг × ${r.reps}`, what: "лучший вес", prev: `${dec(p)} кг` };
    case "reps": return { big: r0(v), unit: "повт.", what: "лучший подход", prev: `${r0(p)} повт.` };
    case "seconds": { const [b, u] = excTime(v); return { big: b, unit: u.trim(), what: "самое долгое", prev: exFmt("time", p) }; }
    case "distance_km": return { big: dec(v), unit: "км", what: "дистанция", prev: `${dec(p)} км` };
    default: return { big: dec(v), unit: "мин", what: "время", prev: `${dec(p)} мин` };
  }
}

function gstHtml(s) {
  const [kg, kgUnit] = gstKg(gstSum(s.weeks, "volume_kg"));
  const n4 = gstSum(s.weeks, "workouts"), streak = s.totals.streak_weeks;
  const mode = state.gymStatMode || "workouts";
  return `<div class="gst-tiles">
      <div class="card gym-tile ${n4 ? "hot" : ""}"><b>${n4}</b><span>Тренировок за 4 недели</span></div>
      <div class="card gym-tile"><b>${kg}<small>${kgUnit}</small></b><span>Тоннаж за 4 недели</span></div>
      <div class="card gym-tile ${streak ? "hot" : ""}"><b>${streak}</b><span>${plural(streak, "Неделя", "Недели", "Недель")} подряд</span></div>
    </div>
    <h3 class="sub">Календарь</h3>${gstCalendar(s)}
    <h3 class="sub">По неделям</h3>
    <div class="card gst-weeks">
      <div class="seg gst-seg">${GST_MODES.map(([m, l]) => `<button data-gst-mode="${m}" class="${m === mode ? "on" : ""}" aria-pressed="${m === mode}">${l}</button>`).join("")}</div>
      <div id="gst-chart">${gstWeeksChart(s.weeks, mode)}</div>
    </div>
    ${gstMuscles(s.muscles)}
    <h3 class="sub">Новые рекорды</h3>
    ${s.records.length ? `<div class="card gst-recs">${s.records.map((r) => { const x = gstRec(r); return `<button class="gst-rec" ${gstExAttrs(r.exercise)}>
      <span class="grow"><b>${esc(r.exercise.name)}</b><span class="small muted">${x.what} · было ${esc(x.prev)}</span></span>
      <span class="gst-rec-val"><b>${esc(String(x.big))}${x.unit ? `<small> ${esc(x.unit)}</small>` : ""}</b><span class="small muted">${esc(shortDate(r.date))}</span></span></button>`; }).join("")}</div>`
      : '<p class="muted small gym-note">За последние 30 дней рекордов не было</p>'}`;
}

// 12 weeks as columns (Monday on top), a day with a workout filled: brighter from 45 minutes or two workouts.
function gstCalendar(s) {
  const byDay = new Map(s.calendar.map((c) => [c.date, c]));
  const today = s.today || isoDate(new Date()), names = ["пн", "", "ср", "", "пт", "", "вс"];
  const starts = s.weeks.map((w) => new Date(`${w.start}T12:00`));
  const day = (i, r) => isoDate(new Date(starts[i].getFullYear(), starts[i].getMonth(), starts[i].getDate() + r));
  // A month's name over the week its 1st falls in; over the first week too, unless the next one has a name.
  const firstOf = starts.map((_, i) => [0, 1, 2, 3, 4, 5, 6].map((r) => day(i, r)).find((d) => d.endsWith("-01")));
  const month = (iso) => new Date(`${iso}T12:00`).toLocaleDateString("ru-RU", { month: "short" }).replace(".", "");
  const heads = starts.map((_, i) => {
    const m = firstOf[i] ? month(firstOf[i]) : i === 0 && !firstOf[1] ? month(day(0, 0)) : "";
    return `<span class="gst-m">${m}</span>`;
  }).join("");
  let cells = "";
  for (let r = 0; r < 7; r++) {
    cells += `<span class="gst-wd">${names[r]}</span>`;
    for (let i = 0; i < starts.length; i++) {
      const d = day(i, r), c = byDay.get(d);
      const cls = [c && (c.minutes >= 45 || c.workouts > 1 ? "hi" : "lo"), d === today && "today", d > today && "later"].filter(Boolean).join(" ");
      cells += `<i class="gst-d ${cls}"></i>`;
    }
  }
  const n = s.calendar.length;
  return `<div class="card gst-cal-card">
    <div class="gst-cal" role="img" aria-label="Календарь за 12 недель: ${n} ${plural(n, "день", "дня", "дней")} с тренировками"><span></span>${heads}${cells}</div>
    <p class="muted small gst-cap">${n} ${plural(n, "день", "дня", "дней")} с тренировками за 12 недель</p></div>`;
}

// Bars over 12 weeks: workouts, or the volume in tonnes; the value over each bar, no axis.
function gstWeeksChart(weeks, mode) {
  const vol = mode === "volume";
  const val = (w) => (vol ? w.volume_kg / 1000 : w.workouts);
  const label = (v) => (vol ? gstOne(Math.max(0.1, Math.round(v * 10) / 10)).replace(/,0$/, "") : String(v));
  const W = 320, H = 116, top = 14, bottom = 18, n = weeks.length, base = H - bottom;
  const max = Math.max(vol ? 1 : 3, ...weeks.map(val));
  const slot = W / n, bw = Math.min(18, slot - 6);
  const bars = weeks.map((w, i) => {
    const v = val(w), x = i * slot + (slot - bw) / 2, h = v ? Math.max(3, (base - top) * (v / max)) : 0;
    return `<g class="b">${h ? `<rect x="${x}" y="${base - h}" width="${bw}" height="${h}" rx="${Math.min(4, h / 2)}"><title>${esc(shortDate(w.start))}: ${w.workouts} ${plural(w.workouts, "тренировка", "тренировки", "тренировок")} · ${w.minutes} мин · ${fmtInt(w.volume_kg)} кг</title></rect>
      <text x="${x + bw / 2}" y="${base - h - 3}" text-anchor="middle">${label(v)}</text>` : ""}</g>`;
  }).join("");
  const tick = (i, anchor) => `<text x="${anchor === "start" ? i * slot : (i + 1) * slot}" y="${H - 4}" text-anchor="${anchor}">${esc(shortDate(weeks[i].start))}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${vol ? "Объём по неделям, в тоннах" : "Тренировок в неделю"}">
    <line class="base" x1="0" x2="${W}" y1="${base}" y2="${base}"/>${bars}${tick(0, "start")}${tick(n - 1, "end")}</svg>
    <p class="muted small gst-cap">${vol ? "Объём в неделю, тонн: вес × повторы" : "Тренировок в неделю"}</p>`;
}

function gstMuscles(list) {
  if (!list.length) return "";
  const max = Math.max(...list.map((m) => m.sets), 1);
  return `<h3 class="sub">Подходы по мышцам за 4 недели</h3>
    <div class="card gst-mus">${list.map((m) => `<div class="gst-mrow">
      <span class="gst-mname">${esc(m.muscle)}</span>
      <span class="gst-bar"><i style="width:${(m.sets / max) * 100}%"></i></span>
      <b>${m.sets}</b><span class="small muted gst-mdelta" title="к прошлым 4 неделям">${gstDelta(m.sets - m.prev_sets)}</span></div>`).join("")}
    <p class="muted small gst-cap">Справа — изменение к 4 неделям до этого</p></div>`;
}

// Exercises done twice or more in 90 days (/api/training/summary), first and last value; tap opens the card.
function gstGrowth(t) {
  if (!t?.exercises?.length) return "";
  return `<h3 class="sub">Рост в упражнениях</h3>
    <div class="card"><div class="ex-progress">${t.exercises.map((e) => `<button class="ex-prog" ${gstExAttrs(e)}>
      <span class="grow">${esc(e.name)}</span>
      <span class="ex-prog-val ${trendCls(e.first, e.last)}">${e.first === e.last ? exFmt(e.measure, e.last) : `${exFmt(e.measure, e.first).replace(/ \S+$/, "")} → ${exFmt(e.measure, e.last)}`}</span>
      <span class="muted">${ICONS.right}</span></button>`).join("")}</div>
    <p class="muted small gst-cap">За 90 дней, у силовых — расчётный максимум на 1 повтор.</p></div>`;
}

// «Сегодня»: this week's volume against the last one, and the latest record.
function gstTodayTiles(s) {
  const [now, before] = [s.weeks.at(-1), s.weeks.at(-2)];
  let first;
  if (now.volume_kg > 0) {
    const [kg, unit] = gstKg(now.volume_kg);
    const pct = before?.volume_kg > 0 ? Math.round((now.volume_kg / before.volume_kg - 1) * 100) : null;
    first = `<div class="card gym-tile gst-tile hot"><b>${kg}<small>${unit}</small></b><span>Объём за неделю</span>
      ${pct != null ? `<em>${gstDelta(pct)} % к прошлой</em>` : ""}</div>`;
  } else {
    first = `<div class="card gym-tile gst-tile ${now.workouts ? "hot" : ""}"><b>${now.workouts}</b><span>Тренировок за неделю</span></div>`;
  }
  const r = s.records[0];
  let second;
  if (r) {
    const x = gstRec(r);
    second = `<button class="card gym-tile gst-tile gst-tile-rec" ${gstExAttrs(r.exercise)}><b>${esc(String(x.big))}${x.unit ? `<small>${esc(x.unit)}</small>` : ""}</b>
      <span>Последний рекорд</span><em>${esc(r.exercise.name)} · ${esc(shortDate(r.date))}</em></button>`;
  } else {
    const n = s.totals.streak_weeks;
    second = `<div class="card gym-tile gst-tile ${n ? "hot" : ""}"><b>${n}</b><span>${plural(n, "Неделя", "Недели", "Недель")} подряд</span></div>`;
  }
  return `<div class="gym-tiles">${first}${second}</div>`;
}

function gymSwitch(tab) {
  if (state.view !== "training" || !state.trainingTab || !GYM_TABS.some(([id]) => id === tab)) return;
  // The tab bar always lands on a sub-tab's first level: a program or the editor pushed onto the history goes.
  const depth = history.state?.gymDepth || 0;
  Object.assign(state.gymPg, { level: "list", id: null });
  state.gymTab = tab;
  if (tab === "exercises" && state.gymEx?.error) state.gymEx.error = ""; // try the list again
  if (tab === "programs") Object.assign(state.gymPg, { listStale: true, listError: "" });
  if (tab === "exercises") state.gymEx.stale = true;
  renderTraining();
  window.scrollTo(0, 0);
  if (depth) history.go(-depth);
}

// ---- «Упражнения»: the catalog by name from the server, by muscle here ----

function gymExLoad(q) {
  clearTimeout(gymExTimer);
  gymExTimer = setTimeout(async () => {
    let found;
    try { found = await api(`/api/exercises?q=${encodeURIComponent(q)}`); } catch (err) {
      if (state.gymEx.q !== q) return;
      if (err.status === 401) return renderAuth();
      if (err.status === 0 && !q && state.gymEx.list) return; // the full list on screen stays; the banner says there is no network
      state.gymEx.error = gymFail(err, "список");
      return gymExPaint();
    }
    if (state.gymEx.q !== q) return;
    const same = !state.gymEx.error && JSON.stringify(found) === JSON.stringify(state.gymEx.list);
    Object.assign(state.gymEx, { list: found, error: "" });
    if (!same) gymExPaint(); // the list on screen was the stale one: repainted only when it changed
  }, q ? 250 : 0);
}

function gymExPaint() {
  const box = $("#gex-list");
  if (box && state.view === "training" && state.gymTab === "exercises") box.innerHTML = gymExHtml();
}

// «Все» and a chip per muscle group; attr carries the group ("" for all).
const muscleChips = (attr, on) => `<div class="gym-chips">${[["", "Все"], ...MUSCLES.map((m) => [m, m])]
  .map(([v, l]) => `<button class="chip-btn ${on === v ? "on" : ""}" ${attr}="${esc(v)}">${esc(l)}</button>`).join("")}</div>`;

function gymExHtml() {
  return gymExListHtml(state.gymEx, "data-gex", ICONS.right);
}

// A catalog list (the «Упражнения» sub-tab, the editor's picker): recent first and by muscle, or flat when filtered.
function gymExListHtml({ list, q, muscle, error }, attr, mark) {
  if (error) return `<p class="muted small wk-fail">${esc(error)}</p>`;
  if (!list) return '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
  const row = (e) => `<button class="ex-row gym-ex" ${attr}="${e.id}"><span class="grow"><b>${esc(e.name)}</b>
    <span class="small muted">${esc(e.muscle)} · ${esc(e.equipment)}${e.own ? " · моё" : ""}</span></span><span class="muted">${mark}</span></button>`;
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
    <div id="exc-hist"><div class="skeleton"></div></div>
    <button class="block with-ico exc-coach" data-exc-coach="${esc(name)}">${ICONS.chat}<span>Обсудить с коучем</span></button>`);
  const paint = (sel, html) => { const box = $(sel); if (box && seq === excSeq) box.innerHTML = html; };
  const auth = () => { if (seq === excSeq) closeSheet(); renderAuth(); };
  const fail = gymFailP;
  const card = (c, stale) => {
    paint("#exc-meta", esc([c.muscle, c.equipment, c.own && "моё"].filter(Boolean).join(" · ")));
    paint("#exc-main", (stale ? '<p class="muted small exc-none">Нет сети — карточка с прошлого раза, рекорды могли измениться</p>' : "")
      + excRecordsHtml(c.measure, c.records) + excPhotosHtml(c.images, name) + excGuideHtml(c.guide));
  };
  // Each block lives through the other's request failing. The card as last seen is kept on the
  // device: with no network it is shown instead (its photos come from the service worker's cache).
  api(`/api/exercises/${id}`).then((c) => { store(`exc-${id}`, c); card(c); }, (err) => {
    if (err.status === 401) return auth();
    const saved = err.status === 0 ? readStored(`exc-${id}`, null) : null;
    if (saved) card(saved, true);
    else paint("#exc-main", fail(err, "этот блок"));
  });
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

// The two ends of the movement, side by side, numbered: which of them is the start differs between
// exercises. An exercise without photos has none of this.
function excPhotosHtml(list, name) {
  if (!list?.length) return "";
  const two = list.length === 2;
  return `<div class="exc-photos">${list.map((src, i) => `<figure><img src="${esc(src)}" alt="${esc(two ? `${name}: положение ${i + 1}` : name)}" loading="lazy" width="640" height="427">
    ${two ? `<figcaption>${i + 1}</figcaption>` : ""}</figure>`).join("")}</div>`;
}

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

// ---- «Программы»: the library, one program, the editor ----
// Three levels, each a history entry on #training (state { gymProg: id } / { gymEdit: id | "new" },
// with gymDepth: how many of ours sit on top of the sub-tab), so Android's Back goes one level up.
// state.gymPg: { level: "list" | "prog" | "edit", id, list, listError, prog, progError }.

let gymEd = null;        // the editor: { id, from, name, goal, days: [{ id, name, exercises: [item] }], base, bad }
let gymEdPending = null; // the editor waiting for «Продолжить черновик» / «Начать заново»
let gymPick = null;      // the exercise picker in the editor: { day, q, muscle, list, error }
let gymPickTimer = null;
let gymParamRest = null; // the rest picked in the open parameters sheet

const GYM_MAX_DAYS = 7, GYM_MAX_EX = 15;
// A new exercise's targets until the user sets its own.
const GED_DEFAULTS = {
  weight_reps: { sets: 3, reps_min: 8, reps_max: 12, rest_s: 90 },
  reps: { sets: 3, reps_min: 10, reps_max: 15, rest_s: 60 },
  time: { sets: 3, seconds: 45, rest_s: 60 },
  distance: { sets: 1, seconds: 1800, rest_s: 60 },
};
const gymSubTop = (title, back, attr) => gymHead(title, "", [attr, back]);

function gymProgramsHtml() {
  const pg = state.gymPg;
  if (pg.level === "edit" && gymEd) return gymEdHtml();
  if (pg.level === "prog") return gymPgProgHtml();
  const empty = pg.list && !pg.list.length;
  return `${gymTop("Программы")}
    ${empty ? "" : `<button class="block with-ico gpl-new" data-gpl-new>${ICONS.plus}<span>Новая программа</span></button>
      ${gymDrafts().new ? '<button class="link gpl-draft" data-gpl-hand>Продолжить черновик новой программы</button>' : ""}`}
    <div id="gpl-box">${gymPgListHtml()}</div>`;
}

function gymPgListHtml() {
  const { list, listError } = state.gymPg;
  if (listError) return `<p class="muted small wk-fail">${esc(listError)}</p>`;
  if (!list) return '<div class="skeleton"></div><div class="skeleton"></div>';
  if (!list.length) return `<div class="card wk-prog-new">
    <div class="row tight"><span class="wk-banner-ico">${ICONS.list}</span><b class="grow">Пока ни одной программы</b></div>
    <p class="muted small">Собери дни и упражнения сам или попроси коуча — он спросит цель, дни и оборудование.</p>
    ${gymNewChoices()}</div>`;
  const drafts = gymDrafts(); // unsaved edits kept on this device, by program id
  return list.map((p) => `<button class="card gpl-card${p.active ? " on" : ""}" data-gpl-open="${p.id}">
    <span class="grow"><b>${esc(p.name)}</b><span class="small muted">${daysWord(p.days.length)}${p.days.length ? ` · ${esc(p.days.map((d) => d.name).join(", "))}` : ""}</span></span>
    ${drafts[p.id] ? '<span class="gpl-badge draft">Черновик</span>' : ""}${p.active ? '<span class="gpl-badge">Активная</span>' : ""}<span class="muted">${ICONS.right}</span></button>`).join("");
}

const gymNewChoices = () => `<div class="gpl-choices">
  <button class="primary block with-ico" data-gpl-hand>${ICONS.pencil}<span>Собрать вручную</span></button>
  <button class="block with-ico" data-gpl-coach>${ICONS.chat}<span>Составить с коучем</span></button></div>`;

function gymPgProgHtml() {
  const { prog: p, progError } = state.gymPg;
  const head = gymSubTop(p?.name || "Программа", "Программы", "data-gpl-back");
  if (progError) return `${head}<p class="muted small wk-fail">${esc(progError)}</p>`;
  if (!p) return `${head}<div class="skeleton"></div><div class="skeleton"></div>`;
  return `${head}
    <div class="gpl-meta">${p.active ? '<span class="gpl-badge">Активная</span>' : ""}<span class="muted small">${daysWord(p.days.length)}</span></div>
    ${p.goal ? `<p class="muted small gpl-goal">${esc(p.goal)}</p>` : ""}
    ${p.days.map((d) => `<div class="card wk-prog gpl-day">
      <div class="row between"><b>${esc(d.name)}</b><span class="muted small">${p.active && d.id === p.next_day_id ? "следующий" : d.last_done ? `был ${shortDate(d.last_done)}` : ""}</span></div>
      <ul class="act-items wk-prog-list">${d.exercises.map(progItem).join("")}</ul>
      ${p.active ? `<button class="${d.id === p.next_day_id ? "primary " : ""}block" data-wk-day-start="${d.id}">Начать: ${esc(d.name)}</button>` : ""}
    </div>`).join("")}
    <div class="gpl-actions">
      ${p.active ? "" : '<button class="primary block" data-gpl-activate>Сделать активной</button>'}
      <button class="block with-ico" data-gpl-edit ${state.gymPg.progBusy === p.id ? "disabled" : ""}>${ICONS.pencil}<span>Изменить</span></button>
      ${p.active ? `<button class="block with-ico" data-wk-prog-edit>${ICONS.chat}<span>Изменить с коучем</span></button>` : ""}
      <button class="link gpl-delete" data-gpl-delete>Удалить программу</button>
    </div>`;
}

// The data of the level shown, fetched once per level (again when stale: the one on screen stays meanwhile,
// and is repainted only when the answer differs); an answer for a level since left is dropped.
const gymProgSeen = new Map(); // program id → the last answer, shown at once when the program is opened again
function gymPgFetch() {
  const pg = state.gymPg;
  const paint = () => { if (!pg.auth && state.gymPg === pg && state.view === "training" && state.gymTab === "programs" && !gymEdShown()) renderTraining(); };
  const failed = (err, key, what) => { if (err.status === 401) { pg.auth = true; return renderAuth(); } pg[key] = err.status === 404 ? "Программа не найдена" : gymFail(err, what); };
  // A stale copy that cannot be refreshed stays as it is, without an error over it.
  const stale = (err, key, what, had) => (had && err.status === 0 ? undefined : failed(err, key, what));
  if (pg.level === "list" && (!pg.list || pg.listStale) && !pg.listError && !pg.listBusy) {
    const had = pg.list, before = JSON.stringify(had);
    Object.assign(pg, { listBusy: true, listStale: false });
    let changed = true;
    api("/api/programs").then((list) => { changed = JSON.stringify(list) !== before; pg.list = list; }, (err) => {
      changed = !(had && err.status === 0);
      if (!had || err.status !== 0) pg.list = null;
      stale(err, "listError", "список", had);
    }).finally(() => { pg.listBusy = false; if (pg.level === "list" && changed) paint(); });
  }
  if (pg.level === "prog" && pg.id && (pg.prog?.id !== pg.id || pg.progStale) && !pg.progError && pg.progBusy !== pg.id) {
    const id = (pg.progBusy = pg.id), had = pg.prog?.id === id ? pg.prog : null, before = JSON.stringify(had);
    pg.progStale = false;
    let changed = true;
    api(`/api/programs/${id}`).then((p) => {
      gymProgSeen.set(id, p);
      if (pg.id !== id) return;
      changed = JSON.stringify(p) !== before;
      pg.prog = p;
    }, (err) => {
      if (pg.id !== id) return;
      changed = !(had && err.status === 0);
      if (err.status !== 0 || !had) { pg.prog = null; stale(err, "progError", "программа", null); }
    }).finally(() => {
      pg.progBusy = null;
      if (pg.level !== "prog" || pg.id !== id) return;
      // «Изменить» waits for the fresh copy: the editor opened on an older one would save it back.
      if (changed) paint(); else $("[data-gpl-edit]")?.removeAttribute("disabled");
    });
  }
}

// ---- moving between the levels ----

function gymPgFromHistory() {
  const s = history.state || {};
  if (s.gymEdit != null) return { level: "edit", id: s.gymEdit === "new" ? null : s.gymEdit };
  if (s.gymProg != null) return { level: "prog", id: s.gymProg };
  return { level: "list", id: null };
}

function gymPgShow(level, id = null) {
  const pg = state.gymPg;
  if (level === "prog" && pg.id !== id) Object.assign(pg, { prog: gymProgSeen.get(id) || null, progStale: true, progError: "" });
  if (level === "list") pg.listError = "";
  Object.assign(pg, { level, id });
  state.gymTab = "programs";
  renderTraining();
  window.scrollTo(0, 0);
}

function gymPgPush(level, id) {
  const depth = (history.state?.gymDepth || 0) + 1;
  history.pushState(level === "edit" ? { gymEdit: id ?? "new", gymDepth: depth } : { gymProg: id, gymDepth: depth }, "", "#training");
  if (level === "prog") Object.assign(state.gymPg, { progStale: true, progError: "" }); // opened anew: fresh data (the last copy shown meanwhile)
  gymPgShow(level, id);
}

// One level up: through the history when the level is ours on it, so Back and the button agree.
function gymPgUp() {
  if (history.state?.gymDepth) return history.back();
  const { level } = state.gymPg;
  if (level === "edit" && gymEd?.id && gymEd.from === "prog") return gymPgShow("prog", gymEd.id);
  gymPgShow("list");
}

function gymPgOpen(id) {
  if (state.gymPg.level === "list") gymPgPush("prog", id);
}

function gymPgNewSheet() {
  openSheet(`<div class="row between"><h2>Новая программа</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <p class="muted small">Собери дни и упражнения сам или попроси коуча — он спросит цель, дни и оборудование и составит план.</p>
    ${gymNewChoices()}`);
}

// After a save, an activation or a delete: «Сегодня» and the library are fetched again (loadTraining
// keeps the sub-tab and the level), the program as the server answered is shown at once.
function gymPgReload(p) {
  if (state.view !== "training") return;
  loadTraining();
  if (!p) return;
  gymProgSeen.set(p.id, p);
  Object.assign(state.gymPg, { prog: p, id: p.id, progStale: false });
  // loadTraining drew the screen from what it had: the program as the server answered, at once.
  if (state.gymTab === "programs" && state.gymPg.level === "prog" && !gymEdShown()) renderTraining();
}

async function gymPgActivate(btn) {
  const id = state.gymPg.prog?.id;
  if (!id) return;
  btn.disabled = true;
  try {
    const p = await api(`/api/programs/${id}/activate`, { method: "POST" });
    toast("Теперь это активная программа");
    gymPgReload(p);
    if (state.gymPg.level === "prog") renderTraining();
  } catch (err) {
    btn.disabled = false;
    if (err.status === 401) return renderAuth();
    toast(err.status === 0 ? "Нужна сеть" : err.message);
  }
}

async function gymPgDelete(btn) {
  const p = state.gymPg.prog;
  if (!p || !confirm(`Удалить программу «${p.name}»? Тренировки, сделанные по ней, останутся в дневнике.`)) return;
  btn.disabled = true;
  try {
    await api(`/api/programs/${p.id}`, { method: "DELETE" });
    toast("Программа удалена");
    gymEdDropDraft(p.id);
    Object.assign(state.gymPg, { level: "list", id: null });
    gymPgReload();
    if (history.state?.gymDepth) history.back();
  } catch (err) {
    btn.disabled = false;
    if (err.status === 401) return renderAuth();
    toast(err.status === 0 ? "Нужна сеть" : err.message);
  }
}

// ---- the editor: a draft kept on this device until saved or cancelled ----

const gymEdShown = () => state.view === "training" && state.gymTab === "programs" && state.gymPg?.level === "edit" && !!gymEd && !!document.getElementById("ged");
const gymEdKey = (id) => id ?? "new";
const gymEdSig = (ed) => JSON.stringify({ name: ed.name, goal: ed.goal, days: ed.days });
const gymEdDirty = () => !!gymEd && gymEdSig(gymEd) !== gymEd.base;

function gymEdItem(e, x = {}) {
  return { exercise: { id: e.id, name: e.name, muscle: e.muscle, equipment: e.equipment, measure: e.measure },
    sets: 1, reps_min: null, reps_max: null, weight_kg: null, seconds: null, distance_km: null, rest_s: 90, note: "",
    ...GED_DEFAULTS[e.measure], ...x };
}

function gymEdFrom(p) {
  const ed = { id: p?.id ?? null, name: p?.name || "", goal: p?.goal || "",
    days: p ? p.days.map((d) => ({ id: d.id, name: d.name, exercises: d.exercises.map((pe) => gymEdItem(pe.exercise, {
      sets: pe.sets, reps_min: pe.reps_min, reps_max: pe.reps_max, weight_kg: pe.weight_kg, seconds: pe.seconds,
      distance_km: pe.distance_km, rest_s: pe.rest_s, note: pe.note || "" })) }))
      : [{ id: null, name: "", exercises: [] }] };
  ed.base = gymEdSig(ed);
  return ed;
}

// A draft per program (and one for a new one): { key: { at, ed } }, the newest GYM_DRAFTS kept.
const GYM_DRAFTS = 8;
function gymDrafts() {
  const all = readStored("gym-drafts", null);
  if (all) return all;
  const old = readStored("gym-draft", null); // the only draft of the earlier versions
  return old?.key != null && old.ed ? { [old.key]: { at: old.at, ed: old.ed } } : {};
}
function gymDraftPut(key, draft) {
  const all = gymDrafts();
  if (!draft && !(key in all)) return;
  if (draft) all[key] = draft;
  else delete all[key];
  store("gym-drafts", Object.fromEntries(Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, GYM_DRAFTS)));
  store("gym-draft", null);
}
function gymEdStash() {
  if (!gymEd) return;
  gymDraftPut(gymEdKey(gymEd.id), gymEdDirty() ? { at: Date.now(), ed: { id: gymEd.id, name: gymEd.name, goal: gymEd.goal, days: gymEd.days } } : null);
}
const gymEdDropDraft = (id) => gymDraftPut(gymEdKey(id), null);

// p: the program to edit, null for a new one; from: the level it was opened from.
function gymEdOpen(p, from) {
  const fresh = gymEdFrom(p);
  const saved = gymDrafts()[gymEdKey(fresh.id)];
  if (saved?.ed?.days && gymEdSig(saved.ed) !== fresh.base) {
    gymEdPending = { fresh, saved, from };
    const when = new Date(saved.at).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    return openSheet(`<div class="row between"><h2>Есть черновик</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
      <p class="muted small">${p ? "Эту программу ты уже начинал менять" : "Новую программу ты уже начинал собирать"} — ${esc(when)}, правки не сохранены.</p>
      <div class="gpl-choices"><button class="primary block" data-ged-resume>Продолжить черновик</button>
      <button class="block" data-ged-fresh>Начать заново</button></div>`);
  }
  gymEdStart(fresh, from);
}

function gymEdStart(ed, from) {
  gymEd = { ...ed, from, bad: [] };
  gymPgPush("edit", ed.id);
}

function gymEdHtml() {
  return `<header class="top gym-head">
      <div class="gym-head-row"><button class="gym-exit" data-ged-back>${ICONS.left}<span>Назад</span></button></div>
      <h1>${gymEd.id ? "Изменить программу" : "Новая программа"}</h1>
    </header>
    <div id="ged">${gymEdBodyHtml()}</div>
    <div class="ged-space"></div>
    <div class="ged-bar"><button class="primary block" data-ged-save>Сохранить</button><button class="link" data-ged-cancel>Отмена</button></div>`;
}

function gymEdBodyHtml() {
  const ed = gymEd, n = ed.days.length;
  return `<label for="ged-name">Название</label>
    <input id="ged-name" class="ged-name" maxlength="60" value="${esc(ed.name)}" placeholder="Например, Фулбади 3 дня" autocomplete="off" enterkeyhint="done">
    <label for="ged-goal">Цель и условия</label>
    <textarea id="ged-goal" class="ged-goal" rows="2" maxlength="300" placeholder="Например: масса, 3 дня в неделю, зал">${esc(ed.goal)}</textarea>
    ${ed.days.map((d, i) => `<div class="card ged-day${ed.bad.includes(i) ? " bad" : ""}" data-ged-day="${i}">
      <div class="ged-day-head">
        <input class="ged-day-name" data-ged-day-name="${i}" maxlength="60" value="${esc(d.name)}" placeholder="День ${i + 1}" aria-label="Название дня ${i + 1}" autocomplete="off" enterkeyhint="done">
        <button class="ghost" data-ged-day-move="${i}:-1" aria-label="Поднять день" ${i ? "" : "disabled"}>${ICONS.up}</button>
        <button class="ghost ged-down" data-ged-day-move="${i}:1" aria-label="Опустить день" ${i < n - 1 ? "" : "disabled"}>${ICONS.up}</button>
        <button class="ghost" data-ged-day-del="${i}" aria-label="Удалить день" ${n > 1 ? "" : "disabled"}>${ICONS.trash}</button>
      </div>
      ${ed.bad.includes(i) ? '<p class="small ged-warn">В этом дне нет упражнений — добавь хотя бы одно или удали день</p>' : ""}
      ${d.exercises.map((x, j) => `<div class="ged-ex">
        <button class="ged-ex-main" data-ged-ex="${i}:${j}"><span class="grow"><b>${esc(x.exercise.name)}</b>
          <span class="small muted">${esc([progTarget(x), x.exercise.measure !== "distance" && x.rest_s ? `отдых ${restLabel(x.rest_s)}` : "", x.note].filter(Boolean).join(" · "))}</span></span></button>
        <button class="ghost" data-ged-ex-move="${i}:${j}:-1" aria-label="Выше" ${j ? "" : "disabled"}>${ICONS.up}</button>
        <button class="ghost ged-down" data-ged-ex-move="${i}:${j}:1" aria-label="Ниже" ${j < d.exercises.length - 1 ? "" : "disabled"}>${ICONS.up}</button>
        <button class="ghost" data-ged-ex-del="${i}:${j}" aria-label="Убрать упражнение">${ICONS.close}</button>
      </div>`).join("")}
      ${d.exercises.length < GYM_MAX_EX ? `<button class="ghost-line block with-ico ged-add" data-ged-add-ex="${i}">${ICONS.plus}<span>Добавить упражнение</span></button>` : ""}
    </div>`).join("")}
    ${n < GYM_MAX_DAYS ? `<button class="block with-ico ged-add-day" data-ged-add-day>${ICONS.plus}<span>Добавить день</span></button>` : ""}`;
}

function gymEdPaint() {
  const box = document.getElementById("ged");
  if (box && gymEd) box.innerHTML = gymEdBodyHtml();
}

// A structural change: kept as a draft, drawn again.
function gymEdChanged() {
  gymEdStash();
  gymEdPaint();
}

const gymSwap = (list, i, d) => {
  const j = i + d;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
};

function gymEdDelDay(i) {
  const d = gymEd.days[i];
  if (gymEd.days.length < 2) return;
  if (d.exercises.length && !confirm(`Удалить «${d.name || `День ${i + 1}`}» вместе с упражнениями?`)) return;
  gymEd.days.splice(i, 1);
  gymEd.bad = [];
  gymEdChanged();
}

function gymEdAddDay() {
  if (gymEd.days.length >= GYM_MAX_DAYS) return;
  gymEd.days.push({ id: null, name: "", exercises: [] });
  gymEdChanged();
  document.querySelector(`[data-ged-day="${gymEd.days.length - 1}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

function gymEdLeave(cancel) {
  if (cancel) {
    if (gymEdDirty() && !confirm("Отменить правки? Черновик удалится.")) return;
    gymEdDropDraft(gymEd.id);
    gymEd.base = gymEdSig(gymEd); // nothing left to keep
  }
  gymPgUp();
}

async function gymEdSave(btn) {
  const ed = gymEd;
  ed.name = ed.name.trim();
  if (!ed.name) {
    toast("Назови программу");
    return document.getElementById("ged-name")?.focus();
  }
  ed.bad = ed.days.flatMap((d, i) => (d.exercises.length ? [] : [i]));
  if (ed.bad.length) {
    gymEdPaint();
    const d = ed.days[ed.bad[0]];
    toast(ed.bad.length > 1 ? "В некоторых днях нет упражнений" : `В дне «${d.name || `День ${ed.bad[0] + 1}`}» нет упражнений`);
    return document.querySelector(`[data-ged-day="${ed.bad[0]}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  const json = { name: ed.name, goal: ed.goal.trim(), days: ed.days.map((d) => ({ id: d.id, name: d.name.trim(), exercises: d.exercises.map((x) => ({
    exercise_id: x.exercise.id, sets: x.sets, reps_min: x.reps_min, reps_max: x.reps_max, weight_kg: x.weight_kg, seconds: x.seconds,
    distance_km: x.distance_km, rest_s: x.rest_s, note: x.note })) })) };
  btn.disabled = true;
  let p;
  try {
    p = await api(ed.id ? `/api/programs/${ed.id}` : "/api/programs", { method: ed.id ? "PUT" : "POST", json });
  } catch (err) {
    btn.disabled = false;
    if (err.status === 401) return renderAuth();
    return toast(err.status === 0 ? "Нужна сеть — черновик останется на телефоне" : err.message);
  }
  gymEdDropDraft(ed.id);
  if (gymEd === ed) gymEd = null;
  toast(ed.id ? "Программа сохранена" : p.active ? "Программа создана — она активная" : "Программа создана");
  // Left the editor while it was saving: only the data is fetched again.
  if (state.view !== "training" || state.gymPg?.level !== "edit" || history.state?.gymEdit == null) return gymPgReload();
  Object.assign(state.gymPg, { level: "prog", id: p.id });
  if (ed.from === "prog" && ed.id && history.state.gymDepth > 1) {
    gymPgReload(p);
    return history.back(); // to the program's own entry under the editor's
  }
  history.replaceState({ gymProg: p.id, gymDepth: history.state.gymDepth || 1 }, "", "#training");
  gymPgReload(p);
  renderTraining();
  window.scrollTo(0, 0);
}

// ---- the editor's sheets: an exercise's targets, the exercise picker ----

const GED_LIMITS = { sets: ["Подходы", 1, 10, true], reps_min: ["Повторы", 0, 100, true], reps_max: ["Повторы", 0, 100, true],
  weight_kg: ["Вес", 0, 500, false], seconds: ["Время", 0, 7200, true], minutes: ["Минуты", 0, 120, true], distance_km: ["Км", 0, 200, false] };

function gymEdParams(i, j) {
  const x = gymEd?.days[i]?.exercises[j];
  if (!x) return;
  const m = x.exercise.measure;
  gymParamRest = x.rest_s;
  const f = (key, label, value, mode = "numeric") => `<label class="ged-f"><span>${label}</span>
    <input data-gp="${key}" inputmode="${mode}" value="${esc(value ?? "")}" autocomplete="off" enterkeyhint="done"></label>`;
  openSheet(`<div class="row between"><h2>${esc(x.exercise.name)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="ged-params" data-ged-params="${i}:${j}">
      ${m !== "distance" ? f("sets", "Подходы", x.sets) : ""}
      ${m === "weight_reps" || m === "reps" ? `<div class="ged-pair">${f("reps_min", "Повторы от", x.reps_min)}${f("reps_max", "до", x.reps_max)}</div>` : ""}
      ${m === "weight_reps" ? f("weight_kg", "Вес, кг", dec(x.weight_kg), "decimal") : ""}
      ${m === "time" ? f("seconds", "Секунды в подходе", x.seconds) : ""}
      ${m === "distance" ? `<div class="ged-pair">${f("minutes", "Минуты", x.seconds != null ? r0(x.seconds / 60) : "")}${f("distance_km", "Километры", dec(x.distance_km), "decimal")}</div>` : ""}
      ${m !== "distance" ? `<label>Отдых между подходами</label>
        <div class="seg seg4">${REST_CHOICES.map((s) => `<button type="button" data-ged-rest="${s}" class="${x.rest_s === s ? "on" : ""}">${restLabel(s)}</button>`).join("")}</div>` : ""}
      <label class="ged-f"><span>Заметка</span><input data-gp="note" maxlength="200" value="${esc(x.note)}" placeholder="Например, локти ближе к корпусу" autocomplete="off" enterkeyhint="done"></label>
      <button class="primary block ged-ok" data-ged-params-ok="${i}:${j}">Готово</button>
    </div>`);
}

function gymEdParamsApply(i, j) {
  const x = gymEd?.days[i]?.exercises[j];
  if (!x) return closeSheet();
  const v = {};
  for (const input of sheetBody.querySelectorAll("[data-gp]")) {
    const key = input.dataset.gp;
    if (key === "note") { v.note = input.value.trim().replace(/\s+/g, " ").slice(0, 200); continue; }
    const n = num(input.value), [label, lo, hi, int] = GED_LIMITS[key];
    if (n != null && (Number.isNaN(n) || n < lo || n > hi || (int && !Number.isInteger(n)))) {
      input.focus();
      return toast(`${label}: ${int ? "целое число " : ""}от ${lo} до ${hi}`);
    }
    v[key] = n || null;
  }
  if ("sets" in v && !v.sets) return toast("Подходы: от 1 до 10");
  if ("minutes" in v) { v.seconds = v.minutes ? v.minutes * 60 : null; delete v.minutes; }
  if ("reps_min" in v) { // like the server: one of the two fills the other, the smaller first
    let lo = v.reps_min ?? v.reps_max, hi = v.reps_max ?? v.reps_min;
    if (lo != null && lo > hi) [lo, hi] = [hi, lo];
    Object.assign(v, { reps_min: lo, reps_max: hi });
  }
  Object.assign(x, v, { rest_s: gymParamRest });
  closeSheet();
  gymEdChanged();
}

function gymPickOpen(day) {
  gymPick = { day, q: "", muscle: "", list: null, error: "" };
  openSheet(`<div class="row between"><h2>Добавить упражнение</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <span class="search-field">${ICONS.search}<input id="gpk-q" type="search" placeholder="Найти упражнение" aria-label="Найти упражнение" autocomplete="off" enterkeyhint="search"></span>
    ${muscleChips("data-gpk-muscle", "")}
    <div id="gpk-list">${gymPickHtml()}</div>`);
  gymPickLoad("");
}

function gymPickLoad(q) {
  clearTimeout(gymPickTimer);
  const pick = gymPick;
  gymPickTimer = setTimeout(async () => {
    try {
      const found = await api(`/api/exercises?q=${encodeURIComponent(q)}`);
      if (gymPick !== pick || pick.q !== q) return;
      Object.assign(pick, { list: found, error: "" });
    } catch (err) {
      if (gymPick !== pick || pick.q !== q) return;
      if (err.status === 401) { closeSheet(); return renderAuth(); }
      pick.error = gymFail(err, "список");
    }
    gymPickPaint();
  }, q ? 250 : 0);
}

// «Создать «…»» under a list, when no exercise in it is called what is typed.
function exNewButton({ q, list }, attr) {
  const key = q.trim().toLowerCase();
  if (!list || !key || list.some((e) => e.name.toLowerCase() === key)) return "";
  return `<button class="ghost-line block with-ico ex-new-btn" ${attr}>${ICONS.plus}<span>Создать «${esc(q.trim())}»</span></button>`;
}

// The list, and under it «Создать …».
const gymPickHtml = () => gymExListHtml(gymPick, "data-gpk", ICONS.plus) + exNewButton(gymPick, "data-gpk-new");

function gymPickPaint() {
  const box = document.getElementById("gpk-list");
  if (box && gymPick) box.innerHTML = gymPickHtml();
}

// The user's own exercise from the form under the list: made (or found by name) and added to the day.
async function gymPickCreate(btn) {
  const form = btn.closest(".ex-new"), measure = form.querySelector("[data-measure].on").dataset.measure, pick = gymPick;
  btn.disabled = true;
  try {
    const ex = await api("/api/exercises", { method: "POST", json: { name: form.dataset.name, muscle: document.getElementById("ex-muscle").value,
      measure, equipment: measure === "distance" ? "кардио" : "другое" } });
    if (gymPick !== pick) return;
    pick.list = [...(pick.list || []).filter((e) => e.id !== ex.id), ex];
    gymPickAdd(ex.id);
  } catch (err) {
    btn.disabled = false;
    if (err.status === 401) { closeSheet(); return renderAuth(); }
    toast(err.status === 0 ? "Нужна сеть" : err.message);
  }
}

function gymPickAdd(id) {
  const e = gymPick?.list?.find((x) => x.id === id), day = gymEd?.days[gymPick?.day];
  if (!e || !day) return;
  if (day.exercises.length >= GYM_MAX_EX) return toast(`В дне не больше ${GYM_MAX_EX} упражнений`);
  day.exercises.push(gymEdItem(e));
  gymEd.bad = gymEd.bad.filter((i) => i !== gymPick.day);
  gymEdChanged();
  gymEdParams(gymPick.day, day.exercises.length - 1); // its targets next, the defaults filled in
}

// ---- clicks of «Программы» on the screen; true when the click was ours ----

function gymPgClick(t) {
  const on = (sel) => t.closest(sel);
  if (on("[data-gpl-new]")) { gymPgNewSheet(); return true; }
  if (on("[data-gpl-hand]")) { gymEdOpen(null, "list"); return true; }
  if (on("[data-gpl-coach]")) { openCoachWith("Хочу составить программу тренировок", true, "program"); return true; }
  const open = on("[data-gpl-open]");
  if (open) { gymPgOpen(Number(open.dataset.gplOpen)); return true; }
  if (on("[data-gpl-back]")) { gymPgUp(); return true; }
  if (on("[data-gpl-activate]")) { gymPgActivate(on("button")); return true; }
  if (on("[data-gpl-edit]")) { if (state.gymPg.prog) gymEdOpen(state.gymPg.prog, "prog"); return true; }
  if (on("[data-gpl-delete]")) { gymPgDelete(on("button")); return true; }
  if (!gymEd || state.gymPg?.level !== "edit") return false;
  if (on("[data-ged-back]")) { gymEdLeave(false); return true; }
  if (on("[data-ged-cancel]")) { gymEdLeave(true); return true; }
  if (on("[data-ged-save]")) { gymEdSave(on("button")); return true; }
  if (on("[data-ged-add-day]")) { gymEdAddDay(); return true; }
  const b = on("[data-ged-day-move], [data-ged-day-del], [data-ged-ex-move], [data-ged-ex-del], [data-ged-ex], [data-ged-add-ex]");
  if (!b) return false;
  const d = b.dataset;
  if (d.gedDayMove) { const [i, by] = d.gedDayMove.split(":").map(Number); gymSwap(gymEd.days, i, by); gymEd.bad = []; gymEdChanged(); }
  else if (d.gedDayDel) gymEdDelDay(Number(d.gedDayDel));
  else if (d.gedExMove) { const [i, j, by] = d.gedExMove.split(":").map(Number); gymSwap(gymEd.days[i].exercises, j, by); gymEdChanged(); }
  else if (d.gedExDel) { const [i, j] = d.gedExDel.split(":").map(Number); gymEd.days[i].exercises.splice(j, 1); gymEdChanged(); }
  else if (d.gedEx) { const [i, j] = d.gedEx.split(":").map(Number); gymEdParams(i, j); }
  else if (d.gedAddEx) gymPickOpen(Number(d.gedAddEx));
  return true;
}

// While a name is typed the save bar steps aside, as on the workout screen.
const gymEdTyping = () => document.documentElement.classList.toggle("ged-typing", !!document.activeElement?.closest?.("#ged"));

// ---- events (on elements that exist before any script runs) ----

// A photo that did not load (no network and never seen before) leaves no empty frame.
document.getElementById("sheet-body").addEventListener("error", (e) => {
  const fig = e.target.closest?.(".exc-photos figure"), box = fig?.parentElement;
  if (!fig) return;
  fig.remove();
  if (!box.children.length) box.remove();
}, true);

document.getElementById("tabbar").addEventListener("click", (e) => {
  const tab = e.target.closest("[data-gtab]")?.dataset.gtab;
  if (!tab) return;
  if (state.view === "coach" && state.coachGym) return loadTraining(tab);
  gymSwitch(tab);
});

// «← Тренировки» above the coach opened from the mode: back to the sub-tab it was opened from.
document.getElementById("app").addEventListener("click", (e) => {
  if (state.view !== "coach" || !state.coachGym || !e.target.closest("[data-gym-back]")) return;
  // Opened from the workout that is still going on: back to its screen.
  if (state.coachBack === "workout" && currentWorkoutInfo()) return openWorkoutScreen();
  loadTraining(state.gymTab);
});

// The program's day chips, its buttons, the quick starts, the sub-tabs' own controls.
document.getElementById("app").addEventListener("click", (e) => {
  const t = e.target;
  const card = t.closest("[data-ex-card]"); // in a program, and on the workout screen under the exercise going on
  if (card && ["training", "workout"].includes(state.view)) return openExerciseCard(Number(card.dataset.exCard), card.dataset.exName, card.dataset.exMeasure);
  if (state.view !== "training") return;
  if (t.closest("[data-gym-exit]")) { state.day = isoDate(new Date()); leaveScreenHash(); return loadDay(); }
  const go = t.closest("[data-gtab-go]");
  if (go) return gymSwitch(go.dataset.gtabGo);
  const gex = t.closest("[data-gst-ex]");
  if (gex) return openExerciseCard(Number(gex.dataset.gstEx), gex.dataset.gstName, gex.dataset.gstMeasure);
  const gmode = t.closest("[data-gst-mode]");
  if (gmode) {
    state.gymStatMode = gmode.dataset.gstMode;
    for (const b of document.querySelectorAll("[data-gst-mode]")) { b.classList.toggle("on", b === gmode); b.setAttribute("aria-pressed", b === gmode); }
    const box = $("#gst-chart");
    if (box && state.gymStats) box.innerHTML = gstWeeksChart(state.gymStats.weeks, state.gymStatMode);
    return;
  }
  if (gqsClick(t)) return;
  if (t.closest("[data-wk-new]")) return startWorkout({}, t.closest("button"));
  if (t.closest("[data-wk-coach-today]")) return openCoachWith("Дай тренировку на сегодня", true);
  if (t.closest("[data-gst-coach]")) return openCoachWith("Разбери мой прогресс в тренировках: что растёт, что стоит на месте и что поменять", true, "analysis");
  const pday = t.closest("[data-wk-day]");
  if (pday && wkProg) {
    const left = $(".wk-days")?.scrollLeft || 0; // the row stays where it was scrolled
    wkProg.day = Number(pday.dataset.wkDay);
    wkProg.picked = true;
    $("#wk-prog").innerHTML = programCard();
    $(".wk-days").scrollLeft = left;
    return;
  }
  const pgo = t.closest("[data-wk-day-start]");
  if (pgo) return startWorkout({ program_day_id: Number(pgo.dataset.wkDayStart) }, pgo);
  if (t.closest("[data-wk-prog-new]")) return openCoachWith("Хочу составить программу тренировок", true, "program");
  if (t.closest("[data-wk-prog-edit]")) return openCoachWith("Хочу поменять программу: ", false, "program");
  if (gymPgClick(t)) return;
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
  const t = e.target;
  const ask = t.closest("[data-exc-coach]"); // under an exercise's card
  if (ask) return openCoachWith(`Разбери упражнение «${ask.dataset.excCoach}»: техника, мой прогресс и что поменять`, true, "analysis");
  const b = t.closest("[data-ex-card]");
  if (b) return openExerciseCard(Number(b.dataset.exCard), b.dataset.exName, b.dataset.exMeasure);
  if (state.view !== "training") return;
  if (t.closest("[data-gpl-hand]")) { closeSheet(); return gymEdOpen(null, "list"); }
  if (t.closest("[data-gpl-coach]")) return openCoachWith("Хочу составить программу тренировок", true, "program");
  if (gymEdPending && t.closest("[data-ged-resume], [data-ged-fresh]")) {
    const { fresh, saved, from } = gymEdPending;
    gymEdPending = null;
    closeSheet();
    if (t.closest("[data-ged-fresh]")) { gymEdDropDraft(fresh.id); return gymEdStart(fresh, from); }
    return gymEdStart({ ...saved.ed, id: fresh.id, base: fresh.base }, from);
  }
  if (gqsSheetClick(t)) return;
  if (!gymEd) return;
  const rest = t.closest("[data-ged-rest]");
  if (rest) {
    gymParamRest = Number(rest.dataset.gedRest);
    for (const x of sheetBody.querySelectorAll("[data-ged-rest]")) x.classList.toggle("on", x === rest);
    return;
  }
  const ok = t.closest("[data-ged-params-ok]");
  if (ok) { const [i, j] = ok.dataset.gedParamsOk.split(":").map(Number); return gymEdParamsApply(i, j); }
  const mus = t.closest("[data-gpk-muscle]");
  if (mus && gymPick) {
    gymPick.muscle = mus.dataset.gpkMuscle;
    for (const x of sheetBody.querySelectorAll("[data-gpk-muscle]")) x.classList.toggle("on", x === mus);
    return gymPickPaint();
  }
  const own = t.closest("[data-gpk-new]");
  if (own && gymPick) { own.outerHTML = exCreateForm(gymPick.q, "data-gpk-create"); return; }
  const create = t.closest("[data-gpk-create]");
  if (create && gymPick) return gymPickCreate(create);
  const pick = t.closest("[data-gpk]");
  if (pick) gymPickAdd(Number(pick.dataset.gpk));
});

document.getElementById("sheet-body").addEventListener("input", (e) => {
  if (e.target.id === "gqs-q" && gqsPick) {
    const q = e.target.value.trim();
    if (q !== gqsPick.q) { Object.assign(gqsPick, { q, error: "" }); gqsLoad(q); }
    return;
  }
  if (e.target.id !== "gpk-q" || !gymPick) return;
  const q = e.target.value.trim();
  if (q === gymPick.q) return;
  Object.assign(gymPick, { q, error: "" });
  gymPickLoad(q);
});

// Enter in a parameters field: the same as «Готово».
document.getElementById("sheet-body").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || !e.target.matches("[data-gp]")) return;
  e.preventDefault();
  document.querySelector("[data-ged-params-ok]")?.click();
});

document.getElementById("app").addEventListener("input", (e) => {
  if (state.view !== "training") return;
  if (gymEd && state.gymPg?.level === "edit") {
    const t = e.target;
    if (t.id === "ged-name") gymEd.name = t.value;
    else if (t.id === "ged-goal") gymEd.goal = t.value;
    else if (t.dataset.gedDayName != null) gymEd.days[Number(t.dataset.gedDayName)].name = t.value;
    else return;
    return gymEdStash();
  }
  if (e.target.id !== "gex-q" || !state.gymEx) return;
  const q = e.target.value.trim();
  if (q === state.gymEx.q) return;
  Object.assign(state.gymEx, { q, error: "" });
  gymExLoad(q);
});

document.getElementById("app").addEventListener("focusin", gymEdTyping);
document.getElementById("app").addEventListener("focusout", () => setTimeout(gymEdTyping, 0));
document.getElementById("app").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches("#ged input")) { e.preventDefault(); e.target.blur(); }
});

// «Программы»' levels follow the history: Back (the system one too) goes one level up. Registered
// before the listener below and app.js's, so it sees the view as it was before any of them ran.
window.addEventListener("popstate", () => {
  if (state.view !== "training" || location.hash !== "#training" || !state.trainingTab || !state.gymPg) return;
  let to = gymPgFromHistory();
  if (to.level === "edit" && !(gymEd && gymEdKey(gymEd.id) === gymEdKey(to.id))) {
    to = to.id ? { level: "prog", id: to.id } : { level: "list", id: null }; // the editor is gone: its program instead
  }
  if (!sheet.hidden) closeSheet();
  if (state.gymPg.level === "edit" && to.level !== "edit" && gymEdDirty()) toast("Черновик сохранён — продолжишь, когда снова откроешь редактор");
  if (to.level === "list" && state.gymTab !== "programs") return void Object.assign(state.gymPg, { level: "list", id: null });
  gymPgShow(to.level, to.id);
});

// Back from the profile or another tab's entry onto #training.
window.addEventListener("popstate", () => {
  if (location.hash === "#training" && state.me && ["day", "reports", "coach"].includes(state.view)) loadTraining();
});


// ---------- «Подходы за день»: one set logged now (a pull-up every hour), no workout started ----------
// The server keeps them in one finished record of the day (source quick). Written through the offline
// queue by the client's key, so a set logged without a connection is sent later with its own time.

const GQS_RECENT = 6;
let gqsPick = null; // the sheet: { q, list, error, ex } — ex: the exercise picked, its fields shown

// The day's sets as the screen holds them: a new day (the phone's) starts empty until the server says.
function gqsState() {
  const q = state.gymQuick;
  return q && q.day === gymToday() ? q : { day: gymToday(), exercises: [], recent: q?.recent || [] };
}

const gqsValue = (m, v) => (m === "weight_reps" && v.weight_kg ? `${dec(v.weight_kg)}×${v.reps}` : setText(m, v));
const gqsTime = (iso) => (iso ? new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : "");

function gqsTotal(m, sets) {
  if (m === "weight_reps" || m === "reps") { const n = sets.reduce((a, x) => a + (x.reps || 0), 0); return `${n} ${plural(n, "повтор", "повтора", "повторов")}`; }
  if (m === "time") return clock(sets.reduce((a, x) => a + (x.seconds || 0), 0) * 1000);
  const km = sets.reduce((a, x) => a + (x.distance_km || 0), 0);
  return km ? `${dec(km)} км` : `${r0(sets.reduce((a, x) => a + (x.seconds || 0), 0) / 60)} мин`;
}

function gqsCard() {
  const q = gqsState();
  const today = q.exercises.map((x) => {
    const m = x.exercise.measure;
    return `<div class="gqs-ex"><div class="row between"><b>${esc(x.exercise.name)}</b><span class="muted small">${x.sets.length} ${setsWord(x.sets.length)} · ${gqsTotal(m, x.sets)}</span></div>
      <div class="wk-sets">${x.sets.map((st) => `<button class="wk-set${st.queued ? " queued" : ""}" data-gqs-del="${esc(st.client_key)}" aria-label="Удалить подход ${esc(gqsValue(m, st))} в ${gqsTime(st.at)}">
        <span class="muted">${gqsTime(st.at)}</span> ${gqsValue(m, st)}</button>`).join("")}</div></div>`;
  }).join("");
  const chips = q.recent.slice(0, GQS_RECENT).map((r) => `<button class="chip-btn gqs-chip" data-gqs-again="${r.exercise.id}">${ICONS.plus}<span>${esc(r.exercise.name)} · ${gqsValue(r.exercise.measure, r.last)}</span></button>`).join("");
  return `<div class="card gqs">
    <div class="row between"><b>Подходы за день</b><span class="muted small">без тренировки</span></div>
    ${today || (chips ? "" : '<p class="muted small">Подтянулся или отжался между делами — запиши подход, тренировку начинать не нужно.</p>')}
    ${chips ? `<div class="gqs-chips">${chips}</div>` : ""}
    <button class="block with-ico" data-gqs-new>${ICONS.plus}<span>Записать подход</span></button>
  </div>`;
}

function gqsPaint() {
  const box = document.getElementById("gqs");
  if (box) box.innerHTML = gqsCard();
}

// What the screen and the kept overview hold after a write; the server's answer replaces it on the next load.
function gqsSave(q) {
  state.gymQuick = q;
  gymOverviewPatch("quick", q);
  gqsPaint();
}

async function gqsLog(exercise, values) {
  const key = newKey(), at = new Date().toISOString();
  const set = { client_key: key, weight_kg: values.weight_kg ?? null, reps: values.reps ?? null, seconds: values.seconds ?? null,
    distance_km: values.distance_km ?? null, at };
  let r;
  try {
    r = await quickWrite(`/api/quick-sets/${key}`, { method: "PUT", json: { exercise_id: exercise.id, ...values, at },
      label: `подход «${exercise.name}»`, inOrder: true });
  } catch (err) {
    if (err.status === 401) return renderAuth();
    return toast(err.message);
  }
  if (r.queued) set.queued = true;
  const q = structuredClone(gqsState());
  const row = q.exercises.find((x) => x.exercise.id === exercise.id);
  if (row) row.sets.push(set); else q.exercises.push({ exercise, sets: [set] });
  q.recent = [{ exercise, last: set }, ...q.recent.filter((x) => x.exercise.id !== exercise.id)].slice(0, GQS_RECENT);
  gqsSave(q);
  toast(`Записал: ${exercise.name}, ${gqsValue(exercise.measure, set)}`, { label: "Отменить", run: () => gqsDelete(key, true) });
}

async function gqsDelete(key, sure = false) {
  if (!sure && !confirm("Удалить этот подход?")) return;
  try {
    await quickWrite(`/api/quick-sets/${key}`, { method: "DELETE", label: "удаление подхода", inOrder: true, quiet: true });
  } catch (err) {
    if (err.status === 401) return renderAuth();
    return toast(err.message);
  }
  const q = structuredClone(gqsState());
  for (const x of q.exercises) x.sets = x.sets.filter((st) => st.client_key !== key);
  q.exercises = q.exercises.filter((x) => x.sets.length);
  gqsSave(q);
}

// ---- the sheet: an exercise from the catalog, then its value ----

function gqsOpen(exercise = null) {
  gqsPick = { q: "", muscle: "", list: state.gymEx?.list && !state.gymEx.q ? state.gymEx.list : null, error: "", ex: null };
  if (exercise) return gqsFields(exercise);
  openSheet(`<div class="row between"><h2>Записать подход</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <span class="search-field">${ICONS.search}<input id="gqs-q" type="search" placeholder="Найти упражнение" aria-label="Найти упражнение" autocomplete="off" enterkeyhint="search"></span>
    <div id="gqs-list">${gymExListHtml(gqsPick, "data-gqs-pick", ICONS.right)}</div>`);
  gqsLoad("");
}

function gqsLoad(q) {
  clearTimeout(gymPickTimer);
  const pick = gqsPick;
  gymPickTimer = setTimeout(async () => {
    try {
      const found = await api(`/api/exercises?q=${encodeURIComponent(q)}`);
      if (gqsPick !== pick || pick.q !== q) return;
      Object.assign(pick, { list: found, error: "" });
    } catch (err) {
      if (gqsPick !== pick || pick.q !== q) return;
      if (err.status === 401) { closeSheet(); return renderAuth(); }
      if (pick.list && !q) return; // the list kept stays
      pick.error = gymFail(err, "список");
    }
    const box = document.getElementById("gqs-list");
    if (box && !pick.ex) box.innerHTML = gymExListHtml(pick, "data-gqs-pick", ICONS.right);
  }, q ? 250 : 0);
}

// The value, from this exercise's last logged set (else one rep, or the usual 30 s).
function gqsFields(exercise) {
  gqsPick.ex = exercise;
  const last = gqsState().recent.find((x) => x.exercise.id === exercise.id)?.last;
  const v = last || { reps: 1, seconds: exercise.measure === "time" ? 30 : null };
  openSheet(`<div class="row between"><h2>${esc(exercise.name)}</h2><button class="ghost" data-close aria-label="Закрыть">${ICONS.close}</button></div>
    <div class="wkf-entry gqs-entry">${entryFields(exercise.measure, v)}</div>
    <button class="primary block" data-gqs-save style="margin-top:14px">Записать</button>`);
}

function gqsClick(t) {
  if (t.closest("[data-gqs-new]")) { gqsOpen(); return true; }
  const again = t.closest("[data-gqs-again]");
  if (again) {
    const r = gqsState().recent.find((x) => x.exercise.id === Number(again.dataset.gqsAgain));
    if (r) {
      const { weight_kg, reps, seconds, distance_km } = r.last;
      gqsLog(r.exercise, { weight_kg, reps, seconds, distance_km });
    }
    return true;
  }
  const del = t.closest("[data-gqs-del]");
  if (del) { gqsDelete(del.dataset.gqsDel); return true; }
  return false;
}

function gqsSheetClick(t) {
  if (!gqsPick) return false;
  const pick = t.closest("[data-gqs-pick]");
  if (pick) {
    const e = gqsPick.list?.find((x) => x.id === Number(pick.dataset.gqsPick));
    if (e) gqsFields(e);
    return true;
  }
  const save = t.closest("[data-gqs-save]");
  if (save && gqsPick.ex) {
    const values = readEntry(sheetBody, gqsPick.ex.measure);
    if (!values) return true;
    const ex = gqsPick.ex;
    gqsPick = null;
    closeSheet();
    gqsLog(ex, values);
    return true;
  }
  return false;
}
