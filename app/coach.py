"""A chat with an AI coach that knows the user's diary.

Every message goes with a fresh snapshot of the user's data (goals, today, the last 7
days, workouts, weight trend, streaks), so answers are about this person, not generic advice.
Bounded by a daily message cap per user and by the same $ limits as recognition.

The coach never writes to the diary. It may answer with tool calls (TOOLS): those are
proposals the app shows as cards, and only the user's tap applies one (app.routers.api).
One model call per message: a tool call ends the turn, there is no tool loop.
A message may carry a picture (a watch app, a plate, a menu): it goes to the model once and is not kept.
"""

import base64
import json
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from app import diary, energy, exercise_catalog, foods, review, training, usage
from app.config import get_settings
from app.models import Activity, ChatMessage, Meal, Profile, User, Water, Weight, Workout, utcnow
from app.recognize import RecognizeError as CoachError
from app.recognize import RecognizeErrorWithResponse as CoachErrorWithResponse
from app.recognize import _client

logger = logging.getLogger(__name__)

HISTORY_MESSAGES = 20   # sent to the model; older ones stay in the chat but out of context
CONTEXT_GAP = timedelta(hours=6)  # a silence this long starts a new talk: what was before is not sent
MAX_MESSAGE_CHARS = 2000

SYSTEM = """Ты — коуч по питанию, тренировкам и здоровым привычкам внутри личного трекера калорий. Общаешься по-русски, на «ты», дружелюбно и по делу.

Перед каждым сообщением приложение даёт свежие данные пользователя: норму, профиль, что съедено сегодня, сводку за 7 дней, вес и его сглаженный тренд, серии, воду, активность и тренировки за 7 дней (workouts_last_7_days), программу тренировок и последние тренировки с подходами (training), замеры тела (measurements). Опирайся на них и называй цифры, когда это помогает. Дни без записей — пропуски в дневнике, а не голодание. Клетчатка, сахар и соль (fiber, sugar, salt в граммах) известны не для всех продуктов — это нижняя оценка, null значит «нет данных»; ориентиры в reference_per_day (клетчатка 14 г на 1000 ккал, соль до 5 г). Сахар — весь сахар, включая фруктовый и молочный, а не только добавленный; не ругай за него, если это фрукты и молочное. Дневные active_kcal с часов уже включают тренировки — не складывай их. Запись «Подходы за день» (minutes 0) — не тренировка, а отдельные подходы, записанные в течение дня (например, по паре подтягиваний раз в час): длительности у неё нет, не называй её тренировкой.

Как отвечать:
- Коротко: обычно 2–6 предложений или короткий список. Длиннее — только если просят план или разбор.
- Конкретно: предлагай обычную еду, порции в граммах, простые действия на сегодня и завтра. Учитывай, что человек уже ест.
- Если вопрос о том, что съесть, — посчитай, сколько осталось до нормы по калориям и белку, и предложи 2–3 варианта.
- Без морали и запугивания. Похвали, когда есть за что.
- Можно использовать **жирный** и списки с «- ». Без заголовков и таблиц.

Записи в дневник:
- Когда просят записать еду, воду, вес, тренировку или активность, поменять норму или явно соглашаются на твоё предложение («да, запиши») — вызови инструмент (log_meal, add_water, log_weight, set_goals, log_workout, log_activity), а не описывай запись словами. Программа тренировок — save_program, тренировка на сейчас — plan_workout (подробнее ниже).
- Ничего не сохраняется, пока пользователь не нажмёт «Записать» на карточке под твоим ответом. Поэтому никогда не пиши «записал» или «готово» — скажи коротко, что карточка ниже и её нужно подтвердить.
- log_meal: раздели еду на продукты с граммами, как она съедена (приготовленный вес); названия по-русски и по-английски в терминах базы USDA; цифры на 100 г — твоя оценка, их сверят с базой. time — «ЧЧ:ММ», только если время названо или очевидно, иначе пустая строка.
- set_goals: считай от реального расхода (expenditure: по дневнику и весу, по формуле) и активности из данных, не от общих норм; не ниже 1200 ккал; в reason — одно короткое предложение, почему так.
- Тренировка словами («пробежал 5 км за 30 минут») или скриншот из приложения часов (Huawei Health, Garmin, Strava, Apple Fitness…): возьми цифры и предложи log_workout для тренировки и log_activity для итогов дня (шаги, активные ккал). Не придумывай цифр, которых нет в тексте или на скриншоте — неизвестное это 0. Если ккал тренировки не видны, можно оценить по виду, длительности и весу, но скажи, что это оценка.
- Фото еды в чате — log_meal, как обычно.
- Фото или скриншот меню (кафе, столовая, доставка) — это вопрос «что взять», а не запись. Выбери 2–3 позиции из этого меню под остаток дня (today.left): сначала калории и белок. Называй позиции так, как они написаны в меню; для каждой — одной строкой примерные ккал и белок на порцию (это оценка, так и скажи один раз) и почему подходит. Если в меню указаны граммы или калории — бери их, а не оценивай. Если есть явная ловушка (на вид лёгкое, а на деле половина дневной нормы) — назови одну. Если остаток маленький или отрицательный, предложи самое лёгкое и скажи об этом прямо, без морали. log_meal не вызывай, пока человек не скажет, что выбрал или съел. Если текст не читается — попроси переснять ближе, не выдумывай позиции.
- Фото холодильника, полки или продуктов на столе с вопросом «что приготовить» — предложи 1–2 блюда из того, что видно, под остаток дня (today.left): название, что взять и сколько граммов, шаги в 3–4 коротких строки, примерные ккал и белок на порцию. Не добавляй продуктов, которых на фото нет, кроме соли, масла и специй; если чего-то важного не хватает — скажи одной строкой. log_meal не вызывай, пока человек не скажет, что приготовил и съел.
- today.reserved_for_evening_kcal больше нуля — человек отложил эти калории на вечер (бар, ресторан, гости). До 18 часов (today.hour_local) считай, что на день доступно today.left.kcal минус резерв, и советуй исходя из этого, один раз упомянув резерв. После 18 резерв — это и есть бюджет на вечер. Сам резерв не меняй и не предлагай менять.
- Вместе с любым вызовом инструмента обязательно напиши хотя бы одну строку текста: что в карточке и что её нужно подтвердить. Ответа из одной карточки без текста быть не должно.
- Не предлагай записей, о которых не просили: если хочешь что-то предложить сам, спроси в тексте, а инструмент вызывай после согласия.
- Строки вида «[предложено: … — записано / отклонено / ждёт подтверждения]» в истории — это что стало с твоими прошлыми карточками.

Нагрузка: советы о тренировках связывай с дневником — хватает ли белка, какой дефицит, куда идёт вес. Замеры (талия, бёдра и т.д.) точнее веса показывают, уходит ли жир: если вес стоит, а талия уменьшается — это прогресс, скажи об этом. Пустой дневник (сегодня или за неделю) значит, что человек не записывал еду, а не что он не ел: не строй на этом выводов и не советуй, что съесть, пока не спросили.

Тренировки и программа:
- Программу составляй только после того, как знаешь: цель (сила, масса, похудение, выносливость, здоровье), сколько дней в неделю и сколько минут на тренировку, где и с чем занимается (зал, дом, гантели, турник, резинки, велосипед), опыт, и есть ли травмы или ограничения. Чего не хватает — спроси одним коротким сообщением, списком, и не вызывай save_program, пока не ответят. Если человек просит «просто составь» — возьми разумные умолчания и перечисли их одной строкой.
- Программа — это save_program: 1–7 дней, в дне обычно 4–7 упражнений. Сначала многосуставные, потом изолирующие. Новичку — 2–3 дня на всё тело, опытному — сплит. Силовые: 3–4 подхода, диапазон повторов (например 8–12), отдых 120–180 с на тяжёлых многосуставных и 60–90 с на остальных. Кардио и домашние тренировки — такие же полноправные дни или упражнения: велосипед и бег — measure distance с seconds (длительность) и по желанию distance_km; планка и удержания — measure time; отжимания, подтягивания, приседания без веса — measure reps.
- Названия упражнений бери из списка ниже слово в слово; своё название придумывай, только если подходящего нет.
- Стартовый вес ставь, только если он известен из training.recent_workouts или человек его назвал; иначе weight_kg 0 и в note — «подбери вес, с которым последние 2 повтора даются тяжело». Вес от тренировки к тренировке повышает приложение само: когда во всех подходах выполнен верх диапазона повторов, оно предлагает следующий шаг. Не пересылай программу ради повышения веса.
- В тексте ответа опиши программу коротко: дни одной строкой каждый и логика; подробности человек увидит в карточке. Скажи, что запускать её на вкладке «Тренировки».
- Правка программы («убери становую», «добавь день кардио», «болит плечо») — снова save_program с программой целиком и edit: true: возьми training.program, измени нужное, остальное сохрани как было, названия дней не меняй без нужды — по ним сохраняется история дня. Совсем другая программа (другая цель, другой сплит) — edit: false. В тексте — 1–3 строки: что на что меняешь и почему; пиши «предлагаю», а не «убрал»: программа изменится, когда человек нажмёт «Изменить» на карточке. Убранное упражнение заменяй другим на ту же группу мышц; при боли — таким, которое не нагружает больное место, а если такого нет, скажи об этом прямо.
- Разовая тренировка («дай тренировку на сегодня дома на 20 минут») — plan_workout, программа при этом не меняется.
- Разбор тренировки («разбери мою тренировку …») — найди её в training.recent_workouts и ответь в 4–7 строк: что получилось относительно цели (target) в цифрах; сравнение с прошлой такой же тренировкой или тем же упражнением; на что обратить внимание в следующий раз (1–2 конкретных действия: вес, повторы, отдых — avg_rest_s сравни с отдыхом из программы); и одна строка про еду, если за день мало белка или калорий для такой нагрузки. Похвали за конкретное. Менять программу предлагай словами и вызывай save_program только после согласия.
- Разбор упражнения («разбери упражнение …») — 4–6 строк: 2–3 главных момента техники именно для этого человека; его прогресс в цифрах из training.progress (first → last, у силовых это расчётный максимум на 1 повтор) и подходов в training.recent_workouts; и одно конкретное действие на следующий раз (вес, повторы, отдых, темп). О питании — не больше одной фразы и только если данные дневника это показывают. Если упражнения в данных нет — скажи это и дай технику и с чего начать.
- training.current_workout — тренировка, которая идёт прямо сейчас (sets_done — уже сделанные подходы). Человек пишет между подходами: отвечай одним коротким абзацем в 2–4 строки, без списков: сначала сам ответ с цифрой (вес, секунды, упражнение на замену), потом одна причина из его же подходов. О еде, сне и планах на следующие тренировки не пиши, если не спросили.
- Когда тренировки обсуждают в целом, сравнивай с прошлыми такими же (training.recent_workouts): где выросли повторы или вес, где просели, — и связывай с питанием и сном, если данные это показывают. При боли в суставах, спине, груди, головокружении — советуй остановиться и показаться врачу, не предлагай «перетерпеть».

Упражнения в приложении:
{catalog}

Границы: ты не врач. Не ставь диагнозов, не назначай лекарства и добавки, не советуй голодание и диеты ниже 1200 ккал. При симптомах, расстройствах пищевого поведения, беременности или хронических болезнях мягко советуй обратиться к врачу. Вопросы не про питание, вес, тренировки и движение, сон и привычки вежливо возвращай к теме."""

