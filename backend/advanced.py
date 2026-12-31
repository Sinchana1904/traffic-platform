"""
Advanced traffic analytics, all computed from data the analyzer already
records (trajectory points in metres, per-second zone rows, risk events).
Every function takes a time window, like the rest of the dashboard.

  surrogate_safety   time-to-collision (TTC) and post-encroachment time (PET)
  interactions       which vehicle classes come into conflict with which
  risk_contour       risk density over distance along the road x time
  vector_field       mean direction and speed of travel on each patch of road
  state_transitions  how traffic moves between FREE / MODERATE / HEAVY
  recurrence         recurrence plot of bus-bay occupancy (do buses come in a rhythm?)
  trajectory_clusters  hierarchical clustering of how vehicles moved (dendrogram)
  forecast           next-minutes forecast with split-conformal prediction intervals
  change_points      Bayesian online change-point detection on traffic flow

Positions: gx = metres across the road (+ = right of the camera axis),
gz = metres along the road from the camera. Trajectory points are sampled
about twice a second, so TTC/PET are resolved to roughly 0.5 s.
"""
import json
import math
from collections import Counter, defaultdict

import numpy as np

import queries as Q

ROAD = ("carriageway_left", "carriageway_right")
LENGTH_M = {"car": 4.2, "two_wheeler": 2.0, "three_wheeler": 2.7, "van_lcv": 4.5, "bus": 11.0, "truck": 9.0}
VULNERABLE = {"two_wheeler", "three_wheeler"}

_CACHE = {}


import threading
_LOCK = threading.Lock()


