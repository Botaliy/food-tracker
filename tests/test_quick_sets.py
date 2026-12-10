"""«Записать подход»: single sets through the day, no workout started."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from app import training as tr
from app.models import Workout, WorkoutSet
from tests.test_app import _local_today
from tests.test_training import bob_client, done_workout, ex_id, start
from tests.test_training_extras import counts, health, wk  # noqa: F401  (fixture)

PULL = "Подтягивания"


def key(n):
    return f"quick-set-key-{n:06d}"


def log(client, n, name=PULL, **values):
    values = values or {"reps": 2}
    return client.put(f"/api/quick-sets/{key(n)}", json={"exercise_id": ex_id(client, name), **values})


def test_sets_go_into_one_finished_record_of_the_day(client, db):
    for n, reps in enumerate((2, 1, 2), 1):
        r = log(client, n, reps=reps)
        assert r.status_code == 200, r.text
    [w] = db.scalars(select(Workout)).all()
    assert (w.source, w.kind, w.in_progress, w.minutes, w.day) == (tr.QUICK, tr.QUICK_KIND, False, 0, _local_today())
    [we] = w.exercises
    assert [(s.set_no, s.reps) for s in we.sets] == [(1, 2), (2, 1), (3, 2)]
    assert all(s.finished_at is not None and s.started_at is None for s in we.sets)

    q = client.get("/api/quick-sets").json()
    assert q["day"] == _local_today().isoformat() and q["workout_id"] == w.id
    [ex] = q["exercises"]
    assert ex["exercise"]["name"] == PULL and [s["reps"] for s in ex["sets"]] == [2, 1, 2]
    [recent] = q["recent"]
    assert recent["exercise"]["name"] == PULL and recent["last"]["reps"] == 2
    assert client.get("/api/training/overview").json()["quick"]["value"] == q


def test_a_retried_set_is_written_once(client, db):
    for _ in range(2):
        assert log(client, 1, reps=2).status_code == 200
    assert db.query(WorkoutSet).count() == 1


def test_a_set_needs_a_value_and_a_good_key(client):
    assert log(client, 1, weight_kg=10).status_code == 400
    r = client.put("/api/quick-sets/short", json={"exercise_id": ex_id(client, PULL), "reps": 1})
    assert r.status_code == 400


def test_a_queued_set_lands_on_its_own_day_and_never_in_the_future(client, db):
    yesterday = datetime.now(UTC) - timedelta(days=1)
    assert log(client, 1, reps=3, at=yesterday.isoformat()).status_code == 200
    assert log(client, 2, reps=1, at=(datetime.now(UTC) + timedelta(hours=5)).isoformat()).status_code == 200
    days = sorted(w.day for w in db.scalars(select(Workout)))
    assert days == [_local_today() - timedelta(days=1), _local_today()]
    s = db.scalar(select(WorkoutSet).where(WorkoutSet.client_key == key(2)))
    assert s.finished_at <= datetime.now(UTC).replace(tzinfo=None)


def test_delete_renumbers_and_drops_the_empty_record(client, db):
    for n in (1, 2, 3):
        log(client, n)
    assert client.delete(f"/api/quick-sets/{key(2)}").json() == {"ok": True}
    [we] = db.scalar(select(Workout)).exercises
    assert [(s.set_no, s.client_key) for s in we.sets] == [(1, key(1)), (2, key(3))]
    for n in (1, 3, 3):  # gone already is fine
        assert client.delete(f"/api/quick-sets/{key(n)}").status_code == 200
    db.expire_all()
    assert db.query(Workout).count() == 0


def test_another_user_cannot_touch_a_set(client, db):
    log(client, 1)
    bob = bob_client(db)
    assert bob.put(f"/api/quick-sets/{key(1)}", json={"exercise_id": ex_id(bob, PULL), "reps": 5}).status_code == 404
    bob.delete(f"/api/quick-sets/{key(1)}")
    assert db.query(WorkoutSet).count() == 1
    assert bob.get("/api/quick-sets").json()["exercises"] == []


def test_a_workout_set_cannot_be_deleted_as_a_quick_one(client, db):
    w = start(client, PULL)
    client.put(f"/api/workouts/{w['id']}/sets/{key(9)}", json={"workout_exercise_id": w["exercises"][0]["id"], "set_no": 1, "reps": 8})
    assert client.delete(f"/api/quick-sets/{key(9)}").status_code == 404


def test_sets_count_for_the_exercise_but_not_as_a_workout(client, db):
    for n in (1, 2, 3):
        log(client, n, reps=2)
    pull = ex_id(client, PULL)
    [session] = client.get(f"/api/exercises/{pull}/history").json()
    assert session["total_reps"] == 6
    stats = client.get("/api/training/stats").json()
    assert stats["totals"]["workouts"] == 0 and stats["totals"]["streak_weeks"] == 0
    assert all(w["workouts"] == 0 for w in client.get("/api/training/summary").json()["weeks"])
    assert client.get("/api/workouts/last").json() == []
    [day] = client.get("/api/day").json()["workouts"]
    assert (day["source"], day["sets_count"]) == (tr.QUICK, 3)


def test_a_workout_on_the_screen_is_not_judged_by_the_quick_sets(client, db):
    done_workout(client, PULL, reps=10)
    for n in (1, 2):
        log(client, n, reps=1)
    w = start(client, PULL)
    assert [s["reps"] for s in w["exercises"][0]["previous"]] == [10]


def test_a_watch_workout_is_not_glued_to_the_quick_sets(client, db, health):
    log(client, 1)
    now = datetime.now().astimezone()
    r = health(workouts=[wk(now.strftime("%H:%M"), minutes=30, kcal=200)])
    assert r.json()["workouts"] == counts(created=1)
    assert sorted(w.source for w in db.scalars(select(Workout))) == ["quick", "watch"]
