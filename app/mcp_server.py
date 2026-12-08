"""A remote MCP server (Streamable HTTP) at /mcp: a user connects their own assistant — Claude,
ChatGPT, Cursor — to their own data, read only.

The key is the user's personal one (Profile.mcp_token_hash, made in the profile): sent as
`Authorization: Bearer <key>`, or as part of the address, /mcp/k/<key>, for clients that cannot set
headers. Every tool reads only the user the key belongs to. Calls are logged (McpCall) and capped
per user: a minute's burst in memory, the day's total from the log."""

import contextvars
import hashlib
import json
import logging
import secrets
import threading
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import UTC, date, timedelta
from time import monotonic
from typing import Annotated
from zoneinfo import ZoneInfo

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.streamable_http_manager import StreamableHTTPASGIApp
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload
from starlette.responses import JSONResponse

from app import diary, energy, foods, training, usage
from app.database import SessionLocal
from app.models import (Activity, Exercise, McpCall, Meal, Profile, User, Water, Weight, Workout, WorkoutExercise,
                        utcnow)

logger = logging.getLogger(__name__)

KEY_PREFIX = "ftm_"
MAX_RANGE_DAYS = 92
MAX_MEAL_DAYS = 31
MAX_WEIGHT_DAYS = 730
MAX_WORKOUTS = 50
PER_MINUTE = 60
PER_DAY = 2000

_user_id: contextvars.ContextVar[int | None] = contextvars.ContextVar("mcp_user_id", default=None)
# Who asked, for the log: "mcp", or "gpt" for the same tools called as REST actions (app.routers.ext).
_via: contextvars.ContextVar[str] = contextvars.ContextVar("mcp_via", default="mcp")


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ---------- the server and its tools ----------

# What the app never has, said to the model so it does not fill the gap with a guess.
ABSENT = ("Данных о сне, пульсе вне тренировок (покой, вариабельность), давлении, проценте жира и составе тела "
          "в приложении нет — не придумывай их. Из Apple Health приходят только шаги, активные калории "
          "(за день целиком, тренировки в них уже входят) и тренировки с часов; пустое поле — данных не было.")
server = MCPServer(
    name="food-tracker",
    title="КБЖУ — дневник питания и тренировок",
    version="1.0",
    instructions=(
        "Личные данные одного пользователя трекера калорий: дневник питания (КБЖУ), норма, вес, шаги, "
        "тренировки по подходам, программа, замеры. Только чтение. Даты — YYYY-MM-DD в часовом поясе "
        "пользователя; начни с get_profile, чтобы узнать «сегодня» и норму. Энергия в ккал, масса в граммах "
        "и килограммах. "
    ) + ABSENT,
)
HEALTH_NOTE = "шаги и активные ккал за день — из Apple Health (или подтверждены в чате с коучем)"
WORKOUT_SOURCES = {"watch": "с часов через Apple Health", "manual": "записана в приложении по подходам",
                   "coach": "записана через чат с коучем"}
READ = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)


def _parse_day(value: str | None, user: User, name: str) -> date:
    if not value:
        return diary.today(user)
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise ToolError(f"{name}: нужна дата в виде YYYY-MM-DD, а пришло {value!r}") from None


def _range(user: User, date_from: str | None, date_to: str | None, default_days: int,
           max_days: int = MAX_RANGE_DAYS) -> tuple[date, date]:
    last = _parse_day(date_to, user, "date_to")
    first = _parse_day(date_from, user, "date_from") if date_from else last - timedelta(days=default_days - 1)
    if first > last:
        raise ToolError("date_from позже date_to")
    if (last - first).days + 1 > max_days:
        raise ToolError(f"Период не длиннее {max_days} дней; разбей запрос на части")
    return first, last


def _r(x, digits=1):
    return None if x is None else round(x, digits)


def _totals(items) -> dict:
    t = {"kcal": 0.0, "protein": 0.0, "fat": 0.0, "carbs": 0.0}
    for i in items:
        k = i.grams / 100
        for key in t:
            t[key] += getattr(i, f"{key}_100") * k
    return {k: round(v, 1) for k, v in t.items()}


def _goals(user: User) -> dict:
    return {"kcal": user.kcal_goal, "protein": user.protein_goal, "fat": user.fat_goal, "carbs": user.carbs_goal}


def _meals(db: Session, user: User, first: date, last: date) -> list[Meal]:
    start, _ = usage.day_bounds_utc(user.timezone, first)
    _, end = usage.day_bounds_utc(user.timezone, last)
    return list(db.scalars(select(Meal).where(Meal.user_id == user.id, Meal.eaten_at >= start, Meal.eaten_at < end)
                           .options(selectinload(Meal.items)).order_by(Meal.eaten_at)))


