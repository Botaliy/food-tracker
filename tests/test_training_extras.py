"""Training extras: stats, watch workouts glued to screen ones, coach cards, history, measurements."""

import csv
import io
import json
import zipfile
from datetime import date, datetime, timedelta
from itertools import count
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, update

from app import coach
from app import training as tr
from app.main import app
from app.models import Measurement, Workout, WorkoutSet
from app.routers import api
from tests.test_app import _local_today
from tests.test_coach_actions import ask, coach_says, decide, tool_response  # noqa: F401  (fixture)
from tests.test_training import bob_client, ex_id, finish, start

_keys = count(1)
T0 = datetime(2026, 12, 3, 10, 0, 0)
BENCH = "Жим штанги лёжа"
STRENGTH = "Traditional Strength Training"


def sec(n):
    return T0 + timedelta(seconds=n)


def mark(a, b):
    return {"started_at": sec(a), "finished_at": sec(b)}


def done_workout(client, db, started="18:00", minutes=60, sets=None, exercise=BENCH, day=None, kcal=None):
    sets = sets if sets is not None else [{"weight_kg": 60, "reps": 10}]
    w = start(client, exercise)
    we = w["exercises"][0]["id"]
    for i, s in enumerate(sets, 1):
        r = client.put(f"/api/workouts/{w['id']}/sets/extras-set-{next(_keys):010d}",
                       json={"workout_exercise_id": we, "set_no": i, **s})
        assert r.status_code == 200, r.text
    db.execute(update(Workout).where(Workout.id == w["id"]).values(started=started))
    db.commit()
    r = finish(client, w, minutes=minutes, **({"kcal": kcal} if kcal else {}))
    assert r.status_code == 200, r.text
    if day is not None:
        set_day(db, w["id"], day)
    return w["id"]


def set_day(db, workout_id, day):
    db.execute(update(Workout).where(Workout.id == workout_id).values(day=day))
    db.commit()


def workouts(db):
    db.expire_all()
    return db.scalars(select(Workout).order_by(Workout.id)).all()


def day_workouts(client):
    return client.get("/api/day").json()["workouts"]


@pytest.fixture
def health(client):
    token = client.post("/api/profile/health-token").json()["token"]
    anon = TestClient(app)

    def send(**body):
        return anon.post("/api/health", json=body, headers={"Authorization": f"Bearer {token}"})

    return send


def wk(time=None, kind=STRENGTH, minutes=55, day=None, **kw):
    out = {"type": kind, "minutes": minutes, **kw}
    if time:
        out["start"] = f"{day or _local_today()}T{time}:00+01:00"
    return out


def counts(created=0, merged=0, updated=0):
    return {"created": created, "merged": merged, "updated": updated}


# ---------- pure functions ----------

@pytest.mark.parametrize("weight, reps, expected", [
    (100, 1, 103.5), (100, 12, 140.0), (100, 13, None), (60, 5, 70.0), (62.5, 8, 79.0), (50, 10, 66.5),
    (None, 5, None), (0, 5, None), (100, 0, None), (100, None, None),
])
def test_e1rm(weight, reps, expected):
    assert tr.e1rm(weight, reps) == expected


@pytest.mark.parametrize("measure, sets, expected", [
    ("weight_reps", [{"weight_kg": 60, "reps": 10}, {"weight_kg": 80, "reps": 5}, {"weight_kg": 80, "reps": 6},
                     {"weight_kg": None, "reps": 15}],
     {"sets": "60×10, 80×5, 80×6, 15", "best_weight_kg": 80, "best_reps": 6, "e1rm": 96.0, "volume_kg": 1480.0,
      "total_reps": 36}),
    ("weight_reps", [{"weight_kg": None, "reps": 12}, {"weight_kg": 0, "reps": 10}],
     {"sets": "12, 10", "best_reps": 12, "volume_kg": 0.0, "total_reps": 22}),
    ("weight_reps", [{"weight_kg": 100, "reps": 20}], {"sets": "100×20", "best_weight_kg": 100, "best_reps": 20,
                                                       "volume_kg": 2000.0, "total_reps": 20}),
    ("reps", [{"reps": 15}, {"reps": 12}], {"sets": "15, 12", "best_reps": 15, "total_reps": 27}),
    ("reps", [{"reps": None}], {"sets": "–", "total_reps": 0}),
    ("time", [{"seconds": 45}, {"seconds": 60}], {"sets": "0:45, 1:00", "max_seconds": 60}),
    ("time", [{"seconds": None}], {"sets": "0:00"}),
    ("distance", [{"seconds": 1200, "distance_km": 3.0}, {"seconds": 600, "distance_km": 1.256}],
     {"sets": "20 мин · 3 км, 10 мин · 1,26 км", "minutes": 30.0, "distance_km": 4.26}),
    ("distance", [{"seconds": 1800}], {"sets": "30 мин", "minutes": 30.0}),
    ("distance", [{"distance_km": 5}], {"sets": "5 км", "distance_km": 5}),
    ("distance", [{}], {"sets": "–"}),
])
def test_session_stats(measure, sets, expected):
    assert tr.session_stats(measure, sets) == expected


