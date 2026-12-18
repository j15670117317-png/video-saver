// 只解析公开、未加密的清单。路径按实际响应地址解析，保留原始查询参数。
export function resolve(raw, base) {
  const url = new URL(raw, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 16384)
    throw Error('不支持该资源地址。');
  return url.href;
}

const limit = 40000;
function attributes(line) {
  return Object.fromEntries([...line.matchAll(/([\w-]+)=("[^"]*"|[^,]*)/g)]
    .map(([, key, val]) => [key, val.replace(/^"|"$/g, '')]));
}
function range(value, prev, url) {
  if (!value) return;
  const m = /^(\d+)(?:@(\d+))?$/.exec(value);
  const start = m?.[2] !== undefined ? Number(m[2]) : prev?.url === url ? prev.range?.end + 1 : NaN;
  const end = start + Number(m?.[1]) - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) throw Error('无效的分片字节范围。');
  return { start, end };
}
export function hls(text, base) {
  const lines = text.trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw Error('没有读到 M3U8 清单，请刷新视频页后重试。');
  const variants = [], audio = [], parts = [];
  let next, bytes, init, sequence = 0, duration = 0, ended = false;
  for (const line of lines) {
    const colon = line.indexOf(':');
    const tag = colon === -1 ? line : line.slice(0,colon);
    const value = line.slice(colon + 1);
    if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
      if (attributes(value).METHOD !== 'NONE') throw Error('清单包含加密内容，已停止。');
    } else if (tag === '#EXT-X-MEDIA') {
      const a = attributes(value);
      if (a.TYPE === 'AUDIO' && a.URI) audio.push({group:a['GROUP-ID'], label:a.NAME || a.LANGUAGE || '音轨',
        url:resolve(a.URI,base), preferred:a.DEFAULT === 'YES'});
    } else if (tag === '#EXT-X-STREAM-INF') next = attributes(value);
    else if (tag === '#EXT-X-MEDIA-SEQUENCE') sequence = Number(value);
    else if (tag === '#EXT-X-ENDLIST') ended = true;
    else if (tag === '#EXT-X-GAP' || tag === '#EXT-X-DISCONTINUITY' && parts.length)
      throw Error('遇到缺失或时间轴不连续的分片，建议改用实时录制。');
    else if (tag === '#EXT-X-MAP') {
      const a = attributes(value);
      if (!a.URI) throw Error('缺少初始化文件。');
      const url = resolve(a.URI, base);
      const current = {url, range:range(a.BYTERANGE, init, url)};
      if (init && JSON.stringify(init) !== JSON.stringify(current)) throw Error('暂不支持切换初始化文件。');
      init = current;
    } else if (tag === '#EXTINF') duration = parseFloat(value);
    else if (tag === '#EXT-X-BYTERANGE') bytes = value;
    else if (!line.startsWith('#')) {
      const url = resolve(line,base);
      if (next) {
        variants.push({url, group:next.AUDIO, resolution:next.RESOLUTION?.replace('x','×'),
          bitrate:Number(next['AVERAGE-BANDWIDTH'] || next.BANDWIDTH) || 0});
        next = null;
      } else {
        if (!Number.isFinite(duration) || duration <= 0 || !Number.isSafeInteger(sequence))
          throw Error('清单的分片时长或序号无效。');
        parts.push({url, range:range(bytes,parts.at(-1),url), duration, seq:sequence++});
        bytes = undefined;
        duration = 0;
      }
      if (parts.length > limit || variants.length > 500) throw Error('清单过长。');
    }
  }
  if (next || bytes || duration) throw Error('清单末尾缺少分片或画质地址。');
  if (!ended && lines.includes('#EXT-X-PLAYLIST-TYPE:VOD')) throw Error('点播清单缺少结束标记，已停止下载。');
  if (variants.length) return {variants:variants.sort((a,b)=>b.bitrate-a.bitrate), audio:audio.sort((a,b)=>+b.preferred-+a.preferred)};
  if (!parts.length) throw Error('没有可用的完整分片。');
  return {parts,init,live:!ended, url:base, duration:parts.reduce((n,p)=>n+p.duration,0)};
}

