"""Training programs: weight progression, the next day, the coach's save_program / plan_workout cards."""

from itertools import count

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import select

from app import coach
from app import training as tr
from app.main import app
from app.models import Exercise, Program, ProgramDay, Workout
from tests.conftest import make_user
from tests.test_app import _local_today
from tests.test_coach_actions import ask, coach_says, decide, tool_response  # noqa: F401  (fixture)
from tests.test_training import finish, start

_keys = count(1)


def put_set(client, w, we_id, **values):
    n = next(_keys)
    values = {"weight_kg": 60, "reps": 12, **values}
    r = client.put(f"/api/workouts/{w['id']}/sets/prog-set-{n:010d}", json={"workout_exercise_id": we_id, "set_no": n, **values})
    assert r.status_code == 200
    return r


def plan_ex(name, muscle="грудь", equipment="штанга", measure="weight_reps", **kw):
    return {"name": name, "muscle": muscle, "equipment": equipment, "measure": measure, "sets": 3, "reps_min": 8,
            "reps_max": 12, "weight_kg": 60, "seconds": 0, "distance_km": 0, "rest_s": 120, "note": "", **kw}


BENCH = plan_ex("Жим штанги лёжа", note="Локти ближе")
SQUAT = plan_ex("Приседания со штангой", "ноги", reps_min=5, reps_max=8, weight_kg=80)
PLANK = plan_ex("Планка", "кор", "свой вес", "time", reps_min=0, reps_max=0, weight_kg=0, seconds=45, rest_s=0)
RUN = plan_ex("Бег", "кардио", "кардио", "distance", sets=1, reps_min=0, reps_max=0, weight_kg=0, seconds=1200,
              distance_km=3)
OWN = plan_ex("Мой странный подъём", "кор", "свой вес", "reps", reps_min=10, reps_max=15, weight_kg=10)

PROGRAM = {"name": "Фулбади", "goal": "3 дня в неделю", "days": [
    {"name": "День A", "exercises": [BENCH, plan_ex("Тяга штанги в наклоне", "спина")]},
    {"name": "День B", "exercises": [SQUAT, PLANK]},
]}


def save_call(program=PROGRAM):
    return ("save_program", program)


def plan_call(*exercises, kind="Дом, 20 минут"):
    return ("plan_workout", {"kind": kind, "exercises": list(exercises)})


def give_program(db, user, program=PROGRAM):
    p = tr.create_program(db, user, tr.ProgramIn.model_validate(program).model_dump())
    db.commit()
    return p


def day_ids(client):
    return [d["id"] for d in client.get("/api/program").json()["days"]]


def do_day(client, day_id, weight=60, reps=12, sets=3):
    w = client.post("/api/workouts", json={"program_day_id": day_id}).json()
    for we in w["exercises"][:1]:
        for _ in range(sets):
            put_set(client, w, we["id"], weight_kg=weight, reps=reps)
    return finish(client, w).json()


def bob_client(db):
    c = TestClient(app)
    assert c.post("/api/auth/login", json={"username": "bob", "password": "password1"}).status_code == 200
    return c


# ---------- pure: suggest ----------

def S(*pairs):
    return [{"weight_kg": w, "reps": r} for w, r in pairs]


PE = {"sets": 3, "reps_max": 12, "weight_kg": 40, "measure": "weight_reps"}
UP = {"reason": "up"}