def test_session_stats_reads_objects_too():
    s = SimpleNamespace(weight_kg=50, reps=10, seconds=None, distance_km=None)
    assert tr.session_stats("weight_reps", [s])["volume_kg"] == 500.0


@pytest.mark.parametrize("sets, expected", [
    ([mark(0, 60), mark(120, 180), mark(270, 300)], 75),
    ([mark(0, 60), mark(64, 100)], None),  # 4 s: a mistap
    ([mark(0, 60), mark(65, 100)], 5),
    ([mark(0, 60), mark(1860, 1900)], 1800),
    ([mark(0, 60), mark(1861, 1900)], None),  # a break
    ([mark(0, 60), mark(63, 100), mark(160, 200)], 60),
    ([mark(0, 60), {"started_at": None, "finished_at": None}, mark(200, 230)], None),
    ([{"started_at": None, "finished_at": None}] * 3, None),
    ([mark(0, 60)], None),
    ([], None),
])
def test_avg_rest_s(sets, expected):
    assert tr.avg_rest_s(sets) == expected


@pytest.mark.parametrize("a, am, b, bm, expected", [
    ("18:00", 60, "18:30", 30, True),
    ("18:00", 60, "19:20", 30, True),  # 20 minutes after the end: still the same
    ("18:00", 60, "19:21", 30, False),
    ("18:00", 60, "17:10", 30, True),
    ("18:00", 60, "17:09", 30, False),
    ("18:00", 60, "07:00", 55, False),
    ("18:00", None, "18:10", None, True),
    ("18:00", 60, None, 30, False),
    (None, 60, "18:00", 30, False),
    ("18:00", 60, "oops", 30, False),
])
def test_overlaps(a, am, b, bm, expected):
    assert tr.overlaps(a, am, b, bm) is expected


def cand(started, minutes=60):
    return SimpleNamespace(started=started, minutes=minutes)


def test_pick_match_takes_the_nearest_start():
    a, b = cand("18:00", 60), cand("18:30", 30)
    assert tr.pick_match("18:20", 10, [a, b]) is b
    assert tr.pick_match("18:05", 10, [b, a]) is a
    assert tr.pick_match("07:00", 30, [a, b]) is None


def test_pick_match_without_time_wants_one_candidate():
    a, b = cand("18:00"), cand("19:00")
    assert tr.pick_match(None, 40, [a]) is a
    assert tr.pick_match(None, 40, [a, b]) is None
    only = cand(None)
    assert tr.pick_match("18:00", 40, [only]) is only
    assert tr.pick_match(None, 40, []) is None


def test_pick_match_alone_not_ok_gives_nothing_without_time():
    a = cand("18:00")
    assert tr.pick_match(None, 40, [a], alone_ok=False) is None
    assert tr.pick_match("18:10", 40, [a], alone_ok=False) is a


@pytest.mark.parametrize("started, minutes, kind, expected", [
    ("18:03", 55, "Бег", "18:03"),
    (None, 30, "  Бег  Быстрый", "бег быстрый:30"),
    (None, 30, "Силовая Ёж", "силовая еж:30"),
    (None, 45, "Ё" * 50, "е" * 40),
    ("", 20, "Йога", "йога:20"),
])
def test_ext_key(started, minutes, kind, expected):
    assert tr.ext_key(started, minutes, kind) == expected


# ---------- parsing the Shortcut's words ----------

@pytest.mark.parametrize("value, expected", [
    ("Running", "Бег"), ("traditional strength training", "Силовая"), ("  Yoga ", "Йога"), ("HIIT", "Интервальная"),
    ("Indoor Cycling", "Велосипед"), ("HKWorkoutActivityTypeIndoorCycling", "Велосипед"),
    ("HKWorkoutActivityTypeRunning", "Бег"), ("Stair Stepper", "Лестница"), ("Other", "Тренировка"),
    (None, "Тренировка"), ("", "Тренировка"), ("   ", "Тренировка"), ("Теннис", "Теннис"), ("Х" * 60, "Х" * 40),
])
def test_workout_kind(value, expected):
    assert api._workout_kind(value) == expected


@pytest.mark.parametrize("value, expected", [
    ("2026-12-03T18:03:00+01:00", (date(2026, 12, 3), "18:03")),
    ("2026-12-03 07:05:00", (date(2026, 12, 3), "07:05")),
    ("03.12.2026, 18:03", (date(2026, 12, 3), "18:03")),
    ("18:03", (None, "18:03")), ("9:05", (None, "09:05")), ("2026-12-03", (date(2026, 12, 3), None)),
    ("мусор", (None, None)), ("25:99", (None, None)), ("", (None, None)), (None, (None, None)),
])
def test_workout_start(value, expected):
    assert api._workout_start(value) == expected


@pytest.mark.parametrize("value, expected", [
    (45, 45), ("45 мин", 45), ("45:12", 45.2), ("0:45:12", 45.2), ("1:30:00", 90), (2700, 45), (600, 600),
    (30.5, 30.5), (None, None), ("abc", None), ("", None),
])
def test_workout_minutes(value, expected):
    assert api._workout_minutes(value) == (pytest.approx(expected) if expected is not None else None)


