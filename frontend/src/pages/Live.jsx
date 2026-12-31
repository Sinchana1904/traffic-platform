import { useEffect, useMemo, useRef, useState } from 'react'
import { useApi, fmtN, fmtT, post, get } from '../api'
import { useStore, useWin } from '../state'
import { C, CLASS_LABEL, ZONE_LABEL, zoneShort, STATE_COLOR } from '../EChart'
import { Panel, PageHead, Kpi, Legend, AiNote } from '../components'
import { Forecast } from '../advanced2'

export default function Live() {
  const { run, runs, setRunId, processing, tick } = useStore()
  const { runId } = useWin()
  const [layers, setLayers] = useState({ boxes: true, trails: true, density: true })
  const [latest] = useApi(runId ? `/api/runs/${runId}/series?frm=${Math.max(0, (run?.analysed_sec || 0) - 5)}&to=${run?.analysed_sec || 0}&bucket=5` : null, [tick])
  if (!run) return null

  const now = {}
  Object.entries(latest || {}).forEach(([z, pts]) => { now[z] = pts[pts.length - 1] })
  const toggle = (k) => setLayers(l => ({ ...l, [k]: !l[k] }))

  return (
    <>
      <PageHead kicker="Live monitoring & AI insights" title={processing ? `Watching ${run.location} live: ${fmtT(run.analysed_sec)} analysed` : `${run.location}: analysis ${run.status}`}
        sub={processing ? 'The video is fed to the analyzer as a live stream and every page updates once a second.' : 'Showing the last analysed frame. Start a live analysis with “Add video”.'} />

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 2.2fr) minmax(280px, 1fr)' }}>
        <Panel title="Live feed" sub="Detections drawn by the dashboard from the analyzer's output, refreshed several times a second." focus={false}
          actions={<div className="seg" role="group" aria-label="Overlays">
            <button aria-pressed={layers.boxes} onClick={() => toggle('boxes')}>Detections</button>
            <button aria-pressed={layers.trails} onClick={() => toggle('trails')}>Trajectories</button>
            <button aria-pressed={layers.density} onClick={() => toggle('density')}>Density</button>
          </div>}>
          <LiveFeed run={run} layers={layers} now={now} active={processing} />
          <Legend items={[...Object.entries(CLASS_LABEL).map(([c, l]) => [C.classes[c], l]), [C.free, 'Free'], [C.moderate, 'Moderate'], [C.heavy, 'Heavy']]} />
        </Panel>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section className="panel">
            <span className="lbl">Right now (last 5 s)</span>
            {Object.entries(now).map(([z, p]) => (
              <div key={z} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 4, borderTop: '1px solid var(--line)', paddingTop: 8 }}>
                <span>{ZONE_LABEL[z] || z}</span>
                <span className="mono" style={{ color: STATE_COLOR[p.state] === C.free ? C.muted : STATE_COLOR[p.state] }}>{p.state}</span>
                <span className="mono muted" style={{ fontSize: 12 }}>{fmtN(p.vehicles, 1)} veh · queue {p.queue}{p.speed != null ? ` · ${p.speed} km/h` : ''}</span>
              </div>
            ))}
          </section>
          <InsightFeed run={run} />
        </div>
      </div>

      <Forecast />

      <Panel title="Camera grid" sub="Every analysed video, one tile per camera. Border colour = its current traffic state. Click a tile to make it the main feed." focus={false}>
        <CameraGrid runs={runs} current={run.id} onPick={setRunId} tick={tick} />
      </Panel>
    </>
  )
}

