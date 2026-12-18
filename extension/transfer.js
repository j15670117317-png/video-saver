// 同一个任务中心共享调度器。每个来源独立排队，限流不拖累其他站点。
export class TransferPool {
  hosts = new Map();
  constructor(max=8) { this.max=max; }

  take(url, signal) {
    const origin=new URL(url).origin;
    let host=this.hosts.get(origin);
    if (!host) {
      host={active:0,limit:Math.min(6,this.max),good:0,until:0,queue:[],timer:null};
      this.hosts.set(origin,host);
    }
    return new Promise((resolve,reject)=>{
      signal.throwIfAborted();
      const request={resolve,signal,abort:()=>{
        const index=host.queue.indexOf(request);
        if (index!==-1) host.queue.splice(index,1);
        reject(signal.reason);
      }};
      signal.addEventListener('abort',request.abort,{once:true});
      host.queue.push(request);
      this.pump(host);
    });
  }

  pump(host) {
    while (host.active<host.limit && host.queue.length) {
      const delay=host.until-Date.now();
      if (delay>0) {
        host.timer??=setTimeout(()=>{ host.timer=null; this.pump(host); },Math.min(delay,60000));
        return;
      }
      const request=host.queue.shift();
      request.signal.removeEventListener('abort',request.abort);
      host.active++;
      let released=false;
      const abort=()=>release();
      const release=(success=false,cooldown=0)=>{
        if (released) return;
        released=true;
        request.signal.removeEventListener('abort',abort);
        host.active--;
        if (cooldown>0) {
          if (Date.now()>=host.until) host.limit=Math.max(1,Math.floor(host.limit/2));
          host.until=Math.max(host.until,Date.now()+cooldown);
          host.good=0;
        } else if (success && Date.now()>=host.until && ++host.good>=Math.max(3,host.limit)) {
          host.limit=Math.min(this.max,host.limit+1);
          host.good=0;
        }
        this.pump(host);
      };
      request.signal.addEventListener('abort',abort,{once:true});
      request.resolve({limit:host.limit,release});
    }
  }
}

export function retryDelay(value, attempt) {
  const ms=/^\d+$/.test(value) ? Number(value)*1000 : (Date.parse(value)-Date.now());
  return Math.max(600*2**attempt,ms || 0);
}

function broken(message) {
  throw Object.assign(Error(message),{retry:true});
}

export async function verifiedPart(response,part) {
  const expected=part.range;
  const range=response.headers.get('content-range');
  if (expected) {
    if (response.status!==206) throw Error('服务器不支持按字节范围下载。');
    const bounds=/^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(range);
    if (!bounds || +bounds[1]!==expected.start || +bounds[2]!==expected.end ||
        (bounds[3]!=='*' && +bounds[3]<=expected.end))
      broken('无法核对分片的起止位置，已停止合并。');
  } else if (response.status!==200 || range) {
    broken('服务器只返回了部分文件，已停止合并。');
  }
  const length=response.headers.get('content-length');
  const encoding=response.headers.get('content-encoding');
  const blob=await response.blob();
  if (!blob.size || (expected && blob.size!==expected.end-expected.start+1) ||
      (length!==null && (!encoding || encoding==='identity') && Number(length)!==blob.size))
    broken('分片长度不匹配，已停止合并。');
  if (/text\/html|application\/(json|xml)/i.test(blob.type))
    throw Error('服务器返回了网页或错误信息。');
  if (part.seq!==undefined || part.duration!==undefined || part.init) {
    const data=new Uint8Array(await blob.slice(0,96).arrayBuffer());
    const head=new TextDecoder().decode(data).trimStart();
    if (/^(?:<!doctype|<html|<\?xml|#EXTM3U|\{\s*")/i.test(head)) broken('媒体分片返回了非媒体内容。');
    const path=new URL(part.url).pathname;
    if ((/\.ts$/i.test(path) || /video\/mp2t/i.test(blob.type)) && data[0]===0x47 && blob.size%188!==0)
      broken('TS 分片被截断，已停止合并。');
    if (/\.(m4s|mp4|cmfv|cmfa)$/i.test(path) && !expected) {
      // 跳过载荷，只检查容器顶层 box 的边界，不把整段视频复制进内存。
      let pos=0;
      for (let count=0; pos<blob.size; count++) {
        if (count>=4096 || blob.size-pos<8) broken('MP4 分片结构异常。');
        const view=new DataView(pos===0?data.buffer:await blob.slice(pos,pos+16).arrayBuffer());
        let len=view.getUint32(0);
        if (!len) break;
        if (len===1) {
          if (view.byteLength<16) broken('MP4 分片头不完整。');
          len=Number(view.getBigUint64(8));
          if (len<16) broken('MP4 分片头无效。');
        }
        if (len<8 || len>blob.size-pos) broken('MP4 分片被截断，已停止合并。');
        pos+=len;
      }
    }
  }
  return blob;
}
