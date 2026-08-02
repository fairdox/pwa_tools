'use strict';

const $ = (selector) => document.querySelector(selector);
const ui = {
  averageBpm: $('#averageBpm'), instantBpm: $('#instantBpm'), confidence: $('#confidence'),
  averageLabel: $('#averageLabel'), instantLabel: $('#instantLabel'), averageInterval: $('#averageInterval'),
  peakCount: $('#peakCount'), statusText: $('#statusText'), statusDot: $('#statusDot'),
  startButton: $('#startButton'), resetButton: $('#resetButton'), sensitivity: $('#sensitivity'),
  sensitivityValue: $('#sensitivityValue'), minBpm: $('#minBpm'), maxBpm: $('#maxBpm'),
  averageWindow: $('#averageWindow'), windowValue: $('#windowValue'), adaptiveThreshold: $('#adaptiveThreshold'),
  fastPickingMode: $('#fastPickingMode'), modeHint: $('#modeHint'), spacingControl: $('#spacingControl'),
  minimumSpacing: $('#minimumSpacing'), spacingValue: $('#spacingValue'),
  scope: $('#scope'), installButton: $('#installButton'), audioFile: $('#audioFile'),
  audioPlayer: $('#audioPlayer'), fileControls: $('#fileControls'), fileName: $('#fileName'),
  analyzeFileButton: $('#analyzeFileButton')
};

const state = {
  running:false, mode:null, audioContext:null, analyser:null, source:null, stream:null,
  highPass:null, lowPass:null, samples:null, animationId:null, lastPeakTime:null,
  armed:true, intervals:[], peaks:[], levelHistory:[], noiseFloor:0.01,
  envelope:0, fastEnvelope:0, slowEnvelope:0, previousAttackEnergy:0,
  peakCount:0, deferredInstallPrompt:null, fileUrl:null
};

const clamp = (v,min,max) => Math.min(max,Math.max(min,v));
function median(values){ if(!values.length)return 0; const a=[...values].sort((x,y)=>x-y),m=Math.floor(a.length/2); return a.length%2?a[m]:(a[m-1]+a[m])/2; }
function robustAverage(values){
  if(!values.length)return 0;
  const c=median(values), mad=median(values.map(v=>Math.abs(v-c)))||0.0001;
  const filtered=values.filter(v=>Math.abs(v-c)<=Math.max(3*mad,c*0.18));
  const usable=filtered.length>=2?filtered:values;
  return usable.reduce((s,v)=>s+v,0)/usable.length;
}
function isFastMode(){ return ui.fastPickingMode.checked; }

function getGeneralLimits(){
  let min=clamp(Number(ui.minBpm.value)||40,20,240), max=clamp(Number(ui.maxBpm.value)||220,30,300);
  if(max<=min)max=min+10;
  return {min,max,minInterval:60/max,maxInterval:60/min};
}
function getGeneralThresholds(){
  const s=Number(ui.sensitivity.value)/100;
  const fixed=0.30-s*0.24, adaptive=state.noiseFloor*(4.8-s*2.4)+0.012;
  const high=ui.adaptiveThreshold.checked?Math.max(fixed*0.35,adaptive):fixed;
  return {high:clamp(high,0.015,0.55),low:clamp(high*0.52,0.008,0.30)};
}
function getFastThreshold(){
  const s=Number(ui.sensitivity.value)/100;
  const base=0.024-s*0.020; // 0.024 to 0.004
  return clamp(Math.max(base,state.noiseFloor*(1.6-s*0.6)),0.003,0.04);
}
function calculateRms(data){
  let sum=0,peak=0;
  for(let i=0;i<data.length;i++){ const x=(data[i]-128)/128; sum+=x*x; peak=Math.max(peak,Math.abs(x)); }
  return {rms:Math.sqrt(sum/data.length),peak};
}
function detectionTime(){ return state.mode==='file'?ui.audioPlayer.currentTime:state.audioContext.currentTime; }

