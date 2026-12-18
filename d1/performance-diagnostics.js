// Opt-in local benchmark. No network, no ROM data, no GPU synchronization stalls.
export function summarize(frames) {
  const times = frames.map(f=>f.dt).filter(t=>Number.isFinite(t)&&t>0);
  if (!times.length) return {fps:null,low1:null,p99:null};
  const sorted=times.slice().sort((a,b)=>a-b), count=Math.max(1,Math.ceil(times.length*.01));
  return {fps:1000*times.length/times.reduce((a,b)=>a+b,0),
    low1:1000*count/sorted.slice(-count).reduce((a,b)=>a+b,0),
    p99:sorted[Math.ceil(sorted.length*.99)-1]};
}
export function mountDiagnostics(panel,getRenderer) {
  if (!panel) return;
  const card=document.createElement('section');card.style.cssText='padding:12px;grid-column:1/-1;min-width:0';
  card.innerHTML=`<h3>Performance &amp; Benchmark (Experimental)</h3>
  <p>Records rendered frames locally for up to 20 minutes or 100,000 frames. Export before reloading.</p>
  <label>Session / track <input data-label maxlength="100" placeholder="Beginner Day / Cool"></label>
  <label>Temperature before (optional, measured externally) <input data-before type="number" min="0" max="100" step="0.1"></label>
  <label>Temperature after (optional, measured externally) <input data-after type="number" min="0" max="100" step="0.1"></label>
  <label><input data-overlay type="checkbox"> Performance overlay</label>
  <p><button type="button" data-start>Start benchmark</button> <button type="button" data-stop disabled>Stop benchmark</button> <button type="button" data-export disabled>Export JSON log</button> <button type="button" data-mark disabled>Mark scene</button></p>
  <label>Scene marker <input data-marker maxlength="100" placeholder="Aquarium entry"></label>
  <pre data-status style="white-space:pre-wrap">Ready. Diagnostics off.</pre>
  <small>CPU timings measure JS render submission, not emulation or GPU execution. Temperature and GPU execution time are unavailable.</small>`;
  panel.append(card);const q=k=>card.querySelector(`[data-${k}]`);
  const hud=document.createElement('pre');hud.hidden=true;hud.style.cssText='position:fixed;left:8px;top:8px;z-index:9999;pointer-events:none;background:#000c;color:white;padding:6px;font:11px monospace;margin:0;max-width:90vw';document.body.append(hud);
  let active=false,attached=null,frames=[],events=[],recent=[],last=null,start=0,startedAt='',endedAt='',timer=null,reason='',metadata=null;
  const number=k=>{const v=q(k).value.trim(),n=Number(v);return v&&Number.isFinite(n)&&n>=0&&n<=100?n:null;};
  function detach(){if(attached?.performanceProbe===record)attached.performanceProbe=null;attached=null;}
  function stop(why='user'){active=false;reason=why;endedAt=new Date().toISOString();q('start').disabled=false;q('stop').disabled=true;q('mark').disabled=true;q('export').disabled=!frames.length;sync();}
  function record(f){const now=f.now;if(document.hidden){last=null;return;}const dt=last===null?null:now-last;last=now;const row={...f,elapsedMs:active?now-start:null,dt};recent.push(row);if(recent.length>240)recent.shift();if(active){frames.push(row);if(frames.length>=100000||now-start>=1200000)stop('limit');}}
  function paint(){const r=getRenderer();if(r!==attached){detach();last=null;if(r){attached=r;r.performanceProbe=record;}}if(active&&performance.now()-start>=1200000)stop('limit');const s=summarize(recent),f=recent.at(-1);const fmt=n=>n===null||!Number.isFinite(n)?'--':n.toFixed(1);const text=`${active?'Recording':'Monitor'} | ${frames.length} frames\nFPS ${fmt(s.fps)} | 1% low ${fmt(s.low1)} | p99 ${fmt(s.p99)} ms`+(f?`\nCPU ${fmt(f.cpuMs)} ms | draws ${f.draws} | vertices ${f.vertices}\n3D ${f.width}x${f.height} | target ${f.targetWidth}x${f.targetHeight}\nTargets + draw buffer ~${fmt((f.targetBytes+f.drawBufferBytes)/1048576)} MiB | ${f.energy}`:'');q('status').textContent=text;hud.textContent=text;}
  function sync(){hud.hidden=!q('overlay').checked;if(active||q('overlay').checked){if(timer===null){timer=setInterval(paint,250);paint();}}else{clearInterval(timer);timer=null;detach();last=null;}}
  q('overlay').onchange=sync;
  q('start').onclick=()=>{if(active)return;frames=[];events=[];recent=[];last=null;start=performance.now();startedAt=new Date().toISOString();endedAt='';metadata={version:'1.13',label:q('label').value,temperatureBeforeC:number('before'),userAgent:navigator.userAgent,screen:{width:screen.width,height:screen.height,pixelRatio:devicePixelRatio}};active=true;q('start').disabled=true;q('stop').disabled=false;q('mark').disabled=false;q('export').disabled=true;sync();};
  q('stop').onclick=()=>stop();
  q('mark').onclick=()=>{if(active&&events.length<2000)events.push({elapsedMs:performance.now()-start,label:q('marker').value||'Scene marker'});};
  document.addEventListener('visibilitychange',()=>{last=null;if(active&&events.length<2000)events.push({elapsedMs:performance.now()-start,event:document.hidden?'hidden':'visible'});});
  q('export').onclick=()=>{if(active||!frames.length)return;const data={metadata,startedAt,endedAt,reason,temperatureAfterC:number('after'),summary:summarize(frames),events,frames,limitations:['Rendered-frame cadence, not display FPS','CPU submission only; no GPU timestamp or thermal sensor','GPU bytes estimate includes only color/depth targets and draw uniform buffer']};const url=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='scud-benchmark-'+startedAt.replace(/[:.]/g,'-')+'.json';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);};
}