@pytest.mark.parametrize("value, expected", [
    ([{"a": 1}, "x", 3], [{"a": 1}]), ({"a": 1}, [{"a": 1}]), ('[{"a": 1}, {"b": 2}]', [{"a": 1}, {"b": 2}]),
    ('{"a": 1}', [{"a": 1}]), ("", []), ("  ", []), ([], []), (["x"], []),
    ("garbage", None), ("{broken", None), (5, None), (None, None),
])
def test_health_workouts(value, expected):
    assert api._health_workouts(value) == expected


FALLBACK = date(2026, 12, 3)


def hw(**kw):
    base = {"day": FALLBACK, "started": None, "minutes": 45, "kind": "Тренировка", "kcal": None, "distance_km": None,
            "avg_hr": None}
    return {**base, **kw}


@pytest.mark.parametrize("raw, expected", [
    ({"minutes": 45}, hw()),
    ({"duration": "0:45:12", "type": "running", "start": "2026-12-01T07:00:00+01:00", "kcal": "412,4 ккал", "avg_hr": 131},
     hw(day=date(2026, 12, 1), started="07:00", minutes=45, kind="Бег", kcal=412, avg_hr=131)),
    ({"minutes": 30, "distance": 5000}, hw(minutes=30, distance_km=5.0)),
    ({"minutes": 30, "distance": 500}, hw(minutes=30, distance_km=500.0)),
    ({"minutes": 30, "distance": 12.5}, hw(minutes=30, distance_km=12.5)),
    ({"minutes": 30, "distance_km": 0}, hw(minutes=30)),
    ({"minutes": 30, "kcal": 0}, hw(minutes=30)),
    ({"minutes": 30, "kcal": 5001}, hw(minutes=30)),
    ({"minutes": 30, "active_kcal": 5000}, hw(minutes=30, kcal=5000)),
    ({"minutes": 30, "avg_hr": 29}, hw(minutes=30)),
    ({"minutes": 30, "avg_hr": 231}, hw(minutes=30)),
    ({"minutes": 30, "avg_hr": 30}, hw(minutes=30, avg_hr=30)),
    ({"minutes": 1.4}, hw(minutes=1)),
    ({"minutes": 2700}, hw(minutes=45)),
])
def test_health_workout(raw, expected):
    assert api._health_workout(raw, FALLBACK) == expected


@pytest.mark.parametrize("raw", [{}, {"kcal": 300}, {"minutes": 0}, {"minutes": 0.4}, {"minutes": "много"}])
def test_health_workout_without_a_length_is_none(raw):
    assert api._health_workout(raw, FALLBACK) is None


# ---------- /api/health: a watch workout and the one done on the screen ----------

def test_watch_workout_joins_the_screen_one(client, db, health):
    wid = done_workout(client, db, "18:00", 60)
    r = health(workouts=[wk("18:03", minutes=55, kcal=412)])
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "date": _local_today().isoformat(), "workouts": counts(merged=1)}
    [w] = day_workouts(client)
    assert (w["id"], w["kcal"], w["sets_count"], w["time"], w["minutes"], w["source"]) == (wid, 412, 1, "18:00", 60, "manual")

    before = day_workouts(client)
    assert health(workouts=[wk("18:03", minutes=55, kcal=412)]).json()["workouts"] == counts(updated=1)
    assert day_workouts(client) == before


def test_typed_kcal_survive_the_watch(client, db, health):
    done_workout(client, db, "18:00", 60, kcal=300)
    assert health(workouts=[wk("18:03", kcal=412, avg_hr=128)]).json()["workouts"] == counts(merged=1)
    [w] = day_workouts(client)
    assert (w["kcal"], w["avg_hr"]) == (300, 128)
    assert health(workouts=[wk("18:03", kcal=450, avg_hr=140)]).json()["workouts"] == counts(updated=1)
    [w] = day_workouts(client)
    assert (w["kcal"], w["avg_hr"]) == (300, 128)


def test_watch_only_workout_follows_the_watch(client, health):
    run = lambda **kw: wk("07:00", kind="Running", minutes=30, **kw)  # noqa: E731
    assert health(workouts=[run(kcal=300)]).json()["workouts"] == counts(created=1)
    [w] = day_workouts(client)
    assert (w["source"], w["kind"], w["kcal"], w["minutes"], w["time"]) == ("watch", "Бег", 300, 30, "07:00")
    assert health(workouts=[run(kcal=300)]).json()["workouts"] == counts(updated=1)
    assert len(day_workouts(client)) == 1
    assert health(workouts=[wk("07:00", kind="Running", minutes=32, kcal=320)]).json()["workouts"] == counts(updated=1)
    [w] = day_workouts(client)
    assert (w["kcal"], w["minutes"]) == (320, 32)


