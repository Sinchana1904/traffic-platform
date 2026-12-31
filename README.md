# Traffic Intelligence — new dashboard

A video analytics platform: a traffic video goes in, and a live business-intelligence dashboard comes out, updating every second while the video is analysed.

```
video file ──► (ffmpeg + MediaMTX: served as a live RTSP stream, optional)
                 │
                 ▼
backend/live_analyzer.py   YOLOv8s (final_detector_uvh26.pt) + ByteTrack + camera geometry
                 │  writes one row per second per road zone, risk flags, stops,
                 │  trajectories, occupancy (SQLite, data/traffic.db)
                 ▼
backend/app.py (FastAPI)   time-window queries · live stream (SSE) · AI analyst (Gemini)
                 │
                 ▼
frontend (React + ECharts + ECharts-GL + Leaflet)   6 pages, dark theme, 3D views
```

This is a **new folder**. It does not change `C:\traffic_project` or `C:\traffic_dashboard`.

---

## 1. Install (once)

Copy the whole `traffic_platform` folder to `C:\traffic_platform`, then:

1. **Detector weights:** copy `final_detector_uvh26.pt` into `C:\traffic_platform\backend\`.
2. **Python packages** (same Python 3.13 you use for the detector):
   ```bat
   cd C:\traffic_platform\backend
   py -3.13 -m pip install -r requirements.txt
   ```
   Check the GPU is visible: `py -3.13 -c "import torch; print(torch.cuda.is_available())"` should print `True`.
3. **AI analyst key:** create `C:\traffic_platform\.env` containing one line:
   ```
   GEMINI_API_KEY=your-key
   ```
   (The same key as in `C:\traffic_dashboard\.streamlit\secrets.toml`.) Without it, the AI panels still work but write their summaries with a fixed template from the data.

The frontend is already built (`frontend\dist`), so Node.js is **not** needed to run it.

## 2. Optional: real stream server for live mode

Live mode works without this, because the analyzer then plays the file at 1× itself. With it, every video is pushed through a genuine RTSP camera stream first:

1. `winget install Gyan.FFmpeg` (then open a new terminal).
2. Download **MediaMTX** for Windows (`mediamtx_..._windows_amd64.zip`) from its GitHub releases page and unzip it to `C:\mediamtx`.
3. Double-click `start_stream_server.bat` before starting the dashboard.

The dashboard detects the server on `localhost:8554` automatically.

## 3. Run

Double-click **`start_dashboard.bat`**. It opens <http://localhost:8000>.

**Add a video:** click **Add video**, then:
- **Video:** upload the file, or paste its full path (no copy, faster for large files: `D:\videos\20261109_153435.mp4`).
- **Location:** pick **Bus Stop Junction** to reuse its saved camera calibration. Speed and risk then work straight away.
- **Recording start:** leave empty for phone files named `YYYYMMDD_HHMMSS`.
- **Mode:**
  - **Live** plays at 1× and every page updates each second.
  - **Fast** analyses as quickly as the GPU allows.

**Live mode runs like a camera:** when the video ends it starts again, and the time keeps counting on (29:57 → 29:58 → …) until you press **Stop**. Use **Replay live** on a finished video to start it again.

**If "Explain with AI" says the model is offline,** open <http://localhost:8000/api/ai/status>. It shows:
- whether the key was found in `.env`;
- whether the `google-genai` package is installed;
- the last error from Gemini, such as a wrong key, quota, or no internet.

**Time control (top of every page):**
- **● Live:** follows the analysis (all so far / last 5 / 15 / 1 min).
- **Range:** type `02:30` → `03:30`, or **drag across the strip**. Every page is then recomputed for that window only. Each KPI also shows its change against the whole video.
- **Video time / Clock time:** shows 02:30 or 15:37:05.

## 4. Pages

| Page | Charts |
|---|---|
| 1 Traffic overview | brief · **minute heat strip** (flow, speed, queue, occupancy, flags per minute; click a minute to analyse it) · **Sankey** (class → carriageway → moved freely / slowed / stood still / flagged) · KPI cards (vehicles, flow, speed, state, queue, critical flags) with change vs whole video · traffic trend with congestion strip · vehicle categories · per-zone cards |
| 2 Vehicle analytics | **behaviour clusters (hierarchical dendrogram)** · class mix over time (100% stacked) · peak-hour heatmap (location × clock hour) · peak-hour statistics (busiest 15 min, peak-hour factor) · speed by class (ridgeline) · location comparison |
| 3 Occupancy | occupancy gauges per zone · **speed–density (fundamental) diagram** with Greenshields capacity fit, 2D/3D (density × speed × flow) · **velocity vector field** · occupancy trend vs measured capacity · capacity comparison (bullet chart) · heatmap: **3D road twin** or 2D on the camera view |
| 4 Queue & dwell | live queue monitoring (now + growth per minute) · **time-space speed map** per carriageway · **congestion state transitions (Markov)** · **bus bay recurrence plot** · queue trend with peaks · queue-length histogram · dwell box plot by class · waiting-time chart for every stopped vehicle |
| 5 Incidents & geo | risk timeline · **surrogate safety: TTC & PET** · **conflict network** between classes · **space-time risk map** · **risk sunburst** (carriageway → severity → class) · anomalies **+ Bayesian change points** · space-time cube coloured by class or speed (4D) · flag log + snapshot + AI explanation · risk density on the road · anomaly detection (3σ minutes) · **3D space-time cube** · map of locations |
| 6 Live & AI insights | **forecast of the next 2 minutes with conformal 90% intervals** · live feed with switchable detection / trajectory / density overlays · right-now panel · AI insight every minute + questions · multi-camera grid |

## 5. Definitions (what the panel may ask)

- **Vehicles counted:** vehicles whose ground point crosses the counting line of their carriageway (row 62% down the frame).
- **Queue:** vehicles slower than 5 km/h or standing for at least 2 s. Vehicles standing for 30 s or more are **dwelling** (autos waiting for passengers, parked cars), so they count under dwell, not queue.
- **Dwell:** a vehicle standing still for at least 10 s (60 s or more = parked).
- **Hidden vehicles keep their ID:** the tracker remembers a vehicle it can't see for 5 s. Beyond that, a vehicle that was standing still and is hidden (for example by a passing bus) gets its old ID back when a vehicle of the same type reappears at the same spot (within half a vehicle width) within 60 s. So its waiting time continues, and it isn't counted twice. On the first 3 minutes of the Bus Stop Junction video, this cut parked vehicles getting new IDs from 8 to 1, with the vehicle count unchanged.
- **Congestion state** (per zone, per second):
  - FREE: 11 vehicles or fewer.
  - MODERATE: 12–14 vehicles.
  - HEAVY: 15 or more vehicles moving at 8 km/h or slower.
  - Thresholds are in `scenes/bus_stop_junction.json` → `thresholds`.
- **Capacity:** the 95th-percentile vehicle count of the zone over the whole video, i.e. how many it holds when packed. It is measured, not assumed.
- **Occupancy:** share of the zone's road area covered by the bottom 40% of vehicle boxes (their footprint).
- **Risk flags:**
  - SPEEDING: over 40 km/h for 3 consecutive analysed frames.
  - HIGH RISK: speeding within 3 m of another vehicle.
  - CRITICAL: HIGH RISK where a two- or three-wheeler is involved.
  - These are risk indicators, not recorded accidents.
- **Anomaly:** a minute whose flow, speed or queue is more than 3 standard deviations from the previous 10 minutes.
- **Peak-hour factor:** hourly flow ÷ (4 × busiest 15-minute flow).

## 6. Bus Stop Junction calibration

To rename the site, change `"location"` in `scenes/bus_stop_junction.json` and restart the dashboard. Its videos keep their data, as long as you add the old name to `"aliases"`.

Stored in `scenes/bus_stop_junction.json`. All values are fractions of the frame, so the same file works for the original and the compressed video.

- **Horizon:** row 66.5 of 480, where the dashed lane marks converge.
- **Focal length:** 798 px at 1068 px width, from the converging footbridge and building verticals. This matches the clip-3 phone at 1× zoom.
- **Camera height:** 6.1 m.
  - 6.03 m: median of 577 detected car widths.
  - 5.63 m: from 452 autos.
  - 5.8–7.1 m: by hand from 7 vehicles.
- **Expected accuracy of distances and speeds:** about ±8%.
- **Zones:**
  - Left carriageway: traffic moving away from the camera.
  - Right carriageway: traffic coming towards the camera.
  - Bus bay.
  - Excluded: both footpaths and the median.
- **Trim:** the last 12 s of `20261109_153435` are skipped, because the camera moves as recording stops.
- **Map position** (`lat`, `lon`) is approximate. Please correct it to the exact spot.

A video from a **new place** is analysed with one whole-frame zone and no calibration. Counts, queues, dwell and occupancy work; speed, risk and the 3D views need a calibration for that camera.

## 7. Processing speed (for the evaluation)

Every run logs **frames analysed per second** and the **real-time factor** (video seconds ÷ processing seconds). Both appear in the top bar while live, and in `GET /api/runs`.

## 8. Files

```
backend/
  live_analyzer.py   stream/file → per-second data (the pipeline)
  app.py             API + serves the dashboard
  queries.py         every time-window query (dashboard and AI use the same ones)
  ai.py              Gemini analyst with number checking, plus offline fallback
  db.py              database schema
  scene.py           calibration, zones, thresholds
  camera_geometry.py ground model + camera stabiliser (from the Phase II work)
  upload_metrics.py  stop detection, stitching, occupancy grid (from the Phase II work)
