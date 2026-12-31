import { useMemo, useState } from 'react'
import { post, fmtT, clockOf, parseT, useApi, get } from './api'
import { useStore } from './state'
import EChart, { C, STATE_COLOR } from './EChart'

/* ---------- Panel with a finding-style title and an Explain-with-AI button ---------- */
export function Panel({ title, sub, focus, children, actions, style }) {
  const { runId, win } = useStore()
  const [note, setNote] = useState(null)
  const [busy, setBusy] = useState(false)
  const explain = async () => {
    setBusy(true)
    try {
      setNote(await post('/api/ai/summary', { run_id: runId, from: win[0], to: win[1], focus: focus || title }))
    } catch (e) { setNote({ text: 'Could not reach the analyst: ' + e.message, source: 'error' }) }
    setBusy(false)
  }
  return (
    <section className="panel" style={style}>
      <div className="panel-head">
        <div>
          <h2>{title}</h2>
          {sub && <p className="sub">{sub}</p>}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {actions}
          {focus !== false && <button className="explain" onClick={explain} disabled={busy}>{busy ? 'Explaining…' : 'Explain with AI'}</button>}
        </div>
      </div>
      {children}
      {note && <AiNote note={note} onClose={() => setNote(null)} />}
    </section>
  )
}

export function AiNote({ note, onClose }) {
  return (
    <div className="ai-note">
      {note.text}
      <span className="src">
        {note.source === 'data' ? 'Written from the data (no AI quota used)'
          : note.source === 'rule-based' ? `Written from the data · AI unavailable: ${note.reason || 'unknown reason'}`
          : note.source === 'error' ? 'Analyst error' : `AI analyst · ${note.source}`}
        {note.source === 'rule-based' || note.source === 'data' || note.source === 'error' ? ''
          : note.unmatched?.length ? ` · check: ${note.unmatched.join(', ')} not found in the data` : ' · every figure traced to the data'}
        {onClose && <> · <button className="explain" style={{ padding: '0 6px' }} onClick={onClose}>close</button></>}
      </span>
    </div>
  )
}

export function Kpi({ label, value, delta, deltaClass, note }) {
  return (
    <div className="kpi">
      <span className="lbl">{label}</span>
      <span className="v">{value}</span>
      {delta && <span className={'d ' + (deltaClass || '')}>{delta}</span>}
      {note && <span className="d">{note}</span>}
    </div>
  )
}

export function Legend({ items }) {
  return <div className="legend">{items.map(([c, l]) => <span key={l}><i style={{ background: c }} />{l}</span>)}</div>
}

export function PageHead({ kicker, title, sub }) {
  return (
    <div className="page-head">
      <span className="lbl">{kicker}</span>
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </div>
  )
}

/** "vs whole video" change, as text. */
export function vsWhole(cur, whole, unit = '', invert = false) {
  if (cur == null || whole == null || whole === 0) return null
  const d = (cur - whole) / Math.abs(whole)
  if (Math.abs(d) < 0.02) return 'same as whole video'
  return `${d > 0 ? '+' : ''}${Math.round(d * 100)}% vs whole video${unit}`
}

