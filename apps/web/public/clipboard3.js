'use strict';
// ═══ CONFIG ═══
const API='http://localhost:3456/api',SERVER=API.replace(/\/api$/,''),WINDOW_TITLE='POF 2828 \u2014 Clipboard';
const SLOT_MAX=99,SLOT_PAGE=20,HIST_PAGE=100,POLL_INTERVAL=2000;
const TABS=[['hotkeys','Hotkeys'],['history','History'],['prompts','Prompts'],['hub','Hub'],['links','Links'],['research','Research'],['ai','AI']];

// ═══ STORAGE ═══
const LS={get(k,d){try{const v=localStorage.getItem(k);return v==null?d:JSON.parse(v)}catch{return d}},set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch{}}};
let clips=LS.get('pof_clips',[]),bookmarks=LS.get('pof_bookmarks',[]),pending=LS.get('pof_pending',[]);
let categories=LS.get('pof_categories',[]).filter(c=>c&&/^[a-z0-9_]+$/.test(c.id)),aiMessages=LS.get('pof_ai_messages',[]);
let myPrompts=LS.get('pof_prompts',[]),promptEdits=LS.get('pof_prompt_edits',{});
let tab='hotkeys',pg=0,search='',pinned=false,serverOnline=false;
let promptCat=null,promptOpen=null,promptEditing=false,chain=[],hubMode='scripts',researchMode='watchlist',linkCat='all';
let modalSaveFn=null;

function gid(p='c_'){return p+Date.now()+'_'+Math.random().toString(36).slice(2,7)}
function esc(s){if(s==null)return'';return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}
function persist(){LS.set('pof_clips',clips);LS.set('pof_bookmarks',bookmarks)}
function toast(m){const t=document.getElementById('toast');t.textContent=m;t.classList.add('show');clearTimeout(t._t);t._t=setTimeout(()=>t.classList.remove('show'),1200)}
function setNav(p,t,c){document.getElementById('pn').textContent=p;document.getElementById('pt').textContent=t;document.getElementById('cc').textContent=c}

// ═══ SERVER (with offline queue) ═══
async function api(path,opts){const r=await fetch(API+path,opts);if(!r.ok)throw new Error('Server '+r.status);return r}
async function send([method,path,body]){await api(path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})}
async function push(op){persist();if(!pending.length){try{await send(op);return}catch{}}pending.push(op);LS.set('pof_pending',pending)}
async function flush(){while(pending.length){await send(pending[0]);pending.shift();LS.set('pof_pending',pending)}}
let cCreate=c=>push(['POST','/clips',c]),cSave=c=>push(['PUT','/clips/'+encodeURIComponent(c.id),c]),cDel=id=>push(['DELETE','/clips/'+encodeURIComponent(id)]);
async function load(){
  try{await flush();const r=await api('/clips?limit=2000');const d=await r.json();if(Array.isArray(d)){clips=d;persist()}serverOnline=true}
  catch{serverOnline=false}
  const dot=document.getElementById('statusDot');dot.classList.toggle('offline',!serverOnline);
  dot.title=serverOnline?'Server online':'Offline: saving locally'+(pending.length?' ('+pending.length+' waiting)':'');
}
async function loadBookmarks(){try{await flush();const r=await api('/bookmarks');const d=await r.json();if(Array.isArray(d)){bookmarks=d;persist()}}catch{}}

// ═══ WINDOW (sync_server helpers) ═══
async function togglePin(force){pinned=typeof force==='boolean'?force:!pinned;document.getElementById('btnPin').classList.toggle('on',pinned);try{const r=await fetch(SERVER+'/window/pin',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:WINDOW_TITLE,pinned})});if(!r.ok)throw 0;toast(pinned?'Pinned':'Unpinned')}catch{toast('Pin needs sync_server.py')}}
async function saveWindowPos(){const pos={x:screenX,y:screenY,w:outerWidth,h:outerHeight};LS.set('pof_pos',pos);try{await fetch(SERVER+'/window/position',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:WINDOW_TITLE,...pos})});toast('Position saved')}catch{toast('Saved locally')}}
async function restoreWindowPos(){try{const r=await api('/window-state');const s=await r.json();const p=s.position;if(p&&typeof p.x==='number'){resizeTo(p.w||outerWidth,p.h||outerHeight);moveTo(p.x,p.y)}if(s.pin&&s.pin.pinned)setTimeout(()=>togglePin(true),200)}catch{}}

// ═══ COPY ═══
function copyText(text,msg='Copied'){const done=()=>toast(msg);navigator.clipboard.writeText(text).then(done).catch(()=>{const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.left='-999px';document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();done()})}
function copyIdx(i){if(clips[i])copyText(clips[i].content||'')}

// ═══ TABS ═══
function renderTabs(){
  const all=[...TABS,...categories.map(c=>[c.id,c.name,true])];
  document.getElementById('tabBar').innerHTML=all.map(([id,name,custom])=>`<button class="tab${tab===id?' active':''}" ${on('setTab',id)}${custom?` data-ctx="${id}" title="Right-click to remove"`:''}>${esc(name)}</button>`).join('')+`<button class="tab" ${on('addCategory')} style="color:var(--gold);font-size:11px" title="Add category">+</button>`;
}
function setTab(t){tab=t;pg=0;renderTabs();if(t==='links'||t==='prompts')syncCloud().then(()=>{if(tab===t)render()});if(t==='links')loadBookmarks().then(()=>{if(tab==='links')render()});render()}
function addCategory(){const name=prompt('Category name:');if(!name||!name.trim())return;const id='cat_'+name.trim().toLowerCase().replace(/[^a-z0-9]+/g,'_');if(categories.some(c=>c.id===id)){toast('Exists');return}categories.push({id,name:name.trim()});LS.set('pof_categories',categories);setTab(id);toast('Added: '+name.trim())}
function removeCategory(id){if(!confirm('Remove this category? (clips stay)'))return;categories=categories.filter(c=>c.id!==id);LS.set('pof_categories',categories);if(tab===id)tab='hotkeys';renderTabs();render();toast('Removed')}
function newForTab(){if(tab==='prompts')openPromptForm();else if(tab==='links')openLinkForm();else openClipForm({slot:''})}

function render(){
  const area=document.getElementById('cardArea');
  document.getElementById('btnNew').textContent=tab==='prompts'?'+ Prompt':tab==='links'?'+ Link':'+ New';
  if(tab==='hotkeys')return renderHotkeys(area);
  if(tab==='prompts')return renderPrompts(area);
  if(tab==='hub')return renderHub(area);
  if(tab==='links')return renderLinks(area);
  if(tab==='research')return renderResearch(area);
  if(tab==='ai')return renderAI(area);
  const list=tab==='history'?clips:clips.filter(c=>(c.categories||[]).includes(tab));
  renderHistory(area,list.filter(c=>matches(c,search.toLowerCase())));
}
function matches(c,q){return !q||(c.content||'').toLowerCase().includes(q)||(c.tags||[]).some(t=>t.toLowerCase().includes(q))}
function clipTitle(c,max=50){return esc((c.content||'').split('\n')[0].slice(0,max))}
function clipPreview(c,max=140){return esc((c.content||'').replace(/\s+/g,' ').trim().slice(0,max))}
function formatTs(ts){if(!ts)return'';const d=new Date(ts);if(isNaN(d))return'';const s=(Date.now()-d)/1000;if(s<60)return'now';if(s<3600)return Math.floor(s/60)+'m';if(s<86400)return Math.floor(s/3600)+'h';return Math.floor(s/86400)+'d'}

