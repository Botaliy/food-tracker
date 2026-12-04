"""The program library and the manual editor: several programs, one active, edits in place."""

from datetime import datetime
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app import training as tr
from app.models import Exercise, Program
from tests.conftest import make_user
from tests.test_app import _local_today
from tests.test_coach_actions import ask, coach_says, decide, tool_response  # noqa: F401  (fixture)
from tests.test_program import PROGRAM, bob_client, do_day, give_program, save_call
from tests.test_training import ex_id


def ex(client, name, **kw):
    return {"exercise_id": ex_id(client, name), "sets": 3, "reps_min": 8, "reps_max": 12, "weight_kg": 60, **kw}


def body(client, name="Моя", days=None):
    return {"name": name, "days": days or [
        {"name": "Верх", "exercises": [ex(client, "Жим штанги лёжа")]},
        {"name": "Низ", "exercises": [ex(client, "Приседания со штангой", weight_kg=80)]},
    ]}


def create(client, **kw):
    r = client.post("/api/programs", json=body(client, **kw))
    assert r.status_code == 200, r.text
    return r.json()


def as_edit(p):
    """A program as the editor sends it back: days with ids, exercises by id."""
    return {"name": p["name"], "goal": p["goal"], "days": [
        {"id": d["id"], "name": d["name"], "exercises": [
            {"exercise_id": e["exercise"]["id"], **{k: e[k] for k in ("sets", "reps_min", "reps_max", "weight_kg", "seconds",
                                                                      "distance_km", "rest_s")}, "note": e["note"] or ""}
            for e in d["exercises"]]} for d in p["days"]]}


# ---------- creating by hand ----------

def test_first_program_becomes_active_the_second_not(client):
    first = create(client, name="Первая")
    assert first["active"] is True
    assert [d["name"] for d in first["days"]] == ["Верх", "Низ"]
    bench = first["days"][0]["exercises"][0]
    assert (bench["exercise"]["name"], bench["sets"], bench["reps_min"], bench["reps_max"], bench["weight_kg"],
            bench["rest_s"]) == ("Жим штанги лёжа", 3, 8, 12, 60, tr.DEFAULT_REST_S)
    second = create(client, name="Вторая")
    assert second["active"] is False
    assert client.get("/api/program").json()["id"] == first["id"]
    assert [(p["name"], p["active"]) for p in client.get("/api/programs").json()] == [("Первая", True), ("Вторая", False)]
    listed = client.get("/api/programs").json()[0]
    assert listed["days"] == [{"id": d["id"], "name": d["name"], "exercises": 1} for d in first["days"]]


def test_editor_payload_is_tidied_like_the_coachs(client):
    p = create(client, days=[{"name": "", "exercises": [
        ex(client, "Жим штанги лёжа", reps_min=12, reps_max=8, weight_kg=0, rest_s=0),
        ex(client, "Подтягивания", reps_min=0, reps_max=10, weight_kg=20),
    ]}])
    bench, pull = p["days"][0]["exercises"]
    assert p["days"][0]["name"] == "День 1"
    assert (bench["reps_min"], bench["reps_max"], bench["weight_kg"], bench["rest_s"]) == (8, 12, None, tr.DEFAULT_REST_S)
    assert (pull["reps_min"], pull["reps_max"], pull["weight_kg"]) == (10, 10, None)  # «Подтягивания»: reps, no weight


@pytest.mark.parametrize("change", [
    {"days": []},
    {"days": [{"name": "A", "exercises": []}]},
    {"name": ""},
    {"days": [{"name": "A", "exercises": [{"exercise_id": 1, "sets": 0}]}]},
])
def test_invalid_editor_payload_is_422(client, change):
    assert client.post("/api/programs", json={**body(client), **change}).status_code == 422


def test_someone_elses_exercise_is_refused(client, db):
    bob = make_user(db, "bob")
    own = Exercise(user_id=bob.id, name="Бобов подъём", muscle="кор", equipment="свой вес", measure="reps")
    db.add(own)
    db.commit()
    r = client.post("/api/programs", json=body(client, days=[{"exercises": [{"exercise_id": own.id, "sets": 3}]}]))
    assert r.status_code == 422
    assert client.post("/api/programs", json=body(client, days=[{"exercises": [{"exercise_id": 999999, "sets": 3}]}])).status_code == 422
    assert db.query(Program).count() == 0


