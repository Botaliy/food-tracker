"""The «Статистика» sub-tab: /api/training/stats and the pure functions under it."""

from datetime import date, timedelta

import pytest

from app import training as tr
from tests.test_app import _local_today
from tests.test_training import bob_client, ex_id
from tests.test_training_extras import BENCH, done_workout, health, wk  # noqa: F401  (fixture)

D = date(2026, 12, 3)  # a Thursday
MON = date(2026, 11, 30)


def ago(n):
    return D - timedelta(days=n)


# ---------- pure ----------

@pytest.mark.parametrize("weeks, expected", [
    ([], 0),
    ([MON], 1),
    ([MON, MON - timedelta(weeks=1), MON - timedelta(weeks=2)], 3),
    ([MON - timedelta(weeks=1), MON - timedelta(weeks=2)], 2),  # nothing this week yet: the run is not broken
    ([MON, MON - timedelta(weeks=2)], 1),
    ([MON - timedelta(weeks=2)], 0),
])
def test_streak_weeks(weeks, expected):
    assert tr.streak_weeks(weeks, MON) == expected


def w(kg, reps):
    return {"weight_kg": kg, "reps": reps}


@pytest.mark.parametrize("measure, sessions, expected", [
    # the first session of an exercise is no record
    ("weight_reps", [(ago(1), [w(60, 10)])], None),
    ("weight_reps", [(ago(20), [w(60, 10)]), (ago(1), [w(65, 8)])],
     {"kind": "e1rm", "value": 82.5, "date": ago(1).isoformat(), "previous": 80.0}),
    # equal is not more
    ("weight_reps", [(ago(20), [w(60, 10)]), (ago(1), [w(60, 10)])], None),
    # beaten before the 30 days: not fresh
    ("weight_reps", [(ago(60), [w(60, 10)]), (ago(40), [w(70, 10)]), (ago(1), [w(65, 10)])], None),
    # two in the window: the latest one, against all before it
    ("weight_reps", [(ago(50), [w(60, 10)]), (ago(10), [w(62.5, 10)]), (ago(3), [w(65, 10)])],
     {"kind": "e1rm", "value": 86.5, "date": ago(3).isoformat(), "previous": 83.5}),
    ("weight_reps", [(ago(50), [w(60, 10)]), (ago(10), [w(70, 10)]), (ago(3), [w(65, 10)])],
     {"kind": "e1rm", "value": 93.5, "date": ago(10).isoformat(), "previous": 80.0}),
    # no e1rm anywhere (more than 12 reps): the best weight, with its reps
    ("weight_reps", [(ago(20), [w(20, 15)]), (ago(1), [w(22.5, 15), w(20, 20)])],
     {"kind": "weight", "value": 22.5, "reps": 15, "date": ago(1).isoformat(), "previous": 20}),
    ("reps", [(ago(20), [{"reps": 10}]), (ago(2), [{"reps": 12}, {"reps": 8}])],
     {"kind": "reps", "value": 12, "date": ago(2).isoformat(), "previous": 10}),
    ("time", [(ago(20), [{"seconds": 60}]), (ago(2), [{"seconds": 75}])],
     {"kind": "seconds", "value": 75, "date": ago(2).isoformat(), "previous": 60}),
    ("distance", [(ago(20), [{"seconds": 1800, "distance_km": 5}]), (ago(2), [{"seconds": 1500, "distance_km": 5.5}])],
     {"kind": "distance_km", "value": 5.5, "date": ago(2).isoformat(), "previous": 5}),
    ("distance", [(ago(20), [{"seconds": 1800}]), (ago(2), [{"seconds": 2400}])],
     {"kind": "minutes", "value": 40.0, "date": ago(2).isoformat(), "previous": 30.0}),
    # any order in
    ("reps", [(ago(2), [{"reps": 12}]), (ago(20), [{"reps": 10}])],
     {"kind": "reps", "value": 12, "date": ago(2).isoformat(), "previous": 10}),
])
def test_fresh_record(measure, sessions, expected):
    assert tr.fresh_record(measure, sessions, D - timedelta(days=29)) == expected


def test_muscle_sets_two_periods_in_the_catalog_order():
    rows = [(D, "ноги", 4), (ago(27), "ноги", 2), (ago(28), "ноги", 3), (ago(55), "грудь", 5), (ago(56), "спина", 9),
            (ago(10), "грудь", 3), (D + timedelta(days=1), "кор", 2), (ago(3), "нечто", 1)]
    assert tr.muscle_sets(D, rows) == [{"muscle": "грудь", "sets": 3, "prev_sets": 5},
                                       {"muscle": "ноги", "sets": 6, "prev_sets": 3}]