// ═══ HOTKEYS: 99 SLOTS ═══
function slotMap(){const m=new Map();clips.forEach((c,i)=>{const n=parseInt(c.slot);if(n>=1&&n<=SLOT_MAX&&!m.has(n))m.set(n,i)});return m}
function renderHotkeys(area){
  const map=slotMap(),q=search.trim().toLowerCase();
  let nums=Array.from({length:SLOT_MAX},(_,i)=>i+1);
  if(q)nums=/^\d+$/.test(q)?nums.filter(n=>String(n).startsWith(q)):nums.filter(n=>map.has(n)&&matches(clips[map.get(n)],q));
  const tp=Math.ceil(nums.length/SLOT_PAGE)||1;pg=Math.max(0,Math.min(pg,tp-1));
  const page=nums.slice(pg*SLOT_PAGE,(pg+1)*SLOT_PAGE);
  let h='<div class="slot-grid">';
  for(const n of page){const idx=map.get(n);
    if(idx!=null){const c=clips[idx];h+=`<div class="slot-card filled" ${on('copyIdx',idx)}><div class="slot-head"><span class="slot-num">SLOT ${n}</span><span class="slot-state">ready</span></div><div class="slot-body"><div class="slot-title">${clipTitle(c,30)}</div><div class="slot-preview">${clipPreview(c,70)}</div></div><div class="slot-actions"><button class="slot-btn copy" ${on('copyIdx',idx)}>COPY</button><button class="slot-btn edit" ${on('openClipForm',idx)}>&#x270F;</button><button class="slot-btn clear" ${on('clearSlot',idx)}>&#xD7;</button></div></div>`}
    else h+=`<div class="slot-card"><div class="slot-head"><span class="slot-num">SLOT ${n}</span><span class="slot-state" style="color:#2a2d40">&mdash;</span></div><div class="slot-body"><div class="slot-preview" style="color:#2a2d40">Empty slot</div></div><div class="slot-actions"><button class="slot-btn" ${on('newInSlot',n)}>+ SAVE</button></div></div>`}
  area.innerHTML=page.length?h+'</div>':'<div class="empty">No slot matches</div>';
  setNav(pg+1,tp,map.size+'/'+SLOT_MAX+' slots');
}
function clearSlot(i){clips[i].slot=null;cSave(clips[i]);render();toast('Slot cleared')}

// ═══ HISTORY ═══
function renderHistory(area,list){
  const pinnedItems=list.filter(c=>c.pinned),flowing=list.filter(c=>!c.pinned);
  const tp=Math.ceil(flowing.length/HIST_PAGE)||1;pg=Math.max(0,Math.min(pg,tp-1));
  const paged=flowing.slice(pg*HIST_PAGE,(pg+1)*HIST_PAGE);
  setNav(pg+1,tp,list.length+' clips');
  if(!pinnedItems.length&&!paged.length){area.innerHTML='<div class="empty">No clips yet</div>';return}
  let h='<div class="history-list">';
  if(pinnedItems.length){h+='<div class="section-hdr"><span class="ctag pin">&#x1F4CC; Pinned</span></div>'+pinnedItems.map(c=>historyRow(c,true)).join('')}
  if(paged.length){if(pinnedItems.length)h+='<div class="section-hdr"><span class="ctag">History</span></div>';h+=paged.map(c=>historyRow(c,false)).join('')}
  area.innerHTML=h+'</div>';
}
function historyRow(c,isPinned){const idx=clips.indexOf(c);const tags=(c.tags||[]).slice(0,3).map(t=>`<span class="ctag">${esc(t)}</span>`).join('');const slotTag=c.slot?`<span class="ctag slot">S${esc(c.slot)}</span>`:'';
  return`<div class="history-row${isPinned?' pinned-row':''}" data-dbl="${idx}"><div class="history-head"><div class="history-meta"><div class="history-title">${clipTitle(c,70)}</div><div class="history-preview">${clipPreview(c,220)}</div></div><div class="history-side"><div class="history-time">${formatTs(c.created_at||c.ts)}</div><div class="card-tags">${slotTag}${tags}</div></div></div><div class="history-actions"><button class="hbtn copy" ${on('copyIdx',idx)}>&#x1F4CB; COPY</button><button class="hbtn icon${c.pinned?' active':''}" ${on('togglePinClip',idx)} title="Pin">${c.pinned?'\u2605':'\u2606'}</button><button class="hbtn icon" ${on('openClipForm',idx)} title="Edit">&#x270F;</button><button class="hbtn icon" ${on('addToCategory',idx)} title="Folder">&#x1F4C1;</button><button class="hbtn icon" ${on('delClip',idx)} title="Delete">&#x1F5D1;</button></div></div>`}
function togglePinClip(i){clips[i].pinned=!clips[i].pinned;cSave(clips[i]);render();toast(clips[i].pinned?'Pinned':'Unpinned')}
function delClip(i){if(!confirm('Delete?'))return;const id=clips[i].id;clips.splice(i,1);cDel(id);render();toast('Deleted')}
function addToCategory(i){if(!categories.length){toast('Add a category with + first');return}const pick=prompt('Category ('+categories.map(c=>c.name).join(', ')+'):');if(!pick)return;const p=pick.trim().toLowerCase();const cat=categories.find(c=>c.name.toLowerCase()===p||c.id===p);if(!cat){toast('Not found');return}const c=clips[i];c.categories=c.categories||[];if(!c.categories.includes(cat.id))c.categories.push(cat.id);cSave(c);render();toast('Added to '+cat.name)}
async function deduplicate(){const seen=new Set(),dupes=[],keep=[];for(const c of clips){const k=(c.content||'').trim();if(!k){dupes.push(c);continue}if(seen.has(k)&&!c.pinned&&!c.slot)dupes.push(c);else{seen.add(k);keep.push(c)}}if(!dupes.length){toast('No duplicates');return}if(!confirm(`Delete ${dupes.length} duplicates?`))return;clips=keep;for(const c of dupes)await cDel(c.id);render();toast(`Removed ${dupes.length} dupes`)}

// ═══ MODAL (generic form) ═══
function openForm(title,fields,onSave){
  document.getElementById('modalTitle').textContent=title;
  document.getElementById('modalFields').innerHTML=fields.map(f=>`<label>${esc(f.label)}</label>`+(f.type==='textarea'?`<textarea id="mf_${f.key}" placeholder="${esc(f.placeholder||'')}">${esc(f.value||'')}</textarea>`:`<input id="mf_${f.key}" type="${f.type||'text'}" ${f.min!=null?`min="${f.min}" max="${f.max}"`:''} placeholder="${esc(f.placeholder||'')}" value="${esc(f.value==null?'':f.value)}">`)).join('');
  modalSaveFn=()=>{const v={};fields.forEach(f=>v[f.key]=document.getElementById('mf_'+f.key).value);return onSave(v)};
  document.getElementById('modalBg').classList.add('open');
  setTimeout(()=>{const el=document.getElementById('mf_'+fields[0].key);if(el)el.focus()},80);
}
function closeModal(){document.getElementById('modalBg').classList.remove('open');modalSaveFn=null}
function modalSave(){if(modalSaveFn&&modalSaveFn()!==false)closeModal()}
const splitTags=s=>(s||'').split(',').map(t=>t.trim()).filter(Boolean);

function openClipForm(arg){
  const editing=typeof arg==='number',c=editing?clips[arg]:null;
  openForm(editing?'EDIT CLIP':'NEW CLIP',[
    {key:'content',label:'Content',type:'textarea',value:c?c.content:'',placeholder:'Paste or type...'},
    {key:'tags',label:'Tags (comma sep)',value:c?(c.tags||[]).join(', '):'',placeholder:'code, url, note'},
    {key:'slot',label:'Slot (1-'+SLOT_MAX+', blank for none)',type:'number',min:1,max:SLOT_MAX,value:c?(c.slot||''):arg.slot}
  ],v=>{
    const content=v.content.trim();if(!content){toast('Empty');return false}
    let slot=parseInt(v.slot);if(isNaN(slot))slot=null;else if(slot<1||slot>SLOT_MAX){toast('Slot must be 1-'+SLOT_MAX);return false}
    if(slot)clips.forEach(o=>{if(o!==c&&parseInt(o.slot)===slot){o.slot=null;cSave(o)}});
    if(c){c.content=content;c.tags=splitTags(v.tags);c.slot=slot;cSave(c)}
    else{const now=new Date().toISOString();const nc={id:gid(),content,tags:splitTags(v.tags),slot,pinned:false,ts:now,created_at:now};clips.unshift(nc);cCreate(nc)}
    render();toast(c?'Updated':slot?'Saved to slot '+slot:'Added');
  });
}