@pytest.mark.parametrize("pe, last, equipment, expected", [
    ({**PE, "measure": "reps"}, S((60, 12)), "штанга", {"weight_kg": None, "reason": None}),
    (PE, [], "штанга", {"weight_kg": 40, "reason": "start"}),
    (PE, S((60, 12), (60, 12), (60, 12)), "штанга", {"weight_kg": 62.5, "reason": "up", "step": 2.5}),
    (PE, S((60, 12), (60, 13), (60, 12)), "тренажёр", {"weight_kg": 62.5, "reason": "up", "step": 2.5}),
    (PE, S((20, 12), (20, 12), (20, 12)), "гантели", {"weight_kg": 22, "reason": "up", "step": 2.0}),
    (PE, S((16, 12), (16, 12), (16, 12)), "гиря", {"weight_kg": 16, "reason": "same"}),
    (PE, S((0, 12), (0, 12), (0, 12)), "свой вес", {"weight_kg": 40, "reason": "start"}),
    (PE, S((60, 12), (60, 12), (60, 11)), "штанга", {"weight_kg": 60, "reason": "same"}),
    (PE, S((60, 12), (60, 12)), "штанга", {"weight_kg": 60, "reason": "same"}),
    (PE, S((40, 12), (60, 12), (60, 12), (60, 12)), "штанга", {"weight_kg": 62.5, "reason": "up", "step": 2.5}),
    (PE, S((60, 0), (None, 12), (60, 12), (60, 12), (60, 12)), "штанга", {"weight_kg": 62.5, "reason": "up", "step": 2.5}),
    (PE, S((80, 0), (60, 12), (60, 12), (60, 12)), "штанга", {"weight_kg": 62.5, "reason": "up", "step": 2.5}),
    ({**PE, "reps_max": None}, S((60, 12), (60, 12), (60, 12)), "штанга", {"weight_kg": 60, "reason": "same"}),
])
def test_suggest(pe, last, equipment, expected):
    assert tr.suggest(pe, last, equipment) == expected


def test_suggest_takes_measure_from_the_exercise():
    pe = {"sets": 1, "reps_max": 10, "weight_kg": 5, "exercise": {"measure": "time"}}
    assert tr.suggest(pe, S((60, 10)), "штанга") == {"weight_kg": None, "reason": None}


# ---------- pure: next_day, progress ----------

DAYS = [{"id": 11, "position": 2}, {"id": 12, "position": 0}, {"id": 13, "position": 1}]


@pytest.mark.parametrize("days, last, expected", [
    ([], None, None),
    ([], 5, None),
    (DAYS, None, 12),
    (DAYS, 999, 12),
    (DAYS, 12, 13),
    (DAYS, 13, 11),
    (DAYS, 11, 12),
])
def test_next_day(days, last, expected):
    day = tr.next_day({"days": days}, last)
    assert (day["id"] if day else None) == expected


@pytest.mark.parametrize("target, prev, expected", [
    (62.5, S((60, 12), (57.5, 12)), {"step": 2.5, "from": 60}),
    (60, S((60, 12)), None),
    (55, S((60, 12)), None),
    (62.5, [], None),
    (62.5, S((60, 0), (None, 10)), None),
    (None, S((60, 12)), None),
    (0, S((60, 12)), None),
])
def test_progress(target, prev, expected):
    assert tr.progress(target, prev) == expected


# ---------- pure: texts ----------

@pytest.mark.parametrize("args, expected", [
    (("weight_reps", 3, 8, 12, 60), "3×8–12 · 60 кг"),
    (("weight_reps", 3, 10, 10, 62.5), "3×10 · 62,5 кг"),
    (("weight_reps", 3, None, 10, None), "3×10"),
    (("weight_reps", 3), "3 подх."),
    (("reps", 3, 15, 15, 20), "3×15"),
    (("time", 3, None, None, None, 45), "3×0:45"),
    (("time", 2), "2 подх."),
    (("distance", 1, None, None, None, 2400, 12), "40 мин · 12 км"),
    (("distance", 1, None, None, None, None, 2.5), "2,5 км"),
])
def test_target_text(args, expected):
    assert tr.target_text(*args) == expected


def test_exercise_line():
    assert tr.exercise_line("Жим штанги лёжа", "weight_reps", 3, 8, 12, 60) == "Жим штанги лёжа — 3×8–12 · 60 кг"
    assert tr.exercise_line("Бег", "distance", 1, None, None, None, None, None) == "Бег"


@pytest.mark.parametrize("measure, s, expected", [
    ("weight_reps", {"weight_kg": 60, "reps": 8}, "60×8"),
    ("weight_reps", {"weight_kg": 62.5, "reps": 8}, "62,5×8"),
    ("weight_reps", {"weight_kg": None, "reps": 8}, "8"),
    ("reps", {"reps": 12}, "12"),
    ("time", {"seconds": 45}, "0:45"),
    ("distance", {"seconds": 1800, "distance_km": 5}, "30 мин · 5 км"),
    ("distance", {}, "–"),
])
def test_set_text(measure, s, expected):
    assert tr.set_text(measure, s) == expected


