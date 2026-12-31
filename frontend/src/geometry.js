/** Same pinhole ground model as backend/camera_geometry.py: image px -> metres
 *  on the road (X across, Z along). Lets the browser build the 3D road twin. */
export function groundModel(camera, w, h) {
  if (!camera) return null
  const f = camera.f_over_width * w, horizon = camera.horizon_over_height * h, H = camera.height_m
  const cx = (camera.cx_over_width ?? 0.5) * w, cy = (camera.cy_over_height ?? 0.5) * h
  const th = Math.atan((cy - horizon) / f), c = Math.cos(th), s = Math.sin(th)
  return {
    horizon,
    toGround(x, y) {
      const u = x - cx, v = y - cy
      const d = v * c + f * s
      if (d <= 1e-6) return null
      const t = H / d
      return [t * u, t * (f * c - v * s)]
    },
  }
}