def _meal(m: Meal, tz: str, with_date: bool = False) -> dict:
    eaten = m.eaten_at.replace(tzinfo=UTC).astimezone(ZoneInfo(tz))
    return {**({"date": eaten.date().isoformat()} if with_date else {}), "time": eaten.strftime("%H:%M"),
            "title": m.title, "items": [{"name": i.name, "grams": round(i.grams), **_totals([i])} for i in m.items],
            "totals": _totals(m.items)}


def _workouts(db: Session, user: User, first: date, last: date, limit: int) -> list[Workout]:
    return list(db.scalars(
        select(Workout).where(Workout.user_id == user.id, Workout.day >= first, Workout.day <= last,
                              Workout.in_progress.is_(False))
        .options(selectinload(Workout.exercises).selectinload(WorkoutExercise.sets),
                 selectinload(Workout.exercises).selectinload(WorkoutExercise.exercise))
        .order_by(Workout.day.desc(), Workout.id.desc()).limit(limit)))


def _workout(w: Workout) -> dict:
    return training._compact({
        "date": w.day.isoformat(), "time": w.started, "kind": w.kind, "minutes": w.minutes, "kcal": _r(w.kcal, 0),
        "distance_km": w.distance_km, "avg_hr": w.avg_hr, "source": w.source,
        "exercises": [training._compact({
            "name": we.exercise.name, "measure": we.exercise.measure,
            "sets": [training._compact({"weight_kg": s.weight_kg, "reps": s.reps, "seconds": s.seconds,
                                        "distance_km": s.distance_km}) for s in we.sets],
            "target": training._we_target(we), "skipped": True if we.skipped else None,
        }) for we in w.exercises if we.sets or we.skipped] or None,
    })


def _user(db: Session) -> User:
    uid = _user_id.get()
    user = db.get(User, uid) if uid is not None else None
    if user is None:  # the ASGI wrapper never lets a call through without one
        raise ToolError("Нет ключа")
    return user


def _run(tool: str, args: dict, fn) -> str:
    """Runs one tool for the key's user: the daily cap, the call itself, and its line in the log.
    The answer is compact JSON text: the SDK would indent a dict, and tokens are the user's."""
    t0 = monotonic()
    error = None
    with SessionLocal() as db:
        user = _user(db)
        if calls_today(db, user.id) >= PER_DAY:
            raise ToolError(f"Лимит {PER_DAY} вызовов в сутки исчерпан, попробуй позже")
        try:
            return json.dumps(fn(db, user), ensure_ascii=False, separators=(",", ":"), default=str)
        except ToolError as exc:
            error = str(exc)
            raise
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            raise
        finally:
            db.rollback()
            via = _via.get()
            db.add(McpCall(user_id=user.id, tool=tool if via == "mcp" else f"{via}:{tool}", ms=round((monotonic() - t0) * 1000),
                           args=json.dumps({k: v for k, v in args.items() if v is not None}, ensure_ascii=False)[:300],
                           error=error[:300] if error else None))
            db.commit()
            logger.info("%s user=%s tool=%s args=%s %s", via, user.id, tool, args, error or "ok")


@server.tool(annotations=READ, structured_output=False)
def get_profile() -> str:
    """Профиль: сегодняшняя дата и часовой пояс пользователя, дневная норма КБЖУ, цель по весу и темп,
    пол, возраст, рост, последний вес. Вызови первым."""
    def run(db: Session, user: User) -> dict:
        p = db.get(Profile, user.id)
        today = diary.today(user)
        last = db.scalar(select(Weight).where(Weight.user_id == user.id).order_by(Weight.day.desc()).limit(1))
        return {
            "today": today.isoformat(), "timezone": user.timezone,
            "goals_per_day": _goals(user),
            "water_goal_ml": p.water_goal_ml if p and p.track_water else None,
            "sex": p.sex if p else None,
            "age": today.year - p.birth_year if p and p.birth_year else None,
            "height_cm": p.height_cm if p else None,
            "goal_weight_kg": p.goal_weight_kg if p else None,
            "pace_kg_per_week": p.rate_kg_week if p else None,
            "last_weight": {"date": last.day.isoformat(), "kg": last.kg} if last else None,
        }
    return _run("get_profile", {}, run)