// ═══ PROMPTS (from Prompt Picker + Hub) ═══
const PROMPT_CATS={
  core8:{label:'CORE 8',color:'#e8a912',items:[
    {id:'probe',name:'/PROBE',short:'Structural integrity test',template:`/PROBE: {claim}\n\nFind the exact hold-or-break point. Name the failure mode with precision. If it holds → explain nontriviality (what SHOULD break it but doesn't?).`},
    {id:'deeper',name:'/DEEPER',short:'3+ layers deep',template:`/DEEPER: {topic}\n\nGo minimum 3 layers:\n1. Observation →\n2. Pattern →\n3. LAW\n\nMost AI stops at layer 2. The value is layer 3. If you can't reach L3 → say so.`},
    {id:'integrate',name:'/INTEGRATE',short:'Structural isomorphism',template:`/INTEGRATE: {domain_a} ↔ {domain_b}\n\nFind structural isomorphism — shared logical architecture, NOT metaphorical similarity. Real iso → constrains predictions in both domains. If analogy only → flag as analogy.`},
    {id:'east',name:'/EAST',short:'Steelman objection',template:`/EAST: {position}\n\nSteelman the strongest objection. The version that makes a serious physicist or theologian pause. Articulate it as well as the best advocates would. Then let the idea respond.`},
    {id:'north',name:'/NORTH',short:'Return to bedrock',template:`/NORTH\n\nReturn to bedrock. What do we KNOW?\nAnchors: grace, entropy, curvature, will, Logos, Master Equation.\nUse when drifting from ground truth.`},
    {id:'connect',name:'/CONNECT',short:'Bridge unlikely domains',template:`/CONNECT: {thing_a} ↔ {thing_b}\n\nBridge things that shouldn't relate. The value IS the bridge, not the domains. If it survives /PROBE → real. If not → discard and say so.`},
    {id:'chain_cmd',name:'/CHAIN',short:'Find weakest link',template:`/CHAIN: {logic_sequence}\n\nWalk the full logic chain. ID the single weakest link. Explain what breaks downstream if it fails. (Complement to /PROBE — /PROBE tests the whole, /CHAIN finds the vulnerability.)`},
    {id:'blindspot',name:'/BLINDSPOT',short:'What are we not seeing?',template:`/BLINDSPOT: {topic_or_framework}\n\nWhat is DL or the framework NOT seeing? What's unquestioned? What assumption is unexamined? Should produce discomfort if working correctly.`}]},
  extended:{label:'EXTENDED',color:'#3b82f6',items:[
    {id:'west',name:'/WEST',short:'Structural forensics',template:`/WEST: {target}\n\nStructural forensics underneath. Funding, affiliations, unstated assumptions, the unsaid. Not conspiracy — structural.`},
    {id:'south',name:'/SOUTH',short:'Unexpected connection',template:`/SOUTH: {problem}\n\nUnexpected connection from a different field. Untried analogy. An approach nobody took.`},
    {id:'brain',name:'/BRAIN',short:'Profile & categorize',template:`/BRAIN: {target}\n\nProfile target (person, idea, institution) → categorize → initial hypothesis.\nSetup for full 360°: /BRAIN + /E + /W + /N + /S`},
    {id:'risks',name:'/RISKS',short:'Failure modes',template:`/RISKS: {claim_or_plan}\n\nRight in form AND wrong in substance? Edge cases where logic inverts? Silent assumptions masquerading as conclusions?`},
    {id:'feedback',name:'/FEEDBACK',short:'Direct critique',template:`/FEEDBACK: {work}\n\nDirect. Redundancy → name it. Circular → trace the exact loop. Don't soften.`},
    {id:'verify',name:'/VERIFY',short:'Check sources & math',template:`/VERIFY: {claim}\n\nCheck sources, math, framework consistency. State confidence: HIGH / MED / LOW + reason.`},
    {id:'metric',name:'/METRIC',short:'Quantify it',template:`/METRIC: {claim}\n\nNumbers or relative magnitudes → abstract claims. How much info compressed? How many independent falsification paths? If not quantifiable → state the blocker.`},
    {id:'decide',name:'/DECIDE',short:'Options + tradeoffs',template:`/DECIDE: {decision}\n\nOptions + tradeoffs weighted vs axioms. Recommend + show full reasoning chain.`},
    {id:'scen',name:'/SCEN',short:'Causal chains',template:`/SCEN: {situation}\n\nWalk causal chains (best AND worst). Identify bifurcation points. What triggers the split?`},
    {id:'pattern',name:'/PATTERN',short:'Cross-domain repetition',template:`/PATTERN: {observation}\n\nFind repetition across domains. Same structure in physics AND scripture → name it. Then /PROBE. If it doesn't survive → discard.`}]},
  chains:{label:'CHAINS',color:'#2ecc8e',items:[
    {id:'ch_integrity',name:'/PROBE → /CHAIN',short:'Integrity → vulnerability',template:`/PROBE → /CHAIN: {claim}\n\nFirst test structural integrity of the whole, then walk the chain to find the specific vulnerability point.`},
    {id:'ch_360',name:'/BRAIN → /E → /W → /N → /S',short:'Full 360° analysis',template:`/BRAIN → /EAST → /WEST → /NORTH → /SOUTH: {target}\n\nFull 360°:\n1. Profile & categorize\n2. Steelman opposition\n3. Hidden structural forces\n4. First principles anchor\n5. Novel unexpected angle`},
    {id:'ch_law',name:'/DEEPER → /INTEGRATE',short:'Extract law → merge domains',template:`/DEEPER → /INTEGRATE: {observation}\n\nExtract the law (3 layers min), then merge across physics ∧ theology ∧ consciousness.`},
    {id:'ch_fail',name:'/RISKS → /SCEN',short:'Failure modes → simulate',template:`/RISKS → /SCEN: {plan_or_claim}\n\nSurface failure modes, then simulate their causal trajectories.`},
    {id:'ch_crit',name:'/PROBE → /EAST → /FEEDBACK',short:'Test → object → critique',template:`/PROBE → /EAST → /FEEDBACK: {idea}\n\nStructural test → strongest objection → direct unfiltered critique.`},
    {id:'ch_novel',name:'/CONNECT → /BLINDSPOT',short:'Novel bridge → reveal missed',template:`/CONNECT → /BLINDSPOT: {topic}\n\nForce a novel bridge, then reveal what's been missed.`},
    {id:'ch_paper',name:'/PATTERN → /DEEPER → /PAPER',short:'Pattern → law → formal write',template:`/PATTERN → /DEEPER → /PAPER: {observation}\n\nCross-domain pattern → extract the law → write it formally.`}]},
  ops:{label:'OPS',color:'#8070c8',items:[
    {id:'save',name:'/SAVE',short:'Capture session state',template:`/SAVE\n\nCapture: what was discussed, decided, changed, next steps.\nRoute → Claude memory + DAILY_LOG bucket (10176) + Obsidian daily note.`},
    {id:'recall',name:'/RECALL',short:'Reconstruct from stored',template:`/RECALL: {topic_or_id}\n\nReconstruct from stored data. Flag what's retrieved vs inferred.`},
    {id:'deep_save',name:'/DEEP',short:'Breakthroughs ONLY',template:`/DEEP\n\nBreakthroughs ONLY. Record:\n- What shifted\n- Why it matters\n- What it connects to\n- What it invalidated\nRoute → MCP memory + Obsidian canonical.`},
    {id:'title',name:'/TITLE',short:'Name this session',template:`/TITLE\n\nName this session. Memorable + specific.\nGood: 'Storm-Calming-as-Wavefunction-Collapse'\nBad: 'Physics_Discussion'`},
    {id:'log',name:'/LOG',short:'Operational status',template:`/LOG\n\nOperational: done, files touched, pending.\nRoute → DAILY_LOG bucket (10176).`},
    {id:'context',name:'/CONTEXT',short:'Set the stage',template:`/CONTEXT\n\nEstablish: project, directory, database, current state.\nSet the stage before building.`},
    {id:'paper',name:'/PAPER',short:'Academic output',template:`/PAPER: {topic}\n\nAcademic structure + Theophysics voice.\nRequired: abstract, framework positioning, formal argument, implications, falsification criteria.\nUUID citations per standard.`},
    {id:'workflow',name:'/WORKFLOW',short:'Define executable steps',template:`/WORKFLOW: {objective}\n\nDefine: objective, steps, dependencies, exit criteria.\nExecutable, NOT aspirational. If a step isn't actionable → rewrite it.`}]},
  custom:{label:'CUSTOM',color:'#d44',items:[
    {id:'cust_audit',name:'Axiom Audit',short:'Scan axiom set for gaps',template:`Run a full audit of the current axiom set. For each axiom:\n1. Does it carry unique predictive weight, or is it derivable from others?\n2. Are there gaps — phenomena the framework addresses but no axiom covers?\n3. Rank by load-bearing importance to the Master Equation.\n\nFlag any axiom that's decorative rather than structural.`},
    {id:'cust_kickstart',name:'Paper Kickstart',short:'Bootstrap a Logos Paper',template:`I'm starting Logos Paper {number}: {title}\n\nBefore we write anything:\n1. What's the ONE thing this paper must prove?\n2. What prior papers does it depend on?\n3. What's the strongest objection a physicist would raise?\n4. What's the strongest objection a theologian would raise?\n5. Draft a 3-sentence abstract.`},
    {id:'cust_stress',name:'Framework Stress Test',short:'Try to break the framework',template:`Pick the 3 most vulnerable points in the Theophysics framework and attack them. Not strawmen — the real weak spots.\n\nFor each:\n- State the attack clearly\n- Rate damage if it lands (1-10)\n- Show whether the framework can absorb, adapt, or would break\n\nThen: is there a single point of failure that would collapse everything?`},
    {id:'sig',name:'/sig',short:'Signature block',template:'Best regards,\nDavid Lowe\nTheophysics Project'},
    {id:'tp',name:'/tp',short:'Theophysics elevator pitch',template:'Theophysics: the mathematical unification of physics, theology, consciousness, and information theory.'}]},
};
function allPrompts(){
  const out=[];
  for(const [k,cat] of Object.entries(PROMPT_CATS))for(const it of cat.items)out.push({...it,template:promptEdits[it.id]??it.template,cat:k,catLabel:cat.label,color:cat.color});
  for(const p of myPrompts)out.push({...p,cat:'mine',catLabel:'MINE',color:'#4ac4d4',mine:true});
  return out;
}
function hl(t){return esc(t).replace(/(\{[^}]+\})/g,'<span class="v">$1</span>').replace(/(\/[A-Z]{2,})/g,'<span class="k">$1</span>')}
function renderPrompts(area){
  const all=allPrompts(),q=search.toLowerCase();
  const list=all.filter(p=>(!promptCat||p.cat===promptCat)&&(!q||(p.name+' '+p.short+' '+p.template).toLowerCase().includes(q)));
  const cats=[[null,'ALL'],...Object.entries(PROMPT_CATS).map(([k,v])=>[k,v.label]),...(myPrompts.length?[['mine','MINE']]:[])];
  let h='';
  if(chain.length){const items=chain.map(id=>all.find(p=>p.id===id)).filter(Boolean);
    h+=`<div class="chainbar"><span class="lbl">&#x26A1; CHAIN</span>${items.map((p,i)=>(i?'<span class="carrow">→</span>':'')+`<span class="citem" title="Remove" ${on('toggleChain',p.id)}>${esc(p.name)}</span>`).join('')}<button class="slot-btn copy" style="flex:0 0 auto;padding:3px 8px" ${on('copyChain')}>COPY</button><button class="slot-btn" style="flex:0 0 auto;padding:3px 8px" ${on('clearChain')}>CLEAR</button></div>`}
  h+='<div class="chips">'+cats.map(([k,l])=>`<button class="chip${promptCat===k?' on':''}" ${on('setPromptCat',k)}>${l}</button>`).join('')+'</div>';
  h+=list.map(p=>{const open=promptOpen===p.id,inChain=chain.includes(p.id);
    let r=`<div class="row" style="border-left-color:${p.color}"><div class="row-head" ${on('openPrompt',p.id)}><div class="row-main"><div class="row-name" style="color:${p.color}">${esc(p.name)}</div><div class="row-sub">${esc(p.short)}</div></div><span class="row-badge">${esc(p.catLabel)}</span><button class="hbtn icon${inChain?' active':''}" style="width:24px;height:24px;font-size:11px" title="Add to chain" ${on('toggleChain',p.id)}>${inChain?'✓':'+'}</button></div>`;
    if(open){r+='<div class="row-body">'+(promptEditing?`<textarea class="edit-area" id="promptEditor">${esc(p.template)}</textarea>`:`<div class="pre">${hl(p.template)}</div>`)+'<div class="history-actions">'+
      `<button class="hbtn copy" ${on('copyPrompt',p.id)}>&#x1F4CB; COPY</button>`+
      (promptEditing?`<button class="hbtn" ${on('savePromptEdit',p.id)}>SAVE</button><button class="hbtn" ${on('setPromptEditing',false)}>CANCEL</button>`:`<button class="hbtn" ${on('setPromptEditing',true)}>EDIT</button>`)+
      (!p.mine&&promptEdits[p.id]!=null&&!promptEditing?`<button class="hbtn" ${on('resetPrompt',p.id)}>RESET</button>`:'')+
      `<button class="hbtn" title="Save to a hotkey slot" ${on('promptToSlot',p.id)}>→ SLOT</button>`+
      (p.mine?`<button class="hbtn icon" title="Delete" ${on('deletePrompt',p.id)}>&#x1F5D1;</button>`:'')+'</div></div>'}
    return r+'</div>'}).join('')||'<div class="empty">No prompts match</div>';
  area.innerHTML=h;setNav(1,1,list.length+' prompts'+(cloudOnline?' · cloud':''));
}
function openPrompt(id){promptOpen=promptOpen===id?null:id;promptEditing=false;render()}
function findPrompt(id){return allPrompts().find(p=>p.id===id)}
function copyPrompt(id){const ed=document.getElementById('promptEditor');copyText(ed?ed.value:findPrompt(id).template)}
function savePromptEdit(id){const v=document.getElementById('promptEditor').value;const mine=myPrompts.find(p=>p.id===id);if(mine){mine.template=v;LS.set('pof_prompts',myPrompts);if(mine._cloud)cloud('/prompts/'+encodeURIComponent(mine._kid),{method:'PATCH',body:JSON.stringify({content:v})}).catch(()=>toast('Cloud save failed'))}else{promptEdits[id]=v;LS.set('pof_prompt_edits',promptEdits)}promptEditing=false;render();toast('Saved')}
function resetPrompt(id){delete promptEdits[id];LS.set('pof_prompt_edits',promptEdits);render();toast('Reset to original')}
function deletePrompt(id){if(!confirm('Delete this prompt?'))return;{const g=myPrompts.find(p=>p.id===id);if(g&&g._cloud)cloud('/items/'+encodeURIComponent(g._kid),{method:'DELETE'}).catch(()=>toast('Cloud delete failed'))}myPrompts=myPrompts.filter(p=>p.id!==id);LS.set('pof_prompts',myPrompts);chain=chain.filter(c=>c!==id);render();toast('Deleted')}
function toggleChain(id){chain=chain.includes(id)?chain.filter(c=>c!==id):[...chain,id];render()}
function copyChain(){const items=chain.map(findPrompt).filter(Boolean);copyText(items.map(c=>c.name).join(' → ')+'\n\n'+items.map((c,i)=>`--- Step ${i+1}: ${c.name} ---\n${c.template}`).join('\n\n'),'Chain copied')}
function promptToSlot(id){const p=findPrompt(id);const map=slotMap();let free=1;while(free<=SLOT_MAX&&map.has(free))free++;openClipForm({slot:free<=SLOT_MAX?free:''});document.getElementById('mf_content').value=p.template;document.getElementById('mf_tags').value='prompt, '+p.catLabel.toLowerCase()}
function openPromptForm(){openForm('NEW PROMPT',[
  {key:'name',label:'Name',placeholder:'/fix-grammar'},
  {key:'short',label:'Short description',placeholder:'Fix grammar and spelling'},
  {key:'template',label:'Prompt template ({variables} highlight)',type:'textarea',placeholder:'Fix grammar and spelling. Return ONLY the corrected text.'}
],v=>{const name=v.name.trim(),template=v.template.trim();if(!name||!template){toast('Name and template required');return false}
  const p={id:gid('p_'),name,short:v.short.trim()||template.slice(0,60),template};myPrompts.push(p);LS.set('pof_prompts',myPrompts);
  cloudNewPrompt(p);
  promptCat='mine';promptOpen=p.id;render();toast('Prompt saved')})}

