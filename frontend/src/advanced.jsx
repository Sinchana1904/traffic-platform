/* The five "advanced" views. Each is a self-contained panel that reads the
   shared time window, so they follow Live / Range like everything else. */
import { useMemo, useState } from 'react'
import { useApi, fmtN, fmtT, pct } from './api'
import { useStore, useWin } from './state'
import EChart, { C, CLASS_LABEL, PLURAL, SEV_COLOR, zoneShort } from './EChart'
import { Panel, Legend } from './components'

const MONO = 'IBM Plex Mono, ui-monospace, Consolas, monospace'
const SANS = 'IBM Plex Sans, system-ui, Segoe UI, sans-serif'

/* ---------- 1. Sankey: class -> carriageway -> outcome ---------- */
const OUTCOME_COLOR = {
  'Moved freely': C.free, 'Slowed below 5 km/h': C.moderate, 'Stood still 10 s+': C.heavy, 'Flagged for risk': C.risk,
}
const ORDER = ['Moved freely', 'Slowed below 5 km/h', 'Stood still 10 s+', 'Flagged for risk']

export function FlowSankey() {
  const { q, runId, tick } = useWin()
  const [links] = useApi(runId ? `/api/runs/${runId}/outcomes?${q}` : null, [Math.floor(tick / 5)])
  const { option, title } = useMemo(() => {
    if (!links?.length) return {}
    const tot = {}, byOut = {}
    links.forEach(l => { tot[l.cls] = (tot[l.cls] || 0) + l.n; byOut[l.outcome] = (byOut[l.outcome] || 0) + l.n })
    const all = links.reduce((a, l) => a + l.n, 0)
    const classes = Object.keys(tot).sort((a, b) => tot[b] - tot[a])
    const zones = [...new Set(links.map(l => l.zone))]
    const nodes = [
      ...classes.map(c => ({ name: CLASS_LABEL[c] || c, itemStyle: { color: C.classes[c] } })),
      ...zones.map(z => ({ name: zoneShort(z) + (z === 'bus_bay' ? '' : ' carriageway'), itemStyle: { color: C.zones[z] || C.muted } })),
      ...ORDER.filter(o => byOut[o]).map(o => ({ name: o, itemStyle: { color: OUTCOME_COLOR[o] } })),
    ]
    const zname = z => zoneShort(z) + (z === 'bus_bay' ? '' : ' carriageway')
    const a = {}, b = {}
    links.forEach(l => {
      const k1 = `${l.cls}|${l.zone}`, k2 = `${l.zone}|${l.outcome}`
      a[k1] = (a[k1] || 0) + l.n; b[k2] = (b[k2] || 0) + l.n
    })
    const edges = [
      ...Object.entries(a).map(([k, v]) => { const [c, z] = k.split('|'); return { source: CLASS_LABEL[c] || c, target: zname(z), value: v } }),
      ...Object.entries(b).map(([k, v]) => { const [z, o] = k.split('|'); return { source: zname(z), target: o, value: v } }),
    ]
    const free = (byOut['Moved freely'] || 0) / all
    return {
      title: `${pct(free)} of ${fmtN(all)} vehicles moved freely; ${pct((byOut['Flagged for risk'] || 0) / all)} were flagged for risk`,
      option: {
        tooltip: { trigger: 'item', formatter: p => p.dataType === 'edge' ? `${p.data.source} → ${p.data.target}<br/><b>${fmtN(p.data.value)}</b> vehicles` : `${p.name}: <b>${fmtN(p.value)}</b>` },
        series: [{
          type: 'sankey', left: 4, right: 190, top: 8, bottom: 8, nodeWidth: 12, nodeGap: 10, draggable: false,
          layoutIterations: 64, emphasis: { focus: 'adjacency' },
          label: { color: C.text, fontFamily: SANS, fontSize: 12, formatter: p => `${p.name}  ${fmtN(p.value)}` },
          lineStyle: { color: 'gradient', opacity: 0.32, curveness: 0.5 },
          data: nodes, links: edges,
        }],
      },
    }
  }, [links])
  return (
    <Panel title={title || 'Where every vehicle went'} focus="the flow of vehicles from class to carriageway to outcome"
      sub="Every tracked vehicle in the window: its class → its carriageway → what happened to it (the first that applies: flagged for risk, stood still 10 s+, slowed below 5 km/h, else moved freely). Hover a band to follow it.">
      {option ? <EChart option={option} height={340} notMerge /> : <div className="empty">Waiting for data…</div>}
    </Panel>
  )
}

