import * as T from 'three'
import {readScan,surface} from './scan.js'
import {readImages,viewer} from './images.js'
import {marker} from './marks.js'
import {slices,PRESETS} from './slices.js'
import {OrbitControls} from 'three/addons/controls/OrbitControls.js'
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js'
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js'
const $=i=>document.getElementById(i), body=document.body, host=$('p3'), calm=matchMedia('(prefers-reduced-motion:reduce)'), isPhone=()=>document.documentElement.classList.contains('phone')
const el=(t,o,...k)=>{ const e=Object.assign(document.createElement(t),o); e.append(...k); return e }
const hand='carpal|phalange_hand|hamate|capitate|lunate|pisiform|scaphoid|trapezi|trapezoid|triquetrum', foot='metatarsal|phalange_foot|calcaneus|cuboid|cuneiform|navicular|talus'
// which bones each part shows, and which of them the camera frames
const PARTS={'Whole body':['.','.',1],Spine:['vertebra|sacrum','vertebra|sacrum',1],Shoulder:['clavicle|scapula|humerus','scapula|clavicle',1.05],Elbow:['humerus|radius|ulna','ulna',1.1],Hip:['hip_|sacrum|femur','hip_',1.25],Knee:['femur|tibia|fibula|patella','patella',3.4],Hand:[hand+'|radius|ulna',hand,1.05],Foot:[foot+'|tibia|fibula',foot,1.05]}
const PLAIN={femur:'Thigh bone',tibia:'Shin bone',fibula:'Calf bone',patella:'Kneecap',hip:'Hip bone',sacrum:'Base of the spine',clavicle:'Collarbone',scapula:'Shoulder blade',humerus:'Upper arm bone',radius:'Forearm bone, thumb side',ulna:'Forearm bone, little finger side',sternum:'Breastbone',hyoid:'Throat bone',calcaneus:'Heel bone',talus:'Ankle bone',skull_mandible:'Lower jaw',skull_cranial_maxilla:'Skull and upper jaw'}
const FACES={A:['Front',0,0,1],P:['Back',0,0,-1],R:['Right side',-1,0,0],L:['Left side',1,0,0]}
let mode='bones',scan=null,part='Whole body',side='Right',tool='move',picked=null
const bones=new Map(), facts={}, secs=t=>(t/1000).toFixed(1)+' s'

let detail=null,isDetailed=false; const detailed=new Promise(k=>detail=k)

// ---- the 3D view
const gl=new T.WebGLRenderer({antialias:true,powerPreference:'high-performance'}), cv=gl.domElement
gl.setPixelRatio(Math.min(devicePixelRatio,2)); host.prepend(cv)
cv.addEventListener('webglcontextlost',e=>{e.preventDefault();$('wait').hidden=false;$('wait').textContent='The device paused the 3D view. Restoring it.'})
cv.addEventListener('webglcontextrestored',()=>{$('wait').hidden=true;draw()})
const scene=new T.Scene(); scene.background=new T.Color('#000')
const cam=new T.PerspectiveCamera(28,1,.01,20), ctl=new OrbitControls(cam,cv); ctl.enableDamping=!calm.matches; ctl.dampingFactor=.09; ctl.rotateSpeed=.85
scene.add(new T.HemisphereLight('#dfeaff','#0a1322',1.05)); const lamp=new T.DirectionalLight('#fff3e0',2.5); lamp.position.set(-.8,1,.7); cam.add(lamp); scene.add(cam)
// bone lit like bone, edged with film blue. "ghost" turns it to glass, "sweep" is the line that draws it in.
const sweep={value:99}
function bone(id){ const u={ghost:{value:0},glow:{value:0},sweep}, m=new T.MeshStandardMaterial({color:id.startsWith('costal')?'#9fb0c4':'#e9dfcb',roughness:.58,transparent:true}); m.userData=u
  m.onBeforeCompile=s=>{ Object.assign(s.uniforms,u)
    s.vertexShader=s.vertexShader.replace('#include <common>','#include <common>\nvarying float vY;').replace('#include <begin_vertex>','#include <begin_vertex>\nvY=(modelMatrix*vec4(position,1.)).y;')
    s.fragmentShader=s.fragmentShader.replace('#include <common>','#include <common>\nvarying float vY;uniform float ghost,glow,sweep;').replace('#include <opaque_fragment>',`if(vY>sweep)discard;
float rim=pow(1.-abs(dot(normal,normalize(vViewPosition))),2.4);vec3 film=vec3(.36,.6,1.);
outgoingLight=mix(outgoingLight,film*rim,ghost)+film*rim*(.5+glow*.75)*(1.-ghost)+film*glow*.05+vec3(.6,.82,1.)*smoothstep(.02,0.,sweep-vY)*2.;diffuseColor.a=mix(1.,rim*.42,ghost);
#include <opaque_fragment>`) }
  m.customProgramCacheKey=()=>'bone'; return m }
