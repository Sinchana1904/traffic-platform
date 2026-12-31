"""
Read-side queries. Every function takes a time window (t0, t1) in seconds of
video time, so the whole dashboard - and the AI's evidence - is always cut
from the same window and the numbers agree everywhere.
"""
import json
from collections import Counter, defaultdict
from datetime import datetime, timedelta

import numpy as np

SEVERITIES = ("CRITICAL", "HIGH RISK", "SPEEDING")


def run_row(con, run_id):
    r = con.execute("SELECT r.*, l.name AS location, l.scene_json, l.lat, l.lon FROM runs r "
                    "LEFT JOIN locations l ON l.id=r.location_id WHERE r.id=?", (run_id,)).fetchone()
    return dict(r) if r else None


def window(con, run_id, t0, t1):
    """Clamp a requested window to what exists (and what is analysed so far)."""
    r = con.execute("SELECT analysed_sec, duration_sec FROM runs WHERE id=?", (run_id,)).fetchone()
    end = r["analysed_sec"] or 0
    t0 = max(0.0, float(t0 or 0))
    t1 = end if t1 is None else min(float(t1), end)
    return t0, max(t0, t1)


def zones(con, run_id):
    return [r[0] for r in con.execute("SELECT DISTINCT zone FROM seconds WHERE run_id=? ORDER BY zone", (run_id,))]


def summary(con, run_id, t0, t1):
    """KPIs for one window, per zone and overall."""
    rows = con.execute("SELECT * FROM seconds WHERE run_id=? AND t>=? AND t<? ORDER BY t",
                       (run_id, int(t0), int(np.ceil(t1)) if t1 > t0 else int(t0) + 1)).fetchall()
    span = max(1e-9, t1 - t0)
    out = {"from": t0, "to": t1, "seconds": span, "zones": {}}
    by_zone = defaultdict(list)
    for r in rows:
        by_zone[r["zone"]].append(r)
    tot_cross, cls_presence, spd_w, spd_n = 0, Counter(), 0.0, 0
    for z, rs in by_zone.items():
        veh = np.array([r["vehicles"] for r in rs])
        q = np.array([r["queue"] for r in rs])
        speeds = [r["speed"] for r in rs if r["speed"] is not None]
        states = Counter(r["state"] for r in rs)
        crossed = int(sum(r["crossed"] or 0 for r in rs))
        tot_cross += crossed if z != "bus_bay" else 0
        for r in rs:
            for c, v in json.loads(r["classes"] or "{}").items():
                cls_presence[c] += v
        if speeds:
            spd_w += sum(speeds)
            spd_n += len(speeds)
        imax = int(np.argmax(q)) if len(q) else 0
        out["zones"][z] = {
            "vehicles_avg": round(float(veh.mean()), 2) if len(veh) else 0,
            "vehicles_max": round(float(veh.max()), 1) if len(veh) else 0,
            "queue_avg": round(float(q.mean()), 2) if len(q) else 0,
            "queue_max": int(q.max()) if len(q) else 0,
            "queue_max_at": rs[imax]["t"] if len(rs) else None,
            "speed_avg": round(float(np.mean(speeds)), 1) if speeds else None,
            "occupancy_avg": round(float(np.mean([r["occupancy"] for r in rs])), 4),
            "occupancy_max": round(float(max(r["occupancy"] for r in rs)), 4),
            "state_share": {s: round(states.get(s, 0) / len(rs), 3) for s in ("FREE", "MODERATE", "HEAVY")},
            "state_now": rs[-1]["state"] if rs else None,
            "crossed": crossed,
            "flow_per_hour": round(crossed * 3600 / span) if span >= 30 else None,
        }
    ev = con.execute("SELECT severity, COUNT(*) n FROM events WHERE run_id=? AND t>=? AND t<? GROUP BY severity",
                     (run_id, t0, t1)).fetchall()
    sev = {s: 0 for s in SEVERITIES}
    for r in ev:
        sev[r["severity"]] = r["n"]
    st = stops(con, run_id, t0, t1)
    dw = [s["in_window"] for s in st]
    total_presence = sum(cls_presence.values()) or 1
    out["overall"] = {
        "vehicles_counted": tot_cross,
        "flow_per_hour": round(tot_cross * 3600 / span) if span >= 30 else None,
        "speed_avg": round(spd_w / spd_n, 1) if spd_n else None,
        "incidents": sev,
        "incidents_total": sum(sev.values()),
        "stops": len(st),
        "parked": sum(1 for s in st if s["kind"] == "parked"),
        "dwell_median": round(float(np.median(dw)), 1) if dw else None,
        "waiting_over_30s_share": round(sum(1 for d in dw if d > 30) / len(dw), 3) if dw else None,
        "class_share": {c: round(v / total_presence, 3) for c, v in cls_presence.most_common()},
    }
    return out