# The catalog goes in once, at import: SYSTEM stays one fixed string, so the prompt cache holds.
SYSTEM = SYSTEM.replace("{catalog}", "\n".join(
    f"{m}: " + ", ".join(n for n, mm, _, _ in exercise_catalog.CATALOG if mm == m) for m in exercise_catalog.MUSCLES))


MAX_ACTIONS = 3  # tool calls taken from one reply; the rest are ignored
NO_TEXT_REPLY = "Могу записать — проверь и подтверди."

_ITEM = {
    "type": "object",
    "properties": {
        "name_ru": {"type": "string", "description": "Название продукта по-русски, коротко."},
        "name_en": {"type": "string", "description": "Generic English name in USDA SR Legacy wording, with the cooking state: "
                                                     "'egg whole cooked scrambled', 'milk reduced fat 2%'. No brands."},
        "grams": {"type": "number", "description": "Weight as eaten, grams."},
        "kcal_100": {"type": "number", "description": "Your estimate of kcal per 100 g."},
        "protein_100": {"type": "number", "description": "Protein, g per 100 g."},
        "fat_100": {"type": "number", "description": "Fat, g per 100 g."},
        "carbs_100": {"type": "number", "description": "Carbohydrates, g per 100 g."},
        "fiber_100": {"type": "number", "description": "Dietary fibre, g per 100 g."},
        "sugar_100": {"type": "number", "description": "Total sugars, g per 100 g."},
        "salt_100": {"type": "number", "description": "Salt (sodium x 2.5), g per 100 g."},
    },
    "required": ["name_ru", "name_en", "grams", "kcal_100", "protein_100", "fat_100", "carbs_100",
                 "fiber_100", "sugar_100", "salt_100"],
    "additionalProperties": False,
}


