// Opens a CT series inside this browser tab. Nothing here sends or stores data: no fetch, no storage calls.
// Only geometry and pixel tags are decoded. Name, ID, birth date and other identity tags are skipped over, never decoded.
import {unzipSync} from './lib/fflate.js'
import {ScanError,PARSE,NAMES,frame,values} from './codec.js'
export {ScanError}
const pause=()=>new Promise(r=>setTimeout(r))
const nums=(d,t)=>(d.string(t)||'').split('\\').map(Number)

async function sources(files){
  const out=[]
  for(const f of files){
    if(/\.zip$/i.test(f.name)){
      let z; try{ z=unzipSync(new Uint8Array(await f.arrayBuffer()),{filter:e=>e.originalSize>1000&&!/\.(exe|dll|jpe?g|png|pdf|html?|txt|js)$/i.test(e.name)}) }
      catch{ throw new ScanError('zip','This zip file could not be opened. Unzip it on the device, then choose the folder.') }
      for(const b of Object.values(z)) out.push({head:async()=>b,all:async()=>b})
    } else if(f.size>1000) out.push({head:async()=>new Uint8Array(await f.slice(0,262144).arrayBuffer()),all:async()=>new Uint8Array(await f.arrayBuffer())})
  }
  return out
}
function header(b){
  let d; try{ d=dicomParser.parseDicom(b,{untilTag:'x7fe00010',...PARSE}) }catch(e){ d=e?.dataSet; if(!d)return null }
  try{
    const mod=d.string('x00080060'), pos=nums(d,'x00200032'), ori=nums(d,'x00200037'), sp=nums(d,'x00280030'), rows=d.uint16('x00280010'), cols=d.uint16('x00280011')
    if(mod!=='CT') return {other:mod||'?'}
    if(pos.length!==3||ori.length!==6||sp.length!==2||!rows||!cols||[...pos,...ori,...sp].some(x=>!isFinite(x))||/LOCALIZER/i.test(d.string('x00080008')||'')) return null
    return {key:[d.string('x0020000e'),rows,cols,ori.map(x=>x.toFixed(3))].join('|'),pos,ori,sp,rows,cols,ts:d.string('x00020010')||'1.2.840.10008.1.2',
      slope:+(d.string('x00281053')||1),icpt:+(d.string('x00281052')||0),bits:d.uint16('x00280100'),stored:d.uint16('x00280101')||16,signed:d.uint16('x00280103')===1,spp:1,frames:1,photo:'MONOCHROME2'}
  }catch{ return null }
}
async function pixels(b,h){ const d=dicomParser.parseDicom(b,PARSE), r=await frame(d,d.byteArray,h); return values(r.data,h,new Float32Array(r.data.length)) }
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]], dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2]

