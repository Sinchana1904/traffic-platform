"""
Calibration-free analytics for uploaded videos: stopped/parked vehicles and
road occupancy. Pure numpy/OpenCV, no detector or tracker imports, so it is
used by upload_analyzer.py (inside the traffic-cv environment) and can be
tested on its own.

Everything here is measured in PIXELS and SECONDS only. Neither needs a
camera calibration:
  * "stopped" means a tracked vehicle's ground point stayed inside a small
    circle -- sized relative to the vehicle's own box, so a distant car and a
    near one are judged alike -- for at least N seconds;
  * "occupancy" is the share of analysed frames in which some vehicle stood
    on a given patch of the image.

All positions are expected in REFERENCE-frame coordinates (the first frame),
i.e. after camera-motion compensation; otherwise a drifting hand-held camera
would make a parked car look like it moved, splitting one long stop into
several short ones.
"""

import numpy as np
import cv2


# ---------------------------------------------------------------------------
# Stopped / parked vehicles
# ---------------------------------------------------------------------------

def detect_stops(points, fps, stop_min_sec=10.0, parked_min_sec=60.0,
                 radius_frac=0.3, min_radius_px=5.0, outlier_tolerance=3):
    """
    points: list of (frame_idx, x, y, box_width) for ONE track, any order,
            with (x, y) the box's bottom-centre (where the vehicle meets the
            road) in reference-frame pixels.

    Returns a list of stops, each a dict:
        start_frame, end_frame, start_sec, end_sec, duration_sec,
        x, y (median position), kind ("parked" | "stopped"),
        open_start / open_end -- True when the stop was already under way when
        the track was first seen, or still under way when it was last seen;
        the duration is then a LOWER bound.

    A stop is a run of samples that stay within a radius of an anchor
    position. The anchor is the median of the run's first few samples (one
    jittery box cannot set it), the radius scales with the vehicle's box
    width, and up to `outlier_tolerance` consecutive samples may stray (a
    detection glitch, a pedestrian brushing the box) without ending the stop.
    """
    if len(points) < 2:
        return []
    pts = np.array(sorted(points), dtype=float)          # frame, x, y, w
    frames, xy, widths = pts[:, 0], pts[:, 1:3], pts[:, 3]
    n = len(pts)
    first_frame, last_frame = frames[0], frames[-1]
    stops = []
    i = 0
    while i < n:
        head = slice(i, min(i + 5, n))
        anchor = np.median(xy[head], axis=0)
        radius = max(min_radius_px, radius_frac * float(np.median(widths[head])))
        last_in, misses, j = i, 0, i
        while j < n:
            if np.hypot(*(xy[j] - anchor)) <= radius:
                last_in, misses = j, 0
            else:
                misses += 1
                if misses > outlier_tolerance:
                    break
            j += 1
        duration = (frames[last_in] - frames[i]) / fps
        if duration >= stop_min_sec:
            inliers = [k for k in range(i, last_in + 1)
                       if np.hypot(*(xy[k] - anchor)) <= radius]
            pos = np.median(xy[inliers], axis=0)
            stops.append({
                "box_w": round(float(np.median(widths[inliers])), 1),
                "start_frame": int(frames[i]), "end_frame": int(frames[last_in]),
                "start_sec": round(frames[i] / fps, 2), "end_sec": round(frames[last_in] / fps, 2),
                "duration_sec": round(duration, 1),
                "x": round(float(pos[0]), 1), "y": round(float(pos[1]), 1),
                "kind": "parked" if duration >= parked_min_sec else "stopped",
                "open_start": bool(frames[i] == first_frame),
                "open_end": bool(frames[last_in] == last_frame),
            })
            i = last_in + 1
        else:
            i += 1
    return stops


