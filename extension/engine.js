import { RetryGate } from './retry.js';
import { TransferPool, retryDelay, verifiedPart } from './transfer.js';
import { Input, BlobSource, ALL_FORMATS, Conversion, Output, Mp4OutputFormat,
  VideoSampleSink, VideoSampleSource, QUALITY_HIGH, BufferTarget, StreamTarget } from './vendor/mediabunny.min.mjs';
import { TARGET_FPS } from './interpolate.js';
import { enhancementOptions } from './enhance.js';
import { hls, dash, resolve } from './streams.js';

// 补帧走独立视频轨。显式配置高帧率编码，避免自动转换在运动估计之前先复制输入帧。
async function frameTrack(filter, input, output, includeAudio, signal, progress) {
  const {track,video,clock,width,height}=filter;
  const audio=includeAudio && await input.getPrimaryAudioTrack();
  const start=Math.max(0,await input.getFirstTimestamp(audio ? [track,audio] : [track]));
  const blocks=Math.ceil(width/16)*Math.ceil(height/16)*TARGET_FPS;
  // 按每秒的宏块数选择 AVC High Profile 的 Level。
  const level=blocks<=108000?'1f':blocks<=245760?'28':blocks<=522240?'2a':'34';
  let encoded=0;
  const source=new VideoSampleSource({
    codec:'avc',fullCodecString:'avc1.6400'+level,quality:QUALITY_HIGH,latencyMode:'quality',
    transform:{process:video.process},onEncodedPacket:()=>encoded++
  });
  // 有音画起点偏移或非整数帧片长时保留精细时间基，避免在封装阶段取整。
  const offset=(await track.getFirstTimestamp())-start;
  const exact=Math.abs(offset)<0.000001 && Math.abs(clock.length*TARGET_FPS-clock.total)<0.0001;
  output.addVideoTrack(source,exact ? {frameRate:TARGET_FPS} : {});
  return {
    start, audio,
    async execute() {
      for await (const sample of new VideoSampleSink(track).samples(start)) {
        try {
          signal.throwIfAborted();
          const end=sample.timestamp+sample.duration;
          if (end<=start) continue;
          sample.setDuration(end-Math.max(start,sample.timestamp));
          sample.setTimestamp(Math.max(0,sample.timestamp-start));
          await source.add(sample);
          progress(clock.index/clock.total);
        } finally { sample.close(); }
      }
      clock.verify();
      source.close();
    },
    verify() {
      if (encoded!==clock.total) throw Error('编码帧数与预期不符，已停止保存，请保留原帧率。');
    }
  };
}