function seconds(value) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(value);
  return m ? (+m[1]||0)*86400+(+m[2]||0)*3600+(+m[3]||0)*60+(+m[4]||0) : 0;
}
function expand(template, rep, number, time) {
  return template.replace(/\$\$|\$(RepresentationID|Bandwidth|Time|Number)(?:%0(\d+)d)?\$/g,
    (m,key,width) => m === '$$' ? '$' : String(({RepresentationID:rep.id, Bandwidth:rep.bitrate, Time:time,
      Number:number})[key]).padStart(Math.min(16,Number(width)||0),'0'));
}
const children = (node, name) => Array.from(node.children).filter(n=>n.localName === name);
const first = (node,name) => children(node,name)[0];
function dashTrack(nodes, duration, base) {
  const attr = key => nodes.map(n=>n.getAttribute(key)).reverse().find(Boolean);
  const type = attr('contentType') || attr('mimeType')?.split('/')[0];
  if (!['audio','video'].includes(type)) return;
  const info = {}, rep = {id:attr('id'),bitrate:+attr('bandwidth') || 0};
  let timeline;
  for (const node of nodes) {
    const path = first(node,'BaseURL')?.textContent.trim();
    if (path) base = resolve(path,base);
    const t = first(node,'SegmentTemplate');
    if (t) {
      for (const a of t.attributes) info[a.name] = a.value;
      timeline = first(t,'SegmentTimeline') || timeline;
    }
  }
  const parts = [];
  const scale = Number(info.timescale || 1);
  let num = Number(info.startNumber || 1), time = 0;
  function append(d, count) {
    if (!(d>0 && scale>0) || !Number.isSafeInteger(count) || count<1 || count+parts.length>limit)
      throw Error('DASH 时间轴无效或分片过多。');
    for (let i=0;i<count;i++) {
      parts.push({url:resolve(expand(info.media,rep,num++,time),base), duration:d/scale});
      time += d;
    }
  }
  let init;
  if (info.media && info.initialization) {
    init = {url:resolve(expand(info.initialization,rep,num,time),base)};
    if (timeline) {
      const rows = children(timeline,'S');
      rows.forEach((s,i)=>{
        if (s.hasAttribute('t')) time = +s.getAttribute('t');
        const d = +s.getAttribute('d'), r = +s.getAttribute('r');
        const end = rows[i+1]?.getAttribute('t') ?? (duration*scale + Number(info.presentationTimeOffset||0));
        append(d, r === -1 ? Math.ceil((end-time)/d) : r+1);
      });
    } else append(+info.duration,Math.ceil(duration*scale/+info.duration));
  } else if (!info.media && first(nodes.at(-1),'BaseURL') && !nodes.some(n=>first(n,'SegmentList'))) {
    parts.push({url:base,duration});
  } else return;
  if (!parts.length) return;
  return {...rep,type,init,parts,duration:duration || time/scale, label:attr('lang') && attr('lang')!=='und' ? attr('lang') : '默认音轨',
    resolution:attr('height') ? (attr('width') ? attr('width')+'×'+attr('height') : attr('height')+'p') : ''};
}
export function dash(text, url) {
  const doc = new DOMParser().parseFromString(text,'application/xml');
  const root = doc.documentElement;
  if (root.localName !== 'MPD') throw Error('没有读到 DASH 清单。');
  if (doc.getElementsByTagNameNS('*','ContentProtection').length) throw Error('DASH 包含内容保护标记，已停止。');
  const periods = children(root,'Period');
  if (root.getAttribute('type') === 'dynamic' || periods.length !== 1) throw Error('只支持单个 Period 的静态 DASH。');
  const period = periods[0];
  const duration = seconds(period.getAttribute('duration') || root.getAttribute('mediaPresentationDuration'));
  const tracks = [];
  let segmentCount = 0;
  for (const group of children(period,'AdaptationSet')) {
    for (const rep of children(group,'Representation')) {
      if (tracks.length >= 100) throw Error('轨道过多。');
      const track = dashTrack([root,period,group,rep],duration,url);
      if (track) {
        segmentCount += track.parts.length;
        if (segmentCount>150000) throw Error('DASH 分片总数过多。');
        tracks.push(track);
      }
    }
  }
  tracks.sort((a,b)=>b.bitrate-a.bitrate);
  const variants = tracks.filter(t=>t.type==='video'), audio = tracks.filter(t=>t.type==='audio');
  const declaresAudio = children(period,'AdaptationSet').some(group=>
    [group,...children(group,'Representation')].some(n=>n.getAttribute('contentType')==='audio' ||
      n.getAttribute('mimeType')?.startsWith('audio/')));
  if (declaresAudio && !audio.length) throw Error('此清单包含尚不支持的音轨，已停止导出以避免丢失声音。');
  if (!variants.length) throw Error('未找到支持的 DASH 视频轨道，需要 SegmentTemplate 或独立文件。');
  return {variants,audio};
}
