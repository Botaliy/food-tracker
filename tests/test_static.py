"""gym.js and app.js are plain scripts on one page: they share the top-level scope, so a const or
let declared in both stops app.js from loading at all, and each file alone still parses."""

import shutil
import subprocess

import pytest

from app.main import STATIC_DIR


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_scripts_parse_as_one_scope(tmp_path):
    both = tmp_path / "both.js"
    both.write_text("\n".join((STATIC_DIR / name).read_text() for name in ("gym.js", "app.js")))
    r = subprocess.run(["node", "--check", str(both)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
