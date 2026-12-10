"""Training programs: the weight for next time, the next day, and how they read in words.

The pure functions (suggest, next_day, progress, target_text, exercise_line, set_text) take plain
objects or dicts, so they are tested without a database. The rest load and write programs and
coach-planned workouts for the training router and the coach's cards (app.routers.api).

The weight goes up by code, not by the model: when every working set of last time reached the top
of the rep range, the next one gets one step more. It never goes down by itself: that is a talk with the coach.
"""

from datetime import date, datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import exists, func, or_, select
from sqlalchemy.orm import Session, selectinload

from app import diary, exercise_catalog
from app.models import (Exercise, Measurement, Program, ProgramDay, ProgramExercise, User, Workout, WorkoutExercise, WorkoutSet,
                        utcnow)

# The weight step per equipment; 0 (anything else) = no automatic increase.
STEP = {"штанга": 2.5, "тренажёр": 2.5, "гантели": 2.0}
# Sets logged one by one through the day («Записать подход», no workout started): one finished workout
# per day with this source. Its sets count for the exercise's history, records and muscles, but it is
# no workout of its own: not counted in the weeks or the streak, never glued to a watch's record, and
# not what a program's next weight or «Повторить» goes by.
QUICK = "quick"
QUICK_KIND = "Подходы за день"
DEFAULT_REST_S = 90


def _get(o, key, default=None):
    return o.get(key, default) if isinstance(o, dict) else getattr(o, key, default)


def norm(s: str) -> str:
    return " ".join(s.split()).casefold().replace("ё", "е")


def _num(x) -> str:
    return f"{round(x, 2):g}".replace(".", ",")  # 62.5 -> "62,5", 60.0 -> "60"


# ---------- pure ----------

def suggest(pe, last_sets, equipment: str, measure: str | None = None) -> dict:
    """The weight for the next time of a program exercise.

    pe: sets, reps_max, weight_kg (the starting weight) and measure (or pe.exercise.measure);
    last_sets: this exercise's sets (weight_kg, reps) from the last finished workout that had any.
    """
    measure = measure or _get(pe, "measure") or _get(_get(pe, "exercise"), "measure")
    if measure != "weight_reps":
        return {"weight_kg": None, "reason": None}
    done = [s for s in last_sets or [] if (_get(s, "reps") or 0) > 0 and (_get(s, "weight_kg") or 0) > 0]
    if not done:
        return {"weight_kg": _get(pe, "weight_kg"), "reason": "start"}
    last_w = max(_get(s, "weight_kg") for s in done)
    work = [s for s in done if _get(s, "weight_kg") == last_w]
    sets, top = _get(pe, "sets") or 1, _get(pe, "reps_max")
    step = STEP.get(equipment, 0)
    if top and step > 0 and len(work) >= sets and all(_get(s, "reps") >= top for s in work[:sets]):
        return {"weight_kg": round(last_w + step, 2), "reason": "up", "step": step}
    return {"weight_kg": last_w, "reason": "same"}


def next_day(program, last_program_day_id: int | None):
    """The day after the last one done (round the circle); none done, or not of this program: the first."""
    days = sorted(_get(program, "days") or [], key=lambda d: (_get(d, "position") or 0, _get(d, "id") or 0))
    if not days:
        return None
    i = next((j for j, d in enumerate(days) if _get(d, "id") == last_program_day_id), None)
    return days[0] if i is None else days[(i + 1) % len(days)]


def progress(target_weight_kg, previous_sets) -> dict | None:
    """{"step", "from"} when the target is above last time's working weight, else None."""
    weights = [_get(s, "weight_kg") for s in previous_sets or [] if (_get(s, "reps") or 0) > 0 and (_get(s, "weight_kg") or 0) > 0]
    if not target_weight_kg or not weights or target_weight_kg <= max(weights) + 1e-9:
        return None
    return {"step": round(target_weight_kg - max(weights), 2), "from": max(weights)}


def _mmss(seconds: int) -> str:
    return f"{seconds // 60}:{seconds % 60:02d}"


def target_text(measure: str, sets, reps_min=None, reps_max=None, weight_kg=None, seconds=None, distance_km=None) -> str:
    """«3×8–12 · 60 кг», «3×0:45», «40 мин · 12 км»."""
    if measure == "distance":
        parts = [f"{round(seconds / 60)} мин" if seconds else None, f"{_num(distance_km)} км" if distance_km else None]
        return " · ".join(p for p in parts if p)
    if measure == "time":
        return f"{sets}×{_mmss(seconds)}" if seconds else f"{sets} подх."
    lo, hi = reps_min or reps_max, reps_max or reps_min
    reps = (f"{lo}–{hi}" if lo != hi else f"{lo}") if lo else ""
    count = f"{sets}×{reps}" if reps else f"{sets} подх."
    return f"{count} · {_num(weight_kg)} кг" if measure == "weight_reps" and weight_kg else count


def exercise_line(name: str, measure: str, sets, reps_min=None, reps_max=None, weight_kg=None, seconds=None,
                  distance_km=None) -> str:
    """«Жим штанги лёжа — 3×8–12 · 60 кг»."""
    t = target_text(measure, sets, reps_min, reps_max, weight_kg, seconds, distance_km)
    return f"{name} — {t}" if t else name


def set_text(measure: str, s) -> str:
    """One done set: «60×8», «12», «0:45», «30 мин · 5 км»."""
    w, reps, sec, km = (_get(s, k) for k in ("weight_kg", "reps", "seconds", "distance_km"))
    if measure == "weight_reps":
        return f"{_num(w)}×{reps if reps is not None else '–'}" if w else f"{reps if reps is not None else '–'}"
    if measure == "reps":
        return f"{reps if reps is not None else '–'}"
    if measure == "time":
        return _mmss(sec or 0)
    parts = [f"{round(sec / 60)} мин" if sec else None, f"{_num(km)} км" if km else None]
    return " · ".join(p for p in parts if p) or "–"


# ---------- what the coach proposes (payloads of save_program / plan_workout) ----------

def _clean(v, limit: int):
    return " ".join(v.split())[:limit] if isinstance(v, str) else v