let queued=false,last=0,slow=0,go=null,tagAt=null
function draw(){ if(!queued){queued=true;requestAnimationFrame(render)} }
const near=(a,b,k)=>Math.abs(b-a)<.004?b:a+(b-a)*k
function render(now){
  queued=false; const dt=Math.min(60,now-last||16); last=now; let more=false
  if(mode==='pics')return
  if(go){ const k=Math.min(1,(now-go.t0)/go.ms),e=k<.5?4*k*k*k:1-(-2*k+2)**3/2; go.at(e); if(k===1)go=null; more=true }
  if(ctl.enableDamping&&!go&&ctl.update())more=true
  if(sweep.value<90){ sweep.value+=dt*sweep.v; if(sweep.value>sweep.to)sweep.value=99; more=true }
  const f=calm.matches?1:1-Math.exp(-dt/110)
  for(const b of bones.values()){ const u=b.mat.userData; for(const n of ['ghost','glow']){ const v=near(u[n].value,b[n],f); if(v!==b[n])more=true; u[n].value=v }
    const g=u.ghost.value; b.mat.depthWrite=g<.5; b.mat.transparent=g>0; const full=b.full; if(b.full)b.full.visible=!!full&&!b.off; b.first.visible=!full&&!b.off }
  gl.render(scene,cam); overlay()
  // a device that cannot keep up draws fewer pixels while things move, and sharpens when they stop; the shape never changes
  slow=more&&dt>40?slow+1:more?Math.max(0,slow-1):0; const want=slow>5?1:Math.min(devicePixelRatio,2); if((slow>5||!more)&&gl.getPixelRatio()!==want){ gl.setPixelRatio(want); more||draw() }
  if(more)draw() }
const v=new T.Vector3()
function to3(p){ v.set(p[0],p[1],p[2]).project(cam); const x=(v.x+1)/2*host.clientWidth,y=(1-v.y)/2*host.clientHeight; const f=p[3]*(cam.position.x-p[0])+p[4]*(cam.position.y-p[1])+p[5]*(cam.position.z-p[2])>0; return [x,y,f] }
function overlay(){ P3.paint(); const s=v.set(1,0,0).applyQuaternion(cam.quaternion).x; $('er').textContent=s>.5?'L':s<-.5?'R':''; $('el').textContent=s>.5?'R':s<-.5?'L':''
  if(tagAt){ const q=to3(tagAt),w=$('tag').offsetWidth; $('tag').style.transform=`translate(${Math.min(q[0],host.clientWidth-w-(isPhone()?64:74)*Z)}px,${q[1]-12}px)` } }
