import { useEffect, useMemo, useRef, useState } from 'react'
import { useApi, fmtN, fmtT, pct } from '../api'
import { useStore, useWin } from '../state'
import EChart, { C, ZONE_LABEL, zoneShort } from '../EChart'
import { Panel, PageHead, Legend } from '../components'
import { groundModel } from '../geometry'
import { Fundamental } from '../advanced'
import { VectorField } from '../advanced2'

const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))] }

export default function Occupancy() {
  const { run, processing } = useStore()
  const { q, runId, tick, win } = useWin()
  const span = win[1] - win[0]
  const bucket = span > 900 ? 30 : span > 240 ? 10 : 2
  const [sum] = useApi(runId ? `/api/runs/${runId}/summary?${q}` : null, [tick])
  const [ser] = useApi(runId ? `/api/runs/${runId}/series?${q}&bucket=${bucket}` : null, [tick])
  const [whole] = useApi(runId ? `/api/runs/${runId}/series?frm=0&to=1e9&bucket=5` : null, [Math.floor(tick / 10)])
  const [occ] = useApi(runId ? `/api/runs/${runId}/occupancy?${q}` : null, [Math.floor(tick / 5)])
  const [view, setView] = useState('3d')

  // Capacity of a zone = the vehicle count it held when packed: the 95th
  // percentile of its per-5-s vehicle counts over the whole video.
  const capacity = useMemo(() => {
    if (!whole) return {}
    const out = {}
    Object.entries(whole).forEach(([z, pts]) => { out[z] = quantile(pts.map(p => p.vehicles), 0.95) })
    return out
  }, [whole])

  const zones = sum ? Object.keys(sum.zones) : []
  const nowOcc = useMemo(() => {
    if (!ser) return {}
    const out = {}
    Object.entries(ser).forEach(([z, pts]) => { const last = pts.slice(-Math.max(1, Math.round(10 / bucket))); out[z] = last.reduce((a, p) => a + p.occupancy, 0) / last.length })
    return out
  }, [ser, bucket])

  if (!run) return null
  return (
    <>
      <PageHead kicker="Occupancy analytics" title={occTitle(ser, capacity)}
        sub="How much of the road surface is covered by vehicles, against how much each zone can hold." />

      <section className="grid g3">
        {zones.map(z => (
          <Panel key={z} title={ZONE_LABEL[z] || z} sub={processing ? 'Needle = last 10 s · marker = whole-window average' : 'Needle = end of window · marker = window average'}
            focus={`occupancy of the ${z.replace('_', ' ')}`}>
            <Gauge value={processing ? nowOcc[z] : nowOcc[z]} avg={sum.zones[z].occupancy_avg} max={Math.max(0.2, Math.ceil(sum.zones[z].occupancy_max * 1.15 * 10) / 10)} />
          </Panel>
        ))}
      </section>

      <div className="grid g2">
        <Panel title={trendTitle(ser, capacity)} sub="Vehicles in each zone over time. Dashed line = that zone's measured capacity." focus="occupancy trend against capacity">
          <OccTrend ser={ser} capacity={capacity} />
          <Legend items={Object.keys(ser || {}).map(z => [C.zones[z], ZONE_LABEL[z] || z])} />
        </Panel>
        <Panel title="Capacity comparison" sub="Bar = average vehicles in the window · thin bar = peak · marker = capacity (95th-percentile count over the whole video)."
          focus="capacity utilisation by zone">
          <Bullet sum={sum} capacity={capacity} />
        </Panel>
      </div>

      <Fundamental />

      <VectorField />

      <Panel title={heatTitle(occ, run)} sub="Share of analysed frames in which a vehicle stood on each patch of road, for the selected window."
        focus="where on the road vehicles spend the most time"
        actions={<div className="seg" role="group" aria-label="Heatmap view">
          <button aria-pressed={view === '3d'} onClick={() => setView('3d')}>3D road twin</button>
          <button aria-pressed={view === '2d'} onClick={() => setView('2d')}>2D on camera</button>
        </div>}>
        {view === '2d' ? <Heat2D occ={occ} run={run} /> : <RoadTwin occ={occ} run={run} />}
        <span className="muted" style={{ fontSize: 12 }}>
          {view === '3d' ? 'Road rebuilt in metres from the camera calibration. Column height = share of time occupied. Drag to rotate, scroll to zoom.' : 'Brighter = occupied for longer.'}
        </span>
      </Panel>
    </>
  )
}

