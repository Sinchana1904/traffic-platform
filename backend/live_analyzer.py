"""
Live analyzer: turns a video stream (or a file played as one) into per-second
traffic data in the database, while it plays.

    python live_analyzer.py --run-id 3 --source rtsp://localhost:8554/run3 \
        --scene ../scenes/bus_stop_junction.json --model final_detector_uvh26.pt \
        --db ../data/traffic.db --mode live

Modes
  live : keep up with the stream. A reader thread always holds the NEWEST
         frame; if analysis falls behind, old frames are dropped instead of
         queuing, so the dashboard never lags further and further behind.
         A file opened in live mode is paced at 1x, exactly like a stream.
  fast : read a file as quickly as possible, analysing every Nth frame.

Every second of VIDEO time the analyzer writes, per road zone, one row to
`seconds` (vehicles, queue, speed, congestion state, occupancy, line
crossings, class mix), plus any risk events, stops and sampled trajectory
points. Each analysed frame also refreshes runs/<id>/live.jpg and
runs/<id>/tracks.json, which the dashboard overlays as the live feed.

All positions are in REFERENCE-frame pixels (the first frame), after camera
motion compensation, so zones, heatmaps and trajectories stay put even if
the camera drifts.
"""
import argparse
import json
import os
import sys
import threading
import time
from collections import Counter, defaultdict, deque
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import db as dbm
from camera_geometry import CameraStabilizer
from scene import Scene
from upload_metrics import OccupancyGrid, detect_stops, merge_same_spot, classify_episodes

CLASS_NAMES = ["car", "two_wheeler", "three_wheeler", "van_lcv", "bus", "truck"]
VULNERABLE = {"two_wheeler", "three_wheeler"}


# ---------------------------------------------------------------------------
# Frame source
# ---------------------------------------------------------------------------