function registerGeneralPeak(time,strength){
  const limits=getGeneralLimits();
  if(state.lastPeakTime!==null){
    let interval=time-state.lastPeakTime;
    if(interval<limits.minInterval*0.72)return false;
    const bpm=60/interval;
    if(bpm>=limits.min&&bpm<=limits.max){ addInterval(interval); ui.instantBpm.textContent=Math.round(bpm); }
    else if(interval>limits.maxInterval*1.5) resetDetectionState(false);
  }
  completePeak(time,strength); return true;
}
function registerFastPeak(time,strength){
  const minimumSpacing=Number(ui.minimumSpacing.value)/1000;
  if(state.lastPeakTime!==null){
    const interval=time-state.lastPeakTime;
    if(interval<minimumSpacing)return false;
    // Reject implausibly long gaps from the rolling speed average, but keep as a new anchor.
    if(interval<=0.60){
      addInterval(interval);
      const notesPerMinute=60/interval;
      ui.instantBpm.textContent=Math.round(notesPerMinute);
    } else {
      state.intervals=[];
    }
  }
  completePeak(time,strength); return true;
}
function addInterval(interval){
  state.intervals.push(interval);
  const size=Number(ui.averageWindow.value);
  if(state.intervals.length>size)state.intervals.shift();
  updateAverageReadout();
}
function completePeak(time,strength){
  state.lastPeakTime=time; state.peakCount++; ui.peakCount.textContent=String(state.peakCount);
  state.peaks.push({time:performance.now(),strength});
}
function updateAverageReadout(){
  if(!state.intervals.length)return;
  const avgInterval=robustAverage(state.intervals);
  const eventRate=60/avgInterval;
  if(isFastMode()){
    ui.averageBpm.textContent=(eventRate/4).toFixed(1); // sixteenth-note BPM
    ui.averageInterval.textContent=`${Math.round(avgInterval*1000)} ms`;
  } else {
    ui.averageBpm.textContent=Math.round(eventRate);
  }
  if(state.intervals.length<2){ui.confidence.textContent='20%';return;}
  const rates=state.intervals.map(v=>60/v),center=median(rates);
  const err=rates.reduce((s,v)=>s+Math.abs(v-center),0)/rates.length;
  const consistency=clamp(1-err/Math.max(center*0.12,1),0,1);
  const samples=clamp(state.intervals.length/Number(ui.averageWindow.value),0,1);
  ui.confidence.textContent=`${clamp(Math.round(100*(0.25+0.75*consistency)*samples),0,100)}%`;
}

