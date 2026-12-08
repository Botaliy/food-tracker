"""The MCP tools as plain REST, for a custom GPT's Actions in ChatGPT (any paid plan, the phone app too),
which speak OpenAPI, not MCP. Same personal key (Bearer), same answers, log and caps as /mcp:
each endpoint calls the tool itself through mcp_server.call_as.

/api/ext/openapi.json is the schema the GPT editor imports by its address."""

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.openapi.utils import get_openapi
from fastapi.responses import Response
from mcp.server.mcpserver.exceptions import ToolError

from app import mcp_server as m

router = APIRouter(prefix="/api/ext", tags=["ext"])


def key_user(authorization: str = Header("")) -> int:
    token = authorization[7:].strip() if authorization[:7].lower() == "bearer " else ""
    uid = m.key_user(token) if token else None
    if uid is None:
        raise HTTPException(status_code=401, detail="Нужен ключ из профиля: Authorization: Bearer ftm_…",
                            headers={"WWW-Authenticate": "Bearer"})
    if not m.allow(uid):
        raise HTTPException(status_code=429, detail=f"Не больше {m.PER_MINUTE} запросов в минуту",
                            headers={"Retry-After": "30"})
    return uid


def _call(uid: int, tool, **args) -> Response:
    try:
        body = m.call_as(uid, "gpt", tool, **args)
    except ToolError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return Response(body, media_type="application/json")


def _doc(tool) -> str:
    """The tool's description, one line; the GPT editor takes at most 300 characters."""
    return " ".join((tool.__doc__ or "").split())[:300]


DAY = "YYYY-MM-DD в часовом поясе пользователя"
OPS: dict = {}


def _op(path: str, tool, operation_id: str, summary: str):
    OPS[operation_id] = tool
    return router.get(path, operation_id=operation_id, summary=summary, description=_doc(tool))


@_op("/profile", m.get_profile, "getProfile", "Профиль, сегодняшняя дата и норма КБЖУ")
def profile(uid: int = Depends(key_user)):
    return _call(uid, m.get_profile)


@_op("/day", m.get_day, "getDay", "Один день: еда, КБЖУ, вода, вес, Apple Health, тренировки")
def day(date: str | None = Query(None, description=f"{DAY}; по умолчанию сегодня"), uid: int = Depends(key_user)):
    return _call(uid, m.get_day, date=date)


@_op("/meals", m.get_meals, "getMeals", "Все приёмы пищи за период до 31 дня")
def meals(date_from: str | None = Query(None, description=f"{DAY}; по умолчанию неделя до date_to"),
          date_to: str | None = Query(None, description=f"{DAY}; по умолчанию сегодня"), uid: int = Depends(key_user)):
    return _call(uid, m.get_meals, date_from=date_from, date_to=date_to)


@_op("/diary", m.get_diary, "getDiary", "Итоги по дням за период до 92 дней")
def diary(date_from: str | None = Query(None, description=f"{DAY}; по умолчанию неделя до date_to"),
          date_to: str | None = Query(None, description=f"{DAY}; по умолчанию сегодня"), uid: int = Depends(key_user)):
    return _call(uid, m.get_diary, date_from=date_from, date_to=date_to)


@_op("/weight", m.get_weight, "getWeight", "Вес, тренд и прогноз до цели")
def weight(days: int = Query(90, ge=1, le=m.MAX_WEIGHT_DAYS, description="За сколько последних дней"),
           uid: int = Depends(key_user)):
    return _call(uid, m.get_weight, days=days)


@_op("/workouts", m.get_workouts, "getWorkouts", "Тренировки с подходами за период до 92 дней")
def workouts(date_from: str | None = Query(None, description=f"{DAY}; по умолчанию 4 недели до date_to"),
             date_to: str | None = Query(None, description=f"{DAY}; по умолчанию сегодня"), uid: int = Depends(key_user)):
    return _call(uid, m.get_workouts, date_from=date_from, date_to=date_to)


@_op("/program", m.get_program, "getProgram", "Активная программа тренировок")
def program(uid: int = Depends(key_user)):
    return _call(uid, m.get_program)


@_op("/training-stats", m.get_training_stats, "getTrainingStats", "Прогресс, недели и рекорды тренировок")
def training_stats(uid: int = Depends(key_user)):
    return _call(uid, m.get_training_stats)


@_op("/exercise", m.get_exercise_history, "getExerciseHistory", "История и рекорды одного упражнения")
def exercise(name: str = Query(..., min_length=2, max_length=80, description="Название упражнения или его часть"),
             uid: int = Depends(key_user)):
    return _call(uid, m.get_exercise_history, name=name)


@_op("/measurements", m.get_measurements, "getMeasurements", "Замеры тела в см")
def measurements(uid: int = Depends(key_user)):
    return _call(uid, m.get_measurements)


@router.get("/openapi.json", include_in_schema=False)
def openapi(request: Request):
    """For the GPT editor's «Import from URL». The server address is the one the editor came to."""
    schema = get_openapi(
        title="КБЖУ — мой дневник", version="1.0", openapi_version="3.1.0",
        description="Личный дневник питания и тренировок одного пользователя, только чтение. " + m.ABSENT,
        routes=[r for r in router.routes if getattr(r, "operation_id", None) in OPS],
        servers=[{"url": str(request.base_url).rstrip("/")}],
    )
    for path in schema["paths"].values():
        for op in path.values():
            # FastAPI's 422 refers to schemas the GPT editor does not need; the 200 is free-form JSON.
            op["responses"] = {"200": {"description": "JSON", "content": {"application/json": {"schema": {"type": "object"}}}}}
            op.pop("tags", None)
            # The key goes as the security scheme below, not as each operation's parameter.
            op["parameters"] = [p for p in op.get("parameters", []) if p.get("in") != "header"]
    schema.pop("components", None)
    schema["components"] = {"securitySchemes": {"key": {"type": "http", "scheme": "bearer"}}}
    schema["security"] = [{"key": []}]
    return schema