function size(){ const w=host.clientWidth,h=host.clientHeight; if(!w||!h)return; gl.setSize(w,h,false); cam.aspect=w/h; cam.updateProjectionMatrix(); draw() }
let ready=false; new ResizeObserver(()=>{ size(); if(ready&&!go&&mode!=='pics')fly(null,0) }).observe(host)
ctl.addEventListener('change',draw); ctl.addEventListener('start',()=>{ go=null; moved=true })
let moved=false
const twin=id=>/_(left|right)$/.test(id), here=id=>part==='Whole body'||part==='Spine'||!twin(id)||id.endsWith(side.toLowerCase())
function states(){ if(!isDetailed&&mode==='bones'){ for(const b of bones.values()){ b.ghost=1;b.glow=0;b.on=true;b.mat.userData.ghost.value=1 } return draw() } const re=new RegExp(PARTS[part][0]); for(const [id,b] of bones){ const on=mode==='scan'||re.test(id)&&here(id); b.ghost=picked?(id===picked?0:1):on?0:1; b.glow=id===picked?1:0; b.on=on } draw() }
// the elbow: the top 6 cm of the ulna and the same length of upper arm above it
function elbow(b){ if(b.elbow)return b.elbow; const p=b.first.geometry.attributes.position,q=new T.Vector3(),top=b.box.max.y; b.elbow=new T.Box3(); for(let i=0;i<p.count;i++){ q.fromBufferAttribute(p,i).applyMatrix4(b.first.matrixWorld); if(q.y>top-.06)b.elbow.expandByPoint(q) } b.elbow.max.y=top+.05; b.elbow.expandByVector(new T.Vector3(.015,0,0)); return b.elbow }
// close-ups wait for the detailed bones, so nobody watches a rough one change shape
let turn=0
function fly(dir,ms=850){ const n=++turn; if(!isDetailed&&ms&&mode==='bones'&&(picked||part!=='Whole body')){ hint('Loading the detailed bones'); detailed.then(()=>{ if($('hint').textContent==='Loading the detailed bones')hint(''); if(n===turn)glide(dir,ms) }) } else glide(dir,ms) }
function glide(dir,ms){
  const [,fr,pad]=PARTS[part],re=new RegExp(fr),box=new T.Box3(); if(picked)box.copy(bones.get(picked).box); else for(const [id,b] of bones)if(mode==='scan'||re.test(id)&&here(id))box.union(part==='Elbow'?elbow(b):b.box)
  if(box.isEmpty())return
  const c=box.getCenter(new T.Vector3()),s=box.getSize(new T.Vector3()).multiplyScalar(picked?1.7:mode==='scan'?1.3:pad), off=cam.position.clone().sub(ctl.target), d=dir?new T.Vector3(...dir):off.lengthSq()?off.clone().normalize():new T.Vector3(0,0,1)
  const wide=Math.abs(d.x)*s.z+Math.abs(d.z)*s.x+Math.abs(d.y)*s.x, tall=s.y*(1-Math.abs(d.y))+s.z*Math.abs(d.y), t=Math.tan(cam.fov*Math.PI/360), H=host.clientHeight, phone=isPhone()&&mode==='bones', room=Math.max(.45,1-(mode==='bones'?(phone?(body.classList.contains('fresh')?330:250)*Z:190):110)/Math.max(300,H))
  const r=Math.max(tall/2/t/room,wide/2/t/cam.aspect/.86,.06)+Math.max(s.x,s.z)/2; if(phone)c.y-=r*t*(body.classList.contains('fresh')?.2:.1)
  cam.near=r/60;cam.far=r*8+4;cam.updateProjectionMatrix()
  if(!ms||calm.matches||!off.lengthSq()){ go=null; ctl.target.copy(c); cam.position.copy(d).multiplyScalar(r).add(c); cam.lookAt(c); ctl.update(); draw(); return }
  const t0=ctl.target.clone(),l=off.length(),q=new T.Quaternion().setFromUnitVectors(off.clone().normalize(),d),k=new T.Quaternion(),n=off.clone().normalize(), swing=Math.acos(Math.max(-1,Math.min(1,n.dot(d))))
  if(swing>3){ q.setFromAxisAngle(cam.up,Math.PI) }
  go={t0:performance.now(),ms:ms+swing*220,at(e){ ctl.target.lerpVectors(t0,c,e); k.identity().slerp(q,e); cam.position.copy(n).applyQuaternion(k).multiplyScalar(l*Math.pow(r/l,e)).add(ctl.target); cam.lookAt(ctl.target) }}; draw() }
const ray=new T.Raycaster(),pt=new T.Vector2()
function hit(x,y,ghosts){ pt.set(x/host.clientWidth*2-1,1-y/host.clientHeight*2); ray.setFromCamera(pt,cam); const l=[]; for(const b of bones.values())if(!b.off&&(b.on||ghosts))l.push(b.first); const s=l.map(m=>m.visible); l.forEach(m=>m.visible=true); const h=ray.intersectObjects(l,false)[0]; l.forEach((m,i)=>m.visible=s[i]); return h }
function names(id){ const s=/_left$/.test(id)?'Left ':/_right$/.test(id)?'Right ':'',k=id.replace(/_(left|right)$/,''), m=k.match(/^vertebra_([a-z])(\d+)$/); if(m)return ['Spine bone '+m[1].toUpperCase()+m[2],'']
  const cc=k.match(/^costal_cartilage_(\d+)$/); if(cc)return [`${s}rib cartilage ${cc[1]}`,'']; const r=k.match(/^rib_(\d+)$/); if(r)return [`${s}rib ${r[1]}`,'']
  const med=k.replace(/^skull_/,'').replaceAll('_',' '),up=x=>x.replace(/^./,c=>c.toUpperCase()); return PLAIN[k]?[s?s+PLAIN[k].toLowerCase():PLAIN[k],up(med)]:[up(s+med),''] }
function pick(id,p){ picked=id; tagAt=p||null; $('tag').hidden=!id; if(id){ const n=names(id); $('tag').replaceChildren(el('span',{},n[0],el('small',{textContent:n[1]}))) } states() }

