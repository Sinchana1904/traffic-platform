import { useMemo } from 'react'
import { useApi, fmtN, fmtT, pct } from '../api'
import { useStore, useWin } from '../state'
import EChart, { C, CLASS_LABEL, PLURAL, ZONE_LABEL, zoneShort } from '../EChart'
import { Panel, PageHead, Kpi, Legend } from '../components'
import { TimeSpace } from '../advanced'
import { StateTransitions, BusRecurrence } from '../advanced2'

function slopePerMin(pts) {
  if (pts.length < 5) return null
  const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n
  let num = 0, den = 0
  pts.forEach(([x, y]) => { num += (x - mx) * (y - my); den += (x - mx) ** 2 })
  return den ? (num / den) * 60 : null
}

export default function Queue() {
  const { run } = useStore()
  const { q, runId, tick, win } = useWin()
  const span = win[1] - win[0]
  const bucket = span > 900 ? 10 : span > 240 ? 5 : 1
  const [ser] = useApi(runId ? `/api/runs/${runId}/series?${q}&bucket=${bucket}` : null, [tick])
  const [ser1] = useApi(runId ? `/api/runs/${runId}/series?${q}&bucket=1` : null, [Math.floor(tick / 3)])
  const [stops] = useApi(runId ? `/api/runs/${runId}/stops?${q}` : null, [Math.floor(tick / 2)])
  const [sum] = useApi(runId ? `/api/runs/${runId}/summary?${q}` : null, [tick])

  const monitor = useMemo(() => {
    if (!ser1) return []
    return Object.entries(ser1).map(([z, pts]) => {
      const last = pts.slice(-60)
      return { z, now: Math.max(0, ...pts.slice(-5).map(p => p.queue)), growth: slopePerMin(last.map(p => [p.t, p.queue])) }
    })
  }, [ser1])

  if (!run) return null
  const o = sum?.overall
  return (
    <>
      <PageHead kicker="Queue & dwell analytics" title={queueTitle(sum)}
        sub="Queue = vehicles slower than 5 km/h or standing still for 2 s. Dwell = how long a vehicle stood still (10 s or more)." />

      <section className="kpis" aria-label="Queue monitoring">
        {monitor.map(m => (
          <Kpi key={m.z} label={`${zoneShort(m.z)} · queue now`} value={`${m.now} veh`}
            delta={m.growth == null ? 'trend: –' : `${m.growth > 0.5 ? '↑ building' : m.growth < -0.5 ? '↓ clearing' : '→ steady'} ${m.growth > 0 ? '+' : ''}${m.growth.toFixed(1)}/min`}
            deltaClass={m.growth > 0.5 ? 'up' : ''} />
        ))}
        <Kpi label="Median dwell" value={o?.dwell_median != null ? `${o.dwell_median} s` : '–'} note={`${fmtN(o?.stops)} stopped vehicles`} />
        <Kpi label="Waited over 30 s" value={pct(o?.waiting_over_30s_share)} note={`${fmtN(o?.parked)} parked (60 s+)`} />
      </section>

      <Panel title="Queue length over time" sub={`Longest queue in each zone per ${bucket}-second step; the peak is labelled.`} focus="queue length trend and its peaks">
        <QueueTrend ser={ser} />
        <Legend items={Object.keys(ser || {}).map(z => [C.zones[z], ZONE_LABEL[z] || z])} />
      </Panel>

      <TimeSpace />

      <StateTransitions />

      <div className="grid g2">
        <Panel title={histTitle(ser1)} sub="How many seconds each queue length lasted. A long tail means occasional long queues; a tall left bar means usually clear."
          focus="distribution of queue lengths">
          <QueueHist ser={ser1} />
        </Panel>
        <Panel title={dwellTitle(stops)} sub="Dwell time by vehicle class: box = middle half, line = median, whiskers = typical range, dots = unusual waits."
          focus="dwell time by vehicle class">
          <DwellBox stops={stops} />
        </Panel>
      </div>

      <Panel title="Waiting-time analysis: every stopped vehicle" sub="The 40 longest waits in the window, one row per vehicle, a bar for each time it was seen standing still. Gaps = hidden behind other traffic. Live stops are marked “ongoing”."
        focus="stopped and parked vehicles and their waiting times">
        <Gantt stops={stops} />
      </Panel>
    </>
  )
}

