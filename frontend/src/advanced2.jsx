/* Research-grade views: surrogate safety (TTC/PET), conflict network,
   space-time risk, motion vectors, state transitions, bus rhythm,
   behaviour clusters and a forecast with conformal intervals. */
import { useMemo, useState } from 'react'
import { useApi, fmtN, fmtT, pct } from './api'
import { useWin } from './state'
import EChart, { C, CLASS_LABEL, PLURAL, zoneShort } from './EChart'
import { Panel, Kpi, Legend } from './components'

const MONO = 'IBM Plex Mono, ui-monospace, Consolas, monospace'
const SANS = 'IBM Plex Sans, system-ui, Segoe UI, sans-serif'
const adv = (runId, name, q) => (runId ? `/api/runs/${runId}/adv/${name}?${q}` : null)
const SLOW = Math.floor

/* ---------------- Surrogate safety: TTC and PET ---------------- */
export function SurrogateSafety() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'safety', q), [SLOW(tick / 15)])
  const ttcOpt = useMemo(() => {
    if (!d?.ttc) return null
    const byCls = {}
    d.ttc.forEach(c => { (byCls[c.follower] = byCls[c.follower] || []).push(c) })
    return {
      tooltip: { formatter: p => { const c = p.data.c; return `${fmtT(c.t)} · ${CLASS_LABEL[c.follower]} behind ${CLASS_LABEL[c.leader]}<br/>TTC <b>${c.ttc} s</b> at ${c.speed} km/h, gap ${c.gap_m} m` } },
      legend: { top: 0, right: 0, textStyle: { color: C.muted, fontSize: 11 } },
      grid: { left: 44, right: 12, top: 28, bottom: 40 },
      xAxis: { type: 'value', name: 'time to collision (s)', nameLocation: 'middle', nameGap: 26, min: 0, max: 6 },
      yAxis: { type: 'value', name: 'follower km/h', min: 0 },
      series: [
        ...Object.entries(byCls).map(([cls, cs]) => ({ name: CLASS_LABEL[cls], type: 'scatter', symbolSize: 6,
          itemStyle: { color: C.classes[cls], opacity: 0.8 }, data: cs.map(c => ({ value: [c.ttc, c.speed], c })) })),
        { type: 'line', data: [], markArea: { silent: true, data: [
          [{ xAxis: 0, itemStyle: { color: 'rgba(255,107,53,.14)' }, label: { show: true, formatter: 'serious', color: C.risk, position: 'insideTop', fontFamily: MONO, fontSize: 10 } }, { xAxis: 1.5 }],
          [{ xAxis: 1.5, itemStyle: { color: 'rgba(255,107,53,.05)' }, label: { show: true, formatter: 'conflict', color: C.muted, position: 'insideTop', fontFamily: MONO, fontSize: 10 } }, { xAxis: 3 }]] } },
      ],
    }
  }, [d])
  const petOpt = useMemo(() => {
    if (!d?.pet) return null
    const bins = Array.from({ length: 10 }, (_, i) => i * 0.5)
    const counts = bins.map(b => d.pet.filter(c => c.pet >= b && c.pet < b + 0.5).length)
    return {
      tooltip: { trigger: 'axis' },
      grid: { left: 40, right: 10, top: 16, bottom: 40 },
      xAxis: { type: 'category', data: bins.map(b => `${b}–${b + 0.5}`), name: 'post-encroachment time (s)', nameLocation: 'middle', nameGap: 26 },
      yAxis: { type: 'value', name: 'pairs', minInterval: 1 },
      series: [{ type: 'bar', data: counts.map((n, i) => ({ value: n, itemStyle: { color: bins[i] < 1 ? C.risk : bins[i] < 2 ? C.risk2 : C.risk3 } })) }],
    }
  }, [d])
  const s = d?.summary
  return (
    <Panel title={s ? `${fmtN(s.ttc_serious)} near-collisions under 1.5 s; ${fmtN(s.ttc_vulnerable_serious)} involved two-wheeler / three-wheeler riders` : 'Surrogate safety: TTC and PET'}
      focus="surrogate safety measures: time to collision and post-encroachment time"
      sub="The standard way traffic-safety research measures risk without waiting for crashes. TTC = seconds until a following vehicle would hit the one ahead at current speeds (same lane, closing in). PET = seconds between one vehicle leaving a patch of road and another entering it on a crossing or merging path. Lower = closer call. Measured within 45 m of the camera.">
      {s && (
        <section className="kpis" style={{ borderTopWidth: 1 }}>
          <Kpi label="TTC under 1.5 s" value={fmtN(s.ttc_serious)} deltaClass="risk" delta="serious" />
          <Kpi label="TTC under 3 s" value={fmtN(s.ttc_conflicts)} note="conflicts" />
          <Kpi label="PET under 1 s" value={fmtN(s.pet_serious)} deltaClass="risk" delta="serious" />
          <Kpi label="PET under 2 s" value={fmtN(s.pet_conflicts)} note="crossing / merging" />
        </section>
      )}
      <div className="grid g2" style={{ gap: 12 }}>
        <div><span className="lbl">TTC vs speed · each dot = the closest moment of one vehicle pair</span>{ttcOpt ? <EChart option={ttcOpt} height={260} notMerge /> : <div className="empty">Loading…</div>}</div>
        <div><span className="lbl">PET distribution · crossing and merging paths</span>{petOpt ? <EChart option={petOpt} height={260} notMerge /> : <div className="empty">Loading…</div>}</div>
      </div>
    </Panel>
  )
}