// ---- marks, shared by every view
const hint=t=>{ clearTimeout(hint.t); $('hint').textContent=t }, say=(t,ms=6000)=>{ hint(t); hint.t=setTimeout(()=>$('hint').textContent='',ms) }
const marks=marker({onTool:setTool,hint,onChange(s){ const u=$('t-undo'),r=$('t-redo'); if(u){u.disabled=!s.undo;r.disabled=!s.redo} }})
const deg=(a,b)=>{ const L=x=>Math.hypot(...x),g=Math.acos(Math.max(-1,Math.min(1,a.reduce((s,x,i)=>s+x*b[i],0)/(L(a)*L(b)||1))))*180/Math.PI; return Math.min(g,180-g).toFixed(1)+'°' }
const mm=x=>x.toFixed(1)+' mm'
const P3=marks.pane('p3',host,{taps:true,tools:['line','note','draw'],key:()=>mode,on:k=>k===mode,to:to3,from(x,y){ const h=hit(x,y); if(!h)return null; const n=h.face.normal.clone().transformDirection(h.object.matrixWorld); return [...h.point.toArray(),...n.toArray()] },len:(a,b)=>b?mm(Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2])*1000):'',ang:()=>''})
const pv=viewer($('pic').firstElementChild,picState,()=>tool)
const PP=marks.pane('pic',$('pic'),{tools:['line','angle','note','draw'],key:()=>pv.state.at,on:k=>mode==='pics'&&k===pv.state.at,to:p=>pv.to(p),from:(x,y,s)=>pv.from(x,y,s),len(a,b){ const n=Math.hypot(...pv.vec(a,b)); return pv.state.p?.mm?mm(n):Math.round(n)+' px' },ang:(a,b,c,d)=>deg(pv.vec(a,b),pv.vec(c,d))}); pv.painted=()=>PP.paint()
const ct=slices(Object.fromEntries(['ax','cor','sag'].map(n=>[n,$(n).firstElementChild])),{mode:()=>tool,onMove:ctState,big})
for(const [n,w] of Object.entries(ct.views)){ const p=marks.pane(n,$(n),{tools:['line','angle','note','draw'],key:()=>w.key(),on:k=>mode==='scan'&&k===w.key(),to:w.to,from:w.from,len:(a,b)=>mm(Math.hypot(...ct.mm(a,b))),ang:(a,b,c,d)=>deg(ct.mm(a,b),ct.mm(c,d))}); w.painted=()=>p.paint() }
// a tap on a bone
let down=null; host.addEventListener('pointerdown',e=>{ down=e.target===cv&&e.button===0?{x:e.clientX,y:e.clientY,n:down?.on?2:1,on:true,tool}:null }); addEventListener('pointerup',e=>{ const d=down; down=null; if(!d||d.n>1||(mode==='bones'&&!isDetailed)||Math.hypot(e.clientX-d.x,e.clientY-d.y)>7*Z||d.tool!=='move')return
  const b=host.getBoundingClientRect(),h=hit(e.clientX-b.left,e.clientY-b.top,!picked&&part!=='Whole body')
  if(mode==='scan'){ if(h)ct.go(toVoxel(h.point)); return }
  if(!h&&!picked)return; fresh(false); const id=h?.object.userData.id; if(!h||id===picked){ pick(null); fly(); return } pick(id,[...h.point.toArray(),...h.face.normal.clone().transformDirection(h.object.matrixWorld).toArray()]); fly() })
if(matchMedia('(hover:hover)').matches){ let q=null; host.addEventListener('pointermove',e=>{ if(mode!=='bones'||e.buttons||go)return; const t=e; if(q)return; q=requestAnimationFrame(()=>{ q=null; const b=host.getBoundingClientRect(),h=t.target===cv&&hit(t.clientX-b.left,t.clientY-b.top); cv.style.cursor=h?'pointer':'grab'; let c=false; for(const [id,x] of bones){ const g=id===picked?1:h&&h.object.userData.id===id?.45:0; if(x.glow!==g){x.glow=g;c=true} } if(c)draw() }) }) }

// ---- tools
const I={move:'M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3',tone:'M12 3a9 9 0 1 0 0 18zM12 3a9 9 0 0 1 0 18M15 8h4M15 12h6M15 16h4',line:'M4 20 20 4M3 16l5 5M16 3l5 5',angle:'M4 20h17M4 20 17 5M11 20a7 7 0 0 0-2.4-5.3',note:'M4 5h16v11h-9l-4 4v-4H4zM8 9h8M8 12h5',draw:'M4 20c1-4 2-5 4-7L17 4l3 3-9 9c-2 2-3 3-7 4z',undo:'M9 7 4 12l5 5M4 12h10a6 6 0 0 1 6 6',redo:'M15 7l5 5-5 5M20 12H10a6 6 0 0 0-6 6'}
const HELP={line:'Drag from one end to the other, or tap both ends.',angle:'Draw one line, then the second.',note:'Tap where the note belongs.',draw:'Draw with a finger or the mouse.',tone:'Drag sideways for contrast, up and down for brightness.'}
const icon=(id,name,k)=>{ const b=el('button',{id:'t-'+id,innerHTML:`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${I[id]}"/></svg>`,title:k?`${name} (${k})`:name}); b.append(name); return b }
function tools(){ const l=[['move',mode==='bones'?'Turn':mode==='scan'?'Look':'Move','V']]; if(mode!=='bones')l.push(['tone','Contrast','C']); l.push(['line','Length','L']); if(mode!=='bones')l.push(['angle','Angle','A']); l.push(['note','Note','N'],['draw','Draw','D'])
  $('tools').replaceChildren(...l.map(([id,n,k])=>{ const b=icon(id,n,k); b.onclick=()=>setTool(id); return b }),el('hr',{}),Object.assign(icon('undo','Undo'),{onclick:marks.undo,disabled:true}),Object.assign(icon('redo','Redo'),{onclick:marks.redo,disabled:true})); setTool('move') }
