"""The workout screen: an exercise catalog, a workout done set by set, and its log.

A workout starts in progress (minutes 0, left out of the coach's data and the export) and is
closed by /finish. Sets are keyed by the client (client_key), so PUT is a safe retry from the
app's offline queue: a workout already started can be logged without a connection.
"""

import logging
from datetime import UTC, date, datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import exists, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app import auth, diary, exercise_catalog, idempotency
from app import training as tr
from app.database import get_db
from app.exercise_guides import guide
from app.exercise_images import images
from app.models import Exercise, Measurement, Program, ProgramDay, User, Workout, WorkoutExercise, WorkoutSet, utcnow
from app.routers.api import _utc_iso, _workout_dict

router = APIRouter(prefix="/api")
logger = logging.getLogger(__name__)

MAX_EXERCISES = 30
MAX_MINUTES = 1440
# A workout left open: its length ends at the last set if nothing happened for this long.
IDLE_END = timedelta(hours=2)


_norm = tr.norm


# ---------- exercises ----------

_exercise_dict = tr._exercise_dict


def _visible(user: User):
    return tr.visible(user.id)


def _exercise(db: Session, user: User, exercise_id: int) -> Exercise:
    e = db.get(Exercise, exercise_id)
    if e is None or (e.user_id is not None and e.user_id != user.id):
        raise HTTPException(status_code=404, detail="Упражнение не найдено")
    return e


@router.get("/exercises")
def list_exercises(q: str = Query("", max_length=80), user: User = Depends(auth.current_user),
                   db: Session = Depends(get_db)):
    """Built-in and own, the ones done before first (latest first), then the rest by name.
    Filtered in Python: SQLite's lower() leaves Cyrillic as it is, and the catalog is small."""
    last_used = dict(db.execute(
        select(WorkoutExercise.exercise_id, func.max(Workout.id))
        .join(Workout, Workout.id == WorkoutExercise.workout_id)
        .where(Workout.user_id == user.id).group_by(WorkoutExercise.exercise_id)
    ).all())
    needle = _norm(q)
    rows = [e for e in db.scalars(select(Exercise).where(_visible(user))) if needle in _norm(e.name)]
    rows.sort(key=lambda e: (e.id not in last_used, -last_used.get(e.id, 0), _norm(e.name)))
    return [{**_exercise_dict(e), "recent": e.id in last_used} for e in rows]


class ExerciseIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    muscle: Literal[exercise_catalog.MUSCLES]
    equipment: Literal[exercise_catalog.EQUIPMENT] = "другое"
    measure: Literal[exercise_catalog.MEASURES]

    @field_validator("name", mode="before")
    @classmethod
    def _clean(cls, v):
        return " ".join(v.split()) if isinstance(v, str) else v


