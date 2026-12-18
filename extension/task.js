import {alarmName,canRetryDownload} from './retry.js';
import { outputSize, enhanceVideo } from './enhance.js';
import { SegmentPlayer, localParts } from './playback.js';
import { Job, AccessError } from './engine.js';
import { clock, size, kind, cleanStem } from './media.js';

if (window.frameElement) document.documentElement.classList.add('embedded');
const $ = id=>document.getElementById(id);
const bar = document.querySelector('progress');
const player = $('player'), settings = $('settings');
const key = location.hash.slice(1);
const item = key.startsWith('job-') && (await chrome.storage.session.get(key))[key];
const controls = (...ids) => {
  for (const button of document.querySelectorAll('.controls button')) button.hidden = !ids.includes(button.id);
};
function state(text, error=false) {
  $('state').textContent = text;
  $('state').className = error ? 'error' : '';
}
function details(text) {
  $('details').hidden = !text;
  $('details').textContent = text;
}
function setup(title, tag, note) {
  document.title = title+' · 拾片';
  $('title').textContent = title;
  $('tag').textContent = tag;
  $('host').textContent = item.url ? new URL(item.url).host : '仅在本机处理';
  if (note) $('note').textContent = note;
}
function filename(ext) {
  return (cleanStem($('name').value) || cleanStem(item.name) || '拾片视频') + '.' + ext;
}

function nameOnly() {
  settings.hidden = settings.disabled = false;
  for (const id of ['qualityRow','audioRow','formatRow','diskRow']) $(id).hidden = true;
}
let running = false, job, resultUrl, plan, audio = [], requestedId;
let segmentPlayer, playbackUrl;
let localFile, localUrl, unsaved=false, savedFile=false;
const direct=item?.mode==='preview', local=item?.mode==='local';
function syncTask() {
  if (!window.frameElement) return;
  const message=$('state').textContent;
  const progress=bar.hidden ? null : bar.hasAttribute('value') ? bar.value : 'waiting';
  const label = !$('network').hidden ? (job.paused?'已暂停':'等待重试 '+remaining()) :
    $('state').className==='error' ? '需要处理' :
    item?.mode==='watch' ? message || '本地播放' :
    savedFile ? '已保存' : unsaved ? '待保存' :
    (running || !bar.hidden) ? message.split(/[，。…]/)[0] || '处理中' :
    message==='已取消。' ? '已取消' : '待开始';
  const percent=Number.isFinite(progress) && !label.includes('%') ? ' '+Math.floor(progress*100)+'%' : '';
  window.frameElement.dispatchEvent(new CustomEvent('taskchange',{detail:{
    busy:running || !!job?.retryGate.pending,unsaved,name:cleanStem($('name').value),label:label+percent,progress
  }}));
}
const observer=new MutationObserver(syncTask);
observer.observe($('state'),{childList:true});
observer.observe(bar,{attributes:true});
$('name').addEventListener('input',syncTask);