function setTool(t){ tool=t; marks.tool(t); for(const b of $('tools').querySelectorAll('button'))if(!/undo|redo/.test(b.id))b.setAttribute('aria-pressed',b.id==='t-'+t); if(HELP[t])say(HELP[t],4000); else hint(''); for(const c of document.querySelectorAll('.pane canvas'))c.style.cursor=t==='move'?'':t==='tone'?'ns-resize':'crosshair' }
addEventListener('keydown',e=>{ if(/INPUT|TEXTAREA/.test(e.target.tagName)||e.ctrlKey||e.metaKey||e.altKey||$('menu').open)return; const t={v:'move',c:'tone',l:'line',a:'angle',n:'note',d:'draw'}[e.key.toLowerCase()]; if(t&&$('t-'+t))setTool(t)
  const a={ArrowUp:[0,-14],ArrowDown:[0,14],ArrowLeft:[-14,0],ArrowRight:[14,0]}[e.key]; if(!a||mode==='bones'||e.target.closest('dialog'))return; e.preventDefault(); if(tool==='tone')mode==='pics'?pv.shift(...a):ct.tone(...a); else{ const n=Math.sign(a[0]+a[1]); mode==='pics'?pv.go(pv.state.at+n):(ct.views[bigNow]||ct.views.ax).step(n) } })
const chip=(n,fn,on)=>{ const b=el('button',{textContent:n,onclick:fn}); if(on!==undefined)b.setAttribute('aria-pressed',on); return b }, bar=()=>el('i',{})
const slide=(name,o,fn,done)=>{ const r=el('input',{type:'range',...o}),n=el('span',{textContent:name(o.value)}); r.oninput=()=>{ n.textContent=name(r.value); fn?.(+r.value) }; if(done)r.onchange=()=>done(+r.value); return Object.assign(el('label',{},n,r),{r,n,name}) }
let slider=null
function strip(){ const s=$('strip'); slider=null
  if(mode==='bones'){ const at=s.scrollLeft; s.replaceChildren(...Object.keys(PARTS).map(n=>chip(n,()=>setPart(n),n===part))); if(!/Whole|Spine/.test(part))s.append(bar(),...['Right','Left'].map(n=>chip(n,()=>{ side=n; setPart(part) },n===side))); s.scrollLeft=at }
  else if(mode==='scan')s.replaceChildren(...Object.keys(PRESETS).map(n=>chip(n,()=>ct.preset(n),false)),bar(),slide(x=>`3D from ${x} HU`,{min:120,max:700,step:10,value:hu,title:'Lower shows softer bone and more specks'},null,rebuild))
  else{ const st=pv.state; s.replaceChildren(); if(st.n>1){ slider=slide(x=>`${x} / ${st.n}`,{min:1,max:st.n,value:st.at+1},x=>pv.go(x-1)); s.append(slider) }
    if(st.p.kind==='CT image'&&st.p.grey)s.append(...Object.entries(PRESETS).map(([n,q])=>chip(n,()=>pv.preset(...q))),bar())
    s.append(Object.assign(chip('Invert',()=>pv.invert(),st.inv),{id:'c-inv'}),chip('Turn',()=>pv.turn()),Object.assign(chip('Mirror',()=>pv.mirror(),st.flip),{id:'c-flip'}),chip('Fit',()=>pv.whole()),chip('Reset',()=>pv.reset())) } }
function setPart(n){ const was=part; part=n; fresh(false); pick(null); strip(); fly(was===n?null:[0,0,1]) }
const fresh=on=>{ body.classList.toggle('fresh',on) }
$('faces').append(...Object.entries(FACES).map(([k,[n,...d]])=>{ const b=chip(k,()=>fly(d)); b.title=n; b.setAttribute('aria-label',n); return b }))
function setMode(m){ mode=m; body.dataset.mode=m; marks.clear(); tools(); strip(); if(m==='bones'){ $('title').textContent='Medicity'; $('sub').textContent='' } }
let bigNow='p3'; function big(n){ bigNow=n; for(const p of document.querySelectorAll('.pane'))p.classList.toggle('big',p.id===n); marks.off() }
for(const b of document.querySelectorAll('.grow'))b.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6"/></svg>',b.onclick=()=>big(b.dataset.big)