def test_watch_workout_at_another_time_is_a_second_record(client, db, health):
    done_workout(client, db, "18:00", 60)
    assert health(workouts=[wk("07:00", kind="Running", minutes=55, kcal=300)]).json()["workouts"] == counts(created=1)
    assert sorted(w["time"] for w in day_workouts(client)) == ["07:00", "18:00"]
    assert [w["kcal"] for w in sorted(day_workouts(client), key=lambda w: w["time"])] == [300, None]


def test_health_with_only_workouts_is_valid(client, health):
    assert health(workouts=[]).json() == {"ok": True, "date": _local_today().isoformat(), "workouts": counts()}
    assert health(workouts=[wk("07:00", minutes=20)]).status_code == 200
    assert health(workouts=json.dumps([wk("08:00", minutes=20)])).json()["workouts"] == counts(created=1)
    assert len(day_workouts(client)) == 2


def test_health_without_numbers_or_workouts_is_400(client, health):
    assert health(foo=1).status_code == 400
    assert health(workouts="garbage").status_code == 400
    assert health(workouts="garbage", steps=100).status_code == 200


def test_health_skips_unusable_workouts_silently(client, health):
    old = _local_today() - timedelta(days=40)
    r = health(workouts=[{"type": "Running", "start": f"{_local_today()}T07:00:00"}, wk("07:00", day=old),
                         wk("09:00", minutes=0), "nonsense"])
    assert r.status_code == 200 and r.json()["workouts"] == counts()
    assert day_workouts(client) == []


def test_health_takes_the_first_20_workouts(client, db, health):
    r = health(workouts=[wk(f"{h:02d}:00", minutes=20) for h in range(21)])
    assert r.json()["workouts"] == counts(created=20)
    assert [w.started for w in workouts(db)] == [f"{h:02d}:00" for h in range(20)]


def test_watch_without_a_start_joins_the_only_workout_of_the_day(client, db, health):
    wid = done_workout(client, db, "18:00", 60)
    assert health(workouts=[wk(kcal=350)]).json()["workouts"] == counts(merged=1)
    [w] = day_workouts(client)
    assert (w["id"], w["kcal"]) == (wid, 350)
    assert health(workouts=[wk(kcal=350)]).json()["workouts"] == counts(updated=1)


def test_watch_run_with_km_does_not_join_a_gym_session(client, db, health):
    done_workout(client, db, "18:00", 60)
    r = health(workouts=[wk(kind="Running", minutes=30, distance=5000)])
    assert r.json()["workouts"] == counts(created=1)
    assert sorted(w["kind"] for w in day_workouts(client)) == ["Бег", "Силовая"]


def test_watch_without_a_start_and_two_screen_workouts_is_separate(client, db, health):
    done_workout(client, db, "09:00", 30)
    done_workout(client, db, "18:00", 60)
    assert health(workouts=[wk(kcal=350)]).json()["workouts"] == counts(created=1)
    assert len(day_workouts(client)) == 3


# ---------- the other way round: finishing a workout that a watch already sent ----------

def test_finish_takes_in_the_watch_record(client, db, health):
    assert health(workouts=[wk("18:05", minutes=55, kcal=400, avg_hr=130)]).json()["workouts"] == counts(created=1)
    wid = done_workout(client, db, "18:00", 60)
    [w] = workouts(db)
    assert (w.id, w.kcal, w.avg_hr, w.ext_key, w.source, w.minutes) == (wid, 400, 130, "18:05", "manual", 60)
    assert len(day_workouts(client)) == 1 and day_workouts(client)[0]["sets_count"] == 1
    assert health(workouts=[wk("18:05", minutes=55, kcal=400)]).json()["workouts"] == counts(updated=1)
    assert len(workouts(db)) == 1


def test_finish_keeps_a_watch_record_from_another_time(client, db, health):
    health(workouts=[wk("07:00", kind="Running", minutes=30, kcal=250)])
    done_workout(client, db, "18:00", 60)
    assert sorted((w.started, w.kcal) for w in workouts(db)) == [("07:00", 250), ("18:00", None)]


def test_finish_keeps_a_timeless_run_with_km(client, db, health):
    health(workouts=[wk(kind="Running", minutes=30, distance_km=5)])
    done_workout(client, db, "18:00", 60)
    assert sorted(w.kind for w in workouts(db)) == ["Бег", "Силовая"]


def test_finish_takes_in_a_timeless_record_without_km(client, db, health):
    health(workouts=[wk(minutes=40, kind="Other", kcal=250)])
    wid = done_workout(client, db, "18:00", 60)
    [w] = workouts(db)
    assert (w.id, w.kcal, w.ext_key) == (wid, 250, "тренировка:40")
    assert health(workouts=[wk(minutes=40, kind="Other", kcal=250)]).json()["workouts"] == counts(updated=1)


# ---------- the coach's log_workout card ----------

def card(**kw):
    return ("log_workout", {"kind": "Силовая", "minutes": 50, "kcal": 0, "distance_km": 0, "avg_hr": 0, "time": "18:10", **kw})