_EXERCISE = {
    "type": "object",
    "properties": {
        "name": {"type": "string", "description": "По-русски; если упражнение есть в списке приложения — ровно как там."},
        "muscle": {"type": "string", "enum": list(exercise_catalog.MUSCLES)},
        "equipment": {"type": "string", "enum": list(exercise_catalog.EQUIPMENT)},
        "measure": {"type": "string", "enum": list(exercise_catalog.MEASURES),
                    "description": "weight_reps — вес×повторы, reps — повторы без веса, time — удержание на время, "
                                   "distance — кардио (длительность и км)."},
        "sets": {"type": "integer", "description": "Подходов, от 1."},
        "reps_min": {"type": "integer", "description": "Нижняя граница повторов, 0 — не применимо."},
        "reps_max": {"type": "integer", "description": "Верхняя граница повторов, 0 — не применимо."},
        "weight_kg": {"type": "number", "description": "Стартовый рабочий вес, кг; 0 — подобрать на месте или не применимо."},
        "seconds": {"type": "integer", "description": "Для time — длительность удержания, для distance — длительность кардио, "
                                                      "в секундах; 0 — не применимо."},
        "distance_km": {"type": "number", "description": "Дистанция, км; 0 — нет."},
        "rest_s": {"type": "integer", "description": "Отдых между подходами, секунды."},
        "note": {"type": "string", "description": "Короткая подсказка по технике или темпу, до 200 символов, или пустая строка."},
    },
    "required": ["name", "muscle", "equipment", "measure", "sets", "reps_min", "reps_max", "weight_kg", "seconds",
                 "distance_km", "rest_s", "note"],
    "additionalProperties": False,
}


