// Opens single pictures inside this tab: X-ray, ultrasound, MRI or CT images as DICOM, and photos or exports as JPEG, PNG,
// TIFF, BMP, WebP or PDF. Nothing is sent or stored, and names, IDs and file names are never read out or shown.
import {unzipSync,inflateSync} from './lib/fflate.js'
import {ScanError,PARSE,frame,values} from './codec.js'
const pause=()=>new Promise(r=>setTimeout(r)), MAX=300
const KIND={CR:'X-ray',DX:'X-ray',RG:'X-ray',XA:'X-ray film',RF:'X-ray film',MG:'Mammogram',PX:'Dental X-ray',IO:'Dental X-ray',CT:'CT image',MR:'MRI image',US:'Ultrasound',NM:'Nuclear scan',PT:'PET image',OT:'Picture',SC:'Picture'}
const is=(b,...x)=>x.every((v,i)=>v===null||b[i]===v), txt=(b,a,z)=>String.fromCharCode(...b.subarray(a,z))
function type(b){
  if(txt(b,128,132)==='DICM')return 'dicom'
  if(is(b,255,216,255)||is(b,137,80,78,71)||is(b,66,77)||txt(b,0,4)==='GIF8'||(txt(b,0,4)==='RIFF'&&txt(b,8,12)==='WEBP'))return 'pic'
  if(is(b,73,73,42,0)||is(b,77,77,0,42))return 'tiff'
  if(txt(b,0,5)==='%PDF-')return 'pdf'
  if(txt(b,4,8)==='ftyp')return /avif/.test(txt(b,8,24))?'pic':'heic'
  if((b[0]===8||b[0]===2)&&b[1]===0)return 'dicom' // old files without the DICM mark
  return ''
}
const num=(d,t,i=0)=>{ const v=parseFloat((d.string(t)||'').split('\\')[i]); return isFinite(v)?v:undefined }
async function dicom(b,out,say){
  let d; try{ d=dicomParser.parseDicom(b,PARSE) }catch{ return false }
  const rows=d.uint16('x00280010'), cols=d.uint16('x00280011'); if(!rows||!cols||!d.elements.x7fe00010)return false
  const bits=d.uint16('x00280100')||16, h={rows,cols,ts:d.string('x00020010')||'1.2.840.10008.1.2',bits,stored:d.uint16('x00280101')||bits,signed:d.uint16('x00280103')===1,spp:d.uint16('x00280002')||1,planar:d.uint16('x00280006')||0,photo:d.string('x00280004')||'MONOCHROME2',frames:d.intString('x00280008')||1,slope:num(d,'x00281053'),icpt:num(d,'x00281052')}
  const sp='x00280030', im='x00181164', tag=d.string(sp)?sp:d.string(im)?im:'', mod=d.string('x00080060')||'', mm=tag?[num(d,tag,0),num(d,tag,1)]:null
  const ord=d.intString('x00200013')||0, step=Math.max(1,Math.ceil(h.frames/60))
  for(let k=0;k<h.frames;k+=step){
    if(k&&k%5===0){ say(`Opening picture ${k+1} of ${h.frames}`); await pause() }
    const r=await frame(d,d.byteArray,h,k), base={w:cols,h:rows,kind:KIND[mod]||'Picture',mm:mm&&mm.every(x=>x>0)?mm:null,film:tag===im,ord}
    if(h.photo==='PALETTE COLOR'){ out.push({...base,rgba:palette(d,r.data)}); continue }
    if(r.spp>=3){ out.push({...base,rgba:colour(r,h)}); continue }
    const v=values(r.data,h,new Float32Array(r.data.length)), pad=d.elements.x00280120?(h.signed?d.int16('x00280120'):d.uint16('x00280120'))*(h.slope??1)+(h.icpt??0):NaN
    let c=num(d,'x00281050'), w=num(d,'x00281051'); const a=range(v,pad)
    if(!(w>=1)||c+w/2<a[0]||c-w/2>a[1]){ c=(a[0]+a[1])/2; w=Math.max(1,a[1]-a[0]) }
    out.push({...base,grey:v,c,win:w,lo:a[2],hi:a[3],inv:h.photo==='MONOCHROME1'})
  }
  return true
}
function range(v,pad){ let lo=Infinity,hi=-Infinity; const n=v.length, st=Math.max(1,n/60000|0), s=[]; for(let i=0;i<n;i++){const x=v[i]; if(x===pad)continue; if(x<lo)lo=x; if(x>hi)hi=x; if(i%st===0)s.push(x)}
  if(lo>hi)return [0,1,0,1]; s.sort((a,b)=>a-b); let a=s[s.length*.01|0]??lo,b=s[s.length*.995|0]??hi; if(b<=a){a=lo;b=hi} return [a,b,lo,hi] }
