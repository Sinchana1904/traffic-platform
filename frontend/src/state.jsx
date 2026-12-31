import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { get, follow } from './api'

/**
 * One shared time context drives every page:
 *   mode 'live'  -> window = the last `liveSpan` seconds up to what is analysed
 *                   (or everything so far when liveSpan is 0), moving each tick
 *   mode 'range' -> a fixed [from, to] the user picked
 * `tick` increments once per second while a run is processing, so every page
 * refetches its window and the dashboard updates live.
 */
const Ctx = createContext(null)
export const useStore = () => useContext(Ctx)

export function StoreProvider({ children }) {
  const [runs, setRuns] = useState([])
  const [runId, setRunId] = useState(null)
  const [run, setRun] = useState(null)
  const [mode, setMode] = useState('live')
  const [liveSpan, setLiveSpan] = useState(0)
  const [range, setRange] = useState([0, 60])
  const [timeBase, setTimeBase] = useState('video')
  const [tick, setTick] = useState(0)
  const [page, setPage] = useState('overview')
  const esRef = useRef(null)

  const refreshRuns = () => get('/api/runs').then(rs => {
    setRuns(rs)
    setRunId(cur => cur ?? (rs.find(r => r.status === 'processing') || rs[0])?.id ?? null)
  }).catch(() => {})

  useEffect(() => { refreshRuns(); const i = setInterval(refreshRuns, 5000); return () => clearInterval(i) }, [])

  useEffect(() => {
    if (!runId) return
    get(`/api/runs/${runId}`).then(setRun)
    esRef.current?.close()
    const es = new EventSource(`/api/runs/${runId}/stream`)
    esRef.current = es
    es.onmessage = (e) => {
      const m = JSON.parse(e.data)
      // when the run changes state (queued -> processing -> complete), reload its
      // details: calibration, size and duration are only known once it starts
      setRun(r => { if (r && r.status !== m.status) get(`/api/runs/${runId}`).then(setRun); return r })
      setRun(r => r ? { ...r, status: m.status, analysed_sec: m.analysed_sec, duration_sec: m.duration_sec ?? r.duration_sec,
        frames_analysed: m.frames, proc_seconds: m.proc_seconds } : r)
      setTick(t => t + 1)
    }
    es.addEventListener('end', () => { es.close(); get(`/api/runs/${runId}`).then(setRun); setTick(t => t + 1) })
    return () => es.close()
  }, [runId])

  const analysed = run?.analysed_sec || 0
  follow.live = mode === 'live' && run?.status === 'processing'
  const win = useMemo(() => {
    if (mode === 'live') return [liveSpan ? Math.max(0, analysed - liveSpan) : 0, analysed]
    return [Math.min(range[0], analysed), Math.min(range[1], analysed)]
  }, [mode, liveSpan, range, analysed])

  const value = {
    runs, runId, setRunId, run, refreshRuns,
    mode, setMode, liveSpan, setLiveSpan, range, setRange, timeBase, setTimeBase,
    win, tick, page, setPage,
    processing: run?.status === 'processing',
    pickRange: (a, b) => { setRange([Math.max(0, Math.min(a, b)), Math.max(a, b)]); setMode('range') },
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** Query string for the current window. */
export function useWin() {
  const { win, runId, tick } = useStore()
  return { q: `frm=${win[0].toFixed(1)}&to=${win[1].toFixed(1)}`, runId, tick, win }
}