class FrameSource:
    """Yields (frame_no, frame). In live mode a thread keeps only the newest
    frame (a file is paced at its own fps); in fast mode frames are read in
    order and every `stride`-th is returned."""

    def __init__(self, source, mode, analyse_fps, end_trim_sec=0.0, reconnect=True, loop=False):
        self.source, self.mode = source, mode
        self.loop = loop and mode == "live"
        self.is_stream = "://" in str(source)
        self.reconnect = reconnect and self.is_stream
        self.cap = self._open()
        self.fps = self.cap.get(cv2.CAP_PROP_FPS) or 25.0
        if self.fps > 120 or self.fps < 1:
            self.fps = 25.0
        self.width = int(self.cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        self.height = int(self.cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        n = int(self.cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        self.total_frames = max(0, n - int(end_trim_sec * self.fps)) if n > 0 and not self.is_stream else 0
        self.stride = max(1, round(self.fps / analyse_fps))
        self._latest = None
        self._n = 0
        self._done = False
        self._lock = threading.Lock()
        self._new = threading.Event()
        self.status = "ok"
        if mode == "live":
            threading.Thread(target=self._reader, daemon=True).start()

    def _open(self):
        cap = cv2.VideoCapture(self.source)
        if not cap.isOpened():
            raise RuntimeError(f"could not open {self.source}")
        return cap

    @property
    def duration_sec(self):
        if self.loop:
            return None                     # a looping demo has no end
        return self.total_frames / self.fps if self.total_frames else None

    def _reader(self):
        t0 = time.time()
        pass_n = 0                          # frames read in the current pass of the file
        while not self._done:
            ok, frame = self.cap.read()
            end_of_pass = not ok or (self.total_frames and pass_n >= self.total_frames)
            if end_of_pass and self.loop and not self.is_stream:
                # start the file again; video time keeps counting up, so the
                # dashboard simply carries on as if the camera never stopped
                self.cap.release()
                self.cap = self._open()
                pass_n = 0
                continue
            if end_of_pass:
                if self.reconnect:
                    self.status = "reconnecting"
                    time.sleep(1.0)
                    try:
                        self.cap.release()
                        self.cap = self._open()
                        self.status = "ok"
                    except RuntimeError:
                        pass
                    continue
                self._done = True
                self._new.set()
                return
            self._n += 1
            pass_n += 1
            with self._lock:
                self._latest = (self._n, frame)
            self._new.set()
            if not self.is_stream:              # pace a file at 1x
                lag = t0 + self._n / self.fps - time.time()
                if lag > 0:
                    time.sleep(lag)

    def __iter__(self):
        if self.mode == "live":
            last = 0
            while True:
                self._new.wait(timeout=5)
                self._new.clear()
                with self._lock:
                    item = self._latest
                if item is None:
                    if self._done:
                        return
                    continue
                # analyse at most `analyse_fps`: skip if not enough new frames
                if item[0] - last >= self.stride or (self._done and item[0] > last):
                    last = item[0]
                    yield item
                if self._done and last >= self._n:
                    return
        else:
            n = 0
            while True:
                ok, frame = self.cap.read()
                if not ok:
                    return
                n += 1
                if self.total_frames and n > self.total_frames:
                    return
                if (n - 1) % self.stride == 0:
                    yield n, frame

    def stop(self):
        self._done = True


# ---------------------------------------------------------------------------
# Per-track state
# ---------------------------------------------------------------------------

class Track:
    __slots__ = ("tid", "votes", "hist", "first_t", "last_t", "zone", "over", "last_event_t",
                 "anchor", "anchor_t", "box_w", "points", "last_y", "counted", "speed", "parked_at", "parked_end")

    def __init__(self, tid, t):
        self.tid, self.first_t, self.last_t = tid, t, t
        self.votes = Counter()
        self.hist = deque(maxlen=40)          # (t, x_ref, y_ref, gx, gz)
        self.zone = None
        self.over = 0                         # consecutive over-limit samples
        self.last_event_t = -1e9
        self.anchor, self.anchor_t, self.box_w = None, t, 0.0
        self.parked_at, self.parked_end = None, None   # last spot it stood still >= 2 s
        self.points = []                      # (frame_no, x, y, box_w) for final stop pass
        self.last_y = None
        self.counted = False
        self.speed = None

    @property
    def cls(self):
        return self.votes.most_common(1)[0][0] if self.votes else "car"


def measure_speed(tr, ground, now, window=1.0, min_age=1.2, min_disp_px=4.0):
    """km/h over the last ~`window` s of this track, or None if not measurable.
    Gates (as in risk_detection.py): track must be old enough, have moved
    visibly, and be where one pixel is a small distance (ground.reliable)."""
    if ground is None or now - tr.first_t < min_age or len(tr.hist) < 3:
        return None
    t1, x1, y1, g1x, g1z = tr.hist[-1]
    old = None
    for h in tr.hist:
        if t1 - h[0] <= window + 1e-6:
            old = h
            break
    if old is None or t1 - old[0] < 0.4:
        return None
    t0, x0, y0, g0x, g0z = old
    if np.hypot(x1 - x0, y1 - y0) < min_disp_px or not ground.reliable(y1):
        return None
    if g0x is None or g1x is None:
        return None
    v = np.hypot(g1x - g0x, g1z - g0z) / (t1 - t0) * 3.6
    return float(v) if v <= 120 else None


# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", type=int, required=True)
    ap.add_argument("--source", required=True)
    ap.add_argument("--scene", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--db", required=True)
    ap.add_argument("--mode", choices=["live", "fast"], default="live")
    ap.add_argument("--analyse-fps", type=float, default=10.0)
    ap.add_argument("--conf", type=float, default=0.35)
    ap.add_argument("--runs-dir", default=None)
    ap.add_argument("--device", default=None, help="e.g. 0 for the GPU, cpu")
    ap.add_argument("--imgsz", type=int, default=None)
    ap.add_argument("--loop", action="store_true", help="live mode: restart the file at its end until stopped")
    ap.add_argument("--max-seconds", type=float, default=None, help="stop after this much video (testing)")
    args = ap.parse_args()

    if not Path(args.model).exists():
        # never let the detector library go looking for it online: it would
        # wait forever for a file that only exists on this computer
        raise FileNotFoundError(f"detector weights not found: {args.model} - copy final_detector_uvh26.pt into the backend folder")
    from ultralytics import YOLO
    import supervision as sv
    from trackers import ByteTrackTracker

    con = dbm.connect(args.db)
    run_id = args.run_id
    runs_dir = Path(args.runs_dir or Path(args.db).parent / "runs") / str(run_id)
    runs_dir.mkdir(parents=True, exist_ok=True)

    with open(args.scene, encoding="utf-8") as f:
        scene_data = json.load(f)
    # The scene's end-trim (e.g. the camera moving as recording was stopped)
    # belongs to ONE recording, so it applies only to that file.
    trim = scene_data.get("trim_end_sec", 0.0) if scene_data.get("source_video", "\0") in str(args.source) else 0.0
    src = FrameSource(args.source, args.mode, args.analyse_fps, end_trim_sec=trim, loop=args.loop)
    scene = Scene(scene_data, src.width, src.height)
    P = scene.params
    fps = src.fps
    dbm.clear_run_data(con, run_id)
    con.execute("UPDATE runs SET status='processing', fps=?, width=?, height=?, duration_sec=?, "
                "calibrated=?, started_at=?, analysed_sec=0, frames_analysed=0, error=NULL WHERE id=?",
                (fps, src.width, src.height, src.duration_sec, int(scene.calibrated), time.time(), run_id))
    con.commit()

    import torch
    print(f"[start] video {src.width}x{src.height} @ {fps:.1f} fps, mode={args.mode}, loop={args.loop}, "
          f"calibrated={scene.calibrated}, torch {torch.__version__}, CUDA available={torch.cuda.is_available()}, "
          f"device={args.device or 'auto'}", flush=True)
    t_load = time.time()
    model = YOLO(args.model)
    # lost_track_buffer is in "30 fps frames": 150 = 5 s of video before the
    # tracker gives up on a hidden vehicle (the default, 30, is only 1 s)
    tracker = ByteTrackTracker(minimum_consecutive_frames=2, frame_rate=fps / src.stride, lost_track_buffer=150)
    print(f"[start] detector loaded in {time.time() - t_load:.1f} s", flush=True)
    tracks = {}
    alias = {}            # tracker id -> the id the vehicle had before it was hidden
    reid_count = 0
    COMPATIBLE = {"car": {"car", "van_lcv"}, "van_lcv": {"van_lcv", "car"}, "three_wheeler": {"three_wheeler"},
                  "two_wheeler": {"two_wheeler"}, "bus": {"bus", "truck"}, "truck": {"truck", "bus"}}

    def reidentify(rx, ry, cname, box_w, now, taken):
        """A vehicle that was standing still and then vanished (a bus passed in
        front of it) and a 'new' vehicle that appears at the same spot within
        60 s are the same vehicle: give it back its old id, so its waiting
        time continues and it is not counted twice."""
        best, best_d = None, None
        for tr in tracks.values():
            gone = now - tr.last_t
            if not (0.3 < gone <= 60.0) or tr.tid in taken or tr.anchor is None:
                continue
            if cname not in COMPATIBLE.get(tr.cls, {tr.cls}):
                continue
            spots = []
            if tr.last_t - tr.anchor_t >= 2.0:                  # still standing when it vanished
                spots.append(tr.anchor)
            # or it had been standing until moments before it vanished: a bus
            # sliding in front makes the half-hidden box jump a little first
            if tr.parked_at is not None and tr.last_t - tr.parked_end <= 5.0 and \
                    np.hypot(tr.anchor[0] - tr.parked_at[0], tr.anchor[1] - tr.parked_at[1]) <= max(box_w, tr.box_w):
                spots.append(tr.parked_at)
            if not spots:
                continue
            d = min(float(np.hypot(rx - sx, ry - sy)) for sx, sy in spots)
            if d <= max(10.0, 0.5 * max(box_w, tr.box_w)) and (best_d is None or d < best_d):
                best, best_d = tr, d
        return best
    cam = None
    occ = OccupancyGrid(src.width, src.height, cell_px=8)
    occ_minute = 0
    second = 0
    sec_buf = defaultdict(lambda: {"veh": [], "queue": [], "speeds": [], "occ": [], "crossed": 0, "cls": Counter()})
    proc_t0 = time.time()
    frames_analysed = 0
    stop_flag = runs_dir / "STOP"

    def flush_second(sec):
        rows = []
        for z in scene.road_zones:
            b = sec_buf.get(z)
            if b is None or not b["veh"]:
                rows.append((run_id, sec, z, 0.0, 0, None, "FREE", 0.0, b["crossed"] if b else 0, "{}"))
                continue
            veh = float(np.mean(b["veh"]))
            spd = float(np.mean(b["speeds"])) if b["speeds"] else None
            n_samples = len(b["veh"])
            cls_mean = {c: round(v / n_samples, 2) for c, v in b["cls"].items()}
            rows.append((run_id, sec, z, round(veh, 2), int(max(b["queue"])),
                         None if spd is None else round(spd, 1), scene.state(veh, spd),
                         round(float(np.mean(b["occ"])), 4), b["crossed"], json.dumps(cls_mean)))
        con.executemany("INSERT OR REPLACE INTO seconds VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
        sec_buf.clear()

    def flush_occupancy(minute):
        if occ.frames:
            con.execute("INSERT OR REPLACE INTO occupancy VALUES (?,?,?,?,?,?,?)",
                        (run_id, minute, occ.frames, occ.gw, occ.gh, occ.cell,
                         occ.counts.astype(np.uint16).tobytes()))
            occ.counts[:] = 0
            occ.frames = 0

    def write_ongoing_stops(now):
        con.execute("DELETE FROM stops WHERE run_id=? AND ongoing=1", (run_id,))
        rows = []
        for tr in tracks.values():
            if tr.anchor is not None and now - tr.last_t < 1.0 and now - tr.anchor_t >= P["stop_min_sec"]:
                d = now - tr.anchor_t
                rows.append((run_id, json.dumps([tr.tid]), tr.cls, tr.zone, round(tr.anchor_t, 1), round(now, 1),
                             round(d, 1), round(d, 1), "parked" if d >= P["parked_min_sec"] else "stopped",
                             tr.anchor[0], tr.anchor[1], 1, "[]"))
        con.executemany("INSERT INTO stops(run_id,track_ids,cls,zone,start_t,end_t,duration,observed,kind,x,y,ongoing,pieces) "
                        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)

    snap_dir = runs_dir / "events"
    snap_dir.mkdir(exist_ok=True)

    def save_snapshot(frame, det, tid, other_tid, event_id):
        """The frame at a risk flag, the flagged vehicle boxed in orange."""
        img = frame.copy()
        for i in range(len(det)):
            t = int(det.tracker_id[i])
            if t in (tid, other_tid):
                x1, y1, x2, y2 = (int(v) for v in det.xyxy[i])
                cv2.rectangle(img, (x1, y1), (x2, y2), (53, 107, 255) if t == tid else (255, 255, 255), 2)
        cv2.imwrite(str(snap_dir / f"{event_id}.jpg"), img, [cv2.IMWRITE_JPEG_QUALITY, 75])

    def _swap(tmp, dest):
        """Replace `dest` with `tmp`. On Windows this fails while the dashboard
        is reading `dest`; a live frame is replaced ~10 times a second, so a
        busy moment is simply skipped instead of crashing the analysis."""
        for _ in range(3):
            try:
                os.replace(tmp, dest)
                return
            except PermissionError:
                time.sleep(0.01)

    def write_live(frame, dets_out, now):
        try:
            tmp = runs_dir / "live.tmp.jpg"
            cv2.imwrite(str(tmp), frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            _swap(tmp, runs_dir / "live.jpg")
            tmpj = runs_dir / "tracks.tmp.json"
            with open(tmpj, "w") as f:
                json.dump({"t": round(now, 2), "w": src.width, "h": src.height, "status": src.status,
                           "tracks": dets_out}, f)
            _swap(tmpj, runs_dir / "tracks.json")
        except OSError:
            pass                            # the live preview is best-effort; the data is not

    try:
        for frame_no, frame in src:
            if stop_flag.exists():
                break
            now = (frame_no - 1) / fps                          # video time, s
            if args.max_seconds and now > args.max_seconds:
                break
            if cam is None:
                cam = CameraStabilizer(frame, every=max(1, round(fps * 0.2 / src.stride)))
                cv2.imwrite(str(runs_dir / "first_frame.jpg"), frame)
            cam.update(frame)

            kw = {"conf": args.conf, "verbose": False}
            if args.device is not None:
                kw["device"] = args.device
            if args.imgsz:
                kw["imgsz"] = args.imgsz
            res = model(frame, **kw)[0]
            det = sv.Detections.from_ultralytics(res)
            det = tracker.update(det)
            det = det[det.tracker_id != -1]
            frames_analysed += 1
            if frames_analysed in (1, 5) or frames_analysed % 100 == 0:
                el = time.time() - proc_t0
                print(f"[progress] video {now:7.1f} s | {frames_analysed} frames analysed | "
                      f"{frames_analysed / max(el, 1e-6):.1f} frames/s | {now / max(el, 1e-6):.2f}x real time | "
                      f"{len(det)} vehicles in frame | {reid_count} re-identified", flush=True)
                con.execute("UPDATE runs SET frames_analysed=?, proc_seconds=? WHERE id=?", (frames_analysed, el, run_id))
                con.commit()

            boxes_ref, present, dets_out = [], [], []
            visible = {alias.get(int(t), int(t)) for t in det.tracker_id}
            for i in range(len(det)):
                x1, y1, x2, y2 = (float(v) for v in det.xyxy[i])
                raw = int(det.tracker_id[i])
                cid = int(det.class_id[i])
                cname = CLASS_NAMES[cid] if cid < len(CLASS_NAMES) else "car"
                rx, ry = cam.to_ref((x1 + x2) / 2, y2)          # ground point, reference px
                zone = scene.zone_of(rx, ry)
                if zone is None:
                    continue
                tid = alias.get(raw, raw)
                tr = tracks.get(tid)
                if tr is None:
                    old = reidentify(rx, ry, cname, x2 - x1, now, visible)
                    if old is not None:
                        alias[raw] = tid = old.tid
                        visible.add(tid)
                        tr = old
                        reid_count += 1
                    else:
                        tr = tracks[tid] = Track(tid, now)
                tr.votes[cname] += 1
                tr.last_t, tr.zone, tr.box_w = now, zone, x2 - x1
                g = scene.ground.to_ground(rx, ry) if scene.ground else None
                tr.hist.append((now, rx, ry, None if g is None else float(g[0]), None if g is None else float(g[1])))
                tr.points.append((frame_no, rx, ry, x2 - x1))
                tr.speed = measure_speed(tr, scene.ground, now)
                # counting line: ground point crosses the zone's line row
                line = scene.count_lines.get(zone)
                if line is not None and tr.last_y is not None and not tr.counted:
                    if (tr.last_y - line) * (ry - line) <= 0 and tr.last_y != ry:
                        tr.counted = True
                        sec_buf[zone]["crossed"] += 1
                tr.last_y = ry
                # stationary anchor for live "stopped" status
                radius = max(5.0, 0.3 * (x2 - x1))
                if tr.anchor is None or np.hypot(rx - tr.anchor[0], ry - tr.anchor[1]) > radius:
                    if tr.anchor is not None and now - tr.anchor_t >= 2.0:
                        tr.parked_at, tr.parked_end = tr.anchor, now
                    tr.anchor, tr.anchor_t = (rx, ry), now
                ox1, oy1 = cam.to_ref(x1, y1)
                ox2, oy2 = cam.to_ref(x2, y2)
                boxes_ref.append((ox1, oy1, ox2, oy2))
                present.append(tr)
                dets_out.append({"id": tid, "cls": tr.cls, "box": [round(x1), round(y1), round(x2), round(y2)],
                                 "zone": zone, "speed": None if tr.speed is None else round(tr.speed),
                                 "trail": [[round(h[1]), round(h[2])] for h in list(tr.hist)[-20::2]]})
                if frames_analysed % max(1, round(args.analyse_fps / 2)) == 0:   # trajectories at ~2 Hz
                    con.execute("INSERT INTO track_points VALUES (?,?,?,?,?,?,?,?,?,?)",
                                (run_id, tid, round(now, 2), tr.cls, zone, round(rx, 1), round(ry, 1),
                                 None if g is None else round(float(g[0]), 2),
                                 None if g is None else round(float(g[1]), 2),
                                 None if tr.speed is None else round(tr.speed, 1)))

            # --- risk events -------------------------------------------------
            if scene.calibrated:
                for tr in present:
                    if tr.speed is not None and tr.speed > P["speed_limit_kmph"]:
                        tr.over += 1
                    else:
                        tr.over = 0
                    if tr.over < 3 or now - tr.last_event_t < 1.0:
                        continue
                    me = tr.hist[-1]
                    nearest, gap = None, None
                    for o in present:
                        if o is tr or o.hist[-1][3] is None or me[3] is None:
                            continue
                        d = float(np.hypot(o.hist[-1][3] - me[3], o.hist[-1][4] - me[4]))
                        if gap is None or d < gap:
                            nearest, gap = o, d
                    if gap is not None and gap < P["proximity_m"]:
                        sev = "CRITICAL" if (tr.cls in VULNERABLE or nearest.cls in VULNERABLE) else "HIGH RISK"
                    else:
                        sev, nearest = "SPEEDING", None
                    tr.last_event_t = now
                    cur = con.execute("INSERT INTO events(run_id,t,severity,track_id,cls,speed,other_cls,gap_m,x,y,zone) "
                                      "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                                      (run_id, round(now, 2), sev, tr.tid, tr.cls, round(tr.speed, 1),
                                       nearest.cls if nearest else None, None if nearest is None else round(gap, 2),
                                       round(me[1], 1), round(me[2], 1), tr.zone))
                    if sev != "SPEEDING" or tr.speed > P["speed_limit_kmph"] + 10:
                        save_snapshot(frame, det, tr.tid, nearest.tid if nearest else None, cur.lastrowid)

            # --- per-sample zone aggregates --------------------------------------
            occ.add_frame(boxes_ref)
            frame_mask = None
            if boxes_ref:
                frame_mask = np.zeros((src.height, src.width), bool)
                for bx1, by1, bx2, by2 in boxes_ref:
                    top = by2 - 0.4 * (by2 - by1)
                    frame_mask[max(0, int(top)):max(0, int(by2)), max(0, int(bx1)):max(0, int(bx2))] = True
            for z in scene.road_zones:
                zt = [t for t in present if t.zone == z]
                b = sec_buf[z]
                b["veh"].append(len(zt))
                # queued = held up in traffic: slow, or standing for 2 s or more, but NOT
                # standing for 30 s or more - that is a vehicle dwelling at the kerb (an
                # auto waiting for passengers, a parked car), counted under dwell instead
                def queued(t):
                    still = now - t.anchor_t if t.anchor is not None else 0.0
                    if still >= P.get("dwell_not_queue_sec", 30.0):
                        return False
                    return (t.speed is not None and t.speed < P["queue_speed_kmph"]) or still >= 2.0
                b["queue"].append(sum(1 for t in zt if queued(t)))
                b["speeds"].extend(t.speed for t in zt if t.speed is not None)
                for t in zt:
                    b["cls"][t.cls] += 1
                zm = scene.zone_masks[z]
                b["occ"].append(float((frame_mask & zm).sum() / max(1, zm.sum())) if frame_mask is not None else 0.0)

            # --- second / minute boundaries ------------------------------------------
            cur_sec = int(now)
            if cur_sec > second:
                flush_second(second)
                second = cur_sec
                write_ongoing_stops(now)
                elapsed = time.time() - proc_t0
                con.execute("UPDATE runs SET analysed_sec=?, frames_analysed=?, proc_seconds=? WHERE id=?",
                            (now, frames_analysed, elapsed, run_id))
                con.commit()
            if int(now // 60) > occ_minute:
                flush_occupancy(occ_minute)
                occ_minute = int(now // 60)

            write_live(frame, dets_out, now)
            # forget tracks unseen for 3 s (keep their points for the final pass)
            for tid in [k for k, t in tracks.items() if now - t.last_t > 3.0 and not t.points]:
                tracks.pop(tid)

        # ---- end of stream: finalise ----------------------------------------------
        flush_second(second)
        flush_occupancy(occ_minute)
        finalize_stops(con, run_id, tracks, fps, P)
        status = "stopped" if stop_flag.exists() else "complete"
        con.execute("UPDATE runs SET status=?, finished_at=?, frames_analysed=?, proc_seconds=? WHERE id=?",
                    (status, time.time(), frames_analysed, time.time() - proc_t0, run_id))
        con.commit()
        print(f"DONE run {run_id}: {frames_analysed} frames in {time.time() - proc_t0:.0f} s; "
              f"{reid_count} hidden vehicles re-identified", flush=True)
    except Exception as e:  # keep the run row honest about what happened
        con.execute("UPDATE runs SET status='failed', error=?, finished_at=? WHERE id=?", (repr(e), time.time(), run_id))
        con.commit()
        raise
    finally:
        src.stop()


def finalize_stops(con, run_id, tracks, fps, P):
    """Replace the live 'ongoing' stops with the full-history stop pass, which
    also stitches a parked vehicle seen under several track ids into one."""
    stops = []
    for tr in tracks.values():
        for st in detect_stops(tr.points, fps, stop_min_sec=P["stop_min_sec"], parked_min_sec=P["parked_min_sec"]):
            st.update(track_id=tr.tid, vehicle_class=tr.cls, zone=tr.zone)
            stops.append(st)
    eps = classify_episodes(merge_same_spot(stops), P["parked_min_sec"])
    with con:
        con.execute("DELETE FROM stops WHERE run_id=?", (run_id,))
        con.executemany(
            "INSERT INTO stops(run_id,track_ids,cls,zone,start_t,end_t,duration,observed,kind,x,y,ongoing,pieces) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?)",
            [(run_id, json.dumps(e["track_ids"]), e["vehicle_class"], e.get("zone"), e["start_sec"], e["end_sec"],
              e["duration_sec"], e["observed_sec"], e["kind"], e["x"], e["y"], json.dumps(e["pieces"]))
             for e in eps])


def _mark_failed(argv, exc):
    """Any error - even before analysis starts (missing package, weights not
    found, video that cannot be opened) - is written to the run, so the
    dashboard shows it instead of waiting forever."""
    try:
        run_id = int(argv[argv.index("--run-id") + 1])
        con = dbm.connect(argv[argv.index("--db") + 1])
        con.execute("UPDATE runs SET status='failed', error=?, finished_at=? WHERE id=? AND status IN ('queued','processing')",
                    (f"{type(exc).__name__}: {exc}"[:500], time.time(), run_id))
        con.commit()
    except Exception:
        pass


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException as e:
        import traceback
        traceback.print_exc()
        _mark_failed(sys.argv, e)
        sys.exit(1)