# ---------- pure: what the coach sends ----------

def test_plan_exercise_zeros_become_none_and_reps_are_tidied():
    e = tr.PlanExerciseIn.model_validate(plan_ex("Планка", "кор", "свой вес", "time", reps_min=0, reps_max=0,
                                                 weight_kg=0, seconds=0, distance_km=0, rest_s=0))
    assert (e.reps_min, e.reps_max, e.weight_kg, e.seconds, e.distance_km, e.rest_s) == (None,) * 6
    swapped = tr.PlanExerciseIn.model_validate(plan_ex("A", reps_min=12, reps_max=8))
    assert (swapped.reps_min, swapped.reps_max) == (8, 12)
    only_max = tr.PlanExerciseIn.model_validate(plan_ex("A", reps_min=0, reps_max=10))
    assert (only_max.reps_min, only_max.reps_max) == (10, 10)
    only_min = tr.PlanExerciseIn.model_validate(plan_ex("A", reps_min=6, reps_max=0))
    assert (only_min.reps_min, only_min.reps_max) == (6, 6)


def test_plan_exercise_cleans_and_truncates_text():
    e = tr.PlanExerciseIn.model_validate(plan_ex("  Жим   " + "а" * 100, note="  коротко \n " + "б" * 300))
    assert len(e.name) == 80 and e.name.startswith("Жим ааа")
    assert len(e.note) == 200 and e.note.startswith("коротко бб")


def test_program_names_days_and_limits():
    one = {"exercises": [BENCH]}
    p = tr.ProgramIn.model_validate({"name": "P", "days": [{"name": "", **one}, {"name": "  ", **one}, {"name": "Ноги", **one}]})
    assert [d.name for d in p.days] == ["День 1", "День 2", "Ноги"]
    with pytest.raises(ValidationError):
        tr.ProgramIn.model_validate({"name": "P", "days": []})
    with pytest.raises(ValidationError):
        tr.ProgramIn.model_validate({"name": "P", "days": [one] * 8})
    assert len(tr.ProgramIn.model_validate({"name": "P", "days": [one] * 7}).days) == 7
    with pytest.raises(ValidationError):
        tr.ProgramIn.model_validate({"name": "P", "days": [{"exercises": [BENCH] * 16}]})
    with pytest.raises(ValidationError):
        tr.PlannedWorkoutIn.model_validate({"kind": "K", "exercises": []})


# ---------- the coach saves a program ----------

def test_save_program_card_then_accept(client, db, coach_says):
    coach_says(tool_response("Программа ниже.", save_call({
        **PROGRAM, "days": [
            {"name": "День A", "exercises": [BENCH, plan_ex("жим ШТАНГИ лежа", "грудь")]},
            {"name": "День B", "exercises": [PLANK, RUN, OWN]},
        ]})))
    msg = ask(client)
    [action] = msg["actions"]
    assert (action["type"], action["status"]) == ("save_program", "pending")
    assert action["summary"] == {"name": "Фулбади", "goal": "3 дня в неделю", "edit": False, "days": [
        {"name": "День A", "exercises": ["Жим штанги лёжа — 3×8–12 · 60 кг", "жим ШТАНГИ лежа — 3×8–12 · 60 кг"]},
        {"name": "День B", "exercises": ["Планка — 3×0:45", "Бег — 20 мин · 3 км", "Мой странный подъём — 3×10–15"]},
    ]}
    assert db.query(Program).count() == 0
    assert client.get("/api/program").json() is None

    assert decide(client, msg, action).status_code == 200
    program = client.get("/api/program").json()
    assert (program["name"], program["goal"]) == ("Фулбади", "3 дня в неделю")
    a, b = program["days"]
    assert [(d["name"], d["position"]) for d in program["days"]] == [("День A", 0), ("День B", 1)]
    assert program["next_day_id"] == a["id"]
    assert [e["exercise"]["name"] for e in a["exercises"]] == ["Жим штанги лёжа", "Жим штанги лёжа"]
    assert [e["position"] for e in a["exercises"]] == [0, 1]
    assert [e["exercise"]["own"] for e in a["exercises"]] == [False, False]
    assert a["exercises"][0]["exercise"]["id"] == a["exercises"][1]["exercise"]["id"]
    assert (a["exercises"][0]["weight_kg"], a["exercises"][0]["rest_s"], a["exercises"][0]["note"]) == (60, 120, "Локти ближе")
    plank, run, own = b["exercises"]
    assert [e["exercise"]["name"] for e in (plank, run, own)] == ["Планка", "Бег", "Мой странный подъём"]
    assert [e["exercise"]["own"] for e in (plank, run, own)] == [False, False, True]
    assert plank["rest_s"] == tr.DEFAULT_REST_S and plank["seconds"] == 45
    assert (run["seconds"], run["distance_km"]) == (1200, 3)
    assert own["weight_kg"] is None  # a weight means nothing for a bodyweight exercise
    assert db.query(Exercise).filter(Exercise.name.in_(["Жим штанги лёжа", "жим ШТАНГИ лежа"])).count() == 1
    assert db.query(Exercise).filter(Exercise.name == "Мой странный подъём").one().measure == "reps"