/* ---------- 2. Minute heat strip ---------- */
const MEASURES = [
  ['flow_per_hour', 'Flow (veh/h)', v => fmtN(v)],
  ['speed', 'Speed (km/h)', v => (v == null ? '–' : v)],
  ['queue', 'Longest queue', v => fmtN(v)],
  ['occupancy', 'Occupancy', v => pct(v)],
  ['flags', 'Risk flags', v => fmtN(v)],
]

export function HeatStrip() {
  const { q, runId, tick } = useWin()
  const { pickRange } = useStore()
  const [d] = useApi(runId ? `/api/runs/${runId}/minutes?${q}` : null, [Math.floor(tick / 5)])
  const { option, title } = useMemo(() => {
    if (!d?.rows?.length) return {}
    const rows = d.rows
    const data = []
    MEASURES.forEach(([k], y) => {
      const vals = rows.map(r => r[k]).filter(v => v != null)
      const lo = Math.min(...vals), hi = Math.max(...vals)
      rows.forEach((r, x) => {
        if (r[k] == null) return
        // speed reads the other way round: slow = bright (bad), like the others
        let n = hi > lo ? (r[k] - lo) / (hi - lo) : 0.5
        if (k === 'speed') n = 1 - n
        data.push([x, y, n, r[k]])
      })
    })
    const busiest = rows.reduce((a, r) => (r.flow_per_hour > a.flow_per_hour ? r : a))
    return {
      title: `Busiest ${d.bucket === 60 ? 'minute' : 'step'}: ${fmtT(busiest.t)} at ${fmtN(busiest.flow_per_hour)} vehicles/h`,
      option: {
        tooltip: { formatter: p => `${fmtT(rows[p.value[0]].t)} · ${MEASURES[p.value[1]][1]}: <b>${MEASURES[p.value[1]][2](p.value[3])}</b>` },
        grid: { left: 110, right: 10, top: 6, bottom: 26 },
        xAxis: { type: 'category', data: rows.map(r => fmtT(r.t)), splitArea: { show: false }, axisLabel: { interval: Math.max(0, Math.floor(rows.length / 10) - 1) } },
        yAxis: { type: 'category', data: MEASURES.map(m => m[1]), inverse: true, axisLabel: { color: C.text, fontFamily: SANS, fontSize: 12 } },
        visualMap: { show: false, min: 0, max: 1, dimension: 2, inRange: { color: ['#10232a', C.free, C.moderate, C.heavy] } },
        series: [{ type: 'heatmap', data, itemStyle: { borderColor: '#0b0e13', borderWidth: 1 },
          emphasis: { itemStyle: { borderColor: '#e6edf3', borderWidth: 1 } } }],
      },
      rows,
    }
  }, [d])
  const onEvents = useMemo(() => ({ click: p => { const r = d?.rows?.[p.value[0]]; if (r) pickRange(r.t, r.t + d.bucket) } }), [d, pickRange])
  return (
    <Panel title={title || 'Minute by minute'} focus="how flow, speed, queue, occupancy and risk moved together minute by minute"
      sub={`One column per ${d?.bucket === 60 ? 'minute' : `${d?.bucket || ''}-second step`}; each row is coloured against its own range, brighter = busier, slower, longer or riskier. Click a column to analyse just that ${d?.bucket === 60 ? 'minute' : 'step'}.`}>
      {option ? <EChart option={option} height={210} onEvents={onEvents} notMerge /> : <div className="empty">Waiting for data…</div>}
    </Panel>
  )
}