// ═══ HUB (folders + scripts, from Nerve Hub) ═══
const HUB_FOLDERS=[
  {name:'FORGE_BUILD',path:'C:\\FORGE_BUILD'},{name:'nerve-main',path:'C:\\Users\\lowes\\Downloads\\nerve-main\\nerve-main'},
  {name:'_Theophysics_v4',path:'O:\\_Theophysics_v4'},{name:'docs',path:'C:\\FORGE_BUILD\\docs'},{name:'Desktop',path:'C:\\Users\\lowes\\Desktop'}];
const HUB_SCRIPTS=[
  ['LAUNCH.bat','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\LAUNCH.bat','Main Engine launcher'],
  ['unified_gui.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\00_MASTER_GUI\\unified_gui.py','Master GUI'],
  ['RUN_FULL.bat','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\RUN_FULL.bat','Full engine run'],
  ['MASTER_MENU.ps1','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\scripts\\MASTER_MENU.ps1','PowerShell master menu'],
  ['VaultTools.ps1','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\scripts\\VaultTools.ps1','Vault toolkit'],
  ['vault_health.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\scripts\\vault_health.py','Vault health check'],
  ['truth_coherence_gui.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\03_TRUTH_COHERENCE\\truth_coherence_gui.py','Truth coherence scorer'],
  ['seven_q_gui.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\02_7Q_SCORE\\seven_q_gui.py','7Q scoring engine'],
  ['evidence_gui.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\03_EVIDENCE_PROTOCOL\\evidence_gui.py','Evidence protocol GUI'],
  ['unified_pipeline.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\09_OPERATOR\\unified_pipeline.py','Unified scoring pipeline'],
  ['call_openai.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\80_OPENAI\\CALL\\call_openai.py','OpenAI API caller'],
  ['MENU.ps1','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\80_OPENAI\\MENU.ps1','OpenAI tools menu'],
  ['build_tie_graph.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\10_TIE_GRAPH\\scripts\\build_tie_graph.py','TIE graph builder'],
  ['LAUNCH_TTS.bat','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\TTS_Pipeline\\LAUNCH_TTS.bat','TTS pipeline launcher'],
  ['solve_master_equation.py','C:\\Users\\lowes\\Desktop\\Folders\\Files\\solve_master_equation.py','LLC JAX solver'],
  ['run_all.py','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\09_OPERATOR\\run_all.py','Operator pipeline'],
  ['daily_update.bat','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\scripts\\daily_update.bat','Daily vault update'],
  ['BACKUP_TO_SYNOLOGY.bat','O:\\_Theophysics_v4\\00_SYSTEM\\01_ENGINE\\01_ENGINE\\launchers\\BACKUP_TO_SYNOLOGY.bat','NAS backup']
].map(([name,path,desc])=>({name,path,desc}));
let hubItems=[];
function renderHub(area){
  const q=search.toLowerCase(),src=hubMode==='scripts'?HUB_SCRIPTS:HUB_FOLDERS;
  hubItems=src.filter(i=>!q||(i.name+' '+i.path+' '+(i.desc||'')).toLowerCase().includes(q));
  let h='<div class="chips">'+[['scripts','Scripts'],['folders','Folders']].map(([k,l])=>`<button class="chip${hubMode===k?' on':''}" ${on('setHubMode',k)}>${l}</button>`).join('')+'</div>';
  h+='<div class="note">Open needs sync_server.py running; otherwise the path is copied.</div>';
  h+=hubItems.map((it,i)=>`<div class="row" style="border-left-color:${hubMode==='scripts'?'var(--gold)':'var(--purple)'}"><div class="row-head" ${on('openPath',it.path)}><span>${hubMode==='scripts'?'&#x2699;&#xFE0F;':'&#x1F4C1;'}</span><div class="row-main"><div class="row-name">${esc(it.name)}</div><div class="row-sub">${esc(it.desc||it.path)}</div></div><button class="hbtn" style="padding:3px 6px;font-size:8px" ${on('copyText',it.path,'Path copied')}>PATH</button></div></div>`).join('')||'<div class="empty">No matches</div>';
  area.innerHTML=h;setNav(1,1,hubItems.length+' '+hubMode);
}
function openPath(path){fetch(API+'/files/open',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})}).then(r=>{if(r.ok)toast('Opened');else throw 0}).catch(()=>copyText(path,'Path copied'))}

