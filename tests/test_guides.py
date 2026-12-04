"""Every built-in exercise has a guide, and every guide fits the card it is shown on."""

import pytest

from app.exercise_catalog import CATALOG
from app.exercise_guides import GUIDES


def test_guides_cover_exactly_the_catalog():
    names = {name for name, *_ in CATALOG}
    assert set(GUIDES) - names == set(), "guides for exercises not in the catalog"
    assert names - set(GUIDES) == set(), "catalog exercises without a guide"


@pytest.mark.parametrize("name", list(GUIDES))
def test_guide_shape(name):
    g = GUIDES[name]
    assert isinstance(g["muscles"], str) and g["muscles"].strip() and len(g["muscles"]) <= 80
    assert isinstance(g["steps"], list) and 3 <= len(g["steps"]) <= 5
    assert isinstance(g["mistakes"], list) and 2 <= len(g["mistakes"]) <= 3
    for line in g["steps"] + g["mistakes"]:
        assert isinstance(line, str) and line.strip(), line
        assert len(line) <= 140, line


def test_every_photo_is_of_a_catalog_exercise_and_its_files_exist():
    from app.exercise_images import IMAGES, images
    from app.main import STATIC_DIR

    assert set(IMAGES) <= set(GUIDES)
    for name in IMAGES:
        paths = images(name)
        assert len(paths) in (1, 2)
        for p in paths:
            assert (STATIC_DIR / p.removeprefix("/static/")).is_file(), p
    assert images("Такого упражнения нет") == []
    used = {p.rsplit("/", 1)[1] for name in IMAGES for p in images(name)}
    assert {f.name for f in (STATIC_DIR / "ex").iterdir()} == used, "a photo no exercise shows"


def test_a_photo_is_served_as_an_image():
    from fastapi.testclient import TestClient

    from app.main import app

    r = TestClient(app).get("/static/ex/plank-1.webp")
    assert r.status_code == 200 and r.headers["content-type"] == "image/webp"