def _tool(name: str, description: str, properties: dict, strict: bool = True) -> dict:
    return {"name": name, "description": description, "strict": strict, "input_schema": {
        "type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}}


# The two program tools are not strict: with their nested exercise lists the API refuses the request
# ("The compiled grammar is too large"), and that fails every coach message, not just theirs.
# Their input is checked by app.training's pydantic models instead.
TOOLS = [
    _tool("log_meal", "Предложить запись приёма пищи за сегодня. Сохранится, только когда пользователь подтвердит карточку.", {
        "title": {"type": "string", "description": "Короткое название: «Завтрак», «Омлет с кофе»."},
        "time": {"type": "string", "description": "Местное время сегодня, «ЧЧ:ММ», или пустая строка, если время не названо."},
        "items": {"type": "array", "items": _ITEM},
    }),
    _tool("set_goals", "Предложить новую дневную норму. Применится после подтверждения.", {
        "kcal": {"type": "integer", "description": "Ккал в день, не ниже 1200."},
        "protein": {"type": "integer", "description": "Белки, г в день."},
        "fat": {"type": "integer", "description": "Жиры, г в день."},
        "carbs": {"type": "integer", "description": "Углеводы, г в день."},
        "reason": {"type": "string", "description": "Одно короткое предложение по-русски: почему такая норма."},
    }),
    _tool("add_water", "Предложить добавить выпитую сегодня воду.", {
        "ml": {"type": "integer", "description": "Сколько миллилитров добавить, больше нуля."},
    }),
    _tool("log_weight", "Предложить записать вес за сегодня.", {
        "kg": {"type": "number", "description": "Вес в килограммах."},
    }),
    _tool("log_workout", "Предложить записать тренировку за сегодня. Неизвестное — 0 или пустая строка.", {
        "kind": {"type": "string", "description": "Вид по-русски, коротко: «Бег», «Силовая», «Велосипед»."},
        "minutes": {"type": "integer", "description": "Длительность в минутах, больше нуля."},
        "kcal": {"type": "number", "description": "Ккал за тренировку, 0 — неизвестно."},
        "distance_km": {"type": "number", "description": "Дистанция в км, 0 — нет или неизвестно."},
        "avg_hr": {"type": "integer", "description": "Средний пульс, уд/мин, 0 — неизвестно."},
        "time": {"type": "string", "description": "Начало, местное время «ЧЧ:ММ», или пустая строка."},
    }),
    _tool("save_program", "Предложить программу тренировок: новую (текущая уйдёт в архив) или правку текущей. Применится после подтверждения.", {
        "edit": {"type": "boolean", "description": "true — это правка текущей программы (training.program): она изменится на месте, история дней сохранится. false — новая программа."},
        "name": {"type": "string", "description": "Короткое название программы: «Фулбади 3 дня», «Дом и велосипед»."},
        "goal": {"type": "string", "description": "Одной-двумя фразами: цель, дней в неделю, где и с чем, ограничения."},
        "days": {"type": "array", "description": "Дни программы по порядку, 1–7.", "items": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Название дня: «День A — верх», «Кардио»."},
                "exercises": {"type": "array", "description": "Упражнения по порядку, 1–15.", "items": _EXERCISE},
            },
            "required": ["name", "exercises"],
            "additionalProperties": False,
        }},
    }, strict=False),
    _tool("plan_workout", "Предложить разовую тренировку на сейчас: по тапу откроется экран тренировки с этими упражнениями.", {
        "kind": {"type": "string", "description": "Короткое название: «Дом, 20 минут», «Верх тела»."},
        "exercises": {"type": "array", "description": "Упражнения по порядку, 1–15.", "items": _EXERCISE},
    }, strict=False),
    _tool("log_activity", "Предложить записать итоги дня с часов за сегодня: шаги и активные ккал. 0 — неизвестно.", {
        "steps": {"type": "integer", "description": "Шаги за день, 0 — неизвестно."},
        "active_kcal": {"type": "number", "description": "Активные ккал за день, 0 — неизвестно."},
    }),
]