def test_accepting_twice_makes_one_program_and_declining_none(client, db, coach_says):
    coach_says(tool_response("Ниже.", save_call()))
    msg = ask(client)
    action = msg["actions"][0]
    assert decide(client, msg, action).status_code == 200
    assert decide(client, msg, action).status_code == 200
    assert db.query(Program).count() == 1

    coach_says(tool_response("Ещё.", save_call()))
    other = ask(client)
    r = decide(client, other, other["actions"][0], accept=False)
    assert r.json()["actions"][0]["status"] == "declined"
    assert decide(client, other, other["actions"][0]).json()["actions"][0]["status"] == "declined"
    assert db.query(Program).count() == 1


def test_second_program_archives_the_first(client, db, coach_says):
    for name in ("Первая", "Вторая"):
        coach_says(tool_response("Ниже.", save_call({**PROGRAM, "name": name})))
        msg = ask(client)
        decide(client, msg, msg["actions"][0])
    db.expire_all()
    first, second = db.scalars(select(Program).order_by(Program.id)).all()
    assert (first.active, second.active) == (False, True)
    assert first.archived_at is not None and second.archived_at is None
    assert client.get("/api/program").json()["name"] == "Вторая"


def test_delete_program_archives_it(client, db, admin):
    give_program(db, admin)
    assert client.delete("/api/program").json() == {"ok": True}
    assert client.get("/api/program").json() is None
    r = client.delete("/api/program")
    assert (r.status_code, r.json()) == (200, {"ok": True})
    db.expire_all()
    p = db.scalar(select(Program))
    assert (p.active, p.archived_at is not None) == (False, True)


# ---------- starting a program day ----------

def test_start_day_carries_the_targets(client, db, admin):
    give_program(db, admin)
    a, b = day_ids(client)
    w = client.post("/api/workouts", json={"program_day_id": a}).json()
    assert (w["kind"], w["program_day_id"], w["resumed"], w["source"]) == ("День A", a, False, "manual")
    bench, row = w["exercises"]
    assert (bench["target_sets"], bench["reps_min"], bench["reps_max"], bench["rest_s"], bench["note"]) == (3, 8, 12, 120, "Локти ближе")
    assert (bench["target_weight_kg"], bench["progress"]) == (60, None)
    assert row["exercise"]["name"] == "Тяга штанги в наклоне"
    again = client.post("/api/workouts", json={"program_day_id": b}).json()
    assert (again["id"], again["resumed"], again["program_day_id"]) == (w["id"], True, a)


def test_start_day_of_another_user_or_archived_program_is_404(client, db, admin):
    give_program(db, admin)
    bob_user = make_user(db, "bob")
    give_program(db, bob_user)
    bob = bob_client(db)
    foreign = db.scalar(select(ProgramDay.id).join(Program).where(Program.user_id == bob_user.id))
    assert client.post("/api/workouts", json={"program_day_id": foreign}).status_code == 404
    mine = day_ids(client)[0]
    assert bob.post("/api/workouts", json={"program_day_id": mine}).status_code == 404
    client.delete("/api/program")
    assert client.post("/api/workouts", json={"program_day_id": mine}).status_code == 404
    assert client.post("/api/workouts", json={"program_day_id": 999999}).status_code == 404