def merge_same_spot(stops, max_gap_sec=30.0, radius_frac=0.3, min_radius_px=5.0,
                    max_overlap_sec=2.0):
    """
    Stitches stops that are really ONE stationary vehicle seen by several
    track ids.

    Why: a parked car that other traffic keeps driving in front of is lost by
    the tracker and re-found under a new id each time. On clip 1 one white car
    parked for the whole video came out as four stops by four "vehicles",
    the longest only 87 s. Here such pieces are joined when they are:
      * the same (stabilized) class,
      * at the same spot -- within the stop radius of each other,
      * a re-sighting -- the later piece's track was born already still,
        which a re-found parked car is and a newly arriving car is not,
      * back to back -- the later one starts no more than `max_gap_sec`
        after the earlier one ends, and they do not overlap by more than
        `max_overlap_sec` (two different vehicles standing side by side
        DO overlap in time, so they are never joined).

    Each result is an episode: start/end of the whole span, `duration_sec`
    = the span, `observed_sec` = the time it was actually seen still, the
    track ids and the individual sightings ("pieces").
    """
    episodes = []
    for st in sorted(stops, key=lambda s: s["start_sec"]):
        best = None
        # Only a piece whose track was BORN already standing still can be a
        # re-sighting: a re-found parked car never moved, while a different car
        # arriving at the same spot (the next one at a signal) drives in first.
        candidates = episodes if st.get("open_start") else []
        for ep in candidates:
            if ep["vehicle_class"] != st["vehicle_class"]:
                continue
            gap = st["start_sec"] - ep["end_sec"]
            if gap > max_gap_sec or gap < -max_overlap_sec:
                continue
            radius = max(min_radius_px, radius_frac * max(ep["box_w"], st.get("box_w", 0.0)))
            if np.hypot(st["x"] - ep["x"], st["y"] - ep["y"]) > radius:
                continue
            if best is None or gap < best[0]:
                best = (gap, ep)
        if best is None:
            episodes.append({**st, "track_ids": [st["track_id"]],
                             "pieces": [(st["start_sec"], st["end_sec"])],
                             "observed_sec": st["duration_sec"]})
            continue
        ep = best[1]
        ep["track_ids"].append(st["track_id"])
        ep["pieces"].append((st["start_sec"], st["end_sec"]))
        ep["observed_sec"] = round(ep["observed_sec"] + st["duration_sec"], 1)
        n = len(ep["pieces"])
        ep["x"] = round((ep["x"] * (n - 1) + st["x"]) / n, 1)
        ep["y"] = round((ep["y"] * (n - 1) + st["y"]) / n, 1)
        ep["box_w"] = max(ep["box_w"], st.get("box_w", 0.0))
        if st["end_sec"] >= ep["end_sec"]:
            ep["end_sec"], ep["end_frame"], ep["open_end"] = st["end_sec"], st["end_frame"], st["open_end"]
        ep["duration_sec"] = round(ep["end_sec"] - ep["start_sec"], 1)
    return episodes


def classify_episodes(episodes, parked_min_sec):
    for ep in episodes:
        ep["kind"] = "parked" if ep["duration_sec"] >= parked_min_sec else "stopped"
        ep["piece_count"] = len(ep["pieces"])
    return episodes


def _distinct_vehicles(stops):
    """
    Vehicles, not stops: stitched episodes that share a track id are one
    vehicle (it stopped twice), and one episode can span several ids (the same
    vehicle re-found). Union-find over the ids each episode carries.
    """
    parent = {}

    def find(a):
        while parent.setdefault(a, a) != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for st in stops:
        ids = st.get("track_ids") or [st.get("track_id")]
        for other in ids[1:]:
            parent[find(other)] = find(ids[0])
        find(ids[0])
    return len({find(a) for a in parent})


def summarize_stops(stops):
    """Aggregate figures over all stops (each stop dict carries 'vehicle_class')."""
    if not stops:
        return {"count": 0, "parked_count": 0, "stopped_count": 0, "vehicles": 0,
                "by_class": {}, "longest_sec": 0.0, "median_sec": 0.0,
                "total_vehicle_seconds": 0.0, "lower_bound_count": 0}
    dur = [s["duration_sec"] for s in stops]
    by_class = {}
    for s in stops:
        by_class[s["vehicle_class"]] = by_class.get(s["vehicle_class"], 0) + 1
    return {
        "count": len(stops),
        "parked_count": sum(s["kind"] == "parked" for s in stops),
        "stopped_count": sum(s["kind"] == "stopped" for s in stops),
        "vehicles": _distinct_vehicles(stops),
        "track_ids": sum(len(s.get("track_ids", [s.get("track_id")])) for s in stops),
        "stitched": sum(len(s.get("pieces", [])) > 1 for s in stops),
        "by_class": by_class,
        "longest_sec": round(max(dur), 1),
        "median_sec": round(float(np.median(dur)), 1),
        "total_vehicle_seconds": round(sum(dur), 1),
        "lower_bound_count": sum(s["open_start"] or s["open_end"] for s in stops),
    }