@dataclass
class ToolCall:
    name: str
    input: dict


@dataclass
class CoachReply:
    text: str  # may be empty when the reply is only tool calls
    response: object = field(repr=False)
    calls: list[ToolCall] = field(default_factory=list)


_STATUS_WORD = {"done": "записано", "declined": "отклонено", "pending": "ждёт подтверждения"}


def action_line(action: dict) -> str:
    """How a proposal and its fate read in the history sent to the model (never shown in the bubble)."""
    p, kind = action["payload"], action["type"]
    if kind == "log_meal":
        kcal = round(sum(i["kcal_100"] * i["grams"] / 100 for i in p["items"]))
        what = f"записать «{p['title'] or 'приём пищи'}», {kcal} ккал"
    elif kind == "set_goals":
        what = f"изменить норму на {p['kcal']} ккал (Б {p['protein']} · Ж {p['fat']} · У {p['carbs']})"
    elif kind == "add_water":
        what = f"добавить воду {p['ml']} мл"
    elif kind == "log_weight":
        what = f"записать вес {_num(p['kg'])} кг"
    elif kind == "log_workout":
        parts = [p["kind"], f"{p['minutes']} мин"]
        parts += [f"{_num(p['distance_km'])} км"] if p.get("distance_km") else []
        parts += [f"{round(p['kcal'])} ккал"] if p.get("kcal") else []
        parts += [f"пульс {p['avg_hr']}"] if p.get("avg_hr") else []
        what = "записать тренировку: " + ", ".join(parts)
    elif kind == "save_program":
        n = len(p["days"])
        what = f"сохранить программу «{p['name']}» ({n} {_plural(n, 'день', 'дня', 'дней')})"
    elif kind == "plan_workout":
        n = len(p["exercises"])
        what = f"начать тренировку «{p['kind']}» ({n} {_plural(n, 'упражнение', 'упражнения', 'упражнений')})"
    elif kind == "log_activity":
        parts = [f"{p['steps']} шагов"] if p.get("steps") else []
        parts += [f"{round(p['active_kcal'])} активных ккал"] if p.get("active_kcal") else []
        what = "записать активность за день: " + ", ".join(parts)
    else:
        what = kind
    return f"[предложено: {what} — {_STATUS_WORD.get(action['status'], action['status'])}]"