def test_card_at_the_time_of_a_screen_workout_joins_it(client, db, coach_says):
    wid = done_workout(client, db, "18:00", 60)
    coach_says(tool_response("Карточка ниже.", card(kcal=350)))
    msg = ask(client)
    r = decide(client, msg, msg["actions"][0])
    assert r.status_code == 200
    assert r.json()["merged_into"] == wid and r.json()["actions"][0]["summary"]["merged_into"] == wid
    assert client.get("/api/coach").json()["messages"][1]["actions"][0]["summary"]["merged_into"] == wid
    [w] = workouts(db)
    assert (w.id, w.kcal, w.source) == (wid, 350, "manual")


def test_two_cards_without_a_screen_workout_are_two_records(client, db, coach_says):
    coach_says(tool_response("Карточки.", card(time="07:10"), card(time="07:10")))
    msg = ask(client)
    for a in msg["actions"]:
        r = decide(client, msg, a)
        assert "merged_into" not in r.json()
    assert len(workouts(db)) == 2


def test_run_card_without_time_is_not_the_gym_session(client, db, coach_says):
    done_workout(client, db, "18:00", 60)
    coach_says(tool_response("Карточка ниже.", card(kind="Бег", minutes=30, distance_km=5, time="")))
    msg = ask(client, "пробежал 5 км")
    r = decide(client, msg, msg["actions"][0])
    assert "merged_into" not in r.json() and "merged_into" not in r.json()["actions"][0]["summary"]
    assert sorted((w.kind, w.distance_km) for w in workouts(db)) == [("Бег", 5), ("Силовая", None)]


# ---------- an exercise's history and the weeks ----------

def bench_sessions(client, db):
    today = _local_today()
    plan = [(today, [{"weight_kg": 65, "reps": 8}]),
            (today - timedelta(days=14), [{"weight_kg": 60, "reps": 10}, {"weight_kg": 60, "reps": 8}]),
            (today - timedelta(days=7), [{"weight_kg": 62.5, "reps": 8}])]
    for i, (day, sets) in enumerate(plan):
        done_workout(client, db, f"1{i}:00", 60, sets, day=day)


def test_exercise_history(client, db):
    bench_sessions(client, db)
    today = _local_today()
    h = client.get(f"/api/exercises/{ex_id(client, BENCH)}/history").json()
    assert [x["date"] for x in h] == [(today - timedelta(days=d)).isoformat() for d in (14, 7, 0)]
    assert [(x["e1rm"], x["volume_kg"], x["best_weight_kg"], x["best_reps"], x["total_reps"], x["sets"]) for x in h] == [
        (80.0, 1080.0, 60, 10, 18, "60×10, 60×8"), (79.0, 500.0, 62.5, 8, 8, "62,5×8"), (82.5, 520.0, 65, 8, 8, "65×8")]
    assert all(isinstance(x["workout_id"], int) for x in h)


def test_running_workout_is_not_in_history_or_summary(client, db):
    bench_sessions(client, db)
    w = start(client, BENCH)
    client.put(f"/api/workouts/{w['id']}/sets/extras-set-{next(_keys):010d}",
               json={"workout_exercise_id": w["exercises"][0]["id"], "set_no": 1, "weight_kg": 100, "reps": 5})
    assert len(client.get(f"/api/exercises/{ex_id(client, BENCH)}/history").json()) == 3
    s = client.get("/api/training/summary").json()
    assert s["exercises"][0]["sessions"] == 3 and s["weeks"][-1]["workouts"] == 1


def test_training_summary(client, db):
    bench_sessions(client, db)
    done_workout(client, db, "10:00", 30, [{"reps": 12}], exercise="Отжимания")
    today = _local_today()
    s = client.get("/api/training/summary").json()
    assert len(s["weeks"]) == 8
    monday = today - timedelta(days=today.weekday())
    assert [w["start"] for w in s["weeks"]] == [(monday - timedelta(weeks=7 - i)).isoformat() for i in range(8)]
    assert all(date.fromisoformat(w["start"]).weekday() == 0 for w in s["weeks"])
    assert s["weeks"][-1] == {"start": monday.isoformat(), "workouts": 2, "minutes": 90, "sets": 2}
    assert s["weeks"][-2] == {"start": (monday - timedelta(weeks=1)).isoformat(), "workouts": 1, "minutes": 60, "sets": 1}
    assert s["weeks"][-3]["workouts"] == 1 and s["weeks"][-3]["sets"] == 2
    assert all(w["workouts"] == 0 for w in s["weeks"][:-3])
    assert s["exercises"] == [{"id": ex_id(client, BENCH), "name": BENCH, "measure": "weight_reps", "sessions": 3,
                               "last_date": today.isoformat(), "first": 80.0, "last": 82.5, "unit": "кг"}]


def test_summary_is_empty_without_workouts(client):
    s = client.get("/api/training/summary").json()
    assert len(s["weeks"]) == 8 and s["exercises"] == []
    assert all(w["workouts"] == w["minutes"] == w["sets"] == 0 for w in s["weeks"])


def test_history_of_someone_elses_exercise_is_404(client, db):
    bob = bob_client(db)
    mine = bob.post("/api/exercises", json={"name": "Мой кабель", "muscle": "грудь", "equipment": "другое",
                                            "measure": "weight_reps"}).json()
    assert bob.get(f"/api/exercises/{mine['id']}/history").status_code == 200
    assert client.get(f"/api/exercises/{mine['id']}/history").status_code == 404
    assert client.get("/api/exercises/999999/history").status_code == 404


