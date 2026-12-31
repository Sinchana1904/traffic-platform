"""
API server for the traffic intelligence dashboard.

    uvicorn app:app --port 8000          (from the backend folder)

Reads the SQLite database the analyzer writes, streams live progress to the
browser (Server-Sent Events, one message per second), starts analyses for
uploaded videos and serves the built frontend.
"""
import asyncio
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

import db as dbm
import queries as Q

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("TRAFFIC_DATA", ROOT / "data"))
DB_PATH = DATA / "traffic.db"
RUNS = DATA / "runs"
UPLOADS = DATA / "uploads"
SCENES = ROOT / "scenes"
MODEL = os.environ.get("TRAFFIC_MODEL", str(Path(__file__).parent / "final_detector_uvh26.pt"))
DEVICE = os.environ.get("TRAFFIC_DEVICE")            # "0" for the GPU; unset = auto
RTSP_BASE = os.environ.get("TRAFFIC_RTSP", "rtsp://localhost:8554")
for p in (DATA, RUNS, UPLOADS):
    p.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Traffic Intelligence API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
_local = threading.local()


def C():
    """One SQLite connection per thread (FastAPI serves requests on a pool)."""
    if not hasattr(_local, "c"):
        _local.c = dbm.connect(DB_PATH)
    return _local.c


PROCS = {}          # run_id -> {"analyzer": Popen, "ffmpeg": Popen|None}


def seed_locations():
    for f in SCENES.glob("*.json"):
        scene = json.loads(f.read_text(encoding="utf-8"))
        bg = f.with_suffix(".jpg")
        # a renamed location keeps its videos: rename the old row in place
        con = dbm.connect(DB_PATH)
        if not con.execute("SELECT 1 FROM locations WHERE name=?", (scene["location"],)).fetchone():
            for old in scene.get("aliases", []):
                if con.execute("SELECT 1 FROM locations WHERE name=?", (old,)).fetchone():
                    con.execute("UPDATE locations SET name=? WHERE name=?", (scene["location"], old))
                    con.commit()
                    break
        con.close()
        dbm.upsert_location(C(), scene["location"], scene, str(bg) if bg.exists() else None,
                            scene.get("lat"), scene.get("lon"))


seed_locations()


def _check_alive(run_id):
    """If the analyzer process has exited but the run still says queued or
    processing, mark it failed and keep the end of its log as the reason."""
    p = PROCS.get(run_id, {}).get("analyzer")
    if p is None or p.poll() is None:
        return
    row = C().execute("SELECT status FROM runs WHERE id=?", (run_id,)).fetchone()
    if row and row["status"] in ("queued", "processing"):
        log = RUNS / f"run{run_id}.log"
        tail = ""
        if log.exists():
            lines = [l for l in log.read_text(errors="replace").splitlines() if l.strip()]
            tail = " | ".join(lines[-3:])
        C().execute("UPDATE runs SET status='failed', error=?, finished_at=? WHERE id=?",
                    (f"analyzer exited (code {p.returncode}): {tail}"[:500], time.time(), run_id))
        C().commit()


def _run_or_404(run_id):
    _check_alive(run_id)
    r = Q.run_row(C(), run_id)
    if not r:
        raise HTTPException(404, "run not found")
    return r


def _win(run_id, frm, to):
    return Q.window(C(), run_id, frm, to)


# ---------------------------------------------------------------------------
# Locations and runs
# ---------------------------------------------------------------------------

@app.get("/api/locations")
def locations():
    rows = C().execute("SELECT l.id, l.name, l.lat, l.lon, l.scene_json IS NOT NULL AS has_scene, "
                       "(SELECT COUNT(*) FROM runs r WHERE r.location_id=l.id) AS runs FROM locations l").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        scene = C().execute("SELECT scene_json FROM locations WHERE id=?", (r["id"],)).fetchone()[0]
        d["calibrated"] = bool(scene and json.loads(scene).get("camera"))
        out.append(d)
    return out


