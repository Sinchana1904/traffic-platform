"""
A location's scene: its camera calibration, road zones and thresholds.

Everything is stored in FRACTIONS of the frame (0..1), so the same scene
works for the original recording and for a compressed copy of it.
"""
import json
import cv2
import numpy as np

from camera_geometry import GroundModel

ROAD_ZONES = ("carriageway_left", "carriageway_right", "bus_bay")

DEFAULTS = {
    "speed_limit_kmph": 40.0,
    "proximity_m": 3.0,
    "queue_speed_kmph": 5.0,       # slower than this = queued
    "free_max": 11,                # congestion rule per zone, see README
    "heavy_min": 15,
    "heavy_speed_kmph": 8.0,
    "stop_min_sec": 10.0,
    "parked_min_sec": 60.0,
}


class Scene:
    def __init__(self, data, width, height):
        self.data = data
        self.name = data.get("location", "Unnamed location")
        self.w, self.h = int(width), int(height)
        self.params = {**DEFAULTS, **data.get("thresholds", {})}
        self.zones = {}
        for name, pts in data.get("zones", {}).items():
            self.zones[name] = np.array([[x * self.w, y * self.h] for x, y in pts], np.float32)
        self.road_zones = [z for z in ROAD_ZONES if z in self.zones]
        self.exclude = [z for z in self.zones if z.startswith("exclude")]
        # counting lines: {zone: y_fraction}; a vehicle is counted when its
        # ground point crosses this row inside the zone
        self.count_lines = {z: f * self.h for z, f in data.get("count_lines", {}).items()}
        cam = data.get("camera")
        self.ground = None
        if cam:
            self.ground = GroundModel(
                f=cam["f_over_width"] * self.w,
                horizon=cam["horizon_over_height"] * self.h,
                height=cam["height_m"],
                cx=cam.get("cx_over_width", 0.5) * self.w,
                cy=cam.get("cy_over_height", 0.5) * self.h,
                max_along_mpp=cam.get("max_along_mpp", 0.35),
            )
        # zone masks for occupancy shares
        self.zone_masks = {}
        for z in self.road_zones:
            m = np.zeros((self.h, self.w), np.uint8)
            cv2.fillPoly(m, [self.zones[z].astype(np.int32)], 1)
            self.zone_masks[z] = m.astype(bool)

    @classmethod
    def load(cls, path, width, height):
        with open(path, encoding="utf-8") as f:
            return cls(json.load(f), width, height)

    @property
    def calibrated(self):
        return self.ground is not None

    def zone_of(self, x, y):
        """The road zone a ground point (reference-frame px) falls in, or None
        if it is outside every road zone or inside an exclude zone."""
        for z in self.exclude:
            if cv2.pointPolygonTest(self.zones[z], (float(x), float(y)), False) >= 0:
                return None
        # the bus bay overlaps the left carriageway; a vehicle standing in the
        # bay belongs to the bay, so it is checked first
        if "bus_bay" in self.zones and cv2.pointPolygonTest(self.zones["bus_bay"], (float(x), float(y)), False) >= 0:
            return "bus_bay"
        for z in self.road_zones:
            if z != "bus_bay" and cv2.pointPolygonTest(self.zones[z], (float(x), float(y)), False) >= 0:
                return z
        return None

    def state(self, vehicles, speed):
        p = self.params
        if vehicles <= p["free_max"]:
            return "FREE"
        if vehicles < p["heavy_min"]:
            return "MODERATE"
        if speed is not None and speed > p["heavy_speed_kmph"]:
            return "MODERATE"
        return "HEAVY"
