import {clock,size} from './media.js';

export function record({$,player,state,details,controls,readyFile,filename,busy}) {
  state('点击后由 Chrome 询问要共享的标签页。达到约 512 MB 时自动停止。');
  controls('start');
  $('start').textContent='选择标签页并录制';
  $('start').onclick=async()=>{
    let stream, timer;
    controls();
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video:true,audio:true,selfBrowserSurface:'exclude',monitorTypeSurfaces:'exclude',
        surfaceSwitching:'exclude',preferCurrentTab:false
      });
      const [video]=stream.getVideoTracks();
      if (video.getSettings().displaySurface!=='browser') throw Error('请只选择浏览器标签页。');
      const sound=stream.getAudioTracks().length>0;
      const mimeType = ['video/mp4;codecs=avc1.42E01E'+(sound?',mp4a.40.2':''),'video/webm;codecs=vp8'+(sound?',opus':''),'video/webm'].find(t=>MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(stream,mimeType ? {mimeType} : {});
      const chunks=[];
      let bytes=0, stopped=false, elapsed=0, last=Date.now();
      const update=()=>details(clock((elapsed+(rec.state==='recording' ? Date.now()-last : 0))/1000)+' · '+size(bytes)+(sound?' · 含共享音频':' · 仅画面'));
      function stop() {
        if (stopped) return;
        stopped=true;
        if (rec.state!=='inactive') rec.stop();
        stream.getTracks().forEach(t=>t.stop());
      }
      rec.ondataavailable=e=>{
        if (e.data.size) { chunks.push(e.data); bytes+=e.data.size; }
        if (bytes>=512*1024*1024) stop();
      };
      let failed=false;
      rec.onerror=()=>{failed=true;stop();};
      rec.onstop=()=>{
        stop(); busy(false);clearInterval(timer);
        player.srcObject=null;
        details('');
        if (!bytes || failed) {state('录制失败或没有可保存的画面。',true); controls('start');return;}
        const type=chunks[0].type || rec.mimeType;
        $('settings').hidden=true;
        readyFile(new Blob(chunks,{type}),filename(type.startsWith('video/mp4')?'mp4':'webm'));
      };
      video.onended=stop;
      $('pause').textContent='暂停';
      $('pause').onclick=()=>{
        if(rec.state==='recording') {
          elapsed+=Date.now()-last;
          rec.pause();$('pause').textContent='继续';state('录制已暂停。');
        } else {
          last=Date.now();rec.resume();$('pause').textContent='暂停';state('正在录制…');
        }
      };
      $('finish').textContent='结束录制';
      $('finish').onclick=stop;
      player.muted=true;player.hidden=false;player.srcObject=stream;
      player.play().catch(()=>{});
      rec.start(1000);busy(true);
      timer=setInterval(update,500);
      state(sound?'正在录制画面和共享音频…':'正在录制画面，未共享音频。');
      controls('pause','finish');
    } catch(e) {
      stream?.getTracks().forEach(t=>t.stop());
      busy(false);clearInterval(timer);
      state(e.name==='NotAllowedError'?'没有开始录制。':e.message,true);
      controls('start');
    }
  };
}
