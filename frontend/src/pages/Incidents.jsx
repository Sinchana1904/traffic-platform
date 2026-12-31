import { useEffect, useMemo, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { useApi, fmtN, fmtT, pct, post } from '../api'
import { useStore, useWin } from '../state'
import EChart, { C, CLASS_LABEL, SEV_COLOR, zoneShort } from '../EChart'
import { Panel, PageHead, Kpi, Legend, AiNote } from '../components'
import { groundModel } from '../geometry'
import { RiskSunburst } from '../advanced'
import { SurrogateSafety, InteractionGraph, RiskContour } from '../advanced2'

const SEVS = ['CRITICAL', 'HIGH RISK', 'SPEEDING']

export default function Incidents() {
  const { run, pickRange } = useStore()
  const { q, runId, tick, win } = useWin()
  const [events] = useApi(runId ? `/api/runs/${runId}/events?${q}` : null, [tick])
  const [anoms] = useApi(runId ? `/api/runs/${runId}/anomalies` : null, [Math.floor(tick / 15)])
  const [changes] = useApi(runId ? `/api/runs/${runId}/adv/changes?frm=0&to=1e9` : null, [Math.floor(tick / 15)])
  const [perMin] = useApi(runId ? `/api/runs/${runId}/series?frm=0&to=1e9&bucket=60` : null, [Math.floor(tick / 15)])
  const [traj] = useApi(runId ? `/api/runs/${runId}/trajectories?${q}&limit=250` : null, [Math.floor(tick / 5)])
  const [cmp] = useApi('/api/compare', [Math.floor(tick / 30)])
  const [sel, setSel] = useState(null)
  const [filter, setFilter] = useState('ALL')
  const [cubeColor, setCubeColor] = useState('class')
  if (!run) return null

  const shown = (events || []).filter(e => filter === 'ALL' || e.severity === filter)
  const counts = Object.fromEntries(SEVS.map(s => [s, (events || []).filter(e => e.severity === s).length]))
  const selected = shown.find(e => e.id === sel) || shown.filter(e => e.severity !== 'SPEEDING').slice(-1)[0] || shown.slice(-1)[0]

  return (
    <>
      <PageHead kicker="Incident & geospatial analytics" title={title(counts, events)}
        sub="Risk flags: SPEEDING = over the limit; HIGH RISK = speeding within 3 m of another vehicle; CRITICAL = the same, involving a two-wheeler / three-wheeler. Flags are risk indicators, not recorded accidents." />

      <section className="kpis">
        <Kpi label="Critical" value={fmtN(counts.CRITICAL)} deltaClass="risk" delta="two-/three-wheeler at risk" />
        <Kpi label="High risk" value={fmtN(counts['HIGH RISK'])} />
        <Kpi label="Speeding" value={fmtN(counts.SPEEDING)} note={`limit ${run.scene?.thresholds?.speed_limit_kmph ?? 40} km/h`} />
        <Kpi label="Anomalous minutes" value={fmtN((anoms || []).length)} note="in the whole video" />
      </section>

      <Panel title={timelineTitle(events)} sub="Each dot is one flag; larger = faster. Click a dot to inspect it." focus="when risk flags happened">
        <Timeline events={events} onPick={setSel} selected={selected?.id} />
      </Panel>

      <div className="grid g2">
        <Panel title="Flag log" sub="Filter by severity; click a row to inspect it." focus={false}
          actions={<div className="seg" role="group" aria-label="Severity filter">
            {['ALL', ...SEVS].map(s => <button key={s} aria-pressed={filter === s} onClick={() => setFilter(s)}>{s === 'ALL' ? 'All' : s.toLowerCase()}</button>)}
          </div>}>
          <div className="scroll" style={{ maxHeight: 360 }}>
            <table className="t">
              <thead><tr><th>Time</th><th>Severity</th><th>Vehicle</th><th>Near</th><th className="n">km/h</th><th className="n">Gap</th></tr></thead>
              <tbody>
                {[...shown].reverse().slice(0, 300).map(e => (
                  <tr key={e.id} className={e.id === selected?.id ? 'sel' : ''} onClick={() => setSel(e.id)} style={{ cursor: 'pointer' }}>
                    <td className="mono">{fmtT(e.t)}</td>
                    <td><span className={'sev ' + e.severity.split(' ')[0]}>{e.severity}</span></td>
                    <td>{CLASS_LABEL[e.cls] || e.cls} · {zoneShort(e.zone)}</td>
                    <td>{e.other_cls ? CLASS_LABEL[e.other_cls] : '–'}</td>
                    <td className="n">{fmtN(e.speed)}</td>
                    <td className="n">{e.gap_m != null ? `${e.gap_m} m` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <EventDetail ev={selected} run={run} onJump={(t) => pickRange(Math.max(0, t - 15), t + 15)} />
      </div>

      <SurrogateSafety />

      <div className="grid g2">
        <InteractionGraph />
        <RiskContour />
      </div>

      <div className="grid g2">
        <RiskSunburst events={events} />
        <Panel title={densityTitle(events)} sub="Where on the road flags concentrate (all severities in the window), drawn on the camera view." focus="where risk flags concentrate on the road">
          <Density events={events} run={run} />
        </Panel>
      </div>

      <Panel title={anomTitle(anoms)} sub="Vehicles per minute. Orange dots = anomalies: single minutes more than 3 standard deviations from the previous 10. Cyan lines = change points found by Bayesian online change-point detection: moments the traffic pattern itself shifted; the dashed steps show the average level before and after. Shaded = selected window."
          focus="anomalies in flow and speed">
          <Anomalies perMin={perMin} anoms={anoms} win={win} changes={changes} />
      </Panel>

      <div className="grid g2">
        <Panel title="Space-time cube" sub="Floor = the road in metres, height = time. Each line is one vehicle: shallow lines are moving fast, vertical lines are standing still. Orange = risk flags. Switch the colour to speed for the 4th dimension."
          focus="vehicle trajectories in space and time"
          actions={<div className="seg" role="group" aria-label="Cube colour">
            <button aria-pressed={cubeColor === 'class'} onClick={() => setCubeColor('class')}>Class</button>
            <button aria-pressed={cubeColor === 'speed'} onClick={() => setCubeColor('speed')}>Speed</button>
          </div>}>
          <SpaceTimeCube traj={traj} events={events} run={run} colorBy={cubeColor} />
          {cubeColor === 'class' ? <Legend items={Object.entries(CLASS_LABEL).map(([c, l]) => [C.classes[c], l])} />
            : <Legend items={[[C.heavy, 'Slow'], [C.moderate, '~15 km/h'], [C.free, '~30 km/h'], ['#4a7bb3', '45 km/h +']]} />}
        </Panel>
        <Panel title="Traffic map" sub="Every recorded location. Circle size = risk flags per hour, colour = share of time heavily congested." focus={false}>
          <TrafficMap rows={cmp} />
        </Panel>
      </div>
    </>
  )
}

function title(counts, events) {
  if (!events) return 'Incidents'
  if (!events.length) return 'No risk flags in this window'
  return `${counts.CRITICAL} critical flags in this window, out of ${events.length} in total`
}

function timelineTitle(events) {
  if (!events?.length) return 'Risk flag timeline'
  const bins = {}
  events.forEach(e => { const b = Math.floor(e.t / 60); bins[b] = (bins[b] || 0) + 1 })
  const [b, n] = Object.entries(bins).sort((a, b) => b[1] - a[1])[0]
  return `Flags cluster around ${fmtT(b * 60)}–${fmtT(b * 60 + 60)} (${n} in that minute)`
}

function Timeline({ events, onPick, selected }) {
  const option = useMemo(() => {
    if (!events) return null
    return {
      animation: false,
      tooltip: { formatter: p => { const e = p.data.e; return `${fmtT(e.t)} · ${e.severity}<br/>${CLASS_LABEL[e.cls]} ${e.speed} km/h${e.other_cls ? ` near ${CLASS_LABEL[e.other_cls]} (${e.gap_m} m)` : ''}` } },
      grid: { left: 80, right: 16, top: 8, bottom: 24 },
      xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: fmtT } },
      yAxis: { type: 'category', data: [...SEVS].reverse(), axisLabel: { color: C.text, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 11 } },
      series: [{ type: 'scatter', data: events.map(e => ({ value: [e.t, e.severity], e, symbolSize: 5 + Math.max(0, (e.speed - 35)) / 3,
        itemStyle: { color: SEV_COLOR[e.severity], opacity: e.id === selected ? 1 : 0.75, borderColor: e.id === selected ? '#fff' : 'transparent', borderWidth: 2 } })) }],
    }
  }, [events, selected])
  const onEvents = useMemo(() => ({ click: p => p.data?.e && onPick(p.data.e.id) }), [onPick])
  return option ? <EChart option={option} height={170} onEvents={onEvents} /> : <div className="empty">Waiting for data…</div>
}

function EventDetail({ ev, run, onJump }) {
  const [note, setNote] = useState(null)
  const [busy, setBusy] = useState(false)
  const [snapOk, setSnapOk] = useState(true)
  useEffect(() => { setNote(null); setSnapOk(true) }, [ev?.id])
  if (!ev) return <section className="panel"><div className="empty">Select a flag to inspect it.</div></section>
  const explain = async () => {
    setBusy(true)
    try {
      setNote(await post('/api/ai/ask', { run_id: run.id, from: Math.max(0, ev.t - 10), to: ev.t + 10,
        question: `Explain the ${ev.severity} risk flag at ${fmtT(ev.t)}: a ${ev.cls} at ${ev.speed} km/h${ev.other_cls ? ` ${ev.gap_m} m from a ${ev.other_cls}` : ''} on the ${ev.zone}. What was the traffic doing around it?` }))
    } catch (e) { setNote({ text: e.message, source: 'error' }) }
    setBusy(false)
  }
  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>{CLASS_LABEL[ev.cls]} at {ev.speed} km/h, {fmtT(ev.t)}</h2>
          <p className="sub">{ev.severity}{ev.other_cls ? ` · ${ev.gap_m} m from a ${CLASS_LABEL[ev.other_cls].toLowerCase()}` : ''} · {zoneShort(ev.zone)} carriageway</p>
        </div>
        <span className={'sev ' + ev.severity.split(' ')[0]}>{ev.severity}</span>
      </div>
      {snapOk
        ? <img src={`/api/runs/${run.id}/events/${ev.id}.jpg`} alt={`Frame at the flag: ${ev.cls} boxed in orange`} style={{ width: '100%', borderRadius: 3 }} onError={() => setSnapOk(false)} />
        : <MarkerOnBackground run={run} x={ev.x} y={ev.y} />}
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn small" onClick={explain} disabled={busy}>{busy ? 'Explaining…' : 'Explain with AI'}</button>
        <button className="btn ghost small" onClick={() => onJump(ev.t)}>Analyse ±15 s around it</button>
      </div>
      {note && <AiNote note={note} />}
    </section>
  )
}

function MarkerOnBackground({ run, x, y }) {
  return (
    <div style={{ position: 'relative' }}>
      <img src={`/api/locations/${run.location_id}/background.jpg`} alt="Road with the flag position marked" style={{ width: '100%', display: 'block', borderRadius: 3, opacity: .85 }} />
      <span aria-hidden="true" style={{ position: 'absolute', left: `${x / run.width * 100}%`, top: `${y / run.height * 100}%`, width: 26, height: 26, margin: -13, borderRadius: '50%', border: `2px solid ${C.risk}` }} />
    </div>
  )
}

function densityTitle(events) {
  if (!events?.length) return 'Risk density'
  const by = {}
  events.forEach(e => { by[e.zone] = (by[e.zone] || 0) + 1 })
  const [z, n] = Object.entries(by).sort((a, b) => b[1] - a[1])[0]
  return `${pct(n / events.length)} of flags are on the ${zoneShort(z).toLowerCase()} carriageway`
}

function Density({ events, run }) {
  const ref = useRef(null)
  useEffect(() => {
    const cv = ref.current
    if (!cv || !events) return
    const img = new Image()
    img.onload = () => {
      cv.width = run.width; cv.height = run.height
      const ctx = cv.getContext('2d')
      ctx.drawImage(img, 0, 0, run.width, run.height)
      ctx.fillStyle = 'rgba(11,14,19,.55)'; ctx.fillRect(0, 0, run.width, run.height)
      const acc = document.createElement('canvas'); acc.width = run.width; acc.height = run.height
      const a = acc.getContext('2d')
      const r = run.width / 40
      events.forEach(e => {
        const g = a.createRadialGradient(e.x, e.y, 0, e.x, e.y, r)
        const w = e.severity === 'CRITICAL' ? 0.5 : e.severity === 'HIGH RISK' ? 0.35 : 0.18
        g.addColorStop(0, `rgba(255,107,53,${w})`); g.addColorStop(1, 'rgba(255,107,53,0)')
        a.fillStyle = g; a.fillRect(e.x - r, e.y - r, 2 * r, 2 * r)
      })
      ctx.globalCompositeOperation = 'lighter'; ctx.drawImage(acc, 0, 0); ctx.globalCompositeOperation = 'source-over'
    }
    img.src = `/api/locations/${run.location_id}/background.jpg`
  }, [events, run])
  return <canvas ref={ref} style={{ width: '100%', borderRadius: 3 }} aria-label="Risk density over the camera view" />
}

function anomTitle(anoms) {
  if (!anoms) return 'Anomaly detection'
  if (!anoms.length) return 'No anomalous minutes: traffic stayed within its normal range'
  const a = anoms[0]
  return `${anoms.length} unusual minute${anoms.length > 1 ? 's' : ''}; first at ${fmtT(a.t)} (${a.metric} ${a.value} vs ~${a.expected} expected)`
}

function Anomalies({ perMin, anoms, win, changes }) {
  const option = useMemo(() => {
    if (!perMin) return null
    const byT = {}
    Object.entries(perMin).forEach(([z, pts]) => { if (z === 'bus_bay') return; pts.forEach(p => { byT[p.t] = (byT[p.t] || 0) + p.crossed }) })
    const ts = Object.keys(byT).map(Number).sort((a, b) => a - b)
    const marks = (anoms || []).filter(a => a.metric === 'crossed' || a.metric === 'speed' || a.metric === 'queue')
    return {
      tooltip: { trigger: 'axis' },
      grid: { left: 40, right: 16, top: 16, bottom: 24 },
      xAxis: { type: 'value', min: 0, max: 'dataMax', axisLabel: { formatter: fmtT } },
      yAxis: { type: 'value', name: 'veh/min' },
      series: [{ type: 'line', showSymbol: false, lineStyle: { color: C.moderate, width: 2 }, data: ts.map(t => [t + 30, byT[t]]),
        markArea: { silent: true, itemStyle: { color: 'rgba(230,237,243,.06)' }, data: [[{ xAxis: win[0] }, { xAxis: win[1] }]] } },
      { type: 'scatter', symbolSize: 11, itemStyle: { color: C.risk }, data: marks.map(a => ({ value: [a.t + 30, byT[a.t] ?? 0], a })),
        tooltip: { formatter: p => `${fmtT(p.data.a.t)} · ${zoneShort(p.data.a.zone)} ${p.data.a.metric}: ${p.data.a.value} (expected ~${p.data.a.expected}, z=${p.data.a.z})` } },
      // Bayesian change points: where the traffic pattern shifted (vertical
      // lines) and the average level of each stretch between them (steps)
      { type: 'line', step: 'end', showSymbol: false, lineStyle: { color: C.text, width: 1, type: 'dashed', opacity: 0.7 }, tooltip: { show: false },
        data: (changes?.segments || []).flatMap(s => [[s.from, s.mean_flow / 60], [s.to, s.mean_flow / 60]]),
        markLine: { silent: true, symbol: 'none', lineStyle: { color: C.heavy, width: 1.5 },
          label: { formatter: p => `shift at ${fmtT(p.value)}`, color: C.heavy, fontFamily: 'IBM Plex Mono, ui-monospace, monospace', fontSize: 10 },
          data: (changes?.points || []).map(c => ({ xAxis: c.t })) } }],
    }
  }, [perMin, anoms, win, changes])
  return option ? <EChart option={option} height={240} /> : <div className="empty">Needs about 15 analysed minutes.</div>
}

export function SpaceTimeCube({ traj, events, run, height = 460, colorBy = 'class' }) {
  const option = useMemo(() => {
    if (!traj?.length) return null
    const lines = {}
    let tmin = 1e9, tmax = 0
    traj.forEach(tr => {
      const pts = tr.pts.filter(p => p[3] != null && p[4] != null && p[4] < 70).map(p => [p[3], p[4], p[0]])
      if (pts.length < 3) return
      pts.forEach(p => { tmin = Math.min(tmin, p[2]); tmax = Math.max(tmax, p[2]) })
      ;(lines[tr.cls] = lines[tr.cls] || []).push(pts)
    })
    const gm = groundModel(run?.scene?.camera, run?.width, run?.height)
    const ev = (events || []).map(e => { const g = gm?.toGround(e.x, e.y); return g && g[1] < 70 ? [g[0], g[1], e.t] : null }).filter(Boolean)
    return {
      tooltip: { show: false },
      xAxis3D: { type: 'value', name: 'across (m)' },
      yAxis3D: { type: 'value', name: 'along road (m)', min: 0, max: 70 },
      zAxis3D: { type: 'value', name: 'time', min: Math.floor(tmin), max: Math.ceil(tmax), axisLabel: { formatter: v => fmtT(v) } },
      grid3D: {
        boxWidth: 70, boxDepth: 140, boxHeight: 110, environment: '#0b0e13',
        axisLine: { lineStyle: { color: '#2c3542' } }, axisPointer: { show: false },
        axisLabel: { textStyle: { color: C.muted, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 10 } },
        splitLine: { lineStyle: { color: '#1b222c' } },
        viewControl: { alpha: 18, beta: 140, distance: 260 },
      },
      // 4th dimension: colour by vehicle class, or by speed (each point's own speed)
      visualMap: colorBy === 'speed' ? { show: true, dimension: 3, min: 0, max: 45, seriesIndex: 0, right: 0, top: 10, itemHeight: 120,
        text: ['45 km/h', '0'], textStyle: { color: C.muted, fontSize: 10 }, inRange: { color: [C.heavy, C.moderate, C.free, '#4a7bb3'] } } : undefined,
      series: colorBy === 'speed' ? [
        { type: 'scatter3D', symbolSize: 3, data: traj.flatMap(tr => tr.pts.filter(p => p[3] != null && p[4] != null && p[4] < 70 && p[5] != null).map(p => [p[3], p[4], p[0], p[5]])) },
        ...(ev.length ? [{ type: 'scatter3D', data: ev, symbolSize: 4, itemStyle: { color: C.risk, opacity: 0.8 } }] : []),
      ] : [
        // one line3D series per vehicle (lines3D only works on maps/globes)
        ...Object.entries(lines).flatMap(([cls, list]) => list.slice(0, 60).map(pts => ({ type: 'line3D', data: pts,
          lineStyle: { width: 1.6, color: C.classes[cls] || C.muted, opacity: 0.85 } }))),
        ...(ev.length ? [{ type: 'scatter3D', data: ev, symbolSize: 6, itemStyle: { color: C.risk } }] : []),
      ],
    }
  }, [traj, events, run, colorBy])
  if (!run?.scene?.camera) return <div className="empty">Needs a calibrated camera.</div>
  return option ? <EChart option={option} height={height} notMerge /> : <div className="empty">Waiting for trajectories…</div>
}

function TrafficMap({ rows }) {
  const el = useRef(null)
  const map = useRef(null)
  const layer = useRef(null)
  useEffect(() => {
    map.current = L.map(el.current, { zoomControl: true, attributionControl: true }).setView([12.95, 77.55], 11)
    // Esri's dark grey canvas needs no API key; if it cannot load, fall back to
    // OpenStreetMap tiles darkened with a CSS filter to match the theme
    const esri = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles © Esri — Esri, DeLorme, NAVTEQ', maxZoom: 16,
    }).addTo(map.current)
    let switched = false
    esri.on('tileerror', () => {
      if (switched) return
      switched = true
      map.current.removeLayer(esri)
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors', maxZoom: 19, className: 'osm-dark',
      }).addTo(map.current)
    })
    layer.current = L.layerGroup().addTo(map.current)
    return () => map.current.remove()
  }, [])
  useEffect(() => {
    if (!rows || !layer.current) return
    layer.current.clearLayers()
    const pts = rows.filter(r => r.lat != null)
    pts.forEach(r => {
      const heavy = r.heavy_share || 0
      const col = heavy > 0.15 ? C.heavy : heavy > 0.05 ? C.moderate : C.free
      L.circleMarker([r.lat, r.lon], { radius: 8 + Math.sqrt(r.incidents_per_hour || 0) / 2, color: C.risk, weight: 2, fillColor: col, fillOpacity: 0.85 })
        .bindTooltip(`<b>${r.location}</b><br/>${fmtN(r.flow_per_hour)} veh/h · heavy ${pct(heavy)}<br/>${fmtN(r.incidents_per_hour)} risk flags/h`, { direction: 'top' })
        .addTo(layer.current)
    })
    if (pts.length === 1) map.current.setView([pts[0].lat, pts[0].lon], 15)
    else if (pts.length > 1) map.current.fitBounds(pts.map(p => [p.lat, p.lon]), { padding: [40, 40] })
  }, [rows])
  return <div ref={el} style={{ height: 300, borderRadius: 3 }} role="img" aria-label="Map of recorded locations" />
}