@app.get("/api/locations/{loc_id}/scene")
def location_scene(loc_id: int):
    r = C().execute("SELECT scene_json FROM locations WHERE id=?", (loc_id,)).fetchone()
    if not r:
        raise HTTPException(404)
    return json.loads(r[0] or "{}")


@app.get("/api/locations/{loc_id}/background.jpg")
def location_background(loc_id: int):
    r = C().execute("SELECT background FROM locations WHERE id=?", (loc_id,)).fetchone()
    if not r or not r[0] or not Path(r[0]).exists():
        raise HTTPException(404)
    return FileResponse(r[0], media_type="image/jpeg")


@app.get("/api/runs")
def runs():
    rows = C().execute("SELECT r.*, l.name AS location FROM runs r LEFT JOIN locations l ON l.id=r.location_id "
                       "ORDER BY r.id DESC").fetchall()
    return [_run_public(dict(r)) for r in rows]


def _run_public(r):
    r.pop("scene_json", None)
    proc = r.get("proc_seconds") or 0
    r["proc_fps"] = round(r["frames_analysed"] / proc, 1) if proc else None
    r["realtime_factor"] = round((r["analysed_sec"] or 0) / proc, 2) if proc else None
    return r


@app.get("/api/runs/{run_id}")
def run(run_id: int):
    r = _run_or_404(run_id)
    scene = json.loads(r.pop("scene_json") or "{}")
    r = _run_public(r)
    r["zones"] = Q.zones(C(), run_id)
    r["scene"] = {"zones": scene.get("zones", {}), "count_lines": scene.get("count_lines", {}),
                  "thresholds": scene.get("thresholds", {}), "directions": scene.get("directions", {}),
                  "camera": scene.get("camera")}
    r["location_id"] = r.get("location_id")
    return r


@app.post("/api/runs")
async def create_run(video: UploadFile = File(...), location: str = Form(...),
                     recorded_start: str = Form(None), mode: str = Form("live"),
                     analyse_fps: float = Form(10.0), loop: bool = Form(False)):
    """Upload a video and start analysing it. In live mode the file is served
    as an RTSP stream (ffmpeg + MediaMTX) when available, so it reaches the
    analyzer exactly the way a CCTV feed would."""
    _check_weights()
    loop = loop or mode == "live"            # live mode runs like a camera: it loops until Stop
    loc = C().execute("SELECT id FROM locations WHERE name=?", (location,)).fetchone()
    loc_id = loc["id"] if loc else dbm.upsert_location(C(), location)
    dest = UPLOADS / f"{int(time.time())}_{Path(video.filename).name}"
    with open(dest, "wb") as f:
        shutil.copyfileobj(video.file, f)
    if not recorded_start:
        recorded_start = _start_from_filename(video.filename)
    run_id = dbm.create_run(C(), loc_id, Path(video.filename).stem, str(dest), mode,
                            recorded_start, analyse_fps)
    _start_analysis(run_id, dest, loc_id, mode, analyse_fps, loop)
    return {"run_id": run_id}


@app.post("/api/runs/from-file")
def create_run_from_file(path: str = Form(...), location: str = Form(...), recorded_start: str = Form(None),
                         mode: str = Form("live"), analyse_fps: float = Form(10.0), loop: bool = Form(False)):
    """Same as an upload, for a video already on this computer (no copy)."""
    _check_weights()
    loop = loop or mode == "live"            # live mode runs like a camera: it loops until Stop
    p = Path(path.strip().strip('"'))
    if not p.exists():
        raise HTTPException(400, f"{path} not found")
    loc = C().execute("SELECT id FROM locations WHERE name=?", (location,)).fetchone()
    loc_id = loc["id"] if loc else dbm.upsert_location(C(), location)
    run_id = dbm.create_run(C(), loc_id, p.stem, str(p), mode,
                            recorded_start or _start_from_filename(p.name), analyse_fps)
    _start_analysis(run_id, p, loc_id, mode, analyse_fps, loop)
    return {"run_id": run_id}


def _start_from_filename(name):
    """Phone videos are named YYYYMMDD_HHMMSS; use that as the clock start."""
    stem = Path(name).stem
    try:
        return datetime.strptime(stem[:15], "%Y%m%d_%H%M%S").isoformat()
    except ValueError:
        return None