# ---------- progression ----------

def test_progression_through_the_api(client, db, admin):
    give_program(db, admin)
    a, b = day_ids(client)
    before = client.get("/api/program").json()
    assert before["next_day_id"] == a and before["days"][0]["last_done"] is None
    assert before["days"][0]["exercises"][0]["suggested"] == {"weight_kg": 60, "reason": "start"}

    do_day(client, a)
    after = client.get("/api/program").json()
    assert after["next_day_id"] == b
    assert after["days"][0]["last_done"] == _local_today().isoformat() and after["days"][1]["last_done"] is None
    assert after["days"][0]["exercises"][0]["suggested"] == {"weight_kg": 62.5, "reason": "up", "step": 2.5}

    w = client.post("/api/workouts", json={"program_day_id": a}).json()
    bench = w["exercises"][0]
    assert bench["target_weight_kg"] == 62.5
    assert bench["progress"] == {"step": 2.5, "from": 60}
    finish(client, w)

    do_day(client, b, weight=80, reps=8)
    assert client.get("/api/program").json()["next_day_id"] == a


def test_short_reps_keep_the_weight(client, db, admin):
    give_program(db, admin)
    a = day_ids(client)[0]
    do_day(client, a, reps=10)
    w = client.post("/api/workouts", json={"program_day_id": a}).json()
    assert (w["exercises"][0]["target_weight_kg"], w["exercises"][0]["progress"]) == (60, None)


# ---------- the coach plans a workout ----------

def test_plan_workout_starts_a_coach_workout(client, db, coach_says):
    coach_says(tool_response("Тренировка ниже.", plan_call(BENCH, PLANK)))
    msg = ask(client)
    [action] = msg["actions"]
    assert action["summary"] == {"kind": "Дом, 20 минут", "exercises": ["Жим штанги лёжа — 3×8–12 · 60 кг", "Планка — 3×0:45"]}
    assert db.query(Workout).count() == 0

    r = decide(client, msg, action).json()
    w = client.get(f"/api/workouts/{r['workout_id']}").json()
    assert (w["source"], w["in_progress"], w["kind"], w["program_day_id"]) == ("coach", True, "Дом, 20 минут", None)
    bench, plank = w["exercises"]
    assert (bench["exercise"]["name"], bench["target_sets"], bench["reps_min"], bench["reps_max"], bench["target_weight_kg"],
            bench["rest_s"], bench["note"]) == ("Жим штанги лёжа", 3, 8, 12, 60, 120, "Локти ближе")
    assert (plank["exercise"]["name"], plank["target_seconds"], plank["target_weight_kg"], plank["rest_s"]) == ("Планка", 45, None, 90)
    assert client.get("/api/workouts/current").json()["id"] == w["id"]


def test_plan_workout_waits_for_the_running_workout(client, db, coach_says):
    running = start(client, "Отжимания")
    coach_says(tool_response("Ниже.", plan_call(BENCH)))
    msg = ask(client)
    action = msg["actions"][0]
    assert decide(client, msg, action).status_code == 409
    assert client.get("/api/coach").json()["messages"][1]["actions"][0]["status"] == "pending"
    assert db.query(Workout).count() == 1

    put_set(client, running, running["exercises"][0]["id"], weight_kg=None, reps=10)
    finish(client, running)
    r = decide(client, msg, action)
    assert r.status_code == 200 and r.json()["actions"][0]["status"] == "done"
    assert client.get("/api/workouts/current").json()["id"] == r.json()["workout_id"]


def test_plan_workout_takes_the_weight_from_last_time(client, coach_says):
    w = start(client, "Жим штанги лёжа")
    for _ in range(3):
        put_set(client, w, w["exercises"][0]["id"], weight_kg=70, reps=10)
    finish(client, w)
    coach_says(tool_response("Ниже.", plan_call({**BENCH, "weight_kg": 0}, plan_ex("Отжимания", "грудь", "свой вес", "reps", weight_kg=0))))
    msg = ask(client)
    r = decide(client, msg, msg["actions"][0]).json()
    bench, pushups = client.get(f"/api/workouts/{r['workout_id']}").json()["exercises"]
    assert bench["target_weight_kg"] == 70
    assert pushups["target_weight_kg"] is None


