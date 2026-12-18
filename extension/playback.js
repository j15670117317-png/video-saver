import {clock} from './media.js';

// 仅持有原始 Blob 的引用。播放器按需读取，下载器无需等待解码、播放或清理缓存。
export class SegmentPlayer {
  constructor(player, count, report) {
    this.player=player;
    this.report=report;
    this.tracks=Array.from({length:count},()=>({queue:[],next:0}));
    this.pump=()=>this.advance().catch(()=>this.fail());
    this.error=()=>this.fail();
    this.events=new AbortController();
    const options={signal:this.events.signal};
    try {
      this.source=new MediaSource();
      this.worker=new Worker(new URL('./preview-worker.js',import.meta.url),{type:'module'});
      this.worker.onerror=this.error;
      this.worker.onmessage=({data})=>{
        if (this.closed) return;
        if (data.error) return this.fail();
        this.tracks[data.index].pending=data;
        this.busy=false;
        this.pump();
      };
      this.source.addEventListener('sourceopen',this.pump,options);
      player.addEventListener('timeupdate',this.pump,options);
      player.addEventListener('waiting',this.pump,options);
      player.addEventListener('error',this.error,options);
      player.preload='auto';
      player.src=this.url=URL.createObjectURL(this.source);
      this.report('等待连续分片…');
    } catch { this.fail(); }
  }
  push(index,blob,part) {
    if (this.closed) return;
    this.tracks[index].queue.push({blob,init:!!part.init});
    this.pump();
  }
  finish() {
    this.done=true;
    this.pump();
  }
  close() {
    if (this.closed) return;
    this.closed=true;
    this.events.abort();
    this.worker?.terminate();
    this.tracks.length=0;
    if (this.url) {
      this.player.removeAttribute('src');
      this.player.load();
      URL.revokeObjectURL(this.url);
    }
  }
  fail() {
    if (this.closed) return;
    this.close();
    this.player.hidden=true;
    this.report('',true);
  }
  async advance() {
    const {source,player,tracks}=this;
    if (this.closed || this.busy || source.readyState!=='open') return;
    if (tracks.some(t=>t.buffer?.updating)) return;
    // 必须先注册全部轨道，再写入第一段数据，避免音轨到达较晚时变成无声视频。
    for (const [index,t] of tracks.entries()) {
      if (t.buffer) continue;
      if (!t.pending) {
        const first=t.queue[0];
        if (!first) return;
        this.busy=true;
        t.fragmented=first.init;
        this.worker.postMessage({index,...first,separate:tracks.length>1});
        return;
      }
      if (!MediaSource.isTypeSupported(t.pending.mime)) throw Error();
      t.buffer=source.addSourceBuffer(t.pending.mime);
      t.buffer.addEventListener('updateend',this.pump,{signal:this.events.signal});
      t.buffer.addEventListener('error',this.error,{signal:this.events.signal});
      t.origin=t.pending.start;
    }

    if (Number.isNaN(source.duration)) source.duration=0;
    const ranges=player.buffered;
    if (ranges.length) {
      const start=ranges.start(0), end=ranges.end(0);
      if (player.hidden) {
        player.hidden=false;
        if (start>0.05) player.currentTime=start;
      }
      const waiting=!player.paused && player.currentTime>=end-0.08 && !this.done;
      this.report((waiting?'等待下一段 · ':'')+'已缓冲 '+clock(start)+' – '+clock(Math.round(end)));
    }

    // 优先填充最短的轨道。只向前预读一分钟，长片及时释放已看过的旧缓存。
    let next, shortest=Infinity;
    for (const t of tracks) {
      const ranges=t.buffer.buffered;
      const end=ranges.length ? ranges.end(ranges.length-1) : 0;
      if (ranges.length && player.currentTime-ranges.start(0)>60) {
        t.buffer.remove(0,player.currentTime-30);
        return;
      }
      if (t.next<t.queue.length && end<shortest) {
        next=t;
        shortest=end;
      }
    }
    if (!next) {
      if (this.done) {
        if (!ranges.length) throw Error();
        source.endOfStream();
        this.worker.terminate();
      }
      return;
    }
    if (shortest>player.currentTime+60 && tracks.every(t=>t.buffer.buffered.length)) return;
    const item=next.queue[next.next];
    if (!next.pending && !next.fragmented) {
      this.busy=true;
      this.worker.postMessage({index:tracks.indexOf(next),...item,separate:tracks.length>1});
      return;
    }
    this.busy=true;
    const {bytes,start}=next.pending || {bytes:await item.blob.arrayBuffer()};
    if (this.closed) return;
    if (start!==undefined) next.buffer.timestampOffset=start-next.origin;
    next.buffer.appendBuffer(bytes);
    next.pending=null;
    next.queue[next.next++]=null;
    this.busy=false;
  }
}

// 同一组本地切片按文件名中的数字排序。独立的 m4s 缺少解码参数，需一并选择初始化段。
export function localParts(files) {
  const sorted=Array.from(files).sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true}));
  if (sorted.every(f=>/\.ts$/i.test(f.name))) return sorted.map(blob=>({blob}));
  const media=sorted.filter(f=>/\.(m4s|cmfv)$/i.test(f.name) && !/^init/i.test(f.name));
  if (!media.length && sorted.length===1) return null;
  const init=sorted.filter(f=>/^init.*\.(m4s|mp4|cmfv)$/i.test(f.name) || /\.mp4$/i.test(f.name));
  if (init.length!==1 || !media.length || media.length+1!==sorted.length)
    throw Error('请选择一个视频、一组 TS，或同时选择一个初始化文件和配套的 M4S 切片。');
  return [{blob:init[0],init:true},...media.map(blob=>({blob}))];
}