function analyzeFrame(timestamp){
  if(!state.running||!state.analyser)return;
  state.analyser.getByteTimeDomainData(state.samples);
  const {rms,peak}=calculateRms(state.samples), now=detectionTime();

  if(isFastMode()){
    // Two envelope followers: fast reacts to the pick transient, slow follows sustained string energy.
    state.fastEnvelope += (rms-state.fastEnvelope)*(rms>state.fastEnvelope?0.72:0.16);
    state.slowEnvelope += (rms-state.slowEnvelope)*0.055;
    const attackEnergy=Math.max(0,state.fastEnvelope-state.slowEnvelope);
    const attackRise=attackEnergy-state.previousAttackEnergy;
    state.previousAttackEnergy=attackEnergy;
    if(attackEnergy<0.004) state.noiseFloor=state.noiseFloor*0.99+attackEnergy*0.01;
    const threshold=getFastThreshold();
    const minRise=threshold*0.16;
    if(attackEnergy>=threshold && attackRise>=minRise) registerFastPeak(now,peak);
    state.envelope=attackEnergy;
    pushHistory(timestamp,attackEnergy,threshold);
  } else {
    state.envelope += (rms-state.envelope)*(rms>state.envelope?0.70:0.10);
    const thresholds=getGeneralThresholds();
    if(state.envelope<thresholds.high*0.75) state.noiseFloor=state.noiseFloor*0.985+state.envelope*0.015;
    if(state.armed&&state.envelope>=thresholds.high){ registerGeneralPeak(now,peak); state.armed=false; }
    else if(!state.armed&&state.envelope<=thresholds.low) state.armed=true;
    pushHistory(timestamp,state.envelope,thresholds.high);
  }
  drawScope(timestamp);
  state.animationId=requestAnimationFrame(analyzeFrame);
}
function pushHistory(timestamp,envelope,threshold){
  state.levelHistory.push({time:timestamp,envelope,threshold});
  const cutoff=timestamp-6000;
  while(state.levelHistory.length&&state.levelHistory[0].time<cutoff)state.levelHistory.shift();
  while(state.peaks.length&&state.peaks[0].time<cutoff)state.peaks.shift();
}
function resizeCanvas(){
  const ratio=Math.min(devicePixelRatio||1,2),rect=ui.scope.getBoundingClientRect();
  const width=Math.max(1,Math.round(rect.width*ratio)),height=Math.max(1,Math.round(rect.height*ratio));
  if(ui.scope.width!==width||ui.scope.height!==height){ui.scope.width=width;ui.scope.height=height;}
  return {width,height,ratio};
}
function drawScope(now){
  const {width,height,ratio}=resizeCanvas(),ctx=ui.scope.getContext('2d');
  ctx.clearRect(0,0,width,height);ctx.fillStyle='#050914';ctx.fillRect(0,0,width,height);
  ctx.strokeStyle='rgba(255,255,255,.07)';ctx.lineWidth=ratio;
  for(let i=1;i<4;i++){const y=height*i/4;ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(width,y);ctx.stroke();}
  const xFor=t=>width-((now-t)/6000)*width;
  const scale=isFastMode()?0.06:0.35, yFor=v=>height-clamp(v/scale,0,1)*height;
  if(state.levelHistory.length>1){
    ctx.strokeStyle='#38bdf8';ctx.lineWidth=2*ratio;ctx.beginPath();
    state.levelHistory.forEach((p,i)=>{const x=xFor(p.time),y=yFor(p.envelope);i?ctx.lineTo(x,y):ctx.moveTo(x,y);});ctx.stroke();
    ctx.strokeStyle='rgba(251,113,133,.75)';ctx.lineWidth=ratio;ctx.setLineDash([5*ratio,5*ratio]);ctx.beginPath();
    state.levelHistory.forEach((p,i)=>{const x=xFor(p.time),y=yFor(p.threshold);i?ctx.lineTo(x,y):ctx.moveTo(x,y);});ctx.stroke();ctx.setLineDash([]);
  }
  ctx.strokeStyle='#22c55e';ctx.lineWidth=2*ratio;
  for(const p of state.peaks){const x=xFor(p.time);ctx.beginPath();ctx.moveTo(x,height);ctx.lineTo(x,height*.15);ctx.stroke();}
  ctx.fillStyle='rgba(255,255,255,.55)';ctx.font=`${12*ratio}px system-ui`;ctx.fillText('6 seconds',10*ratio,18*ratio);
}