function occTitle(ser, cap) {
  if (!ser) return 'Occupancy'
  const zs = Object.entries(ser).filter(([z]) => cap[z] && z !== 'bus_bay')
  if (!zs.length) return 'Occupancy'
  const share = zs.map(([z, pts]) => [z, pts.filter(p => p.vehicles >= cap[z]).length / Math.max(1, pts.length)])
  const [z, s] = share.reduce((a, b) => (b[1] > a[1] ? b : a))
  return s > 0 ? `The ${ZONE_LABEL[z]?.toLowerCase() || z} was full (at its measured capacity) ${pct(s)} of this window`
    : 'No zone reached its measured capacity in this window'
}

function trendTitle(ser, cap) {
  if (!ser) return 'Occupancy trend'
  let best = null
  Object.entries(ser).forEach(([z, pts]) => pts.forEach(p => { const r = cap[z] ? p.vehicles / cap[z] : 0; if (!best || r > best.r) best = { r, z, t: p.t } }))
  return best && best.r ? `Closest to capacity: ${zoneShort(best.z).toLowerCase()} at ${fmtT(best.t)} (${pct(best.r)})` : 'Occupancy trend'
}

function heatTitle(occ, run) {
  if (!occ?.grid) return 'Occupancy heatmap'
  let m = 0
  occ.grid.forEach(r => r.forEach(v => { m = Math.max(m, v) }))
  return `Busiest patch of road was occupied ${pct(m)} of the time`
}

function Gauge({ value, avg, max }) {
  const option = useMemo(() => ({
    series: [{
      type: 'gauge', min: 0, max: Math.round(max * 100), startAngle: 210, endAngle: -30, radius: '95%', center: ['50%', '58%'],
      axisLine: { lineStyle: { width: 12, color: [[0.33, C.free], [0.66, C.moderate], [1, C.heavy]] } },
      pointer: { length: '62%', width: 4, itemStyle: { color: C.text } },
      anchor: { show: true, size: 8, itemStyle: { color: C.text } },
      axisTick: { show: false }, splitLine: { length: 12, lineStyle: { color: '#0b0e13', width: 2 } },
      axisLabel: { color: C.muted, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 10, distance: -32, formatter: v => `${v}%` },
      detail: { valueAnimation: true, formatter: v => `${v.toFixed(0)}%`, color: C.text, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 24, offsetCenter: [0, '42%'] },
      data: [{ value: (value || 0) * 100 }],
      markPoint: undefined,
    }, {
      type: 'gauge', min: 0, max: Math.round(max * 100), startAngle: 210, endAngle: -30, radius: '95%', center: ['50%', '58%'],
      axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false }, detail: { show: false },
      pointer: { icon: 'triangle', length: 12, width: 10, offsetCenter: [0, '-108%'], itemStyle: { color: C.muted } },
      data: [{ value: (avg || 0) * 100 }],
    }],
  }), [value, avg, max])
  return <EChart option={option} height={190} />
}

function OccTrend({ ser, capacity }) {
  const option = useMemo(() => {
    if (!ser) return null
    const zones = Object.keys(ser)
    return {
      animationDuration: 300,
      tooltip: { trigger: 'axis', valueFormatter: v => fmtN(v, 1) },
      grid: { left: 36, right: 70, top: 10, bottom: 24 },
      xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: fmtT } },
      yAxis: { type: 'value', name: 'veh', splitNumber: 4 },
      series: zones.map(z => ({
        name: zoneShort(z), type: 'line', showSymbol: false, smooth: 0.3, lineStyle: { color: C.zones[z], width: 2 }, itemStyle: { color: C.zones[z] },
        data: ser[z].map(p => [p.t, p.vehicles]),
        markLine: capacity[z] ? { silent: true, symbol: 'none', lineStyle: { color: C.zones[z], type: 'dashed', opacity: 0.7 },
          label: { formatter: `cap ${fmtN(capacity[z], 0)}`, color: C.zones[z], fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 10 }, data: [{ yAxis: capacity[z] }] } : undefined,
      })),
    }
  }, [ser, capacity])
  return option ? <EChart option={option} height={240} /> : <div className="empty">Waiting for data…</div>
}