class TargetsIn(BaseModel):
    """An exercise's targets in a program or a planned workout, from the coach or the editor.
    The coach's tool is strict, so «not applicable» comes as 0 or ""; stored as None."""

    sets: int = Field(ge=1, le=10)
    reps_min: int | None = Field(None, ge=0, le=100)
    reps_max: int | None = Field(None, ge=0, le=100)
    weight_kg: float | None = Field(None, ge=0, le=500)
    seconds: int | None = Field(None, ge=0, le=7200)
    distance_km: float | None = Field(None, ge=0, le=200)
    rest_s: int | None = Field(None, ge=0, le=600)
    note: str = ""

    @field_validator("note", mode="before")
    @classmethod
    def _note(cls, v):
        return _clean(v, 200) if v is not None else ""

    @model_validator(mode="after")
    def _tidy(self):
        for k in ("reps_min", "reps_max", "weight_kg", "seconds", "distance_km", "rest_s"):
            if not getattr(self, k):
                setattr(self, k, None)
        if self.weight_kg is not None:
            self.weight_kg = round(self.weight_kg, 2)
        if self.distance_km is not None:
            self.distance_km = round(self.distance_km, 2)
        lo, hi = self.reps_min, self.reps_max
        if lo is not None and hi is not None and lo > hi:
            lo, hi = hi, lo
        self.reps_min, self.reps_max = lo if lo is not None else hi, hi if hi is not None else lo
        return self


class PlanExerciseIn(TargetsIn):
    """One exercise as the coach sends it: by name, matched (or created) only when the card is accepted."""

    name: str = Field(min_length=1, max_length=80)
    muscle: Literal[exercise_catalog.MUSCLES]
    equipment: Literal[exercise_catalog.EQUIPMENT]
    measure: Literal[exercise_catalog.MEASURES]

    @field_validator("name", mode="before")
    @classmethod
    def _name(cls, v):
        return _clean(v, 80)


class EditExerciseIn(TargetsIn):
    """One exercise as the editor sends it: an exercise the user sees, by id."""

    exercise_id: int


class _DayIn(BaseModel):
    name: str = Field("", max_length=60)

    @field_validator("name", mode="before")
    @classmethod
    def _name(cls, v):
        return _clean(v, 60) if v is not None else ""


class PlanDayIn(_DayIn):
    exercises: list[PlanExerciseIn] = Field(min_length=1, max_length=15)


class EditDayIn(_DayIn):
    id: int | None = None  # a day of the program being edited; none: a new day
    exercises: list[EditExerciseIn] = Field(min_length=1, max_length=15)


class _ProgramIn(BaseModel):
    """Name, goal and the days' default names; the subclass says what a day is."""

    name: str = Field(min_length=1, max_length=60)
    goal: str = ""

    @field_validator("name", mode="before")
    @classmethod
    def _name(cls, v):
        return _clean(v, 60)

    @field_validator("goal", mode="before")
    @classmethod
    def _goal(cls, v):
        return _clean(v, 300) if v is not None else ""

    @model_validator(mode="after")
    def _day_names(self):
        for i, d in enumerate(self.days, 1):
            d.name = d.name or f"День {i}"
        return self


class ProgramIn(_ProgramIn):
    days: list[PlanDayIn] = Field(min_length=1, max_length=7)
    edit: bool = False  # the coach's word that this is the current program changed, not another one


class ProgramEditIn(_ProgramIn):
    days: list[EditDayIn] = Field(min_length=1, max_length=7)

    @field_validator("days")
    @classmethod
    def _distinct_ids(cls, v):
        ids = [d.id for d in v if d.id is not None]
        if len(ids) != len(set(ids)):
            raise ValueError("a day is sent twice")
        return v


class PlannedWorkoutIn(BaseModel):
    kind: str = Field("", max_length=40)
    exercises: list[PlanExerciseIn] = Field(min_length=1, max_length=15)

    @field_validator("kind", mode="before")
    @classmethod
    def _kind(cls, v):
        return _clean(v, 40)


def item_line(i: dict) -> str:
    return exercise_line(i["name"], i["measure"], i["sets"], i["reps_min"], i["reps_max"], i["weight_kg"],
                         i["seconds"], i["distance_km"])


def program_summary(p: dict) -> dict:
    return {"name": p["name"], "goal": p["goal"], "edit": bool(p.get("edit")),
            "days": [{"name": d["name"], "exercises": [item_line(i) for i in d["exercises"]]} for d in p["days"]]}


def plan_summary(p: dict) -> dict:
    return {"kind": p["kind"], "exercises": [item_line(i) for i in p["exercises"]]}


# ---------- the database ----------

def visible(user_id: int):
    return or_(Exercise.user_id.is_(None), Exercise.user_id == user_id)


def resolve_exercise(db: Session, user: User, item: dict, known: dict[str, Exercise]) -> Exercise:
    """By name (case, spaces and ё aside) among the built-in and own ones, built-in first;
    none: a new own exercise with what the coach said. `known`: norm(name) -> exercise, filled as it goes."""
    if not known:
        for e in sorted(db.scalars(select(Exercise).where(visible(user.id))), key=lambda e: e.user_id is None):
            known[norm(e.name)] = e  # built-in last, so it wins
    key = norm(item["name"])
    if key not in known:
        e = Exercise(user_id=user.id, name=item["name"], muscle=item["muscle"], equipment=item["equipment"],
                     measure=item["measure"])
        db.add(e)
        known[key] = e
    return known[key]


def last_sets(db: Session, user_id: int, exercise_id: int) -> list[WorkoutSet]:
    """This exercise's sets in the user's last finished workout that had any."""
    we = db.scalar(
        select(WorkoutExercise).join(Workout, Workout.id == WorkoutExercise.workout_id)
        .where(Workout.user_id == user_id, Workout.in_progress.is_(False), Workout.source != QUICK,
               WorkoutExercise.exercise_id == exercise_id, exists().where(WorkoutSet.workout_exercise_id == WorkoutExercise.id))
        .order_by(Workout.id.desc(), WorkoutExercise.id.desc()).limit(1)
    )
    return list(we.sets) if we is not None else []


def suggestion(db: Session, user_id: int, pe: ProgramExercise) -> dict:
    return suggest(pe, last_sets(db, user_id, pe.exercise_id), pe.exercise.equipment, pe.exercise.measure)


def active_program(db: Session, user_id: int) -> Program | None:
    return db.scalar(select(Program).where(Program.user_id == user_id, Program.active.is_(True))
                     .options(selectinload(Program.days).selectinload(ProgramDay.exercises).selectinload(ProgramExercise.exercise))
                     .order_by(Program.id.desc()).limit(1))


