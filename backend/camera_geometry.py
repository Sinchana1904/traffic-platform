"""
Camera geometry shared by the risk and congestion scripts.

Two problems this module fixes, both measured on local_footage.mp4 (clip 3):

1. THE CAMERA MOVES. The phone tilted down between ~20 s and ~40 s; for the
   rest of the clip the scene sits 55-105 px higher than in frame 1 and the
   overbridge railing enters the bottom of the frame (confirmed by phase
   correlation AND by ORB feature matching). Every pixel coordinate the
   pipeline uses -- calibration bands, queue/congestion rectangles, logged
   event locations, the heatmap -- was defined on frame 1, so after the tilt
   they all refer to the wrong patch of road. Events were drawn ~90 px too
   high, which is why markers landed on the tree canopy and the footpaths.

   CameraStabilizer maps every frame's coordinates back into frame-1
   coordinates (ORB features + RANSAC similarity transform against frame 1,
   so it never accumulates drift), and everything downstream works in that
   single, fixed reference.

2. THE OLD CALIBRATION WAS ISOTROPIC. '200:0.07,400:0.03,10000:0.01' gives
   one metres-per-pixel per band and applies it in every direction. From an
   overbridge a pixel ALONG the road covers far more ground than a pixel
   ACROSS it, and the difference grows with distance. Measured against the
   scene, along-road speed was understated ~2x near the camera, ~4x mid-frame
   and 5-12x in the distance. A freely moving motorcyclist read 10.6 km/h
   under the old calibration and 39.2 km/h under this model -- which is why
   almost nothing ever crossed the 40 km/h limit.

   GroundModel is a pinhole camera over a flat road. It maps an image point
   to metres on the road plane, so distance and speed are correct in every
   direction at every row.

How the clip-3 parameters were obtained (all in frame-1 pixels, 1600x720):
   focal length 1197 px, horizon row 52.2
       fitted to the repeating black/white blocks of the median kerb: their
       pixel spacing shrinks with distance in a way that depends only on the
       focal length and the horizon. Fit error ~3%. 1197 px = a 68 deg
       horizontal field of view, which is a phone main camera.
   camera height 6.66 m
       from the left carriageway (white edge line to median) being ~6.1 m
       wide -- consistent across a van, an autorickshaw and a rider -- and
       reconciled against two independent checks: the kerb blocks come out
       at a ~1.0 m black+white cycle (0.5 m precast stones), and a parked
       Mahindra Bolero's 2.68 m wheelbase comes out within ~8%.
   Expected accuracy of distances and speeds: roughly +/-8%.

For a different camera position these numbers must be re-measured.
"""

import cv2
import numpy as np


def parse_camera_model(spec):
    """
    'f=1197,horizon=52.2,height=6.66[,cx=800,cy=360]' -> dict.
    cx/cy default to the frame centre and are filled in later if omitted.
    """
    out = {}
    for part in spec.split(","):
        key, val = part.split("=")
        out[key.strip().lower()] = float(val)
    missing = {"f", "horizon", "height"} - set(out)
    if missing:
        raise ValueError(f"--camera-model is missing {sorted(missing)}; "
                         "expected e.g. 'f=1197,horizon=52.2,height=6.66'")
    return out


class GroundModel:
    """
    Pinhole camera at height H above a flat road, pitched down so that the
    horizon falls on image row `horizon`, no roll. Maps image points to
    road-plane coordinates in metres: X across the road, Z along it.
    """

    def __init__(self, f, horizon, height, cx, cy, max_along_mpp=0.25):
        self.f, self.horizon, self.H = float(f), float(horizon), float(height)
        self.cx, self.cy = float(cx), float(cy)
        self.theta = np.arctan((self.cy - self.horizon) / self.f)
        self._c, self._s = np.cos(self.theta), np.sin(self.theta)
        # Beyond this along-road scale a single pixel of box jitter is more
        # than max_along_mpp metres of "movement", so speed there is noise.
        # 0.25 m/px is reached around y~235 on clip 3 (~45 m from the camera).
        self.max_along_mpp = max_along_mpp

    def to_ground(self, x, y):
        """Image (x, y) -> (X, Z) metres, or None at/above the horizon."""
        u, v = x - self.cx, y - self.cy
        denom = v * self._c + self.f * self._s
        if denom <= 1e-6:
            return None
        t = self.H / denom
        return np.array([t * u, t * (self.f * self._c - v * self._s)])

    def distance_m(self, p, q):
        a, b = self.to_ground(*p), self.to_ground(*q)
        if a is None or b is None:
            return None
        return float(np.linalg.norm(a - b))

    def along_mpp(self, y):
        """Metres of road per image pixel, along the road, at row y."""
        a, b = self.to_ground(self.cx, y - 0.5), self.to_ground(self.cx, y + 0.5)
        if a is None or b is None:
            return float("inf")
        return float(np.linalg.norm(a - b))

    def reliable(self, y):
        """True where one pixel is a small enough distance to measure speed."""
        return self.along_mpp(y) <= self.max_along_mpp