/* ---------------- Conflict network between classes ---------------- */
export function InteractionGraph() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'interactions', q), [SLOW(tick / 15)])
  const { option, title } = useMemo(() => {
    if (!d?.nodes?.length) return {}
    const self = {}
    d.edges.forEach(e => { if (e.a === e.b) self[e.a] = e.conflicts })
    const maxV = Math.max(...d.nodes.map(n => n.vehicles), 1)
    const other = d.edges.filter(e => e.a !== e.b)
    const maxE = Math.max(1, ...d.edges.map(e => e.conflicts))
    const top = [...d.edges].sort((a, b) => b.conflicts - a.conflicts)[0]
    return {
      title: top ? `Most conflicts: ${CLASS_LABEL[top.a].toLowerCase()} with ${CLASS_LABEL[top.b].toLowerCase()} (${top.conflicts})` : 'Conflict network',
      option: {
        tooltip: { formatter: p => p.dataType === 'edge' ? `${CLASS_LABEL[p.data.source]} ↔ ${CLASS_LABEL[p.data.target]}: <b>${p.data.value}</b> conflicts` : `${CLASS_LABEL[p.data.name]}: ${fmtN(p.data.vehicles)} vehicles<br/>${self[p.data.name] || 0} conflicts with their own class` },
        series: [{
          type: 'graph', layout: 'circular', circular: { rotateLabel: false }, roam: false, top: 30, bottom: 30, left: 90, right: 200,
          data: d.nodes.map(n => ({ name: n.cls, vehicles: n.vehicles, symbolSize: 18 + 46 * Math.sqrt(n.vehicles / maxV),
            itemStyle: { color: C.classes[n.cls], borderColor: self[n.cls] ? C.risk : 'transparent', borderWidth: 1 + 6 * (self[n.cls] || 0) / maxE },
            label: { show: true, position: 'right', color: C.text, fontFamily: SANS, formatter: () => `${CLASS_LABEL[n.cls]}${self[n.cls] ? `  (${self[n.cls]} within class)` : ''}` } })),
          links: other.map(e => ({ source: e.a, target: e.b, value: e.conflicts,
            lineStyle: { width: 1 + 9 * e.conflicts / maxE, color: C.risk, opacity: 0.25 + 0.6 * e.conflicts / maxE, curveness: 0.15 },
            label: { show: e.conflicts / maxE > 0.25, formatter: `${e.conflicts}`, color: C.text, fontFamily: MONO, fontSize: 11 } })),
          emphasis: { focus: 'adjacency', lineStyle: { opacity: 1 } },
        }],
      },
    }
  }, [d])
  return (
    <Panel title={title || 'Conflict network'} focus="which vehicle classes come into conflict with which"
      sub="Circle = vehicle class (size = vehicles seen). Line thickness = conflicts between two classes (TTC under 3 s or PET under 2 s). An orange ring = conflicts between vehicles of the same class.">
      {option ? <EChart option={option} height={330} notMerge /> : <div className="empty">Waiting for data…</div>}
    </Panel>
  )
}