// ---- a scan of the user's own, in this tab only
const planes=new T.Group(); planes.visible=false; scene.add(planes); let sheet=null,frames=null,hu=250
const world=p=>{ const s=scan,F=s.flat,i=(p[0]-(F.f-1)/2)/F.f-(s.nx-1)/2,j=(p[1]-(F.f-1)/2)/F.f-(s.ny-1)/2,k=(p[2]-(F.fz-1)/2)/F.fz-(s.nz-1)/2,L=[0,1,2].map(d=>(s.X[d]*i+s.Y[d]*j+s.Z[d]*k)/1000); return [L[0],L[2],-L[1]] }
function toVoxel(q){ const s=scan,F=s.flat,m=new T.Matrix3().set(s.X[0],s.Y[0],s.Z[0],s.X[1],s.Y[1],s.Z[1],s.X[2],s.Y[2],s.Z[2]).invert(),r=new T.Vector3(q.x*1000,-q.z*1000,q.y*1000).applyMatrix3(m); return [(r.x+(s.nx-1)/2)*F.f+(F.f-1)/2,(r.y+(s.ny-1)/2)*F.f+(F.f-1)/2,(r.z+(s.nz-1)/2)*F.fz+(F.fz-1)/2] }
function ctState(){ if(mode!=='scan'||!scan||!sheet)return; $('sub').textContent=`${ct.hu()} HU. W ${Math.round(ct.w)} L ${Math.round(ct.c)}`
  for(const b of $('strip').querySelectorAll('button')){ const p=PRESETS[b.textContent]; b.setAttribute('aria-pressed',!!p&&p[0]===ct.c&&p[1]===ct.w) }
  // where the three slices cut, drawn through the bones; the axial slice itself glows in place
  const n=[scan.flat.nx,scan.flat.ny,scan.flat.nz], l=[]; for(const w of Object.values(ct.views)){ const p=w.plane,q=[[0,0],[1,0],[1,1],[0,1]].map(([a,b])=>{ const o=[...ct.at]; o[p.u]=(p.us>0?a:1-a)*(n[p.u]-1); o[p.v]=(p.vs>0?b:1-b)*(n[p.v]-1); return world(o) }); if(w.name==='ax'){ sheet.geometry.attributes.position.array.set([...q[0],...q[1],...q[2],...q[3]]); sheet.geometry.attributes.position.needsUpdate=true; sheet.material.map.needsUpdate=true } for(let i=0;i<4;i++)l.push(...q[i],...q[(i+1)%4]) }
  frames.geometry.attributes.position.array.set(l); frames.geometry.attributes.position.needsUpdate=true; draw() }
function makePlanes(){ for(const o of [...planes.children]){ planes.remove(o); o.geometry.dispose(); o.material.map?.dispose(); o.material.dispose() }
  const g=new T.BufferGeometry(); g.setAttribute('position',new T.BufferAttribute(new Float32Array(12),3)); g.setAttribute('uv',new T.BufferAttribute(new Float32Array([0,1,1,1,1,0,0,0]),2)); g.setIndex([0,1,2,0,2,3]); const t=new T.CanvasTexture(ct.views.ax.off); t.generateMipmaps=false;t.minFilter=T.LinearFilter
  sheet=new T.Mesh(g,new T.MeshBasicMaterial({map:t,color:'#7fb0ff',transparent:true,opacity:.8,side:T.DoubleSide,depthWrite:false,blending:T.AdditiveBlending})); const f=new T.BufferGeometry(); f.setAttribute('position',new T.BufferAttribute(new Float32Array(72),3)); frames=new T.LineSegments(f,new T.LineBasicMaterial({color:'#9cc2ff',transparent:true,opacity:.5})); sheet.frustumCulled=frames.frustumCulled=false; planes.add(sheet,frames) }
