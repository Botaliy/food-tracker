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
