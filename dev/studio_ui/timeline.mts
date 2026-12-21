import {sample, upsertKey} from './tracks.mts';

export const quantizeTime = seconds => Math.max(0, Math.round(seconds * 60) / 60);
export function moveKey(keys, from, to) {
  const key = keys.find(item => item.time === from);
  if (!key || !Number.isFinite(to)) return keys.map(item => ({...item}));
  return upsertKey(keys.filter(item => item.time !== from), quantizeTime(to), key.value);
}
export function nearestKey(tracks, time, direction) {
  const times = [...new Set(tracks.flatMap(track => track.keys.map(key => key.time)))].sort((a,b) => a-b);
  return direction < 0 ? [...times].reverse().find(value => value < time) ?? 0 : times.find(value => value > time) ?? time;
}
export function trackDuration(tracks) {
  const last = tracks.flatMap(track => (track.keys || []).map(key => key.time)).filter(Number.isFinite);
  return Math.max(6, ...last);
}

export function mountTimeline(root, {onSeek=()=>{}, onValue=()=>{}, onChange=()=>{}, onError=()=>{}}={}) {
  let data=[], selected=null, time=0, playing=false, frame=0, last=0, disposed=false;
  const el=(tag, cls, text) => { const node=document.createElement(tag); if(cls) node.className=cls; if(text!==undefined) node.textContent=text; return node; };
  root.classList.add('tl-root'); root.replaceChildren();
  const bar=el('div','tl-bar'), play=el('button','tl-button','▶'), start=el('button','tl-button','|◀'), prev=el('button','tl-button','◀|'), next=el('button','tl-button','|▶'), clock=el('span','tl-clock','00:00.00'), channel=el('span','tl-channel','No channel'), add=el('button','tl-button','◆ Key'), del=el('button','tl-button','Delete'), mode=el('select','tl-mode');
  for(const value of ['smooth','linear','step']) { const option=el('option','',value); option.value=value; mode.append(option); }
  bar.append(play,start,prev,next,clock,channel,add,del,mode);
  const ruler=el('div','tl-ruler'), canvas=el('div','tl-canvas'), lane=el('div','tl-lane'), head=el('div','tl-head'); canvas.append(lane,head); root.append(bar,ruler,canvas);
  const clone=tracks=>tracks.map(t=>({nodeId:t.nodeId,field:t.field,mode:t.mode||'linear',keys:(t.keys||[]).map(k=>({time:k.time,value:k.value})).sort((a,b)=>a.time-b.time)}));
  const serial = () => clone(data.filter(track => track.keys.length));
  const timelineEnd = () => trackDuration(data);
  const targetTrack = () => selected && data.find(t => t.nodeId === selected.nodeId && t.field === selected.field);
  for (const [button, title] of [[play,'Play or pause'],[start,'Start'],[prev,'Previous key'],[next,'Next key'],[add,'Add key'],[del,'Remove key'],[mode,'Interpolation']]) {
    button.type === 'submit' && (button.type='button');
    button.title=title;
    button.setAttribute('aria-label',title);
  }
  function renderRuler() {
    const end=timelineEnd();
    ruler.setAttribute('aria-valuemax',String(end));
    ruler.replaceChildren();
    const step=Math.max(1,Math.ceil(end/12));
    for(let s=0;s<end;s+=step) {
      const tick=el('span','tl-tick',s+'s');
      tick.style.left=s/end*100+'%'; ruler.append(tick);
    }
    const last=el('span','tl-tick',Number.isInteger(end)?end+'s':end.toFixed(2)+'s');
    last.style.left='100%'; ruler.append(last);
  }
  ruler.tabIndex=0;
  ruler.setAttribute('role','slider');
  ruler.setAttribute('aria-label','Scene time');
  ruler.setAttribute('aria-valuemin','0');
  function showTime() {
    clock.textContent='00:'+time.toFixed(2).padStart(5,'0');
    ruler.setAttribute('aria-valuenow',time.toFixed(3));
    head.style.left=time/timelineEnd()*100+'%';
    del.disabled=!targetTrack()?.keys.some(k=>k.time===quantizeTime(time));
  }
  function at(e) {
    const rect=ruler.getBoundingClientRect(),end=timelineEnd();
    return quantizeTime(Math.max(0,Math.min(end,(e.clientX-rect.left)/Math.max(1,rect.width)*end)));
  }
  function redraw() {
    if (disposed) return;
    time=Math.min(time,timelineEnd());
    renderRuler();
    showTime();
    channel.textContent=selected ? selected.nodeId+' / '+selected.field : 'No channel';
    const track=targetTrack();
    mode.value=track?.mode ?? 'linear';
    add.disabled=!selected;
    lane.replaceChildren();
    for(const key of track?.keys || []) {
      const marker=el('button','tl-key');
      marker.type='button';
      marker.setAttribute('aria-label',selected.field+' key '+key.time.toFixed(2));
      marker.style.left=key.time/timelineEnd()*100+'%';
      marker.title=key.time.toFixed(2)+'s · '+key.value;
      marker.onclick=e=>{ if (!e.detail) seek(key.time); };
      marker.onpointerdown=e=>{
        e.stopPropagation();
        marker.setPointerCapture(e.pointerId);
        marker.onpointermove=ev=>{ marker.style.left=at(ev)/timelineEnd()*100+'%'; };
        marker.onpointercancel=redraw;
        marker.onpointerup=ev=>{
          const to=at(ev);
          if (to!==key.time) {
            track.keys=moveKey(track.keys,key.time,to);
            commit();
          }
          redraw(); seek(to);
        };
      };
      lane.append(marker);
    }
  }
  function seek(value) {
    if (disposed||!Number.isFinite(value)) return;
    time=Math.max(0,Math.min(timelineEnd(),value));
    showTime();
    try {
      onSeek(time);
      for (const track of data) {
        const value=sample(track.keys,time,track.mode);
        if (value!==null) onValue(track.nodeId,track.field,value);
      }
    } catch (e) { onError(e); }
  }
  function commit() { if (!disposed) try { onChange(serial()); } catch(e) { onError(e); } }
  function pause() { playing=false; cancelAnimationFrame(frame); play.textContent='▶'; }
  function tick(now) {
    if (disposed||!playing) return;
    if (last) seek(time+(now-last)/1000);
    last=now;
    if (time>=timelineEnd()) pause(); else frame=requestAnimationFrame(tick);
  }
  play.onclick=()=>{
    if (playing) { pause(); return; }
    if (time>=timelineEnd()) seek(0);
    playing=true; play.textContent='Ⅱ'; last=0; frame=requestAnimationFrame(tick);
  };
  start.onclick=()=>seek(0);
  prev.onclick=()=>seek(nearestKey(data,time,-1));
  next.onclick=()=>seek(nearestKey(data,time,1));
  add.onclick=()=>{
    if (!selected) return;
    let track=targetTrack();
    if (!track) {
      track={nodeId:selected.nodeId,field:selected.field,mode:mode.value,keys:[]};
      data.push(track);
    }
    track.keys=upsertKey(track.keys,quantizeTime(time),selected.value);
    redraw(); commit();
  };
  del.onclick=()=>{
    const track=targetTrack();
    if (track) {
      track.keys=track.keys.filter(k=>k.time!==quantizeTime(time));
      redraw(); commit();
    }
  };
  mode.onchange=()=>{const t=targetTrack(); if(t) {t.mode=mode.value;commit();seek(time);}};
  function scrub(e) {
    if (e.target.closest('.tl-key')) return;
    pause();
    const element=e.currentTarget;
    element.setPointerCapture(e.pointerId);
    element.onpointermove=ev=>{ if (element.hasPointerCapture(ev.pointerId)) seek(at(ev)); };
    seek(at(e));
  }
  ruler.onpointerdown=canvas.onpointerdown=scrub;
  ruler.onkeydown=e=>{
    if (e.key!=='ArrowLeft'&&e.key!=='ArrowRight') return;
    e.preventDefault();
    seek(quantizeTime(time+(e.key==='ArrowLeft'?-1:1)/60));
  };
  redraw();
  return {
    target(nodeId,field,value) {
      if (disposed||!Number.isFinite(value)) return;
      if (selected?.nodeId===nodeId && selected.field===field) { selected.value=value; return; }
      selected={nodeId,field,value}; redraw();
    },
    replace(tracks) { if(!disposed) {pause(); data=clone(tracks); time=Math.min(time,timelineEnd()); redraw();} },
    tracks:serial, seek, pause,
    dispose() { if(!disposed) {disposed=true; pause(); root.replaceChildren();root.classList.remove('tl-root');} },
  };
}