function queueTitle(sum) {
  if (!sum) return 'Queues'
  const zs = Object.entries(sum.zones).filter(([z]) => z !== 'bus_bay')
  if (!zs.length) return 'Queues'
  const [z, d] = zs.reduce((a, b) => (b[1].queue_max > a[1].queue_max ? b : a))
  return `Longest queue: ${d.queue_max} vehicles on the ${zoneShort(z).toLowerCase()} carriageway at ${fmtT(d.queue_max_at)}`
}

function QueueTrend({ ser }) {
  const option = useMemo(() => {
    if (!ser) return null
    return {
      animationDuration: 300,
      tooltip: { trigger: 'axis' },
      grid: { left: 36, right: 16, top: 26, bottom: 24 },
      xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: fmtT } },
      yAxis: { type: 'value', name: 'veh', minInterval: 1 },
      series: Object.entries(ser).map(([z, pts]) => ({
        name: zoneShort(z), type: 'line', step: 'end', showSymbol: false, lineStyle: { color: C.zones[z], width: 1.6 }, itemStyle: { color: C.zones[z] },
        areaStyle: { color: C.zones[z], opacity: 0.08 }, data: pts.map(p => [p.t, p.queue]),
        markPoint: (() => {
          const pk = pts.reduce((a, p) => (p.queue > (a?.queue ?? -1) ? p : a), null)
          return pk && pk.queue > 0 ? { symbol: 'circle', symbolSize: 7, itemStyle: { color: C.zones[z] },
            label: { position: 'top', color: C.text, fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 11 },
            data: [{ coord: [pk.t, pk.queue], value: `${pk.queue} at ${fmtT(pk.t)}` }] } : undefined
        })(),
      })),
    }
  }, [ser])
  return option ? <EChart option={option} height={240} /> : <div className="empty">Waiting for data…</div>
}

function histTitle(ser) {
  if (!ser) return 'Queue length distribution'
  const all = Object.entries(ser).filter(([z]) => z !== 'bus_bay').flatMap(([, p]) => p.map(x => x.queue))
  if (!all.length) return 'Queue length distribution'
  const clear = all.filter(q => q === 0).length / all.length
  return `The road had no queue ${pct(clear)} of the time`
}

function QueueHist({ ser }) {
  const option = useMemo(() => {
    if (!ser) return null
    const zones = Object.keys(ser).filter(z => z !== 'bus_bay')
    const maxQ = Math.max(1, ...zones.flatMap(z => ser[z].map(p => p.queue)))
    const cats = Array.from({ length: maxQ + 1 }, (_, i) => i)
    return {
      tooltip: { trigger: 'axis', valueFormatter: v => `${v} s` },
      legend: { top: 0, right: 0, textStyle: { color: C.muted } },
      grid: { left: 40, right: 10, top: 28, bottom: 30 },
      xAxis: { type: 'category', data: cats, name: 'queue (vehicles)', nameLocation: 'middle', nameGap: 24 },
      yAxis: { type: 'value', name: 'seconds' },
      series: zones.map(z => ({ name: zoneShort(z), type: 'bar', itemStyle: { color: C.zones[z] }, data: cats.map(c => ser[z].filter(p => p.queue === c).length) })),
    }
  }, [ser])
  return option ? <EChart option={option} height={240} /> : <div className="empty">Waiting for data…</div>
}

function dwellTitle(stops) {
  if (!stops?.length) return 'Dwell time by class'
  const by = {}
  stops.forEach(s => { (by[s.cls] = by[s.cls] || []).push(s.duration) })
  const med = Object.entries(by).map(([c, v]) => [c, [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)], v.length]).sort((a, b) => b[1] - a[1])
  return `${PLURAL[med[0][0]]} wait longest (median ${Math.round(med[0][1])} s, ${med[0][2]} stops)`
}