class CameraStabilizer:
    """
    Maps points in the current frame into the coordinates of the reference
    (first) frame.

    Each estimate is made directly against the reference -- never chained
    frame-to-frame -- so error cannot accumulate over a long clip. RANSAC
    discards matches on moving vehicles. A similarity transform (shift,
    rotation, uniform scale) is used because a hand-held phone mostly
    rotates, and a pure camera rotation moves near and far content alike.
    """

    def __init__(self, reference_frame, every=6, downscale=0.5,
                 n_features=1500, ref_features=4000, min_inliers=15, ratio=0.8):
        # every=6 is 0.2 s at 30 fps. The camera's slow drift peaks around
        # 5 px/s on clip 3, so holding an estimate for 0.2 s costs ~1 px.
        self.every = max(1, every)
        self.ds = downscale
        self.min_inliers = min_inliers
        self.ratio = ratio
        self.orb = cv2.ORB_create(n_features)
        # The reference gets more features than each frame does, so a frame's
        # keypoints are likely to find their partner even where traffic has
        # covered part of the scene.
        g = self._prep(reference_frame)
        self.ref_kp, self.ref_des = cv2.ORB_create(ref_features).detectAndCompute(g, None)
        self.matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
        self.M = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]])   # current -> reference
        self.frames_seen = 0
        self.estimates = 0
        self.failures = 0
        self.max_shift = 0.0
        self._retry = False
        self._streak = 0          # consecutive failed estimates

    def _prep(self, frame):
        g = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        if self.ds != 1.0:
            g = cv2.resize(g, None, fx=self.ds, fy=self.ds, interpolation=cv2.INTER_AREA)
        return g

    def update(self, frame):
        """Call once per frame, before mapping that frame's points."""
        self.frames_seen += 1
        # A failed estimate is retried on the very next frame rather than
        # waiting out the schedule, so a bad frame never leaves a stale
        # transform in place for long.
        if not self._retry and (self.frames_seen - 1) % self.every:
            return
        self.estimates += 1
        ok = self._estimate(frame)
        self._retry = not ok
        self._streak = 0 if ok else self._streak + 1
        if not ok:
            self.failures += 1

    def _estimate(self, frame):
        kp, des = self.orb.detectAndCompute(self._prep(frame), None)
        if des is None or self.ref_des is None or len(kp) < self.min_inliers:
            return False
        # Lowe's ratio test: keep a match only if it is clearly better than the
        # runner-up. Repetitive texture (kerb blocks, railings, foliage) is
        # exactly what produces ambiguous matches.
        good = [p[0] for p in self.matcher.knnMatch(des, self.ref_des, k=2)
                if len(p) == 2 and p[0].distance < self.ratio * p[1].distance]
        if len(good) < self.min_inliers:
            return False
        src = np.float32([kp[m.queryIdx].pt for m in good]) / self.ds
        dst = np.float32([self.ref_kp[m.trainIdx].pt for m in good]) / self.ds
        M, inliers = cv2.estimateAffinePartial2D(
            src, dst, method=cv2.RANSAC, ransacReprojThreshold=3.0)
        if M is None or inliers is None or int(inliers.sum()) < self.min_inliers:
            return False
        # A hand-held phone does not jump 200 px or change scale by 10% between
        # two estimates 0.2 s apart; a transform that says so is a bad fit.
        scale = float(np.hypot(M[0, 0], M[1, 0]))
        if abs(scale - 1.0) > 0.05:
            return False
        # The jump guard is waived after a run of failures: by then the camera
        # may genuinely have moved further than one step allows, and refusing
        # every new estimate would lock the old one in forever.
        if self._streak < 5 and np.hypot(*(M[:, 2] - self.M[:, 2])) > 60:
            return False
        self.M = M
        self.max_shift = max(self.max_shift, float(np.hypot(M[0, 2], M[1, 2])))
        return True

    def to_ref(self, x, y):
        p = self.M @ np.array([x, y, 1.0])
        return float(p[0]), float(p[1])
