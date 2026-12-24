// Turns the pixel data of one DICOM image into plain numbers, whatever way the hospital's machine packed it.
// Runs in this tab only; the decoders are files of this site and get nothing but the pixels.
import {inflateSync,unzlibSync} from './lib/fflate.js'
export class ScanError extends Error{ constructor(code,msg){super(msg);this.code=code} }
const T='1.2.840.10008.1.2'
export const NAMES={[T]:'raw',[T+'.1']:'raw',[T+'.1.99']:'raw',[T+'.2']:'raw-be',[T+'.5']:'rle',[T+'.4.50']:'jpeg',[T+'.4.51']:'jpeg',[T+'.4.57']:'lossless',[T+'.4.70']:'lossless',[T+'.4.80']:'jls',[T+'.4.81']:'jls',[T+'.4.90']:'j2k',[T+'.4.91']:'j2k'}
// a deflated file needs the inflater; dicomParser asks for it by this option
export const PARSE={inflater:(all,at)=>{ const o=inflateSync(all.subarray(at)), f=new Uint8Array(at+o.length); f.set(all.subarray(0,at)); f.set(o,at); return f }}
const loaded={}
const script=(src,name)=>loaded[name]??=new Promise((ok,no)=>{ const s=document.createElement('script'); s.src=new URL(src,import.meta.url); s.onload=async()=>{ try{ ok(await globalThis[name]({locateFile:f=>new URL('./lib/'+f,import.meta.url).href})) }catch(e){ no(e) } }; s.onerror=no; document.head.append(s) })
const pull=(D,b)=>{ const d=new D(); try{ d.getEncodedBuffer(b.length).set(b); d.decode(); const i=d.getFrameInfo(), o=d.getDecodedBuffer(); return {bytes:o.slice(),i} }finally{ d.delete() } }
const words=(u8,signed)=>{ const c=u8.byteOffset%2||u8.length%2?u8.slice(0,u8.length&~1):u8; return new (signed?Int16Array:Uint16Array)(c.buffer,c.byteOffset,c.length>>1) }
function rle(b,n,bytes,spp){ // segments: most significant byte of sample 1 first
  const v=new DataView(b.buffer,b.byteOffset,b.length), segs=v.getUint32(0,true), out=new Uint8Array(n*bytes*spp)
  for(let s=0;s<segs&&s<bytes*spp;s++){ let p=v.getUint32(4+4*s,true), end=s+1<segs?v.getUint32(8+4*s,true):b.length, k=0
    const smp=s/bytes|0, by=bytes-1-s%bytes, put=x=>{ if(k<n)out[(k++*spp+smp)*bytes+by]=x }
    while(p<end&&k<n){ const c=b[p++]; if(c<128){ for(let i=0;i<=c;i++)put(b[p++]) }else if(c>128){ const x=b[p++]; for(let i=0;i<257-c;i++)put(x) } } }
  return out }