function prepareAnalyzer(context){
  state.audioContext=context;
  state.analyser=context.createAnalyser();state.analyser.fftSize=2048;state.analyser.smoothingTimeConstant=0;
  state.samples=new Uint8Array(state.analyser.fftSize);
  state.armed=true;state.envelope=0;state.fastEnvelope=0;state.slowEnvelope=0;state.previousAttackEnergy=0;state.noiseFloor=0.003;
}
function connectSource(source){
  state.source=source;
  if(isFastMode()){
    state.highPass=state.audioContext.createBiquadFilter();state.highPass.type='highpass';state.highPass.frequency.value=65;state.highPass.Q.value=0.7;
    state.lowPass=state.audioContext.createBiquadFilter();state.lowPass.type='lowpass';state.lowPass.frequency.value=500;state.lowPass.Q.value=0.7;
    source.connect(state.highPass);state.highPass.connect(state.lowPass);state.lowPass.connect(state.analyser);
  } else source.connect(state.analyser);
}
async function startMicrophone(){
  if(state.running&&state.mode==='microphone'){stopCurrentInput();return;}
  stopCurrentInput();
  try{
    setStatus('Requesting microphone permission…',false);
    state.stream=await navigator.mediaDevices.getUserMedia({audio:{autoGainControl:false,echoCancellation:false,noiseSuppression:false,channelCount:1},video:false});
    const C=window.AudioContext||window.webkitAudioContext,context=new C();await context.resume();prepareAnalyzer(context);
    connectSource(context.createMediaStreamSource(state.stream));
    state.mode='microphone';state.running=true;updateButtons();setStatus(isFastMode()?'Listening for fast guitar attacks':'Listening to microphone peaks',true);
    state.animationId=requestAnimationFrame(analyzeFrame);
  }catch(error){console.error(error);setStatus(error.name==='NotAllowedError'?'Microphone permission was denied.':`Could not start microphone: ${error.message}`,false);stopCurrentInput();}
}
function attachAudioPlayerEvents(player){
  player.addEventListener('pause',()=>{if(state.mode==='file'&&state.running){stopCurrentInput(false);setStatus('Recording paused',false);}});
  player.addEventListener('ended',()=>{if(state.mode==='file'){stopCurrentInput(false);setStatus('Recording finished',false);}});
  player.addEventListener('seeking',()=>resetDetectionState());
}
function recreateAudioPlayer(){
  const old=ui.audioPlayer,replacement=document.createElement('audio');replacement.id='audioPlayer';replacement.controls=true;replacement.preload='metadata';replacement.src=state.fileUrl;
  replacement.currentTime=Number.isFinite(old.currentTime)?old.currentTime:0;old.replaceWith(replacement);ui.audioPlayer=replacement;attachAudioPlayerEvents(replacement);
}
async function startFileAnalysis(){
  if(!state.fileUrl)return;
  if(state.running&&state.mode==='file'){ui.audioPlayer.pause();return;}
  stopCurrentInput(false);recreateAudioPlayer();
  try{
    const C=window.AudioContext||window.webkitAudioContext,context=new C();await context.resume();prepareAnalyzer(context);
    connectSource(context.createMediaElementSource(ui.audioPlayer));state.analyser.connect(context.destination);
    state.mode='file';state.running=true;resetDetectionState();updateButtons();setStatus(isFastMode()?'Analyzing fast guitar attacks':'Analyzing local recording',true);
    await ui.audioPlayer.play();state.animationId=requestAnimationFrame(analyzeFrame);
  }catch(error){console.error(error);setStatus(`Could not play recording: ${error.message}`,false);stopCurrentInput(false);}
}
function stopCurrentInput(pauseFile=true){
  state.running=false;if(state.animationId)cancelAnimationFrame(state.animationId);state.animationId=null;
  if(state.stream)for(const track of state.stream.getTracks())track.stop();state.stream=null;
  if(pauseFile&&state.mode==='file')ui.audioPlayer.pause();
  for(const node of [state.source,state.highPass,state.lowPass,state.analyser]){if(node){try{node.disconnect();}catch(_){}}}
  if(state.audioContext&&state.audioContext.state!=='closed')state.audioContext.close().catch(console.error);
  state.audioContext=null;state.analyser=null;state.source=null;state.highPass=null;state.lowPass=null;state.samples=null;state.mode=null;updateButtons();
}
function resetDetectionState(clearVisual=true){
  state.lastPeakTime=null;state.intervals=[];state.peaks=[];state.peakCount=0;state.armed=true;state.fastEnvelope=0;state.slowEnvelope=0;state.previousAttackEnergy=0;
  if(clearVisual)state.levelHistory=[];
  ui.averageBpm.textContent='—';ui.instantBpm.textContent='—';ui.averageInterval.textContent='—';ui.confidence.textContent='0%';ui.peakCount.textContent='0';
}
function updateModeUI(){
  const fast=isFastMode();
  document.querySelectorAll('.fast-only').forEach(el=>el.classList.toggle('hidden',!fast));
  ui.spacingControl.classList.toggle('hidden',!fast);
  ui.averageLabel.textContent=fast?'16th-note tempo':'Average BPM';
  ui.instantLabel.textContent=fast?'Instant notes/min':'Instant BPM';
  ui.modeHint.textContent=fast?'Target: 126 BPM sixteenths = 504 notes/min, about 119 ms between attacks. Filter: 65–500 Hz.':'General-purpose amplitude peak detection.';
  ui.windowValue.textContent=`${ui.averageWindow.value} ${fast?'notes':'events'}`;
  resetDetectionState();
}
function updateButtons(){
  const mic=state.running&&state.mode==='microphone',file=state.running&&state.mode==='file';
  ui.startButton.textContent=mic?'Stop microphone':'Start microphone';ui.startButton.classList.toggle('running',mic);
  ui.analyzeFileButton.textContent=file?'Pause analysis':'Play and analyze recording';ui.analyzeFileButton.classList.toggle('running',file);
}
function setStatus(text,running){ui.statusText.textContent=text;ui.statusDot.classList.toggle('running',running);}