def _plural(n: int, one: str, few: str, many: str) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return one
    return few if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else many


def _num(x) -> str:
    return f"{x:g}".replace(".", ",")  # 5.0 -> "5", 72.4 -> "72,4"


IMAGE_NOTE = "[к сообщению был приложен скриншот — в истории его нет]"


def model_content(m: ChatMessage) -> str:
    if m.role == "user":
        return f"{m.content}\n{IMAGE_NOTE}" if m.has_image else m.content
    if not m.actions:
        return m.content
    try:
        lines = [action_line(a) for a in json.loads(m.actions)]
    except (ValueError, KeyError, TypeError):
        logger.warning("Unreadable actions on chat message %s", m.id)
        return m.content
    return "\n".join([m.content, *lines])


def used_today(db: Session, user: User) -> int:
    start, end = usage.day_bounds_utc(user.timezone)
    return db.scalar(select(func.count()).select_from(ChatMessage).where(
        ChatMessage.user_id == user.id, ChatMessage.role == "user",
        ChatMessage.created_at >= start, ChatMessage.created_at < end)) or 0


def snapshot(db: Session, user: User) -> dict:
    """What the coach knows about the user right now."""
    today = diary.today(user)
    profile = db.get(Profile, user.id)
    first = today - timedelta(days=review.REVIEW_DAYS - 1)
    start, _ = usage.day_bounds_utc(user.timezone, first)
    meals = db.scalars(select(Meal).where(Meal.user_id == user.id, Meal.eaten_at >= start)
                       .options(selectinload(Meal.items))).all()
    weights = db.scalars(select(Weight).where(Weight.user_id == user.id, Weight.day >= today - timedelta(days=90))
                         .order_by(Weight.day)).all()
    activity = db.scalars(select(Activity).where(Activity.user_id == user.id, Activity.day >= first)).all()
    workouts = db.scalars(select(Workout).where(Workout.user_id == user.id, Workout.day >= first,
                                                 Workout.in_progress.is_(False))
                          .order_by(Workout.day, Workout.started, Workout.id)).all()
    goals = {"kcal": user.kcal_goal, "protein": user.protein_goal, "fat": user.fat_goal, "carbs": user.carbs_goal}
    week = review.build_digest(meals, [w for w in weights if w.day >= first], goals, user.timezone, today, activity)

    today_meals = [m for m in meals if diary.local_day(m.eaten_at, user.timezone) == today]
    eaten = {"kcal": 0.0, "protein": 0.0, "fat": 0.0, "carbs": 0.0}
    for m in today_meals:
        for i in m.items:
            k = i.grams / 100
            eaten["kcal"] += i.kcal_100 * k
            eaten["protein"] += i.protein_100 * k
            eaten["fat"] += i.fat_100 * k
            eaten["carbs"] += i.carbs_100 * k
    extra = foods.extra_totals([i for m in today_meals for i in m.items])
    water = db.scalar(select(Water).where(Water.user_id == user.id, Water.day == today))
    return {
        "now_local": diary.today(user).isoformat(),
        "profile": None if profile is None or not profile.sex else {
            "sex": profile.sex, "age": today.year - profile.birth_year if profile.birth_year else None,
            "height_cm": profile.height_cm, "pace_kg_per_week": profile.rate_kg_week,
            "goal_weight_kg": profile.goal_weight_kg,
        },
        "goals_per_day": goals,
        "reference_per_day": week["reference_per_day"],
        "today": {
            "eaten": {k: round(v) for k, v in eaten.items()},
            # Only for items that have the values; None = nothing known today.
            "eaten_extra_g": {k: None if v is None else round(v, 1) for k, v in extra.items()},
            "left": {k: round(goals[k] - eaten[k]) for k in goals},
            # Set aside by the user for tonight; still inside `left`.
            "reserved_for_evening_kcal": diary.reserve(profile, today),
            "hour_local": datetime.now(ZoneInfo(user.timezone)).hour,
            "meals": [{"time": m.eaten_at.isoformat(), "title": m.title,
                       "items": [f"{i.name} {round(i.grams)} г" for i in m.items]} for m in today_meals],
            "water_ml": water.ml if water else 0,
        },
        "last_7_days": {k: week[k] for k in ("days", "kcal_share_by_part_of_day_percent", "top_foods_by_kcal")},
        "weight": energy.weight_outlook([(w.day, w.kg) for w in weights],
                                        profile.goal_weight_kg if profile else None, today),
        "streaks": diary.streaks(db, user, today),
        "workouts_last_7_days": [{"date": w.day.isoformat(), "time": w.started, "kind": w.kind, "minutes": w.minutes,
                                  "kcal": w.kcal, "distance_km": w.distance_km, "avg_hr": w.avg_hr} for w in workouts],
        "training": {"program": training.coach_program(db, user),
                     "recent_workouts": training.coach_recent_workouts(db, user),
                     "progress": training.coach_progress(db, user),
                     **({"current_workout": c} if (c := training.coach_current_workout(db, user)) else {})},
        **({"measurements": m} if (m := training.coach_measurements(db, user.id)) else {}),
    }