def _scene_path_for(loc_id):
    row = C().execute("SELECT name, scene_json FROM locations WHERE id=?", (loc_id,)).fetchone()
    scene = json.loads(row["scene_json"]) if row["scene_json"] else {
        "location": row["name"],
        # uncalibrated: the whole frame below the top 15% is one road zone
        "zones": {"carriageway": [[0, 0.15], [1, 0.15], [1, 1], [0, 1]]},
    }
    p = DATA / f"scene_{loc_id}.json"
    p.write_text(json.dumps(scene), encoding="utf-8")
    return p


def _check_weights():
    if not Path(MODEL).exists():
        raise HTTPException(400, f"Detector weights not found at {MODEL}. Copy final_detector_uvh26.pt into the backend folder.")


def _start_analysis(run_id, video, loc_id, mode, analyse_fps, loop=False):
    source = str(video)
    ff = None
    if mode == "live" and shutil.which("ffmpeg") and _rtsp_server_up():
        url = f"{RTSP_BASE}/run{run_id}"
        ff = subprocess.Popen(["ffmpeg", "-v", "error", "-re"] + (["-stream_loop", "-1"] if loop else []) +
                              ["-i", str(video), "-an", "-c:v", "libx264",
                               "-preset", "veryfast", "-tune", "zerolatency", "-g", "30",
                               "-f", "rtsp", url], stdin=subprocess.DEVNULL)
        time.sleep(2.0)
        source = url
    cmd = [sys.executable, str(Path(__file__).parent / "live_analyzer.py"), "--run-id", str(run_id),
           "--source", source, "--scene", str(_scene_path_for(loc_id)), "--model", MODEL,
           "--db", str(DB_PATH), "--runs-dir", str(RUNS), "--mode", mode, "--analyse-fps", str(analyse_fps)]
    if DEVICE:
        cmd += ["--device", DEVICE]
    if loop and not ff:
        cmd += ["--loop"]                   # no stream server: the analyzer loops the file itself
    log = open(RUNS / f"run{run_id}.log", "w")
    PROCS[run_id] = {"analyzer": subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT), "ffmpeg": ff}
    C().execute("UPDATE runs SET source=? WHERE id=?", (source if ff else str(video), run_id))
    C().commit()


def _rtsp_server_up():
    import socket
    host_port = RTSP_BASE.split("://", 1)[1].split("/")[0]
    host, port = host_port.split(":") if ":" in host_port else (host_port, "8554")
    try:
        with socket.create_connection((host, int(port)), timeout=0.5):
            return True
    except OSError:
        return False


@app.post("/api/runs/{run_id}/stop")
def stop_run(run_id: int):
    """Ask the analyzer to finish cleanly; if it has not exited within 8 s
    (e.g. stuck before its first frame), end the process and mark the run."""
    (RUNS / str(run_id)).mkdir(parents=True, exist_ok=True)
    (RUNS / str(run_id) / "STOP").touch()
    p = PROCS.get(run_id, {})
    if p.get("ffmpeg"):
        p["ffmpeg"].terminate()
    an = p.get("analyzer")
    if an is not None and an.poll() is None:
        try:
            an.wait(timeout=8)
        except subprocess.TimeoutExpired:
            an.kill()
    row = C().execute("SELECT status FROM runs WHERE id=?", (run_id,)).fetchone()
    if row and row["status"] in ("queued", "processing"):
        C().execute("UPDATE runs SET status='stopped', finished_at=? WHERE id=?", (time.time(), run_id))
        C().commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# Analytics for a time window
# ---------------------------------------------------------------------------

@app.get("/api/runs/{run_id}/summary")
def run_summary(run_id: int, frm: float = 0, to: float = None):
    run = _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    s = Q.summary(C(), run_id, t0, t1)
    whole = Q.summary(C(), run_id, 0, run["analysed_sec"] or 0) if (t0 > 1 or t1 < (run["analysed_sec"] or 0) - 1) else None
    s["whole"] = whole["overall"] if whole else None
    s["whole_zones"] = whole["zones"] if whole else None
    s["clock_from"], s["clock_to"] = Q.clock(run, t0), Q.clock(run, t1)
    return s