function colour(r,h){ const n=h.rows*h.cols,o=new Uint8ClampedArray(n*4),max=2**h.stored-1,k=255/max,s=r.spp; for(let i=0;i<n;i++){ let a=r.data[i*s]*k,b=r.data[i*s+1]*k,c=r.data[i*s+2]*k; if(r.ybr){ const y=a,u=b-128,v=c-128; a=y+1.402*v; b=y-.344136*u-.714136*v; c=y+1.772*u } o[i*4]=a;o[i*4+1]=b;o[i*4+2]=c;o[i*4+3]=255 } return o }
function palette(d,p){ const lut=['x00281201','x00281202','x00281203'].map((t,i)=>{ const e=d.elements[t], q=['x00281101','x00281102','x00281103'][i], n=d.uint16(q,0)||65536, first=d.uint16(q,1), eight=e.length<n*2; return {first,n,at:j=>eight?d.byteArray[e.dataOffset+j]:d.byteArray[e.dataOffset+j*2+1]||0,low:j=>eight?0:d.byteArray[e.dataOffset+j*2]} })
  const wide=lut.some(l=>{ for(let j=0;j<l.n;j++)if(l.at(j))return true; return false }), o=new Uint8ClampedArray(p.length*4)
  for(let i=0;i<p.length;i++){ for(let c=0;c<3;c++){ const l=lut[c], j=Math.min(l.n-1,Math.max(0,p[i]-l.first)); o[i*4+c]=wide?l.at(j):l.low(j) } o[i*4+3]=255 } return o }
const fit=(w,h,m=4096)=>Math.min(1,m/Math.max(w,h))
async function picture(b,out){ let m; try{ m=await createImageBitmap(new Blob([b]),{imageOrientation:'from-image'}) }catch{ return false }
  const k=fit(m.width,m.height), c=document.createElement('canvas'); c.width=Math.round(m.width*k);c.height=Math.round(m.height*k); const x=c.getContext('2d',{willReadFrequently:true}); x.fillStyle='#000';x.fillRect(0,0,c.width,c.height); x.drawImage(m,0,0,c.width,c.height)
  out.push({kind:'Picture',w:c.width,h:c.height,rgba:x.getImageData(0,0,c.width,c.height).data,mm:null}); return true }
async function tiff(b,out){
  if(!self.UTIF){ self.pako={inflateRaw:u=>inflateSync(u)}; await new Promise((ok,no)=>{ const s=document.createElement('script'); s.src=new URL('./lib/utif.js',import.meta.url); s.onload=ok; s.onerror=no; document.head.append(s) }) }
  const buf=b.slice().buffer, l=UTIF.decode(buf); let any=false
  for(const i of l){ if(!i.t256)continue; UTIF.decodeImage(buf,i,l); const w=i.width,h=i.height; if(!w||!h||!i.data)continue; const bits=i.t258?.[0]||1, spp=i.t277?.[0]||1, white0=i.t262?.[0]===0
    if(spp===1&&bits===16){ const le=i.isLE!==false, v=new Float32Array(w*h), dv=new DataView(i.data.buffer,i.data.byteOffset); for(let q=0;q<v.length;q++)v[q]=dv.getUint16(q*2,le); const a=range(v,NaN); out.push({kind:'Picture',w,h,grey:v,c:(a[0]+a[1])/2,win:Math.max(1,a[1]-a[0]),lo:a[2],hi:a[3],inv:white0,mm:null}) }
    else out.push({kind:'Picture',w,h,rgba:new Uint8ClampedArray(UTIF.toRGBA8(i)),mm:null}); any=true }
  return any }