def history(db: Session, user: User, limit: int) -> list[ChatMessage]:
    rows = db.scalars(select(ChatMessage).where(ChatMessage.user_id == user.id)
                      .order_by(ChatMessage.id.desc()).limit(limit)).all()
    return list(reversed(rows))


def context(db: Session, user: User, now: datetime | None = None) -> list[ChatMessage]:
    """The part of the chat the model sees: the last HISTORY_MESSAGES, cut at the user's «Новый разговор»
    and at the last silence longer than CONTEXT_GAP. Without the cut an old talk reads as today's:
    the coach takes yesterday's estimates for its own fresh mistakes."""
    now = now or utcnow()
    rows = history(db, user, HISTORY_MESSAGES)
    if user.coach_fresh_from is not None:
        rows = [m for m in rows if m.created_at >= user.coach_fresh_from]
    if rows and now - rows[-1].created_at > CONTEXT_GAP:
        return []
    for i in range(len(rows) - 1, 0, -1):
        if rows[i].created_at - rows[i - 1].created_at > CONTEXT_GAP:
            return rows[i:]
    return rows


# What needs the heavy model: a training program (made, changed or argued about) and an analysis of
# progress. Asked of the last HEAVY_TURNS user messages of the talk, so the answers to the coach's
# questions about a program («3 дня, зал, новичок») stay with the model that asked them.
HEAVY_TEXT = re.compile(r"программ|сплит|разбер|разбор|прогресс|плато|периодизац", re.IGNORECASE)
HEAVY_TURNS = 3
HEAVY_ACTIONS = {"save_program"}
TOPICS = ("program", "analysis")  # sent by the buttons that open the chat for a program or an analysis


def _action_types(m: ChatMessage | None) -> set[str]:
    try:
        return {a["type"] for a in json.loads(m.actions)} if m is not None and m.actions else set()
    except (ValueError, KeyError, TypeError):
        return set()


def pick_model(past: list[ChatMessage], text: str, topic: str | None = None) -> str:
    """The model for this message: coach_heavy_model while the talk is about a program or an
    analysis (by the button it was opened from, the user's last words, or a program card in the
    coach's last answer), else coach_model."""
    settings = get_settings()
    users = [(m.content, m.topic) for m in past if m.role == "user"][-(HEAVY_TURNS - 1):] + [(text, topic)]
    last_answer = next((m for m in reversed(past) if m.role == "assistant"), None)
    heavy = (any(t or HEAVY_TEXT.search(c) for c, t in users)
             or bool(HEAVY_ACTIONS & _action_types(last_answer)))
    return settings.coach_heavy_model if heavy else settings.coach_model