def archive_active(db: Session, user_id: int) -> None:
    for p in db.scalars(select(Program).where(Program.user_id == user_id, Program.active.is_(True))):
        p.active, p.archived_at = False, utcnow()


def last_program_day_id(db: Session, user_id: int, program: Program) -> int | None:
    """The day of the user's latest workout (finished or going on) among this program's days."""
    ids = [d.id for d in program.days]
    return db.scalar(select(Workout.program_day_id).where(Workout.user_id == user_id, Workout.program_day_id.in_(ids))
                     .order_by(Workout.id.desc()).limit(1)) if ids else None


def last_done(db: Session, user_id: int, program: Program) -> dict:
    """day id -> the date of its last finished workout."""
    ids = [d.id for d in program.days]
    return dict(db.execute(select(Workout.program_day_id, func.max(Workout.day))
                           .where(Workout.user_id == user_id, Workout.program_day_id.in_(ids), Workout.in_progress.is_(False))
                           .group_by(Workout.program_day_id)).all()) if ids else {}


def _program_exercise(e: Exercise, position: int, item: dict) -> ProgramExercise:
    return ProgramExercise(
        exercise=e, position=position, sets=item["sets"], reps_min=item["reps_min"], reps_max=item["reps_max"],
        weight_kg=item["weight_kg"] if e.measure == "weight_reps" else None, seconds=item["seconds"],
        distance_km=item["distance_km"], rest_s=item["rest_s"] if item["rest_s"] is not None else DEFAULT_REST_S,
        note=item["note"] or None)


def edits_active(db: Session, user_id: int, payload: dict) -> bool:
    """Whether a save_program card changes the active program rather than starting another one:
    the coach says so, or it has the same name."""
    p = active_program(db, user_id)
    return p is not None and (bool(payload.get("edit")) or norm(payload["name"]) == norm(p.name))


def _matched_days(old: list, names: list[str]) -> list:
    """For each new day, the old day it continues, or None: by name, each old day once; when the
    number of days is the same, a renamed day continues the one in its place."""
    left = list(old)
    out = []
    for name in names:
        day = next((d for d in left if norm(d.name) == norm(name)), None)
        if day is not None:
            left.remove(day)
        out.append(day)
    if len(old) == len(names):
        for i, day in enumerate(out):
            if day is None and old[i] in left:
                out[i] = old[i]
                left.remove(old[i])
    return out


def create_program(db: Session, user: User, payload: dict) -> Program:
    """The accepted save_program card. An edit (see edits_active) changes the active program in place:
    its days keep their ids, so «был тогда-то» and the next day survive; the days not sent go.
    Otherwise the active program is archived and this one becomes active. No commit."""
    known: dict[str, Exercise] = {}
    if edits_active(db, user.id, payload):
        p = active_program(db, user.id)
        days = _matched_days(list(p.days), [d["name"] for d in payload["days"]])
        for day in [d for d in p.days if d not in days]:
            p.days.remove(day)  # a workout done on it stays, with no day (ON DELETE SET NULL)
        p.name, p.goal = payload["name"], payload["goal"]
        for i, (d, day) in enumerate(zip(payload["days"], days)):
            if day is None:
                day = ProgramDay()
                p.days.append(day)
            day.name, day.position = d["name"], i
            day.exercises.clear()
            day.exercises.extend(_program_exercise(resolve_exercise(db, user, item, known), j, item)
                                 for j, item in enumerate(d["exercises"]))
        return p
    archive_active(db, user.id)
    p = Program(user_id=user.id, name=payload["name"], goal=payload["goal"], active=True)
    for i, d in enumerate(payload["days"]):
        day = ProgramDay(position=i, name=d["name"])
        for j, item in enumerate(d["exercises"]):
            day.exercises.append(_program_exercise(resolve_exercise(db, user, item, known), j, item))
        p.days.append(day)
    db.add(p)
    return p


class ProgramEditError(ValueError):
    """The editor sent a day or an exercise the user may not use."""


def save_edited_program(db: Session, user: User, program: Program | None, payload: ProgramEditIn) -> Program:
    """The manual editor. None: a new program, active only if none is. Else edited in place: days are
    matched by id and keep it (so last_done and the next day survive), the ones not sent go, the ones
    without an id are added; a day's exercises are made anew in order. No commit."""
    ids = {x.exercise_id for d in payload.days for x in d.exercises}
    found = {e.id: e for e in db.scalars(select(Exercise).where(Exercise.id.in_(ids), visible(user.id)))}
    if ids - found.keys():
        raise ProgramEditError("Упражнение не найдено")
    by_id = {d.id: d for d in program.days} if program is not None else {}
    if any(d.id is not None and d.id not in by_id for d in payload.days):
        raise ProgramEditError("Такого дня нет в этой программе")
    if program is None:
        program = Program(user_id=user.id, name=payload.name, goal=payload.goal,
                          active=active_program(db, user.id) is None)
        db.add(program)
    sent = {d.id for d in payload.days if d.id is not None}
    for day in [d for d in program.days if d.id not in sent]:
        program.days.remove(day)  # a workout done on it keeps going, with no day (ON DELETE SET NULL)
    program.name, program.goal = payload.name, payload.goal
    for i, d in enumerate(payload.days):
        day = by_id.get(d.id) if d.id is not None else None
        if day is None:
            day = ProgramDay()
            program.days.append(day)
        day.name, day.position = d.name, i
        day.exercises.clear()
        day.exercises.extend(_program_exercise(found[x.exercise_id], j, x.model_dump()) for j, x in enumerate(d.exercises))
    return program


def library(programs) -> list:
    """What the program library shows, the active one first, then the rest newest first. The coach
    makes a new program on every change and archives the old one, so old versions pile up under one
    name: of the archived ones (hidden too) only the newest per name counts, and it is shown when it
    is not hidden and not named like the active program. One never archived was made by hand and
    never replaced: it is shown whatever its name."""
    by_new = sorted(programs, key=lambda p: (_get(p, "created_at"), _get(p, "id")), reverse=True)
    active = next((p for p in by_new if _get(p, "active")), None)
    seen = {norm(_get(active, "name"))} if active is not None else set()
    rest = []
    for p in by_new:
        if _get(p, "active"):
            continue
        if _get(p, "archived_at") is not None:
            key = norm(_get(p, "name"))
            if key in seen:
                continue
            seen.add(key)
        if not _get(p, "hidden"):
            rest.append(p)
    return ([active] if active is not None else []) + rest