function DwellBox({ stops }) {
  const option = useMemo(() => {
    if (!stops?.length) return null
    const by = {}
    stops.forEach(s => { (by[s.cls] = by[s.cls] || []).push(s.duration) })
    const cls = Object.keys(by)
    const q = (a, p) => a[Math.min(a.length - 1, Math.floor(p * (a.length - 1)))]
    const boxes = cls.map(c => { const a = [...by[c]].sort((x, y) => x - y); const q1 = q(a, .25), q3 = q(a, .75), iqr = q3 - q1; return [Math.max(a[0], q1 - 1.5 * iqr), q1, q(a, .5), q3, Math.min(a[a.length - 1], q3 + 1.5 * iqr)] })
    const outliers = []
    cls.forEach((c, i) => by[c].forEach(v => { if (v > boxes[i][4] || v < boxes[i][0]) outliers.push([i, v]) }))
    return {
      tooltip: { trigger: 'item' },
      grid: { left: 100, right: 20, top: 10, bottom: 30 },
      yAxis: { type: 'category', data: cls.map(c => CLASS_LABEL[c] || c), axisLabel: { color: C.text, fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif' } },
      xAxis: { type: 'value', name: 'seconds', nameLocation: 'middle', nameGap: 22 },
      series: [
        { type: 'boxplot', data: boxes, itemStyle: { color: 'rgba(58,166,194,.25)', borderColor: C.moderate }, boxWidth: [8, 18] },
        { type: 'scatter', data: outliers.map(([i, v]) => [v, i]), symbolSize: 6, itemStyle: { color: C.heavy } },
      ],
    }
  }, [stops])
  return option ? <EChart option={option} height={240} /> : <div className="empty">No vehicle has stood still for 10 s in this window.</div>
}

function Gantt({ stops }) {
  const option = useMemo(() => {
    if (!stops?.length) return null
    const rows = [...stops].sort((a, b) => b.duration - a.duration).slice(0, 40).sort((a, b) => a.start_t - b.start_t)
    const labels = rows.map(s => `${CLASS_LABEL[s.cls] || s.cls} · ${zoneShort(s.zone)}${s.ongoing ? ' · ongoing' : ''}`)
    const data = []
    rows.forEach((s, i) => {
      const pieces = s.pieces?.length ? s.pieces : [[s.start_t, s.end_t]]
      pieces.forEach(([a, b]) => data.push({ value: [i, a, b, s.duration, s.kind], itemStyle: { color: s.ongoing ? C.risk : s.kind === 'parked' ? C.heavy : C.moderate } }))
    })
    return {
      tooltip: { formatter: p => `${labels[p.value[0]]}<br/>${fmtT(p.value[1])}–${fmtT(p.value[2])} · total ${Math.round(p.value[3])} s (${p.value[4]})` },
      grid: { left: 190, right: 20, top: 6, bottom: 24 },
      xAxis: { type: 'value', min: 'dataMin', axisLabel: { formatter: fmtT } },
      yAxis: { type: 'category', data: labels, inverse: true, axisLabel: { color: C.text, fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif', fontSize: 11 } },
      series: [{ type: 'custom', data, encode: { x: [1, 2], y: 0 },
        renderItem: (params, api) => {
          const y = api.coord([0, api.value(0)])[1], a = api.coord([api.value(1), 0])[0], b = api.coord([api.value(2), 0])[0]
          const h = Math.min(14, api.size([0, 1])[1] * 0.6)
          return { type: 'rect', shape: { x: a, y: y - h / 2, width: Math.max(2, b - a), height: h }, style: api.style() }
        } }],
    }
  }, [stops])
  if (!option) return <div className="empty">No vehicle has stood still for 10 s in this window.</div>
  return (
    <>
      <EChart option={option} height={Math.max(160, 26 + 22 * Math.min(40, stops.length))} notMerge />
      <Legend items={[[C.moderate, 'Stopped 10–60 s'], [C.heavy, 'Parked 60 s+'], [C.risk, 'Standing still now (live)']]} />
      <BusRecurrence />
    </>
  )
}