@router.post("/exercises")
def add_exercise(body: ExerciseIn, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """A name already taken (built-in or own, case aside) answers with that exercise."""
    key = _norm(body.name)
    same = [e for e in db.scalars(select(Exercise).where(_visible(user))) if _norm(e.name) == key]
    if same:
        return _exercise_dict(min(same, key=lambda e: e.user_id is not None))  # built-in first
    e = Exercise(user_id=user.id, name=body.name, muscle=body.muscle, equipment=body.equipment, measure=body.measure)
    db.add(e)
    db.commit()
    return _exercise_dict(e)


@router.get("/exercises/{exercise_id}/history")
def exercise_history(exercise_id: int, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """The user's finished sessions of this exercise, oldest first (the last 40)."""
    return tr.exercise_history(db, user, _exercise(db, user, exercise_id))


@router.get("/exercises/{exercise_id}")
def exercise_card(exercise_id: int, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """The exercise with how to do it (built-in only) and the user's records over all finished sessions."""
    e = _exercise(db, user, exercise_id)
    return {**_exercise_dict(e), "guide": guide(e.name) if e.user_id is None else None,
            "images": images(e.name) if e.user_id is None else [],
            "records": tr.exercise_records(db, user, e)}


@router.get("/training/summary")
def training_summary(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Workouts per week for 8 weeks, and the exercises done at least twice in 90 days, first and last value."""
    return tr.training_summary(db, user)


@router.get("/training/stats")
def training_stats(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """The «Статистика» sub-tab: 12 weeks, the days with a workout, sets per muscle, fresh records, totals."""
    return tr.stats(db, user)


# ---------- body measurements ----------

MEASUREMENT_DAYS_BACK = 365


class MeasurementsIn(BaseModel):
    day: date | None = Field(None, alias="date")
    values: dict[Literal[tuple(tr.MEASUREMENTS)], float | None] = Field(min_length=1)  # null: drop the day's one

    @field_validator("values")
    @classmethod
    def _bounds(cls, v):
        for kind, cm in v.items():
            if cm is not None and not 10 <= cm <= 300:
                raise ValueError(f"{kind}: от 10 до 300 см")
        return v


@router.get("/measurements")
def get_measurements(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    return tr.measurements_dict(db, user.id)


@router.put("/measurements")
def put_measurements(body: MeasurementsIn, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Upsert the day's values; a kind sent as null is removed for that day, one not sent stays."""
    today = diary.today(user)
    d = body.day or today
    if d > today:
        raise HTTPException(status_code=400, detail="Нельзя записать замеры на будущую дату")
    if d < today - timedelta(days=MEASUREMENT_DAYS_BACK):
        raise HTTPException(status_code=400, detail="Замеры — не старше года")
    have = {m.kind: m for m in db.scalars(select(Measurement).where(Measurement.user_id == user.id, Measurement.day == d))}
    for kind, cm in body.values.items():
        m = have.get(kind)
        if cm is None:
            if m is not None:
                db.delete(m)
        elif m is None:
            db.add(Measurement(user_id=user.id, day=d, kind=kind, cm=round(cm, 1)))
        else:
            m.cm = round(cm, 1)
    try:
        db.commit()
    except IntegrityError:  # a parallel save of the same day: answer with what is there
        db.rollback()
    return tr.measurements_dict(db, user.id)


# ---------- a workout ----------

class TargetsIn(BaseModel):
    target_sets: int | None = Field(None, ge=1, le=50)
    reps_min: int | None = Field(None, ge=0, le=1000)
    reps_max: int | None = Field(None, ge=0, le=1000)
    target_weight_kg: float | None = Field(None, ge=0, le=1000)
    target_seconds: int | None = Field(None, ge=0, le=86400)
    target_distance_km: float | None = Field(None, ge=0, le=1000)
    rest_s: int | None = Field(None, ge=0, le=900)


class WorkoutExerciseIn(TargetsIn):
    exercise_id: int


class WorkoutStartIn(BaseModel):
    kind: str | None = Field(None, max_length=40)
    repeat_of: int | None = None
    exercises: list[WorkoutExerciseIn] | None = Field(None, max_length=MAX_EXERCISES)
    program_day_id: int | None = None  # a day of the active program: its exercises and targets


class WorkoutExerciseUpdate(TargetsIn):
    skipped: bool | None = None
    position: int | None = Field(None, ge=0, le=1000)


TARGET_FIELDS = tuple(TargetsIn.model_fields)


def _own_workout(db: Session, user: User, workout_id: int) -> Workout:
    w = db.get(Workout, workout_id)
    if w is None or w.user_id != user.id:
        raise HTTPException(status_code=404, detail="Тренировка не найдена")
    return w


def _own_we(w: Workout, we_id: int) -> WorkoutExercise:
    we = next((e for e in w.exercises if e.id == we_id), None)
    if we is None:
        raise HTTPException(status_code=404, detail="Упражнение не найдено в тренировке")
    return we


def _set_dict(s: WorkoutSet) -> dict:
    return {"client_key": s.client_key, "workout_exercise_id": s.workout_exercise_id, "set_no": s.set_no,
            "weight_kg": s.weight_kg, "reps": s.reps, "seconds": s.seconds, "distance_km": s.distance_km,
            "started_at": _utc_iso(s.started_at), "finished_at": _utc_iso(s.finished_at)}


def _previous(db: Session, w: Workout, exercise_id: int) -> tuple[list[dict], str | None]:
    """The sets of this exercise in the last finished workout before this one that had any."""
    we = db.scalar(
        select(WorkoutExercise).join(Workout, Workout.id == WorkoutExercise.workout_id)
        .where(Workout.user_id == w.user_id, Workout.in_progress.is_(False), Workout.id < w.id,
               Workout.source != tr.QUICK, WorkoutExercise.exercise_id == exercise_id,
               exists().where(WorkoutSet.workout_exercise_id == WorkoutExercise.id))
        .order_by(Workout.id.desc(), WorkoutExercise.id.desc()).limit(1)
    )
    if we is None:
        return [], None
    return [_set_dict(s) for s in we.sets], we.workout.day.isoformat()


def _full(db: Session, w: Workout, **extra) -> dict:
    exercises = []
    for we in w.exercises:
        prev, prev_day = _previous(db, w, we.exercise_id)
        exercises.append({"id": we.id, "exercise": _exercise_dict(we.exercise), "position": we.position,
                          **{k: getattr(we, k) for k in TARGET_FIELDS}, "skipped": we.skipped, "note": we.note,
                          # The target above last time's working weight: «↑ +2,5 кг» on the screen.
                          "progress": tr.progress(we.target_weight_kg, prev) if we.exercise.measure == "weight_reps" else None,
                          "sets": [_set_dict(s) for s in we.sets], "previous": prev, "previous_date": prev_day})
    return {**_workout_dict(w), "day": w.day.isoformat(), "finished_at": _utc_iso(w.finished_at),
            "program_day_id": w.program_day_id, "exercises": exercises, **extra}


def _current(db: Session, user: User) -> Workout | None:
    return tr.current_workout(db, user.id)


def _add_exercise(w: Workout, e: Exercise, targets: dict, position: int) -> WorkoutExercise:
    we = WorkoutExercise(exercise=e, position=position, **{k: v for k, v in targets.items() if k != "rest_s"})
    we.rest_s = targets.get("rest_s") if targets.get("rest_s") is not None else 90
    w.exercises.append(we)
    return we


@router.post("/workouts")
def start_workout(body: WorkoutStartIn, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """One workout at a time: while one goes on, starting again answers with it (resumed: true),
    so a double tap or a retried request never makes a second one."""
    if (cur := _current(db, user)) is not None:
        return _full(db, cur, resumed=True)
    if body.program_day_id is not None:
        w = tr.workout_from_day(db, user, _active_day(db, user, body.program_day_id))
    else:
        w = _workout_from_body(db, user, body)
    db.add(w)
    db.commit()
    # Two starts that raced past the check above: the first one stays.
    first = _current(db, user)
    if first is not None and first.id != w.id:
        db.delete(w)
        db.commit()
        return _full(db, first, resumed=True)
    return _full(db, w, resumed=False)


def _active_day(db: Session, user: User, day_id: int) -> ProgramDay:
    p = tr.active_program(db, user.id)
    day = next((d for d in p.days if d.id == day_id), None) if p is not None else None
    if day is None:
        raise HTTPException(status_code=404, detail="Нет такого дня в текущей программе")
    return day


def _workout_from_body(db: Session, user: User, body: WorkoutStartIn) -> Workout:
    plan: list[tuple[Exercise, dict]] = []
    kind = (body.kind or "").strip()
    if body.repeat_of is not None:
        src = _own_workout(db, user, body.repeat_of)
        kind = kind or src.kind
        for we in src.exercises:
            targets = {k: getattr(we, k) for k in TARGET_FIELDS}
            weights = [s.weight_kg for s in we.sets if s.weight_kg is not None]
            if weights:
                targets["target_weight_kg"] = weights[-1]
            plan.append((we.exercise, targets))
    for item in body.exercises or []:
        plan.append((_exercise(db, user, item.exercise_id), item.model_dump(include=set(TARGET_FIELDS))))
    plan = plan[:MAX_EXERCISES]
    if not kind:
        only = plan[0][0] if len(plan) == 1 else None
        kind = only.name[:40] if only is not None and only.measure == "distance" else "Силовая"
    w = tr.new_workout(user, kind, "manual")
    for i, (e, targets) in enumerate(plan):
        _add_exercise(w, e, targets, i)
    return w


# ---------- the program ----------

@router.get("/program")
def get_program(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """The active program with the next day to do and the weight suggested for each exercise; null if none."""
    p = tr.active_program(db, user.id)
    return None if p is None else tr.program_dict(db, user.id, p)


@router.delete("/program")
def stop_program(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Archived, not deleted: its workouts keep their day. None active is fine too."""
    tr.archive_active(db, user.id)
    db.commit()
    return {"ok": True}


# ---------- the program library and the manual editor ----------

def _own_program(db: Session, user: User, program_id: int) -> Program:
    p = db.get(Program, program_id)
    if p is None or p.user_id != user.id or p.hidden:
        raise HTTPException(status_code=404, detail="Программа не найдена")
    return p


def _saved(db: Session, user: User, p: Program | None, body: tr.ProgramEditIn) -> dict:
    try:
        p = tr.save_edited_program(db, user, p, body)
    except tr.ProgramEditError as err:
        raise HTTPException(status_code=422, detail=str(err)) from None
    db.commit()
    return tr.program_dict(db, user.id, p)


@router.get("/programs")
def list_programs(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """The library: the active program first, then the others newest first, old coach versions folded."""
    return [{"id": p.id, "name": p.name, "goal": p.goal, "active": p.active, "created_at": p.created_at.isoformat(),
             "days": [{"id": d.id, "name": d.name, "exercises": len(d.exercises)} for d in p.days]}
            for p in tr.listed_programs(db, user.id)]


@router.get("/programs/{program_id}")
def get_program_by_id(program_id: int, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    return tr.program_dict(db, user.id, _own_program(db, user, program_id))


@router.post("/programs")
def create_program(body: tr.ProgramEditIn, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Made by hand: becomes active only when none is."""
    return _saved(db, user, None, body)


@router.put("/programs/{program_id}")
def edit_program(program_id: int, body: tr.ProgramEditIn, user: User = Depends(auth.current_user),
                 db: Session = Depends(get_db)):
    """Edited in place: the days sent with their id keep it, so the next day and «был …» stay."""
    return _saved(db, user, _own_program(db, user, program_id), body)


@router.post("/programs/{program_id}/activate")
def activate_program(program_id: int, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    p = _own_program(db, user, program_id)
    tr.activate_program(db, user.id, p)
    db.commit()
    return tr.program_dict(db, user.id, p)


@router.delete("/programs/{program_id}")
def delete_program(program_id: int, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Hidden, not deleted: the workouts done by it keep their day."""
    tr.hide_program(_own_program(db, user, program_id))
    db.commit()
    return {"ok": True}


@router.get("/workouts/current")
def current_workout(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    w = _current(db, user)
    return None if w is None else _full(db, w)


@router.get("/workouts/last")
def last_workouts(limit: int = Query(5, ge=1, le=20), user: User = Depends(auth.current_user),
                  db: Session = Depends(get_db)):
    """Finished workouts with exercises, newest first: what «Повторить» offers."""
    rows = tr.finished_workouts(db, user.id, limit, with_exercises=True, quick=False)
    return [{"id": w.id, "day": w.day.isoformat(), "kind": w.kind, "minutes": w.minutes,
             "sets_count": sum(len(e.sets) for e in w.exercises),
             "exercises": [e.exercise.name for e in w.exercises]} for w in rows]


# The six requests «Тренировки» opened with, in one: one round trip over a phone's network instead
# of six. Each block keeps its own failure ({"error": ...}), as it did as its own request; the old
# endpoints stay for an app still on the old script.
OVERVIEW_LAST = 10


@router.get("/training/overview")
def training_overview(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    blocks = {
        "current": lambda: current_workout(user, db),
        "program": lambda: get_program(user, db),
        "last": lambda: last_workouts(OVERVIEW_LAST, user, db),
        "summary": lambda: tr.training_summary(db, user),
        "measurements": lambda: tr.measurements_dict(db, user.id),
        "stats": lambda: tr.stats(db, user),
        "quick": lambda: quick_today(user, db),
    }
    out = {}
    for name, block in blocks.items():
        try:
            out[name] = {"value": block()}
        except HTTPException as exc:
            db.rollback()
            out[name] = {"error": exc.detail, "status": exc.status_code}
        except Exception:
            logger.exception("Training overview: %s failed", name)
            db.rollback()
            out[name] = {"error": "Не удалось загрузить", "status": 500}
    return out


@router.get("/workouts/{workout_id}")
def get_workout(workout_id: int, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    return _full(db, _own_workout(db, user, workout_id))


@router.post("/workouts/{workout_id}/exercises")
def add_workout_exercise(workout_id: int, body: WorkoutExerciseIn, user: User = Depends(auth.current_user),
                         db: Session = Depends(get_db)):
    w = _own_workout(db, user, workout_id)
    if len(w.exercises) >= MAX_EXERCISES:
        raise HTTPException(status_code=400, detail=f"Не больше {MAX_EXERCISES} упражнений в тренировке")
    e = _exercise(db, user, body.exercise_id)
    _add_exercise(w, e, body.model_dump(include=set(TARGET_FIELDS)), max((x.position for x in w.exercises), default=-1) + 1)
    db.commit()
    return _full(db, w)


@router.put("/workouts/{workout_id}/exercises/{we_id}")
def update_workout_exercise(workout_id: int, we_id: int, body: WorkoutExerciseUpdate,
                            user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Only the fields sent change; a target sent as null is cleared."""
    w = _own_workout(db, user, workout_id)
    we = _own_we(w, we_id)
    for k in body.model_fields_set:
        v = getattr(body, k)
        if k in ("skipped", "position", "rest_s") and v is None:
            continue
        setattr(we, k, v)
    db.commit()
    db.refresh(w)
    return _full(db, w)


@router.delete("/workouts/{workout_id}/exercises/{we_id}")
def delete_workout_exercise(workout_id: int, we_id: int, user: User = Depends(auth.current_user),
                            db: Session = Depends(get_db)):
    w = _own_workout(db, user, workout_id)
    w.exercises.remove(_own_we(w, we_id))
    db.commit()
    return _full(db, w)


class SetIn(BaseModel):
    workout_exercise_id: int
    set_no: int = Field(ge=1, le=100)
    weight_kg: float | None = Field(None, ge=0, le=1000)
    reps: int | None = Field(None, ge=0, le=1000)
    seconds: int | None = Field(None, ge=0, le=86400)
    distance_km: float | None = Field(None, ge=0, le=1000)
    started_at: datetime | None = None
    finished_at: datetime | None = None

    @field_validator("started_at", "finished_at")
    @classmethod
    def _utc(cls, v):
        # Stored naive UTC; a time without a zone is taken as UTC.
        return v.astimezone(UTC).replace(tzinfo=None) if v is not None and v.tzinfo else v


def _checked_key(client_key: str) -> str:
    if not idempotency.KEY_RE.fullmatch(client_key):
        raise HTTPException(status_code=400, detail="Ключ подхода: 16–64 символа A-Z, a-z, 0-9, _ и -")
    return client_key


def _set_owner(db: Session, s: WorkoutSet) -> int:
    return db.scalar(select(Workout.user_id).join(WorkoutExercise, WorkoutExercise.workout_id == Workout.id)
                     .where(WorkoutExercise.id == s.workout_exercise_id))


@router.put("/workouts/{workout_id}/sets/{client_key}")
def put_set(workout_id: int, client_key: str, body: SetIn, user: User = Depends(auth.current_user),
            db: Session = Depends(get_db)):
    """Create or replace the set with this key: the same request twice leaves the same set."""
    key = _checked_key(client_key)
    w = _own_workout(db, user, workout_id)
    _own_we(w, body.workout_exercise_id)
    values = body.model_dump()
    for attempt in range(2):
        s = db.scalar(select(WorkoutSet).where(WorkoutSet.client_key == key))
        if s is not None and (_set_owner(db, s) != user.id or db.get(WorkoutExercise, s.workout_exercise_id).workout_id != w.id):
            raise HTTPException(status_code=404, detail="Подход не найден")
        if s is None:
            s = WorkoutSet(client_key=key, **values)
            db.add(s)
        else:
            for k, v in values.items():
                setattr(s, k, v)
        try:
            db.commit()
            break
        except IntegrityError:  # a parallel retry with the same key got there first
            db.rollback()
            if attempt:
                raise
    db.refresh(s)
    return _set_dict(s)


@router.delete("/workouts/{workout_id}/sets/{client_key}")
def delete_set(workout_id: int, client_key: str, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Gone already is fine: a retried delete must not fail."""
    key = _checked_key(client_key)
    w = _own_workout(db, user, workout_id)
    s = db.scalar(select(WorkoutSet).where(WorkoutSet.client_key == key))
    if s is not None and any(s.workout_exercise_id == we.id for we in w.exercises):
        db.delete(s)
        db.commit()
    return {"ok": True}


class FinishIn(BaseModel):
    kcal: float | None = Field(None, gt=0, le=5000)
    minutes: int | None = Field(None, ge=1, le=MAX_MINUTES)


@router.post("/workouts/{workout_id}/finish")
def finish_workout(workout_id: int, body: FinishIn | None = None, user: User = Depends(auth.current_user),
                   db: Session = Depends(get_db)):
    """Exercises with no sets (and not skipped) go; a workout with no sets at all is deleted.
    Finishing a finished workout just answers with it."""
    body = body or FinishIn()
    w = _own_workout(db, user, workout_id)
    if not w.in_progress:
        return _full(db, w)
    for we in [we for we in w.exercises if not we.sets and not we.skipped]:
        w.exercises.remove(we)
    sets = [s for we in w.exercises for s in we.sets]
    if not sets:
        db.delete(w)
        db.commit()
        return {"deleted": True}
    now = utcnow()
    last = max((s.finished_at or s.created_at for s in sets), default=None)
    end = last if last is not None and now - last > IDLE_END else now
    start = w.started_at or end
    w.in_progress, w.finished_at = False, end
    w.minutes = body.minutes or min(MAX_MINUTES, max(1, round((end - start).total_seconds() / 60)))
    if body.kcal is not None:
        w.kcal = round(body.kcal)
    km = [s.distance_km for s in sets if s.distance_km]
    if km and w.distance_km is None:
        w.distance_km = round(sum(km), 2)
    # The same workout already came from a watch or a coach card: one record, its kcal and pulse here.
    tr.absorb_external(db, w)
    db.commit()
    return _full(db, w)


# ---------- «Записать подход»: one set now, no workout started ----------

QUICK_RECENT_DAYS = 30
QUICK_RECENT = 6


class QuickSetIn(BaseModel):
    exercise_id: int
    weight_kg: float | None = Field(None, ge=0, le=1000)
    reps: int | None = Field(None, ge=0, le=1000)
    seconds: int | None = Field(None, ge=0, le=86400)
    distance_km: float | None = Field(None, ge=0, le=1000)
    at: datetime | None = None  # when it was done: a write queued offline is sent later

    @field_validator("at")
    @classmethod
    def _utc(cls, v):
        return SetIn._utc(v)


def _quick_workout(db: Session, user: User, day: date) -> Workout | None:
    return db.scalar(select(Workout).where(Workout.user_id == user.id, Workout.day == day, Workout.source == tr.QUICK)
                     .order_by(Workout.id).limit(1))


def _quick_set_dict(s: WorkoutSet) -> dict:
    return {"client_key": s.client_key, "weight_kg": s.weight_kg, "reps": s.reps, "seconds": s.seconds,
            "distance_km": s.distance_km, "at": _utc_iso(s.finished_at)}


@router.get("/quick-sets")
def quick_today(user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """Today's logged sets per exercise, and the exercises logged so lately (latest first) with the
    last set's values: the one-tap buttons."""
    today = diary.today(user)
    w = _quick_workout(db, user, today)
    rows = db.scalars(
        select(WorkoutSet).join(WorkoutExercise, WorkoutExercise.id == WorkoutSet.workout_exercise_id)
        .join(Workout, Workout.id == WorkoutExercise.workout_id)
        .where(Workout.user_id == user.id, Workout.source == tr.QUICK,
               Workout.day >= today - timedelta(days=QUICK_RECENT_DAYS - 1))
        .order_by(WorkoutSet.finished_at.desc(), WorkoutSet.id.desc())).all()
    recent: dict[int, dict] = {}
    for s in rows:
        e = s.workout_exercise.exercise
        if e.id not in recent and len(recent) < QUICK_RECENT:
            recent[e.id] = {"exercise": _exercise_dict(e), "last": _quick_set_dict(s)}
    return {"day": today.isoformat(), "workout_id": w.id if w else None,
            "exercises": [{"exercise": _exercise_dict(we.exercise), "sets": [_quick_set_dict(s) for s in we.sets]}
                          for we in (w.exercises if w else []) if we.sets],
            "recent": list(recent.values())}


@router.put("/quick-sets/{client_key}")
def put_quick_set(client_key: str, body: QuickSetIn, user: User = Depends(auth.current_user),
                  db: Session = Depends(get_db)):
    """One set into the day's QUICK workout, made the first time. The key is the client's, so a
    retried request (the offline queue) answers with the set already there."""
    key = _checked_key(client_key)
    if not any(v for v in (body.reps, body.seconds, body.distance_km)):
        raise HTTPException(status_code=400, detail="Укажи повторы, время или дистанцию")
    e = _exercise(db, user, body.exercise_id)
    now = utcnow()
    at = min(body.at, now) if body.at is not None else now
    day = diary.local_day(at, user.timezone)
    hhmm = at.replace(tzinfo=UTC).astimezone(ZoneInfo(user.timezone)).strftime("%H:%M")
    for attempt in range(2):
        s = db.scalar(select(WorkoutSet).where(WorkoutSet.client_key == key))
        if s is not None:
            if _set_owner(db, s) != user.id:
                raise HTTPException(status_code=404, detail="Подход не найден")
            return {**_quick_set_dict(s), "exercise_id": s.workout_exercise.exercise_id}
        w = _quick_workout(db, user, day)
        if w is None:
            w = Workout(user_id=user.id, day=day, started=hhmm, kind=tr.QUICK_KIND, minutes=0, in_progress=False,
                        source=tr.QUICK, started_at=at, finished_at=at)
            db.add(w)
        we = next((x for x in w.exercises if x.exercise_id == e.id), None)
        if we is None:
            if len(w.exercises) >= MAX_EXERCISES:
                raise HTTPException(status_code=400, detail=f"Не больше {MAX_EXERCISES} упражнений за день")
            we = _add_exercise(w, e, {}, max((x.position for x in w.exercises), default=-1) + 1)
        we.sets.append(s := WorkoutSet(client_key=key, set_no=len(we.sets) + 1, finished_at=at, weight_kg=body.weight_kg,
                                       reps=body.reps, seconds=body.seconds, distance_km=body.distance_km))
        if at < (w.started_at or at):
            w.started_at, w.started = at, hhmm
        w.finished_at = max(w.finished_at or at, at)
        try:
            db.commit()
            break
        except IntegrityError:  # a parallel retry with the same key got there first
            db.rollback()
            if attempt:
                raise
    return {**_quick_set_dict(s), "exercise_id": e.id}


@router.delete("/quick-sets/{client_key}")
def delete_quick_set(client_key: str, user: User = Depends(auth.current_user), db: Session = Depends(get_db)):
    """The set goes, its exercise with it when it was the last, and the day's record when nothing is
    left. Gone already is fine: a retried delete must not fail."""
    key = _checked_key(client_key)
    s = db.scalar(select(WorkoutSet).where(WorkoutSet.client_key == key))
    if s is None or _set_owner(db, s) != user.id:
        return {"ok": True}
    we = s.workout_exercise
    w = we.workout
    if w.source != tr.QUICK:
        raise HTTPException(status_code=404, detail="Подход не найден")
    we.sets.remove(s)
    for i, x in enumerate(we.sets, 1):
        x.set_no = i
    if not we.sets:
        w.exercises.remove(we)
    if not w.exercises:
        db.delete(w)
    db.commit()
    return {"ok": True}
