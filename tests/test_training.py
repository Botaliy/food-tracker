"""The workout screen: exercise catalog, a workout done set by set, finishing and the log."""

import csv
import io
import zipfile
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app import coach, exercise_catalog
from app.database import SessionLocal
from app.main import app
from app.models import Exercise, User, Workout, WorkoutExercise, WorkoutSet, utcnow
from tests.conftest import make_user

KEY = "set-key-0000000%d"


def ex_id(client, name):
    return next(e["id"] for e in client.get("/api/exercises", params={"q": name}).json() if e["name"] == name)


def start(client, *names, **body):
    body["exercises"] = [{"exercise_id": ex_id(client, n)} for n in names]
    r = client.post("/api/workouts", json=body)
    assert r.status_code == 200
    return r.json()


def add_ex(client, w, name, **targets):
    r = client.post(f"/api/workouts/{w['id']}/exercises", json={"exercise_id": ex_id(client, name), **targets})
    assert r.status_code == 200
    return r.json()["exercises"][-1]["id"]


def put_set(client, w, we_id, n=1, **values):
    values = {"weight_kg": 50, "reps": 10, **values}
    return client.put(f"/api/workouts/{w['id']}/sets/{KEY % n}", json={"workout_exercise_id": we_id, "set_no": n, **values})


def finish(client, w, **body):
    return client.post(f"/api/workouts/{w['id']}/finish", json=body)


def done_workout(client, name="Жим штанги лёжа", n=1, **values):
    w = start(client, name)
    put_set(client, w, w["exercises"][0]["id"], n=n, **values)
    return finish(client, w).json()


def bob_client(db):
    make_user(db, "bob")
    c = TestClient(app)
    assert c.post("/api/auth/login", json={"username": "bob", "password": "password1"}).status_code == 200
    return c


# ---------- catalog ----------

def test_builtin_exercises_are_seeded_once(db):
    count = db.query(Exercise).filter(Exercise.user_id.is_(None)).count()
    assert count == len(exercise_catalog.CATALOG) > 50
    conn = db.connection()
    exercise_catalog.seed(conn)
    db.commit()
    assert db.query(Exercise).filter(Exercise.user_id.is_(None)).count() == count


def test_exercise_search_ignores_case_and_yo(client):
    names = [e["name"] for e in client.get("/api/exercises", params={"q": "ЖИМ ШТАНГИ"}).json()]
    assert "Жим штанги лёжа" in names
    assert "Жим штанги лёжа" in [e["name"] for e in client.get("/api/exercises", params={"q": "лежа"}).json()]
    assert "Жим в тренажёре от груди" in [e["name"] for e in client.get("/api/exercises", params={"q": "тренажеРе"}).json()]
    assert client.get("/api/exercises", params={"q": "нет такого упражнения"}).json() == []


def test_recent_exercises_come_first(client):
    assert not any(e["recent"] for e in client.get("/api/exercises").json())
    start(client, "Отжимания")
    rows = client.get("/api/exercises").json()
    assert (rows[0]["name"], rows[0]["recent"]) == ("Отжимания", True)
    assert not rows[1]["recent"]


def test_add_own_exercise_is_deduplicated_by_name(client):
    body = {"name": "  Мой  жим ", "muscle": "грудь", "measure": "weight_reps"}
    mine = client.post("/api/exercises", json=body).json()
    assert (mine["name"], mine["own"], mine["equipment"]) == ("Мой жим", True, "другое")
    again = client.post("/api/exercises", json={**body, "name": "МОЙ ЖИМ"}).json()
    assert again["id"] == mine["id"]
    builtin = client.post("/api/exercises", json={**body, "name": "жим штанги лёжа"}).json()
    assert (builtin["name"], builtin["own"]) == ("Жим штанги лёжа", False)


def test_own_exercise_is_invisible_to_others(client, db):
    mine = client.post("/api/exercises", json={"name": "Секретное", "muscle": "кор", "measure": "reps"}).json()
    bob = bob_client(db)
    assert "Секретное" not in [e["name"] for e in bob.get("/api/exercises").json()]
    w = bob.post("/api/workouts", json={}).json()
    r = bob.post(f"/api/workouts/{w['id']}/exercises", json={"exercise_id": mine["id"]})
    assert r.status_code == 404