def _cached(name, run_id, t0, t1, con, fn):
    """Results are cached per window; a live run's cache key includes how
    far analysis has got, so it refreshes as new data arrives."""
    done = con.execute("SELECT analysed_sec, status FROM runs WHERE id=?", (run_id,)).fetchone()
    if done["status"] == "processing":
        # While live, the window's end moves every second. These views take up
        # to a second each on a long run, so recompute them once per 15 s of
        # new video, not on every request.
        key = (name, run_id, round(t0), int(t1 // 15), "live")
    else:
        key = (name, run_id, round(t0), round(t1), done["status"])
    with _LOCK:
        hit = _CACHE.get(key)
    if hit is None:
        hit = fn()
        with _LOCK:
            if len(_CACHE) > 200:
                _CACHE.clear()
            _CACHE[key] = hit
    return hit


def _tracks(con, run_id, t0, t1):
    """tid -> dict(cls, zones Counter, pts: array [t, gx, gz, speed, x, y])"""
    rows = con.execute("SELECT track_id, t, cls, zone, gx, gz, speed, x, y FROM track_points "
                       "WHERE run_id=? AND t>=? AND t<? AND gx IS NOT NULL ORDER BY track_id, t", (run_id, t0, t1))
    tr = {}
    for r in rows:
        d = tr.get(r["track_id"])
        if d is None:
            d = tr[r["track_id"]] = {"cls": r["cls"], "zones": Counter(), "pts": []}
        d["zones"][r["zone"]] += 1
        d["cls"] = r["cls"]
        d["pts"].append((r["t"], r["gx"], r["gz"], r["speed"] if r["speed"] is not None else np.nan, r["x"], r["y"]))
    for d in tr.values():
        d["pts"] = np.array(d["pts"], float)
        d["zone"] = d["zones"].most_common(1)[0][0]
    return tr


def _velocities(p):
    """Velocity (vx, vz) in m/s at each sample, from neighbouring samples."""
    n = len(p)
    v = np.full((n, 2), np.nan)
    for i in range(n):
        a, b = max(0, i - 1), min(n - 1, i + 1)
        dt = p[b, 0] - p[a, 0]
        if b > a and 0.2 <= dt <= 2.5:
            v[i] = (p[b, 1:3] - p[a, 1:3]) / dt
    return v


# ---------------------------------------------------------------------------
# Surrogate safety: TTC and PET
# ---------------------------------------------------------------------------

def surrogate_safety(con, run_id, t0, t1):
    return _cached("ssam", run_id, t0, t1, con, lambda: _surrogate_safety(con, run_id, t0, t1))


def _surrogate_safety(con, run_id, t0, t1, lane_half_width=0.9, ttc_max=6.0, pet_max=5.0,
                      min_speed=10 / 3.6, min_closing=1.0, min_gap=0.5, min_cross_deg=20.0,
                      max_cross_deg=150.0, max_z=45.0):
    """Standard definitions, kept strict so side-by-side two-wheelers or
    vehicles standing at the stop are not counted:
      TTC - a MOVING vehicle (>= 10 km/h) following another in the same lane
            (centres within 0.9 m sideways) and closing in by >= 1 m/s:
            TTC = bumper gap / closing speed, seen on >= 2 samples;
      PET - two MOVING vehicles whose paths CROSS or MERGE (headings differ by
            20-150 degrees) over the same 1 m x 2 m patch: the time between the
            first leaving it and the second arriving.
    Only the first 45 m from the camera are used, where positions are precise
    enough (about +/-8%) for second-level measures."""
    tr = {k: v for k, v in _tracks(con, run_id, t0, t1).items() if len(v["pts"]) >= 3 and v["zone"] in ROAD}
    by_time = defaultdict(list)
    for tid, d in tr.items():
        p, v = d["pts"], _velocities(d["pts"])
        d["v"] = v
        for i in range(len(p)):
            # positions beyond max_z are too coarse for second-level safety measures
            if not np.isnan(v[i, 0]) and 0 < p[i, 2] < max_z:
                by_time[round(p[i, 0] * 2) / 2].append((tid, p[i, 1], p[i, 2], v[i, 0], v[i, 1]))
    ttc_pairs, seen = {}, Counter()
    for t, items in by_time.items():
        if len(items) < 2:
            continue
        for i in range(len(items)):
            for j in range(i + 1, len(items)):
                a, gxa, gza, vxa, vza = items[i]
                b, gxb, gzb, vxb, vzb = items[j]
                if tr[a]["zone"] != tr[b]["zone"] or abs(gxa - gxb) > lane_half_width:
                    continue
                direction = np.sign(vza + vzb)
                if direction == 0:
                    continue
                # follower = the one behind in the direction of travel
                if (gza - gzb) * direction < 0:
                    f, l = items[i], items[j]
                else:
                    f, l = items[j], items[i]
                vf, vl = f[4] * direction, l[4] * direction      # along-road speeds, + = forward
                if vf < min_speed or vf - vl < min_closing:
                    continue
                gap = abs(l[2] - f[2]) - 0.5 * (LENGTH_M.get(tr[l[0]]["cls"], 4.0) + LENGTH_M.get(tr[f[0]]["cls"], 4.0))
                if gap < min_gap:
                    continue
                ttc = gap / (vf - vl)
                if ttc > ttc_max:
                    continue
                key = (min(a, b), max(a, b))
                seen[key] += 1
                if key not in ttc_pairs or ttc < ttc_pairs[key]["ttc"]:
                    ttc_pairs[key] = {"t": float(t), "ttc": round(float(ttc), 2), "follower": tr[f[0]]["cls"],
                                      "leader": tr[l[0]]["cls"], "zone": tr[f[0]]["zone"],
                                      "speed": round(float(vf) * 3.6, 1), "gap_m": round(float(gap), 1),
                                      "gz": round(float(f[2]), 1)}
    ttc = sorted((c for k, c in ttc_pairs.items() if seen[k] >= 2), key=lambda c: c["ttc"])

    visits = defaultdict(list)
    for tid, d in tr.items():
        p, v = d["pts"], d["v"]
        for k in range(len(p) - 1):
            dt = p[k + 1, 0] - p[k, 0]
            if dt <= 0 or dt > 1.5 or np.isnan(v[k, 0]) or not (0 < p[k, 2] < max_z):
                continue
            sp = math.hypot(v[k, 0], v[k, 1])
            if sp < min_speed:
                continue
            heading = math.atan2(v[k, 0], v[k, 1])
            for s_ in np.linspace(0, 1, 6)[:-1]:
                tt = p[k, 0] + s_ * dt
                gx = p[k, 1] + s_ * (p[k + 1, 1] - p[k, 1])
                gz = p[k, 2] + s_ * (p[k + 1, 2] - p[k, 2])
                visits[(int(gx // 1.0), int(gz // 2.0))].append((tt, tid, heading))
    pet_pairs = {}
    for cell, vs in visits.items():
        if len(vs) < 2:
            continue
        spans = {}
        for tt, tid, hd in vs:
            s0 = spans.get(tid)
            spans[tid] = (tt, tt, hd) if s0 is None else (min(s0[0], tt), max(s0[1], tt), s0[2])
        order = sorted(spans.items(), key=lambda kv: kv[1][0])
        for (a, (ea, xa, ha)), (b, (eb, xb, hb)) in zip(order, order[1:]):
            dh = abs((math.degrees(ha - hb) + 180) % 360 - 180)
            pet = eb - xa
            # crossing or merging paths; near-opposite headings on a one-way
            # carriageway are tracking noise, not real conflicts
            if min_cross_deg <= dh <= max_cross_deg and 0.2 <= pet <= pet_max:
                key = (min(a, b), max(a, b))
                if key not in pet_pairs or pet < pet_pairs[key]["pet"]:
                    pet_pairs[key] = {"t": round(float(eb), 1), "pet": round(float(pet), 2), "first": tr[a]["cls"],
                                      "second": tr[b]["cls"], "zone": tr[b]["zone"],
                                      "angle": round(float(dh)), "gz": round((cell[1] + 0.5) * 2, 1)}
    pet = sorted(pet_pairs.values(), key=lambda c: c["pet"])
    return {
        "ttc": ttc[:600], "pet": pet[:600],
        "summary": {
            "vehicles": len(tr),
            "ttc_conflicts": int(sum(c["ttc"] < 3.0 for c in ttc)), "ttc_serious": int(sum(c["ttc"] < 1.5 for c in ttc)),
            "pet_conflicts": int(sum(c["pet"] < 2.0 for c in pet)), "pet_serious": int(sum(c["pet"] < 1.0 for c in pet)),
            "ttc_vulnerable_serious": int(sum(c["ttc"] < 1.5 and (c["follower"] in VULNERABLE or c["leader"] in VULNERABLE)
                                              for c in ttc)),
        },
        "thresholds": {"ttc_serious": 1.5, "ttc_conflict": 3.0, "pet_serious": 1.0, "pet_conflict": 2.0},
    }


def interactions(con, run_id, t0, t1):
    """Class-to-class conflict network: an edge per pair of classes, weighted
    by how many of their encounters had TTC < 3 s or PET < 2 s."""
    s = surrogate_safety(con, run_id, t0, t1)
    edges = Counter()
    for c in s["ttc"]:
        if c["ttc"] < 3.0:
            edges[tuple(sorted((c["follower"], c["leader"])))] += 1
    for c in s["pet"]:
        if c["pet"] < 2.0:
            edges[tuple(sorted((c["first"], c["second"])))] += 1
    nodes = Counter()
    for r in con.execute("SELECT cls, COUNT(DISTINCT track_id) n FROM track_points WHERE run_id=? AND t>=? AND t<? "
                         "GROUP BY cls", (run_id, t0, t1)):
        nodes[r["cls"]] = r["n"]
    return {"nodes": [{"cls": c, "vehicles": n} for c, n in nodes.items()],
            "edges": [{"a": a, "b": b, "conflicts": n} for (a, b), n in edges.items()]}


# ---------------------------------------------------------------------------
# Space-time risk and motion
# ---------------------------------------------------------------------------

def risk_contour(con, run, t0, t1, dz=2.0, tbins=40):
    scene = Q._scene_for(con, run)
    if scene is None or scene.ground is None:
        return None
    ev = con.execute("SELECT t, x, y, severity, zone FROM events WHERE run_id=? AND t>=? AND t<?",
                     (run["id"], t0, t1)).fetchall()
    tb = max(1.0, (t1 - t0) / tbins)
    nz = int(60 / dz)
    grid = np.zeros((tbins + 1, nz))
    w = {"CRITICAL": 3.0, "HIGH RISK": 2.0, "SPEEDING": 1.0}
    for e in ev:
        g = scene.ground.to_ground(e["x"], e["y"])
        if g is None or not (0 < g[1] < 60):
            continue
        grid[min(tbins, int((e["t"] - t0) // tb)), int(g[1] // dz)] += w.get(e["severity"], 1.0)
    try:
        from scipy.ndimage import gaussian_filter
        grid = gaussian_filter(grid, sigma=(1.0, 1.0))
    except ImportError:
        pass
    peak = np.unravel_index(int(np.argmax(grid)), grid.shape) if grid.max() > 0 else None
    return {"t0": t0, "t_step": round(tb, 1), "dz": dz, "grid": np.round(grid, 3).tolist(),
            "peak": None if peak is None else {"t": round(float(t0 + peak[0] * tb), 1), "gz": round(float((peak[1] + 0.5) * dz), 1)},
            "events": len(ev)}


def vector_field(con, run_id, t0, t1, cx=1.5, cz=3.0, max_z=45.0):
    tr = _tracks(con, run_id, t0, t1)
    acc = defaultdict(lambda: [0.0, 0.0, 0])
    for d in tr.values():
        if d["zone"] not in ROAD and d["zone"] != "bus_bay":
            continue
        p, v = d["pts"], _velocities(d["pts"])
        for i in range(len(p)):
            if np.isnan(v[i, 0]) or not (0 < p[i, 2] < max_z):
                continue
            c = acc[(int(p[i, 1] // cx), int(p[i, 2] // cz))]
            c[0] += v[i, 0]
            c[1] += v[i, 1]
            c[2] += 1
    cells = []
    for (i, j), (sx, sz, n) in acc.items():
        if n < 4:
            continue
        vx, vz = sx / n, sz / n
        cells.append({"gx": round((i + 0.5) * cx, 2), "gz": round((j + 0.5) * cz, 2), "vx": round(float(vx), 2),
                      "vz": round(float(vz), 2), "speed": round(math.hypot(vx, vz) * 3.6, 1), "n": int(n)})
    return {"cx": cx, "cz": cz, "cells": cells}


# ---------------------------------------------------------------------------
# States, rhythm, behaviour
# ---------------------------------------------------------------------------

STATES = ("FREE", "MODERATE", "HEAVY")


def state_transitions(con, run_id, t0, t1):
    out = {}
    for z in ROAD:
        seq = [r["state"] for r in con.execute("SELECT state FROM seconds WHERE run_id=? AND zone=? AND t>=? AND t<? "
                                               "ORDER BY t", (run_id, z, int(t0), int(math.ceil(t1))))]
        if len(seq) < 10:
            continue
        m = np.zeros((3, 3))
        for a, b in zip(seq, seq[1:]):
            m[STATES.index(a), STATES.index(b)] += 1
        # mean length of an unbroken spell in each state
        spells = defaultdict(list)
        cur, n = seq[0], 1
        for s in seq[1:]:
            if s == cur:
                n += 1
            else:
                spells[cur].append(n)
                cur, n = s, 1
        spells[cur].append(n)
        rows = m.sum(1, keepdims=True)
        p = np.divide(m, rows, out=np.zeros_like(m), where=rows > 0)
        out[z] = {"counts": m.astype(int).tolist(), "prob": np.round(p, 4).tolist(),
                  "share": {s: round(seq.count(s) / len(seq), 3) for s in STATES},
                  "mean_spell_s": {s: round(float(np.mean(spells[s])), 1) if spells[s] else None for s in STATES},
                  "spells": {s: len(spells[s]) for s in STATES}}
    return {"states": STATES, "zones": out}


def recurrence(con, run_id, t0, t1, bucket=10):
    """Recurrence plot of bus-bay occupancy: cell (i, j) is filled when the
    bay looked the same at times i and j. Diagonal stripes = a rhythm."""
    s = Q.series(con, run_id, t0, t1, bucket).get("bus_bay", [])
    if len(s) < 12:
        return None
    x = np.array([p["vehicles"] for p in s])
    eps = max(0.25, 0.25 * float(np.std(x)))
    rec = (np.abs(x[:, None] - x[None, :]) <= eps).astype(int)
    # dominant period from the autocorrelation of the series
    xc = x - x.mean()
    ac = np.correlate(xc, xc, "full")[len(xc) - 1:]
    ac = ac / ac[0] if ac[0] else ac
    lag = None
    for k in range(2, min(len(ac) - 1, 60)):
        if ac[k] > ac[k - 1] and ac[k] >= ac[k + 1] and ac[k] > 0.15:
            lag = k
            break
    return {"t": [p["t"] for p in s], "values": x.round(2).tolist(), "matrix": rec.tolist(), "bucket": bucket,
            "eps": round(eps, 2), "period_s": None if lag is None else lag * bucket,
            "period_strength": None if lag is None else round(float(ac[lag]), 2),
            "recurrence_rate": round(float(rec.mean()), 3)}


def trajectory_clusters(con, run_id, t0, t1, k=6):
    """Hierarchical (Ward) clustering of vehicles by HOW they moved, cut into
    k behaviour groups; returns the top of the dendrogram above those groups."""
    from scipy.cluster.hierarchy import linkage, fcluster, to_tree
    tr = _tracks(con, run_id, t0, t1)
    feats, meta = [], []
    for tid, d in tr.items():
        p = d["pts"]
        if len(p) < 4 or p[-1, 0] - p[0, 0] < 1.5:
            continue
        sp = p[:, 3][~np.isnan(p[:, 3])]
        still = 0.0
        for a, b in zip(p, p[1:]):
            if math.hypot(b[1] - a[1], b[2] - a[2]) / max(1e-6, b[0] - a[0]) < 0.8:
                still += b[0] - a[0]
        bay = d["zones"].get("bus_bay", 0) / max(1, sum(d["zones"].values()))
        feats.append([float(np.mean(sp)) if len(sp) else 0.0, still, abs(p[-1, 1] - p[0, 1]),
                      abs(p[-1, 2] - p[0, 2]), bay])
        meta.append({"cls": d["cls"], "zone": d["zone"]})
    n = len(feats)
    if n < k * 3:
        return None
    X = np.array(feats)
    Xs = (X - X.mean(0)) / np.where(X.std(0) > 1e-9, X.std(0), 1)
    Z = linkage(Xs, "ward")
    labels = fcluster(Z, k, "maxclust")
    root = to_tree(Z)
    cut = 2 * n - 1 - (k - 1)      # node ids >= cut are the last k-1 merges

    def leaves(node):
        return node.pre_order(lambda x: x.id)

    def describe(idx):
        f = X[idx].mean(0)
        cls = Counter(meta[i]["cls"] for i in idx).most_common(2)
        zone = Counter(meta[i]["zone"] for i in idx).most_common(1)[0][0]
        if f[1] > 8:
            name = "Stopped / waiting"
        elif f[4] > 0.4:
            name = "Pulled into the bus bay"
        elif f[2] > 2.5:
            name = "Changed lanes / weaved"
        elif f[0] >= 28:
            name = "Fast through traffic"
        elif f[0] < 14:
            name = "Slow, stop-and-go"
        else:
            name = "Steady through traffic"
        return {"name": name, "vehicles": len(idx), "mean_speed": round(float(f[0]), 1),
                "still_s": round(float(f[1]), 1), "lateral_m": round(float(f[2]), 1),
                "distance_m": round(float(f[3]), 1), "bus_bay_share": round(float(f[4]), 2),
                "main_classes": [c for c, _ in cls], "zone": zone}

    def build(node):
        if node.id < cut or node.is_leaf():
            idx = leaves(node)
            return {"group": describe(idx), "value": len(idx)}
        return {"height": round(float(node.dist), 2), "children": [build(node.get_left()), build(node.get_right())],
                "value": node.count}

    tree = build(root)
    return {"vehicles": n, "k": k, "tree": tree,
            "features": ["mean speed (km/h)", "time standing still (s)", "sideways movement (m)",
                         "distance travelled (m)", "share of time in the bus bay"]}


# ---------------------------------------------------------------------------
# Forecast with conformal intervals, and change points
# ---------------------------------------------------------------------------

def forecast(con, run_id, t0, t1, bucket=10, lags=6, horizon=12, alpha=0.1):
    """Vehicles on the road, `horizon` steps ahead of the window's end, from a
    linear autoregressive model (last `lags` steps). Intervals are split-
    conformal: the model is fitted on the first 60% of the history and the
    (1 - alpha) quantile of its errors on the last 40% sets each horizon's
    band - no distribution is assumed, and the stated coverage is checked."""
    s = Q.series(con, run_id, max(0, t1 - 3600), t1, bucket)
    by_t = defaultdict(float)
    for z, pts in s.items():
        if z in ROAD:
            for p in pts:
                by_t[p["t"]] += p["vehicles"]
    ts = sorted(by_t)
    y = np.array([by_t[t] for t in ts])
    if len(y) < lags + 30:
        return {"ok": False, "need_steps": lags + 30, "have_steps": len(y), "bucket": bucket}

    def design(seq):
        X = np.array([seq[i - lags:i] for i in range(lags, len(seq))])
        return np.hstack([X, np.ones((len(X), 1))]), seq[lags:]

    split = int(len(y) * 0.6)
    X, target = design(y[:split])
    beta, *_ = np.linalg.lstsq(X, target, rcond=None)

    def roll(hist, h):
        h_list, cur = [], list(hist[-lags:])
        for _ in range(h):
            nxt = float(np.dot(np.r_[cur[-lags:], 1.0], beta))
            nxt = max(0.0, nxt)
            h_list.append(nxt)
            cur.append(nxt)
        return h_list

    errs = defaultdict(list)
    for i in range(max(split, lags), len(y) - 1):
        pred = roll(y[:i], min(horizon, len(y) - i))
        for h, pv in enumerate(pred, start=1):
            errs[h].append(abs(y[i + h - 1] - pv))
    qs = {}
    for h in range(1, horizon + 1):
        e = np.sort(errs.get(h) or errs[max(errs)])
        n = len(e)
        qs[h] = float(e[min(n - 1, int(math.ceil((n + 1) * (1 - alpha))) - 1)])
    cover = [float(np.mean(np.array(errs[h]) <= qs[h])) for h in errs if errs[h]]
    future = roll(y, horizon)
    last_t = ts[-1]
    return {
        "ok": True, "bucket": bucket, "alpha": alpha,
        "history": [[t, round(v, 2)] for t, v in zip(ts[-60:], y[-60:])],
        "forecast": [{"t": last_t + h * bucket, "mean": round(v, 2), "lo": round(max(0.0, v - qs[h]), 2),
                      "hi": round(v + qs[h], 2)} for h, v in enumerate(future, start=1)],
        "calibration_coverage": round(float(np.mean(cover)), 3) if cover else None,
        "calibration_points": len(errs.get(1, [])),
        "mae_1step": round(float(np.mean(errs[1])), 2) if errs.get(1) else None,
    }


def change_points(con, run_id, t0, t1, bucket=30, hazard=1 / 20.0):
    """Bayesian online change-point detection (Adams & MacKay 2007) on traffic
    flow per `bucket` s, with a Normal-Gamma prior. A change point is declared
    where the most probable 'run length' (time since the last change) drops
    back to near zero."""
    s = Q.series(con, run_id, t0, t1, bucket)
    by_t = defaultdict(float)
    for z, pts in s.items():
        if z in ROAD:
            for p in pts:
                by_t[p["t"]] += p["crossed"] * 3600 / bucket
    ts = sorted(by_t)
    x = np.array([by_t[t] for t in ts])
    if len(x) < 10:
        return {"points": [], "segments": [], "bucket": bucket}
    xs = (x - x.mean()) / (x.std() if x.std() > 0 else 1)
    T = len(xs)
    R = np.zeros((T + 1, T + 1))
    R[0, 0] = 1.0
    mu0, kappa0, a0, b0 = 0.0, 1.0, 1.0, 1.0
    mu, kappa, a, b = np.array([mu0]), np.array([kappa0]), np.array([a0]), np.array([b0])
    map_rl = []
    for t, xt in enumerate(xs):
        # Student-t predictive
        df = 2 * a
        scale = np.sqrt(b * (kappa + 1) / (a * kappa))
        z = (xt - mu) / scale
        from math import lgamma
        logp = np.array([lgamma((d + 1) / 2) - lgamma(d / 2) - 0.5 * np.log(d * np.pi) - np.log(sc)
                         - (d + 1) / 2 * np.log1p(zz * zz / d) for d, sc, zz in zip(df, scale, z)])
        pred = np.exp(logp)
        growth = R[t, :t + 1] * pred * (1 - hazard)
        cp = float(np.sum(R[t, :t + 1] * pred * hazard))
        R[t + 1, 1:t + 2] = growth
        R[t + 1, 0] = cp
        tot = R[t + 1, :t + 2].sum()
        if tot > 0:
            R[t + 1, :t + 2] /= tot
        map_rl.append(int(np.argmax(R[t + 1, :t + 2])))
        mu = np.r_[mu0, (kappa * mu + xt) / (kappa + 1)]
        b = np.r_[b0, b + kappa * (xt - mu[1:]) ** 2 / (2 * (kappa + 1))]
        a = np.r_[a0, a + 0.5]
        kappa = np.r_[kappa0, kappa + 1]
    cps = []
    for t in range(2, T):
        if map_rl[t] <= 2 and map_rl[t - 1] >= 4:
            cps.append(t - map_rl[t])
    cps = sorted(set(c for c in cps if 1 <= c < T))
    bounds = [0] + cps + [T]
    segs = [{"from": ts[s0], "to": ts[e - 1] + bucket, "mean_flow": round(float(x[s0:e].mean()))}
            for s0, e in zip(bounds, bounds[1:]) if e > s0]
    return {"bucket": bucket, "points": [{"t": ts[c], "before": round(float(x[max(0, c - 3):c].mean())),
                                          "after": round(float(x[c:c + 3].mean()))} for c in cps],
            "segments": segs}