/* ---------------- Space-time risk contour ---------------- */
export function RiskContour() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'risk_contour', q), [SLOW(tick / 15)])
  const option = useMemo(() => {
    if (!d?.grid) return null
    const cells = []
    let mx = 0
    d.grid.forEach((row, i) => row.forEach((v, j) => { if (v > 0.02) { cells.push([d.t0 + i * d.t_step, (j + 0.5) * d.dz, v]); mx = Math.max(mx, v) } }))
    return {
      tooltip: { formatter: p => `${fmtT(p.value[0])} · ${p.value[1]} m from camera<br/>risk density ${p.value[2].toFixed(2)}` },
      grid: { left: 44, right: 16, top: 10, bottom: 34 },
      xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: fmtT } },
      yAxis: { type: 'value', name: 'm from camera', min: Math.max(0, Math.floor((Math.min(...cells.map(c => c[1])) - d.dz) / 5) * 5),
        max: Math.ceil((Math.max(...cells.map(c => c[1])) + d.dz) / 5) * 5 },
      visualMap: { show: false, min: 0, max: mx || 1, dimension: 2, inRange: { color: ['#1a1310', C.risk3, C.risk2, C.risk, '#ffd2bf'] } },
      series: [{ type: 'custom', data: cells, renderItem: (params, api) => {
        const [x0, y0] = api.coord([api.value(0), api.value(1) + d.dz / 2])
        const [x1, y1] = api.coord([api.value(0) + d.t_step, api.value(1) - d.dz / 2])
        return { type: 'rect', shape: { x: x0, y: y0, width: x1 - x0 + 0.5, height: y1 - y0 + 0.5 }, style: { fill: api.visual('color') } }
      } }],
    }
  }, [d])
  return (
    <Panel title={d?.peak ? `Risk peaked ${d.peak.gz} m from the camera around ${fmtT(d.peak.t)}` : 'Space-time risk map'}
      focus="where along the road and when risk concentrated"
      sub="Time across, distance from the camera up; colour = density of risk flags (critical counts 3×, high risk 2×, smoothed). Shows where AND when danger concentrated together: the risk timeline shows only when, the density map only where.">
      {option ? <EChart option={option} height={250} notMerge /> : <div className="empty">Needs a calibrated camera.</div>}
    </Panel>
  )
}

/* ---------------- Velocity vector field ---------------- */
export function VectorField() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'vectors', q), [SLOW(tick / 15)])
  const option = useMemo(() => {
    if (!d?.cells?.length) return null
    const maxSp = Math.max(...d.cells.map(c => c.speed), 1)
    return {
      tooltip: { formatter: p => { const c = p.data.c; return `${c.gx} m across, ${c.gz} m along<br/>average <b>${c.speed} km/h</b>, ${c.vz > 0 ? 'away from' : 'towards'} the camera<br/>${c.n} readings` } },
      grid: { left: 44, right: 16, top: 10, bottom: 36 },
      xAxis: { type: 'value', name: 'across the road (m)', nameLocation: 'middle', nameGap: 24 },
      yAxis: { type: 'value', name: 'along (m)', min: 0, max: 45 },
      visualMap: { show: false, min: 0, max: Math.min(45, maxSp), dimension: 2, inRange: { color: [C.heavy, C.moderate, '#5b8def', '#b8c9ff'] } },
      series: [{ type: 'custom', data: d.cells.map(c => ({ value: [c.gx, c.gz, c.speed], c })),
        renderItem: (params, api) => {
          const c = d.cells[params.dataIndex]
          const len = Math.min(1, Math.hypot(c.vx, c.vz) / 9) * 2.6 + 0.4            // metres on the chart
          const ang = Math.atan2(c.vz, c.vx)
          const [x0, y0] = api.coord([c.gx - Math.cos(ang) * len / 2, c.gz - Math.sin(ang) * len / 2])
          const [x1, y1] = api.coord([c.gx + Math.cos(ang) * len / 2, c.gz + Math.sin(ang) * len / 2])
          const a = Math.atan2(y1 - y0, x1 - x0), h = 5
          const col = api.visual('color')
          return { type: 'group', children: [
            { type: 'line', shape: { x1: x0, y1: y0, x2: x1, y2: y1 }, style: { stroke: col, lineWidth: 2.2 } },
            { type: 'polygon', shape: { points: [[x1, y1], [x1 - h * Math.cos(a - 0.45), y1 - h * Math.sin(a - 0.45)], [x1 - h * Math.cos(a + 0.45), y1 - h * Math.sin(a + 0.45)]] }, style: { fill: col } },
          ] }
        } }],
    }
  }, [d])
  return (
    <Panel title="Direction and speed of travel, patch by patch" focus="the velocity vector field: direction and speed of traffic on each patch of road"
      sub="Bird's-eye view of the road in metres. Each arrow is the average movement on a 1.5 m × 3 m patch: direction = where vehicles go, colour = speed (bright = slow). Shows lane discipline, vehicles pulling into the bus bay and slow patches at the kerb.">
      {option ? <EChart option={option} height={340} notMerge /> : <div className="empty">Waiting for data…</div>}
      <Legend items={[[C.heavy, 'Slow'], [C.moderate, '~15 km/h'], ['#5b8def', '~30 km/h'], ['#b8c9ff', 'Fast']]} />
    </Panel>
  )
}