// ═══ LINKS (from Research Links) ═══
const LINK_COLORS={theophysics:'#e8a912',infrastructure:'#3b82f6',research:'#2ecc8e',consciousness:'#8070c8',physics:'#4ac4d4',general:'#6b7280'};
let linkView=[];
function renderLinks(area){
  const q=search.toLowerCase(),cats=['all',...new Set(bookmarks.map(b=>b.category||'General'))];
  if(!cats.includes(linkCat))linkCat='all';
  linkView=bookmarks.filter(b=>(linkCat==='all'||(b.category||'General')===linkCat)&&(!q||((b.title||'')+' '+(b.url||'')+' '+(b.tags||[]).join(' ')).toLowerCase().includes(q)));
  let h='<div class="chips">'+cats.map((c,i)=>`<button class="chip${linkCat===c?' on':''}" ${on('setLinkCat',c)}>${esc(c)}</button>`).join('')+'</div>';
  h+=linkView.map((b,i)=>`<div class="row" style="border-left-color:${LINK_COLORS[(b.category||'').toLowerCase()]||'#4a6fa5'}"><div class="row-head" ${on('openLink',i)}><div class="row-main"><div class="row-name">${esc(b.title)}</div><div class="row-sub">${esc(b.url)}</div></div></div><div class="card-tags" style="margin:4px 0">${(b.tags||[]).map(t=>`<span class="ctag">${esc(t)}</span>`).join('')}</div><div class="history-actions"><button class="hbtn copy" ${on('openLink',i)}>&#x1F517; OPEN</button><button class="hbtn" ${on('copyText',linkView[i].url,'URL copied')}>COPY</button><button class="hbtn icon" ${on('editLink',i)}>&#x270F;</button><button class="hbtn icon" ${on('deleteLink',i)}>&#x1F5D1;</button></div></div>`).join('')||'<div class="empty">No links yet — use + Link</div>';
  area.innerHTML=h;setNav(1,1,linkView.length+' links'+(cloudOnline?' · cloud':''));
}
function linkCats(){return['all',...new Set(bookmarks.map(b=>b.category||'General'))]}
function openLink(i){const u=linkView[i].url;if(/^https?:\/\//i.test(u))openExternal(u);else copyText(u,'Not a web link — copied')}
function openLinkForm(b){openForm(b?'EDIT LINK':'NEW LINK',[
  {key:'title',label:'Title',value:b?b.title:'',placeholder:'Theophysics Dashboard'},
  {key:'url',label:'URL',type:'url',value:b?b.url:'',placeholder:'https://...'},
  {key:'category',label:'Category',value:b?b.category:'',placeholder:'Theophysics, Infrastructure'},
  {key:'tags',label:'Tags (comma sep)',value:b?(b.tags||[]).join(', '):'',placeholder:'dashboard, api'}
],v=>{const title=v.title.trim(),url=v.url.trim();if(!title||!url){toast('Title and URL required');return false}
  const data={title,url,category:v.category.trim()||'General',tags:splitTags(v.tags),updated_at:new Date().toISOString()};
  if(b){Object.assign(b,data);saveLink(b,false)}
  else{const nb={id:gid('b_'),created_at:data.updated_at,...data};bookmarks.unshift(nb);saveLink(nb,true)}
  render();toast(b?'Updated':'Saved')})}
function deleteLink(i){const b=linkView[i];if(!confirm('Delete this link?'))return;bookmarks=bookmarks.filter(x=>x!==b);dropLink(b);render();toast('Deleted')}

// ═══ RESEARCH (Prophecy watchlist) ═══
let researchView=[];
function renderResearch(area){
  const D=window.PROPHECY_WATCHLIST_DATA,q=search.toLowerCase();
  if(!D){area.innerHTML='<div class="empty">No prophecy data loaded.<br><br><span style="font-size:8px">Put <b>prophecy_watchlist_data.js</b> in the <b>data</b> folder next to this file, then reload.</span></div>';setNav(1,1,'0');return}
  const has=(...f)=>!q||f.join(' ').toLowerCase().includes(q);
  const modes=[['watchlist','Watchlist',(D.watchlist||[]).length],['rss','RSS',(D.rss_feeds||[]).length],['verses','Verses',(D.key_bible_verses||[]).length],['terms','Terms',(D.key_terms||[]).length]];
  let h='<div class="chips">'+modes.map(([k,l,n])=>`<button class="chip${researchMode===k?' on':''}" ${on('setResearchMode',k)}>${l} ${n}</button>`).join('')+'</div>';
  if(researchMode==='watchlist'){researchView=(D.watchlist||[]).filter(i=>has(i.name,i.position,i.total_score,...(i.tags||[])));
    h+=researchView.map(i=>{const n=Number(i.total_score)||0,col=n>=22?'var(--red)':n>=18?'var(--gold)':'var(--cyan)';return`<div class="row" style="border-left-color:${col}"><div class="row-head"><div class="row-main"><div class="row-name">${esc(i.name)}</div><div class="row-sub">${esc(i.position||'No position noted')}</div></div><span class="score" style="color:${col}">${esc(i.total_score)}</span></div><div class="card-tags" style="margin-top:4px">${(i.tags||[]).slice(0,4).map(t=>`<span class="ctag">${esc(t)}</span>`).join('')}</div></div>`}).join('')}
  else if(researchMode==='rss'){researchView=(D.rss_feeds||[]).filter(i=>has(i.title,i.url,...(i.tags||[])));
    h+=researchView.map((i,x)=>`<div class="row"><div class="row-head"><div class="row-main"><div class="row-name">${esc(i.title)}</div><div class="row-sub">${esc(i.url)}</div></div></div><div class="history-actions" style="margin-top:5px"><button class="hbtn copy" ${on('openUrl',researchView[x].url)}>OPEN</button><button class="hbtn" ${on('copyText',researchView[x].url,'URL copied')}>COPY</button></div></div>`).join('')}
  else if(researchMode==='verses'){researchView=(D.key_bible_verses||[]).filter(i=>has(i.reference,i.label,i.trigger,i.category));
    h+=researchView.map((i,x)=>`<div class="row" style="border-left-color:var(--gold)"><div class="row-head" ${on('copyText',researchView[x].reference||'','Reference copied')}><div class="row-main"><div class="row-name">${esc(i.label||i.reference||'Verse')}</div><div class="row-sub">${esc(i.trigger||'')}</div></div><span class="row-badge">${esc(i.reference||'')}</span></div></div>`).join('')}
  else{researchView=(D.key_terms||[]).filter(t=>has(t));h+='<div class="terms">'+researchView.map((t,x)=>`<span class="term" ${on('copyText',researchView[x],'Term copied')}>${esc(t)}</span>`).join('')+'</div>'}
  if(!researchView.length)h+='<div class="empty">No matches</div>';
  area.innerHTML=h;setNav(1,1,researchView.length+' '+researchMode);
}

// ═══ AI ═══
function renderAI(area){
  const msgs=aiMessages.map(m=>`<div class="ai-msg ${m.role}">${esc(m.text)}</div>`).join('');
  area.innerHTML=`<div class="ai-panel"><div class="ai-status"><div class="ai-status-dot" style="background:${serverOnline?'var(--green)':'var(--red)'}"></div><div class="ai-status-text">${serverOnline?'Server online':'Server offline'} &middot; ${clips.length} clips in store</div></div><div class="ai-actions">${[['dedupe','&#x1F9F9; DEDUPE','Remove exact &amp; near duplicates'],['summarize','&#x1F4DD; SUMMARIZE','Condense clipboard history'],['categorize','&#x1F4C2; CATEGORIZE','Auto-tag and sort clips'],['archive','&#x2601;&#xFE0F; ARCHIVE','Important &rarr; cloud']].map(([a,t,d])=>`<div class="ai-btn" ${on('aiAction',a)}><div class="ai-btn-title">${t}</div><div class="ai-btn-desc">${d}</div></div>`).join('')}</div><div class="ai-chat"><div class="ai-messages" id="aiMsgs">${msgs||'<div class="ai-msg system">Ask me about your clips, or use the buttons above.</div>'}</div><div class="ai-input-row"><textarea class="ai-input" id="aiInput" placeholder="Ask about your clips..." rows="1" data-enter="aiSend"></textarea><button class="ai-send" ${on('aiSend')}>SEND</button></div></div></div>`;
  const el=document.getElementById('aiMsgs');if(el)el.scrollTop=el.scrollHeight;setNav(1,1,aiMessages.length+' msgs');
}
function addAiMsg(role,text){aiMessages.push({role,text,ts:Date.now()});if(aiMessages.length>50)aiMessages=aiMessages.slice(-50);LS.set('pof_ai_messages',aiMessages)}
function dropAiMsg(text){aiMessages=aiMessages.filter(m=>m.text!==text)}
async function aiAction(action){addAiMsg('user',action.toUpperCase()+' requested');addAiMsg('system','Processing...');render();
  try{const r=await api('/ai/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action})});const d=await r.json();dropAiMsg('Processing...');addAiMsg('assistant',d.message||d.result||JSON.stringify(d));if(d.reloaded)await load();toast(action+' done')}
  catch{dropAiMsg('Processing...');addAiMsg('assistant','Error: AI endpoint not reachable. Is sync_server.py running?')}if(tab==='ai')render()}
async function aiSend(){const input=document.getElementById('aiInput');const text=(input&&input.value||'').trim();if(!text)return;addAiMsg('user',text);addAiMsg('system','Thinking...');render();
  try{const r=await api('/ai/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:text,clip_count:clips.length})});const d=await r.json();dropAiMsg('Thinking...');addAiMsg('assistant',d.response||d.message||'No response')}
  catch{dropAiMsg('Thinking...');addAiMsg('assistant','Error: AI endpoint not available. Add /api/ai/* to sync_server.py')}if(tab==='ai')render()}

// ═══ NAV / KEYS / IMPORT-EXPORT ═══
function navPage(d){pg=Math.max(0,pg+d);render()}
function exportData(){const data={version:3,exported_at:new Date().toISOString(),clips,bookmarks,prompts:myPrompts,prompt_edits:promptEdits,categories};const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));a.download='pof2828_clipboard_'+data.exported_at.slice(0,10)+'.json';a.click();URL.revokeObjectURL(a.href);toast('Exported')}
function handleImport(e){const f=e.target.files[0];if(!f)return;const r=new FileReader();r.onload=ev=>{try{const d=JSON.parse(ev.target.result);const inClips=Array.isArray(d)?d:d.clips;if(!Array.isArray(inClips))throw 0;
  const ids=new Set(clips.map(c=>c.id));let n=0;inClips.forEach(x=>{if(!x||typeof x.content!=='string')return;if(!x.id)x.id=gid();if(!ids.has(x.id)){x.ts=x.ts||new Date().toISOString();clips.push(x);cCreate(x);n++}});
  if(!Array.isArray(d)){const bids=new Set(bookmarks.map(b=>b.id));(d.bookmarks||[]).forEach(b=>{if(b&&b.url&&!bids.has(b.id)){if(!b.id)b.id=gid('b_');bookmarks.push(b);push(['POST','/bookmarks',b])}});
    const pids=new Set(myPrompts.map(p=>p.id));(d.prompts||[]).forEach(p=>{if(p&&p.template&&!pids.has(p.id))myPrompts.push(p)});LS.set('pof_prompts',myPrompts);
    if(d.prompt_edits&&typeof d.prompt_edits==='object'){Object.assign(promptEdits,d.prompt_edits);LS.set('pof_prompt_edits',promptEdits)}
    (d.categories||[]).forEach(c=>{if(c&&/^[a-z0-9_]+$/.test(c.id)&&typeof c.name==='string'&&!categories.some(x=>x.id===c.id))categories.push(c)});LS.set('pof_categories',categories);renderTabs()}
  persist();render();toast(n+' clips imported')}catch{toast('Bad file')}};r.readAsText(f);e.target.value=''}
document.addEventListener('keydown',e=>{
  const modal=document.getElementById('modalBg').classList.contains('open'),typing=['INPUT','TEXTAREA'].includes(document.activeElement.tagName);
  if(e.key==='Escape'){if(modal)closeModal();else if(activeFolder)closeFiles();return}
  if(modal&&e.key==='Enter'&&e.ctrlKey){e.preventDefault();modalSave();return}
  if(e.ctrlKey&&e.key.toLowerCase()==='f'){e.preventDefault();document.getElementById('searchInput').focus();return}
  if(e.ctrlKey&&e.shiftKey&&e.key.toLowerCase()==='n'){e.preventDefault();newForTab();return}
  if(modal||typing)return;
  if(e.key==='ArrowLeft'){e.preventDefault();navPage(-1)}
  if(e.key==='ArrowRight'){e.preventDefault();navPage(1)}
  if(e.altKey&&/^[1-7]$/.test(e.key)){e.preventDefault();setTab(TABS[+e.key-1][0])}
});
document.getElementById('searchInput').addEventListener('input',e=>{search=e.target.value;pg=0;render()});
document.getElementById('searchInput').addEventListener('keydown',e=>{
  // Enter on a slot number in Hotkeys copies that slot straight away.
  if(e.key==='Enter'&&tab==='hotkeys'&&/^\d+$/.test(search.trim())){const i=slotMap().get(parseInt(search));if(i!=null){copyIdx(i);e.target.value='';search='';render()}else toast('Slot '+search.trim()+' is empty')}
});

// ═══ FILES PANEL ═══
const FILE_FOLDERS={documents:'Documents',videos:'Videos',music:'Music',pictures:'Pictures'};
const FILE_ICONS={pdf:'\u{1F4D5}',doc:'\u{1F4DD}',docx:'\u{1F4DD}',txt:'\u{1F4C3}',md:'\u{1F4C3}',mp4:'\u{1F3AC}',mkv:'\u{1F3AC}',avi:'\u{1F3AC}',mov:'\u{1F3AC}',webm:'\u{1F3AC}',mp3:'\u{1F3B5}',wav:'\u{1F3B5}',flac:'\u{1F3B5}',ogg:'\u{1F3B5}',m4a:'\u{1F3B5}',jpg:'\u{1F5BC}',jpeg:'\u{1F5BC}',png:'\u{1F5BC}',gif:'\u{1F5BC}',webp:'\u{1F5BC}',svg:'\u{1F5BC}',bmp:'\u{1F5BC}',zip:'\u{1F4E6}',rar:'\u{1F4E6}','7z':'\u{1F4E6}',xlsx:'\u{1F4CA}',xls:'\u{1F4CA}',csv:'\u{1F4CA}',pptx:'\u{1F4CA}',json:'\u{2699}',html:'\u{1F310}',js:'\u{2699}',py:'\u{2699}'};
let activeFolder=null,folderFiles=[];
const fileIcon=n=>FILE_ICONS[(n.split('.').pop()||'').toLowerCase()]||'\u{1F4C4}';
function fmtSize(b){if(!b||b<0)return'';if(b<1024)return b+'B';if(b<1048576)return(b/1024).toFixed(1)+'K';if(b<1073741824)return(b/1048576).toFixed(1)+'M';return(b/1073741824).toFixed(1)+'G'}
function toggleFiles(folder){if(activeFolder===folder){closeFiles();return}activeFolder=folder;document.querySelectorAll('.fbtn').forEach(b=>b.classList.toggle('active',b.dataset.folder===folder));document.getElementById('fpTitle').textContent=FILE_FOLDERS[folder];document.getElementById('fpList').innerHTML='<div class="fp-loading">Loading...</div>';document.getElementById('filesPanel').classList.add('open');loadFiles(folder)}
function closeFiles(){activeFolder=null;document.getElementById('filesPanel').classList.remove('open');document.querySelectorAll('.fbtn').forEach(b=>b.classList.remove('active'))}
async function loadFiles(folder){const list=document.getElementById('fpList');try{const r=await api('/files/'+folder);folderFiles=await r.json();if(activeFolder!==folder)return;if(!folderFiles.length){list.innerHTML='<div class="fp-empty">Folder empty</div>';return}
  list.innerHTML=folderFiles.map((f,i)=>`<div class="fp-item" ${on('openPath',f.path)}><span class="fp-item-icon">${fileIcon(f.name)}</span><span class="fp-item-name" title="${esc(f.name)}">${esc(f.name)}</span><span class="fp-item-size">${fmtSize(f.size)}</span></div>`).join('')}
  catch(e){list.innerHTML='<div class="fp-empty">'+esc(e.message)+'<br><span style="font-size:8px;color:#3a3d50">Start sync_server.py with file endpoints</span></div>'}}


// ═══ CLICK DISPATCH (no inline handlers, so it runs under the desktop app's strict CSP) ═══
function on(fn,...a){return `data-fn="${fn}" data-a="${esc(JSON.stringify(a))}"`}
const ACTIONS={openLink,copyIdx,togglePinClip,toggleChain,setTab,savePromptEdit,resetPrompt,promptToSlot,openPrompt,openPath,openClipForm,clearSlot,deletePrompt,deleteLink,delClip,copyText,copyPrompt,copyChain,aiSend,aiAction,addToCategory,addCategory,togglePin,saveWindowPos,deduplicate,exportData,newForTab,navPage,modalSave,closeModal,closeFiles,toggleFiles,
  openUrl:u=>{if(/^https?:\/\//i.test(u||''))openExternal(u)},
  setResearchMode:k=>{researchMode=k;render()},setHubMode:k=>{hubMode=k;render()},setPromptCat:k=>{promptCat=k;render()},
  setPromptEditing:v=>{promptEditing=v;render()},setLinkCat:c=>{linkCat=c;render()},clearChain:()=>{chain=[];render()},
  editLink:i=>openLinkForm(linkView[i]),newInSlot:n=>openClipForm({slot:n}),pickImport:()=>document.getElementById('fileInput').click()};
document.addEventListener('click',e=>{
  if(e.target.id==='modalBg'){closeModal();return}
  const el=e.target.closest('[data-fn]');if(!el)return;const f=ACTIONS[el.dataset.fn];if(!f)return;
  e.preventDefault();f(...JSON.parse(el.dataset.a||'[]'));
});
document.addEventListener('dblclick',e=>{const el=e.target.closest('[data-dbl]');if(el&&!e.target.closest('button'))copyIdx(+el.dataset.dbl)});
document.addEventListener('contextmenu',e=>{const el=e.target.closest('[data-ctx]');if(el){e.preventDefault();removeCategory(el.dataset.ctx)}});
document.addEventListener('keydown',e=>{const el=e.target.closest&&e.target.closest('[data-enter]');if(el&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();ACTIONS[el.dataset.enter]()}});
document.getElementById('fileInput').addEventListener('change',handleImport);
function openExternal(u){window.open(u,'_blank','noopener')}

// ═══ DESKTOP MODE (inside the ClipSync Tauri app) ═══
// Clips come from the encrypted desktop vault, so they sync to Cloudflare and the Synology.
// A slot is stored as tag "slot:N", a category as "cat:<id>". Slot clips are kept so they never age out.
const TAURI=window.__TAURI__,DESKTOP=!!(TAURI&&TAURI.core);
if(DESKTOP){
  // Never copy vault text into the webview's plaintext storage.
  clips=[];localStorage.removeItem('pof_clips');localStorage.removeItem('pof_pending');pending=[];
  persist=()=>LS.set('pof_bookmarks',bookmarks);
  const invoke=(c,a)=>TAURI.core.invoke(c,a);
  const META=t=>t.startsWith('slot:')||t.startsWith('cat:');
  const fromDesktop=it=>{const slotTag=it.tags.find(t=>t.startsWith('slot:'));return{id:it.id,content:it.text??it.title,_orig:it.text,secret:it.is_secret||it.text==null,
    tags:it.tags.filter(t=>!META(t)),slot:slotTag?parseInt(slotTag.slice(5))||null:null,categories:it.tags.filter(t=>t.startsWith('cat:')).map(t=>t.slice(4)),
    pinned:it.kept,created_at:it.created_at,source_app:it.source_app}};
  const toTags=c=>[...(c.tags||[]),...(c.slot?['slot:'+c.slot]:[]),...(c.categories||[]).map(x=>'cat:'+x)];
  const fail=e=>toast(String(e).slice(0,80));
  load=async function(){try{clips=(await invoke('clipboard_items',{limit:1000})).map(fromDesktop);serverOnline=true}catch(e){serverOnline=false;document.getElementById('statusDot').title=String(e)}
    document.getElementById('statusDot').classList.toggle('offline',!serverOnline);if(serverOnline)document.getElementById('statusDot').title='Desktop vault (synced)'};
  loadBookmarks=async()=>{};
  push=async()=>{persist()};
  cCreate=async c=>{try{const it=await invoke('add_text',{text:c.content,tags:toTags(c),kept:!!(c.pinned||c.slot)});c.id=it.id;c._orig=c.content}catch(e){fail(e)}await load();render()};
  cSave=async c=>{try{if(c.secret){toast('Secret clips cannot be edited');return}
      if(c.content!==c._orig){const old=c.id;const it=await invoke('add_text',{text:c.content,tags:toTags(c),kept:!!(c.pinned||c.slot)});c.id=it.id;c._orig=c.content;await invoke('remove',{id:old})}
      else{await invoke('set_clip_tags',{id:c.id,tags:toTags(c)});await invoke('keep',{id:c.id,kept:!!(c.pinned||c.slot)})}}
    catch(e){fail(e)}};
  cDel=async id=>{try{await invoke('remove',{id})}catch(e){fail(e)}};
  copyIdx=i=>{const c=clips[i];if(c)invoke('copy',{id:c.id,paste:false}).then(()=>toast('Copied')).catch(fail)};
  togglePin=async force=>{pinned=typeof force==='boolean'?force:!pinned;document.getElementById('btnPin').classList.toggle('on',pinned);try{await TAURI.window.getCurrentWindow().setAlwaysOnTop(pinned);toast(pinned?'On top':'Not on top')}catch(e){fail(e)}};
  saveWindowPos=()=>toast('The desktop app remembers this window');
  restoreWindowPos=()=>{};
  openPath=p=>copyText(p,'Path copied');
  openExternal=u=>copyText(u,'Link copied — paste in your browser');
  ACTIONS.copyIdx=copyIdx;ACTIONS.togglePin=togglePin;ACTIONS.saveWindowPos=saveWindowPos;ACTIONS.openPath=openPath;
  document.querySelector('.files-bar').style.display='none';
  // AI goes to the desktop assistant (DeepSeek / Ollama / any API, set in ClipSync Settings → AI), streamed.
  const AI_PROMPTS={summarize:'Summarize what is in my recent clipboard history in a few bullet points.',categorize:'Suggest short category names for my recent clips, and which clips go in each.',archive:'Which of my recent clips look important enough to keep long term? List them briefly.'};
  aiAction=a=>{if(a==='dedupe'){deduplicate();return}sendChat(AI_PROMPTS[a]||a)};
  aiSend=()=>{const input=document.getElementById('aiInput');const text=(input&&input.value||'').trim();if(text)sendChat(text)};
  ACTIONS.aiAction=aiAction;ACTIONS.aiSend=aiSend;
  let chatBusy=false;
  async function sendChat(text){if(chatBusy)return;chatBusy=true;addAiMsg('user',text);const history=aiMessages.filter(m=>m.role==='user'||m.role==='assistant').slice(-12).map(m=>({role:m.role,content:m.text}));
    const reply={role:'assistant',text:'…',ts:Date.now()};aiMessages.push(reply);render();
    const request=(crypto.randomUUID&&crypto.randomUUID())||gid('r');let got='';
    const un=await TAURI.event.listen('ai-chunk',ev=>{if(ev.payload.id!==request)return;got+=ev.payload.delta;reply.text=got;const el=document.querySelector('.ai-msg.assistant:last-child');if(el){el.textContent=got;el.parentElement.scrollTop=1e9}});
    try{const full=await invoke('ai_chat',{request,messages:history,includeClips:10});reply.text=full||got||'No response'}catch(e){reply.text='Error: '+e}
    un();chatBusy=false;LS.set('pof_ai_messages',aiMessages.slice(-50));if(tab==='ai')render()}
  TAURI.event.listen('clips-changed',async()=>{await load();if(tab==='hotkeys'||tab==='history'||tab.startsWith('cat_'))render()});
}


// ═══ CLOUD: links + prompts shared with the Kimi ClipSync app (clip.dlowehomelab.com) ═══
// Best effort: if the server answers, its links and prompts show here and new ones go there.
// If it doesn't, everything stays on this computer as before. Note: that server is not end-to-end encrypted.
const CLOUD='https://clip.dlowehomelab.com/api';let cloudOnline=false;
async function cloud(path,opts={}){const r=await fetch(CLOUD+path,{...opts,headers:{'Content-Type':'application/json',...(opts.headers||{})}});if(!r.ok)throw new Error('Cloud '+r.status);const t=await r.text();return t?JSON.parse(t):null}
const listOf=d=>Array.isArray(d)?d:(d&&(d.items||d.data||d.results||d.bookmarks||d.prompts))||[];
const tagNames=t=>(Array.isArray(t)?t:[]).map(x=>typeof x==='string'?x:x&&x.name).filter(Boolean);
const cloudLink=x=>({id:String(x.id),title:x.title||x.url||'Untitled',url:x.url||(x.metadata&&x.metadata.url)||x.source_url||x.content||'',category:x.category||(x.metadata&&x.metadata.category)||'Cloud',tags:tagNames(x.tags),_cloud:true});
const cloudPrompt=x=>({id:'k_'+x.id,_kid:String(x.id),name:x.title||x.name||'Untitled',short:(x.description||x.content||'').replace(/\s+/g,' ').slice(0,60),template:x.content||x.template||'',_cloud:true});
async function syncCloud(){try{const [b,p]=await Promise.all([cloud('/bookmarks'),cloud('/prompts')]);
  bookmarks=[...listOf(b).map(cloudLink).filter(x=>x.url),...bookmarks.filter(x=>!x._cloud)];
  myPrompts=[...listOf(p).map(cloudPrompt).filter(x=>x.template),...myPrompts.filter(x=>!x._cloud)];
  cloudOnline=true;LS.set('pof_bookmarks',bookmarks);LS.set('pof_prompts',myPrompts)}catch{cloudOnline=false}}
async function saveLink(b,isNew){
  if(cloudOnline&&(isNew||b._cloud)){try{const body=JSON.stringify({type:'bookmark',title:b.title,url:b.url,content:b.url,tags:b.tags,category:b.category});
      if(isNew){await cloud('/bookmarks',{method:'POST',body});bookmarks=bookmarks.filter(x=>x!==b);await syncCloud()}else await cloud('/items/'+encodeURIComponent(b.id),{method:'PATCH',body});
      render();return}catch{toast('Cloud save failed — kept on this computer')}}
  persist();if(!b._cloud)push([isNew?'POST':'PUT',isNew?'/bookmarks':'/bookmarks/'+encodeURIComponent(b.id),b]);
}
function dropLink(b){if(b._cloud)cloud('/items/'+encodeURIComponent(b.id),{method:'DELETE'}).catch(()=>toast('Cloud delete failed'));else push(['DELETE','/bookmarks/'+encodeURIComponent(b.id)]);persist()}
async function cloudNewPrompt(p){if(!cloudOnline)return;try{await cloud('/prompts',{method:'POST',body:JSON.stringify({type:'prompt',title:p.name,content:p.template,description:p.short})});myPrompts=myPrompts.filter(x=>x!==p);await syncCloud();render()}catch{toast('Cloud save failed — kept on this computer')}}

// ═══ INIT ═══
function sig(){return clips.length+':'+(clips[0]?.id||'')+':'+clips.map(c=>c.slot||'').join('')}
async function init(){renderTabs();render();restoreWindowPos();await load();await loadBookmarks();await syncCloud();render()}
init();
let lastSig=sig();
setInterval(async()=>{await load();const s=sig();if(s!==lastSig&&(tab==='hotkeys'||tab==='history'||tab.startsWith('cat_'))&&!document.getElementById('modalBg').classList.contains('open'))render();lastSig=s},DESKTOP?5000:POLL_INTERVAL);