function Bullet({ sum, capacity }) {
  const option = useMemo(() => {
    if (!sum) return null
    const zones = Object.keys(sum.zones)
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: v => fmtN(v, 1) },
      grid: { left: 110, right: 30, top: 10, bottom: 24 },
      xAxis: { type: 'value', name: 'vehicles' },
      yAxis: { type: 'category', data: zones.map(z => zoneShort(z)), axisLabel: { color: C.text, fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif' } },
      series: [
        { name: 'Peak', type: 'bar', barWidth: 4, barGap: '-100%', z: 1, itemStyle: { color: '#3a4655' }, data: zones.map(z => sum.zones[z].vehicles_max) },
        { name: 'Average', type: 'bar', barWidth: 16, z: 2, data: zones.map(z => ({ value: sum.zones[z].vehicles_avg, itemStyle: { color: C.zones[z] } })),
          label: { show: true, position: 'right', color: C.muted, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 11,
            formatter: p => capacity[zones[p.dataIndex]] ? pct(p.value / capacity[zones[p.dataIndex]]) + ' of cap' : '' } },
        { name: 'Capacity', type: 'scatter', symbol: 'rect', symbolSize: [3, 26], z: 3, itemStyle: { color: C.text }, data: zones.map(z => capacity[z] ?? null) },
      ],
    }
  }, [sum, capacity])
  return option ? <EChart option={option} height={200} /> : <div className="empty">Waiting for data…</div>
}

function Heat2D({ occ, run }) {
  const ref = useRef(null)
  const bg = `/api/locations/${run.location_id}/background.jpg`
  useEffect(() => {
    const cv = ref.current
    if (!cv || !occ?.grid) return
    const img = new Image()
    img.onload = () => {
      cv.width = run.width; cv.height = run.height
      const ctx = cv.getContext('2d')
      ctx.drawImage(img, 0, 0, run.width, run.height)
      ctx.fillStyle = 'rgba(11,14,19,.55)'; ctx.fillRect(0, 0, run.width, run.height)
      let m = 0; occ.grid.forEach(r => r.forEach(v => { m = Math.max(m, v) }))
      const cap = Math.max(0.02, m)
      occ.grid.forEach((row, gy) => row.forEach((v, gx) => {
        if (v < 0.01) return
        const t = Math.min(1, v / cap)
        ctx.fillStyle = `rgba(${Math.round(36 + 129 * t)},${Math.round(83 + 153 * t)},${Math.round(95 + 160 * t)},${0.25 + 0.6 * t})`
        ctx.fillRect(gx * occ.cell, gy * occ.cell, occ.cell, occ.cell)
      }))
    }
    img.src = bg
  }, [occ, run])
  if (!occ?.grid) return <div className="empty">Waiting for data…</div>
  return <canvas ref={ref} style={{ width: '100%', borderRadius: 3 }} aria-label="Occupancy heatmap over the camera view" />
}