/* ---------------- Congestion state transitions ---------------- */
const SCOL = { FREE: C.free, MODERATE: C.moderate, HEAVY: C.heavy }
export function StateTransitions() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'states', q), [SLOW(tick / 10)])
  const zones = d ? Object.keys(d.zones) : []
  const opts = useMemo(() => {
    if (!d) return {}
    const out = {}
    Object.entries(d.zones).forEach(([z, m]) => {
      const pos = { FREE: [0, 195], MODERATE: [200, 0], HEAVY: [400, 195] }  // x:y span ≈ the plot box, so circles stay round
      const nodes = d.states.map(s => ({
        name: s, x: pos[s][0], y: pos[s][1], symbolSize: 30 + 60 * Math.sqrt(m.share[s] || 0),
        itemStyle: { color: SCOL[s], opacity: m.share[s] ? 1 : 0.25 },
        label: { show: true, position: 'bottom', color: C.text, fontFamily: MONO, fontSize: 11, lineHeight: 15,
          formatter: `${s}\n${pct(m.share[s])} of time\n${m.mean_spell_s[s] != null ? `spells avg ${m.mean_spell_s[s]} s` : 'never'}` },
      }))
      const links = []
      d.states.forEach((a, i) => d.states.forEach((b, j) => {
        if (i === j || !m.counts[i][j]) return
        // per-second probability expressed as "within a minute" chance
        const pMin = 1 - Math.pow(1 - m.prob[i][j], 60)
        links.push({ source: a, target: b, value: m.counts[i][j],
          lineStyle: { width: 1 + Math.min(8, m.counts[i][j] / 8), color: SCOL[b], curveness: 0.3, opacity: 0.9 },
          label: { show: true, formatter: `${m.counts[i][j]}×`, color: C.text, fontFamily: MONO, fontSize: 11 },
          pMin })
      }))
      out[z] = {
        tooltip: { formatter: p => p.dataType === 'edge' ? `${p.data.source} → ${p.data.target}<br/>${p.data.value} times · ${pct(p.data.pMin)} chance within a minute` : p.name },
        series: [{ type: 'graph', layout: 'none', left: 70, right: 70, top: 50, bottom: 120, edgeSymbol: ['none', 'arrow'], edgeSymbolSize: 9,
          data: nodes, links }],
      }
    })
    return out
  }, [d])
  const z0 = zones[0] && d.zones[zones[0]]
  return (
    <Panel title={z0 ? `Moderate spells are short: about ${z0.mean_spell_s.MODERATE ?? '–'} s before traffic frees up again (${zoneShort(zones[0]).toLowerCase()})` : 'How traffic moves between states'}
      focus="transitions between free, moderate and heavy traffic states"
      sub="A Markov view of congestion: circles = states (size = share of time), arrows = how often traffic switched from one state to another, with the chance per second. Long spells and rare exits = a road that gets stuck; short spells = congestion that clears by itself.">
      {d ? (
        <div className="grid g2" style={{ gap: 12 }}>
          {zones.map(z => (
            <div key={z}><span className="lbl">{zoneShort(z)} carriageway</span><EChart option={opts[z]} height={380} notMerge /></div>
          ))}
        </div>
      ) : <div className="empty">Waiting for data…</div>}
    </Panel>
  )
}

