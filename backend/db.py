"""
SQLite storage for the traffic intelligence platform.

One database holds every location and every run (a recorded clip, an upload
or a live stream). The analyzer writes ONE ROW PER SECOND PER ZONE while it
works, so the dashboard can follow a run live and any time window
(e.g. 02:30-03:30) can be cut from it afterwards with a plain WHERE t BETWEEN.

WAL mode lets the analyzer write while the API reads, without either waiting.
"""
import json
import sqlite3
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS locations (
    id            INTEGER PRIMARY KEY,
    name          TEXT UNIQUE NOT NULL,
    scene_json    TEXT,              -- camera model, zones, thresholds
    background    TEXT,              -- path of the clean background frame
    lat REAL, lon REAL
);
CREATE TABLE IF NOT EXISTS runs (
    id              INTEGER PRIMARY KEY,
    location_id     INTEGER REFERENCES locations(id),
    label           TEXT,
    source          TEXT,
    mode            TEXT,             -- live | fast
    recorded_start  TEXT,             -- ISO clock time of video t=0
    fps REAL, width INTEGER, height INTEGER,
    duration_sec    REAL,             -- video length if known
    analysed_sec    REAL DEFAULT 0,   -- how far analysis has reached
    status          TEXT,             -- queued | processing | complete | failed | stopped
    started_at REAL, finished_at REAL,
    frames_analysed INTEGER DEFAULT 0,
    proc_seconds    REAL DEFAULT 0,
    analyse_fps     REAL,
    calibrated      INTEGER DEFAULT 0,
    error           TEXT
);
CREATE TABLE IF NOT EXISTS seconds (
    run_id INTEGER, t INTEGER, zone TEXT,
    vehicles REAL,      -- mean vehicles present during the second
    queue INTEGER,      -- max vehicles moving < queue speed during the second
    speed REAL,         -- mean speed km/h of measurable vehicles (NULL if none)
    state TEXT,         -- FREE | MODERATE | HEAVY
    occupancy REAL,     -- share of the zone's road area covered (0..1)
    crossed INTEGER,    -- vehicles crossing the zone's counting line this second
    classes TEXT,       -- JSON {class: vehicles present}
    PRIMARY KEY (run_id, t, zone)
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, run_id INTEGER, t REAL, severity TEXT,
    track_id INTEGER, cls TEXT, speed REAL, other_cls TEXT, gap_m REAL,
    x REAL, y REAL, zone TEXT
);
CREATE TABLE IF NOT EXISTS stops (
    id INTEGER PRIMARY KEY, run_id INTEGER, track_ids TEXT, cls TEXT, zone TEXT,
    start_t REAL, end_t REAL, duration REAL, observed REAL, kind TEXT,
    x REAL, y REAL, ongoing INTEGER DEFAULT 0, pieces TEXT
);
CREATE TABLE IF NOT EXISTS occupancy (
    run_id INTEGER, minute INTEGER, frames INTEGER, gw INTEGER, gh INTEGER,
    cell INTEGER, counts BLOB, PRIMARY KEY (run_id, minute)
);
CREATE TABLE IF NOT EXISTS track_points (
    run_id INTEGER, track_id INTEGER, t REAL, cls TEXT, zone TEXT,
    x REAL, y REAL, gx REAL, gz REAL, speed REAL
);
CREATE INDEX IF NOT EXISTS ix_events_run_t ON events(run_id, t);
CREATE INDEX IF NOT EXISTS ix_stops_run ON stops(run_id, start_t);
CREATE INDEX IF NOT EXISTS ix_tp_run_t ON track_points(run_id, t);
"""


def connect(path):
    con = sqlite3.connect(str(path), timeout=30, check_same_thread=False)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.row_factory = sqlite3.Row
    con.executescript(SCHEMA)
    return con


def upsert_location(con, name, scene=None, background=None, lat=None, lon=None):
    row = con.execute("SELECT id FROM locations WHERE name=?", (name,)).fetchone()
    scene_json = json.dumps(scene) if scene is not None else None
    if row:
        con.execute("UPDATE locations SET scene_json=COALESCE(?,scene_json), "
                    "background=COALESCE(?,background), lat=COALESCE(?,lat), lon=COALESCE(?,lon) WHERE id=?",
                    (scene_json, background, lat, lon, row["id"]))
        con.commit()
        return row["id"]
    cur = con.execute("INSERT INTO locations(name, scene_json, background, lat, lon) VALUES (?,?,?,?,?)",
                      (name, scene_json, background, lat, lon))
    con.commit()
    return cur.lastrowid


def create_run(con, location_id, label, source, mode, recorded_start, analyse_fps):
    cur = con.execute(
        "INSERT INTO runs(location_id,label,source,mode,recorded_start,status,started_at,analyse_fps) "
        "VALUES (?,?,?,?,?,'queued',?,?)",
        (location_id, label, source, mode, recorded_start, time.time(), analyse_fps))
    con.commit()
    return cur.lastrowid


def clear_run_data(con, run_id):
    """Re-analysing a run replaces its rows in one transaction."""
    with con:
        for table in ("seconds", "events", "stops", "occupancy", "track_points"):
            con.execute(f"DELETE FROM {table} WHERE run_id=?", (run_id,))