# ---------- starting ----------

def test_start_workout_and_resume(client):
    w = start(client, "Жим штанги лёжа")
    assert (w["in_progress"], w["source"], w["minutes"], w["resumed"], w["kind"]) == (True, "manual", 0, False, "Силовая")
    assert [e["rest_s"] for e in w["exercises"]] == [90]
    again = client.post("/api/workouts", json={}).json()
    assert (again["id"], again["resumed"]) == (w["id"], True)
    assert client.get("/api/workouts/current").json()["id"] == w["id"]


def test_kind_of_a_single_cardio_exercise_is_its_name(client):
    w = start(client, "Бег")
    assert w["kind"] == "Бег"
    finish(client, w)
    assert start(client, "Бег", "Велосипед")["kind"] == "Силовая"


# ---------- sets ----------

def test_put_set_is_idempotent_and_updates(client, db):
    w = start(client, "Жим штанги лёжа")
    we_id = w["exercises"][0]["id"]
    first = put_set(client, w, we_id).json()
    assert (first["weight_kg"], first["reps"], first["set_no"]) == (50, 10, 1)
    put_set(client, w, we_id)
    assert db.query(WorkoutSet).count() == 1
    updated = put_set(client, w, we_id, weight_kg=55, reps=8).json()
    assert (updated["weight_kg"], updated["reps"]) == (55, 8)
    assert db.query(WorkoutSet).count() == 1
    assert client.get(f"/api/workouts/{w['id']}").json()["exercises"][0]["sets"][0]["reps"] == 8


def test_put_set_rejects_bad_key(client):
    w = start(client, "Жим штанги лёжа")
    body = {"workout_exercise_id": w["exercises"][0]["id"], "set_no": 1}
    assert client.put(f"/api/workouts/{w['id']}/sets/short", json=body).status_code == 400
    assert client.put(f"/api/workouts/{w['id']}/sets/{'a' * 65}", json=body).status_code == 400
    assert client.delete(f"/api/workouts/{w['id']}/sets/short").status_code == 400


def test_put_set_rejects_exercise_of_another_workout(client, db):
    first = done_workout(client)
    second = start(client, "Отжимания")
    foreign_we = first["exercises"][0]["id"]
    assert put_set(client, second, foreign_we, n=2).status_code == 404
    bob = bob_client(db)
    bw = bob.post("/api/workouts", json={}).json()
    assert put_set(client, second, 999999, n=3).status_code == 404
    assert bw["exercises"] == []


def test_put_set_rejects_key_taken_by_another_workout(client):
    first = done_workout(client)
    second = start(client, "Отжимания")
    r = put_set(client, second, second["exercises"][0]["id"], n=1)
    assert r.status_code == 404


def test_delete_set_is_idempotent(client, db):
    w = start(client, "Жим штанги лёжа")
    put_set(client, w, w["exercises"][0]["id"])
    for _ in range(2):
        r = client.delete(f"/api/workouts/{w['id']}/sets/{KEY % 1}")
        assert (r.status_code, r.json()) == (200, {"ok": True})
    assert db.query(WorkoutSet).count() == 0


# ---------- access ----------

def test_other_user_cannot_touch_a_workout(client, db):
    w = start(client, "Жим штанги лёжа")
    we_id = w["exercises"][0]["id"]
    put_set(client, w, we_id)
    bob = bob_client(db)
    wid = w["id"]
    assert bob.get(f"/api/workouts/{wid}").status_code == 404
    assert bob.put(f"/api/workouts/{wid}/sets/{KEY % 1}", json={"workout_exercise_id": we_id, "set_no": 1}).status_code == 404
    assert bob.delete(f"/api/workouts/{wid}/sets/{KEY % 1}").status_code == 404
    assert bob.post(f"/api/workouts/{wid}/finish", json={}).status_code == 404
    assert bob.post(f"/api/workouts/{wid}/exercises", json={"exercise_id": ex_id(bob, "Отжимания")}).status_code == 404
    assert bob.put(f"/api/workouts/{wid}/exercises/{we_id}", json={"skipped": True}).status_code == 404
    assert bob.delete(f"/api/workouts/{wid}/exercises/{we_id}").status_code == 404
    assert bob.delete(f"/api/workouts/{wid}").status_code == 404
    assert bob.post("/api/workouts", json={"repeat_of": wid}).status_code == 404
    assert client.get(f"/api/workouts/{wid}").json()["exercises"][0]["sets"][0]["reps"] == 10