/* ---------- Time control: Live / Range, video / clock time, drag-to-select ---------- */
export function TimeControl() {
  const s = useStore()
  const { run, mode, setMode, liveSpan, setLiveSpan, win, pickRange, timeBase, setTimeBase, tick, runId } = s
  const [series] = useApi(runId ? `/api/runs/${runId}/series?frm=0&to=1e9&bucket=10` : null, [Math.floor(tick / 5)])
  const [fromTxt, setFromTxt] = useState('')
  const [toTxt, setToTxt] = useState('')
  // the strip runs up to 'now' (no fixed end): a looping live run has no end time
  const total = Math.max(run?.analysed_sec || 0, 60)
  const show = (t) => timeBase === 'clock' && clockOf(run, t) ? clockOf(run, t) : fmtT(t)

  const option = useMemo(() => {
    if (!series) return null
    const zones = Object.keys(series).filter(z => z !== 'bus_bay')
    const byT = {}
    zones.forEach(z => series[z].forEach(p => { byT[p.t] = (byT[p.t] || 0) + p.vehicles }))
    const ts = Object.keys(byT).map(Number).sort((a, b) => a - b)
    const heavy = {}
    zones.forEach(z => series[z].forEach(p => {
      const lvl = { FREE: 0, MODERATE: 1, HEAVY: 2 }[p.state]
      heavy[p.t] = Math.max(heavy[p.t] ?? 0, lvl)
    }))
    return {
      animation: false,
      grid: { left: 22, right: 22, top: 4, bottom: 18 },
      xAxis: { type: 'value', min: 0, max: total, axisLabel: { formatter: (v) => show(v), fontSize: 10 }, splitLine: { show: false } },
      yAxis: { type: 'value', show: false },
      brush: { xAxisIndex: 0, brushType: 'lineX', brushMode: 'single', transformable: false,
        brushStyle: { color: 'rgba(230,237,243,.08)', borderColor: '#e6edf3' }, outOfBrush: { colorAlpha: 0.35 } },
      toolbox: { show: false },
      series: [
        { type: 'bar', barWidth: '100%', data: ts.map(t => ({ value: [t + 5, byT[t]], itemStyle: { color: [C.free, C.moderate, C.heavy][heavy[t]] } })), silent: true },
        { type: 'line', data: [], markArea: { silent: true, itemStyle: { color: 'rgba(255,255,255,.035)' },
          data: [[{ xAxis: run?.analysed_sec || 0 }, { xAxis: total }]] },
          markLine: { silent: true, symbol: 'none', label: { show: false },
            lineStyle: { color: mode === 'live' ? C.risk : '#e6edf3', type: 'solid', width: 1 },
            data: mode === 'live' ? [{ xAxis: run?.analysed_sec || 0 }] : [{ xAxis: win[0] }, { xAxis: win[1] }] } },
      ],
    }
  }, [series, total, win, mode, timeBase, run?.analysed_sec])

  const onEvents = useMemo(() => ({
    brushEnd: (e) => {
      const area = e.areas?.[0]
      if (area?.coordRange) pickRange(area.coordRange[0], area.coordRange[1])
    },
    finished: function () {},
  }), [pickRange])

  const applyTyped = () => {
    const a = parseT(fromTxt), b = parseT(toTxt)
    if (a != null && b != null && b > a) pickRange(a, b)
  }

  if (!run) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div className="seg" role="group" aria-label="Time mode">
          <button aria-pressed={mode === 'live'} onClick={() => setMode('live')}>● Live</button>
          <button aria-pressed={mode === 'range'} onClick={() => { setMode('range') }}>Range</button>
        </div>
        {mode === 'live' ? (
          <div className="seg" role="group" aria-label="Live window">
            {[[0, 'All so far'], [300, 'Last 5 min'], [900, 'Last 15 min'], [60, 'Last 1 min']].map(([v, l]) =>
              <button key={v} aria-pressed={liveSpan === v} onClick={() => setLiveSpan(v)}>{l}</button>)}
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <label className="lbl" htmlFor="tf">From</label>
            <input id="tf" className="inp mono" style={{ width: 84 }} placeholder={fmtT(win[0])} value={fromTxt} onChange={e => setFromTxt(e.target.value)} onKeyDown={e => e.key === 'Enter' && applyTyped()} />
            <label className="lbl" htmlFor="tt">To</label>
            <input id="tt" className="inp mono" style={{ width: 84 }} placeholder={fmtT(win[1])} value={toTxt} onChange={e => setToTxt(e.target.value)} onKeyDown={e => e.key === 'Enter' && applyTyped()} />
            <button className="btn small" onClick={applyTyped}>Apply</button>
            <button className="btn ghost small" onClick={() => pickRange(0, total)}>Full video</button>
          </div>
        )}
        <span className="mono" style={{ fontSize: 13 }}>
          Showing {show(win[0])} – {show(win[1])} <span className="muted">({fmtT(win[1] - win[0])})</span>
        </span>
        <span style={{ flex: 1 }} />
        <div className="seg" role="group" aria-label="Time base">
          <button aria-pressed={timeBase === 'video'} onClick={() => setTimeBase('video')}>Video time</button>
          <button aria-pressed={timeBase === 'clock'} onClick={() => setTimeBase('clock')} disabled={!run.recorded_start}>Clock time</button>
        </div>
      </div>
      <EChart option={option} height={52} onEvents={onEvents} brushX />
      <span className="muted" style={{ fontSize: 12 }}>Drag across the strip to analyse any stretch. Bar height = vehicles on the road, colour = worst congestion state.</span>
    </div>
  )
}

