import { useState } from 'react'
import { useStore } from './state'
import { RunBar, TimeControl, AddVideo } from './components'
import Overview from './pages/Overview'
import Vehicles from './pages/Vehicles'
import Occupancy from './pages/Occupancy'
import Queue from './pages/Queue'
import Incidents from './pages/Incidents'
import Live from './pages/Live'

const PAGES = [
  ['overview', 'Traffic overview', Overview],
  ['vehicles', 'Vehicle analytics', Vehicles],
  ['occupancy', 'Occupancy', Occupancy],
  ['queue', 'Queue & dwell', Queue],
  ['incidents', 'Incidents & geo', Incidents],
  ['live', 'Live & AI insights', Live],
]

export default function App() {
  const { page, setPage, run } = useStore()
  const [adding, setAdding] = useState(null)
  const Page = (PAGES.find(p => p[0] === page) || PAGES[0])[2]
  return (
    <div className="app">
      <header className="topbar"><RunBar onAdd={(prefill) => setAdding(prefill || {})} /></header>
      <div className="timebar">{run ? <TimeControl /> : <span className="muted">No video selected.</span>}</div>
      <nav className="nav" aria-label="Pages">
        {PAGES.map(([id, label], i) => (
          <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}>
            <span className="num">{i + 1}</span>{label}
          </button>
        ))}
      </nav>
      <main className="main"><Page key={run?.id} /></main>
      {adding && <AddVideo prefill={adding} onClose={() => setAdding(null)} />}
    </div>
  )
}
