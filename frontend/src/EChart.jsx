import { useEffect, useRef } from 'react'
import * as echarts from 'echarts'
import 'echarts-gl'

/* One chart theme for the whole dashboard: dark, quiet axes, mono numbers. */
const AXIS = {
  axisLine: { lineStyle: { color: '#2c3542' } },
  axisTick: { show: false },
  axisLabel: { color: '#8d98a7', fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 11 },
  splitLine: { lineStyle: { color: '#1b222c' } },
  nameTextStyle: { color: '#8d98a7', fontFamily: 'IBM Plex Mono, ui-monospace, Consolas, monospace', fontSize: 11 },
}
echarts.registerTheme('ti', {
  backgroundColor: 'transparent',
  textStyle: { fontFamily: 'IBM Plex Sans, system-ui, Segoe UI, sans-serif', color: '#e6edf3' },
  categoryAxis: AXIS, valueAxis: AXIS, timeAxis: AXIS, logAxis: AXIS,
  legend: { textStyle: { color: '#8d98a7' } },
  tooltip: {
    backgroundColor: '#161b23', borderColor: '#2c3542', textStyle: { color: '#e6edf3', fontSize: 12 },
  },
})

export default function EChart({ option, height = 260, onEvents, notMerge = false, style, brushX = false }) {
  const el = useRef(null)
  const chart = useRef(null)
  useEffect(() => {
    chart.current = echarts.init(el.current, 'ti', { renderer: 'canvas' })
    const ro = new ResizeObserver(() => chart.current?.resize())
    ro.observe(el.current)
    return () => { ro.disconnect(); chart.current?.dispose() }
  }, [])
  useEffect(() => {
    if (!option) return
    chart.current?.setOption(option, { notMerge, lazyUpdate: false })
    // a drag selects a time range without needing a toolbox button
    if (brushX) chart.current?.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: 'lineX', brushMode: 'single' } })
  }, [option, notMerge, brushX])
  useEffect(() => {
    const c = chart.current
    if (!c || !onEvents) return
    Object.entries(onEvents).forEach(([ev, fn]) => { c.off(ev); c.on(ev, fn) })
  }, [onEvents])
  return <div ref={el} style={{ width: '100%', height, ...style }} />
}

export const C = {
  free: '#24535f', moderate: '#3aa6c2', heavy: '#a5ecff',
  risk: '#ff6b35', risk2: '#d2602f', risk3: '#7c4632',
  text: '#e6edf3', muted: '#8d98a7', faint: '#5d6877', line: '#222a35',
  classes: { car: '#5b8def', two_wheeler: '#36c2b4', three_wheeler: '#e3c04b', van_lcv: '#a47be0', bus: '#e07ba4', truck: '#9aa5b1' },
  zones: { carriageway_left: '#7fb2ff', carriageway_right: '#e3c04b', bus_bay: '#36c2b4', carriageway: '#7fb2ff' },
}
export const STATE_COLOR = { FREE: C.free, MODERATE: C.moderate, HEAVY: C.heavy }
export const SEV_COLOR = { CRITICAL: C.risk, 'HIGH RISK': C.risk2, SPEEDING: C.risk3 }
export const CLASS_LABEL = { car: 'Car', two_wheeler: 'Two-wheeler', three_wheeler: 'Three-wheeler', van_lcv: 'Van / LCV', bus: 'Bus', truck: 'Truck' }
export const ZONE_LABEL = { carriageway_left: 'Left carriageway (away)', carriageway_right: 'Right carriageway (towards)', bus_bay: 'Bus bay', carriageway: 'Road' }
export const zoneShort = (z) => ({ carriageway_left: 'Left', carriageway_right: 'Right', bus_bay: 'Bus bay', carriageway: 'Road' }[z] || z)

export const PLURAL = { car: 'Cars', two_wheeler: 'Two-wheelers', three_wheeler: 'Three-wheelers', van_lcv: 'Vans / LCVs', bus: 'Buses', truck: 'Trucks' }