function LiveFeed({ run, layers, now, active }) {
  const cv = useRef(null)
  const imgRef = useRef(new Image())
  const [data, setData] = useState(null)
  useEffect(() => {
    let stop = false
    const pull = async () => {
      try {
        const tr = await get(`/api/runs/${run.id}/tracks`)
        const img = new Image()
        img.onload = () => { if (!stop) { imgRef.current = img; setData(tr) } }
        img.src = `/api/runs/${run.id}/live.jpg?t=${Date.now()}`
      } catch { /* not started yet */ }
    }
    pull()
    const i = setInterval(pull, active ? 160 : 4000)
    return () => { stop = true; clearInterval(i) }
  }, [run.id, active])

  useEffect(() => {
    const c = cv.current, img = imgRef.current
    if (!c || !img.width) return
    c.width = img.width; c.height = img.height
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    if (layers.density && run.scene?.zones) {
      Object.entries(run.scene.zones).forEach(([z, pts]) => {
        if (z.startsWith('exclude') || !now[z]) return
        ctx.beginPath()
        pts.forEach(([x, y], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, x * img.width, y * img.height))
        ctx.closePath()
        const st = now[z].state
        ctx.fillStyle = st === 'HEAVY' ? 'rgba(165,236,255,.32)' : st === 'MODERATE' ? 'rgba(58,166,194,.28)' : 'rgba(36,83,95,.30)'
        ctx.fill()
      })
    }
    const tracks = data?.tracks || []
    if (layers.trails) {
      tracks.forEach(t => {
        if (!t.trail || t.trail.length < 2) return
        ctx.strokeStyle = C.classes[t.cls] || '#fff'; ctx.lineWidth = 2; ctx.globalAlpha = .8
        ctx.beginPath(); t.trail.forEach(([x, y], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, x, y)); ctx.stroke(); ctx.globalAlpha = 1
      })
    }
    if (layers.boxes) {
      ctx.font = `500 ${Math.max(10, img.width / 90)}px IBM Plex Mono, monospace`
      tracks.forEach(t => {
        const [x1, y1, x2, y2] = t.box
        const col = (t.speed ?? 0) > 40 ? C.risk : C.classes[t.cls] || '#fff'
        ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.strokeRect(x1, y1, x2 - x1, y2 - y1)
        const label = `#${t.id} ${t.speed != null ? t.speed + ' km/h' : ''}`
        const w = ctx.measureText(label).width + 6
        ctx.fillStyle = col; ctx.fillRect(x1, y1 - 14, w, 14)
        ctx.fillStyle = '#0b0e13'; ctx.fillText(label, x1 + 3, y1 - 3)
      })
    }
  }, [data, layers, now, run])

  return (
    <div style={{ position: 'relative' }}>
      <canvas ref={cv} style={{ width: '100%', background: '#000', borderRadius: 3, minHeight: 200 }} aria-label="Live camera feed with detections" />
      {data && <span className="mono" style={{ position: 'absolute', left: 10, top: 10, background: 'rgba(11,14,19,.8)', padding: '3px 8px', fontSize: 12, borderRadius: 2 }}>
        {active && <span style={{ color: C.risk }}>● </span>}{fmtT(data.t)} · {data.tracks.length} vehicles tracked{data.status === 'reconnecting' ? ' · reconnecting…' : ''}
      </span>}
    </div>
  )
}

