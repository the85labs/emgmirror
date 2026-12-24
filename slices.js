// The three flat views of a CT: across, from the front, from the side. All of them follow one point.
import {hands} from './marks.js'
export const PRESETS={Bone:[500,2000],'Soft tissue':[40,400],Lung:[-600,1500],Brain:[40,80]}
export function slices(canvases,{onMove,mode,big}){
  let f=null,at=[0,0,0],c=500,w=2000,map=null
  const len=v=>Math.hypot(...v), V=()=>[f.X,f.Y,f.Z]
  const KIND={ax:[0,1,1,1,['R','L','A','P']],cor:[0,1,2,-1,['R','L','H','F']],sag:[1,1,2,-1,['A','P','H','F']]}
  const views={}
  for(const name of Object.keys(KIND)){
    const cv=canvases[name],x=cv.getContext('2d'),off=document.createElement('canvas'),ox=off.getContext('2d'); let img=null,z=1,px=0,py=0,q=false,pl=null
    const v=views[name]={name,off,
      open(){ const [a,s,b,t,l]=KIND[name],A=map[a],B=map[b]; pl={u:A.d,us:A.s*s,v:B.d,vs:B.s*t,w:3-A.d-B.d,l}; const n=[f.nx,f.ny,f.nz]; pl.W=n[pl.u];pl.H=n[pl.v];pl.D=n[pl.w];pl.pu=len(V()[pl.u]);pl.pv=len(V()[pl.v]); off.width=pl.W;off.height=pl.H;img=ox.createImageData(pl.W,pl.H);z=1;px=py=0 },
      get plane(){ return pl },
      fill(){ if(!f)return; const n=[1,f.nx,f.nx*f.ny],su=n[pl.u]*pl.us,sv=n[pl.v]*pl.vs,o=new Uint32Array(img.data.buffer),lo=c-w/2,k=255/w,vol=f.vol; const o0=Math.round(at[pl.w])*n[pl.w]+(pl.us<0?(pl.W-1)*n[pl.u]:0)+(pl.vs<0?(pl.H-1)*n[pl.v]:0)
        for(let j=0,i=0;j<pl.H;j++){ let g=o0+j*sv; for(let e=0;e<pl.W;e++,g+=su){ let y=(vol[g]-lo)*k; y=y<0?0:y>255?255:y|0; o[i++]=0xff000000|y<<16|y<<8|y } }
        ox.putImageData(img,0,0); v.draw() },
      draw(){ if(!q){ q=true; requestAnimationFrame(()=>{ q=false; paint() }) } },
      k(){ return Math.min(cv.clientWidth/(pl.W*pl.pu),cv.clientHeight/(pl.H*pl.pv))*.94*z },
      to(p){ const k=v.k(),a=pl.us>0?p[pl.u]+.5:pl.W-p[pl.u]-.5,b=pl.vs>0?p[pl.v]+.5:pl.H-p[pl.v]-.5; return [cv.clientWidth/2+px+(a-pl.W/2)*pl.pu*k,cv.clientHeight/2+py+(b-pl.H/2)*pl.pv*k,true] },
      from(X,Y,strict){ const k=v.k(); let a=(X-cv.clientWidth/2-px)/k/pl.pu+pl.W/2,b=(Y-cv.clientHeight/2-py)/k/pl.pv+pl.H/2; if(strict&&(a<0||b<0||a>pl.W||b>pl.H))return null; a=Math.max(0,Math.min(pl.W,a));b=Math.max(0,Math.min(pl.H,b)); const p=[...at]; p[pl.w]=Math.round(at[pl.w]); p[pl.u]=pl.us>0?a-.5:pl.W-a-.5; p[pl.v]=pl.vs>0?b-.5:pl.H-b-.5; return p },
      step(n){ const p=[...at]; p[pl.w]+=n*(name==='ax'?-map[2].s:map[KIND[name][0]?0:1].s); go(p) },
      key:()=>Math.round(at[pl.w]),
      zoom(m,X,Y,dx=0,dy=0){ const n=Math.max(.7,Math.min(16,z*m)),r=n/z,cx=X-cv.clientWidth/2,cy=Y-cv.clientHeight/2; px=cx-(cx-px)*r+dx;py=cy-(cy-py)*r+dy;z=n;v.draw() },
      whole(){ z=1;px=py=0;v.draw() },
      painted:()=>{} }
    function paint(){ const r=Math.min(2,devicePixelRatio||1),W=cv.clientWidth,H=cv.clientHeight; if(!W||!f)return; if(cv.width!==Math.round(W*r)||cv.height!==Math.round(H*r)){cv.width=Math.round(W*r);cv.height=Math.round(H*r)}
      x.setTransform(r,0,0,r,0,0); x.fillStyle='#000';x.fillRect(0,0,W,H); const k=v.k(),w0=pl.W*pl.pu*k,h0=pl.H*pl.pv*k,X=W/2+px-w0/2,Y=H/2+py-h0/2; x.imageSmoothingEnabled=k*pl.pu<6; x.imageSmoothingQuality='high'; x.drawImage(off,X,Y,w0,h0)
      const [a,b]=v.to(at); x.strokeStyle='#9cc2ff'; x.globalAlpha=.75; x.lineWidth=1; x.beginPath(); for(const [p,s,t,u] of [[0,b,a-16,b],[a+16,b,W,b],[a,0,a,b-16],[a,b+16,a,H]]){x.moveTo(p,s);x.lineTo(t,u)} x.stroke(); x.globalAlpha=1
      const g=window.Z||1; x.font=`600 ${13*g}px Saira,system-ui,sans-serif`;x.fillStyle='#c9d7ee';x.textBaseline='middle';x.shadowColor='#000';x.shadowBlur=4; const L=pl.l; x.textAlign='left';x.fillText(L[0],9*g,H/2);x.textAlign='right';x.fillText(L[1],W-9*g,H/2);x.textAlign='center';x.fillText(L[2],W/2,14*g);x.fillText(L[3],W/2,H-14*g);x.shadowBlur=0; v.painted() }
    const jump=(X,Y)=>{ if(mode()==='move'){ const p=v.from(X,Y); go(p) } }
    hands(cv,{start:(X,Y,b)=>{ if(b===0)jump(X,Y) },drag(dx,dy,X,Y,b){ if(b===1)v.zoom(1,X,Y,dx,dy); else if(b===2||mode()==='tone')tone(dx,dy); else jump(X,Y) },wheel(n){ if(n)v.step(n) },pinch:(m,X,Y,dx,dy)=>v.zoom(m,X,Y,dx,dy)})
    cv.addEventListener('dblclick',()=>big(name)); new ResizeObserver(()=>f&&v.draw()).observe(cv)
  }
  const all=()=>{ for(const v of Object.values(views))v.fill() }
  function go(p){ const n=[f.nx,f.ny,f.nz],o=at; at=p.map((x,i)=>Math.max(0,Math.min(n[i]-1,x))); for(const v of Object.values(views))Math.round(o[v.plane.w])!==Math.round(at[v.plane.w])?v.fill():v.draw(); onMove() }
  function tone(dx,dy){ w=Math.max(1,Math.min(5000,w*Math.exp(dx*.005))); c=Math.max(-1200,Math.min(3500,c+dy*w/400)); all(); onMove() }
  return {views,tone,go,
    open(s){ f=s; const D=V().map(v=>v.map(x=>x/len(v))),used=new Set(); map=[]; const l=[]; for(let a=0;a<3;a++)for(let d=0;d<3;d++)l.push([Math.abs(D[d][a]),a,d]); l.sort((p,q)=>q[0]-p[0]); for(const [,a,d] of l)if(!map[a]&&!used.has(d)){ map[a]={d,s:D[d][a]<0?-1:1}; used.add(d) }
      at=[f.nx/2|0,f.ny/2|0,f.nz/2|0]; [c,w]=PRESETS.Bone; for(const v of Object.values(views))v.open(); all(); onMove() },
    close(){ f=null }, preset(n){ [c,w]=PRESETS[n]; all(); onMove() },
    mm(a,b){ const d=[0,1,2].map(i=>b[i]-a[i]),v=V(); return [0,1,2].map(i=>d[0]*v[0][i]+d[1]*v[1][i]+d[2]*v[2][i]) },
    get at(){ return at }, get c(){ return c }, get w(){ return w }, hu(){ const p=at.map(Math.round); return f.vol[p[0]+f.nx*(p[1]+f.ny*p[2])] } }
}