window.addEventListener('beforeunload',e=>{ if (running) {e.preventDefault(); e.returnValue=true;} });
window.addEventListener('pagehide',()=>{job?.cancel(); stopSegments();});
$('history').onclick = ()=>chrome.tabs.create({url:chrome.runtime.getURL('task.html#history')});
function stopSegments() {
  segmentPlayer?.close();
  segmentPlayer=null;
  $('buffer').hidden=true;
  $('buffer').textContent='';
}
function beginSegments(count, offline=false) {
  stopSegments();
  player.hidden=true;
  player.onerror=player.onloadedmetadata=null;
  segmentPlayer=new SegmentPlayer(player,count,(message,failed)=>{
    $('buffer').hidden=false;
    const label=failed ? (offline?'切片无法播放，请检查初始化文件、顺序或编码。':'此片源暂时无法边下边播，下载会继续。') :
      (offline?'本地播放':'边下边播 · 原画')+' · '+message;
    if (failed && item?.mode==='watch') state('播放失败',true);
    if ($('buffer').textContent!==label) $('buffer').textContent=label;
  });
  return segmentPlayer;
}
// 将临时预览换成最终成片，继续原播放位置，不在已切走的任务中自动出声。
function playResult(url) {
  const resume=(segmentPlayer || direct || local) && !player.hidden && !player.ended;
  const time=resume ? player.currentTime : 0;
  const playing=resume && !player.paused;
  const rate=player.playbackRate;
  stopSegments();
  player.onerror=null;
  player.srcObject=null;
  player.onloadedmetadata=()=>{
    player.onloadedmetadata=null;
    if (time>0 && time<player.duration) player.currentTime=time;
    player.playbackRate=rate;
    if (playing && !window.frameElement?.hidden) player.play().catch(()=>{});
  };
  player.src=url;
  player.hidden=false;
}
function watchFiles() {
  $('watchRow').hidden=false;
  $('watchFile').onchange=()=>{
    const files=Array.from($('watchFile').files);
    if (!files.length) return;
    stopSegments();
    if (playbackUrl) URL.revokeObjectURL(playbackUrl);
    player.onerror=null;
    player.pause();
    player.removeAttribute('src');
    player.hidden=true;
    const name=files[0].name+(files.length>1?' 等 '+files.length+' 个文件':'');
    if (item?.mode==='watch') {
      $('name').value=name;
      $('title').textContent=name;
      state('正在打开…');
    }
    try {
      const parts=localParts(files);
      if (item?.mode==='watch') {
        player.onplaying=()=>state('正在播放');
        player.onpause=()=>state(player.ended?'播放结束':'已暂停');
        player.onended=()=>state('播放结束');
        state('待播放');
      }
      if (parts) {
        const stream=beginSegments(1,true);
        for (const part of parts) stream.push(0,part.blob,part);
        stream.finish();
      } else {
        player.onerror=()=>{
          $('buffer').hidden=false;
          if (item?.mode==='watch') state('播放失败',true);
          $('buffer').textContent='浏览器无法播放这个文件，请检查视频格式。';
        };
        player.src=playbackUrl=URL.createObjectURL(files[0]);
        player.hidden=false;
      }
    } catch (e) {
      $('buffer').hidden=false;
      $('buffer').textContent=e.message;
      if (item?.mode==='watch') state('请选择文件',true);
    }
    $('watchFile').value='';
  };
}
async function historyPage() {
  setup('下载记录','LOCAL','显示 Chrome 最近 200 条下载中由拾片下载接口创建的任务。大文件直接写入和页面 Blob 保存不在此列表。');
  $('history').hidden = true;
  watchFiles();
  const recent = $('recent');
  recent.hidden = false;
  const entries = (await chrome.downloads.search({limit:200,orderBy:['-startTime']}))
    .filter(e=>e.byExtensionId === chrome.runtime.id);
  const scheduled=await chrome.storage.session.get(entries.map(entry=>alarmName(entry.id)));
  for (const entry of entries) {
    const row=document.createElement('article'), name=document.createElement('span');
    name.textContent = entry.filename.split(/[\\/]/).pop()+' · '+
      (entry.state==='complete' ? size(entry.fileSize) : entry.state==='interrupted' ? '已中断' : '下载中');
    row.append(name);
    const due=scheduled[alarmName(entry.id)];
    if (due && canRetryDownload(entry,chrome.runtime.id)) {
      const cancel=document.createElement('button');
      name.textContent+=' · '+new Date(due).toLocaleTimeString()+' 自动重试';
      cancel.textContent='停止重试';
      cancel.onclick=async()=>{
        await chrome.runtime.sendMessage({type:'stopRetry',id:entry.id});
        cancel.textContent='已停止重试';
        cancel.disabled=true;
        name.textContent=entry.filename.split(/[\\/]/).pop()+' · 已中断';
      };
      row.append(cancel);
      chrome.storage.session.onChanged.addListener(changes=>{
        if (changes[alarmName(entry.id)]?.oldValue && !changes[alarmName(entry.id)].newValue) {
          cancel.hidden=true;
          name.textContent=entry.filename.split(/[\\/]/).pop()+' · 重试状态已变化，重新打开下载记录查看';
        }
      });
    } else if (entry.exists && entry.state==='complete') {
      if (window.parent.findSavedTask?.(entry.id)) {
        const play=document.createElement('button');
        play.textContent='播放';
        play.onclick=()=>{
          const task=window.parent.findSavedTask(entry.id);
          if (task) task.play();
          else $('watchFile').click();
        };
        row.append(play);
      }
      const b=document.createElement('button');
      b.textContent='打开文件夹';
      b.onclick=()=>chrome.downloads.show(entry.id);
      row.append(b);
    }
    recent.append(row);
  }
  state(entries.length ? '' : '暂无下载记录。');
}
async function save(url, name) {
  savedFile=false;
  $('save').disabled = true;
  $('show').hidden = true;
  try {
    requestedId = await chrome.downloads.download({url,filename:name,saveAs:true,conflictAction:'uniquify'});
    state('已提交保存，请在下载完成前保持此页打开。');
    const [entry] = await chrome.downloads.search({id:requestedId});
    if (entry) saved(entry);
  } catch { state('未保存。可以重新选择保存位置。',true); }
  finally { $('save').disabled = false; }
}
function saved(entry) {
  const status=entry.state;
  if (status==='complete') {
    unsaved=false; savedFile=true;
    if (window.frameElement && resultUrl) window.frameElement.dataset.savedId=String(entry.id);
    state('已保存到本地。');
    $('show').hidden=false;
    $('show').onclick=()=>chrome.downloads.show(requestedId);
  } else if (canRetryDownload(entry,chrome.runtime.id)) {
    state('网络中断，约 2 分钟后重试。可在下载记录中停止重试。');
  } else if (status==='interrupted') state('保存已中断，可重新保存。',true);
  else if (!entry.paused) state('正在保存，请保持此页打开。');
}
chrome.downloads.onChanged.addListener(async e=>{
  if(e.id!==requestedId || (!e.state && !e.error)) return;
  const [entry]=await chrome.downloads.search({id:e.id});
  if (entry && e.id===requestedId) saved(entry);
});
function readyFile(blob, name) {
  unsaved=true;
  $('save').textContent='保存到本地';
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(blob);
  if (item.mode==='record') player.muted=false;
  playResult(resultUrl);
  state('已生成 '+name+' · '+size(blob.size)+'，请预览后保存。');
  // Chrome 会把 audio/mp4 的默认后缀改为 .mp4，保存时保留用户选择的 .m4a。
  const downloadUrl = name.endsWith('.m4a')
    ? URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream')) : resultUrl;
  $('save').onclick = ()=>save(downloadUrl,name);
  controls('save',window.showSaveFilePicker?'as':'');
  $('as').onclick = async ()=>{
    try {
      const handle = await window.showSaveFilePicker({suggestedName:name});
      const writable = await handle.createWritable();
      await blob.stream().pipeTo(writable);
      unsaved=false; savedFile=true;
      state('已写入 '+handle.name+'。');
    } catch (e) { state(e.name==='AbortError' ? '已取消另存。' : '无法写入，请换一个位置。',true); }
  };
}
function fill(id, choices) {
  $(id).replaceChildren(...choices.map((s,i)=>new Option(s,i)));
}
function selectAudio() {
  const v = plan.variants[$('quality').selectedIndex];
  audio = (plan.audio || []).filter(t=>t.group === v.group);
  fill('audio',audio.map(t=>t.label+(t.bitrate?' · '+Math.round(t.bitrate/1000)+' kbps':'')));
  $('audioRow').hidden = !audio.length;
  updateEffect();
}
function updateEffect() {
  const enabled=local || (direct ? kind(item)==='视频' : $('format').value==='mp4');
  $('effectRow').hidden=$('fpsRow').hidden=!enabled;
  const mode=enabled && $('effect').value;
  const fps=enabled && $('fps').value;
  const enhance=mode || fps;
  $('diskRow').hidden=!window.showSaveFilePicker || (direct && !enhance);
  if ($('diskRow').hidden) $('disk').checked=false;
  if (direct || local) {
    $('format').value=enhance || local ? 'mp4':'m4a';
    $('start').disabled=local && !enhance;
    $('start').textContent=enhance || local ? '增强并导出 MP4':'导出音频';
  }
  const res=plan?.variants[$('quality').selectedIndex]?.resolution || item.resolution || '';
  const [w,h]=player.videoWidth ? [player.videoWidth,player.videoHeight] : res.split('×').map(Number);
  let estimate='';
  if (enhance && w && h) {
    try {
      const {width,height}=outputSize(w,h,mode);
      estimate=w+'×'+h+' → '+width+'×'+height+'。';
    } catch(e) { estimate=e.message; }
  }
  $('estimate').textContent=enhance ? estimate+(fps ?
    '自动识别 30 / 60 fps，按原速补至 120 fps。快速运动可能出现重影，处理耗时和文件大小会增加。' :
    '本机逐帧处理，输出上限 1920×1080（竖屏反向）。耗时和文件大小可能增加。') :
    local ? '请开启画质增强或帧率增强。' : '画质和帧率增强可单独开启，也可同时使用。';
}
$('fps').onchange=updateEffect;
$('effect').onchange=updateEffect;
$('format').onchange=updateEffect;