/* ---------- Run header: location, run picker, live progress ---------- */
export function RunBar({ onAdd }) {
  const { runs, runId, setRunId, run, processing } = useStore()
  const stop = () => post(`/api/runs/${runId}/stop`, {})
  const rtf = run?.proc_seconds ? (run.analysed_sec / run.proc_seconds) : null
  return (
    <>
      <div className="brand"><b>Traffic Intelligence</b><span className="lbl">CCVR · RVCE · v14</span></div>
      <label className="lbl" htmlFor="runsel">Video</label>
      <select id="runsel" className="sel" value={runId ?? ''} onChange={e => setRunId(Number(e.target.value))}>
        {runs.map(r => <option key={r.id} value={r.id}>{r.location} · {r.label}{r.status === 'processing' ? ' (live)' : ''}</option>)}
      </select>
      {processing && (
        <span className="livepill"><i />LIVE · {(run.analysed_sec || 0) < 1 ? `starting · ${run.frames_analysed || 0} frames analysed` : fmtT(run.analysed_sec)}
          {rtf ? ` · ${rtf.toFixed(1)}× real time` : ''}</span>
      )}
      {processing && <button className="btn ghost small" onClick={stop}>Stop</button>}
      {run?.status === 'queued' && <span className="lbl">starting: loading the detector (up to a minute the first time)…</span>}
      {run && !processing && run.status !== 'queued' && <span className="lbl">{run.status}</span>}
      {run?.status === 'failed' && <span style={{ color: 'var(--risk)', fontSize: 12, maxWidth: 420 }} title={run.error}>
        Analysis failed: {String(run.error || '').slice(0, 120)} (full log: data\runs\run{run.id}.log)</span>}
      <span style={{ flex: 1 }} />
      {run && !processing && (
        <button className="btn ghost" onClick={() => onAdd({ location: run.location, mode: 'live', loop: true })}
          title="Play this video again as a live stream; it keeps looping until you press Stop">Replay live</button>
      )}
      <button className="btn" onClick={() => onAdd({})}>Add video</button>
    </>
  )
}

/* ---------- Add video ---------- */
const lastPath = () => { try { return localStorage.getItem('ti.lastPath') || '' } catch { return '' } }

export function AddVideo({ onClose, prefill = {} }) {
  const { setRunId, refreshRuns, setMode: setTimeMode } = useStore()
  const [locs] = useApi('/api/locations')
  const [file, setFile] = useState(null)
  const [path, setPath] = useState(lastPath())
  const [loc, setLoc] = useState(prefill.location || '')
  const [start, setStart] = useState('')
  const [mode, setMode] = useState(prefill.mode || 'live')
  const [loop, setLoop] = useState(!!prefill.loop)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const submit = async () => {
    setBusy(true); setErr(null)
    try {
      const f = new FormData()
      f.append('location', loc || locs?.[0]?.name || 'New location')
      if (start) f.append('recorded_start', start)
      f.append('mode', mode)
      f.append('loop', mode === 'live' && loop ? 'true' : 'false')
      if (path) { try { localStorage.setItem('ti.lastPath', path) } catch { /* private window */ } }
      let r
      if (file) { f.append('video', file); r = await post('/api/runs', f) }
      else { f.append('path', path); r = await post('/api/runs/from-file', f) }
      await refreshRuns()
      setRunId(r.run_id)
      setTimeMode('live')
      onClose()
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="Add video" onClick={e => e.stopPropagation()}>
        <h2 style={{ margin: 0 }}>Add a video</h2>
        <div className="field">
          <label className="lbl" htmlFor="vf">Upload a file</label>
          <input id="vf" type="file" accept="video/*" onChange={e => setFile(e.target.files[0])} />
        </div>
        <div className="field">
          <label className="lbl" htmlFor="vp">…or a video already on this computer (full path, no upload)</label>
          <input id="vp" className="inp" placeholder="C:\videos\20261109_153435.mp4" value={path} onChange={e => setPath(e.target.value)} />
        </div>
        <div className="field">
          <label className="lbl" htmlFor="vl">Location</label>
          <input id="vl" className="inp" list="locs" placeholder={locs?.[0]?.name} value={loc} onChange={e => setLoc(e.target.value)} />
          <datalist id="locs">{locs?.map(l => <option key={l.id} value={l.name} />)}</datalist>
          <span className="muted" style={{ fontSize: 12 }}>A known location reuses its saved camera setup, so speed and risk work straight away.</span>
        </div>
        <div className="field">
          <label className="lbl" htmlFor="vs">Recording start (clock time)</label>
          <input id="vs" className="inp" type="datetime-local" step="1" value={start} onChange={e => setStart(e.target.value)} />
          <span className="muted" style={{ fontSize: 12 }}>Left empty, it is read from a phone-style file name (YYYYMMDD_HHMMSS).</span>
        </div>
        <div className="field">
          <span className="lbl">Analysis</span>
          <div className="seg">
            <button aria-pressed={mode === 'live'} onClick={() => setMode('live')}>Live · 1× stream, loops until Stop</button>
            <button aria-pressed={mode === 'fast'} onClick={() => setMode('fast')}>Fast · as quick as the GPU allows</button>
          </div>
        </div>
        {mode === 'live' && <span className="muted" style={{ fontSize: 13 }}>Live runs like a camera feed: when the video ends it starts again and the time keeps counting on, until you press Stop.</span>}
        {err && <span style={{ color: 'var(--risk)' }}>{err}</span>}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={submit} disabled={busy || (!file && !path)}>{busy ? 'Starting…' : 'Start analysis'}</button>
        </div>
      </div>
    </div>
  )
}