def listed_programs(db: Session, user_id: int) -> list[Program]:
    return library(db.scalars(select(Program).where(Program.user_id == user_id)
                              .options(selectinload(Program.days).selectinload(ProgramDay.exercises))).all())


def activate_program(db: Session, user_id: int, p: Program) -> None:
    """The one active program: the one active now is archived. No commit."""
    archive_active(db, user_id)
    p.active, p.archived_at, p.hidden = True, None, False


def hide_program(p: Program) -> None:
    """Deleted from the library: hidden, not deleted, since workouts point at its days. No commit."""
    if p.active:
        p.active, p.archived_at = False, utcnow()
    p.hidden = True


def current_workout(db: Session, user_id: int) -> Workout | None:
    return db.scalar(select(Workout).where(Workout.user_id == user_id, Workout.in_progress.is_(True))
                     .order_by(Workout.id).limit(1))


def new_workout(user: User, kind: str, source: str, program_day_id: int | None = None) -> Workout:
    """A workout starting now, in progress; the caller adds exercises and commits."""
    return Workout(user_id=user.id, day=diary.today(user), started=datetime.now(ZoneInfo(user.timezone)).strftime("%H:%M"),
                   kind=kind, minutes=0, in_progress=True, source=source, started_at=utcnow(), program_day_id=program_day_id)


def add_target(w: Workout, e: Exercise, position: int, *, sets, reps_min, reps_max, weight_kg, seconds, distance_km,
               rest_s, note) -> None:
    w.exercises.append(WorkoutExercise(
        exercise=e, position=position, target_sets=sets, reps_min=reps_min, reps_max=reps_max,
        target_weight_kg=weight_kg if e.measure == "weight_reps" else None, target_seconds=seconds,
        target_distance_km=distance_km, rest_s=rest_s if rest_s is not None else DEFAULT_REST_S, note=note or None))


def workout_from_day(db: Session, user: User, day: ProgramDay) -> Workout:
    """A program day started: its exercises in order, the weight as suggested for today. Not added, no commit."""
    w = new_workout(user, day.name[:40], "manual", day.id)
    for i, pe in enumerate(day.exercises):
        add_target(w, pe.exercise, i, sets=pe.sets, reps_min=pe.reps_min, reps_max=pe.reps_max,
                   weight_kg=suggestion(db, user.id, pe)["weight_kg"], seconds=pe.seconds,
                   distance_km=pe.distance_km, rest_s=pe.rest_s, note=pe.note)
    return w


def workout_from_plan(db: Session, user: User, payload: dict) -> Workout:
    """The accepted plan_workout card. A weight the coach left at 0 comes from last time, if there was one.
    Added to the session, no commit."""
    known: dict[str, Exercise] = {}
    w = new_workout(user, payload["kind"] or "Тренировка", "coach")
    for i, item in enumerate(payload["exercises"]):
        e = resolve_exercise(db, user, item, known)
        weight = item["weight_kg"]
        if weight is None and e.measure == "weight_reps" and e.id is not None:
            weight = suggest({"sets": item["sets"], "reps_max": item["reps_max"], "weight_kg": None},
                             last_sets(db, user.id, e.id), e.equipment, e.measure)["weight_kg"]
        add_target(w, e, i, sets=item["sets"], reps_min=item["reps_min"], reps_max=item["reps_max"], weight_kg=weight,
                   seconds=item["seconds"], distance_km=item["distance_km"], rest_s=item["rest_s"], note=item["note"])
    db.add(w)
    return w


def program_dict(db: Session, user_id: int, p: Program) -> dict:
    nxt = next_day(p, last_program_day_id(db, user_id, p))
    done = last_done(db, user_id, p)
    return {
        "id": p.id, "name": p.name, "goal": p.goal, "created_at": p.created_at.isoformat(), "active": p.active,
        "next_day_id": nxt.id if nxt else None,
        "days": [{"id": d.id, "name": d.name, "position": d.position,
                  "last_done": done[d.id].isoformat() if d.id in done else None,
                  "exercises": [{"id": pe.id, "exercise": _exercise_dict(pe.exercise), "position": pe.position,
                                 "sets": pe.sets, "reps_min": pe.reps_min, "reps_max": pe.reps_max,
                                 "weight_kg": pe.weight_kg, "seconds": pe.seconds, "distance_km": pe.distance_km,
                                 "rest_s": pe.rest_s, "note": pe.note, "suggested": suggestion(db, user_id, pe)}
                                for pe in d.exercises]}
                 for d in p.days],
    }


def _exercise_dict(e: Exercise) -> dict:
    return {"id": e.id, "name": e.name, "muscle": e.muscle, "equipment": e.equipment, "measure": e.measure,
            "own": e.user_id is not None}


# ---------- for the coach ----------

RECENT_DAYS = 42
RECENT_LIMIT = 8


def coach_program(db: Session, user: User) -> dict | None:
    p = active_program(db, user.id)
    if p is None:
        return None
    nxt = next_day(p, last_program_day_id(db, user.id, p))
    done = last_done(db, user.id, p)
    return {
        "name": p.name, "goal": p.goal, "started": diary.local_day(p.created_at, user.timezone).isoformat(),
        "next_day": nxt.name if nxt else None,
        "days": [{"name": d.name, "last_done": done[d.id].isoformat() if d.id in done else None,
                  "exercises": [exercise_line(pe.exercise.name, pe.exercise.measure, pe.sets, pe.reps_min, pe.reps_max,
                                              pe.weight_kg, pe.seconds, pe.distance_km) + f" · отдых {pe.rest_s} с"
                                for pe in d.exercises]}
                 for d in p.days],
    }


REST_MIN_S, REST_MAX_S = 5, 1800


def avg_rest_s(sets) -> int | None:
    """The mean rest of an exercise: each set's start minus the previous set's end, where both taps
    are there and the gap is 5 s – 30 min (a forgotten tap or a break is not rest)."""
    gaps = []
    for prev, cur in zip(sets, sets[1:]):
        a, b = _get(prev, "finished_at"), _get(cur, "started_at")
        if a is not None and b is not None and REST_MIN_S <= (b - a).total_seconds() <= REST_MAX_S:
            gaps.append((b - a).total_seconds())
    return round(sum(gaps) / len(gaps)) if gaps else None


