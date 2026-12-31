import { useMemo } from 'react'
import { useApi, fmtN, fmtT, pct, clockOf } from '../api'
import { useStore, useWin } from '../state'
import EChart, { C, CLASS_LABEL, PLURAL } from '../EChart'
import { Panel, PageHead, Legend } from '../components'
import { ClusterDendrogram } from '../advanced2'

const CLASSES = ['two_wheeler', 'car', 'three_wheeler', 'bus', 'van_lcv', 'truck']

export default function Vehicles() {
  const { run } = useStore()
  const { q, runId, tick, win } = useWin()
  const span = win[1] - win[0]
  const bucket = span > 900 ? 60 : span > 240 ? 15 : 5
  const [ser] = useApi(runId ? `/api/runs/${runId}/series?${q}&bucket=${bucket}` : null, [tick])
  const [speeds] = useApi(runId ? `/api/runs/${runId}/speeds?${q}` : null, [Math.floor(tick / 3)])
  const [hourly] = useApi('/api/hourly', [Math.floor(tick / 30)])
  const [peak] = useApi(runId ? `/api/runs/${runId}/peak` : null, [Math.floor(tick / 30)])
  const [cmp] = useApi('/api/compare', [Math.floor(tick / 30)])
  const mix = useMemo(() => classMix(ser), [ser])
  if (!run) return null
  return (
    <>
      <PageHead kicker="Vehicle analytics" title={mixTitle(mix)}
        sub="Who uses the road, how that changes through the window, and how this location compares with the others." />

      <Panel title="Vehicle classification over time" sub={`Share of each class among vehicles present, ${bucket}-second steps. 100% stacked.`}
        focus="how the vehicle class mix changes over time">
        <MixArea mix={mix} />
        <Legend items={CLASSES.map(c => [C.classes[c], CLASS_LABEL[c]])} />
      </Panel>

      <div className="grid g2">
        <Panel title={hourTitle(hourly)} sub="Vehicles per minute by clock hour, every location and every video recorded there. Empty cells = not yet recorded."
          focus="peak hours across locations">
          <HourHeat hourly={hourly} />
        </Panel>
        <Panel title="Peak-hour statistics" sub="Busiest 15 minutes of this video, and the peak-hour factor: hourly flow ÷ (4 × busiest 15-minute flow). Near 1.0 = steady; low = a sharp surge."
          focus={false}>
          {peak?.peak_15_flow ? (
            <table className="t">
              <tbody>
                <tr><td>Busiest 15 minutes</td><td className="n">{fmtT(peak.peak_15_start)}–{fmtT(peak.peak_15_start + 900)}{run.recorded_start ? ` (${clockOf(run, peak.peak_15_start).slice(0, 5)})` : ''}</td></tr>
                <tr><td>Vehicles in those 15 minutes</td><td className="n">{fmtN(peak.peak_15_flow)}</td></tr>
                <tr><td>Hourly flow rate (whole video)</td><td className="n">{fmtN(peak.flow_per_hour)} veh/h</td></tr>
                <tr><td>Peak-hour factor</td><td className="n">{peak.phf}</td></tr>
              </tbody>
            </table>
          ) : <div className="empty">Needs at least 15 analysed minutes.</div>}
        </Panel>
      </div>

      <div className="grid g2">
        <Panel title={speedTitle(speeds)} sub="Distribution of measured speeds per class in the window (ridgeline). Speeds are measured where the camera geometry makes them reliable."
          focus="speed distribution by vehicle class">
          {run.calibrated ? <Ridgeline speeds={speeds} /> : <div className="empty">This location's camera is not calibrated yet, so speeds are not measured.</div>}
        </Panel>
        <Panel title="Location comparison" sub="Each location's most recent video, whole run. Same scale per metric so locations compare directly."
          focus="comparison between locations">
          <Compare rows={cmp} />
        </Panel>
      </div>

      <ClusterDendrogram />
    </>
  )
}

function classMix(ser) {
  if (!ser) return null
  const byT = {}
  Object.entries(ser).forEach(([z, pts]) => pts.forEach(p => {
    const b = byT[p.t] || (byT[p.t] = {})
    Object.entries(p.classes || {}).forEach(([c, v]) => { b[c] = (b[c] || 0) + v })
  }))
  const ts = Object.keys(byT).map(Number).sort((a, b) => a - b)
  return { ts, byT }
}

function mixTitle(mix) {
  if (!mix?.ts.length) return 'Vehicle analytics'
  const tot = {}
  mix.ts.forEach(t => Object.entries(mix.byT[t]).forEach(([c, v]) => { tot[c] = (tot[c] || 0) + v }))
  const sum = Object.values(tot).reduce((a, b) => a + b, 0)
  const top = Object.entries(tot).sort((a, b) => b[1] - a[1])
  if (!top.length) return 'Vehicle analytics'
  return `${PLURAL[top[0][0]]} are ${pct(top[0][1] / sum)} of vehicle presence; ${PLURAL[top[1]?.[0]]?.toLowerCase() || ''} ${top[1] ? pct(top[1][1] / sum) : ''}`
}

function MixArea({ mix }) {
  const option = useMemo(() => {
    if (!mix) return null
    return {
      animationDuration: 300,
      tooltip: { trigger: 'axis', valueFormatter: v => pct(v), axisPointer: { type: 'line' } },
      grid: { left: 40, right: 10, top: 10, bottom: 24 },
      xAxis: { type: 'category', boundaryGap: false, data: mix.ts.map(fmtT) },
      yAxis: { type: 'value', max: 1, axisLabel: { formatter: v => `${Math.round(v * 100)}%` }, splitNumber: 4 },
      series: CLASSES.map(c => ({
        name: CLASS_LABEL[c], type: 'line', stack: 'mix', showSymbol: false, smooth: 0.2, lineStyle: { width: 0 },
        areaStyle: { color: C.classes[c], opacity: 0.9 }, itemStyle: { color: C.classes[c] },
        data: mix.ts.map(t => { const b = mix.byT[t]; const s = Object.values(b).reduce((a, x) => a + x, 0) || 1; return +((b[c] || 0) / s).toFixed(4) }),
      })),
    }
  }, [mix])
  return option ? <EChart option={option} height={230} /> : <div className="empty">Waiting for data…</div>
}

function hourTitle(h) {
  if (!h) return 'Peak hours'
  let best = null
  Object.entries(h).forEach(([loc, hs]) => Object.entries(hs).forEach(([hr, v]) => { if (!best || v > best.v) best = { loc, hr, v } }))
  return best ? `Busiest hour so far: ${String(best.hr).padStart(2, '0')}:00 at ${best.loc} (${best.v}/min)` : 'Peak hours'
}

function HourHeat({ hourly }) {
  const option = useMemo(() => {
    if (!hourly) return null
    const locs = Object.keys(hourly)
    const hours = Array.from({ length: 16 }, (_, i) => i + 6)
    const data = []
    let max = 1
    locs.forEach((l, y) => hours.forEach((h, x) => {
      const v = hourly[l][h]
      if (v != null) { data.push([x, y, v]); max = Math.max(max, v) }
    }))
    return {
      tooltip: { formatter: p => `${locs[p.value[1]]} · ${hours[p.value[0]]}:00<br/><b>${p.value[2]}</b> vehicles/min` },
      grid: { left: 120, right: 10, top: 10, bottom: 50 },
      xAxis: { type: 'category', data: hours.map(h => String(h).padStart(2, '0')), splitArea: { show: false } },
      yAxis: { type: 'category', data: locs, axisLabel: { color: C.text, fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif' } },
      visualMap: { min: 0, max, calculable: false, orient: 'horizontal', left: 120, bottom: 0, itemHeight: 140, itemWidth: 10,
        inRange: { color: ['#132a33', C.free, C.moderate, C.heavy] }, textStyle: { color: C.muted, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 10 } },
      series: [{ type: 'heatmap', data, label: { show: true, color: '#0b0e13', fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 10, formatter: p => Math.round(p.value[2]) },
        itemStyle: { borderColor: '#0b0e13', borderWidth: 2 } }],
    }
  }, [hourly])
  const rows = hourly ? Object.keys(hourly).length : 1
  return option ? <EChart option={option} height={110 + 46 * rows} /> : <div className="empty">Waiting for data…</div>
}

function kde(xs, grid, bw) {
  return grid.map(g => xs.reduce((a, x) => a + Math.exp(-0.5 * ((g - x) / bw) ** 2), 0) / (xs.length * bw * Math.sqrt(2 * Math.PI)))
}

function speedTitle(speeds) {
  if (!speeds) return 'Speed by class'
  const med = Object.entries(speeds).filter(([, v]) => v.length > 20).map(([c, v]) => [c, [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]])
  if (!med.length) return 'Speed by class'
  med.sort((a, b) => b[1] - a[1])
  return `${PLURAL[med[0][0]]} are the fastest class (median ${Math.round(med[0][1])} km/h)`
}

function Ridgeline({ speeds }) {
  const option = useMemo(() => {
    if (!speeds) return null
    const classes = CLASSES.filter(c => (speeds[c] || []).length >= 15)
    const grid = Array.from({ length: 61 }, (_, i) => i)
    const curves = classes.map(c => kde(speeds[c], grid, 3))
    const peak = Math.max(...curves.flat(), 1e-6)
    const step = 1
    const series = []
    classes.forEach((c, i) => {
      const base = (classes.length - 1 - i) * step
      series.push({ type: 'line', name: CLASS_LABEL[c], showSymbol: false, smooth: true, z: 10 + i,
        lineStyle: { color: C.classes[c], width: 1.5 },
        areaStyle: { color: C.classes[c], opacity: 0.35, origin: base },
        data: grid.map((g, k) => [g, base + curves[i][k] / peak * 1.6]) })
    })
    return {
      animation: false,
      grid: { left: 100, right: 16, top: 16, bottom: 28 },
      xAxis: { type: 'value', min: 0, max: 60, name: 'km/h', nameLocation: 'end' },
      yAxis: { type: 'value', min: 0, max: classes.length + 0.8, interval: 1,
        axisLabel: { formatter: v => CLASS_LABEL[classes[classes.length - 1 - v]] || '', color: C.text, fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif' } },
      series: [...series, { type: 'line', data: [], markLine: { silent: true, symbol: 'none', lineStyle: { color: C.risk, type: 'dashed' },
        label: { formatter: 'limit 40', color: C.risk, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace' }, data: [{ xAxis: 40 }] } }],
    }
  }, [speeds])
  return option ? <EChart option={option} height={260} notMerge /> : <div className="empty">Waiting for data…</div>
}

function Compare({ rows }) {
  if (!rows) return <div className="empty">Loading…</div>
  const metrics = [['flow_per_hour', 'Flow', v => `${fmtN(v)}/h`, C.moderate], ['occupancy', 'Occupancy', v => pct(v), C.moderate],
    ['queue_max', 'Longest queue', v => fmtN(v), C.moderate], ['dwell_median', 'Median dwell', v => v == null ? '–' : `${v} s`, C.moderate],
    ['incidents_per_hour', 'Risk flags / h', v => fmtN(v), C.risk2]]
  const max = Object.fromEntries(metrics.map(([k]) => [k, Math.max(1e-9, ...rows.map(r => r[k] || 0))]))
  return (
    <>
      <div className="scroll">
        <table className="t" style={{ minWidth: 620 }}>
          <thead><tr><th>Location</th>{metrics.map(([k, l]) => <th key={k}>{l}</th>)}</tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.location}>
                <td><b style={{ fontWeight: 500 }}>{r.location}</b><div className="mono muted" style={{ fontSize: 11 }}>{r.minutes} min · {r.clock_from ? r.clock_from.slice(11, 16) : ''}</div></td>
                {metrics.map(([k, , f, col]) => (
                  <td key={k} style={{ minWidth: 92 }}>
                    <div className="mono" style={{ fontSize: 12 }}>{f(r[k])}</div>
                    <div style={{ height: 6, background: 'var(--line)', marginTop: 4 }}><div style={{ height: 6, width: `${(r[k] || 0) / max[k] * 100}%`, background: col }} /></div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length < 2 && <div className="muted" style={{ fontSize: 13 }}>Only one location recorded so far. Add videos from other places (Add video → new location) and they appear here, on the same scales.</div>}
    </>
  )
}
