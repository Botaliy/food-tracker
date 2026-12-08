import asyncio
import logging
import mimetypes
import re
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from starlette.middleware.sessions import SessionMiddleware
from starlette.staticfiles import StaticFiles

from app.config import BASE_DIR, get_settings
from app import mcp_server, photos, push, reminders
from app.database import SessionLocal, init_db
from app.routers import admin, api, ext, training

logging.basicConfig(level=logging.INFO)


class _HideMcpKey(logging.Filter):
    """The MCP key may be part of the address (/mcp/k/<key>): the access log keeps it out."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(re.sub(r"/mcp/k/[^/?\s\"]+", "/mcp/k/***", a) if isinstance(a, str) else a
                                for a in record.args)
        return True


logging.getLogger("uvicorn.access").addFilter(_HideMcpKey())
settings = get_settings()
STATIC_DIR = BASE_DIR / "app" / "static"


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    with SessionLocal() as db:
        photos.cleanup_safely(db)
    task = asyncio.create_task(reminders.loop()) if settings.scheduler_enabled and push.enabled() else None
    # The Anthropic SDK is imported where it is used (4 s on the VPS): the server listens without it,
    # and it is warmed up here in the background, so the first photo after a deploy does not wait for it.
    threading.Thread(target=lambda: __import__("anthropic"), daemon=True).start()
    async with mcp_server.running():
        yield
    if task:
        task.cancel()


app = FastAPI(title="Food Tracker", lifespan=lifespan, docs_url=None, redoc_url=None)
app.add_middleware(
    SessionMiddleware,
    secret_key=settings.secret_key,
    max_age=settings.session_days * 24 * 3600,
    same_site="lax",
    https_only=settings.secret_key != "change-me",
)
app.include_router(api.router)
app.include_router(training.router)
app.include_router(admin.router)
app.include_router(ext.router)
# The user's own assistant reads their data here (app.mcp_server): the key in a header, or in the address.
app.add_route("/mcp", mcp_server.asgi, include_in_schema=False)
app.add_route("/mcp/k/{token}", mcp_server.asgi, include_in_schema=False)


# The server's Python does not know .webp: without this an exercise's photo goes out as
# application/octet-stream.
mimetypes.add_type("image/webp", ".webp")


class RevalidatedStatic(StaticFiles):
    """Without Cache-Control a browser guesses how long a file stays fresh, and after a deploy
    keeps the old style.css next to the new app.js for hours. no-cache = ask every time (a 304)."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/static", RevalidatedStatic(directory=str(STATIC_DIR)), name="static")


# The service worker and manifest live at the root: a worker only controls pages below its own path.
@app.get("/sw.js", include_in_schema=False)
def service_worker():
    return FileResponse(STATIC_DIR / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})


@app.get("/manifest.webmanifest", include_in_schema=False)
def manifest():
    return FileResponse(STATIC_DIR / "manifest.webmanifest", media_type="application/manifest+json")


@app.get("/.well-known/assetlinks.json", include_in_schema=False)
def asset_links():
    """Tells Android that the APK signed with this certificate may open the site full screen."""
    prints = [p.strip().upper() for p in settings.android_cert_sha256.split(",") if p.strip()]
    if not settings.android_package or not prints:
        return []
    return [{
        "relation": ["delegate_permission/common.handle_all_urls"],
        "target": {"namespace": "android_app", "package_name": settings.android_package,
                   "sha256_cert_fingerprints": prints},
    }]


# Open to anyone with the link, so it can be forwarded: the APK is only a shell around the sign-in page.
@app.get("/app.apk", include_in_schema=False)
def android_apk():
    if not settings.android_apk.is_file():
        raise HTTPException(status_code=404)
    return FileResponse(settings.android_apk, media_type="application/vnd.android.package-archive",
                        filename="kbju.apk", headers={"Cache-Control": "no-cache"})


@app.get("/healthz", include_in_schema=False)
def healthz():
    return {"ok": True}


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})