# ---------- finish ----------

def test_finish_sets_minutes_and_drops_empty_exercises(client):
    w = start(client, "Жим штанги лёжа", "Отжимания", "Приседания со штангой")
    a, b, c = (e["id"] for e in w["exercises"])
    put_set(client, w, a)
    client.put(f"/api/workouts/{w['id']}/exercises/{c}", json={"skipped": True})
    done = finish(client, w, kcal=250.4).json()
    assert (done["in_progress"], done["kcal"]) == (False, 250)
    assert done["minutes"] >= 1
    assert [e["id"] for e in done["exercises"]] == [a, c]
    assert done["exercises"][1]["skipped"] and done["exercises"][1]["sets"] == []
    assert b not in [e["id"] for e in done["exercises"]]


def test_finish_without_sets_deletes_the_workout(client, db):
    w = start(client, "Жим штанги лёжа")
    assert finish(client, w).json() == {"deleted": True}
    assert db.get(Workout, w["id"]) is None
    assert client.get(f"/api/workouts/{w['id']}").status_code == 404


def test_finish_twice_returns_the_same_workout(client):
    w = start(client, "Жим штанги лёжа")
    put_set(client, w, w["exercises"][0]["id"])
    first = finish(client, w, minutes=40, kcal=300).json()
    second = finish(client, w, minutes=5, kcal=1).json()
    assert second == first
    assert (second["minutes"], second["kcal"]) == (40, 300)


def test_finish_sums_distance(client):
    w = start(client, "Бег")
    we_id = w["exercises"][0]["id"]
    put_set(client, w, we_id, n=1, weight_kg=None, reps=None, seconds=600, distance_km=1.25)
    put_set(client, w, we_id, n=2, weight_kg=None, reps=None, seconds=600, distance_km=2.5)
    assert finish(client, w).json()["distance_km"] == 3.75


