#!/usr/bin/env bash
# Pull latest code and rebuild the container. Run on the server, inside the repo.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

[ -d .git ] && git pull --ff-only
if [ ! -f .env ]; then
    echo "ERROR: .env not found in $(pwd) — copy .env.example and fill it in." >&2
    exit 1
fi
mkdir -p data
docker compose up -d --build
docker image prune -f >/dev/null

# The site answers 502 until the new container listens: wait for it and say how long that took.
started=$SECONDS
until docker compose exec -T food-tracker /app/.venv/bin/python -c \
    "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/', timeout=2)" 2>/dev/null; do
    if [ $((SECONDS - started)) -ge 90 ]; then
        echo "ERROR: the app does not answer after 90 s — see: docker compose logs --tail 50 food-tracker" >&2
        docker compose ps
        exit 1
    fi
    sleep 1
done
echo "The app answers, $((SECONDS - started)) s after the container was replaced."
docker compose ps
