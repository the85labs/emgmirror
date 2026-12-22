import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import UploadHome from './upload/UploadHome'
import './styles.css'

// No result in the address: the home screen is the upload. With ?result=...: the 3D viewer.
const hasResult = new URLSearchParams(location.search).has('result')

// Doctor sign-in (CTAPP_AUTH=session): send anyone without a session to the sign-in page. The public demo
// (``?result=demo...``) stays open. Runs beside the first render so it adds no wait for signed-in users.
async function requireSignIn() {
  try {
    const cfg = await (await fetch('/api/config', { cache: 'no-store' })).json()
    if (cfg?.signin?.mode !== 'session') return
    if ((new URLSearchParams(location.search).get('result') || '').startsWith('demo')) return
    const me = await (await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })).json()
    if (!me.signed_in) location.replace(`/signin.html?next=${encodeURIComponent(location.pathname + location.search)}`)
  } catch {
    // offline or no server (static preview): leave the page as it is
  }
}
void requireSignIn()

createRoot(document.getElementById('root')!).render(<StrictMode>{hasResult ? <App /> : <UploadHome />}</StrictMode>)