let sample=null
function reveal(){ if(calm.matches)return; const b=new T.Box3(); for(const x of bones.values())b.union(x.box); sweep.value=b.min.y; sweep.to=b.max.y+.05; sweep.v=(b.max.y-b.min.y)/1300; draw() }
function showSurface(m){ dropSurface(); const g=new T.BufferGeometry(); g.setAttribute('position',new T.BufferAttribute(m.pos,3)); g.setIndex(new T.BufferAttribute(m.idx,1)); g.computeVertexNormals(); const mat=bone('scan'),o=new T.Mesh(g,mat); o.userData.id='scan'; scene.add(o); o.updateMatrixWorld(true); bones.set('scan',{first:o,full:null,mat,on:true,ghost:0,glow:0,box:new T.Box3().setFromObject(o)}); facts.triangles=m.idx.length/3 }
function dropSurface(){ const b=bones.get('scan'); if(b){ scene.remove(b.first); b.first.geometry.dispose(); b.mat.dispose(); bones.delete('scan') } }
const busy=t=>{ $('busy').hidden=!t; $('busyt').textContent=t||'' }
async function openScan(list){
  if(!list.length)return; busy('Opening'); hint(''); const t0=performance.now(); delete facts.error
  try{
    let s; try{ s=await readScan(list,busy) }catch(e){ if(!/^(not-|few|empty|zip|bits)/.test(e.code||''))throw e; let l; try{ l=await readImages(list,busy) }catch(e2){ throw e2.code==='no-picture'&&e.code==='few-slices'?e:e2 } showPics(l,performance.now()-t0); return done() }
    hu=250; let m; try{ m=await surface(s,hu,busy) }catch(e){ if(e.code!=='no-bone')throw e; hu=150; m=await surface(s,hu,busy) }
    pv.close(); picked=null; tagAt=null; $('tag').hidden=true
    if(!sample){ sample=new Map(bones); for(const b of bones.values()){ b.first.visible=false; if(b.full)b.full.visible=false } bones.clear() }
    scan=s; showSurface(m); setMode('scan'); big('p3'); ct.open(s.flat); makePlanes(); planes.visible=true; strip(); ctState(); $('title').textContent='CT scan'
    ctl.enabled=true; $('wait').hidden=true; size(); fly([-.42,.22,.88],0); reveal()
    facts.scan={...s.info,seconds_to_3d:+((performance.now()-t0)/1000).toFixed(1)}; say(`${s.info.slices} images opened in ${secs(performance.now()-t0)}. Tap a bone to see it in the slices.`,7000)
  }catch(e){ console.error(e.code||e.name||'error'); facts.error=e.code||String(e.name); say(e.code?e.message:'This scan could not be opened on this device. Open More, copy the test report and send it to us.',12000) }
  done() }
const done=()=>{ busy(''); $('f-zip').value='';$('f-dir').value='' }
async function rebuild(x){ if(!scan)return; const old=hu; hu=x; try{ showSurface(await surface(scan,hu,busy)); draw() }catch(e){ hu=old; strip(); ctState(); say(e.code?e.message:'That level could not be built on this device.') } busy('') }
function showPics(l,ms){ if(scan)closeCT(); pick(null); pv.open(l); setMode('pics'); pv.reset(); picState(); facts.pictures={count:l.length,kind:l[0].kind,size:`${l[0].w}x${l[0].h}`,seconds:+(ms/1000).toFixed(1)}; if(l.more)say('Only the first 300 pictures are shown.') }
function picState(){ if(mode!=='pics')return; const s=pv.state; if(!s.p)return; marks.off(); $('title').textContent=s.p.kind; const n=[]; if(s.n>1)n.push(`${s.at+1} of ${s.n}`); if(s.flip)n.push('Mirrored'); n.push(s.p.mm?s.p.film?'Lengths are at the plate':`W ${Math.round(s.win)} L ${Math.round(s.c)}`:'No scale, lengths in pixels'); $('sub').textContent=n.join('. ')
  if(slider){ slider.r.value=s.at+1; slider.n.textContent=slider.name(s.at+1) } $('c-inv')?.setAttribute('aria-pressed',s.inv); $('c-flip')?.setAttribute('aria-pressed',s.flip) }