function failure(error, retry) {
  bar.hidden = true;
  settings.disabled = !plan && !direct && !local;
  $('start').textContent = '重试';
  $('start').onclick = retry;
  if (error instanceof AccessError) {
    controls('grant','start');
    $('grant').onclick = async ()=>{
      if (await chrome.permissions.request({origins:[error.origin]})) retry();
    };
  } else controls('start',direct?'save':'');
  const reason = error.name === 'AbortError' ? '已取消。' :
    (error.message || '任务失败。').replace(/https?:\/\/[^\s]+/g,'媒体地址').slice(0,180);
  state(reason, error.name !== 'AbortError');
}
let countdownTimer;
function remaining() {
  return clock(Math.max(0,Math.ceil((job.retryGate.until-Date.now())/1000)));
}
function onRetry(until, access) {
  clearInterval(countdownTimer);
  $('network').hidden=!until;
  $('state').hidden=!!until;
  if (!until) { syncTask(); return; }
  $('cancel').hidden=false;
  if (job.total && !bar.hidden) {
    lastReport=0;
    report({live:!$('finish').hidden,elapsed:(performance.now()-job.started)/1000});
  }
  const current=job;
  $('now').onclick=()=>current.retryGate.wake();
  $('allow').hidden=!access;
  $('allow').onclick=async()=>{
    if (access && await chrome.permissions.request({origins:[access.origin]})) current.retryGate.wake();
  };
  const update=()=>{
    const reason=access ? '无法连接媒体站点，可能需要授权。' : '网络或服务器暂时不可用。';
    $('countdown').textContent=job.paused ? '已手动暂停，点击继续后才会重试。' :
      reason+remaining()+' 后自动重试，已完成的分片会保留。';
    $('now').disabled=$('allow').disabled=job.paused;
    syncTask();
  };
  update();
  countdownTimer=setInterval(update,1000);
}
async function load() {
  controls();
  state('正在解析播放列表…');
  job = new Job(undefined,window.parent.mediaPool,onRetry);
  try {
    const data = await job.playlist(item.url,item.format);
    plan = data.variants ? data : {variants:[data]};
    settings.hidden = settings.disabled = false;
    fill('quality',plan.variants.map((v,i)=>[v.resolution || (plan.variants.length===1?'原始画质':'画质 '+(i+1)),
      v.bitrate ? Math.round(v.bitrate/1000)+' kbps' : ''].filter(Boolean).join(' · ')));
    $('quality').onchange = selectAudio;
    selectAudio();
    $('start').textContent = '开始下载';
    $('start').onclick = run;
    state(data.live ? '直播将从当前可见分片开始。点击「结束并合并」收尾。' :
      data.duration ? '时长 '+clock(data.duration)+' · '+data.parts.length+' 个分片' : '选择画质和导出格式后开始下载。');
    controls('start');
  } catch(e) { job.cancel(); failure(e,load); }
}
let lastReport=0, reportTimer;
function report({live,elapsed}) {
  clearTimeout(reportTimer);
  const delay=120-(performance.now()-lastReport);
  if (!job.retryGate.pending && job.completed!==job.total && delay>0) {
    reportTimer=setTimeout(()=>report({live,elapsed:(performance.now()-job.started)/1000}),Math.ceil(delay));
    return;
  }
  lastReport=performance.now();
  const n = job.completed;
  if (!live) bar.value = n/job.total;
  details((live?'直播 · '+clock(elapsed):n+' / '+job.total+' 个文件')+'　'+size(job.bytes)+'　'+size(job.bytes/Math.max(.1,elapsed))+'/s　并发上限 '+job.limit+(job.retries?'　重试 '+job.retries+' 次':''));
}
async function run() {
  if (running) return;
  running = true;
  requestedId=undefined;
  savedFile=false;
  if (!direct && !local) player.pause();
  $('file').disabled=true;
  job = new Job(report,window.parent.mediaPool,onRetry);
  settings.disabled = true;
  const only = $('format').value==='m4a';
  const mode=only || $('effectRow').hidden ? '' : $('effect').value;
  const fps=only || $('fpsRow').hidden ? 0 : Number($('fps').value);
  const effect=mode || fps;
  const action=fps ? '补帧至 120 fps' : '增强画质';
  const name = filename(only?'m4a':'mp4');
  controls('cancel');
  bar.hidden = false;
  bar.removeAttribute('value');
  details('');
  try {
    const handle = $('disk').checked && await window.showSaveFilePicker({suggestedName:name});
    let blobs,dimensions='';
    const downloadStarted=performance.now();
    if (local) {
      if (!localFile) throw Error('请先选择视频。');
      blobs=[localFile];
    } else {
      state(direct?'正在读取视频…':'正在读取分片信息…');
      let tracks;
      if (direct) tracks = [{parts:[{url:item.url}]}];
      else {
        const video = plan.variants[$('quality').selectedIndex];
        const sound = audio[$('audio').selectedIndex];
        tracks = only && sound ? [sound] : [video,sound].filter(Boolean);
        tracks = await Promise.all(tracks.map(t=>t.parts && !t.live ? t : job.playlist(t.url)));
      }
      const live = tracks.some(t=>t.live);
      controls('cancel', live?'finish':'pause');
      $('pause').textContent = '暂停';
      state(live?'正在保存直播分片，结束后将合并已收集的内容。':'正在下载…');
      const stream=!only && !direct ? beginSegments(tracks.length) : null;
      if (stream) {
        settings.hidden=true;
        $('title').textContent=name;
        window.scrollTo(0,0);
      }
      blobs = await job.download(tracks,!!handle,stream && ((...args)=>stream.push(...args)));
      clearTimeout(reportTimer);
      stream?.finish();
    }
    const processStarted=performance.now();
    const downloadTime=((processStarted-downloadStarted)/1000).toFixed(1)+' 秒';
    state(effect?'正在'+action+'…':'正在本地合并，请保持此页打开…');
    controls('cancel');
    bar.value=0;
    const blob = effect ? await enhanceVideo(blobs,{mode,fps},handle,job.controller.signal,job.durations,update=>{
      if (update.dimensions) {
        const {w,h,width,height,rate}=update.dimensions;
        dimensions=w+'×'+h+' → '+width+'×'+height;
        if (rate) dimensions+=' · '+Number(rate.toFixed(2))+' → 120 fps';
        details(dimensions+' · H.264 / MP4');
      } else {
        bar.value=update.progress;
        state('正在'+action+' · '+Math.floor(update.progress*100)+'%');
      }
    }) : await job.merge(blobs,only,handle,p=>{bar.value=p;});
    const seconds=start=>((performance.now()-start)/1000).toFixed(1)+' 秒';
    const timing=(local?'':'下载 '+downloadTime+' · 最多同时请求 '+job.peak+' 个文件 · ')+(effect?action+' ':'合并 ')+seconds(processStarted);
    details((dimensions?dimensions+' · ':'')+timing+(job.retries?' · 重试 '+job.retries+' 次':''));
    bar.hidden = true;
    $('fileRow').hidden=true;
    settings.hidden=true;
    if (blob) readyFile(blob,name);
    else {
      savedFile=true;
      state('已写入 '+handle.name+'。');
      controls();
      try {
        const file=await handle.getFile();
        playResult(playbackUrl=URL.createObjectURL(file));
      } catch {
        stopSegments();
        state('已写入 '+handle.name+'。可从任务中心打开本地文件播放。');
      }
    }
  } catch (e) {
    if (segmentPlayer) {
      stopSegments();
      player.hidden=true;
      settings.hidden=false;
      $('title').textContent='选择画质与导出格式';
    }
    const cancelled = e.name==='ConversionCanceledError';
    job.cancel();
    failure(cancelled ? new DOMException('','AbortError') : e,run);
  } finally { clearTimeout(reportTimer); running=false; $('file').disabled=false; syncTask(); }
}
$('pause').onclick=()=>{
  job.paused=!job.paused;
  $('pause').textContent = job.paused?'继续':'暂停';
  state(job.paused?'已暂停派发新请求，当前分片将继续完成。':'正在下载…');
};
$('finish').onclick=()=>{job.stopLive=true; controls('cancel'); state('正在收尾…');};
$('cancel').onclick=()=>job.cancel();