/* ---------- 3. Speed-density (fundamental) diagram ---------- */
export function Fundamental() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(runId ? `/api/runs/${runId}/fundamental?${q}` : null, [Math.floor(tick / 10)])
  const [view, setView] = useState('2d')
  const option3d = useMemo(() => {
    if (!d?.points?.length) return null
    const zones = [...new Set(d.points.map(p => p.zone))]
    // the full fundamental diagram: flow = density x speed, so the points lie
    // on a curved surface; seen in 3D the three classic 2D diagrams are its sides
    return {
      tooltip: { formatter: p => `${zoneShort(p.seriesName === 'Left' ? 'carriageway_left' : 'carriageway_right')} · ${fmtT(p.value[3])}<br/>density ${p.value[0]} veh/km · speed ${p.value[1]} km/h · flow ${fmtN(p.value[2])} veh/h` },
      legend: { top: 0, right: 0, textStyle: { color: C.muted }, data: zones.map(zoneShort) },
      xAxis3D: { type: 'value', name: 'density (veh/km)' }, yAxis3D: { type: 'value', name: 'speed (km/h)', min: 0 },
      zAxis3D: { type: 'value', name: 'flow (veh/h)', min: 0 },
      grid3D: { boxWidth: 100, boxDepth: 100, boxHeight: 70, environment: '#0b0e13',
        axisLine: { lineStyle: { color: '#2c3542' } }, axisPointer: { show: false },
        axisLabel: { textStyle: { color: C.muted, fontFamily: MONO, fontSize: 10 } }, splitLine: { lineStyle: { color: '#1b222c' } },
        viewControl: { alpha: 20, beta: 40, distance: 165 } },
      series: zones.map(z => ({ name: zoneShort(z), type: 'scatter3D', symbolSize: 7, itemStyle: { color: C.zones[z], opacity: 0.9 },
        data: d.points.filter(p => p.zone === z).map(p => [p.density, p.speed, p.flow, p.t]) })),
    }
  }, [d])
  const { option, title, note } = useMemo(() => {
    if (!d?.points?.length) return {}
    const zones = [...new Set(d.points.map(p => p.zone))]
    const series = zones.map(z => ({
      name: zoneShort(z), type: 'scatter', symbolSize: 8, itemStyle: { color: C.zones[z], opacity: 0.85 },
      data: d.points.filter(p => p.zone === z).map(p => [p.density, p.speed, p.flow, p.t]),
    }))
    let reliable = false
    zones.forEach(z => {
      const f = d.fits[z]
      if (f?.vf && Math.abs(f.r) >= 0.5) {
        reliable = true
        series.push({ name: `${zoneShort(z)} fit`, type: 'line', showSymbol: false, lineStyle: { color: C.zones[z], type: 'dashed', width: 1.5 },
          data: [[0, f.vf], [f.kj, 0]], tooltip: { show: false } })
      }
    })
    const maxK = Math.max(...d.points.map(p => p.density))
    const fitTxt = zones.map(z => d.fits[z]).filter(Boolean)
    return {
      option: {
        tooltip: { trigger: 'item', formatter: p => p.seriesType === 'scatter' ? `${p.seriesName} · ${fmtT(p.value[3])}<br/>density ${p.value[0]} veh/km · speed ${p.value[1]} km/h<br/>flow ${fmtN(p.value[2])} veh/h` : '' },
        legend: { top: 0, right: 0, textStyle: { color: C.muted }, data: zones.map(zoneShort) },
        grid: { left: 48, right: 16, top: 28, bottom: 40 },
        xAxis: { type: 'value', name: 'density (vehicles per km)', nameLocation: 'middle', nameGap: 26, min: 0, max: Math.ceil(maxK * 1.15 / 10) * 10 },
        yAxis: { type: 'value', name: 'km/h', min: 0 },
        series,
      },
      title: reliable ? `Fitted capacity: about ${fmtN(Math.max(...fitTxt.map(f => f.q_max || 0)))} vehicles/h per carriageway`
        : 'Traffic stayed on the free-flow side: speed barely fell as density rose',
      note: reliable
        ? 'Dashed line = Greenshields model (speed falls in a straight line as density rises). Capacity = free-flow speed × jam density ÷ 4.'
        : `Correlation between density and speed is only ${fitTxt.map(f => f.r).join(' / ')}, so a capacity estimate would not be trustworthy. A video with a real jam fills in the congested side of this diagram.`,
    }
  }, [d])
  return (
    <Panel title={title || 'Speed–density diagram'} focus="the speed-density relationship (fundamental diagram of traffic)"
      sub={`One dot per ${d?.bucket || 60}-second step per carriageway. Density = vehicles on the visible road ÷ its length in km (from the camera calibration). The classic traffic-engineering chart: as density rises past capacity, speed collapses. 3D adds flow (vehicles/h) as the third axis: the full fundamental diagram.`}
      actions={<div className="seg" role="group" aria-label="2D or 3D">
        <button aria-pressed={view === '2d'} onClick={() => setView('2d')}>2D</button>
        <button aria-pressed={view === '3d'} onClick={() => setView('3d')}>3D</button>
      </div>}>
      {(view === '3d' ? option3d : option) ? <EChart option={view === '3d' ? option3d : option} height={view === '3d' ? 380 : 300} notMerge />
        : <div className="empty">Needs a calibrated camera and some analysed minutes.</div>}
      {note && <span className="muted" style={{ fontSize: 12 }}>{note}</span>}
    </Panel>
  )
}

