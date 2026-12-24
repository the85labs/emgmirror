// One set of marks for every view: lengths, angles, notes and drawings.
// Whatever is on screen can be grabbed again: an end moves alone, a line moves whole, and the finger may land beside it.
export function marker({onTool,onChange,hint}){
  let items=[],sel=null,tool='move',cur=null,placing=false,drag=null,tap=null,past=[],next=[],id=0
  const panes=new Map(), fingers=new Set()
  const snap=()=>JSON.stringify(items), keep=s=>{ past.push(s); if(past.length>60)past.shift(); next=[] }
  const load=s=>{ items=JSON.parse(s); sel=null; cur=null; placing=false; all() }
  const get=()=>items.find(i=>i.id===sel)
  const all=()=>{ for(const p of panes.values())p.paint(); onChange({undo:past.length>0||!!cur,redo:next.length>0,n:items.length}) }
  const seg=(x,y,a,b)=>{ const dx=b[0]-a[0],dy=b[1]-a[1],l=dx*dx+dy*dy,t=l?Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/l)):0; return Math.hypot(x-a[0]-t*dx,y-a[1]-t*dy) }

  // the small editor that opens beside whatever is chosen
  const box=document.createElement('form'), inp=document.createElement('input'), bin=document.createElement('button')
  box.className='edit'; box.hidden=true; inp.type='text'; inp.maxLength=80; inp.setAttribute('aria-label','Name or note'); inp.autocomplete='off'
  bin.type='button'; bin.textContent='Delete'; box.append(inp,bin)
  let before=null
  inp.onfocus=()=>{ before=snap() }; inp.oninput=()=>{ const i=get(); if(i){ i.text=inp.value; if(before){keep(before);before=null} all() } }
  box.onsubmit=e=>{ e.preventDefault(); choose(null) }; bin.onclick=()=>remove()
  function choose(i,focus){ sel=i; const it=get(); if(it){ inp.value=it.text; inp.placeholder=it.t==='note'?'Write a note':'Add a name'; panes.get(it.p).host.append(box) } else box.hidden=true; all(); if(it&&focus)inp.focus({preventScroll:true}) }
  function remove(){ if(!get())return; keep(snap()); items=items.filter(i=>i.id!==sel); choose(null) }
  function cancel(){ cur=null; placing=false; hint(''); all() }
  function add(t,p,pts,k){ keep(snap()); const i={id:++id+Date.now()%1e6*1e3,p,k,t,pts,text:''}; items.push(i); hint(''); choose(t==='draw'?null:i.id,t==='note'); return i }

  function pane(name,host,api){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'); svg.setAttribute('class','ink'); svg.setAttribute('aria-hidden','true'); host.append(svg)
    const labs=new Map()
    const mine=()=>{ const l=items.filter(i=>i.p===name&&api.on(i.k)); if(cur?.p===name&&api.on(cur.k))l.push(cur); return l }
    const words=i=>{ const m=i.t==='line'?api.len(...i.pts):i.t==='angle'&&i.pts.length===4?api.ang(...i.pts):''; return [m,i.text].filter(Boolean).join('  ')||(i.t==='note'?'Note':'') }
    function hit(x,y,r){
      const l=mine().filter(i=>i!==cur).sort((a,b)=>(b.id===sel)-(a.id===sel)); let best=null,d=r
      for(const i of l)if(i.t!=='draw')i.pts.forEach((p,n)=>{ const s=api.to(p),q=Math.hypot(s[0]-x,s[1]-y)-(i.id===sel?5:0); if(s[2]&&q<d){d=q;best={i,n}} })
      if(best)return best
      for(const i of l){ const e=labs.get(i.id); if(e&&e.at&&x>e.at[0]-4&&x<e.at[0]+e.at[2]+4&&y>e.at[1]-4&&y<e.at[1]+e.at[3]+4)return {i,n:i.t==='note'?0:-1} }
      d=r*.75; for(const i of l){ const s=i.pts.map(api.to),st=i.t==='draw'?1:2; for(let n=0;n+1<s.length;n+=st){ const q=seg(x,y,s[n],s[n+1]); if(s[n][2]&&q<d){d=q;best={i,n:-1}} } }
      return best }
    function paint(){
      const w=host.clientWidth,h=host.clientHeight,seen=new Set(); let o=''
      if(w)for(const i of mine()){
        const s=i.pts.map(api.to),on=i.id===sel||i===cur,c=on?' class="on"':''
        if(i.t==='draw'){ let d='',up=true; for(const q of s){ if(!q[2]){up=true;continue} d+=(up?'M':'L')+q[0].toFixed(1)+' '+q[1].toFixed(1); up=false } o+=`<path d="${d}"${c}/>`; if(i.id!==sel)continue }
        else for(let n=0;n+1<s.length;n+=2)o+=`<g${c}${s[n][2]&&s[n+1][2]?'':' opacity=".3"'}><path class="under" d="M${s[n][0]} ${s[n][1]}L${s[n+1][0]} ${s[n+1][1]}"/><path d="M${s[n][0]} ${s[n][1]}L${s[n+1][0]} ${s[n+1][1]}"/></g>`
        if(i.t!=='draw')for(const q of s)o+=`<g${c}${q[2]?'':' opacity=".3"'}><circle cx="${q[0]}" cy="${q[1]}" r="${(on?10:6)*(window.Z||1)}"/><circle class="dot" cx="${q[0]}" cy="${q[1]}" r="${1.8*(window.Z||1)}"/></g>`
        const t=words(i); let e=labs.get(i.id??'cur'); if(!e){ e=document.createElement('span'); e.className='lab'; host.append(e); labs.set(i.id??'cur',e) } seen.add(i.id??'cur')
        if(e.textContent!==t)e.textContent=t; e.hidden=!t; e.classList.toggle('on',on)
        const a=s.reduce((m,q)=>q[0]>m[0]?q:m),W=e.offsetWidth,H=e.offsetHeight; let X=a[0]+18*(window.Z||1),Y=a[1]-H/2; if(X+W>w-8)X=Math.max(8,a[0]-W-18*(window.Z||1)); Y=Math.max(8,Math.min(h-H-8,Y))
        e.style.transform=`translate(${X}px,${Y}px)`; e.style.opacity=s.some(q=>q[2])?1:.25; e.at=t?[X,Y,W,H]:null
        if(i.id===sel){ box.hidden=!!drag?.moved; const bw=box.offsetWidth||230,bh=box.offsetHeight||48; let by=Y+(t?H:0)+8; if(by+bh>h-8)by=Y-bh-8; box.style.transform=`translate(${Math.max(8,Math.min(w-bw-8,X))}px,${Math.max(8,by)}px)` }
      }
      svg.innerHTML=o; for(const [k,e] of labs)if(!seen.has(k)){e.remove();labs.delete(k)}
      if(sel!=null&&get()?.p===name&&!seen.has(sel))box.hidden=true }
    const at=e=>{ const b=host.getBoundingClientRect(); return [e.clientX-b.left,e.clientY-b.top] }
    host.addEventListener('pointerdown',e=>{
      if(e.target.closest('button,input,form,.tag'))return
      fingers.add(e.pointerId); if(fingers.size>1){ if(drag){ items=JSON.parse(drag.was); drag=null; all() } tap=null; if(cur&&!placing&&cur.pts.length<3)cancel(); return }
      if(e.button)return
      const [x,y]=at(e), stop=()=>{ e.stopPropagation(); if(document.activeElement===inp)inp.blur() }
      if(!cur){ const h=tool==='draw'?null:hit(x,y,(e.pointerType==='touch'?28:15)*(window.Z||1)); if(h&&(h.n>=0||!api.tools.includes(tool)||h.i.id===sel)){ stop(); choose(h.i.id); drag={name,i:h.i.id,n:h.n,x,y,was:snap(),from:h.i.pts.map(api.to),moved:false}; return } }
      const can=tool!=='move'&&api.tools.includes(tool)
      if(sel!=null)choose(null)
      if(!can)return
      if(api.taps&&tool!=='draw'){ tap={name,x,y}; return }
      const p=api.from(x,y); if(!p)return
      stop()
      if(tool==='note'){ tap={name,x,y}; return }
      if(tool==='draw'){ cur={p:name,k:api.key(),t:'draw',pts:[p],text:''}; drag={name,make:true,x,y}; return }
      if(cur&&cur.p!==name)cancel()
      if(placing)cur.pts[cur.pts.length-1]=p; else if(cur)cur.pts.push(p,p); else cur={p:name,k:api.key(),t:tool,pts:[p,p],text:''}
      drag={name,make:true,x,y}; all()
    },true)
    const me={name,host,api,paint,at}; panes.set(name,me); return me
  }
  let last=null,wait=false
  addEventListener('pointermove',e=>{ if(!drag&&!(placing&&cur)&&!tap)return; last=e; if(!wait){ wait=true; requestAnimationFrame(()=>{ wait=false; if(last)move(last) }) } })
  function move(e){
    const P=panes.get(drag?.name??cur?.p); if(!P)return; const [x,y]=P.at(e)
    if(drag?.make||(!drag&&placing&&cur&&!P.api.taps)){ const p=P.api.from(x,y); if(!p||!cur)return
      if(cur.t==='draw'){ const a=P.api.to(cur.pts.at(-1)); if(Math.hypot(a[0]-x,a[1]-y)>2.5)cur.pts.push(p) } else cur.pts[cur.pts.length-1]=p
      P.paint(); return }
    if(!drag)return
    const dx=x-drag.x,dy=y-drag.y,i=items.find(q=>q.id===drag.i); if(!i||(!drag.moved&&Math.hypot(dx,dy)<4))return
    if(drag.n<0&&(P.api.taps||i.t==='draw'))return
    if(!drag.moved){ drag.moved=true; keep(drag.was) }
    if(drag.n>=0){ const p=P.api.from(drag.from[drag.n][0]+dx,drag.from[drag.n][1]+dy); if(p)i.pts[drag.n]=p }
    else{ const l=drag.from.map(q=>P.api.from(q[0]+dx,q[1]+dy,true)); if(l.every(Boolean))i.pts=l }
    P.paint() }
  function up(e){
    fingers.delete(e.pointerId); if(last&&drag)move(last); last=null
    const d=drag,t=tap; drag=null; tap=null
    if(e.type==='pointercancel'){ if(d?.make)cancel(); return all() }
    if(t){ const P=panes.get(t.name),[x,y]=P.at(e); if(Math.hypot(x-t.x,y-t.y)>7*(window.Z||1))return; const p=P.api.from(t.x,t.y); if(!p)return
      if(tool==='note'){ add('note',t.name,[p],P.api.key()); onTool('move'); return }
      if(cur&&cur.p===t.name){ add(cur.t,cur.p,[cur.pts[0],p],cur.k); cur=null; placing=false; all() } else{ cur={p:t.name,k:P.api.key(),t:'line',pts:[p],text:''}; placing=true; hint('Now tap the other end.'); all() }
      return }
    if(d?.make&&cur){ const P=panes.get(cur.p)
      if(cur.t==='draw'){ const c=cur; cur=null; if(c.pts.length>1)add('draw',c.p,c.pts,c.k); all(); return }
      const [a,b]=cur.pts.slice(-2).map(P.api.to)
      if(Math.hypot(a[0]-b[0],a[1]-b[1])<8*(window.Z||1)){ placing=true; hint('Now tap the other end.'); all(); return }
      placing=false
      if(cur.t==='angle'&&cur.pts.length<4){ hint('Now draw the second line of the angle.'); all(); return }
      const c=cur; cur=null; add(c.t,c.p,c.pts,c.k); all(); return }
    if(d)all() }
  addEventListener('pointerup',up); addEventListener('pointercancel',up)
  const undo=()=>{ if(cur)return cancel(); if(past.length){ next.push(snap()); const s=past.pop(); load(s); box.hidden=true } }, redo=()=>{ if(next.length){ past.push(snap()); load(next.pop()); box.hidden=true } }
  addEventListener('keydown',e=>{ const typing=/^(INPUT|TEXTAREA)$/.test(e.target.tagName)&&e.target.type!=='range'
    if(e.key==='Escape'){ if(cur)cancel(); else choose(null); if(typing)e.target.blur(); return }
    if(typing)return
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){ e.preventDefault(); e.shiftKey?redo():undo() } else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='y'){ e.preventDefault(); redo() }
    else if((e.key==='Delete'||e.key==='Backspace')&&sel!=null){ e.preventDefault(); remove() } })
  return {pane,undo,redo,clear(){ items=[];past=[];next=[];cur=null;placing=false;choose(null) },tool(t){ tool=t; if(cur)cancel() },off(){ choose(null) },get items(){ return items } }
}
// Dragging, scrolling and pinching on a flat picture
export function hands(cv,{drag,wheel,pinch,start}){
  const p=new Map(); let btn=0
  const xy=e=>{ const b=cv.getBoundingClientRect(); return [e.clientX-b.left,e.clientY-b.top] }
  cv.addEventListener('contextmenu',e=>e.preventDefault())
  cv.addEventListener('pointerdown',e=>{ cv.setPointerCapture(e.pointerId); btn=e.shiftKey?1:e.button; p.set(e.pointerId,xy(e)); if(p.size===1)start?.(...xy(e),btn) })
  cv.addEventListener('pointermove',e=>{ const o=p.get(e.pointerId); if(!o)return; const n=xy(e)
    if(p.size===2){ const b=p.get([...p.keys()].find(i=>i!==e.pointerId)),d0=Math.hypot(o[0]-b[0],o[1]-b[1]),d1=Math.hypot(n[0]-b[0],n[1]-b[1]); pinch(d0>5?d1/d0:1,(n[0]+b[0])/2,(n[1]+b[1])/2,(n[0]-o[0])/2,(n[1]-o[1])/2) }
    else if(p.size===1)drag(n[0]-o[0],n[1]-o[1],n[0],n[1],btn)
    p.set(e.pointerId,n) })
  for(const t of ['pointerup','pointercancel'])cv.addEventListener(t,e=>p.delete(e.pointerId))
  let sum=0; cv.addEventListener('wheel',e=>{ e.preventDefault(); if(e.ctrlKey||e.metaKey){ pinch(Math.exp(-e.deltaY*.008),...xy(e),0,0); return } sum+=e.deltaMode?e.deltaY*30:e.deltaY; const n=Math.trunc(sum/40); wheel(n,e.deltaY,...xy(e)); sum-=n*40 },{passive:false})
}
