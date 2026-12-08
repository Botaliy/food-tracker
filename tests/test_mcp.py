"""The MCP server at /mcp: the user's own assistant reads their data with a personal key."""

import json
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import mcp_server
from app.database import SessionLocal
from app.main import app
from app.models import McpCall
from tests.conftest import make_user
from tests.test_app import _eat, _local_today
from tests.test_training import finish, put_set, start

H = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
INIT = {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}


@pytest.fixture(autouse=True)
def fresh_limits():
    mcp_server._recent.clear()


def rpc(c, method, params=None, *, key=None, url="/mcp"):
    headers = {**H, **({"Authorization": f"Bearer {key}"} if key else {})}
    return c.post(url, headers=headers, json={"jsonrpc": "2.0", "id": 1, "method": method, **({"params": params} if params else {})})


def call(c, key, tool, **args):
    r = rpc(c, "tools/call", {"name": tool, "arguments": args}, key=key)
    assert r.status_code == 200, r.text
    res = r.json()["result"]
    text = res["content"][0]["text"]
    return (json.loads(text) if not res["isError"] else text), res["isError"]


def test_key_is_needed_and_replaced_and_revoked(client):
    anon = TestClient(app)
    assert rpc(anon, "initialize", INIT).status_code == 401
    assert rpc(anon, "initialize", INIT, key="ftm_nope").status_code == 401
    assert client.get("/api/profile").json()["mcp"] == {"connected": False, "calls_today": 0}

    key = client.post("/api/profile/mcp-token").json()["token"]
    assert key.startswith("ftm_")
    r = rpc(anon, "initialize", INIT, key=key)
    assert r.status_code == 200 and r.json()["result"]["serverInfo"]["name"] == "food-tracker"
    # For clients without headers the key goes in the address.
    tools = rpc(anon, "tools/list", url=f"/mcp/k/{key}").json()["result"]["tools"]
    names = {t["name"] for t in tools}
    assert {"get_profile", "get_day", "get_diary", "get_weight", "get_workouts", "get_program",
            "get_training_stats", "get_exercise_history", "get_measurements", "get_meals"} <= names
    assert all(t["annotations"]["readOnlyHint"] for t in tools)
    assert rpc(anon, "tools/list", url="/mcp/k/ftm_wrong").status_code == 401

    newer = client.post("/api/profile/mcp-token").json()["token"]
    assert rpc(anon, "tools/list", key=key).status_code == 401
    assert rpc(anon, "tools/list", key=newer).status_code == 200
    assert client.get("/api/profile").json()["mcp"]["connected"]
    client.delete("/api/profile/mcp-token")
    assert rpc(anon, "tools/list", key=newer).status_code == 401


def test_tools_read_the_diary(client):
    today = _local_today()
    yesterday = today - timedelta(days=1)
    _eat(client, f"{today}T09:00:00", 200, grams=150)
    _eat(client, f"{yesterday}T13:00:00", 100, grams=500)
    client.put("/api/weight", json={"kg": 80.4, "date": yesterday.isoformat()})
    client.put("/api/weight", json={"kg": 80.0, "date": today.isoformat()})
    key = client.post("/api/profile/mcp-token").json()["token"]
    c = TestClient(app)

    prof, _ = call(c, key, "get_profile")
    assert prof["today"] == today.isoformat() and prof["goals_per_day"]["kcal"] == 2000
    assert prof["last_weight"] == {"date": today.isoformat(), "kg": 80.0}

    day, _ = call(c, key, "get_day")
    assert day["totals"]["kcal"] == 300 and day["left"]["kcal"] == 1700
    assert day["meals"][0]["items"][0] == {"name": "x", "grams": 150, "kcal": 300.0, "protein": 15.0, "fat": 0.0, "carbs": 0.0}

    diary, _ = call(c, key, "get_diary", date_from=yesterday.isoformat())
    assert [d["kcal"] for d in diary["days"]] == [500, 300] and diary["logged_days"] == 2
    assert diary["days"][0]["weight_kg"] == 80.4

    weight, _ = call(c, key, "get_weight", days=30)
    assert [w["kg"] for w in weight["weigh_ins"]] == [80.4, 80.0] and weight["outlook"]["last"]["kg"] == 80.0

    err, is_error = call(c, key, "get_diary", date_from=(today - timedelta(days=200)).isoformat())
    assert is_error and "92" in err
    err, is_error = call(c, key, "get_day", date="вчера")
    assert is_error and "YYYY-MM-DD" in err

    # The log: one line per call, errors included.
    with SessionLocal() as db:
        log = db.scalars(select(McpCall).order_by(McpCall.id)).all()
    assert [r.tool for r in log] == ["get_profile", "get_day", "get_diary", "get_weight", "get_diary", "get_day"]
    assert log[-1].error and log[0].error is None
    assert client.get("/api/profile").json()["mcp"]["calls_today"] == 6