export async function readScan(files,say){
  const src=await sources(files); if(!src.length) throw new ScanError('empty','No scan images were found in what you chose.')
  const sets=new Map(); let other=0
  for(let i=0;i<src.length;i++){
    if(i%25===0){ say(`Reading the scan, image ${i+1} of ${src.length}`); await pause() }
    const h=header(await src[i].head()); if(h?.other){other++;continue} if(!h)continue
    h.src=src[i]; if(!sets.has(h.key))sets.set(h.key,[]); sets.get(h.key).push(h)
  }
  if(!sets.size) throw new ScanError(other?'not-ct':'not-dicom',other?'These images are not a CT scan. ':'No CT images were found. Choose the DICOM folder from the hospital CD, or a zip of it.')
  let best=null
  for(const list of sets.values()){
    const o=list[0].ori, nrm=cross(o.slice(0,3),o.slice(3)); for(const h of list)h.t=dot(h.pos,nrm)
    list.sort((a,b)=>a.t-b.t); const u=list.filter((h,i)=>!i||h.t-list[i-1].t>.01)
    const span=u.at(-1).t-u[0].t, dz=span/Math.max(1,u.length-1)
    // the longest coverage wins; among equals the thinner slices
    const score=u.length<12?-1:span-Math.max(0,dz-1)*20; if(!best||score>best.score)best={score,u,dz,span}
  }
  if(best.score<0&&best.u.length<12) throw new ScanError('few-slices',`Only ${best.u.length} usable CT images were found. A 3D view needs a full series.`)
  const {u,dz}=best, h=u[0], n=u.length
  if(!NAMES[h.ts]) throw new ScanError('compressed '+h.ts,'This scan uses a compression this page cannot read yet. Export it again as uncompressed DICOM.')
  if(h.bits!==16) throw new ScanError('bits '+h.bits,'This scan uses a pixel format this page cannot read yet.')
  const gaps=u.slice(1).map((x,i)=>x.t-u[i].t).sort((a,b)=>a-b), mid=gaps[gaps.length>>1], uneven=gaps.at(-1)>mid*1.5
  if(uneven) throw new ScanError('missing-slices','Some images in the middle of this scan are missing, so a 3D view would be wrong. Choose the complete folder.')
  const f=Math.max(1,Math.ceil(Math.max(h.rows,h.cols)/300)), vx=h.sp[1]*f, vy=h.sp[0]*f
  const fz=Math.max(1,Math.round(Math.max(vx,.7)/dz),Math.ceil(n/420)), nx=h.cols/f|0, ny=h.rows/f|0, nz=n/fz|0
  const vol=new Int16Array(nx*ny*nz)
  // the flat views keep every pixel when the device has room for it; phones use the smaller copy
  let full=null; if((f>1||fz>1)&&h.rows*h.cols*n*2<=36e7&&!matchMedia('(pointer:coarse)').matches){ try{ full=new Int16Array(h.rows*h.cols*n) }catch{} }
  for(let k=0;k<nz;k++){
    if(k%8===0){ say(`Preparing the bones, ${Math.round(100*k/nz)}%`); await pause() }
    const acc=new Float32Array(nx*ny)
    for(let q=0;q<fz;q++){ const s=u[k*fz+q], p=await pixels(await s.src.all(),s)
      if(full){ const o=(k*fz+q)*h.rows*h.cols; for(let i=0;i<p.length;i++)full[o+i]=Math.max(-32768,Math.min(32767,p[i])) }
      for(let y=0;y<ny*f;y++){ const r=(y/f|0)*nx, a=y*h.cols; for(let x=0;x<nx*f;x++) acc[r+(x/f|0)]+=p[a+x] } }
    const w=1/(f*f*fz), o=k*nx*ny; for(let i=0;i<acc.length;i++) vol[o+i]=Math.max(-1024,Math.min(3071,acc[i]*w))
  }
  // voxel index -> patient millimetres (+x patient left, +y back, +z head); a tilted scanner is handled by the real slice step
  const X=h.ori.slice(0,3).map(a=>a*vx), Y=h.ori.slice(3).map(a=>a*vy), Z=u.at(-1).pos.map((p,i)=>(p-h.pos[i])/(n-1)*fz)
  const small={vol,nx,ny,nz,X,Y,Z}, nf=nz*fz
  const flat=full?{vol:full,nx:h.cols,ny:h.rows,nz:nf,X:X.map(a=>a/f),Y:Y.map(a=>a/f),Z:Z.map(a=>a/fz),f,fz}:{...small,f:1,fz:1}
  return {...small,flat,info:{slices:n,series:sets.size,slice_mm:+dz.toFixed(2),pixel_mm:+h.sp[0].toFixed(3),model_mm:[vx,vy,dz*fz].map(a=>+a.toFixed(2)),matrix:`${h.cols}x${h.rows}`,compressed:!/^raw/.test(NAMES[h.ts])}}
}