def _we_target(we) -> str | None:
    if not any(_get(we, k) for k in ("target_sets", "reps_min", "reps_max", "target_weight_kg", "target_seconds",
                                      "target_distance_km")):
        return None
    return target_text(we.exercise.measure, we.target_sets or 1, we.reps_min, we.reps_max, we.target_weight_kg,
                       we.target_seconds, we.target_distance_km) or None


def _compact(d: dict) -> dict:
    return {k: v for k, v in d.items() if v is not None}


def finished_workouts(db: Session, user_id: int, limit: int, first: date | None = None, last: date | None = None,
                      with_exercises: bool = False, quick: bool = True) -> list[Workout]:
    """Finished workouts, newest first, with their exercises and sets loaded. with_exercises: only those
    with an exercise (a watch-only record has none). quick: with the days' logged sets (QUICK)."""
    q = select(Workout).where(Workout.user_id == user_id, Workout.in_progress.is_(False))
    if not quick:
        q = q.where(Workout.source != QUICK)
    if first is not None:
        q = q.where(Workout.day >= first)
    if last is not None:
        q = q.where(Workout.day <= last)
    if with_exercises:
        q = q.where(exists().where(WorkoutExercise.workout_id == Workout.id))
    return list(db.scalars(
        q.options(selectinload(Workout.exercises).selectinload(WorkoutExercise.sets),
                  selectinload(Workout.exercises).selectinload(WorkoutExercise.exercise))
        .order_by(Workout.day.desc(), Workout.id.desc()).limit(limit)))


def coach_recent_workouts(db: Session, user: User) -> list[dict]:
    """The last finished workouts with sets, newest first: what to compare a workout with and what to review."""
    first = diary.today(user) - timedelta(days=RECENT_DAYS - 1)
    rows = finished_workouts(db, user.id, RECENT_LIMIT, first=first, with_exercises=True)
    day_names = dict(db.execute(select(ProgramDay.id, ProgramDay.name)
                                .where(ProgramDay.id.in_({w.program_day_id for w in rows if w.program_day_id}))).all())
    return [{"date": w.day.isoformat(), "time": w.started, "kind": w.kind, "minutes": w.minutes,
             **_compact({"kcal": w.kcal, "avg_hr": w.avg_hr}),
             "program_day": day_names.get(w.program_day_id),
             "exercises": [_compact({"name": we.exercise.name,
                                     "sets": ", ".join(set_text(we.exercise.measure, s) for s in we.sets),
                                     "target": _we_target(we), "avg_rest_s": avg_rest_s(we.sets),
                                     "skipped": True if we.skipped else None})
                           for we in w.exercises if we.sets or we.skipped]}
            for w in rows]


def coach_current_workout(db: Session, user: User) -> dict | None:
    """The workout going on now: what is planned and the sets done so far."""
    w = current_workout(db, user.id)
    if w is None:
        return None
    day = db.get(ProgramDay, w.program_day_id) if w.program_day_id else None
    return {"kind": w.kind, "started": w.started, "program_day": day.name if day else None,
            "exercises": [_compact({"name": we.exercise.name, "target": _we_target(we),
                                    "sets_done": ", ".join(set_text(we.exercise.measure, s) for s in we.sets) or None,
                                    "skipped": True if we.skipped else None})
                          for we in w.exercises]}


def coach_progress(db: Session, user: User) -> list[dict]:
    """The exercises done at least twice in 90 days: the first and the last session's value
    (training_summary; for weights, the estimated one-rep maximum)."""
    return [{"name": e["name"], "sessions": e["sessions"], "first": e["first"], "last": e["last"], "unit": e["unit"],
             "last_date": e["last_date"]} for e in training_summary(db, user)["exercises"]]


# ---------- progress: one exercise over time, and the weeks ----------

HISTORY_SESSIONS = 40
SUMMARY_WEEKS = 8
SUMMARY_DAYS = 90
SUMMARY_EXERCISES = 12
UNIT = {"weight_reps": "кг", "reps": "повт.", "time": "с", "distance": "мин"}


def e1rm(weight, reps) -> float | None:
    """Epley's one-rep max, for 1–12 reps; rounded to 0.5 kg."""
    if not weight or not reps or not 1 <= reps <= 12:
        return None
    return round(weight * (1 + reps / 30) * 2) / 2


def session_stats(measure: str, sets) -> dict:
    """One exercise in one workout, by its measure; keys with nothing to say are left out."""
    sets = list(sets)
    reps = [_get(s, "reps") for s in sets if _get(s, "reps")]
    out: dict = {"sets": ", ".join(set_text(measure, s) for s in sets)}
    if measure == "weight_reps":
        weighted = [s for s in sets if (_get(s, "weight_kg") or 0) > 0 and (_get(s, "reps") or 0) > 0]
        if weighted:
            best = max(_get(s, "weight_kg") for s in weighted)
            out["best_weight_kg"] = best
            out["best_reps"] = max(_get(s, "reps") for s in weighted if _get(s, "weight_kg") == best)
        elif reps:
            out["best_reps"] = max(reps)
        one = [x for x in (e1rm(_get(s, "weight_kg"), _get(s, "reps")) for s in sets) if x is not None]
        out["e1rm"] = max(one) if one else None
        out["volume_kg"] = round(sum((_get(s, "weight_kg") or 0) * (_get(s, "reps") or 0) for s in sets), 1)
        out["total_reps"] = sum(reps)
    elif measure == "reps":
        out["best_reps"] = max(reps) if reps else None
        out["total_reps"] = sum(reps)
    elif measure == "time":
        secs = [_get(s, "seconds") for s in sets if _get(s, "seconds")]
        out["max_seconds"] = max(secs) if secs else None
    else:
        secs = sum(_get(s, "seconds") or 0 for s in sets)
        km = sum(_get(s, "distance_km") or 0 for s in sets)
        out["minutes"] = round(secs / 60, 1) if secs else None
        out["distance_km"] = round(km, 2) if km else None
    return _compact(out)


def session_value(measure: str, stats: dict) -> float | None:
    """The one number a session is compared by: e1RM, best reps, the longest hold, minutes of cardio."""
    return stats.get({"weight_reps": "e1rm", "reps": "best_reps", "time": "max_seconds", "distance": "minutes"}[measure])