/* ---------- 4. Time-space speed map ---------- */
export function TimeSpace() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(runId ? `/api/runs/${runId}/timespace?${q}` : null, [Math.floor(tick / 10)])
  const zones = d ? Object.keys(d.zones) : []
  const options = useMemo(() => {
    if (!d) return {}
    const out = {}
    Object.entries(d.zones).forEach(([z, cells]) => {
      out[z] = {
        tooltip: { formatter: p => `${fmtT(p.value[0])} · ${p.value[1]} m from camera<br/>average <b>${p.value[2]} km/h</b> (${p.value[3]} readings)` },
        grid: { left: 44, right: 24, top: 8, bottom: 38 },
        xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: fmtT } },
        // only the stretch where speeds are measured (the calibration is
        // precise there), not the empty far end
        yAxis: { type: 'value', name: 'm from camera', min: Math.max(0, Math.floor((Math.min(...cells.map(c => c[1])) - d.dz) / 5) * 5),
          max: Math.ceil((Math.max(...cells.map(c => c[1])) + d.dz) / 5) * 5, nameTextStyle: { align: 'left' } },
        visualMap: { show: false, min: 0, max: 45, dimension: 2, inRange: { color: [C.heavy, C.moderate, C.free, '#10232a'] } },
        series: [{ type: 'custom', data: cells, encode: { x: 0, y: 1 },
          renderItem: (params, api) => {
            const [x0, y0] = api.coord([api.value(0), api.value(1) + d.dz / 2])
            const [x1, y1] = api.coord([api.value(0) + d.t_step, api.value(1) - d.dz / 2])
            return { type: 'rect', shape: { x: x0, y: y0, width: Math.max(1, x1 - x0 + 0.5), height: Math.max(1, y1 - y0 + 0.5) }, style: { fill: api.visual('color') } }
          } }],
      }
    })
    return out
  }, [d])
  const slowest = useMemo(() => {
    if (!d) return null
    let s = null
    Object.entries(d.zones).forEach(([z, cells]) => cells.forEach(c => { if (c[3] >= 3 && (!s || c[2] < s.v)) s = { z, t: c[0], m: c[1], v: c[2] } }))
    return s
  }, [d])
  return (
    <Panel title={slowest ? `Slowest stretch: ${slowest.m} m from the camera on the ${zoneShort(slowest.z).toLowerCase()} carriageway at ${fmtT(slowest.t)} (${slowest.v} km/h)` : 'Time-space speed map'}
      focus="the time-space speed map: where and when vehicles slowed"
      sub="Time across, distance along the road up, colour = average speed of the vehicles there. Bright = slow. A slowdown that travels back along the road appears as a diagonal bright band: that is how a queue spreads.">
      {d ? (
        <div className="grid g2" style={{ gap: 12 }}>
          {zones.map(z => (
            <div key={z}>
              <span className="lbl">{zoneShort(z)} carriageway · {z === 'carriageway_left' ? 'moving away' : 'coming towards the camera'}</span>
              <EChart option={options[z]} height={230} notMerge />
            </div>
          ))}
        </div>
      ) : <div className="empty">Needs a calibrated camera.</div>}
      <Legend items={[[C.heavy, 'Under 10 km/h'], [C.moderate, '~20 km/h'], [C.free, '~30 km/h'], ['#10232a', '45 km/h +']]} />
    </Panel>
  )
}