def test_own_exercise_can_be_used(client):
    e = client.post("/api/exercises", json={"name": "Мой подъём", "muscle": "кор", "measure": "reps"}).json()
    p = create(client, days=[{"exercises": [{"exercise_id": e["id"], "sets": 2, "reps_max": 15, "weight_kg": 10}]}])
    item = p["days"][0]["exercises"][0]
    assert (item["exercise"]["own"], item["weight_kg"]) == (True, None)


# ---------- editing in place ----------

def test_edit_in_place_keeps_day_ids_and_progress(client):
    p = create(client)
    up, down = p["days"]
    do_day(client, up["id"])
    before = client.get(f"/api/programs/{p['id']}").json()
    assert before["next_day_id"] == down["id"]
    assert before["days"][0]["last_done"] == _local_today().isoformat()

    edit = as_edit(before)
    edit["name"] = "Моя, новая"
    edit["days"][0]["name"] = "Верх тела"
    edit["days"][0]["exercises"].append(ex(client, "Подтягивания"))
    edit["days"].append({"name": "", "exercises": [ex(client, "Планка", seconds=45)]})
    r = client.put(f"/api/programs/{p['id']}", json=edit)
    assert r.status_code == 200, r.text
    after = r.json()
    assert after["id"] == p["id"] and after["name"] == "Моя, новая"
    assert [d["id"] for d in after["days"][:2]] == [up["id"], down["id"]]
    assert [d["name"] for d in after["days"]] == ["Верх тела", "Низ", "День 3"]
    assert [d["position"] for d in after["days"]] == [0, 1, 2]
    assert after["next_day_id"] == down["id"]
    assert after["days"][0]["last_done"] == _local_today().isoformat()
    assert [e["exercise"]["name"] for e in after["days"][0]["exercises"]] == ["Жим штанги лёжа", "Подтягивания"]
    assert after["days"][0]["exercises"][0]["suggested"]["reason"] == "up"


def test_days_can_be_reordered(client):
    p = create(client)
    edit = as_edit(p)
    edit["days"].reverse()
    after = client.put(f"/api/programs/{p['id']}", json=edit).json()
    assert [d["name"] for d in after["days"]] == ["Низ", "Верх"]
    assert [d["id"] for d in after["days"]] == [p["days"][1]["id"], p["days"][0]["id"]]


def test_removing_a_day_keeps_its_workout(client):
    p = create(client)
    up, down = p["days"]
    w = do_day(client, up["id"])
    edit = as_edit(p)
    edit["days"] = edit["days"][1:]
    after = client.put(f"/api/programs/{p['id']}", json=edit).json()
    assert [d["id"] for d in after["days"]] == [down["id"]]
    assert after["next_day_id"] == down["id"]
    kept = client.get(f"/api/workouts/{w['id']}")
    assert kept.status_code == 200
    assert (kept.json()["program_day_id"], len(kept.json()["exercises"])) == (None, 1)


def test_a_day_of_another_program_is_refused(client):
    a, b = create(client, name="A"), create(client, name="B")
    edit = as_edit(a)
    edit["days"][0]["id"] = b["days"][0]["id"]
    assert client.put(f"/api/programs/{a['id']}", json=edit).status_code == 422
    twice = as_edit(a)
    twice["days"][1]["id"] = twice["days"][0]["id"]
    assert client.put(f"/api/programs/{a['id']}", json=twice).status_code == 422
    new_with_id = body(client)
    new_with_id["days"][0]["id"] = a["days"][0]["id"]
    assert client.post("/api/programs", json=new_with_id).status_code == 422
    assert client.get(f"/api/programs/{a['id']}").json()["days"] == a["days"]


# ---------- activating and deleting ----------

def test_activate_archives_the_active_one(client, db):
    a, b = create(client, name="A"), create(client, name="B")
    r = client.post(f"/api/programs/{b['id']}/activate")
    assert (r.status_code, r.json()["active"], r.json()["id"]) == (200, True, b["id"])
    assert client.get("/api/program").json()["id"] == b["id"]
    db.expire_all()
    first = db.get(Program, a["id"])
    assert (first.active, first.archived_at is not None) == (False, True)
    assert db.get(Program, b["id"]).archived_at is None
    assert [(p["name"], p["active"]) for p in client.get("/api/programs").json()] == [("B", True), ("A", False)]


def test_a_day_of_a_reactivated_program_starts(client):
    a = create(client, name="A")
    b = create(client, name="B")
    client.post(f"/api/programs/{b['id']}/activate")
    assert client.post("/api/workouts", json={"program_day_id": a["days"][0]["id"]}).status_code == 404
    client.post(f"/api/programs/{a['id']}/activate")
    w = client.post("/api/workouts", json={"program_day_id": a["days"][0]["id"]})
    assert (w.status_code, w.json()["program_day_id"]) == (200, a["days"][0]["id"])