def _sessions(db: Session, user_id: int, exercise_ids=None, since: date | None = None) -> list[tuple]:
    """(workout, exercise, sets) per finished workout and exercise, oldest first; an exercise done twice
    in one workout is one session."""
    q = (select(WorkoutExercise).join(Workout, Workout.id == WorkoutExercise.workout_id)
         .where(Workout.user_id == user_id, Workout.in_progress.is_(False),
                exists().where(WorkoutSet.workout_exercise_id == WorkoutExercise.id))
         .options(selectinload(WorkoutExercise.sets), selectinload(WorkoutExercise.exercise),
                  selectinload(WorkoutExercise.workout))
         .order_by(Workout.day, Workout.id, WorkoutExercise.position, WorkoutExercise.id))
    if exercise_ids is not None:
        q = q.where(WorkoutExercise.exercise_id.in_(exercise_ids))
    if since is not None:
        q = q.where(Workout.day >= since)
    out: dict[tuple, tuple] = {}
    for we in db.scalars(q):
        key = (we.workout_id, we.exercise_id)
        if key in out:
            out[key][2].extend(we.sets)
        else:
            out[key] = (we.workout, we.exercise, list(we.sets))
    return list(out.values())


def exercise_history(db: Session, user: User, e: Exercise) -> list[dict]:
    rows = _sessions(db, user.id, [e.id])[-HISTORY_SESSIONS:]
    return [{"date": w.day.isoformat(), "workout_id": w.id, **session_stats(e.measure, sets)} for w, _, sets in rows]


def records(measure: str, sessions) -> dict:
    """Personal records over (date, sets) per finished workout. A record goes to the earliest date it was
    reached: later sessions only take it by beating it. Keys with nothing to say are left out."""
    sessions = sorted(sessions, key=lambda x: x[0])
    out: dict = {"sessions": len(sessions), "last_date": sessions[-1][0].isoformat() if sessions else None}
    best: dict[str, tuple] = {}  # key -> (comparable, payload)

    def offer(key: str, rank, payload: dict) -> None:
        if rank is not None and (key not in best or rank > best[key][0]):
            best[key] = (rank, payload)

    for day, sets in sessions:
        d = day.isoformat()
        sets = list(sets)
        if measure == "weight_reps":
            for s in sets:
                w, r = _get(s, "weight_kg") or 0, _get(s, "reps") or 0
                if w > 0 and r > 0:
                    offer("best_weight", (w, r), {"weight_kg": w, "reps": r, "date": d})
                one = e1rm(w, r)
                offer("best_e1rm", one, {"value": one, "date": d})
                if r > 0 and not w:  # a bodyweight set logged here: reps say something when no weight does
                    offer("best_reps", r, {"reps": r, "date": d})
            vol = round(sum((_get(s, "weight_kg") or 0) * (_get(s, "reps") or 0) for s in sets), 1)
            offer("best_volume", vol or None, {"kg": vol, "date": d})
        elif measure == "reps":
            reps = [_get(s, "reps") for s in sets if _get(s, "reps")]
            offer("best_reps", max(reps, default=None), {"reps": max(reps, default=0), "date": d})
            offer("best_total_reps", sum(reps) or None, {"reps": sum(reps), "date": d})
        elif measure == "time":
            secs = [_get(s, "seconds") for s in sets if _get(s, "seconds")]
            offer("best_seconds", max(secs, default=None), {"seconds": max(secs, default=0), "date": d})
        else:
            km = round(sum(_get(s, "distance_km") or 0 for s in sets), 2)
            mins = round(sum(_get(s, "seconds") or 0 for s in sets) / 60, 1)
            offer("best_distance", km or None, {"km": km, "date": d})
            offer("best_minutes", mins or None, {"minutes": mins, "date": d})
    if "best_weight" in best:
        best.pop("best_reps", None)
    return _compact({**out, **{k: v[1] for k, v in best.items()}})


def exercise_records(db: Session, user: User, e: Exercise) -> dict:
    """records() over every finished session of the exercise, not only the last HISTORY_SESSIONS."""
    return records(e.measure, [(w.day, sets) for w, _, sets in _sessions(db, user.id, [e.id])])


def week_start(d: date) -> date:
    return d - timedelta(days=d.weekday())


def training_summary(db: Session, user: User) -> dict:
    today = diary.today(user)
    first_week = week_start(today) - timedelta(weeks=SUMMARY_WEEKS - 1)
    weeks = {first_week + timedelta(weeks=i): {"workouts": 0, "minutes": 0, "sets": 0} for i in range(SUMMARY_WEEKS)}
    for w in db.scalars(select(Workout).where(Workout.user_id == user.id, Workout.in_progress.is_(False),
                                              Workout.day >= first_week, Workout.day <= today)
                        .options(selectinload(Workout.exercises).selectinload(WorkoutExercise.sets))):
        row = weeks[week_start(w.day)]
        if w.source != QUICK:
            row["workouts"] += 1
            row["minutes"] += w.minutes or 0
        row["sets"] += sum(len(we.sets) for we in w.exercises)
    by_ex: dict[int, list] = {}
    for w, e, sets in _sessions(db, user.id, since=today - timedelta(days=SUMMARY_DAYS - 1)):
        by_ex.setdefault(e.id, []).append((w, e, sets))
    exercises = []
    for rows in by_ex.values():
        if len(rows) < 2:
            continue
        e = rows[0][1]
        values = [v for v in (session_value(e.measure, session_stats(e.measure, sets)) for _, _, sets in rows) if v is not None]
        exercises.append({"id": e.id, "name": e.name, "measure": e.measure, "sessions": len(rows),
                          "last_date": rows[-1][0].day.isoformat(), "first": values[0] if values else None,
                          "last": values[-1] if values else None, "unit": UNIT[e.measure]})
    exercises.sort(key=lambda x: x["last_date"], reverse=True)  # then by sessions, the latest first among equals
    exercises.sort(key=lambda x: x["sessions"], reverse=True)
    return {"weeks": [{"start": d.isoformat(), **v} for d, v in weeks.items()], "exercises": exercises[:SUMMARY_EXERCISES]}


# ---------- the «Статистика» sub-tab: weeks, days, muscles, fresh records, totals ----------

STATS_WEEKS = 12
MUSCLE_DAYS = 28
RECORD_DAYS = 30
STATS_RECORDS = 10
STATS_DAYS = 365  # how far back the sub-tab reads: its totals, streak and records are of the last year
# What a fresh record is judged by, per measure: (kind, session_stats key), the first one the exercise has.
RECORD_KINDS = {"weight_reps": (("e1rm", "e1rm"), ("weight", "best_weight_kg"), ("reps", "best_reps")),
                "reps": (("reps", "best_reps"),), "time": (("seconds", "max_seconds"),),
                "distance": (("distance_km", "distance_km"), ("minutes", "minutes"))}