# ---------- an exercise's card: records and how to do it ----------

D1, D2, D3 = date(2026, 11, 1), date(2026, 11, 8), date(2026, 11, 15)


@pytest.mark.parametrize("measure, sessions, expected", [
    ("weight_reps", [], {"sessions": 0}),
    ("weight_reps", [(D1, [{"weight_kg": 60, "reps": 10}, {"weight_kg": 60, "reps": 8}]),
                     (D2, [{"weight_kg": 65, "reps": 5}]),
                     (D3, [{"weight_kg": 65, "reps": 5}, {"weight_kg": 50, "reps": 12}])],
     {"sessions": 3, "last_date": "2026-11-15", "best_weight": {"weight_kg": 65, "reps": 5, "date": "2026-11-08"},
      "best_e1rm": {"value": 80.0, "date": "2026-11-01"}, "best_volume": {"kg": 1080.0, "date": "2026-11-01"}}),
    # the same weight with more reps takes it; the order given does not matter
    ("weight_reps", [(D2, [{"weight_kg": 80, "reps": 6}]), (D1, [{"weight_kg": 80, "reps": 5}])],
     {"sessions": 2, "last_date": "2026-11-08", "best_weight": {"weight_kg": 80, "reps": 6, "date": "2026-11-08"},
      "best_e1rm": {"value": 96.0, "date": "2026-11-08"}, "best_volume": {"kg": 480.0, "date": "2026-11-08"}}),
    # 20 reps: no e1RM
    ("weight_reps", [(D1, [{"weight_kg": 40, "reps": 20}])],
     {"sessions": 1, "last_date": "2026-11-01", "best_weight": {"weight_kg": 40, "reps": 20, "date": "2026-11-01"},
      "best_volume": {"kg": 800.0, "date": "2026-11-01"}}),
    # no weight at all: the reps say something
    ("weight_reps", [(D1, [{"weight_kg": None, "reps": 12}]), (D2, [{"weight_kg": 0, "reps": 15}])],
     {"sessions": 2, "last_date": "2026-11-08", "best_reps": {"reps": 15, "date": "2026-11-08"}}),
    ("reps", [(D1, [{"reps": 15}, {"reps": 12}]), (D2, [{"reps": 15}, {"reps": 10}, {"reps": 10}]), (D3, [{"reps": None}])],
     {"sessions": 3, "last_date": "2026-11-15", "best_reps": {"reps": 15, "date": "2026-11-01"},
      "best_total_reps": {"reps": 35, "date": "2026-11-08"}}),
    ("time", [(D1, [{"seconds": 45}, {"seconds": 60}]), (D2, [{"seconds": 60}]), (D3, [{"seconds": None}])],
     {"sessions": 3, "last_date": "2026-11-15", "best_seconds": {"seconds": 60, "date": "2026-11-01"}}),
    ("time", [(D1, [{"seconds": None}])], {"sessions": 1, "last_date": "2026-11-01"}),
    ("distance", [(D1, [{"seconds": 1200, "distance_km": 3.0}, {"seconds": 600, "distance_km": 1.256}]),
                  (D2, [{"seconds": 2400, "distance_km": 4.0}])],
     {"sessions": 2, "last_date": "2026-11-08", "best_distance": {"km": 4.26, "date": "2026-11-01"},
      "best_minutes": {"minutes": 40.0, "date": "2026-11-08"}}),
    ("distance", [(D1, [{"seconds": 1800}])],
     {"sessions": 1, "last_date": "2026-11-01", "best_minutes": {"minutes": 30.0, "date": "2026-11-01"}}),
])
def test_records(measure, sessions, expected):
    assert tr.records(measure, sessions) == expected


def test_records_read_objects_too():
    s = SimpleNamespace(weight_kg=50, reps=10, seconds=None, distance_km=None)
    assert tr.records("weight_reps", [(D1, [s])])["best_volume"] == {"kg": 500.0, "date": "2026-11-01"}


def test_exercise_card(client, db, monkeypatch):
    monkeypatch.setattr(tr, "HISTORY_SESSIONS", 1)  # records go over every session, not the history's last ones
    today = _local_today()
    done_workout(client, db, "10:00", 60, [{"weight_kg": 80, "reps": 5}], day=today - timedelta(days=7))
    done_workout(client, db, "11:00", 60, [{"weight_kg": 72.5, "reps": 10}, {"weight_kg": 72.5, "reps": 8}], day=today)
    eid = ex_id(client, BENCH)
    r = client.get(f"/api/exercises/{eid}")
    assert r.status_code == 200
    c = r.json()
    assert {k: c[k] for k in ("id", "name", "measure", "own")} == {"id": eid, "name": BENCH, "measure": "weight_reps", "own": False}
    assert c["guide"] is not None
    assert c["records"] == {"sessions": 2, "last_date": today.isoformat(),
                            "best_weight": {"weight_kg": 80, "reps": 5, "date": (today - timedelta(days=7)).isoformat()},
                            "best_e1rm": {"value": 96.5, "date": today.isoformat()},
                            "best_volume": {"kg": 1305.0, "date": today.isoformat()}}
    assert len(client.get(f"/api/exercises/{eid}/history").json()) == 1