function closeCT(){ dropSurface(); planes.visible=false; scan=null; ct.close(); bones.clear(); for(const [k,x] of sample)bones.set(k,x); sample=null }
function closeAll(){ if(scan)closeCT(); pv.close(); setMode('bones'); part='Whole body'; strip(); fresh(true); if(isDetailed)ctl.enabled=true; pick(null); size(); fly([0,0,1],0); reveal() }
$('close').onclick=closeAll; for(const i of ['open','open2'])$(i).onclick=()=>$('f-zip').click(); $('b-dir').onclick=()=>{ $('menu').close(); $('f-dir').click() }
for(const i of ['f-zip','f-dir'])$(i).onchange=e=>openScan([...e.target.files])
let over=0; addEventListener('dragover',e=>e.preventDefault()); addEventListener('dragenter',()=>{over++;body.classList.add('drag')}); addEventListener('dragleave',()=>{if(--over<=0){over=0;body.classList.remove('drag')}}); addEventListener('drop',e=>{e.preventDefault();over=0;body.classList.remove('drag');openScan([...e.dataTransfer.files])})
$('show').onclick=()=>{ const on=body.classList.toggle('show'); $('show').setAttribute('aria-pressed',on); $('show').textContent=on?'Doctor view':'Patient view'; marks.off(); setTool('move'); if(on)fresh(false) }
$('more').onclick=()=>$('menu').showModal(); $('menu').onclick=e=>{ if(e.target===$('menu'))$('menu').close() }
$('test').onclick=async()=>{ $('test').disabled=true; $('s3').textContent='Testing'; go=null; const off=cam.position.clone().sub(ctl.target); let n=0; const t0=performance.now()
  await new Promise(res=>{ const f=()=>{ n++; const k=(performance.now()-t0)/3000; cam.position.copy(off).applyAxisAngle(cam.up,k*Math.PI*2).add(ctl.target); cam.lookAt(ctl.target); gl.render(scene,cam); k<1?requestAnimationFrame(f):res() }; requestAnimationFrame(f) }); cam.position.copy(off).add(ctl.target); cam.lookAt(ctl.target); draw(); $('s3').textContent=Math.round(n*1000/(performance.now()-t0))+' frames/s'; $('test').disabled=false }
$('report').onclick=async()=>{ const t=JSON.stringify({page:'Medicity 24 Dec, second design',browser:navigator.userAgent,screen:`${innerWidth}x${innerHeight}@${devicePixelRatio}`,first_picture:$('s1').textContent,full_detail:$('s2').textContent,rotating:$('s3').textContent,...facts},null,1); $('reporttext').hidden=false; $('reporttext').value=t; try{ await navigator.clipboard.writeText(t); $('reportmsg').textContent='Copied. Paste it into a message to the team.' }catch{ $('reporttext').select(); $('reportmsg').textContent='Select the text below and copy it.' } }

setMode('bones')
const loader=new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
const old=async u=>{ const t=atob((await import(u)).default),b=new Uint8Array(t.length); for(let i=0;i<b.length;i++)b[i]=t.charCodeAt(i); return loader.parseAsync(b.buffer,'') }
const SIZE=5019756; let got=0
const load=async u=>{ const r=await fetch(u); if(!r.ok)throw Error(u); const l=[],d=r.body.getReader(); for(;;){ const {done,value}=await d.read(); if(done)break; l.push(value); got+=value.length; if(mode==='bones')$('wait').textContent=`Loading the detailed bones, ${Math.min(99,Math.round(got/SIZE*100))}%` } return loader.parseAsync(await new Blob(l).arrayBuffer(),'') }
const store=()=>sample||bones, idOf=o=>{ for(let n=o;n;n=n.parent)if(/^[a-z]+(_|$)/.test(n.name)&&(!store().size||store().has(n.name)))return n.name }
const meshes=g=>{ g.scene.updateMatrixWorld(true); const l=[]; g.scene.traverse(o=>o.isMesh&&l.push([idOf(o),o])); return l }
const put=(id,o,mat)=>{ const m=new T.Mesh(o.geometry,mat); m.matrixAutoUpdate=false; m.matrix.copy(o.matrixWorld); m.userData.id=id; if(!o.geometry.attributes.normal)o.geometry.computeVertexNormals(); scene.add(m); m.updateMatrixWorld(true); return m }
try{
  for(const [id,o] of meshes(await old('./first.js'))){ const mat=bone(id),m=put(id,o,mat); bones.set(id,{first:m,full:null,mat,on:true,ghost:0,glow:0,box:new T.Box3().setFromObject(m)}) }
  size(); states(); fly([0,0,1],0); ready=true; ctl.enabled=false; reveal(); requestAnimationFrame(()=>requestAnimationFrame(()=>$('s1').textContent=secs(performance.now()))); $('s2').textContent='Loading'
  const show=()=>{ isDetailed=true; $('wait').hidden=true; ctl.enabled=true; states(); if(mode==='bones')reveal(); detail() }
  setTimeout(async()=>{ try{ const [f,k]=await Promise.all([load('./full.glb'),load('./skull.glb')]); for(const [id,o] of [...meshes(f).filter(x=>!/^skull/.test(x[0])),...meshes(k)]){ const b=store().get(id); if(!b)continue; const m=put(id,o,b.mat); m.visible=false; b.full=m } $('s2').textContent=secs(performance.now()); $('test').disabled=false }catch(e){ console.error(e); $('s2').textContent='Not loaded'; say('The detailed bones did not load. Reload the page on a better connection.',12000) } show() },60)
}catch(e){ $('wait').textContent='The 3D bones did not load. Reload the page to try again.'; console.error(e) }