function localVideo() {
  setup('本地视频增强','LOCAL','视频只在本机处理。增强会重新编码画面，无法恢复原片缺失的细节。');
  $('fileRow').hidden=false;
  state('选择一段视频，预览后导出增强版。');
  $('name').value='';
  $('effect').value='upscale';
  $('file').onchange=()=>{
    const file=$('file').files[0];
    if (!file || running) return;
    localFile=file;
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl=URL.createObjectURL(file);
    player.src=localUrl;
    player.hidden=false;
    player.onloadedmetadata=updateEffect;
    player.onerror=()=>state('Chrome 无法预览这个文件，仍可尝试导出。',true);
    nameOnly();
    $('name').value=Array.from(cleanStem(file.name)||'视频').slice(0,55).join('')+'-增强';
    updateEffect();
    state('');
    controls('start');
    $('start').onclick=run;
  };
}

function preview() {
  setup('媒体预览',kind(item),'可直接保存原文件、单独导出音频，或对低清视频进行增强后另存为 MP4。');
  player.hidden = false;
  player.src = item.url;
  player.onloadedmetadata=()=>{updateEffect();details([player.videoWidth ? player.videoWidth+'×'+player.videoHeight : '',
    Number.isFinite(player.duration) ? clock(player.duration) : ''].filter(Boolean).join(' · '));};
  player.onerror=()=>state('浏览器无法预览该资源，请检查视频来源。',true);
  nameOnly();
  state('');
  controls('save','start');
  $('save').textContent='保存原文件';
  $('save').onclick=()=>save(item.url,item.format ? filename(item.format) : cleanStem($('name').value).replace(/\./g,'_') || undefined);
  updateEffect();
  $('start').onclick=run;
}
if (key==='history' || item?.mode==='history') await historyPage();
else if (!item) state('任务已失效，请从原网页重新打开扩展。',true);
else if (local) localVideo();
else if (item.mode==='watch') {
  setup('播放本地视频或切片','LOCAL','文件只在本机读取。多选同一组 TS 将按文件名数字顺序播放。M4S 请同时选择初始化文件和对应切片。');
  $('name').value='';
  watchFiles();
  state('请选择文件');
}
else if (item.mode==='record') {
  setup('实时录制','REC','请选择获准录制的标签页，按需勾选共享标签页音频。只录制选定标签页，不使用麦克风。');
  nameOnly();
  $('name').value = cleanStem(item.name) || '拾片录制-'+Date.now();
  const {record} = await import('./record.js');
  record({$,player,state,details,controls,readyFile,filename,busy:value=>{running=value;syncTask();}});
} else {
  $('name').value = cleanStem(item.name) || '拾片视频';
  if (direct) preview();
  else {
    setup('选择画质与导出格式',kind(item),'下载开始后可播放已缓冲的原画。合并结束后切换到导出文件。请保持此页打开。普通模式最多接收 512 MB，合并后可预览并另存。较长视频建议勾选大文件模式。');
    if (!window.showSaveFilePicker) $('diskRow').hidden=true;
    await load();
  }
}
