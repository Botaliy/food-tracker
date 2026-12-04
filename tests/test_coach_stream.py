"""POST /coach/stream: the coach's answer line by line, saved and billed as POST /coach saves it."""

import json
from types import SimpleNamespace

import httpx
import pytest

from app import coach
from app.models import ApiCall, ChatMessage
from tests.conftest import fake_response
from tests.test_coach_actions import WATER, tool_response
from tests.test_program import PROGRAM

RID = "rid-stream-1234"


class FakeStream:
    """Plays a finished response back as stream events: its text in pieces, a fallback block as its start."""

    def __init__(self, response, on_event=None, fail=None):
        self.response, self.on_event, self.fail = response, on_event, fail
        self.consumed = 0
        self.closed = False

    def __enter__(self):
        if self.fail:
            raise self.fail
        return self

    def __exit__(self, *exc):
        self.closed = True

    def __iter__(self):
        for block in self.response.content:
            if block.type == "text":
                for k in range(0, len(block.text), 4):
                    self.consumed += 1
                    if self.on_event:
                        self.on_event(self.consumed)
                    yield SimpleNamespace(type="text", text=block.text[k:k + 4])
            else:
                self.consumed += 1
                yield SimpleNamespace(type="content_block_start", content_block=block)

    @property
    def current_message_snapshot(self):
        return self.response

    def get_final_message(self):
        return self.response


@pytest.fixture
def coach_streams(monkeypatch):
    holder = {}

    def set_reply(response, **kw):
        stream = FakeStream(response, **kw)
        holder["stream"] = stream
        holder["client"] = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(
            stream=lambda **kwargs: holder.update(kwargs=kwargs) or stream)))
        return holder

    monkeypatch.setattr(coach, "_client", lambda: holder["client"])
    return set_reply


def lines(client, text="привет", **extra):
    r = client.post("/api/coach/stream", json={"text": text, **extra})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("application/x-ndjson") and r.headers["x-accel-buffering"] == "no"
    return [json.loads(line) for line in r.text.splitlines() if line]


def test_text_comes_in_pieces_and_is_saved(client, db, coach_streams):
    held = coach_streams(fake_response("Пей больше воды днём."))
    events = lines(client)
    assert "".join(e["text"] for e in events[:-1]) == "Пей больше воды днём." and len(events) > 3
    done = events[-1]["done"]
    assert [m["text"] for m in done["messages"]] == ["привет", "Пей больше воды днём."]
    assert done["used_today"] == 1 and done["spent_today"] > 0
    assert held["kwargs"]["model"] and held["kwargs"]["tools"]
    assert db.query(ChatMessage).count() == 2 and db.query(ApiCall).count() == 1
    assert held["stream"].closed


def test_cards_come_with_the_last_line(client, coach_streams):
    coach_streams(tool_response("Карточка ниже.", WATER))
    answer = lines(client)[-1]["done"]["messages"][1]
    assert answer["text"] == "Карточка ниже." and [a["type"] for a in answer["actions"]] == ["add_water"]


def test_a_fallback_model_starts_the_bubble_over(client, coach_streams):
    r = fake_response("")
    r.content = [SimpleNamespace(type="text", text="Начало отк"), SimpleNamespace(type="fallback"),
                 SimpleNamespace(type="text", text="Ответ запасной модели.")]
    coach_streams(r)
    events = lines(client)
    assert {"reset": True} in events
    assert events[-1]["done"]["messages"][1]["text"] == "Ответ запасной модели."


def test_refusal_and_api_errors_end_with_an_error_line(client, db, coach_streams):
    coach_streams(tool_response("Не буду", stop_reason="refusal"))
    last = lines(client)[-1]
    assert last["status"] == 502 and "не может" in last["error"]
    assert db.query(ChatMessage).count() == 0 and db.query(ApiCall).count() == 1

    coach_streams(fake_response("x"), fail=__import__("anthropic").APIConnectionError(
        request=httpx.Request("POST", "https://api.anthropic.com")))
    assert lines(client) == [{"error": "Нет связи с сервисом", "status": 502}]