def test_training_stats_from_plain_data():
    bench = {"id": 1, "name": BENCH, "measure": "weight_reps", "muscle": "грудь"}
    workouts = [(ago(400), 50), (ago(20), 60), (ago(1), 45), (ago(1), 30)]  # the last one: from a watch, no sets
    sessions = [(ago(400), bench, [w(50, 10)]), (ago(20), bench, [w(60, 10)]), (ago(1), bench, [w(65, 8), w(60, 8)])]
    s = tr.training_stats(D, workouts, sessions)
    assert len(s["weeks"]) == 12 and s["weeks"][-1]["start"] == MON.isoformat()
    assert s["today"] == D.isoformat()
    assert s["weeks"][-1] == {"start": MON.isoformat(), "workouts": 2, "minutes": 75, "sets": 2, "volume_kg": 1000.0}
    assert s["weeks"][-4] == {"start": (MON - timedelta(weeks=3)).isoformat(), "workouts": 1, "minutes": 60, "sets": 1, "volume_kg": 600.0}
    assert s["calendar"] == [{"date": ago(20).isoformat(), "workouts": 1, "minutes": 60},
                             {"date": ago(1).isoformat(), "workouts": 2, "minutes": 75}]
    assert s["muscles"] == [{"muscle": "грудь", "sets": 3, "prev_sets": 0}]
    assert s["records"] == [{"exercise": {"id": 1, "name": BENCH, "measure": "weight_reps"}, "kind": "e1rm", "value": 82.5,
                             "date": ago(1).isoformat(), "previous": 80.0}]
    assert s["totals"] == {"workouts": 4, "minutes": 185, "volume_kg": 2100.0, "streak_weeks": 1}


def test_training_stats_keeps_ten_records_newest_first():
    sessions = []
    for i in range(12):
        e = {"id": i, "name": f"x{i}", "measure": "reps", "muscle": "кор"}
        sessions += [(ago(40), e, [{"reps": 5}]), (ago(i), e, [{"reps": 6}])]
    s = tr.training_stats(D, [], sessions)
    assert [r["exercise"]["id"] for r in s["records"]] == list(range(10))


# ---------- the endpoint ----------

def test_stats_endpoint(client, db, health):
    today = _local_today()
    for i, (days, sets) in enumerate([(14, [w(60, 10), w(60, 8)]), (7, [w(62.5, 8)]), (0, [w(65, 8)])]):
        done_workout(client, db, f"1{i}:00", 60, sets, day=today - timedelta(days=days))
    assert health(workouts=[wk("07:00", kind="Running", minutes=30)]).status_code == 200
    s = client.get("/api/training/stats").json()
    monday = today - timedelta(days=today.weekday())
    assert [x["start"] for x in s["weeks"]] == [(monday - timedelta(weeks=11 - i)).isoformat() for i in range(12)]
    assert s["weeks"][-1] == {"start": monday.isoformat(), "workouts": 2, "minutes": 90, "sets": 1, "volume_kg": 520.0}
    assert s["calendar"][-1] == {"date": today.isoformat(), "workouts": 2, "minutes": 90}
    assert [c["date"] for c in s["calendar"]] == [(today - timedelta(days=d)).isoformat() for d in (14, 7, 0)]
    assert s["muscles"] == [{"muscle": "грудь", "sets": 4, "prev_sets": 0}]
    assert s["records"] == [{"exercise": {"id": ex_id(client, BENCH), "name": BENCH, "measure": "weight_reps"},
                             "kind": "e1rm", "value": 82.5, "date": today.isoformat(), "previous": 80.0}]
    assert s["totals"] == {"workouts": 4, "minutes": 210, "volume_kg": 2100.0, "streak_weeks": 3}
    assert bob_client(db).get("/api/training/stats").json()["totals"] == {"workouts": 0, "minutes": 0, "volume_kg": 0, "streak_weeks": 0}


def test_stats_read_one_year_back(client, db):
    """Older workouts stay out of the totals and are not what a record is measured against."""
    today = _local_today()
    done_workout(client, db, "10:00", 60, [w(100, 5)], day=today - timedelta(days=tr.STATS_DAYS))
    done_workout(client, db, "11:00", 60, [w(60, 5)], day=today - timedelta(days=tr.STATS_DAYS - 1))
    done_workout(client, db, "12:00", 60, [w(70, 5)], day=today)
    s = client.get("/api/training/stats").json()
    assert s["totals"]["workouts"] == 2 and s["totals"]["volume_kg"] == 650.0
    assert [(r["value"], r["previous"]) for r in s["records"]] == [(tr.e1rm(70, 5), tr.e1rm(60, 5))]
    card = client.get(f"/api/exercises/{ex_id(client, BENCH)}").json()
    assert card["records"]["best_weight"]["weight_kg"] == 100  # the exercise's card still counts everything


def test_stats_without_workouts(client):
    s = client.get("/api/training/stats").json()
    assert len(s["weeks"]) == 12 and all(x["workouts"] == x["sets"] == x["volume_kg"] == 0 for x in s["weeks"])
    assert (s["calendar"], s["muscles"], s["records"]) == ([], [], [])
    assert s["totals"] == {"workouts": 0, "minutes": 0, "volume_kg": 0, "streak_weeks": 0}


def test_running_workout_is_not_in_stats(client, db):
    from tests.test_training import start
    w0 = start(client, BENCH)
    client.put(f"/api/workouts/{w0['id']}/sets/stats-set-0000000001",
               json={"workout_exercise_id": w0["exercises"][0]["id"], "set_no": 1, "weight_kg": 100, "reps": 5})
    s = client.get("/api/training/stats").json()
    assert s["totals"]["workouts"] == 0 and s["calendar"] == [] and s["muscles"] == []


def test_stats_needs_a_login():
    from fastapi.testclient import TestClient

    from app.main import app
    assert TestClient(app).get("/api/training/stats").status_code == 401