export class AccessError extends Error {
  constructor(url) {
    const { protocol, hostname } = new URL(url);
    super('无法读取 ' + hostname + '。如果允许扩展访问这个站点，可授权后重试。');
    this.origin = protocol + '//' + hostname + '/*';
  }
}
const wait = ms => new Promise(r=>setTimeout(r,ms));
export class Job {
  controller = new AbortController();
  paused = false;
  stopLive = false;
  bytes = 0;
  completed = 0;
  total = 0;
  retries = 0;
  conversions = [];
  durations = [];
  parallel = 8;
  limit = 6;
  peak = 0;
  active = 0;
  reached = new Set();
  constructor(report = ()=>{}, pool=new TransferPool(), onRetry) {
    this.retryGate=new RetryGate(this.controller.signal,onRetry);
    this.report=report;
    this.pool=pool;
  }
  cancel() {
    this.controller.abort();
    for (const c of this.conversions) if (c.state === 'executing') c.cancel().catch(()=>{});
  }
  async ready() {
    while (!this.controller.signal.aborted && (this.paused || this.retryGate.pending)) {
      await (this.retryGate.pending || wait(150));
    }
    this.controller.signal.throwIfAborted();
  }
  async fetch(part, playlist=false) {
    const url = resolve(part.url);
    const headers = part.range ? {Range:'bytes='+part.range.start+'-'+part.range.end} : {};
    for (let attempt=0; ; ) {
      await this.ready();
      const lease=await this.pool.take(url,this.controller.signal);
      if (this.paused || this.retryGate.pending || this.controller.signal.aborted) { lease.release(); continue; }
      this.limit=lease.limit;
      this.peak=Math.max(this.peak,++this.active);
      let success=false,cooldown=0,serverDelay=0;
      const signal = AbortSignal.any([this.controller.signal,AbortSignal.timeout(playlist ? 20000 : 90000)]);
      try {
        const res = await fetch(url,{headers,signal,cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'});
        this.reached.add(new URL(url).origin);
        if (!res.ok) {
          await res.body?.cancel().catch(()=>{});
          const e = Error('HTTP ' + res.status + '，请检查地址是否过期或需要登录。');
          e.network = [408,429,500,502,503,504].includes(res.status);
          e.retry = e.network || res.status>=500;
          if (res.status===429 || res.status===503) {
            serverDelay=retryDelay(res.headers.get('Retry-After'),Math.min(2,attempt));
            cooldown=serverDelay;
          }
          throw e;
        }
        if (playlist) {
          if (+res.headers.get('Content-Length') > 8388608) throw Error('清单文件过大。');
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let data = '', length = 0;
          for (;;) {
            const {value,done} = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > 8388608) { await reader.cancel(); throw Error('清单文件过大。'); }
            data += decoder.decode(value,{stream:true});
          }
          data += decoder.decode();
          success=true;
          return {data, url:res.url};
        }
        if (part.range && res.status===206 && !res.headers.has('content-range') && globalThis.chrome?.permissions) {
          const access=new AccessError(url);
          if (!await chrome.permissions.contains({origins:[access.origin]})) throw access;
        }
        const data=await verifiedPart(res,part);
        success=true;
        return data;
      } catch (err) {
        this.controller.signal.throwIfAborted();
        const offline=globalThis.navigator?.onLine===false;
        const transport=err instanceof TypeError || err.name==='NetworkError' ||
          err.name==='TimeoutError' || signal.reason?.name==='TimeoutError';
        if (!transport && !err.retry) throw err;
        let access=null;
        if (err instanceof TypeError && !offline && !this.reached.has(new URL(url).origin)
            && globalThis.chrome?.permissions) {
          // 首次连接的 CORS 拒绝和网络断开在 fetch 中都可能是 TypeError。
          const candidate=new AccessError(url);
          if (!await chrome.permissions.contains({origins:[candidate.origin]})) access=candidate;
        }
        this.controller.signal.throwIfAborted();
        if (transport || err.network) {
          if (offline || access || attempt>=2 || serverDelay>60000) {
            this.retryGate.schedule(serverDelay>60000?serverDelay:0,access);
            // 后续同一请求若仍断网，直接进入下一轮两分钟等待。
            attempt=2;
            this.retries++;
            continue;
          }
        } else if (attempt>=2) {
          // 持续的格式或完整性错误不应无限循环。
          throw err;
        }
        this.retries++;
        if (!cooldown) cooldown=retryDelay(null,attempt);
        attempt++;
      } finally {
        this.active--;
        lease.release(success,cooldown);
      }
    }
  }
  async playlist(url, format='m3u8') {
    const response = await this.fetch({url},true);
    return (format==='mpd' ? dash : hls)(response.data,response.url);
  }
  async download(tracks, disk, preview) {
    const files = tracks.map(()=>[]);
    const last = tracks.map(()=>-1);
    this.started = performance.now();
    this.peak=0;
    const live = tracks.some(t=>t.live);
    this.durations=tracks.map(track=>track.live ? 0 : track.duration || 0);
    let current = tracks;
    try {
      for (;;) {
        const tasks = [];
        const queues=current.map(()=>[]);
        const heads=current.map(()=>0);
        current.forEach((track,i)=>{
          if (!track.parts) throw Error('暂不支持嵌套主清单。');
          let time=0;
          const enqueue=(part,at)=>{
            const task={part,i,at};
            queues[i].push(task);
            tasks.push(task);
          };
          if (last[i]<0 && !files[i].length && track.init) enqueue({...track.init,init:true},-1);
          if (last[i]>=0 && track.parts[0].seq>last[i]+1) throw Error('直播窗口已跳过分片，请重新开始。');
          for (const part of track.parts) {
            if (part.seq !== undefined && part.seq<=last[i]) continue;
            enqueue(part,time);
            time+=part.duration || 0;
            last[i] = part.seq ?? 0;
          }
        });
        // 独立音视频轨按播放时间交错派发，首段画面和声音能同时到达。
        if (preview && current.length>1) tasks.sort((a,b)=>a.at-b.at);
        this.total += tasks.length;
        let position = 0;
        const worker = async () => {
          while (position<tasks.length) {
            await this.ready();
            if (position>=tasks.length) return;
            const id = position++;
            const task = tasks[id];
            task.data = await this.fetch(task.part);
            this.bytes += task.data.size;
            if (!disk && this.bytes>512*1024*1024) throw Error('普通模式超过 512 MB，请选择大文件模式重试。');
            // 每条轨道只交付从头连续且已通过校验的数据。预览失败不影响原文件。
            const i=task.i;
            while (queues[i][heads[i]]?.data?.size) {
              const next=queues[i][heads[i]++];
              files[i].push(next.data);
              if (preview) {
                try { preview(i,next.data,next.part); } catch { preview=null; }
              }
            }
            this.completed++;
            this.report({live, elapsed:(performance.now()-this.started)/1000});
          }
        };
        await Promise.all(Array.from({length:Math.min(tasks.length,this.parallel)},worker));
        if (queues.some((queue,i)=>heads[i]!==queue.length)) throw Error('分片未齐全，已停止合并。');
        if (!current.some(t=>t.live) || this.stopLive) break;
        for (let i=0;i<12 && !this.stopLive;i++) { await this.ready(); await wait(200); }
        if (this.stopLive) break;
        current = await Promise.all(current.map(async t=>{
          if (!t.live) return t;
          const n = await this.playlist(t.url);
          if (!n.parts || JSON.stringify(n.init)!==JSON.stringify(t.init)) throw Error('直播格式发生变化，请重新开始。');
          return n;
        }));
      }
      await this.ready();
      return files.map(chunks=>new Blob(chunks));
    } catch (e) { this.cancel(); throw e; }
  }
  async merge(blobs, audioOnly, handle, progress, enhancement, onSize) {
    const inputs = blobs.map(blob=>new Input({source:new BlobSource(blob),formats:ALL_FORMATS}));
    let output, writable;
    try {
      const filter = enhancement && !audioOnly
        ? await enhancementOptions(inputs[0],enhancement,onSize) : null;
      this.controller.signal.throwIfAborted();
      writable = handle && await handle.createWritable();
      // 只有完整输出才提交写入。取消时不能让封装库的 close 提交残缺的文件。
      const target = writable ? new StreamTarget(new WritableStream({
        write:chunk=>writable.write(chunk)
      }),{chunked:true}) : new BufferTarget();
      if (filter && !writable) target.on('write',({end})=>{
        if (end>512*1024*1024) throw Error('增强输出超过 512 MB，请选择大文件模式。');
      });
      output = new Output({format:new Mp4OutputFormat({fastStart:false}),target});
      const frames=filter?.clock && await frameTrack(filter,inputs[0],output,blobs.length===1,this.controller.signal,progress);
      for (const [index,input] of inputs.entries()) {
        const customVideo=index===0 && frames;
        let primary=customVideo && filter.track;
        if (!customVideo || customVideo.audio) {
          const conversion = await Conversion.init({
            input, output, composable:true, tracks:'primary', showWarnings:false,
            trim:customVideo ? {start:customVideo.start} : undefined,
            video:customVideo ? {discard:true} : filter && index===0 ? filter.video : {discard:audioOnly || index>0},
            audio:{discard:blobs.length>1 && index===0}
          });
          this.conversions.push(conversion);
          const video=conversion.utilizedTracks.find(t=>t.isVideoTrack());
          if (!audioOnly && index===0 && !customVideo && !video)
            throw Error(filter ? '此设备不支持所需的 H.264 编码，请关闭增强后重试。' : '未能保留视频轨道，请检查视频来源。');
          if ((blobs.length===1 || index>0) && await input.getPrimaryAudioTrack()
              && !conversion.utilizedTracks.some(t=>t.isAudioTrack()))
            throw Error('无法保留原片音频，已停止导出。');
          if (!conversion.utilizedTracks.length) throw Error(audioOnly ? '未找到可导出的音轨。' : '无法解析此音视频轨道。');
          primary ||= video || conversion.utilizedTracks[0];
          if (index===0 && !customVideo) conversion.onProgress = progress;
        }
        // 核对清单与实际主轨道，允许封装时间戳偏移和小幅舍入误差。
        const expected=this.durations[index];
        if (expected>0) {
          const length=(await primary.computeDuration())-(await primary.getFirstTimestamp());
          const tolerance=Math.max(0.35,Math.min(2,expected*0.002));
          if (!Number.isFinite(length) || length<=0 || length+tolerance<expected)
            throw Error('媒体实际时长短于清单，已停止合并。请刷新原网页后重试。');
        }
      }
      this.controller.signal.throwIfAborted();
      await output.start();
      const jobs=this.conversions.map(c=>c.execute());
      if (frames) jobs.push(frames.execute());
      await Promise.all(jobs);
      this.controller.signal.throwIfAborted();
      await output.finalize();
      frames?.verify();
      this.controller.signal.throwIfAborted();
      if (writable) await writable.close();
      return writable ? null : new Blob([target.buffer],{type:audioOnly?'audio/mp4':'video/mp4'});
    } catch (e) {
      this.cancel();
      await output?.cancel().catch(()=>{});
      if (writable && !writable.locked) await writable.abort().catch(()=>{});
      throw e;
    } finally { inputs.forEach(input=>input.dispose()); }
  }
}