@app.get("/api/runs/{run_id}/series")
def run_series(run_id: int, frm: float = 0, to: float = None, bucket: int = 1):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.series(C(), run_id, t0, t1, bucket)


@app.get("/api/runs/{run_id}/events")
def run_events(run_id: int, frm: float = 0, to: float = None, severity: str = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.events(C(), run_id, t0, t1, severity)


@app.get("/api/runs/{run_id}/stops")
def run_stops(run_id: int, frm: float = 0, to: float = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.stops(C(), run_id, t0, t1)


@app.get("/api/runs/{run_id}/occupancy")
def run_occupancy(run_id: int, frm: float = 0, to: float = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.occupancy(C(), run_id, t0, t1) or {}


@app.get("/api/runs/{run_id}/trajectories")
def run_trajectories(run_id: int, frm: float = 0, to: float = None, limit: int = 400):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.trajectories(C(), run_id, t0, t1, limit)


@app.get("/api/runs/{run_id}/anomalies")
def run_anomalies(run_id: int, bucket: int = 60):
    _run_or_404(run_id)
    return Q.anomalies(C(), run_id, bucket)


@app.get("/api/runs/{run_id}/peak")
def run_peak(run_id: int):
    _run_or_404(run_id)
    return Q.peak_15min(C(), run_id) or {}


@app.get("/api/runs/{run_id}/speeds")
def run_speeds(run_id: int, frm: float = 0, to: float = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.speeds_by_class(C(), run_id, t0, t1)


@app.get("/api/runs/{run_id}/fundamental")
def run_fundamental(run_id: int, frm: float = 0, to: float = None):
    run = _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.fundamental(C(), run, t0, t1)


@app.get("/api/runs/{run_id}/timespace")
def run_timespace(run_id: int, frm: float = 0, to: float = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.timespace(C(), run_id, t0, t1)


@app.get("/api/runs/{run_id}/outcomes")
def run_outcomes(run_id: int, frm: float = 0, to: float = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.outcomes(C(), run_id, t0, t1)


@app.get("/api/runs/{run_id}/minutes")
def run_minutes(run_id: int, frm: float = 0, to: float = None):
    _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    return Q.minutes(C(), run_id, t0, t1)


# --- advanced analytics -------------------------------------------------------
import advanced as A


@app.get("/api/runs/{run_id}/adv/{name}")
def run_advanced(run_id: int, name: str, frm: float = 0, to: float = None):
    run = _run_or_404(run_id)
    t0, t1 = _win(run_id, frm, to)
    con = C()
    views = {
        "safety": lambda: A.surrogate_safety(con, run_id, t0, t1),
        "interactions": lambda: A.interactions(con, run_id, t0, t1),
        "risk_contour": lambda: A.risk_contour(con, run, t0, t1) or {},
        "vectors": lambda: A.vector_field(con, run_id, t0, t1),
        "states": lambda: A.state_transitions(con, run_id, t0, t1),
        "recurrence": lambda: A.recurrence(con, run_id, t0, t1) or {},
        "clusters": lambda: A.trajectory_clusters(con, run_id, t0, t1) or {},
        "forecast": lambda: A.forecast(con, run_id, t0, t1),
        "changes": lambda: A.change_points(con, run_id, t0, t1),
    }
    if name in views:
        # cached per window (per 15 s of new video while live), so a page
        # refreshing every few seconds never recomputes the heavy views
        return A._cached("view:" + name, run_id, t0, t1, con, views[name])
    raise HTTPException(404, "unknown view")


@app.get("/api/compare")
def compare():
    return Q.compare_locations(C())


@app.get("/api/hourly")
def hourly():
    return Q.hourly(C())


# ---------------------------------------------------------------------------
# Live
# ---------------------------------------------------------------------------

@app.get("/api/runs/{run_id}/live.jpg")
def live_frame(run_id: int):
    p = RUNS / str(run_id) / "live.jpg"
    if not p.exists():
        p = RUNS / str(run_id) / "first_frame.jpg"
    if not p.exists():
        raise HTTPException(404)
    try:
        data = p.read_bytes()                    # read now, so the analyzer can replace it
    except OSError:
        raise HTTPException(503, "frame busy")
    from fastapi import Response
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.get("/api/runs/{run_id}/events/{event_id}.jpg")
def event_snapshot(run_id: int, event_id: int):
    p = RUNS / str(run_id) / "events" / f"{event_id}.jpg"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="image/jpeg")


@app.get("/api/runs/{run_id}/tracks")
def live_tracks(run_id: int):
    p = RUNS / str(run_id) / "tracks.json"
    if not p.exists():
        return {"tracks": []}
    try:
        return json.loads(p.read_text())
    except (json.JSONDecodeError, OSError):      # mid-replace on Windows: try again next poll
        return {"tracks": []}


@app.get("/api/runs/{run_id}/stream")
async def stream(run_id: int):
    """Server-Sent Events: once a second, the run's progress, every new
    per-second row and every new event since the last message."""
    _run_or_404(run_id)

    async def gen():
        last_t, last_ev = -1, 0
        while True:
            _check_alive(run_id)
            run = Q.run_row(C(), run_id)
            rows = [dict(r) for r in C().execute(
                "SELECT * FROM seconds WHERE run_id=? AND t>? ORDER BY t", (run_id, last_t))]
            evs = [dict(r) for r in C().execute(
                "SELECT * FROM events WHERE run_id=? AND id>? ORDER BY id", (run_id, last_ev))]
            if rows:
                last_t = rows[-1]["t"]
            if evs:
                last_ev = evs[-1]["id"]
            msg = {"status": run["status"], "analysed_sec": run["analysed_sec"],
                   "duration_sec": run["duration_sec"], "frames": run["frames_analysed"],
                   "proc_seconds": run["proc_seconds"], "seconds": rows, "events": evs}
            yield f"data: {json.dumps(msg)}\n\n"
            if run["status"] in ("complete", "failed", "stopped"):
                yield "event: end\ndata: {}\n\n"
                return
            await asyncio.sleep(1.0)

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------------------------------------------------------------------------
# AI analyst
# ---------------------------------------------------------------------------

@app.get("/api/ai/status")
def ai_status():
    """Open http://localhost:8000/api/ai/status to see why the AI is offline."""
    import ai
    return ai.status()


@app.post("/api/ai/summary")
def ai_summary(payload: dict):
    import ai
    run_id = int(payload["run_id"])
    run = _run_or_404(run_id)
    t0, t1 = _win(run_id, payload.get("from"), payload.get("to"))
    try:
        return ai.summarize(C(), run, t0, t1, focus=payload.get("focus"), auto=bool(payload.get("auto")))
    except Exception as e:                       # show the reason in the panel
        import traceback
        traceback.print_exc()
        return {"text": f"The analyst failed: {type(e).__name__}: {e}", "source": "error", "unmatched": []}


@app.post("/api/ai/ask")
def ai_ask(payload: dict):
    import ai
    run_id = int(payload["run_id"])
    run = _run_or_404(run_id)
    t0, t1 = _win(run_id, payload.get("from"), payload.get("to"))
    try:
        return ai.ask(C(), run, t0, t1, payload["question"])
    except Exception as e:
        import traceback
        traceback.print_exc()
        return {"text": f"The analyst failed: {type(e).__name__}: {e}", "source": "error", "unmatched": []}


# ---------------------------------------------------------------------------
# Frontend
# ---------------------------------------------------------------------------

DIST = ROOT / "frontend" / "dist"
if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/{path:path}")
    def spa(path: str):
        f = DIST / path
        if path and f.is_file():
            return FileResponse(f)
        # never cache the page itself, so a new build shows up without Ctrl+F5
        return FileResponse(DIST / "index.html", headers={"Cache-Control": "no-cache, no-store, must-revalidate"})
