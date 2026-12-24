// Opens single pictures inside this tab: X-ray, ultrasound, MRI or CT images as DICOM, and photos or exports as JPEG, PNG,
// TIFF, BMP, WebP or PDF. Nothing is sent or stored, and names, IDs and file names are never read out or shown.
import {unzipSync,inflateSync} from './lib/fflate.js'
import {ScanError,PARSE,frame,values} from './codec.js'
import {hands} from './marks.js'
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
export function viewer(cv,on,mode){
  const x=cv.getContext('2d'), off=document.createElement('canvas'), ox=off.getContext('2d',{willReadFrequently:true})
  let list=[],at=0,c=0,win=1,inv=false,rot=0,flip=false,z=1,px=0,py=0,img=null,q=false,tq=false
  const P=()=>list[at], W=()=>cv.clientWidth||1, H=()=>cv.clientHeight||1, base=()=>{ const p=P(),t=rot%2?[p.h,p.w]:[p.w,p.h]; return Math.min(W()/t[0],H()/t[1])*.96 }
  const M=()=>{ const p=P(),k=base()*z; return new DOMMatrix().translate(W()/2+px,H()/2+py).rotate(rot*90).scale(flip?-k:k,k).translate(-p.w/2,-p.h/2) }
  function tone(){ const p=P(); if(!p)return; if(!img||img.width!==p.w||img.height!==p.h){ off.width=p.w;off.height=p.h; img=ox.createImageData(p.w,p.h) }
    const o=img.data,lo=c-win/2,k=255/win, no=inv!==!!p.inv
    if(p.grey){ const u=new Uint32Array(o.buffer),g=p.grey,L=new Uint32Array(256); for(let i=0;i<256;i++){const v=no?255-i:i;L[i]=0xff000000|v<<16|v<<8|v} for(let i=0;i<g.length;i++){ const v=(g[i]-lo)*k; u[i]=L[v<0?0:v>255?255:v|0] } }
    else{ const L=new Uint8ClampedArray(256); for(let i=0;i<256;i++){ const v=(i-lo)*k; L[i]=no?255-v:v } const s=p.rgba; for(let i=0;i<s.length;i+=4){o[i]=L[s[i]];o[i+1]=L[s[i+1]];o[i+2]=L[s[i+2]];o[i+3]=255} }
    ox.putImageData(img,0,0); draw() }
  const retone=()=>{ if(!tq){tq=true;requestAnimationFrame(()=>{tq=false;tone();on()})} }
  function draw(){ if(!q){q=true;requestAnimationFrame(paint)} }
  function paint(){ q=false; const r=Math.min(2,devicePixelRatio||1),w=Math.round(W()*r),h=Math.round(H()*r); if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h}
    x.setTransform(1,0,0,1,0,0); x.fillStyle='#000'; x.fillRect(0,0,w,h); if(!P())return
    x.imageSmoothingEnabled=base()*z<3; x.imageSmoothingQuality='high'; x.setTransform(new DOMMatrix().scale(r).multiply(M())); x.drawImage(off,0,0); me.painted() }
  function reset(){ const p=P(); [c,win]=p.grey?[p.c,p.win]:[127.5,255]; inv=false; tone(); on() }
  function go(i){ const o=P(); at=Math.max(0,Math.min(list.length-1,i)); const p=P(); if(o===p)return; if(o&&!!o.grey===!!p.grey&&o.kind===p.kind)tone(); else reset(); on() }
  const zoom=(m,X,Y,dx=0,dy=0)=>{ const n=Math.max(.6,Math.min(24,z*m)),r=n/z,cx=X-W()/2,cy=Y-H()/2; px=cx-(cx-px)*r+dx; py=cy-(cy-py)*r+dy; z=n; draw() }
  const shift=(dx,dy)=>{ win=Math.max(1,win*Math.exp(dx*.005)); c+=dy*win/400*(inv!==!!P().inv?-1:1); retone() }
  hands(cv,{drag(dx,dy,X,Y,b){ if(!P())return; if(b===2||mode()==='tone')shift(dx,dy); else zoom(1,X,Y,dx,dy) },wheel(n,d,X,Y){ if(!P())return; if(list.length>1){ if(n)go(at+n) } else zoom(Math.exp(-d*.0015),X,Y) },pinch:(m,X,Y,dx,dy)=>P()&&zoom(m,X,Y,dx,dy)})
  cv.addEventListener('dblclick',()=>{z=1;px=py=0;draw()}); new ResizeObserver(draw).observe(cv)
  const me={ painted(){}, open(l){ list=l;at=0;rot=0;flip=false;z=1;px=py=0;img=null; reset() }, close(){ list=[];img=null;off.width=off.height=1;draw() }, go, shift,
    reset(){ rot=0;flip=false;z=1;px=py=0; reset() }, preset(a,b){ c=a;win=b;tone();on() },
    invert(){ inv=!inv; tone(); on() }, turn(){ rot=(rot+1)%4;px=py=0; draw();on() }, mirror(){ flip=!flip; draw();on() }, whole(){ z=1;px=py=0; draw() },
    to(p){ const s=M().transformPoint({x:p[0],y:p[1]}); return [s.x,s.y,true] },
    from(X,Y,strict){ const o=M().inverse().transformPoint({x:X,y:Y}),i=P(); if(strict&&(o.x<0||o.y<0||o.x>i.w||o.y>i.h))return null; return [Math.max(0,Math.min(i.w,o.x)),Math.max(0,Math.min(i.h,o.y))] },
    vec(a,b){ const m=P().mm||[1,1]; return [(b[0]-a[0])*m[1],(b[1]-a[1])*m[0]] },
    get state(){ return {n:list.length,at,p:P(),inv,flip,rot,c,win} } }
  return me
}