# ---------- unusable calls ----------

@pytest.mark.parametrize("call", [
    ("save_program", {**PROGRAM, "days": []}),
    ("save_program", {**PROGRAM, "days": [{"name": "A", "exercises": [{**BENCH, "sets": 0}]}]}),
    ("save_program", {**PROGRAM, "days": [{"name": "A", "exercises": [{**BENCH, "measure": "swim"}]}]}),
    ("plan_workout", {"kind": "K", "exercises": []}),
    ("plan_workout", {"kind": "K", "exercises": [{**BENCH, "sets": 0}]}),
    ("plan_workout", {"kind": "K", "exercises": [{**BENCH, "measure": "swim"}]}),
])
def test_invalid_call_gives_no_card_but_the_reply(client, db, coach_says, call):
    coach_says(tool_response("Вот что думаю.", call))
    msg = ask(client)
    assert msg["actions"] == [] and msg["text"] == "Вот что думаю."
    assert db.query(Program).count() == 0 and db.query(Workout).count() == 0


# ---------- what the coach sees ----------

def test_snapshot_without_a_program(client, db, admin):
    t = coach.snapshot(db, admin)["training"]
    assert t["program"] is None and t["recent_workouts"] == []


def test_snapshot_program_and_recent_workouts(client, db, admin):
    give_program(db, admin)
    a, b = day_ids(client)
    do_day(client, a)
    db.expire_all()
    t = coach.snapshot(db, admin)["training"]
    today = _local_today().isoformat()
    assert t["program"]["name"] == "Фулбади" and t["program"]["next_day"] == "День B"
    assert t["program"]["days"][0]["last_done"] == today and t["program"]["days"][1]["last_done"] is None
    assert t["program"]["days"][0]["exercises"][0] == "Жим штанги лёжа — 3×8–12 · 60 кг · отдых 120 с"
    assert t["program"]["days"][1]["exercises"][1] == "Планка — 3×0:45 · отдых 90 с"
    [recent] = t["recent_workouts"]
    assert (recent["date"], recent["kind"], recent["program_day"]) == (today, "День A", "День A")
    assert recent["exercises"] == [{"name": "Жим штанги лёжа", "sets": "60×12, 60×12, 60×12", "target": "3×8–12 · 60 кг"}]

    assert "current_workout" not in t and t["progress"] == []  # one session of an exercise is not progress yet

    w = client.post("/api/workouts", json={"program_day_id": b}).json()
    put_set(client, w, w["exercises"][0]["id"], weight_kg=80, reps=5)
    db.expire_all()
    t = coach.snapshot(db, admin)["training"]
    assert len(t["recent_workouts"]) == 1
    # The workout going on: the plan and what is done so far.
    assert t["current_workout"]["program_day"] == "День B" and t["current_workout"]["kind"] == "День B"
    assert t["current_workout"]["exercises"] == [
        {"name": "Приседания со штангой", "target": "3×5–8 · 80 кг", "sets_done": "80×5"},
        {"name": "Планка", "target": "3×0:45"}]


def test_snapshot_progress_of_an_exercise_done_twice(client, db, admin):
    for kg in (60, 65):
        w = start(client, "Жим штанги лёжа")
        put_set(client, w, w["exercises"][0]["id"], weight_kg=kg, reps=10)
        finish(client, w)
    db.expire_all()
    [p] = coach.snapshot(db, admin)["training"]["progress"]
    assert (p["name"], p["sessions"], p["unit"]) == ("Жим штанги лёжа", 2, "кг")
    assert p["first"] < p["last"] and p["last_date"] == _local_today().isoformat()


# ---------- the history line and the prompt ----------

def _days(n):
    return [{"name": f"Д{i}", "exercises": []} for i in range(n)]


