import { useMemo, useState, useEffect } from 'react'
import { useApi, fmtN, fmtT, pct, post, clockOf } from '../api'
import { useStore, useWin } from '../state'
import EChart, { C, CLASS_LABEL, PLURAL, STATE_COLOR, zoneShort, ZONE_LABEL } from '../EChart'
import { Panel, Kpi, PageHead, Legend, AiNote, vsWhole } from '../components'
import { FlowSankey, HeatStrip } from '../advanced'

export default function Overview() {
  const { run, processing, mode } = useStore()
  const { q, runId, tick, win } = useWin()
  const [sum] = useApi(runId ? `/api/runs/${runId}/summary?${q}` : null, [tick])
  const span = win[1] - win[0]
  const bucket = span > 900 ? 60 : span > 240 ? 10 : 5
  const [ser] = useApi(runId ? `/api/runs/${runId}/series?${q}&bucket=${bucket}` : null, [tick])
  const [brief, setBrief] = useState(null)

  // The AI brief refreshes every 30 s while live, or when the window changes.
  const briefKey = processing ? Math.floor(tick / 30) : `${win[0].toFixed(0)}-${win[1].toFixed(0)}`
  useEffect(() => {
    if (!runId || span < 5) return
    post('/api/ai/summary', { run_id: runId, from: win[0], to: win[1], auto: true }).then(setBrief).catch(() => {})
  }, [runId, briefKey])

  if (!run) return <div className="empty">No video yet. Use “Add video” to analyse one.</div>
  const o = sum?.overall, w = sum?.whole
  const zones = sum ? Object.keys(sum.zones).filter(z => z !== 'bus_bay') : []
  const queueMax = zones.length ? Math.max(...zones.map(z => sum.zones[z].queue_max)) : null
  const queueZone = zones.find(z => sum.zones[z].queue_max === queueMax)
  const heavyNow = zones.filter(z => sum.zones[z].state_now === 'HEAVY')

  return (
    <>
      <PageHead kicker={`Traffic overview · ${run.location}`}
        title={o ? headline(sum, zones) : 'Loading…'}
        sub={`${processing ? 'Live: updating every second as the video is analysed.' : 'Recorded run.'} Window ${fmtT(win[0])}–${fmtT(win[1])}${run.recorded_start ? ` (clock ${clockOf(run, win[0])}–${clockOf(run, win[1])})` : ''}.`} />

      {brief && <AiNote note={brief} />}
      {brief?.source === 'data' && (
        <div><button className="explain" onClick={() => post('/api/ai/summary', { run_id: runId, from: win[0], to: win[1] }).then(setBrief)}>
          Rewrite this summary with AI</button></div>
      )}

      <section className="kpis" aria-label="Key figures">
        <Kpi label="Vehicles counted" value={fmtN(o?.vehicles_counted)} note="crossing the counting lines" />
        <Kpi label="Flow" value={o?.flow_per_hour != null ? `${fmtN(o.flow_per_hour)}/h` : '–'} delta={vsWhole(o?.flow_per_hour, w?.flow_per_hour)} />
        <Kpi label="Average speed" value={o?.speed_avg != null ? `${o.speed_avg} km/h` : '–'} delta={vsWhole(o?.speed_avg, w?.speed_avg)} note={run.calibrated ? null : 'needs calibration'} />
        <Kpi label={mode === 'live' ? 'Traffic state now' : 'State at window end'} value={heavyNow.length ? 'HEAVY' : zones.some(z => sum.zones[z].state_now === 'MODERATE') ? 'MODERATE' : 'FREE'}
          note={zones.map(z => `${zoneShort(z)} ${sum.zones[z].state_now?.toLowerCase()}`).join(' · ')} />
        <Kpi label="Longest queue" value={queueMax != null ? `${queueMax} veh` : '–'} note={queueZone ? `${zoneShort(queueZone)} at ${fmtT(sum.zones[queueZone].queue_max_at)}` : null} />
        <Kpi label="Critical risk flags" value={fmtN(o?.incidents?.CRITICAL)} deltaClass="risk" delta={o ? `${fmtN(o.incidents_total)} flags in total` : null} />
      </section>

      <HeatStrip />

      <div className="grid g2">
        <Panel title={trendTitle(ser)} sub={`Vehicles on each carriageway, ${bucket}-second steps. The strip below each line is its congestion state.`}
          focus="traffic trend over time on each carriageway">
          <TrafficTrend ser={ser} />
          <Legend items={[[C.zones.carriageway_left, 'Left (away)'], [C.zones.carriageway_right, 'Right (towards)'], [C.free, 'Free'], [C.moderate, 'Moderate'], [C.heavy, 'Heavy']]} />
        </Panel>
        <Panel title={catTitle(o)} sub="Share of vehicle presence in the window, all road zones." focus="vehicle categories and mix">
          <Categories share={o?.class_share} />
        </Panel>
      </div>

      <FlowSankey />

      <div className="grid g3">
        {sum && Object.entries(sum.zones).map(([z, d]) => (
          <section className="panel" key={z}>
            <span className="lbl">{ZONE_LABEL[z] || z}</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
              <Mini label="Vehicles avg" v={fmtN(d.vehicles_avg, 1)} />
              <Mini label="Queue max" v={`${d.queue_max}`} />
              <Mini label={z === 'bus_bay' ? 'Occupancy' : 'Speed'} v={z === 'bus_bay' ? pct(d.occupancy_avg) : d.speed_avg != null ? `${d.speed_avg} km/h` : '–'} />
            </div>
            <StateBar share={d.state_share} />
          </section>
        ))}
      </div>
    </>
  )
}