def _volume(sets) -> float:
    return sum((_get(s, "weight_kg") or 0) * (_get(s, "reps") or 0) for s in sets)


def streak_weeks(weeks_done, this_week: date) -> int:
    """Weeks in a row with a workout, back from this one; from the last one while this one has none yet."""
    done = set(weeks_done)
    w = this_week if this_week in done else this_week - timedelta(weeks=1)
    n = 0
    while w in done:
        n, w = n + 1, w - timedelta(weeks=1)
    return n


def fresh_record(measure: str, sessions, since: date) -> dict | None:
    """The latest session on or after since whose main number beat every earlier session's; the first
    session of an exercise is no record. sessions: (date, sets), any order."""
    seq = [(day, session_stats(measure, sets)) for day, sets in sorted(sessions, key=lambda x: x[0])]
    kind, key = next(((k, f) for k, f in RECORD_KINDS[measure] if any(f in s for _, s in seq)), (None, None))
    best = out = None
    for day, s in seq:
        v = s.get(key) if key else None
        if v is None:
            continue
        if best is not None and v > best and day >= since:
            out = {"kind": kind, "value": v, **({"reps": s.get("best_reps")} if kind == "weight" else {}),
                   "date": day.isoformat(), "previous": best}
        best = v if best is None else max(best, v)
    return out


def muscle_sets(today: date, rows) -> list[dict]:
    """Sets per muscle group in the last MUSCLE_DAYS and the MUSCLE_DAYS before; rows: (date, muscle, sets)."""
    cur = today - timedelta(days=MUSCLE_DAYS - 1)
    prev = cur - timedelta(days=MUSCLE_DAYS)
    out = {m: [0, 0] for m in exercise_catalog.MUSCLES}
    for day, muscle, n in rows:
        if prev <= day <= today and muscle in out:
            out[muscle][0 if day >= cur else 1] += n
    return [{"muscle": m, "sets": a, "prev_sets": b} for m, (a, b) in out.items() if a or b]


def training_stats(today: date, workouts, sessions) -> dict:
    """workouts: (date, minutes) per finished workout, sets or not; sessions: (date, exercise, sets) per
    finished workout and exercise, oldest first (as _sessions gives them)."""
    first = week_start(today) - timedelta(weeks=STATS_WEEKS - 1)
    weeks = {first + timedelta(weeks=i): {"workouts": 0, "minutes": 0, "sets": 0, "volume_kg": 0.0} for i in range(STATS_WEEKS)}
    days: dict[date, dict] = {}
    for day, minutes in workouts:
        if first <= day <= today:
            weeks[week_start(day)]["workouts"] += 1
            weeks[week_start(day)]["minutes"] += minutes or 0
            d = days.setdefault(day, {"workouts": 0, "minutes": 0})
            d["workouts"] += 1
            d["minutes"] += minutes or 0
    by_ex: dict[int, list] = {}
    for day, e, sets in sessions:
        if first <= day <= today:
            weeks[week_start(day)]["sets"] += len(sets)
            weeks[week_start(day)]["volume_kg"] += _volume(sets)
        by_ex.setdefault(_get(e, "id"), []).append((day, e, sets))
    since = today - timedelta(days=RECORD_DAYS - 1)
    fresh = []
    for rows in by_ex.values():
        e = rows[0][1]
        if rows[-1][0] < since:
            continue
        r = fresh_record(_get(e, "measure"), [(day, sets) for day, _, sets in rows], since)
        if r:
            fresh.append({"exercise": {"id": _get(e, "id"), "name": _get(e, "name"), "measure": _get(e, "measure")}, **r})
    fresh.sort(key=lambda x: x["date"], reverse=True)
    return {
        "today": today.isoformat(),  # the profile's day: the screen marks it, whatever the phone's clock says
        "weeks": [{"start": d.isoformat(), **v, "volume_kg": round(v["volume_kg"], 1)} for d, v in weeks.items()],
        "calendar": [{"date": d.isoformat(), **v} for d, v in sorted(days.items())],
        "muscles": muscle_sets(today, [(day, _get(e, "muscle"), len(sets)) for day, e, sets in sessions]),
        "records": fresh[:STATS_RECORDS],
        "totals": {"workouts": len(workouts), "minutes": sum(m or 0 for _, m in workouts),
                   "volume_kg": round(sum(_volume(sets) for _, _, sets in sessions), 1),
                   "streak_weeks": streak_weeks({week_start(d) for d, _ in workouts if d <= today}, week_start(today))},
    }


def stats(db: Session, user: User) -> dict:
    """training_stats over the last STATS_DAYS, so the request stays the same size as the history grows.
    A record is the best of that year; an exercise's card (exercise_records) still counts all of it."""
    today = diary.today(user)
    since = today - timedelta(days=STATS_DAYS - 1)
    workouts = db.execute(select(Workout.day, Workout.minutes)
                          .where(Workout.user_id == user.id, Workout.in_progress.is_(False), Workout.source != QUICK,
                                 Workout.day >= since)).all()
    return training_stats(today, [tuple(r) for r in workouts],
                          [(w.day, e, sets) for w, e, sets in _sessions(db, user.id, since=since)])


# ---------- body measurements ----------

MEASUREMENTS = {"waist": "Талия", "chest": "Грудь", "hips": "Бёдра", "biceps": "Бицепс", "thigh": "Бедро", "neck": "Шея"}
MEASUREMENT_POINTS = 60


def measurements_dict(db: Session, user_id: int) -> dict:
    rows = db.scalars(select(Measurement).where(Measurement.user_id == user_id).order_by(Measurement.day)).all()
    pt = lambda m: {"date": m.day.isoformat(), "cm": m.cm}  # noqa: E731
    kinds = []
    for kind, label in MEASUREMENTS.items():
        mine = [m for m in rows if m.kind == kind]
        kinds.append({"kind": kind, "label": label, "last": pt(mine[-1]) if mine else None,
                      "previous": pt(mine[-2]) if len(mine) > 1 else None, "first": pt(mine[0]) if mine else None,
                      "points": [pt(m) for m in mine[-MEASUREMENT_POINTS:]]})
    return {"kinds": kinds}