async function pdf(b,out,say){ const P=await import('./lib/pdf.min.mjs'); P.GlobalWorkerOptions.workerSrc=new URL('./lib/pdf.worker.min.mjs',import.meta.url).href
  const doc=await P.getDocument({data:b.slice(),isEvalSupported:false}).promise
  for(let i=1;i<=Math.min(doc.numPages,30);i++){ say(`Opening page ${i} of ${doc.numPages}`); const p=await doc.getPage(i), v1=p.getViewport({scale:1}), v=p.getViewport({scale:Math.min(3,2200/Math.max(v1.width,v1.height))}), c=document.createElement('canvas'); c.width=v.width;c.height=v.height; const x=c.getContext('2d',{willReadFrequently:true}); await p.render({canvasContext:x,canvas:c,viewport:v}).promise; out.push({kind:'Page',w:c.width,h:c.height,rgba:x.getImageData(0,0,c.width,c.height).data,mm:null}) }
  return doc.numPages>0 }
export async function readImages(files,say){
  const src=[]; let heic=0,last=null
  for(const f of files){ if(/\.zip$/i.test(f.name)){ try{ for(const b of Object.values(unzipSync(new Uint8Array(await f.arrayBuffer()),{filter:e=>e.originalSize>200&&!/(^|\/)(\.|__MACOSX|DICOMDIR$)/i.test(e.name)&&!/\.(exe|dll|html?|txt|js|css|ini|xml)$/i.test(e.name)})))src.push(async()=>b) }catch{ throw new ScanError('zip','This zip file could not be opened. Unzip it on the device, then choose the files.') } } else src.push(async()=>new Uint8Array(await f.arrayBuffer())) }
  const out=[]
  for(let i=0;i<src.length&&out.length<MAX;i++){ if(i%10===0){ say(`Opening picture ${i+1} of ${src.length}`); await pause() }
    const b=await src[i](), t=type(b)
    try{ if(t==='dicom')await dicom(b,out,say); else if(t==='pic')await picture(b,out); else if(t==='tiff')await tiff(b,out); else if(t==='pdf')await pdf(b,out,say); else if(t==='heic'&&!(await picture(b,out)))heic++ }
    catch(e){ last=e } }
  if(!out.length){ if(heic)throw new ScanError('heic','This is an iPhone HEIC photo, which this browser cannot open. Open this page on the iPhone, or save the photo as JPEG.'); if(last?.code)throw last; throw new ScanError('no-picture','No picture could be opened. This page reads DICOM, JPEG, PNG, TIFF, BMP, WebP and PDF, alone or in a zip.') }
  if(out.every(p=>p.ord))out.sort((a,b)=>a.ord-b.ord)
  out.more=src.length>MAX; return out
}