def test_checks_before_the_model_stay_http_errors(client, coach_streams):
    coach_streams(fake_response("x"))
    assert client.post("/api/coach/stream", json={"text": "  "}).status_code == 400
    assert client.post("/api/coach/stop", json={"rid": RID}).status_code == 200
    assert client.post("/api/coach/stream", json={"text": "случайно", "rid": RID}).status_code == 409


def test_stop_mid_answer_closes_the_stream_and_keeps_nothing(client, db, admin, coach_streams):
    from app.routers import api

    def stop_after_two(n):
        if n == 2:
            api._coach_stops[(admin.id, RID)] = api.monotonic()  # what POST /coach/stop does meanwhile

    held = coach_streams(fake_response("Очень длинный ответ, который никто не дочитает."), on_event=stop_after_two)
    events = lines(client, rid=RID)
    assert events[-1] == {"error": "Остановлено", "status": 409}
    assert events[:-1] == [{"text": "Очен"}]  # the stop is seen with the second piece: it does not go out
    assert held["stream"].closed and held["stream"].consumed == 2  # and nothing after it is asked for
    assert db.query(ChatMessage).count() == 0
    call = db.query(ApiCall).one()
    assert call.error == "Остановлено" and call.output_tokens > 0
    assert (admin.id, RID) not in api._coach_stops  # the mark is used up


# ---------- which model answers ----------

def sent_model(client, coach_streams, text, reply=None):
    held = coach_streams(reply or fake_response("Ок"))
    assert "done" in lines(client, text)[-1]
    return held["kwargs"]["model"]


def test_everyday_questions_go_to_the_light_model_and_programs_to_the_heavy(client, db, admin, coach_streams):
    from app.config import get_settings
    admin.daily_limit_usd = 10.0  # seven answers are more than the test default allows
    db.commit()
    light, heavy = get_settings().coach_model, get_settings().coach_heavy_model
    assert light != heavy
    assert sent_model(client, coach_streams, "Что съесть на ужин?") == light
    # A program talk: the coach's questions get answered without the word, and stay with the heavy model.
    assert sent_model(client, coach_streams, "Хочу составить программу тренировок") == heavy
    assert sent_model(client, coach_streams, "3 дня, зал, новичок") == heavy
    program = ("save_program", {**PROGRAM, "edit": False})
    assert sent_model(client, coach_streams, "Час на тренировку", reply=tool_response("Карточка ниже.", program)) == heavy
    # The program card in the last answer keeps the next tweak heavy, past the turns with the word.
    assert sent_model(client, coach_streams, "Убери становую") == heavy
    assert sent_model(client, coach_streams, "Сколько воды пить?") == light
    assert sent_model(client, coach_streams, "Разбери мой прогресс в тренировках") == heavy


def test_the_routing_is_off_when_both_models_are_the_same(client, coach_streams, monkeypatch):
    from app.config import get_settings
    monkeypatch.setattr(get_settings(), "coach_heavy_model", get_settings().coach_model)
    assert sent_model(client, coach_streams, "Составь программу") == get_settings().coach_model


def test_the_button_the_chat_was_opened_from_picks_the_heavy_model(client, db, admin, coach_streams):
    from app.config import get_settings
    light, heavy = get_settings().coach_model, get_settings().coach_heavy_model
    admin.daily_limit_usd = 10.0
    db.commit()

    def model(text, **extra):
        held = coach_streams(fake_response("Ок"))
        assert "done" in lines(client, text, **extra)[-1]
        return held["kwargs"]["model"]

    # «Хочу поменять программу: » edited down to words without «программа»: the button still says what it is.
    assert model("убери становую, болит спина", topic="program") == heavy
    assert db.query(ChatMessage).filter(ChatMessage.role == "user").one().topic == "program"
    assert model("а вместо неё что?") == heavy and model("ок") == heavy  # the talk stays heavy for its turns
    assert model("сколько воды пить?") == light
    assert model("Как техника?", topic="analysis") == heavy
    assert client.post("/api/coach/stream", json={"text": "x", "topic": "anything"}).status_code == 422