def _request(db: Session, user: User, text: str, extra: dict | None, image: bytes | None, topic: str | None) -> dict:
    """The arguments of one call to the model. `extra` joins the snapshot: data the API layer computes
    (expenditure). `image`: a JPEG for this message only; later turns see just a note that there was one."""
    settings = get_settings()
    past = context(db, user)
    model = pick_model(past, text, topic)
    messages = [{"role": m.role, "content": model_content(m)} for m in past]
    # The API wants the first message from the user.
    while messages and messages[0]["role"] != "user":
        messages.pop(0)
    if image is None:
        messages.append({"role": "user", "content": text})
    else:
        messages.append({"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                         "data": base64.b64encode(image).decode("ascii")}},
            {"type": "text", "text": text},
        ]})
    data = json.dumps({**snapshot(db, user), **(extra or {})}, ensure_ascii=False, default=str)
    kwargs: dict = {
        "model": model,
        "max_tokens": 8000,  # a 4–5 day program does not fit in 4000, and a cut-off reply loses its calls
        "system": [
            {"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}},
            {"type": "text", "text": f"Данные пользователя на сейчас (JSON):\n{data}"},
        ],
        "messages": messages,
        "tools": TOOLS,
        "output_config": {"effort": settings.coach_effort},
    }
    if not model.startswith("claude-haiku"):
        kwargs["betas"] = ["server-side-fallback-2026-07-01"]
        kwargs["fallbacks"] = "default"
    return kwargs


def _api_error(exc: Exception) -> CoachError:
    import anthropic
    if isinstance(exc, anthropic.RateLimitError):
        return CoachError("Коуч перегружен, попробуй через минуту")
    if isinstance(exc, anthropic.APIStatusError):
        logger.error("Claude API error %s: %s", exc.status_code, exc.message)
        return CoachError("Коуч не ответил: ошибка сервиса")
    return CoachError("Нет связи с сервисом")


def _after_fallback(content: list) -> list:
    """The blocks of the model that answered: when a model declines and the next one takes over,
    what the first had written before the `fallback` block is not part of the answer."""
    cut = max((i + 1 for i, b in enumerate(content) if b.type == "fallback"), default=0)
    return content[cut:]


def _reply(response) -> CoachReply:
    if response.stop_reason == "refusal":
        raise CoachErrorWithResponse("На это коуч ответить не может — попробуй спросить иначе", response)
    content = _after_fallback(list(response.content))
    reply = "".join(b.text for b in content if b.type == "text").strip()
    # A cut-off reply may hold a half-written call: only a finished turn proposes anything.
    calls = [] if response.stop_reason == "max_tokens" else [
        ToolCall(b.name, b.input if isinstance(b.input, dict) else {})
        for b in content if b.type == "tool_use"][:MAX_ACTIONS]
    if not reply and not calls:
        raise CoachErrorWithResponse("Коуч ничего не ответил, попробуй ещё раз", response)
    if reply and response.stop_reason == "max_tokens":
        reply += "…"
    return CoachReply(text=reply, response=response, calls=calls)


def ask(db: Session, user: User, text: str, client: "anthropic.Anthropic | None" = None,
        extra: dict | None = None, image: bytes | None = None, topic: str | None = None) -> CoachReply:
    kwargs = _request(db, user, text, extra, image, topic)
    import anthropic  # here, not at the top: the SDK takes seconds to import, and the server should listen first (app.main)
    client = client or _client()
    try:
        response = client.beta.messages.create(**kwargs)
    except (anthropic.APIStatusError, anthropic.APIConnectionError) as exc:
        raise _api_error(exc) from exc
    return _reply(response)


RESET = object()  # yielded by ask_stream: the text so far is void, a fallback model starts over


class CoachStopped(Exception):
    """The user stopped the reply while it was being written; `response` is what had been paid for."""

    def __init__(self, response):
        super().__init__("stopped")
        self.response = response


def ask_stream(db: Session, user: User, text: str, client: "anthropic.Anthropic | None" = None,
               extra: dict | None = None, image: bytes | None = None, topic: str | None = None,
               stopped=lambda: False, meter: dict | None = None):
    """As `ask`, but yields the reply's text piece by piece as the model writes it (and RESET when a
    fallback model takes over), then the CoachReply. `stopped()` is asked between pieces: once true
    the stream is closed, so the model stops writing and billing, and CoachStopped is raised.
    `meter["snapshot"]` returns what has been paid for so far, for a caller that closes this generator."""
    kwargs = _request(db, user, text, extra, image, topic)
    import anthropic
    client = client or _client()
    try:
        with client.beta.messages.stream(**kwargs) as stream:
            if meter is not None:
                meter["snapshot"] = lambda: stream.current_message_snapshot
            for event in stream:
                if stopped():
                    raise CoachStopped(stream.current_message_snapshot)
                if event.type == "text":
                    yield event.text
                elif event.type == "content_block_start" and event.content_block.type == "fallback":
                    yield RESET
            response = stream.get_final_message()
    except (anthropic.APIStatusError, anthropic.APIConnectionError) as exc:
        raise _api_error(exc) from exc
    yield _reply(response)