def test_tools_read_training(client):
    w = start(client, "Жим штанги лёжа")
    we = w["exercises"][0]["id"]
    put_set(client, w, we, 1, weight_kg=60, reps=8)
    put_set(client, w, we, 2, weight_kg=62.5, reps=6)
    assert finish(client, w).status_code == 200
    key = client.post("/api/profile/mcp-token").json()["token"]
    c = TestClient(app)

    got, _ = call(c, key, "get_workouts")
    ex = got["workouts"][0]["exercises"][0]
    assert ex["name"] == "Жим штанги лёжа" and ex["sets"] == [{"weight_kg": 60, "reps": 8}, {"weight_kg": 62.5, "reps": 6}]

    hist, _ = call(c, key, "get_exercise_history", name="жим штанги")
    assert hist["name"] == "Жим штанги лёжа" and hist["records"]["best_weight"]["weight_kg"] == 62.5
    err, is_error = call(c, key, "get_exercise_history", name="Становая")
    assert is_error and "Жим штанги лёжа" in err

    assert call(c, key, "get_program")[0] == {"program": None}
    stats, is_error = call(c, key, "get_training_stats")
    assert not is_error and "summary" in stats
    assert call(c, key, "get_measurements")[0] == {"measurements": []}


def test_only_own_data(client, db):
    _eat(client, f"{_local_today()}T09:00:00", 200, grams=100)
    make_user(db, "bob")
    bob = TestClient(app)
    assert bob.post("/api/auth/login", json={"username": "bob", "password": "password1"}).status_code == 200
    bob_key = bob.post("/api/profile/mcp-token").json()["token"]
    day, _ = call(TestClient(app), bob_key, "get_day")
    assert day["meals"] == [] and day["totals"]["kcal"] == 0


def test_rate_limits(client, monkeypatch):
    key = client.post("/api/profile/mcp-token").json()["token"]
    c = TestClient(app)
    monkeypatch.setattr(mcp_server, "PER_MINUTE", 3)
    for _ in range(3):
        assert rpc(c, "tools/list", key=key).status_code == 200
    r = rpc(c, "tools/list", key=key)
    assert r.status_code == 429 and r.headers["Retry-After"]

    mcp_server._recent.clear()
    monkeypatch.setattr(mcp_server, "PER_DAY", 1)
    assert not call(c, key, "get_profile")[1]
    err, is_error = call(c, key, "get_profile")
    assert is_error and "сутки" in err


def test_meals_over_a_period(client):
    today = _local_today()
    for k in range(3):
        _eat(client, f"{today - timedelta(days=k)}T12:00:00", 100, grams=200)
    key = client.post("/api/profile/mcp-token").json()["token"]
    c = TestClient(app)
    got, _ = call(c, key, "get_meals", date_from=(today - timedelta(days=2)).isoformat())
    assert [m["date"] for m in got["meals"]] == [(today - timedelta(days=k)).isoformat() for k in (2, 1, 0)]
    assert got["meals"][0]["time"] == "12:00" and got["meals"][0]["totals"]["kcal"] == 200
    assert got["meals"][0]["items"] == [{"name": "x", "grams": 200, "kcal": 200.0, "protein": 20.0, "fat": 0.0, "carbs": 0.0}]
    err, is_error = call(c, key, "get_meals", date_from=(today - timedelta(days=40)).isoformat())
    assert is_error and "31" in err