function headline(sum, zones) {
  const o = sum.overall
  if (!zones.length) return 'No traffic recorded in this window yet.'
  const worst = zones.reduce((a, b) => sum.zones[a].state_share.HEAVY >= sum.zones[b].state_share.HEAVY ? a : b)
  const h = sum.zones[worst].state_share.HEAVY
  if (h > 0.05) return `The ${zoneShort(worst).toLowerCase()} carriageway was heavily congested ${pct(h)} of this window.`
  if (o.incidents.CRITICAL) return `Traffic flowed, but ${o.incidents.CRITICAL} critical risk flags put two-wheeler and three-wheeler riders at risk.`
  return `Traffic flowed freely: ${fmtN(o.vehicles_counted)} vehicles counted, no heavy congestion.`
}

function trendTitle(ser) {
  if (!ser) return 'Traffic trend'
  let best = null
  Object.entries(ser).forEach(([z, pts]) => { if (z === 'bus_bay') return; pts.forEach(p => { if (!best || p.vehicles > best.v) best = { v: p.vehicles, t: p.t, z } }) })
  return best ? `Traffic peaked at ${fmtN(best.v, 0)} vehicles on the ${zoneShort(best.z).toLowerCase()} carriageway at ${fmtT(best.t)}` : 'Traffic trend'
}

function catTitle(o) {
  if (!o?.class_share) return 'Vehicle categories'
  const [c, v] = Object.entries(o.class_share)[0] || []
  return c ? `${PLURAL[c]} are the most present class: ${pct(v)} of vehicle presence` : 'Vehicle categories'
}

function Mini({ label, v }) {
  return <div><span className="lbl">{label}</span><div className="mono" style={{ fontSize: 18, whiteSpace: 'nowrap' }}>{typeof v === 'number' ? fmtN(v, 1) : v}</div></div>
}

export function StateBar({ share }) {
  if (!share) return null
  return (
    <div>
      <div style={{ display: 'flex', height: 10 }} role="img" aria-label={`Free ${pct(share.FREE)}, moderate ${pct(share.MODERATE)}, heavy ${pct(share.HEAVY)}`}>
        {['FREE', 'MODERATE', 'HEAVY'].map(s => <span key={s} style={{ width: `${share[s] * 100}%`, background: STATE_COLOR[s] }} />)}
      </div>
      <div className="mono muted" style={{ fontSize: 11, marginTop: 4 }}>free {pct(share.FREE)} · moderate {pct(share.MODERATE)} · heavy {pct(share.HEAVY)}</div>
    </div>
  )
}

function TrafficTrend({ ser }) {
  const option = useMemo(() => {
    if (!ser) return null
    const zones = Object.keys(ser).filter(z => z !== 'bus_bay')
    const series = []
    zones.forEach((z, i) => {
      series.push({ name: zoneShort(z), type: 'line', showSymbol: false, smooth: 0.3, xAxisIndex: 0, yAxisIndex: 0,
        lineStyle: { width: 2, color: C.zones[z] }, itemStyle: { color: C.zones[z] },
        data: ser[z].map(p => [p.t, p.vehicles]) })
      series.push({ type: 'custom', xAxisIndex: 1, yAxisIndex: 1, silent: true,
        renderItem: (params, api) => {
          const x0 = api.coord([api.value(0), i])[0], x1 = api.coord([api.value(1), i])[0], y = api.coord([0, i])[1]
          return { type: 'rect', shape: { x: x0, y: y - 6, width: Math.max(1, x1 - x0), height: 12 }, style: { fill: api.value(2) } }
        },
        data: ser[z].map((p, k) => [p.t, ser[z][k + 1]?.t ?? p.t + 1, C[p.state.toLowerCase()]]) })
    })
    return {
      animationDuration: 300,
      tooltip: { trigger: 'axis', axisPointer: { type: 'line' }, valueFormatter: v => fmtN(v, 1) },
      grid: [{ left: 36, right: 10, top: 10, height: 150 }, { left: 36, right: 10, top: 178, height: 36 }],
      xAxis: [{ type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: fmtT } }, { type: 'value', gridIndex: 1, min: 'dataMin', max: 'dataMax', show: false }],
      yAxis: [{ type: 'value', name: 'veh', splitNumber: 3 },
        { type: 'category', gridIndex: 1, data: zones.map(zoneShort), axisLabel: { fontSize: 10 }, axisLine: { show: false } }],
      series,
    }
  }, [ser])
  return option ? <EChart option={option} height={225} notMerge /> : <div className="empty">Waiting for data…</div>
}

function Categories({ share }) {
  const option = useMemo(() => {
    if (!share) return null
    const items = Object.entries(share).sort((a, b) => a[1] - b[1])
    return {
      grid: { left: 100, right: 50, top: 6, bottom: 20 },
      xAxis: { type: 'value', max: 1, axisLabel: { formatter: v => `${v * 100}%` }, splitNumber: 4 },
      yAxis: { type: 'category', data: items.map(([c]) => CLASS_LABEL[c] || c), axisLabel: { color: C.text, fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif', fontSize: 12 } },
      series: [{ type: 'bar', barWidth: 14, data: items.map(([c, v]) => ({ value: v, itemStyle: { color: C.classes[c] } })),
        label: { show: true, position: 'right', color: C.muted, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', formatter: p => pct(p.value) } }],
    }
  }, [share])
  return option ? <EChart option={option} height={225} /> : <div className="empty">Waiting for data…</div>
}
