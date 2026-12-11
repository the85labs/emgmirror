import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import Compare from './care/Compare'
import UploadHome from './upload/UploadHome'
import './styles.css'
import './care/care.css'

// No result in the address: the home screen is the upload. With ?result=...: the 3D viewer.
// With ?compare=<jobA>,<jobB>: two cases side by side (ANN-86).
const params = new URLSearchParams(location.search)
const hasResult = params.has('result')
const compare = params.has('compare')

createRoot(document.getElementById('root')!).render(<StrictMode>{compare ? <Compare /> : hasResult ? <App /> : <UploadHome />}</StrictMode>)