def test_abandoned_workout_ends_at_its_last_set(client, db):
    w = start(client, "Жим штанги лёжа")
    put_set(client, w, w["exercises"][0]["id"])
    long_ago = utcnow() - timedelta(hours=5)
    db.get(Workout, w["id"]).started_at = long_ago
    s = db.scalar(select(WorkoutSet))
    s.created_at, s.started_at, s.finished_at = long_ago, long_ago, long_ago + timedelta(minutes=30)
    db.commit()
    done = finish(client, w).json()
    assert done["minutes"] == 30
    assert done["finished_at"].startswith((long_ago + timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M"))


# ---------- repeat ----------

def test_repeat_copies_exercises_and_shows_previous(client):
    w = start(client, "Жим штанги лёжа", "Отжимания", kind="Грудь")
    a, b = (e["id"] for e in w["exercises"])
    client.put(f"/api/workouts/{w['id']}/exercises/{a}", json={"rest_s": 120})
    put_set(client, w, a, n=1, weight_kg=60, reps=10)
    put_set(client, w, a, n=2, weight_kg=65, reps=8)
    put_set(client, w, b, n=3, weight_kg=None, reps=15)
    old = finish(client, w).json()

    new = client.post("/api/workouts", json={"repeat_of": old["id"]}).json()
    assert new["id"] != old["id"] and new["kind"] == "Грудь"
    assert [e["exercise"]["name"] for e in new["exercises"]] == ["Жим штанги лёжа", "Отжимания"]
    first, second = new["exercises"]
    assert (first["target_weight_kg"], first["rest_s"]) == (65, 120)
    assert second["target_weight_kg"] is None
    assert [(s["weight_kg"], s["reps"]) for s in first["previous"]] == [(60, 10), (65, 8)]
    assert first["previous_date"] == old["day"]
    assert first["sets"] == []


# ---------- day, export, coach ----------

def test_day_shows_running_and_finished_workout(client):
    w = start(client, "Жим штанги лёжа", "Отжимания")
    running = client.get("/api/day").json()["workouts"][0]
    assert (running["id"], running["in_progress"]) == (w["id"], True)
    put_set(client, w, w["exercises"][0]["id"], n=1)
    put_set(client, w, w["exercises"][0]["id"], n=2)
    finish(client, w)
    [done] = client.get("/api/day").json()["workouts"]
    assert (done["in_progress"], done["exercises_count"], done["sets_count"]) == (False, 1, 2)


def test_export_and_coach_skip_running_workout(client, db):
    done = done_workout(client)
    start(client, "Отжимания")

    zf = zipfile.ZipFile(io.BytesIO(client.get("/api/export").content))
    rows = list(csv.reader(io.StringIO(zf.read("workouts.csv").decode("utf-8-sig"))))
    assert len(rows) == 2 and rows[1][2] == "Силовая"

    user = db.get(User, db.get(Workout, done["id"]).user_id)
    kinds = coach.snapshot(db, user)["workouts_last_7_days"]
    assert [(w["kind"], w["minutes"]) for w in kinds] == [("Силовая", done["minutes"])]


# ---------- delete ----------

def test_delete_workout_removes_exercises_and_sets(client, db):
    w = start(client, "Жим штанги лёжа", "Отжимания")
    put_set(client, w, w["exercises"][0]["id"])
    assert client.delete(f"/api/workouts/{w['id']}").json() == {"ok": True}
    for model in (Workout, WorkoutExercise, WorkoutSet):
        assert db.scalar(select(func.count()).select_from(model)) == 0
    assert db.query(Exercise).filter(Exercise.name == "Отжимания").count() == 1


# ---------- workout exercises ----------

def test_update_and_delete_workout_exercise(client, db):
    w = start(client, "Жим штанги лёжа", "Отжимания")
    a, b = (e["id"] for e in w["exercises"])
    put_set(client, w, a)
    r = client.put(f"/api/workouts/{w['id']}/exercises/{a}", json={"skipped": True, "rest_s": 45, "target_sets": 4}).json()
    assert (r["exercises"][0]["skipped"], r["exercises"][0]["rest_s"], r["exercises"][0]["target_sets"]) == (True, 45, 4)
    r = client.put(f"/api/workouts/{w['id']}/exercises/{a}", json={"target_sets": None}).json()
    assert (r["exercises"][0]["target_sets"], r["exercises"][0]["rest_s"]) == (None, 45)

    r = client.delete(f"/api/workouts/{w['id']}/exercises/{a}").json()
    assert [e["id"] for e in r["exercises"]] == [b]
    assert db.query(WorkoutSet).count() == 0
    assert client.delete(f"/api/workouts/{w['id']}/exercises/{a}").status_code == 404


def test_exercise_limit_per_workout(client):
    w = start(client, *["Жим штанги лёжа"] * 30)
    assert len(w["exercises"]) == 30
    r = client.post(f"/api/workouts/{w['id']}/exercises", json={"exercise_id": ex_id(client, "Отжимания")})
    assert r.status_code == 400


# ---------- last ----------

def test_last_workouts_are_finished_with_exercises_newest_first(client, db):
    old = done_workout(client, "Жим штанги лёжа")
    new = done_workout(client, "Отжимания", n=2, weight_kg=None)
    start(client, "Бег")
    empty = Workout(user_id=db.get(Workout, old["id"]).user_id, day=db.get(Workout, old["id"]).day, kind="Бег",
                    minutes=30, source="coach")
    db.add(empty)
    db.commit()
    rows = client.get("/api/workouts/last").json()
    assert [r["id"] for r in rows] == [new["id"], old["id"]]
    assert rows[0]["exercises"] == ["Отжимания"] and rows[0]["sets_count"] == 1
    assert len(client.get("/api/workouts/last", params={"limit": 1}).json()) == 1