export function RoadTwin({ occ, run, events, height = 440 }) {
  const option = useMemo(() => {
    const gm = groundModel(run?.scene?.camera, run?.width, run?.height)
    if (!gm || !occ?.grid) return null
    // Grid cells are binned on the ROAD (1.5 m across x 3 m along) so every
    // column covers the same ground area, near or far from the camera.
    const BX = 1.5, BZ = 3
    const bins = new Map()
    occ.grid.forEach((row, gy) => row.forEach((v, gx) => {
      if (v < 0.02) return
      const g = gm.toGround((gx + 0.5) * occ.cell, (gy + 0.5) * occ.cell)
      if (!g || g[1] > 70) return
      const k = `${Math.floor(g[0] / BX)},${Math.floor(g[1] / BZ)}`
      bins.set(k, Math.max(bins.get(k) || 0, v))
    }))
    const bars = []
    let maxZ = 0, minX = 1e9, maxX = -1e9
    bins.forEach((v, k) => {
      const [i, j] = k.split(',').map(Number)
      const x = (i + 0.5) * BX, z = (j + 0.5) * BZ
      bars.push([x, z, v]); maxZ = Math.max(maxZ, z); minX = Math.min(minX, x); maxX = Math.max(maxX, x)
    })
    // zone outlines on the road plane
    const outlines = Object.entries(run.scene.zones || {}).filter(([z]) => !z.startsWith('exclude')).map(([z, pts]) => {
      const coords = []
      const P = pts.map(([x, y]) => [x * run.width, y * run.height])
      for (let i = 0; i < P.length; i++) {
        const a = P[i], b = P[(i + 1) % P.length]
        for (let k = 0; k <= 12; k++) {
          const g = gm.toGround(a[0] + (b[0] - a[0]) * k / 12, a[1] + (b[1] - a[1]) * k / 12)
          if (g && g[1] < 75 && g[1] > 0 && g[0] >= minX - 2 && g[0] <= maxX + 2) coords.push([g[0], g[1], 0])
        }
      }
      return { type: 'line3D', coordinateSystem: 'cartesian3D', data: coords, lineStyle: { color: C.zones[z] || C.muted, width: 2, opacity: 0.9 } }
    })
    const evPts = (events || []).map(e => { const g = gm.toGround(e.x, e.y); return g && g[1] < 75 ? [g[0], g[1], 0.02, e.severity] : null }).filter(Boolean)
    let mv = 0; bars.forEach(b => { mv = Math.max(mv, b[2]) })
    return {
      tooltip: { formatter: p => p.seriesType === 'bar3D' ? `occupied ${pct(p.value[2])} of the time<br/>${p.value[1].toFixed(0)} m from camera` : '' },
      visualMap: { show: false, min: 0, max: mv || 1, seriesIndex: 0, inRange: { color: ['#173640', C.free, C.moderate, C.heavy] } },
      xAxis3D: { type: 'value', name: 'across (m)', min: Math.floor(minX) - 2, max: Math.ceil(maxX) + 2 },
      yAxis3D: { type: 'value', name: 'along road (m)', min: 0, max: Math.min(75, Math.ceil(maxZ) + 2) },
      zAxis3D: { type: 'value', name: 'time occupied', max: Math.max(0.1, mv), axisLabel: { formatter: v => `${Math.round(v * 100)}%` } },
      grid3D: {
        boxWidth: 100, boxDepth: 150, boxHeight: 32,
        axisLine: { lineStyle: { color: '#2c3542' } }, axisPointer: { show: false },
        axisLabel: { textStyle: { color: C.muted, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 10 } },
        axisTick: { show: false }, splitLine: { lineStyle: { color: '#1b222c' } },
        environment: '#0b0e13',
        viewControl: { alpha: 38, beta: 0, distance: 200, autoRotate: false, damping: 0.85 },
        light: { main: { intensity: 1.1, shadow: false, alpha: 40, beta: 30 }, ambient: { intensity: 0.45 } },
        postEffect: { enable: false },
      },
      series: [
        { type: 'bar3D', data: bars, shading: 'lambert', barSize: [BX * 100 / Math.max(1, (Math.ceil(maxX) + 2) - (Math.floor(minX) - 2)) * 0.85, BZ * 150 / Math.max(1, Math.min(75, Math.ceil(maxZ) + 2)) * 0.85], bevelSize: 0.05, itemStyle: { opacity: 0.95 } },
        ...outlines,
        ...(evPts.length ? [{ type: 'scatter3D', data: evPts, symbolSize: 7, itemStyle: { color: C.risk } }] : []),
      ],
    }
  }, [occ, run, events])
  if (!run?.scene?.camera) return <div className="empty">This location is not calibrated, so the 3D road twin is unavailable. The 2D view works.</div>
  return option ? <EChart option={option} height={height} notMerge /> : <div className="empty">Waiting for data…</div>
}
