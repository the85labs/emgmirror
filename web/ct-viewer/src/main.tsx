import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import Compare from './care/Compare'
import UploadHome from './upload/UploadHome'
import CaseLibrary from './cases/CaseLibrary'
import { loadCases, type Case } from './cases/api'
import './styles.css'
import './care/care.css'

// With ?compare=<jobA>,<jobB>: two cases side by side (ANN-86). With ?result=...: the viewer. Otherwise the home screen (ANN-82): a signed-in user sees "My cases" first; "New
// upload" (or ?upload) opens the upload page with its notice (ANN-77). Without a case library to show (not signed
// in, or a static copy of the viewer with no server) the home screen is the upload page, as before.
type Home = { kind: 'loading' } | { kind: 'cases'; cases: Case[] } | { kind: 'upload'; library: boolean }

function Landing() {
  const [home, setHome] = useState<Home>({ kind: 'loading' })

  useEffect(() => {
    let live = true
    const show = async () => {
      const wantsUpload = new URLSearchParams(location.search).has('upload')
      const cases = await loadCases()
      if (!live) return
      if (wantsUpload || !cases) setHome({ kind: 'upload', library: !!cases })
      else setHome({ kind: 'cases', cases })
    }
    void show()
    const onPop = () => {
      setHome({ kind: 'loading' })
      void show()
    }
    window.addEventListener('popstate', onPop)
    return () => {
      live = false
      window.removeEventListener('popstate', onPop)
    }
  }, [])

  if (home.kind === 'loading')
    return (
      <div className="home" aria-busy="true">
        <p className="sr-only" role="status">
          Loading
        </p>
      </div>
    )
  if (home.kind === 'cases')
    return (
      <CaseLibrary
        initial={home.cases}
        onNewUpload={() => {
          history.pushState(null, '', '/?upload=1')
          setHome({ kind: 'upload', library: true })
          window.scrollTo(0, 0)
        }}
      />
    )
  return <UploadHome library={home.library} />
}

const params = new URLSearchParams(location.search)

createRoot(document.getElementById('root')!).render(<StrictMode>{params.has('compare') ? <Compare /> : params.has('result') ? <App /> : <Landing />}</StrictMode>)