function InsightFeed({ run }) {
  const { tick, processing } = useStore()
  const [items, setItems] = useState([])
  const [qText, setQText] = useState('')
  const [answer, setAnswer] = useState(null)
  const [busy, setBusy] = useState(false)
  const minute = Math.floor((run.analysed_sec || 0) / 60)
  const last = useRef(-1)
  useEffect(() => { setItems([]); last.current = -1 }, [run.id])
  useEffect(() => {
    // one insight per analysed minute while live: a summary of that minute
    if (!processing || minute < 1 || minute === last.current) return
    last.current = minute
    const t1 = minute * 60, t0 = t1 - 60
    post('/api/ai/summary', { run_id: run.id, from: t0, to: t1, focus: 'what changed in this minute', auto: true })
      .then(n => setItems(it => [{ t0, t1, ...n }, ...it].slice(0, 12))).catch(() => {})
  }, [minute, processing, run.id])
  const ask = async () => {
    if (!qText.trim()) return
    setBusy(true)
    try { setAnswer(await post('/api/ai/ask', { run_id: run.id, from: 0, to: run.analysed_sec, question: qText })) }
    catch (e) { setAnswer({ text: e.message, source: 'error' }) }
    setBusy(false)
  }
  return (
    <section className="panel" style={{ flex: 1 }}>
      <span className="lbl">Insights · one per minute while live (from the data; ask the AI below)</span>
      <div style={{ display: 'flex', gap: 6 }}>
        <label htmlFor="askq" style={{ position: 'absolute', left: -9999 }}>Ask the analyst</label>
        <input id="askq" className="inp" style={{ flex: 1 }} placeholder="Ask, e.g. when did the bus bay fill up?" value={qText} onChange={e => setQText(e.target.value)} onKeyDown={e => e.key === 'Enter' && ask()} />
        <button className="btn small" onClick={ask} disabled={busy}>{busy ? '…' : 'Ask'}</button>
      </div>
      {answer && <AiNote note={answer} onClose={() => setAnswer(null)} />}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflow: 'auto' }}>
        {items.length === 0 && <span className="muted" style={{ fontSize: 13 }}>{processing ? 'The first insight appears after one analysed minute.' : 'Insights appear while a video is analysed live.'}</span>}
        {items.map(it => (
          <div key={it.t0} style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
            <span className="mono" style={{ color: C.moderate, fontSize: 12 }}>{fmtT(it.t0)}–{fmtT(it.t1)}</span>
            <div style={{ fontSize: 13, lineHeight: 1.55 }}>{it.text}</div>
          </div>
        ))}
      </div>
    </section>
  )
}

function CameraGrid({ runs, current, onPick, tick }) {
  const [states, setStates] = useState({})
  useEffect(() => {
    runs.slice(0, 9).forEach(r => {
      const t = r.analysed_sec || 0
      get(`/api/runs/${r.id}/series?frm=${Math.max(0, t - 10)}&to=${t}&bucket=10`).then(s => {
        let worst = 'FREE', veh = 0
        Object.entries(s).forEach(([z, pts]) => { const p = pts[pts.length - 1]; if (!p || z === 'bus_bay') return; veh += p.vehicles; if (p.state === 'HEAVY' || (p.state === 'MODERATE' && worst === 'FREE')) worst = p.state })
        setStates(st => ({ ...st, [r.id]: { worst, veh } }))
      }).catch(() => {})
    })
  }, [runs.length, Math.floor(tick / 3)])
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 12 }}>
      {runs.slice(0, 9).map(r => {
        const st = states[r.id]
        return (
          <button key={r.id} onClick={() => onPick(r.id)} aria-pressed={r.id === current}
            style={{ all: 'unset', cursor: 'pointer', borderRadius: 4, overflow: 'hidden', background: 'var(--panel-2)',
              border: `2px solid ${r.id === current ? '#e6edf3' : st ? STATE_COLOR[st.worst] : 'var(--line)'}` }}>
            <img src={`/api/runs/${r.id}/live.jpg?t=${r.status === 'processing' ? tick : 0}`} alt={`${r.location} camera`} style={{ width: '100%', display: 'block', aspectRatio: '16/8', objectFit: 'cover', background: '#000' }} />
            <div style={{ padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontWeight: 500 }}>{r.location}</span>
              <span className="mono muted" style={{ fontSize: 11 }}>{r.label}</span>
              <span className="mono" style={{ fontSize: 12 }}>
                {r.status === 'processing' ? <span style={{ color: C.risk }}>● live </span> : `${r.status} · `}
                {st ? `${fmtN(st.veh, 0)} veh · ${st.worst.toLowerCase()}` : ''}
              </span>
            </div>
          </button>
        )
      })}
    </div>
  )
}