# ---------------------------------------------------------------------------
# Occupancy
# ---------------------------------------------------------------------------

class OccupancyGrid:
    """
    Counts, per grid cell, the frames in which a vehicle stood there.

    Only the LOWER part of each box is marked: from a raised camera a box
    covers the vehicle's body and roof as well as the road beneath it, so the
    full box would smear occupancy "upwards" onto road the vehicle never
    touched. The bottom `footprint_frac` of the box approximates its
    footprint. A cell counts once per frame however many vehicles overlap it,
    so the result reads as "share of time this spot was occupied".
    """

    def __init__(self, width, height, cell_px=8, footprint_frac=0.4):
        self.cell = int(cell_px)
        self.gw = int(np.ceil(width / self.cell))
        self.gh = int(np.ceil(height / self.cell))
        self.footprint_frac = footprint_frac
        self.counts = np.zeros((self.gh, self.gw), dtype=np.uint32)
        self.frames = 0

    def add_frame(self, boxes):
        """boxes: iterable of (x1, y1, x2, y2) in reference-frame pixels."""
        mask = np.zeros((self.gh, self.gw), dtype=np.uint8)
        for x1, y1, x2, y2 in boxes:
            top = y2 - self.footprint_frac * (y2 - y1)
            c0, c1 = int(np.floor(x1 / self.cell)), int(np.ceil(x2 / self.cell))
            r0, r1 = int(np.floor(top / self.cell)), int(np.ceil(y2 / self.cell))
            c0, r0 = max(c0, 0), max(r0, 0)
            c1, r1 = min(c1, self.gw), min(r1, self.gh)
            if c1 > c0 and r1 > r0:
                mask[r0:r1, c0:c1] = 1
        self.counts += mask
        self.frames += 1

    def fraction(self):
        if self.frames == 0:
            return np.zeros_like(self.counts, dtype=np.float32)
        return (self.counts / float(self.frames)).astype(np.float32)


def occupancy_hotspots(frac, cell_px, frame_w, frame_h, top_n=5, min_share=0.05):
    """
    The busiest patches of the image, as plain-language regions plus their
    share of time occupied -- the form the AI explanation and the page's
    caption can quote without anyone reading a heatmap by eye.
    """
    if frac.size == 0 or float(frac.max()) <= 0:
        return []
    smooth = cv2.GaussianBlur(frac, (0, 0), 1.5)
    work = smooth.copy()
    spots = []
    for _ in range(top_n):
        r, c = np.unravel_index(int(np.argmax(work)), work.shape)
        share = float(frac[max(r - 1, 0):r + 2, max(c - 1, 0):c + 2].max())
        if share < min_share:
            break
        x, y = (c + 0.5) * cell_px, (r + 0.5) * cell_px
        spots.append({"x": round(x), "y": round(y), "occupied_share": round(share, 3),
                      "region": describe_region(x, y, frame_w, frame_h)})
        # Suppress a neighbourhood wider than a near vehicle (~120 px), so one
        # parked car is one hotspot, not two adjacent ones along its length.
        k = max(6, int(round(120 / cell_px)))
        work[max(r - k, 0):r + k + 1, max(c - k, 0):c + k + 1] = 0
    return spots


def describe_region(x, y, w, h):
    """'lower-left', 'middle-centre', ... of the frame -- never a place name."""
    col = "left" if x < w / 3 else ("right" if x > 2 * w / 3 else "centre")
    row = "upper" if y < h / 3 else ("lower" if y > 2 * h / 3 else "middle")
    return f"{row}-{col} of the frame"