/* ---------------- Recurrence plot of the bus bay ---------------- */
export function BusRecurrence() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'recurrence', q), [SLOW(tick / 15)])
  const option = useMemo(() => {
    if (!d?.matrix) return null
    const n = d.matrix.length, data = []
    d.matrix.forEach((row, i) => row.forEach((v, j) => { if (v) data.push([j, i]) }))
    const lab = v => fmtT(d.t[Math.max(0, Math.min(n - 1, Math.round(v)))] ?? 0)
    return {
      tooltip: { formatter: p => `${lab(p.value[0])} looks like ${lab(p.value[1])}` },
      // square: both axes are the same time line
      grid: { left: 'center', top: 10, width: 400, height: 400 },
      xAxis: { type: 'value', min: 0, max: n, splitNumber: 5, axisLabel: { formatter: lab } },
      yAxis: { type: 'value', min: 0, max: n, inverse: true, splitNumber: 5, axisLabel: { formatter: lab } },
      series: [{ type: 'custom', data, silent: true, progressive: 0, renderItem: (params, api) => {
        const [x, y] = api.coord([api.value(0), api.value(1)])
        const [w, h] = api.size([1, 1])
        return { type: 'rect', shape: { x, y, width: Math.max(1, w), height: Math.max(1, h) }, style: { fill: C.zones.bus_bay } }
      } }],
    }
  }, [d])
  return (
    <Panel title={d?.period_s ? `The bus bay repeats about every ${fmtT(d.period_s)} (strength ${d.period_strength})` : 'Bus bay rhythm: no regular cycle in this window'}
      focus="the recurrence plot of bus bay occupancy and whether buses arrive in a rhythm"
      sub={`Recurrence plot: a dot at (i, j) means the bus bay looked the same at times i and j (${d?.bucket || 10}-second steps). Diagonal stripes parallel to the main diagonal = a regular rhythm (buses on a schedule); blocks = long stable spells; a scattered pattern = irregular arrivals.`}>
      {option ? <EChart option={option} height={440} notMerge /> : <div className="empty">Needs about 2 minutes of bus bay data.</div>}
    </Panel>
  )
}

/* ---------------- Behaviour clusters (dendrogram) ---------------- */
export function ClusterDendrogram() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'clusters', q), [SLOW(tick / 30)])
  const { option, groups } = useMemo(() => {
    if (!d?.tree) return {}
    const groups = []
    const conv = (n) => {
      if (n.group) {
        const g = n.group
        groups.push(g)
        return { name: `${g.name} · ${zoneShort(g.zone).toLowerCase()}`, value: g.vehicles, g,
          label: { formatter: `{b|${g.name}}  {m|${fmtN(g.vehicles)} veh · ${g.mean_speed} km/h · ${zoneShort(g.zone)}}`,
            rich: { b: { color: C.text, fontFamily: SANS, fontSize: 12 }, m: { color: C.muted, fontFamily: MONO, fontSize: 10 } } },
          itemStyle: { color: C.moderate }, symbolSize: 6 + 14 * Math.sqrt(g.vehicles / d.vehicles) }
      }
      return { name: `merge at ${n.height}`, value: n.value, children: n.children.map(conv), symbolSize: 5, itemStyle: { color: C.muted }, label: { show: false } }
    }
    const tree = conv(d.tree)
    return {
      groups,
      option: {
        tooltip: { formatter: p => p.data.g ? `<b>${p.data.g.name}</b> · ${fmtN(p.data.g.vehicles)} vehicles<br/>avg ${p.data.g.mean_speed} km/h · still ${p.data.g.still_s} s · sideways ${p.data.g.lateral_m} m<br/>mostly ${p.data.g.main_classes.map(c => CLASS_LABEL[c]).join(', ')}` : `${fmtN(p.value)} vehicles (${p.name})` },
        series: [{ type: 'tree', data: [tree], orient: 'LR', top: 10, bottom: 10, left: 20, right: 330, symbol: 'circle', edgeShape: 'polyline',
          expandAndCollapse: false, lineStyle: { color: '#3a4655', width: 1.2 },
          leaves: { label: { position: 'right', verticalAlign: 'middle', align: 'left' } }, initialTreeDepth: -1 }],
      },
    }
  }, [d])
  return (
    <Panel title={groups?.length ? `${groups.length} behaviour groups among ${fmtN(d.vehicles)} vehicles; the largest: ${groups.reduce((a, g) => (g.vehicles > a.vehicles ? g : a)).name.toLowerCase()}` : 'Behaviour clusters'}
      focus="hierarchical clustering of vehicle trajectories into behaviour groups"
      sub="Hierarchical (Ward) clustering of every tracked vehicle by how it moved: average speed, time standing still, sideways movement, distance travelled and time in the bus bay. Branches that join further left are more different. Dot size = vehicles in the group.">
      {option ? <EChart option={option} height={300} notMerge /> : <div className="empty">Needs more tracked vehicles in the window.</div>}
    </Panel>
  )
}