const adobe=c=>{ for(let i=2;i+4<c.length&&c[i]===255&&c[i+1]!==218;i+=2+(c[i+2]<<8|c[i+3]))if(c[i+1]===238)return true; return false }
export async function frame(d,b,h,k=0){
  const el=d.elements.x7fe00010, n=h.rows*h.cols, by=h.bits/8, kind=NAMES[h.ts]
  if(!el) throw new ScanError('pixels','This image is damaged: it has no picture inside.')
  if(!kind) throw new ScanError('compressed '+h.ts,'This scan uses a compression this page cannot read yet. Export it again as uncompressed DICOM.')
  if(kind==='raw'||kind==='raw-be'){
    if(h.bits===1){ const o=new Uint8Array(n); for(let i=0;i<n;i++){ const q=k*n+i; o[i]=b[el.dataOffset+(q>>3)]>>(q&7)&1 } return {data:o,spp:1} }
    const s422=h.photo==='YBR_FULL_422'&&h.spp===3, size=n*(s422?2:h.spp)*by, at=el.dataOffset+k*size
    if(el.length<(k+1)*size) throw new ScanError('pixels','Some images in this scan are incomplete.')
    let u=b.slice(at,at+size); if(kind==='raw-be'&&by===1&&el.vr==='OW'){ u=b.slice(at,at+size+size%2); for(let i=0;i+1<u.length;i+=2)[u[i],u[i+1]]=[u[i+1],u[i]]; u=u.slice(0,size) } if(kind==='raw-be'&&by>1) for(let i=0;i+by<=u.length;i+=by)u.subarray(i,i+by).reverse()
    if(s422){ const o=new Uint8Array(n*3); for(let i=0,q=0;i<n;i+=2,q+=4)for(let e=0;e<2;e++){o[(i+e)*3]=u[q+e];o[(i+e)*3+1]=u[q+2];o[(i+e)*3+2]=u[q+3]} return {data:o,spp:3,ybr:true} }
    const a=by===4?new Uint32Array(u.buffer):by===2?words(u):u
    if(h.spp===3&&h.planar){ const o=new a.constructor(a.length); for(let c=0;c<3;c++)for(let i=0;i<n;i++)o[i*3+c]=a[c*n+i]; return {data:o,spp:3,ybr:/^YBR/.test(h.photo)} }
    return {data:a,spp:h.spp,ybr:/^YBR/.test(h.photo)} }
  const f=el.fragments||[], P=dicomParser
  if(!f.length) throw new ScanError('pixels','Some images in this scan are damaged.')
  let c
  if(h.frames>1){ c=el.basicOffsetTable?.length?P.readEncapsulatedImageFrame(d,el,k):f.length===h.frames?P.readEncapsulatedPixelDataFromFragments(d,el,k):P.readEncapsulatedImageFrame(d,el,k,P.createJPEGBasicOffsetTable(d,el)) }
  else c=P.readEncapsulatedPixelDataFromFragments(d,el,0,f.length)
  c=c.slice()
  if(kind==='rle'){ const o=rle(c,n,by,h.spp); return {data:by===4?new Uint32Array(o.buffer):by===2?words(o):o,spp:h.spp,ybr:/^YBR/.test(h.photo)} }
  if(kind==='lossless'){ const {Decoder}=await (loaded.ll??=import('./lib/jpeg-lossless.js')); const o=new Decoder().decode(c.buffer,0,c.length,by), a=by===2?new Uint16Array(o.buffer??o,o.byteOffset??0,n*h.spp):new Uint8Array(o.buffer??o,o.byteOffset??0,n*h.spp); return {data:a,spp:h.spp,ybr:/^YBR/.test(h.photo)} }
  if(kind==='jpeg'){
    if(h.stored>8) throw new ScanError('jpeg12','This image is a 12-bit JPEG, which this page cannot read yet. Export it again as uncompressed DICOM.')
    // Some machines store plain red, green and blue without saying so inside the JPEG; browsers would then mix the colours up.
    if(h.photo==='RGB'&&h.spp===3&&!adobe(c)){ const f=new Uint8Array(c.length+16); f.set([255,216,255,238,0,14,65,100,111,98,101,0,100,0,0,0,0,0]); f.set(c.subarray(2),18); c=f }
    const m=await createImageBitmap(new Blob([c],{type:'image/jpeg'}),{colorSpaceConversion:'none'}), v=document.createElement('canvas'); v.width=m.width;v.height=m.height
    const x=v.getContext('2d'); x.drawImage(m,0,0); const q=x.getImageData(0,0,m.width,m.height).data, o=new Uint8Array(n*h.spp)
    for(let i=0;i<n;i++)for(let e=0;e<h.spp;e++)o[i*h.spp+e]=q[i*4+e]
    return {data:o,spp:h.spp} }
  const r=kind==='j2k'?pull((await script('./lib/openjpegwasm_decode.js','OpenJPEGWASM')).J2KDecoder,c):pull((await script('./lib/charlswasm_decode.js','CharLSWASM')).JpegLSDecoder,c)
  return {data:r.i.bitsPerSample>8?words(r.bytes):r.bytes,spp:r.i.componentCount,ybr:kind==='jls'&&/^YBR/.test(h.photo)}
}
// stored bits -> real value, with the sign put back
export function values(raw,h,out){ const n=raw.length, tot=raw.BYTES_PER_ELEMENT*8, s=Math.min(h.stored||tot,tot), sh=32-s, m=h.slope??1, c=h.icpt??0
  for(let i=0;i<n;i++) out[i]=(h.signed?raw[i]<<sh>>sh:raw[i]<<sh>>>sh)*m+c; return out }