@pytest.mark.parametrize("n, word", [(1, "1 день"), (2, "2 дня"), (5, "5 дней"), (11, "11 дней"), (21, "21 день")])
def test_action_line_save_program(n, word):
    line = coach.action_line({"type": "save_program", "status": "pending", "payload": {"name": "Фулбади", "days": _days(n)}})
    assert line == f"[предложено: сохранить программу «Фулбади» ({word}) — ждёт подтверждения]"


@pytest.mark.parametrize("n, word", [(1, "1 упражнение"), (2, "2 упражнения"), (5, "5 упражнений")])
def test_action_line_plan_workout(n, word):
    line = coach.action_line({"type": "plan_workout", "status": "done", "payload": {"kind": "Дом", "exercises": [{}] * n}})
    assert line == f"[предложено: начать тренировку «Дом» ({word}) — записано]"


def test_system_prompt_has_the_catalog():
    assert "{catalog}" not in coach.SYSTEM
    assert "Жим штанги лёжа" in coach.SYSTEM


# ---------- the coach changes the program in place ----------

def test_an_edit_keeps_the_days_and_their_history(client, db, coach_says):
    coach_says(tool_response("Ниже.", save_call()))
    msg = ask(client)
    assert decide(client, msg, msg["actions"][0]).status_code == 200
    before = client.get("/api/program").json()
    a, b = before["days"]
    w = start(client, program_day_id=a["id"])
    put_set(client, w, w["exercises"][0]["id"])
    finish(client, w)

    # Day B renamed and changed, a third day added, the name of the program is new too.
    edited = {"name": "Фулбади 2.0", "goal": "без становой", "edit": True, "days": [
        {"name": "День A", "exercises": [BENCH]},
        {"name": "День B — ноги", "exercises": [SQUAT]},
    ]}
    coach_says(tool_response("Поправил.", save_call(edited)))
    msg = ask(client)
    [action] = msg["actions"]
    assert action["summary"]["edit"] is True
    assert decide(client, msg, action).status_code == 200
    after = client.get("/api/program").json()
    assert db.query(Program).count() == 1
    assert (after["id"], after["name"], after["goal"]) == (before["id"], "Фулбади 2.0", "без становой")
    assert [d["id"] for d in after["days"]] == [a["id"], b["id"]]
    assert [d["name"] for d in after["days"]] == ["День A", "День B — ноги"]
    assert after["days"][0]["last_done"] == _local_today().isoformat()
    assert after["next_day_id"] == b["id"]
    assert [[e["exercise"]["name"] for e in d["exercises"]] for d in after["days"]] == [["Жим штанги лёжа"], ["Приседания со штангой"]]


def test_the_same_name_is_an_edit_and_another_name_a_new_program(client, db, coach_says):
    user = make_user(db, "edits")
    p = give_program(db, user)
    day_ids = [d.id for d in p.days]
    # No word from the coach, the same name: the day sent stays, the one not sent goes, new ones are added.
    # (With as many days as before, a renamed day would continue the one in its place: the test above.)
    same = tr.ProgramIn.model_validate({**PROGRAM, "name": " фулбади ", "days": [
        {"name": "Кардио", "exercises": [RUN]}, PROGRAM["days"][1], {"name": "День C", "exercises": [PLANK]}]}).model_dump()
    assert tr.edits_active(db, user.id, same)
    assert tr.create_program(db, user, same) is p
    db.commit()
    assert [d.name for d in p.days] == ["Кардио", "День B", "День C"] and p.days[1].id == day_ids[1]
    assert p.days[0].id not in day_ids and db.get(ProgramDay, day_ids[0]) is None

    other = tr.ProgramIn.model_validate({**PROGRAM, "name": "Сплит"}).model_dump()
    assert not tr.edits_active(db, user.id, other)
    q = tr.create_program(db, user, other)
    db.commit()
    assert q is not p and q.active and not p.active and p.archived_at is not None


def test_an_edit_with_no_program_makes_one(db):
    user = make_user(db, "first")
    p = tr.create_program(db, user, tr.ProgramIn.model_validate({**PROGRAM, "edit": True}).model_dump())
    db.commit()
    assert p.active and db.query(Program).filter_by(user_id=user.id).count() == 1