@server.tool(annotations=READ, structured_output=False)
def get_day(date: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию сегодня")] = None) -> str:
    """Один день дневника: приёмы пищи с продуктами и граммами, итог КБЖУ (плюс клетчатка, сахар, соль,
    где известны), норма и остаток, вода, вес за день, данные Apple Health (шаги, активные ккал),
    тренировки этого дня (с часов — с ккал, пульсом и дистанцией). Сна и пульса вне тренировок нет."""
    def run(db: Session, user: User) -> dict:
        d = _parse_day(date, user, "date")
        meals = _meals(db, user, d, d)
        items = [i for m in meals for i in m.items]
        totals = _totals(items)
        extra = {k: _r(v) for k, v in foods.extra_totals(items).items() if v is not None}
        goals = _goals(user)
        act = db.scalar(select(Activity).where(Activity.user_id == user.id, Activity.day == d))
        water = db.scalar(select(Water).where(Water.user_id == user.id, Water.day == d))
        return {
            "date": d.isoformat(),
            "meals": [_meal(m, user.timezone) for m in meals],
            "totals": {**totals, **extra},
            "goals": goals,
            "left": {k: round(goals[k] - totals[k]) for k in goals},
            "water_ml": water.ml if water else 0,
            "weight_kg": db.scalar(select(Weight.kg).where(Weight.user_id == user.id, Weight.day == d)),
            "health": {"steps": act.steps, "active_kcal": _r(act.active_kcal, 0), "note": HEALTH_NOTE} if act else None,
            "workouts": [_workout(w) for w in _workouts(db, user, d, d, MAX_WORKOUTS)],
            "workout_sources": WORKOUT_SOURCES,
        }
    return _run("get_day", {"date": date}, run)


@server.tool(annotations=READ, structured_output=False)
def get_diary(date_from: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию 7 дней до date_to")] = None,
              date_to: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию сегодня")] = None) -> str:
    """Итоги по дням за период (до 92 дней): ккал, белки, жиры, углеводы, число приёмов пищи, вода,
    вес в этот день, из Apple Health — шаги и активные калории, а также минуты и ккал тренировок за день.
    Пустой день (meals: 0) — не записан, а не голодовка. Сна и пульса вне тренировок нет."""
    def run(db: Session, user: User) -> dict:
        first, last = _range(user, date_from, date_to, 7)
        by_day: dict[date, list] = defaultdict(list)
        counts: dict[date, int] = defaultdict(int)
        for m in _meals(db, user, first, last):
            d = diary.local_day(m.eaten_at, user.timezone)
            by_day[d].extend(m.items)
            counts[d] += 1
        between = lambda col: (col >= first, col <= last)  # noqa: E731
        acts = {a.day: a for a in db.scalars(select(Activity).where(Activity.user_id == user.id, *between(Activity.day)))}
        water = {w.day: w.ml for w in db.scalars(select(Water).where(Water.user_id == user.id, *between(Water.day)))}
        weights = {w.day: w.kg for w in db.scalars(select(Weight).where(Weight.user_id == user.id, *between(Weight.day)))}
        trained: dict[date, list] = defaultdict(lambda: [0, 0.0])
        for w in db.scalars(select(Workout).where(Workout.user_id == user.id, Workout.in_progress.is_(False),
                                                  *between(Workout.day))):
            trained[w.day][0] += w.minutes or 0
            trained[w.day][1] += w.kcal or 0
        days = []
        for k in range((last - first).days + 1):
            d = first + timedelta(days=k)
            a = acts.get(d)
            days.append(training._compact({
                "date": d.isoformat(), "meals": counts.get(d, 0), **_totals(by_day.get(d, [])),
                "water_ml": water.get(d), "steps": a.steps if a else None,
                "active_kcal": _r(a.active_kcal, 0) if a else None, "weight_kg": weights.get(d),
                "workout_minutes": trained[d][0] or None if d in trained else None,
                "workout_kcal": round(trained[d][1]) or None if d in trained else None,
            }))
        logged = [x for x in days if x["meals"]]
        avg = {k: round(sum(x[k] for x in logged) / len(logged)) for k in ("kcal", "protein", "fat", "carbs")} if logged else None
        return {"from": first.isoformat(), "to": last.isoformat(), "goals_per_day": _goals(user),
                "logged_days": len(logged), "average_of_logged_days": avg,
                "legend": {"steps, active_kcal": HEALTH_NOTE,
                           "workout_kcal": "уже входит в active_kcal, не складывай их",
                           "weight_kg": "одно взвешивание в день, из приложения или из Apple Health"},
                "days": days}
    return _run("get_diary", {"date_from": date_from, "date_to": date_to}, run)


@server.tool(annotations=READ, structured_output=False)
def get_meals(date_from: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию 7 дней до date_to")] = None,
              date_to: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию сегодня")] = None) -> str:
    """Все приёмы пищи за период (до 31 дня) по порядку: дата, время, название, продукты с граммами
    и КБЖУ каждого, итог приёма. Для разбора, что и когда ел, — вместо get_day по одному дню."""
    def run(db: Session, user: User) -> dict:
        first, last = _range(user, date_from, date_to, 7, MAX_MEAL_DAYS)
        return {"from": first.isoformat(), "to": last.isoformat(),
                "meals": [_meal(m, user.timezone, with_date=True) for m in _meals(db, user, first, last)]}
    return _run("get_meals", {"date_from": date_from, "date_to": date_to}, run)


@server.tool(annotations=READ, structured_output=False)
def get_weight(days: Annotated[int, Field(ge=1, le=MAX_WEIGHT_DAYS, description="За сколько последних дней")] = 90) -> str:
    """Взвешивания за последние дни (одно в день, из приложения или из Apple Health — источник не хранится),
    сглаженный тренд по каждому, темп кг/нед за 4 недели и дата, к которой при этом темпе будет
    достигнута цель (eta). Процента жира и состава тела нет."""
    def run(db: Session, user: User) -> dict:
        today = diary.today(user)
        rows = db.scalars(select(Weight).where(Weight.user_id == user.id, Weight.day >= today - timedelta(days=days - 1),
                                               Weight.day <= today).order_by(Weight.day)).all()
        points = [(w.day, w.kg) for w in rows]
        p = db.get(Profile, user.id)
        trend = energy.weight_trend(points)
        return {"outlook": energy.weight_outlook(points, p.goal_weight_kg if p else None, today),
                "weigh_ins": [{"date": d.isoformat(), "kg": kg, "trend": round(t, 1)}
                              for (d, kg), (_, t) in zip(points, trend)]}
    return _run("get_weight", {"days": days}, run)


@server.tool(annotations=READ, structured_output=False)
def get_workouts(date_from: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию 28 дней до date_to")] = None,
                 date_to: Annotated[str | None, Field(description="YYYY-MM-DD; по умолчанию сегодня")] = None) -> str:
    """Завершённые тренировки за период (до 92 дней, не больше 50 последних), новые первыми: вид, минуты,
    ккал, средний пульс, дистанция, источник (source: watch — с часов через Apple Health, manual — в приложении,
    coach — через чат), а для силовых — упражнения с подходами (вес, повторы, время, дистанция) и целью.
    Тренировка с часов, совпавшая по времени с записанной в приложении, слита с ней в одну."""
    def run(db: Session, user: User) -> dict:
        first, last = _range(user, date_from, date_to, 28)
        rows = _workouts(db, user, first, last, MAX_WORKOUTS)
        return {"from": first.isoformat(), "to": last.isoformat(), "sources": WORKOUT_SOURCES,
                "workouts": [_workout(w) for w in rows], "truncated": len(rows) == MAX_WORKOUTS}
    return _run("get_workouts", {"date_from": date_from, "date_to": date_to}, run)


@server.tool(annotations=READ, structured_output=False)
def get_program() -> str:
    """Активная программа тренировок: дни, упражнения с целями и отдыхом, какой день следующий,
    когда каждый день делали в последний раз. program: null — программы нет."""
    return _run("get_program", {}, lambda db, user: {"program": training.coach_program(db, user)})


@server.tool(annotations=READ, structured_output=False)
def get_training_stats() -> str:
    """Сводка тренировок: недели (тренировки, минуты, подходы), прогресс упражнений за 90 дней
    (первая и последняя сессия; для весов — расчётный разовый максимум), рекорды и мышцы за год."""
    def run(db: Session, user: User) -> dict:
        return {"progress": training.coach_progress(db, user), "summary": training.training_summary(db, user),
                "year": training.stats(db, user)}
    return _run("get_training_stats", {}, run)


@server.tool(annotations=READ, structured_output=False)
def get_exercise_history(name: Annotated[str, Field(min_length=2, max_length=80, description="Название упражнения, как в приложении, или его часть")]) -> str:
    """История одного упражнения: сессии (до 40 последних) с подходами и личные рекорды за всё время."""
    def run(db: Session, user: User) -> dict:
        exercises = db.scalars(select(Exercise).where(training.visible(user.id))).all()
        q = training.norm(name)
        found = [e for e in exercises if training.norm(e.name) == q] or [e for e in exercises if q in training.norm(e.name)]
        done = {eid for (eid,) in db.execute(
            select(WorkoutExercise.exercise_id).join(Workout).where(Workout.user_id == user.id).distinct())}
        found = [e for e in found if e.id in done]
        if not found:
            names = sorted(e.name for e in exercises if e.id in done)
            raise ToolError(f"Не нашёл упражнения {name!r} в тренировках. Есть: {', '.join(names[:60]) or 'ничего'}")
        if len(found) > 1:
            return {"ambiguous": [e.name for e in found[:20]]}
        e = found[0]
        return {"name": e.name, "measure": e.measure, "muscle": e.muscle, "equipment": e.equipment,
                "records": training.exercise_records(db, user, e), "sessions": training.exercise_history(db, user, e)}
    return _run("get_exercise_history", {"name": name}, run)


@server.tool(annotations=READ, structured_output=False)
def get_measurements() -> str:
    """Замеры тела в см (талия, грудь, бёдра, бицепс, бедро, шея): по каждому все точки, первая и последняя."""
    def run(db: Session, user: User) -> dict:
        kinds = training.measurements_dict(db, user.id)["kinds"]
        return {"measurements": [{"kind": k["kind"], "label": k["label"], "points": k["points"]} for k in kinds if k["points"]]}
    return _run("get_measurements", {}, run)


# ---------- HTTP: the key, the per-minute cap, the transport ----------

_recent: dict[int, deque] = defaultdict(deque)
_recent_lock = threading.Lock()


def allow(user_id: int) -> bool:
    """At most PER_MINUTE requests a minute per user, whatever they are."""
    now = monotonic()
    with _recent_lock:
        q = _recent[user_id]
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= PER_MINUTE:
            return False
        q.append(now)
        return True


def key_user(token: str) -> int | None:
    if not token.startswith(KEY_PREFIX):
        return None
    with SessionLocal() as db:
        return db.scalar(select(Profile.user_id).where(Profile.mcp_token_hash == token_hash(token)))


def call_as(user_id: int, via: str, tool, **args) -> str:
    """A tool called outside MCP (a REST action) for the given user: same answer, log and caps."""
    tokens = _user_id.set(user_id), _via.set(via)
    try:
        return tool(**args)
    finally:
        _user_id.reset(tokens[0])
        _via.reset(tokens[1])


def _bearer(scope) -> str:
    for k, v in scope.get("headers", []):
        if k == b"authorization":
            value = v.decode("latin-1").strip()
            return value[7:].strip() if value[:7].lower() == "bearer " else ""
    return ""


def _unauthorized(detail: str, status: int = 401) -> JSONResponse:
    headers = {"WWW-Authenticate": 'Bearer realm="food-tracker"'} if status == 401 else {}
    return JSONResponse({"error": detail}, status_code=status, headers=headers)


async def _handle(scope, receive, send):
    """/mcp and /mcp/k/<key>: finds the key's user, then hands the request to the MCP transport."""
    token = scope.get("path_params", {}).get("token") or _bearer(scope)
    if not token:
        return await _unauthorized("Нужен ключ: Authorization: Bearer <ключ> или адрес /mcp/k/<ключ>")(scope, receive, send)
    uid = key_user(token)
    if uid is None:
        return await _unauthorized("Неверный или отозванный ключ")(scope, receive, send)
    if not allow(uid):
        return await JSONResponse({"error": f"Не больше {PER_MINUTE} запросов в минуту"}, status_code=429,
                                  headers={"Retry-After": "30"})(scope, receive, send)
    # The transport serves its one path; the key part of the address is not its business.
    scope = {**scope, "path": "/mcp", "raw_path": b"/mcp"}
    reset = _user_id.set(uid)
    try:
        await StreamableHTTPASGIApp(server.session_manager)(scope, receive, send)
    finally:
        _user_id.reset(reset)


class _ASGI:
    """A plain ASGI app: Starlette mounts an object as it is, while a function would be taken for a
    request handler."""

    async def __call__(self, scope, receive, send):
        await _handle(scope, receive, send)


asgi = _ASGI()


@asynccontextmanager
async def running():
    """For the app's lifespan. A session manager runs only once, and tests start the app many times:
    each start builds a fresh one. Stateless with plain JSON answers: nothing is kept between requests,
    so a deploy breaks no client. The key is the guard, so the Host check is off (it would refuse
    the real domain behind the proxy)."""
    server.streamable_http_app(
        stateless_http=True, json_response=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    async with server.session_manager.run():
        yield


def new_key() -> str:
    return KEY_PREFIX + secrets.token_urlsafe(24)


def calls_today(db: Session, user_id: int) -> int:
    since = utcnow() - timedelta(days=1)
    return db.scalar(select(func.count()).select_from(McpCall).where(McpCall.user_id == user_id,
                                                                     McpCall.created_at >= since)) or 0