def coach_measurements(db: Session, user_id: int) -> dict | None:
    """kind -> the last value and its change to the measurement nearest a month before it (20–45 days)."""
    rows = db.scalars(select(Measurement).where(Measurement.user_id == user_id).order_by(Measurement.day)).all()
    out = {}
    for kind in MEASUREMENTS:
        mine = [m for m in rows if m.kind == kind]
        if not mine:
            continue
        last = mine[-1]
        back = [m for m in mine if 20 <= (last.day - m.day).days <= 45]
        ref = min(back, key=lambda m: abs((last.day - m.day).days - 30)) if back else None
        out[kind] = _compact({"last_cm": last.cm, "last_date": last.day.isoformat(),
                              "change_cm_30d": round(last.cm - ref.cm, 1) if ref else None})
    return out or None


# ---------- a workout from a watch or a coach card, glued to the one done on the screen ----------

SLACK_MIN = 10  # each side's interval is widened by this much: 20 minutes of tolerance in all


def ext_key(started: str | None, minutes, kind: str) -> str:
    return (started if started else f"{norm(kind)}:{minutes}")[:40]


def _hhmm(s: str | None) -> int | None:
    try:
        h, m = s.split(":")
        return int(h) * 60 + int(m)
    except (AttributeError, ValueError):
        return None


def overlaps(a_started, a_minutes, b_started, b_minutes) -> bool:
    a, b = _hhmm(a_started), _hhmm(b_started)
    return (a is not None and b is not None
            and a - SLACK_MIN <= b + (b_minutes or 0) + SLACK_MIN and b - SLACK_MIN <= a + (a_minutes or 0) + SLACK_MIN)


def pick_match(started, minutes, candidates, alone_ok: bool = True):
    """The candidate (with .started, .minutes) the outside record is the same workout as, or None.
    Both with a time: the intervals meet (with the slack), the nearest start wins. A time missing on
    either side: only when this is the one candidate of the day (and alone_ok)."""
    timed = []
    for c in candidates:
        if started and c.started:
            if overlaps(started, minutes, c.started, c.minutes):
                timed.append((abs(_hhmm(started) - _hhmm(c.started)), c))
        elif len(candidates) == 1 and alone_ok:
            return c
    return min(timed, key=lambda t: t[0])[1] if timed else None


def _has_sets():
    return exists().where(WorkoutExercise.workout_id == Workout.id,
                          exists().where(WorkoutSet.workout_exercise_id == WorkoutExercise.id))


def _fill(w: Workout, kcal, distance_km, avg_hr, overwrite: bool) -> None:
    for k, v in (("kcal", kcal), ("distance_km", distance_km), ("avg_hr", avg_hr)):
        if v is not None and (overwrite or getattr(w, k) is None):
            setattr(w, k, v)


def merge_external_outcome(db: Session, user: User, *, day: date, started: str | None, minutes: int, kind: str,
                           kcal=None, distance_km=None, avg_hr=None, source: str) -> tuple[Workout, str]:
    """merge_external with what happened: "updated" (a resend), "merged" (into a workout done on
    the screen) or "created". No commit."""
    key = ext_key(started, minutes, kind)
    same = (select(Workout).where(Workout.user_id == user.id, Workout.day == day, Workout.ext_key == key)
            .order_by(Workout.id).limit(1))
    if source == "coach":  # two coach cards with the same time stay two records
        same = same.where(_has_sets())
    if (w := db.scalar(same)) is not None:
        # A record that is all from outside follows its source; one done on the screen keeps what
        # was typed into it and only takes what it lacks.
        own = w.source == source and not any(we.sets for we in w.exercises)
        _fill(w, kcal, distance_km, avg_hr, overwrite=own)
        if own:
            w.minutes, w.kind = minutes, kind
        return w, "updated"
    candidates = db.scalars(select(Workout).where(Workout.user_id == user.id, Workout.day == day,
                                                  Workout.in_progress.is_(False), Workout.ext_key.is_(None),
                                                  Workout.source != QUICK, _has_sets())
                            .order_by(Workout.id)).all()
    # Without a time the only workout of the day is taken for the same one, unless the record has
    # kilometres and that workout has none: a run typed to the coach is not the evening's gym session.
    alone_ok = distance_km is None or (len(candidates) == 1 and candidates[0].distance_km is not None)
    if (w := pick_match(started, minutes, candidates, alone_ok)) is not None:
        _fill(w, kcal, distance_km, avg_hr, overwrite=False)
        w.ext_key = key
        return w, "merged"
    w = Workout(user_id=user.id, source=source, day=day, started=started, kind=kind, minutes=minutes, kcal=kcal,
                distance_km=distance_km, avg_hr=avg_hr, ext_key=key)
    db.add(w)
    return w, "created"


def merge_external(db: Session, user: User, *, day: date, started: str | None, minutes: int, kind: str,
                   kcal=None, distance_km=None, avg_hr=None, source: str) -> tuple[Workout, bool]:
    """A workout from outside (a watch, a coach card): a resend updates its record, one done on the
    screen at the same time takes its kcal, pulse and km, else a new record. (workout, created)."""
    w, outcome = merge_external_outcome(db, user, day=day, started=started, minutes=minutes, kind=kind, kcal=kcal,
                                        distance_km=distance_km, avg_hr=avg_hr, source=source)
    return w, outcome == "created"


def absorb_external(db: Session, w: Workout) -> Workout | None:
    """The other way round, when a workout with sets is finished: an outside one (no sets) of the same
    day and time gives it its kcal, pulse and km and goes. At most one. No commit."""
    others = db.scalars(select(Workout).where(Workout.user_id == w.user_id, Workout.day == w.day, Workout.id != w.id,
                                              Workout.in_progress.is_(False), Workout.source != QUICK)
                        .order_by(Workout.id)).all()
    with_sets = [o for o in others if any(we.sets for we in o.exercises)]
    outside = [o for o in others if o not in with_sets]
    ext = None
    for o in sorted(outside, key=lambda o: abs((_hhmm(o.started) or 0) - (_hhmm(w.started) or 0))):
        if w.started and o.started:
            if overlaps(w.started, w.minutes, o.started, o.minutes):
                ext = o
                break
        elif len(outside) == 1 and not with_sets and (o.distance_km is None or w.distance_km is not None):
            ext = o  # no time to go by: the day's only other record, unless it has km and this one none
    if ext is None:
        return None
    _fill(w, ext.kcal, ext.distance_km, ext.avg_hr, overwrite=False)
    w.ext_key = ext.ext_key or ext_key(ext.started, ext.minutes, ext.kind)
    db.delete(ext)
    return ext