def test_exercise_card_without_workouts(client):
    c = client.get(f"/api/exercises/{ex_id(client, 'Планка')}").json()
    assert c["records"] == {"sessions": 0} and c["measure"] == "time"


def test_own_exercise_card_has_no_guide_and_is_404_for_others(client, db):
    bob = bob_client(db)
    mine = bob.post("/api/exercises", json={"name": "Мой кабель", "muscle": "грудь", "equipment": "другое",
                                            "measure": "weight_reps"}).json()
    c = bob.get(f"/api/exercises/{mine['id']}")
    assert c.status_code == 200
    assert c.json()["guide"] is None and c.json()["own"] is True and c.json()["records"] == {"sessions": 0}
    assert client.get(f"/api/exercises/{mine['id']}").status_code == 404
    assert client.get("/api/exercises/999999").status_code == 404


# ---------- body measurements ----------

def kind_of(r, kind):
    return next(k for k in r.json()["kinds"] if k["kind"] == kind)


def put_m(client, values, **kw):
    return client.put("/api/measurements", json={"values": values, **kw})


def test_measurements_put_upserts_and_deletes(client, db):
    today = _local_today().isoformat()
    r = put_m(client, {"waist": 90.5, "chest": 100})
    assert r.status_code == 200
    assert kind_of(r, "waist")["last"] == {"date": today, "cm": 90.5}
    assert len(r.json()["kinds"]) == 6

    r = put_m(client, {"waist": 89.5})
    assert db.query(Measurement).filter_by(kind="waist").count() == 1
    assert kind_of(r, "waist")["last"]["cm"] == 89.5 and kind_of(r, "waist")["previous"] is None
    assert kind_of(r, "chest")["last"]["cm"] == 100

    r = put_m(client, {"waist": None})
    assert kind_of(r, "waist")["last"] is None and kind_of(r, "waist")["points"] == []
    assert kind_of(r, "chest")["last"]["cm"] == 100
    assert put_m(client, {"waist": None}).status_code == 200


def test_measurements_get_last_previous_first_points(client):
    today = _local_today()
    for days, cm in ((60, 95), (30, 92), (0, 90)):
        assert put_m(client, {"waist": cm}, date=(today - timedelta(days=days)).isoformat()).status_code == 200
    k = kind_of(client.get("/api/measurements"), "waist")
    d = lambda n, cm: {"date": (today - timedelta(days=n)).isoformat(), "cm": cm}  # noqa: E731
    assert k["last"] == d(0, 90) and k["previous"] == d(30, 92) and k["first"] == d(60, 95)
    assert k["points"] == [d(60, 95), d(30, 92), d(0, 90)]
    assert k["label"] == "Талия" and kind_of(client.get("/api/measurements"), "neck")["last"] is None


@pytest.mark.parametrize("days, status", [(1, 400), (-365, 200), (-366, 400), (0, 200)])
def test_measurement_date_bounds(client, days, status):
    day = (_local_today() + timedelta(days=days)).isoformat()
    assert put_m(client, {"waist": 90}, date=day).status_code == status


@pytest.mark.parametrize("values", [{"waist": 9.9}, {"waist": 300.1}, {"knee": 50}, {}, {"waist": "wide"}])
def test_measurement_bad_values_are_422(client, values):
    assert put_m(client, values).status_code == 422


def test_measurement_value_bounds_are_inclusive(client):
    assert put_m(client, {"waist": 10, "chest": 300}).status_code == 200


def test_measurements_are_private(client, db):
    bob = bob_client(db)
    assert put_m(bob, {"waist": 70}).status_code == 200
    assert kind_of(client.get("/api/measurements"), "waist")["last"] is None
    put_m(client, {"waist": 90})
    assert kind_of(bob.get("/api/measurements"), "waist")["last"]["cm"] == 70


def test_measurements_in_export(client):
    put_m(client, {"waist": 90, "chest": 100})
    today = _local_today().isoformat()
    zf = zipfile.ZipFile(io.BytesIO(client.get("/api/export").content))
    rows = list(csv.reader(io.StringIO(zf.read("measurements.csv").decode("utf-8-sig"))))
    assert rows == [["date", "kind", "cm"], [today, "chest", "100.0"], [today, "waist", "90.0"]]


def add_m(db, user, days_ago, cm, kind="waist"):
    db.add(Measurement(user_id=user.id, day=_local_today() - timedelta(days=days_ago), kind=kind, cm=cm))
    db.commit()


def test_snapshot_has_no_measurements_key_without_any(client, db, admin):
    assert "measurements" not in coach.snapshot(db, admin)