def test_health_data_is_marked(client):
    today = _local_today()
    health = client.post("/api/profile/health-token").json()["token"]
    c = TestClient(app)
    r = c.post("/api/health", headers={"Authorization": f"Bearer {health}"}, json={
        "active_kcal": 640, "steps": 9100, "weight_kg": 79.5,
        "workouts": [{"type": "Бег", "start": f"{today}T07:00:00", "duration": 1800, "kcal": 320,
                      "distance": 5.1, "avg_hr": 151}]})
    assert r.status_code == 200, r.text
    key = client.post("/api/profile/mcp-token").json()["token"]

    day, _ = call(c, key, "get_day")
    assert day["health"]["steps"] == 9100 and day["health"]["active_kcal"] == 640 and "Apple Health" in day["health"]["note"]
    assert day["weight_kg"] == 79.5
    run = day["workouts"][0]
    assert run["source"] == "watch" and run["kcal"] == 320 and run["avg_hr"] == 151 and run["distance_km"] == 5.1

    diary, _ = call(c, key, "get_diary")
    assert diary["days"][-1]["steps"] == 9100 and diary["days"][-1]["workout_kcal"] == 320
    assert "active_kcal" in diary["legend"]["workout_kcal"]
    assert call(c, key, "get_workouts")[0]["sources"]["watch"].endswith("Apple Health")

    init = rpc(c, "initialize", INIT, key=key).json()["result"]
    assert "сне" in init["instructions"]
    tools = {t["name"]: t for t in rpc(c, "tools/list", key=key).json()["result"]["tools"]}
    assert "Сна" in tools["get_day"]["description"]


# ---------- the same tools as REST, for a custom GPT's Actions ----------

def test_gpt_actions_schema_and_calls(client, monkeypatch):
    today = _local_today()
    _eat(client, f"{today}T09:00:00", 200, grams=150)
    key = client.post("/api/profile/mcp-token").json()["token"]
    c = TestClient(app)

    schema = c.get("/api/ext/openapi.json").json()
    assert schema["openapi"].startswith("3.1") and schema["servers"] == [{"url": "http://testserver"}]
    ops = {op["operationId"]: op for path in schema["paths"].values() for op in path.values()}
    assert set(ops) == {"getProfile", "getDay", "getMeals", "getDiary", "getWeight", "getWorkouts", "getProgram",
                        "getTrainingStats", "getExerciseHistory", "getMeasurements"}
    assert all(len(op["description"]) <= 300 and op["description"] for op in ops.values())
    assert not any(p["in"] == "header" for op in ops.values() for p in op["parameters"])
    assert schema["security"] == [{"key": []}] and schema["components"]["securitySchemes"]["key"]["scheme"] == "bearer"

    assert c.get("/api/ext/day").status_code == 401
    assert c.get("/api/ext/day", headers={"Authorization": "Bearer ftm_nope"}).status_code == 401
    h = {"Authorization": f"Bearer {key}"}
    day = c.get("/api/ext/day", headers=h).json()
    assert day["totals"]["kcal"] == 300 and day["meals"][0]["time"] == "09:00"
    assert c.get("/api/ext/meals", params={"date_from": today.isoformat()}, headers=h).json()["meals"][0]["totals"]["kcal"] == 300
    bad = c.get("/api/ext/diary", params={"date_from": "2020-01-01"}, headers=h)
    assert bad.status_code == 400 and "92" in bad.json()["detail"]
    assert c.get("/api/ext/weight", params={"days": 9999}, headers=h).status_code == 422
    assert c.get("/api/ext/program", headers=h).json() == {"program": None}

    with SessionLocal() as db:
        assert [r.tool for r in db.scalars(select(McpCall).order_by(McpCall.id))] == ["gpt:get_day", "gpt:get_meals", "gpt:get_diary", "gpt:get_program"]

    mcp_server._recent.clear()
    monkeypatch.setattr(mcp_server, "PER_MINUTE", 1)
    assert c.get("/api/ext/profile", headers=h).status_code == 200
    assert c.get("/api/ext/profile", headers=h).status_code == 429