def test_delete_hides_and_stops_it(client, db):
    a = create(client, name="A")
    w = do_day(client, a["days"][0]["id"])
    assert client.delete(f"/api/programs/{a['id']}").json() == {"ok": True}
    assert client.get("/api/program").json() is None
    assert client.get("/api/programs").json() == []
    assert client.get(f"/api/programs/{a['id']}").status_code == 404
    assert client.delete(f"/api/programs/{a['id']}").status_code == 404
    db.expire_all()
    p = db.get(Program, a["id"])
    assert (p.hidden, p.active, p.archived_at is not None) == (True, False, True)
    assert client.get(f"/api/workouts/{w['id']}").json()["program_day_id"] == a["days"][0]["id"]
    assert create(client, name="B")["active"] is True


def test_deleting_an_inactive_one_leaves_the_active(client):
    a, b = create(client, name="A"), create(client, name="B")
    client.delete(f"/api/programs/{b['id']}")
    assert client.get("/api/program").json()["id"] == a["id"]
    assert [p["name"] for p in client.get("/api/programs").json()] == ["A"]


def test_someone_elses_program_is_404_everywhere(client, db):
    bob_user = make_user(db, "bob")
    give_program(db, bob_user)
    foreign = db.scalar(select(Program.id).where(Program.user_id == bob_user.id))
    edit = body(client)
    assert client.get(f"/api/programs/{foreign}").status_code == 404
    assert client.put(f"/api/programs/{foreign}", json=edit).status_code == 404
    assert client.post(f"/api/programs/{foreign}/activate").status_code == 404
    assert client.delete(f"/api/programs/{foreign}").status_code == 404
    assert client.get("/api/programs").json() == []
    assert [p["id"] for p in bob_client(db).get("/api/programs").json()] == [foreign]
    db.expire_all()
    assert db.get(Program, foreign).active is True and db.get(Program, foreign).hidden is False


# ---------- the library's folding rule ----------

def P(id, name, active=False, hidden=False, archived=True):
    return SimpleNamespace(id=id, name=name, active=active, hidden=hidden, created_at=datetime(2026, 1, id),
                           archived_at=None if active or not archived else datetime(2026, 2, id))


@pytest.mark.parametrize("programs, expected", [
    ([], []),
    ([P(1, "A", active=True)], [1]),
    # coach versions of the active one: folded away
    ([P(1, "Фулбади"), P(2, "Фулбади"), P(3, "фулбади ", active=True)], [3]),
    # an older name lives on as its newest version
    ([P(1, "A"), P(2, "A"), P(3, "B", active=True)], [3, 2]),
    # the newest version of a name hidden: the older ones do not come back
    ([P(1, "A"), P(2, "A", hidden=True), P(3, "B", active=True)], [3]),
    # a hidden older version does not hide the newer one
    ([P(1, "A", hidden=True), P(2, "A")], [2]),
    # no active one: the inactive ones, newest first
    ([P(1, "A"), P(2, "B"), P(3, "C")], [3, 2, 1]),
    # ё and spaces aside
    ([P(1, "Ёлка  1"), P(2, "елка 1", active=True)], [2]),
    # an active program made earlier than the inactive ones still goes first
    ([P(1, "A", active=True), P(2, "B"), P(3, "C")], [1, 3, 2]),
    # made by hand and never archived: shown even when named like the active one or like each other
    ([P(1, "A", active=True), P(2, "A", archived=False), P(3, "A", archived=False)], [1, 3, 2]),
    ([P(1, "A", archived=False, hidden=True), P(2, "B", archived=False)], [2]),
])
def test_library_rule(programs, expected):
    assert [p.id for p in tr.library(programs)] == expected


def test_library_folds_coach_versions(client, db, coach_says):
    for name in ("Фулбади", "Фулбади", "Сплит"):
        coach_says(tool_response("Ниже.", save_call({**PROGRAM, "name": name})))
        msg = ask(client)
        assert decide(client, msg, msg["actions"][0]).status_code == 200
    assert [(p["name"], p["active"]) for p in client.get("/api/programs").json()] == [("Сплит", True), ("Фулбади", False)]
    newest_full = db.scalars(select(Program.id).where(Program.name == "Фулбади").order_by(Program.id)).all()[-1]
    assert client.get("/api/programs").json()[1]["id"] == newest_full


def test_program_dict_says_active(client, db, admin):
    give_program(db, admin)
    assert client.get("/api/program").json()["active"] is True