ui.startButton.addEventListener('click',startMicrophone);ui.analyzeFileButton.addEventListener('click',startFileAnalysis);ui.resetButton.addEventListener('click',()=>resetDetectionState());
ui.audioFile.addEventListener('change',()=>{stopCurrentInput();resetDetectionState();if(state.fileUrl)URL.revokeObjectURL(state.fileUrl);const file=ui.audioFile.files?.[0];if(!file){ui.fileControls.classList.add('hidden');return;}state.fileUrl=URL.createObjectURL(file);ui.audioPlayer.src=state.fileUrl;ui.fileName.textContent=`${file.name} — analyzed locally`;ui.fileControls.classList.remove('hidden');setStatus('Recording loaded; press Play and analyze recording',false);});
attachAudioPlayerEvents(ui.audioPlayer);
ui.fastPickingMode.addEventListener('change',()=>{if(state.running)stopCurrentInput();updateModeUI();});
ui.sensitivity.addEventListener('input',()=>ui.sensitivityValue.textContent=`${ui.sensitivity.value}%`);
ui.minimumSpacing.addEventListener('input',()=>ui.spacingValue.textContent=`${ui.minimumSpacing.value} ms`);
ui.averageWindow.addEventListener('input',()=>{ui.windowValue.textContent=`${ui.averageWindow.value} ${isFastMode()?'notes':'events'}`;const size=Number(ui.averageWindow.value);if(state.intervals.length>size)state.intervals=state.intervals.slice(-size);updateAverageReadout();});
ui.minBpm.addEventListener('change',()=>resetDetectionState());ui.maxBpm.addEventListener('change',()=>resetDetectionState());
window.addEventListener('resize',()=>drawScope(performance.now()));window.addEventListener('pagehide',()=>{stopCurrentInput();if(state.fileUrl)URL.revokeObjectURL(state.fileUrl);});
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();state.deferredInstallPrompt=e;ui.installButton.classList.remove('hidden');});
ui.installButton.addEventListener('click',async()=>{if(!state.deferredInstallPrompt)return;state.deferredInstallPrompt.prompt();await state.deferredInstallPrompt.userChoice;state.deferredInstallPrompt=null;ui.installButton.classList.add('hidden');});
window.addEventListener('appinstalled',()=>{state.deferredInstallPrompt=null;ui.installButton.classList.add('hidden');});
if('serviceWorker'in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(console.error));
updateModeUI();drawScope(performance.now());