scenes/              one .json + background .jpg per location
frontend/src         React source (npm install && npm run build to rebuild)
frontend/dist        built dashboard
data/                created on first run: traffic.db, uploads, live frames
```

## 9. Advanced measures (how they are computed)

- **TTC (time to collision):** a moving vehicle (10 km/h or more) following another in the same lane (centres within 0.9 m sideways) and closing in by at least 1 m/s. TTC = bumper gap ÷ closing speed, and it must be seen on at least 2 samples. Thresholds: under 1.5 s = serious, under 3 s = conflict.
- **PET (post-encroachment time):** two moving vehicles on crossing or merging paths (headings 20–150° apart) over the same 1 m × 2 m patch of road. PET = the time between the first leaving the patch and the second arriving. Thresholds: under 1 s = serious, under 2 s = conflict.
- TTC and PET only use the first 45 m from the camera, where positions are precise enough. Trajectories are sampled about twice a second, so both are resolved to about 0.5 s.
- **Change points:** Bayesian online change-point detection (Adams & MacKay, 2007) on flow per 30 s, with a Normal-Gamma prior and an expected regime length of about 10 minutes.
- **Forecast:** a linear autoregressive model on the last minute of 10-second steps. **Split-conformal** 90% intervals are calibrated on the last 40% of the history, and the panel reports the coverage actually achieved.
- **Behaviour clusters:** Ward hierarchical clustering on speed, time standing still, sideways movement, distance and time in the bus bay, cut into 6 groups.
- **State transitions:** per-second Markov transition counts between FREE, MODERATE and HEAVY, with the average spell length in each state.
- **Recurrence plot:** bus-bay occupancy in 10-second steps. A cell is filled when two moments are within 0.25 standard deviations of each other.