/* ---------------- Forecast with conformal intervals ---------------- */
export function Forecast() {
  const { q, runId, tick } = useWin()
  const [d] = useApi(adv(runId, 'forecast', q), [SLOW(tick / 10)])
  const option = useMemo(() => {
    if (!d?.ok) return null
    const f = d.forecast
    const last = d.history[d.history.length - 1]
    return {
      tooltip: { trigger: 'axis', valueFormatter: v => (v == null ? '–' : fmtN(v, 1)) },
      legend: { top: 0, right: 0, textStyle: { color: C.muted }, data: ['Observed', 'Forecast'] },
      grid: { left: 40, right: 16, top: 28, bottom: 28 },
      xAxis: { type: 'value', min: d.history[0][0], max: f[f.length - 1].t, axisLabel: { formatter: fmtT } },
      yAxis: { type: 'value', name: 'vehicles on road', min: 0, max: v => Math.ceil(Math.max(v.max, ...f.map(p => p.hi)) * 1.05) },
      series: [
        { name: 'Observed', type: 'line', showSymbol: false, lineStyle: { color: C.text, width: 1.6 }, itemStyle: { color: C.text }, data: d.history },
        // the interval band, drawn as one shape from the last observation
        { name: `${Math.round((1 - d.alpha) * 100)}% interval`, type: 'custom', silent: true, data: [0], z: 1,
          renderItem: (params, api) => {
            const top = [last, ...f.map(p => [p.t, p.hi])].map(p => api.coord(p))
            const bot = [last, ...f.map(p => [p.t, p.lo])].map(p => api.coord(p)).reverse()
            return { type: 'polygon', shape: { points: [...top, ...bot] }, style: { fill: 'rgba(58,166,194,.25)' } }
          } },
        { name: 'Forecast', type: 'line', showSymbol: false, lineStyle: { color: C.moderate, width: 2, type: 'dashed' }, itemStyle: { color: C.moderate },
          data: [last, ...f.map(p => [p.t, p.mean])] },
      ],
    }
  }, [d])
  const f = d?.forecast?.[d.forecast.length - 1]
  return (
    <Panel title={f ? `In ${fmtT(f.t - d.history[d.history.length - 1][0])}: about ${fmtN(f.mean, 0)} vehicles on the road (90% interval ${fmtN(f.lo, 0)}–${fmtN(f.hi, 0)})` : 'Forecast: the next two minutes'}
      focus="the short-term forecast and its conformal prediction interval"
      sub={d?.ok ? `Autoregressive forecast of vehicles on both carriageways, ${d.bucket}-second steps, with split-conformal 90% intervals: no distribution is assumed, the band width comes from the model's own past errors. Checked on held-out data: the band contained ${pct(d.calibration_coverage)} of actual values (target 90%); typical 10-second error ${d.mae_1step} vehicles.`
        : 'Needs about 6 analysed minutes before it can forecast.'}>
      {option ? <EChart option={option} height={250} notMerge /> : <div className="empty">{d ? `Collecting data: ${d.have_steps ?? 0} of ${d.need_steps ?? 36} steps so far.` : 'Loading…'}</div>}
    </Panel>
  )
}