// ---- looking at them
export function viewer(cv,on){
  const x=cv.getContext('2d'), off=document.createElement('canvas'), ox=off.getContext('2d',{willReadFrequently:true})
  let list=[],at=0,c=0,win=1,inv=false,rot=0,flip=false,z=1,px=0,py=0,tool='move',shapes=[],cur=null,img=null,q=false
  const P=()=>list[at], base=()=>{ const p=P(),t=rot%2?[p.h,p.w]:[p.w,p.h]; return Math.min(cv.width/t[0],cv.height/t[1])*.96 }
  const M=()=>{ const p=P(),k=base()*z; return new DOMMatrix().translate(cv.width/2+px*cv.width,cv.height/2+py*cv.height).rotate(rot*90).scale(flip?-k:k,k).translate(-p.w/2,-p.h/2) }
  function tone(){ const p=P(); if(!img||img.width!==p.w||img.height!==p.h){ off.width=p.w;off.height=p.h; img=ox.createImageData(p.w,p.h) }
    const o=img.data,lo=c-win/2,k=255/win, no=inv!==!!p.inv
    if(p.grey){ const u=new Uint32Array(o.buffer),g=p.grey,L=new Uint32Array(256); for(let i=0;i<256;i++){const v=no?255-i:i;L[i]=0xff000000|v<<16|v<<8|v} for(let i=0;i<g.length;i++){ const v=(g[i]-lo)*k; u[i]=L[v<0?0:v>255?255:v|0] } }
    else{ const L=new Uint8ClampedArray(256); for(let i=0;i<256;i++){ const v=(i-lo)*k; L[i]=no?255-v:v } const s=p.rgba; for(let i=0;i<s.length;i+=4){o[i]=L[s[i]];o[i+1]=L[s[i+1]];o[i+2]=L[s[i+2]];o[i+3]=255} }
    ox.putImageData(img,0,0); draw() }
  let tq=false; const retone=()=>{ if(!tq){tq=true;requestAnimationFrame(()=>{tq=false;tone()})} }
  function draw(){ if(!q){q=true;requestAnimationFrame(paint)} }
  const dist=(a,b)=>{ const p=P(),m=p.mm||[1,1]; return Math.hypot((a.x-b.x)*m[1],(a.y-b.y)*m[0]) }
  const angle=s=>{ const p=P(),m=p.mm||[1,1],v=(a,b)=>[(b.x-a.x)*m[1],(b.y-a.y)*m[0]],[a,b,d,e]=s.pts,u=v(a,b),w=v(d,e); let g=Math.acos(Math.max(-1,Math.min(1,(u[0]*w[0]+u[1]*w[1])/Math.hypot(...u)/Math.hypot(...w))))*180/Math.PI; return Math.min(g,180-g) }
  const label=s=>s.t==='line'?(P().mm?`${dist(...s.pts).toFixed(1)} mm`:`${Math.round(dist(...s.pts))} pixels`):s.pts.length===4?`${angle(s).toFixed(1)}°`:''
  function paint(){ q=false; x.setTransform(1,0,0,1,0,0); x.fillStyle='#000'; x.fillRect(0,0,cv.width,cv.height); if(!P())return
    const m=M(); x.imageSmoothingEnabled=base()*z<3; x.setTransform(m); x.drawImage(off,0,0); x.setTransform(1,0,0,1,0,0)
    const r=devicePixelRatio||1; x.lineWidth=2.5*r; x.font=`650 ${15*r}px "Hanken Grotesk",system-ui,sans-serif`; x.textBaseline='middle'; x.lineCap='round'
    for(const s of [...shapes.filter(s=>s.at===at),...(cur?[cur]:[])]){ const l=s.pts.map(p=>m.transformPoint(p)); x.strokeStyle=x.fillStyle='#ff8a5c'
      for(let i=0;i+1<l.length;i+=2){ x.beginPath();x.moveTo(l[i].x,l[i].y);x.lineTo(l[i+1].x,l[i+1].y);x.stroke() } for(const p of l){x.beginPath();x.arc(p.x,p.y,4*r,0,7);x.fill()}
      const t=label(s); if(t){ const w=x.measureText(t).width+14*r, e=l.at(-1), X=Math.min(cv.width-w-4,Math.max(4,e.x+10*r)), Y=Math.min(cv.height-16*r,Math.max(16*r,e.y-18*r)); x.fillStyle='#1d0a03e0'; x.beginPath(); x.roundRect(X,Y-13*r,w,26*r,8*r); x.fill(); x.fillStyle='#fff'; x.fillText(t,X+7*r,Y) } } }
  function reset(){ const p=P(); [c,win]=p.grey?[p.c,p.win]:[127.5,255]; inv=false; tone(); on() }
  function go(i,keep){ const o=P(); at=Math.max(0,Math.min(list.length-1,i)); const p=P(); cur=null; if(keep&&o&&!!o.grey===!!p.grey&&o.kind===p.kind)tone(); else reset(); on() }
  // fingers and mouse
  const pt=new Map(); let start=null
  const xy=e=>{ const b=cv.getBoundingClientRect(); return {x:(e.clientX-b.left)*cv.width/b.width,y:(e.clientY-b.top)*cv.height/b.height} }, inside=p=>{ const o=M().inverse().transformPoint(p),i=P(); return {x:Math.max(0,Math.min(i.w,o.x)),y:Math.max(0,Math.min(i.h,o.y))} }
  const zoom=(k,p)=>{ const a=M().inverse().transformPoint(p); z=Math.max(.6,Math.min(24,z*k)); const b=M().transformPoint(a); px+=(p.x-b.x)/cv.width; py+=(p.y-b.y)/cv.height; draw() }
  cv.addEventListener('pointerdown',e=>{ if(!P())return; cv.setPointerCapture(e.pointerId); pt.set(e.pointerId,xy(e)); if(pt.size>1){ if(cur&&cur.fresh)cur=null; start=null; draw(); return }
    if(tool==='move')return; const a=inside(xy(e)); if(tool==='line')cur={t:'line',at,pts:[a,a],fresh:true}; else if(cur?.t==='angle')cur.pts.push(a,a); else cur={t:'angle',at,pts:[a,a],fresh:true}; start=xy(e); draw() })
  cv.addEventListener('pointermove',e=>{ if(!pt.has(e.pointerId))return; const o=pt.get(e.pointerId),n=xy(e)
    if(pt.size===2){ const k=[...pt.keys()].find(i=>i!==e.pointerId),b=pt.get(k); const d0=Math.hypot(o.x-b.x,o.y-b.y),d1=Math.hypot(n.x-b.x,n.y-b.y); px+=(n.x-o.x)/2/cv.width; py+=(n.y-o.y)/2/cv.height; if(d0>5)zoom(d1/d0,{x:(n.x+b.x)/2,y:(n.y+b.y)/2}) }
    else if(tool==='move'){ px+=(n.x-o.x)/cv.width; py+=(n.y-o.y)/cv.height; draw() } else if(cur&&start){ cur.pts[cur.pts.length-1]=inside(n); draw() }
    pt.set(e.pointerId,n) })
  const up=e=>{ if(!pt.delete(e.pointerId)||!cur||!start)return; start=null; cur.fresh=false; const [a,b]=cur.pts.slice(-2); if(Math.hypot(a.x-b.x,a.y-b.y)*base()*z<8){ cur.pts.splice(-2); if(!cur.pts.length)cur=null } else if(cur.t==='line'||cur.pts.length===4){ shapes.push(cur); cur=null } draw(); on() }
  cv.addEventListener('pointerup',up); cv.addEventListener('pointercancel',up); cv.addEventListener('dblclick',()=>{z=1;px=py=0;draw()})
  cv.addEventListener('wheel',e=>{ e.preventDefault(); zoom(Math.exp(-e.deltaY*.0015),xy(e)) },{passive:false})
  new ResizeObserver(()=>{ const r=Math.min(2,devicePixelRatio||1); cv.width=Math.max(1,cv.clientWidth*r); cv.height=Math.max(1,cv.clientHeight*r); draw() }).observe(cv)
  return { open(l){ list=l;at=0;shapes=[];cur=null;rot=0;flip=false;z=1;px=py=0;img=null; reset() }, close(){ list=[];shapes=[];cur=null;img=null;off.width=off.height=1;draw() }, go, reset,
    // brightness and contrast, -100 to 100, around the picture's own setting
    tone(b,k){ const p=P(),[c0,w0]=p.grey?[p.c,p.win]:[127.5,255]; win=w0*Math.pow(2,-k/40); c=c0-b/100*w0; retone() },
    invert(){ inv=!inv; tone(); return inv }, turn(){ rot=(rot+1)%4; draw() }, mirror(){ flip=!flip; draw(); return flip }, whole(){ z=1;px=py=0; draw() }, zoom:k=>zoom(k,{x:cv.width/2,y:cv.height/2}),
    tool(t){ tool=t; cur=null; draw() }, undo(){ if(cur)cur=null; else{ const i=shapes.findLastIndex(s=>s.at===at); if(i>=0)shapes.splice(i,1) } draw(); on() },
    get state(){ return {n:list.length,at,p:P(),shapes:shapes.filter(s=>s.at===at),half:!!cur&&cur.t==='angle',label} } }
}