const THIN=1.2
// Surface nets: one vertex per cell the bone surface crosses
export async function surface(s,iso,say){
  const {vol,nx,ny,nz}=s; let P=new Float32Array(3<<18), I=new Uint32Array(6<<18), np=0, ni=0
  let prev=new Int32Array(nx*ny).fill(-1), cur=new Int32Array(nx*ny).fill(-1)
  const C=[0,1,nx,nx+1,nx*ny,nx*ny+1,nx*ny+nx,nx*ny+nx+1], v=new Float32Array(8), E=[0,1,2,3,4,5,6,7,0,2,1,3,4,6,5,7,0,4,1,5,2,6,3,7]
  for(let k=0;k<nz-1;k++){
    if(k%24===0){ say(`Building the 3D bones, ${Math.round(100*k/nz)}%`); await pause() }
    cur.fill(-1)
    for(let j=0;j<ny-1;j++) for(let i=0;i<nx-1;i++){
      const b=i+nx*(j+ny*k); let m=0; for(let c=0;c<8;c++){ const q=vol[b+C[c]]; v[c]=q; if(q>=iso)m|=1<<c }
      if(m===0||m===255)continue
      let x=0,y=0,z=0,n=0
      for(let e=0;e<24;e+=2){ const a=E[e],c=E[e+1]; if((m>>a&1)===(m>>c&1))continue; const t=(iso-v[a])/(v[c]-v[a])
        x+=(a&1)+t*((c&1)-(a&1)); y+=(a>>1&1)+t*((c>>1&1)-(a>>1&1)); z+=(a>>2)+t*((c>>2)-(a>>2)); n++ }
      if(np*3+3>P.length){const g=new Float32Array(P.length*2);g.set(P);P=g}
      P[np*3]=i+x/n;P[np*3+1]=j+y/n;P[np*3+2]=k+z/n; const id=cur[i+nx*j]=np++
      if(ni+18>I.length){const g=new Uint32Array(I.length*2);g.set(I);I=g}
      const quad=(a,b,c,flip)=>{ if(a<0||b<0||c<0)return; if(flip){I[ni++]=id;I[ni++]=b;I[ni++]=a;I[ni++]=id;I[ni++]=c;I[ni++]=b}else{I[ni++]=id;I[ni++]=a;I[ni++]=b;I[ni++]=id;I[ni++]=b;I[ni++]=c} }
      const in0=m&1
      if(j&&k&&in0!==(m>>1&1)) quad(cur[i+nx*(j-1)],prev[i+nx*(j-1)],prev[i+nx*j],in0)
      if(i&&k&&in0!==(m>>2&1)) quad(prev[i+nx*j],prev[i-1+nx*j],cur[i-1+nx*j],in0)
      if(i&&j&&in0!==(m>>4&1)) quad(cur[i-1+nx*j],cur[i-1+nx*(j-1)],cur[i+nx*(j-1)],in0)
    }
    [prev,cur]=[cur,prev]
  }
  if(!ni) throw new ScanError('no-bone','No bone was found at this level. Move the slider to a lower value.')
  say('Cleaning up small specks'); await pause()
  const root=new Int32Array(np).map((_,i)=>i), find=a=>{ while(root[a]!==a)a=root[a]=root[root[a]]; return a }
  for(let t=0;t<ni;t+=3){ const a=find(I[t]); root[find(I[t+1])]=a; root[find(I[t+2])]=a }
  const count=new Uint32Array(np); for(let t=0;t<ni;t+=3)count[find(I[t])]++
  let top=0; for(const c of count)if(c>top)top=c
  // thickness of each piece in mm (volume / surface x 2): the scanner table and its padding are thin sheets
  const V=new Float64Array(np), A=new Float64Array(np), mm=(a,d)=>s.X[d]*P[a*3]+s.Y[d]*P[a*3+1]+s.Z[d]*P[a*3+2]
  for(let t=0;t<ni;t+=3){ const p=[0,1,2].map(e=>[mm(I[t+e],0),mm(I[t+e],1),mm(I[t+e],2)]), u=p[1].map((x,d)=>x-p[0][d]), w=p[2].map((x,d)=>x-p[0][d]), c=cross(u,w), r=find(I[t]); A[r]+=Math.hypot(...c)/2; V[r]+=dot(p[0],c)/6 }
  const thin=a=>2*Math.abs(V[a])/A[a]<THIN
  const min=Math.max(300,top*.002), map=new Int32Array(np).fill(-1); let q=0,w=0
  for(let t=0;t<ni;t+=3){ const r0=find(I[t]); if(count[r0]<min||thin(r0))continue; for(let e=0;e<3;e++){ const a=I[t+e]; if(map[a]<0)map[a]=q++; I[w++]=map[a] } }
  let pos=new Float32Array(q*3); for(let a=0;a<np;a++)if(map[a]>=0){pos[map[a]*3]=P[a*3];pos[map[a]*3+1]=P[a*3+1];pos[map[a]*3+2]=P[a*3+2]}
  const idx=I.slice(0,w), deg=new Uint16Array(q); for(const a of idx)deg[a]+=2
  for(const l of [.5,-.53,.5,-.53]){ const S=new Float32Array(q*3)
    for(let t=0;t<w;t+=3)for(let e=0;e<3;e++){ const a=idx[t+e]*3,b=idx[t+(e+1)%3]*3,c=idx[t+(e+2)%3]*3; for(let d=0;d<3;d++)S[a+d]+=pos[b+d]+pos[c+d] }
    for(let a=0;a<q;a++)for(let d=0;d<3;d++)pos[a*3+d]+=l*(S[a*3+d]/deg[a]-pos[a*3+d]) }
  // to the viewer's frame, in metres, centred
  const {X,Y,Z}=s, c=[(nx-1)/2,(ny-1)/2,(nz-1)/2], out=new Float32Array(q*3)
  for(let a=0;a<q;a++){ const i=pos[a*3]-c[0],j=pos[a*3+1]-c[1],k=pos[a*3+2]-c[2], L=X.map((x,d)=>(x*i+Y[d]*j+Z[d]*k)/1000); out[a*3]=L[0];out[a*3+1]=L[2];out[a*3+2]=-L[1] }
  if(dot(cross(X,Y),Z)<0) for(let t=0;t<w;t+=3){ const a=idx[t+1]; idx[t+1]=idx[t+2]; idx[t+2]=a }
  return {pos:out,idx}
}