def test_snapshot_measurements_with_a_month_change(client, db, admin):
    add_m(db, admin, 30, 92)
    add_m(db, admin, 0, 90)
    add_m(db, admin, 0, 101, kind="chest")
    m = coach.snapshot(db, admin)["measurements"]
    assert m["waist"] == {"last_cm": 90, "last_date": _local_today().isoformat(), "change_cm_30d": -2.0}
    assert m["chest"] == {"last_cm": 101, "last_date": _local_today().isoformat()}
    assert "neck" not in m


@pytest.mark.parametrize("days_ago, has_change", [(10, False), (19, False), (20, True), (45, True), (46, False)])
def test_measurement_change_needs_a_reference_20_to_45_days_back(client, db, admin, days_ago, has_change):
    add_m(db, admin, days_ago, 92)
    add_m(db, admin, 0, 90)
    assert ("change_cm_30d" in coach.snapshot(db, admin)["measurements"]["waist"]) is has_change


def test_measurement_change_uses_the_reference_nearest_30_days(client, db, admin):
    add_m(db, admin, 44, 95)
    add_m(db, admin, 31, 93)
    add_m(db, admin, 21, 91)
    add_m(db, admin, 0, 90)
    assert coach.snapshot(db, admin)["measurements"]["waist"]["change_cm_30d"] == -3.0


# ---------- what the coach sees of recent workouts ----------

def test_recent_workouts_target_rest_skipped_and_numbers(client, db, admin):
    bench, plank = ex_id(client, BENCH), ex_id(client, "Планка")
    w = client.post("/api/workouts", json={"exercises": [
        {"exercise_id": bench, "target_sets": 3, "reps_min": 8, "reps_max": 12, "target_weight_kg": 60},
        {"exercise_id": ex_id(client, "Отжимания")}, {"exercise_id": plank}]}).json()
    bench_we, push_we, plank_we = (e["id"] for e in w["exercises"])
    for n, (a, b) in enumerate([(0, 60), (120, 180), (270, 300)], 1):
        r = client.put(f"/api/workouts/{w['id']}/sets/extras-set-{next(_keys):010d}", json={
            "workout_exercise_id": bench_we, "set_no": n, "weight_kg": 60, "reps": 10,
            "started_at": sec(a).isoformat(), "finished_at": sec(b).isoformat()})
        assert r.status_code == 200
    client.put(f"/api/workouts/{w['id']}/sets/extras-set-{next(_keys):010d}",
               json={"workout_exercise_id": push_we, "set_no": 1, "reps": 15})
    assert client.put(f"/api/workouts/{w['id']}/exercises/{plank_we}", json={"skipped": True}).status_code == 200
    assert finish(client, w, minutes=45, kcal=320).status_code == 200
    db.execute(update(Workout).where(Workout.id == w["id"]).values(avg_hr=118))
    db.commit()

    [recent] = coach.snapshot(db, admin)["training"]["recent_workouts"]
    assert (recent["kcal"], recent["avg_hr"], recent["minutes"]) == (320, 118, 45)
    assert recent["exercises"] == [
        {"name": BENCH, "sets": "60×10, 60×10, 60×10", "target": "3×8–12 · 60 кг", "avg_rest_s": 75},
        {"name": "Отжимания", "sets": "15"},
        {"name": "Планка", "sets": "", "skipped": True}]


def test_recent_workouts_leave_out_kcal_and_hr_when_unknown(client, db, admin):
    done_workout(client, db, "18:00", 60)
    [recent] = coach.snapshot(db, admin)["training"]["recent_workouts"]
    assert "kcal" not in recent and "avg_hr" not in recent
    assert recent["exercises"] == [{"name": BENCH, "sets": "60×10"}]
    assert db.query(WorkoutSet).count() == 1


# ---------- the overview «Тренировки» opens with ----------

def test_overview_is_the_six_answers_in_one(client, db):
    done_workout(client, db)
    w = start(client, BENCH)
    o = client.get("/api/training/overview").json()
    assert o["current"]["value"]["id"] == w["id"]
    assert o["program"] == {"value": client.get("/api/program").json()}
    assert o["last"] == {"value": client.get("/api/workouts/last?limit=10").json()}
    assert o["summary"] == {"value": client.get("/api/training/summary").json()}
    assert o["measurements"] == {"value": client.get("/api/measurements").json()}
    assert o["stats"] == {"value": client.get("/api/training/stats").json()}


def test_overview_block_failing_leaves_the_others(client, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("no")
    monkeypatch.setattr(tr, "stats", boom)
    o = client.get("/api/training/overview").json()
    assert o["stats"] == {"error": "Не удалось загрузить", "status": 500}
    assert o["current"] == {"value": None}
    assert "value" in o["summary"]


def test_overview_middle_block_failing_leaves_the_later_ones(client, monkeypatch):
    # The failed block rolls the session back: the blocks after it still read the database.
    def boom(*a, **k):
        raise RuntimeError("no")
    monkeypatch.setattr(tr, "training_summary", boom)
    o = client.get("/api/training/overview").json()
    assert o["summary"] == {"error": "Не удалось загрузить", "status": 500}
    assert "value" in o["last"]
    assert "value" in o["measurements"]
    assert "value" in o["stats"]


def test_overview_needs_a_user():
    assert TestClient(app).get("/api/training/overview").status_code == 401