def series(con, run_id, t0, t1, bucket=1):
    """Per-zone time series in `bucket`-second steps."""
    bucket = max(1, int(bucket))
    rows = con.execute("SELECT * FROM seconds WHERE run_id=? AND t>=? AND t<? ORDER BY t",
                       (run_id, int(t0), int(np.ceil(t1)) + 1)).fetchall()
    agg = defaultdict(lambda: defaultdict(list))
    for r in rows:
        agg[r["zone"]][int(r["t"] // bucket) * bucket].append(r)
    out = {}
    order = {"FREE": 0, "MODERATE": 1, "HEAVY": 2}
    for z, bs in agg.items():
        pts = []
        for b in sorted(bs):
            rs = bs[b]
            spd = [r["speed"] for r in rs if r["speed"] is not None]
            cls = Counter()
            for r in rs:
                cls.update({k: v / len(rs) for k, v in json.loads(r["classes"] or "{}").items()})
            states = Counter(r["state"] for r in rs)
            pts.append({
                "t": b,
                "vehicles": round(float(np.mean([r["vehicles"] for r in rs])), 2),
                "queue": int(max(r["queue"] for r in rs)),
                "speed": round(float(np.mean(spd)), 1) if spd else None,
                "occupancy": round(float(np.mean([r["occupancy"] for r in rs])), 4),
                "crossed": int(sum(r["crossed"] or 0 for r in rs)),
                "state": max(states, key=lambda s: (states[s], order[s])),
                "classes": {k: round(v, 2) for k, v in cls.items()},
            })
        out[z] = pts
    return out


def events(con, run_id, t0, t1, severity=None):
    q = "SELECT * FROM events WHERE run_id=? AND t>=? AND t<?"
    args = [run_id, t0, t1]
    if severity:
        q += " AND severity=?"
        args.append(severity)
    return [dict(r) for r in con.execute(q + " ORDER BY t", args)]


def stops(con, run_id, t0, t1):
    rows = con.execute("SELECT * FROM stops WHERE run_id=? AND end_t>=? AND start_t<=? ORDER BY start_t",
                       (run_id, t0, t1)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["track_ids"] = json.loads(d["track_ids"] or "[]")
        d["pieces"] = json.loads(d["pieces"] or "[]")
        d["in_window"] = round(min(r["end_t"], t1) - max(r["start_t"], t0), 1)
        out.append(d)
    return out


def occupancy(con, run_id, t0, t1):
    """Share of analysed frames each grid cell was occupied, for the minutes
    overlapping the window (minute resolution)."""
    rows = con.execute("SELECT * FROM occupancy WHERE run_id=? AND minute>=? AND minute<=?",
                       (run_id, int(t0 // 60), int(t1 // 60))).fetchall()
    if not rows:
        return None
    gw, gh, cell = rows[0]["gw"], rows[0]["gh"], rows[0]["cell"]
    acc = np.zeros(gw * gh, np.float64)
    frames = 0
    for r in rows:
        acc += np.frombuffer(r["counts"], np.uint16)
        frames += r["frames"]
    frac = (acc / max(1, frames)).reshape(gh, gw)
    return {"gw": gw, "gh": gh, "cell": cell, "frames": frames,
            "grid": np.round(frac, 3).tolist()}


def trajectories(con, run_id, t0, t1, limit=400):
    rows = con.execute("SELECT * FROM track_points WHERE run_id=? AND t>=? AND t<? ORDER BY track_id, t",
                       (run_id, t0, t1)).fetchall()
    tracks = defaultdict(lambda: {"cls": None, "zone": None, "pts": []})
    for r in rows:
        tr = tracks[r["track_id"]]
        tr["cls"], tr["zone"] = r["cls"], r["zone"]
        tr["pts"].append([r["t"], r["x"], r["y"], r["gx"], r["gz"], r["speed"]])
    items = [{"id": k, **v} for k, v in tracks.items() if len(v["pts"]) >= 3]
    items.sort(key=lambda d: -len(d["pts"]))
    return items[:limit]


def anomalies(con, run_id, bucket=60, z_thresh=3.0, window_n=10):
    """Minutes whose flow or speed is > z_thresh rolling standard deviations
    from the rolling mean of the previous `window_n` minutes."""
    s = series(con, run_id, 0, 1e9, bucket)
    out = []
    for z, pts in s.items():
        if z == "bus_bay":
            continue
        for key in ("crossed", "speed", "queue"):
            vals = [p[key] for p in pts]
            for i in range(window_n, len(vals)):
                hist = [v for v in vals[i - window_n:i] if v is not None]
                if vals[i] is None or len(hist) < 5:
                    continue
                mu, sd = float(np.mean(hist)), float(np.std(hist))
                if sd < 1e-6:
                    continue
                zsc = (vals[i] - mu) / sd
                if abs(zsc) >= z_thresh:
                    out.append({"t": pts[i]["t"], "zone": z, "metric": key, "value": vals[i],
                                "expected": round(mu, 1), "z": round(zsc, 1)})
    return sorted(out, key=lambda a: a["t"])


def peak_15min(con, run_id):
    """Busiest 15-minute flow and the peak-hour factor estimate for the run."""
    s = series(con, run_id, 0, 1e9, 60)
    per_min = defaultdict(int)
    for z, pts in s.items():
        if z == "bus_bay":
            continue
        for p in pts:
            per_min[p["t"]] += p["crossed"]
    mins = sorted(per_min)
    if len(mins) < 15:
        return None
    vals = [per_min[m] for m in mins]
    best, best_i = -1, 0
    for i in range(len(vals) - 14):
        v = sum(vals[i:i + 15])
        if v > best:
            best, best_i = v, i
    hourly_rate = sum(vals) * 60 / len(vals)
    return {"peak_15_start": mins[best_i], "peak_15_flow": best,
            "flow_per_hour": round(hourly_rate),
            "phf": round(hourly_rate / (4 * best), 2) if best else None}


def clock(run, t):
    if not run.get("recorded_start"):
        return None
    return (datetime.fromisoformat(run["recorded_start"]) + timedelta(seconds=t)).isoformat()


def hourly(con):
    """Flow per minute by location and clock hour, across every run."""
    out = defaultdict(lambda: defaultdict(lambda: [0, 0]))
    for run in con.execute("SELECT r.id, r.recorded_start, l.name FROM runs r JOIN locations l ON l.id=r.location_id "
                           "WHERE r.recorded_start IS NOT NULL"):
        start = datetime.fromisoformat(run["recorded_start"])
        for r in con.execute("SELECT t, SUM(crossed) c FROM seconds WHERE run_id=? AND zone!='bus_bay' GROUP BY t",
                             (run["id"],)):
            h = (start + timedelta(seconds=r["t"])).hour
            cell = out[run["name"]][h]
            cell[0] += r["c"] or 0
            cell[1] += 1
    return {loc: {h: round(c * 60 / n, 1) for h, (c, n) in hs.items() if n >= 60} for loc, hs in out.items()}


def speeds_by_class(con, run_id, t0, t1):
    """Speed samples (km/h) per vehicle class, one per trajectory point."""
    out = defaultdict(list)
    for r in con.execute("SELECT cls, speed FROM track_points WHERE run_id=? AND t>=? AND t<? AND speed IS NOT NULL",
                         (run_id, t0, t1)):
        out[r["cls"]].append(r["speed"])
    return out


def compare_locations(con):
    """One row per location from its most recent run with data (whole run)."""
    out = []
    for loc in con.execute("SELECT id, name, lat, lon FROM locations"):
        run = con.execute("SELECT * FROM runs WHERE location_id=? AND analysed_sec>30 ORDER BY analysed_sec DESC LIMIT 1",
                          (loc["id"],)).fetchone()
        if not run:
            continue
        s = summary(con, run["id"], 0, run["analysed_sec"])
        road = {z: d for z, d in s["zones"].items() if z != "bus_bay"}
        hours = max(1e-9, run["analysed_sec"] / 3600)
        out.append({
            "location": loc["name"], "lat": loc["lat"], "lon": loc["lon"], "run_id": run["id"],
            "clock_from": run["recorded_start"], "minutes": round(run["analysed_sec"] / 60, 1),
            "flow_per_hour": s["overall"]["flow_per_hour"],
            "occupancy": round(float(np.mean([d["occupancy_avg"] for d in road.values()])), 4) if road else None,
            "queue_max": max((d["queue_max"] for d in road.values()), default=None),
            "queue_avg": round(float(np.mean([d["queue_avg"] for d in road.values()])), 2) if road else None,
            "heavy_share": round(float(np.mean([d["state_share"]["HEAVY"] for d in road.values()])), 3) if road else None,
            "dwell_median": s["overall"]["dwell_median"],
            "incidents_per_hour": round(s["overall"]["incidents_total"] / hours, 1),
            "critical": s["overall"]["incidents"]["CRITICAL"],
            "speed_avg": s["overall"]["speed_avg"],
        })
    return out


# ---------------------------------------------------------------------------
# Advanced views
# ---------------------------------------------------------------------------

def _scene_for(con, run):
    from scene import Scene
    row = con.execute("SELECT scene_json FROM locations WHERE id=?", (run["location_id"],)).fetchone()
    if not row or not row["scene_json"] or not run.get("width"):
        return None
    return Scene(json.loads(row["scene_json"]), run["width"], run["height"])


def zone_lengths(scene, max_z=100.0):
    """Visible road length (m) of each road zone, from the camera model: the
    nearest and farthest ground distance of the zone's outline."""
    out = {}
    if scene is None or scene.ground is None:
        return out
    for z in scene.road_zones:
        zs = []
        for x, y in scene.zones[z]:
            g = scene.ground.to_ground(float(x), float(y))
            if g is not None and 0 < g[1] < max_z:
                zs.append(float(g[1]))
        if len(zs) >= 2:
            out[z] = max(zs) - min(zs)
    return out


def fundamental(con, run, t0, t1, bucket=None):
    """Speed-density points (one per bucket and carriageway) and a fitted
    Greenshields line v = vf (1 - k / kj), giving free-flow speed vf, jam
    density kj and capacity q_max = vf * kj / 4."""
    span = max(1.0, t1 - t0)
    bucket = bucket or (60 if span >= 900 else 30 if span >= 300 else 10)
    scene = _scene_for(con, run)
    lengths = zone_lengths(scene)
    s = series(con, run["id"], t0, t1, bucket)
    pts, fits = [], {}
    for z, rows in s.items():
        if z == "bus_bay" or z not in lengths:
            continue
        L = lengths[z]
        zk, zv = [], []
        for p in rows:
            if p["speed"] is None:
                continue
            k = p["vehicles"] / L * 1000          # vehicles per km
            q = p["crossed"] * 3600 / bucket       # vehicles per hour
            pts.append({"zone": z, "t": p["t"], "density": round(k, 1), "speed": p["speed"], "flow": round(q)})
            zk.append(k)
            zv.append(p["speed"])
        if len(zk) >= 5 and np.std(zk) > 1e-6:
            slope, icpt = np.polyfit(zk, zv, 1)
            if slope < 0 and icpt > 0:
                vf, kj = float(icpt), float(-icpt / slope)
                fits[z] = {"vf": round(vf, 1), "kj": round(kj), "q_max": round(vf * kj / 4),
                           "r": round(float(np.corrcoef(zk, zv)[0, 1]), 2), "length_m": round(L, 1)}
            else:
                fits[z] = {"vf": None, "kj": None, "q_max": None, "r": round(float(np.corrcoef(zk, zv)[0, 1]), 2),
                           "length_m": round(L, 1)}
    return {"bucket": bucket, "points": pts, "fits": fits}


def timespace(con, run_id, t0, t1, tbins=60, dz=3.0, max_z=70.0):
    """Mean speed by (time bin, distance along the road) for each carriageway:
    the classic time-space speed map. Slowdowns that travel backwards along
    the road show up as diagonal bands."""
    span = max(1.0, t1 - t0)
    tb = max(1.0, span / tbins)
    rows = con.execute("SELECT t, zone, gz, speed FROM track_points WHERE run_id=? AND t>=? AND t<? "
                       "AND speed IS NOT NULL AND gz IS NOT NULL AND gz>0 AND gz<?", (run_id, t0, t1, max_z)).fetchall()
    acc = defaultdict(lambda: defaultdict(list))
    for r in rows:
        if r["zone"] == "bus_bay":
            continue
        acc[r["zone"]][(int((r["t"] - t0) // tb), int(r["gz"] // dz))].append(r["speed"])
    out = {}
    for z, cells in acc.items():
        out[z] = [[round(t0 + i * tb, 1), round((j + 0.5) * dz, 1), round(float(np.mean(v)), 1), len(v)]
                  for (i, j), v in cells.items()]
    return {"t_step": round(tb, 1), "dz": dz, "max_z": max_z, "zones": out}


def outcomes(con, run_id, t0, t1):
    """Every tracked vehicle in the window, by class -> carriageway -> what
    happened to it: flagged for risk > stood still >= 10 s > slowed below
    5 km/h > moved freely (the first that applies)."""
    pts = con.execute("SELECT track_id, cls, zone, speed FROM track_points WHERE run_id=? AND t>=? AND t<?",
                      (run_id, t0, t1)).fetchall()
    tracks = defaultdict(lambda: {"cls": Counter(), "zone": Counter(), "minv": None, "n": 0})
    for r in pts:
        tr = tracks[r["track_id"]]
        tr["cls"][r["cls"]] += 1
        tr["zone"][r["zone"]] += 1
        tr["n"] += 1
        if r["speed"] is not None:
            tr["minv"] = r["speed"] if tr["minv"] is None else min(tr["minv"], r["speed"])
    flagged = {r[0] for r in con.execute("SELECT DISTINCT track_id FROM events WHERE run_id=? AND t>=? AND t<?",
                                         (run_id, t0, t1))}
    stopped = set()
    for r in con.execute("SELECT track_ids FROM stops WHERE run_id=? AND end_t>=? AND start_t<=?", (run_id, t0, t1)):
        stopped.update(json.loads(r[0] or "[]"))
    links = Counter()
    for tid, tr in tracks.items():
        if tr["n"] < 3:
            continue
        cls = tr["cls"].most_common(1)[0][0]
        zone = tr["zone"].most_common(1)[0][0]
        if tid in flagged:
            out = "Flagged for risk"
        elif tid in stopped:
            out = "Stood still 10 s+"
        elif tr["minv"] is not None and tr["minv"] < 5:
            out = "Slowed below 5 km/h"
        else:
            out = "Moved freely"
        links[(cls, zone, out)] += 1
    return [{"cls": c, "zone": z, "outcome": o, "n": n} for (c, z, o), n in links.items()]


def minutes(con, run_id, t0, t1, bucket=None):
    """One row per minute (or shorter step for short windows) with the five
    headline measures, for the heat strip."""
    span = max(1.0, t1 - t0)
    bucket = bucket or (60 if span > 600 else 20 if span > 120 else 5)
    s = series(con, run_id, t0, t1, bucket)
    rows = defaultdict(lambda: {"flow": 0, "speeds": [], "queue": 0, "occ": [], "flags": 0, "critical": 0})
    for z, pts in s.items():
        if z == "bus_bay":
            continue
        for p in pts:
            r = rows[p["t"]]
            r["flow"] += p["crossed"]
            if p["speed"] is not None:
                r["speeds"].append(p["speed"])
            r["queue"] = max(r["queue"], p["queue"])
            r["occ"].append(p["occupancy"])
    for e in con.execute("SELECT t, severity FROM events WHERE run_id=? AND t>=? AND t<?", (run_id, t0, t1)):
        b = int(e["t"] // bucket) * bucket
        rows[b]["flags"] += 1
        rows[b]["critical"] += e["severity"] == "CRITICAL"
    out = []
    for t in sorted(rows):
        r = rows[t]
        out.append({"t": t, "flow_per_hour": round(r["flow"] * 3600 / bucket),
                    "speed": round(float(np.mean(r["speeds"])), 1) if r["speeds"] else None,
                    "queue": r["queue"], "occupancy": round(float(np.mean(r["occ"])), 4) if r["occ"] else 0,
                    "flags": r["flags"], "critical": r["critical"]})
    return {"bucket": bucket, "rows": out}