/* ---------- 5. Risk sunburst ---------- */
export function RiskSunburst({ events }) {
  const { option, title } = useMemo(() => {
    if (!events?.length) return {}
    const tree = {}
    events.forEach(e => {
      const z = tree[e.zone] || (tree[e.zone] = {})
      const s = z[e.severity] || (z[e.severity] = {})
      s[e.cls] = (s[e.cls] || 0) + 1
    })
    const data = Object.entries(tree).map(([z, sevs]) => ({
      name: zoneShort(z), itemStyle: { color: C.zones[z] || C.muted },
      children: Object.entries(sevs).map(([sv, cls]) => ({
        name: sv, itemStyle: { color: SEV_COLOR[sv] },
        children: Object.entries(cls).map(([c, n]) => ({ name: CLASS_LABEL[c] || c, value: n, itemStyle: { color: C.classes[c] } })),
      })),
    }))
    const crit = events.filter(e => e.severity === 'CRITICAL')
    const byCls = {}
    crit.forEach(e => { byCls[e.cls] = (byCls[e.cls] || 0) + 1 })
    const top = Object.entries(byCls).sort((a, b) => b[1] - a[1])[0]
    return {
      title: top ? `${PLURAL[top[0]]} are behind ${pct(top[1] / crit.length)} of critical flags` : 'Where risk comes from',
      option: {
        tooltip: { formatter: p => `${p.treePathInfo.slice(1).map(x => x.name).join(' → ')}<br/><b>${fmtN(p.value)}</b> flags (${pct(p.value / events.length)})` },
        series: [{
          type: 'sunburst', radius: ['12%', '92%'], sort: 'desc', nodeClick: 'rootToNode',
          data, emphasis: { focus: 'ancestor' },
          itemStyle: { borderColor: '#0b0e13', borderWidth: 2 },
          label: { color: '#0b0e13', fontFamily: SANS, fontSize: 11, minAngle: 12 },
          levels: [{}, { r0: '12%', r: '38%', label: { rotate: 0, fontWeight: 600 } },
            { r0: '38%', r: '64%', label: { rotate: 'tangential', fontFamily: MONO, fontSize: 10 } },
            { r0: '64%', r: '92%', label: { rotate: 'radial' } }],
        }],
      },
    }
  }, [events])
  return (
    <Panel title={title || 'Where risk comes from'} focus="risk flags broken down by carriageway, severity and vehicle class"
      sub="Inner ring = carriageway, middle = severity, outer = the flagged vehicle's class. Click a segment to zoom into it, click the centre to zoom back out.">
      {option ? <EChart option={option} height={360} notMerge /> : <div className="empty">No risk flags in this window.</div>}
    </Panel>
  )
}
