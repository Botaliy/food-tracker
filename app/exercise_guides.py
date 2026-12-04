"""How to do the built-in exercises (app.exercise_catalog), by name.

Kept in code, not in the database: the catalog rows are never edited once seeded, and a guide
may be reworded freely. An own exercise has none.

steps: the movement from the start position to the end of a rep, 3–5 short lines.
mistakes: 2–3 common ones, each with what to do instead.
muscles: what works, the main ones first, in a few words.
"""

GUIDES: dict[str, dict] = {
    "Жим штанги лёжа": {
        "muscles": "грудные, трицепс, передние дельты",
        "steps": [
            "Ляг так, чтобы гриф был над глазами; сведи лопатки и упрись стопами в пол.",
            "Возьмись чуть шире плеч, сними штангу и выведи её над плечами.",
            "На вдохе опусти гриф к низу груди, локти под углом около 45° к корпусу.",
            "На выдохе выжми штангу вверх и чуть назад, к точке над плечами.",
        ],
        "mistakes": [
            "Отбив от груди — опускай подконтрольно и касайся легко.",
            "Отрыв таза от скамьи — держи ягодицы прижатыми, лучше сними вес.",
            "Локти в стороны под 90° — перегружает плечи, прижми их ближе к корпусу.",
        ],
    },
}


def guide(name: str) -> dict | None:
    return GUIDES.get(name)
