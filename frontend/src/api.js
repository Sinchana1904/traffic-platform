import { useEffect, useRef, useState } from 'react'

export async function get(path) {
  const r = await fetch(path)
  if (!r.ok) throw new Error(`${r.status} ${path}`)
  return r.json()
}

const NO_SERVER = 'The dashboard server did not answer. Check the black start_dashboard window for an error (and that it was started after "conda activate traffic-cv").'

export async function post(path, body) {
  let r
  try {
    r = await fetch(path, {
    method: 'POST',
    headers: body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
    body: body instanceof FormData ? body : JSON.stringify(body),
    })
  } catch {
    throw new Error(NO_SERVER)
  }
  if (!r.ok) {
    let msg = `${r.status} ${path}`
    try { const j = await r.json(); if (j.detail) msg = j.detail } catch { /* not JSON */ }
    throw new Error(msg)
  }
  return r.json()
}

/** Set by the store: true while a run is being analysed and the window follows it. */
export const follow = { live: false }

/** Fetch `path` and refresh it when a dep changes. Keeps the last good value
 *  while a refresh is in flight so live charts never blink empty.
 *
 *  While following a live run the window's end moves every second, which would
 *  change every path every second. Then only the deps decide when to refresh
 *  (each chart picks its own pace: every second, every 15 s, ...), using the
 *  newest path at that moment. Each chart has at most one request in flight:
 *  a refresh asked for meanwhile is sent when the current one returns, so
 *  requests can never pile up on a slow PC. */
export function useApi(path, deps = []) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const latest = useRef(path)
  const busy = useRef(false)
  const again = useRef(false)
  const alive = useRef(true)
  latest.current = path
  const trigger = follow.live && path ? path.replace(/\b(frm|to)=[^&]*/g, '') : path

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!path) return
    if (busy.current) { again.current = true; return }
    const run = () => {
      const p = latest.current
      if (!p) return
      busy.current = true; again.current = false
      get(p).then(d => { if (alive.current && p === latest.current || alive.current && follow.live) { setData(d); setError(null) } })
        .catch(e => { if (alive.current) setError(e) })
        .finally(() => { busy.current = false; if (alive.current && again.current) run() })
    }
    run()
  }, [trigger, ...deps])
  return [data, error]
}

export function qs(params) {
  const p = Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
  return p.length ? '?' + p.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&') : ''
}

export const fmtT = (t) => {
  if (t == null || isNaN(t)) return '–'
  t = Math.max(0, Math.round(t))
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m).padStart(2, '0')) + ':' + String(s).padStart(2, '0')
}

export const parseT = (s) => {
  const parts = String(s).trim().split(':').map(Number)
  if (parts.some(isNaN)) return null
  return parts.reduce((a, b) => a * 60 + b, 0)
}

export const clockOf = (run, t) => {
  if (!run?.recorded_start) return null
  const d = new Date(new Date(run.recorded_start).getTime() + t * 1000)
  return d.toTimeString().slice(0, 8)
}

export const fmtN = (v, d = 0) => (v == null || isNaN(v) ? '–' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: d }))
export const pct = (v, d = 0) => (v == null ? '–' : `${(v * 100).toFixed(d)}%`)
