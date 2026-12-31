"""
Checks, step by step, everything the live analyzer needs, printing each
step BEFORE doing it - so if something hangs, the last line shows where.

    python diagnose.py "D:\\videos\\20261109_153435.mp4"
"""
import sys
import time
from pathlib import Path

video = sys.argv[1] if len(sys.argv) > 1 else None
here = Path(__file__).parent


def step(msg):
    print(f"\n>> {msg} ...", flush=True)
    return time.time()


t = step("1. Python")
print(sys.version, "|", sys.executable)

t = step("2. import torch")
import torch
print(f"torch {torch.__version__} | CUDA available: {torch.cuda.is_available()}"
      + (f" | GPU: {torch.cuda.get_device_name(0)}" if torch.cuda.is_available() else " | will run on CPU (slow)"),
      f"| {time.time() - t:.1f} s")

t = step("3. import ultralytics, supervision, trackers, cv2, fastapi")
import cv2
import supervision  # noqa: F401
import fastapi  # noqa: F401
from ultralytics import YOLO
from trackers import ByteTrackTracker  # noqa: F401
print(f"OK | opencv {cv2.__version__} | {time.time() - t:.1f} s")

t = step("4. load the detector")
w = here / "final_detector_uvh26.pt"
print("weights file:", w, "| exists:", w.exists())
model = YOLO(str(w))
print(f"loaded | classes: {model.names} | {time.time() - t:.1f} s")

if not video:
    print("\nNo video given: pass the video path to test steps 5-7.")
    sys.exit()

t = step(f"5. open the video {video}")
cap = cv2.VideoCapture(video)
print("opened:", cap.isOpened(), "| fps:", cap.get(cv2.CAP_PROP_FPS), "| frames:", cap.get(cv2.CAP_PROP_FRAME_COUNT),
      "| size:", cap.get(cv2.CAP_PROP_FRAME_WIDTH), "x", cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
ok, frame = cap.read()
print("first frame read:", ok)
if not ok:
    sys.exit("cannot read frames from this file")

device = 0 if torch.cuda.is_available() else "cpu"
t = step(f"6. first detection on device {device} (the first one is always slower)")
r = model(frame, device=device, verbose=False)[0]
print(f"{len(r.boxes)} vehicles | {time.time() - t:.1f} s")

t = step("7. speed over 30 frames")
n = 0
for _ in range(30):
    ok, frame = cap.read()
    if not ok:
        break
    model(frame, device=device, verbose=False)
    n += 1
el = time.time() - t
print(f"{n / el:.1f} frames/s  (live mode needs about 10)")
print("\nAll steps passed.")
