// executeScript 会把函数送到网页的隔离环境，函数不能依赖弹窗里的变量。
export function scanFrame() {
  const items = new Map();
  const streams = new Set();
  const mimeTypes = {
    'audio/mpeg':'mp3','audio/mp4':'m4a','audio/flac':'flac','audio/wav':'wav','text/vtt':'vtt',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv',
    'video/quicktime': 'mov', 'video/x-m4v': 'm4v', 'video/x-matroska': 'mkv'
  };

  // 每个播放器单独取标题，避免把列表页第一条视频的名字套到所有结果上。
  function titleOf(...values) {
    for (const value of values) {
      const text = value?.replace(/\s+/g, ' ').trim();
      if (text && !/^(?:video(?: player)?|audio(?: player)?|player|play|视频|播放|播放器|视频播放器|音频播放器)$/i.test(text)
          && !/^(?:https?:|blob:|data:)/i.test(text)) return text.slice(0, 300);
    }
    return '';
  }
  const pageTitle = titleOf(
    document.querySelector('h1.video-title, main h1')?.textContent,
    document.querySelector('meta[property="og:title"]')?.content,
    document.querySelector('meta[name="twitter:title"]')?.content,
    document.querySelector('h1')?.textContent, document.title
  );
  function playerTitle(video) {
    const ids = video.getAttribute('aria-labelledby')?.trim().split(/\s+/) || [];
    const label = ids.map(id=>document.getElementById(id)?.textContent).join(' ');
    const card = video.closest('figure, article, li, [itemtype$="/VideoObject"], .video-card, [data-video-title]');
    const heading = card?.querySelectorAll('video, audio').length === 1
      ? card.querySelector('figcaption, [itemprop="name"], .video-title, h1, h2, h3, h4') : null;
    return titleOf(video.dataset.title, video.dataset.videoTitle, video.title, label,
      card?.dataset.videoTitle, heading?.content, heading?.textContent, video.getAttribute('aria-label'));
  }
  function add(raw, source, type = '', resolution = '', duration = 0, title = '') {
    if (!raw?.trim() || raw.length > 16384) return;
    let url;
    try { url = new URL(raw, document.baseURI); } catch { return; }
    if (url.username || url.password) return;
    url.hash = ''; // 保留签名、清晰度等查询参数，仅移除播放时间锚点。
    const mime = type.split(';')[0].trim().toLowerCase();
    const path = url.pathname.toLowerCase();
    const blob = url.protocol === 'blob:';
    if (blob) {
      if (source === 'resource' || url.origin !== location.origin) return;
    } else if (!['https:', 'http:'].includes(url.protocol)) return;

    const manifest = blob ? '' : path.endsWith('.m3u8') || mime.includes('mpegurl') ? 'm3u8' :
      path.endsWith('.mpd') || mime === 'application/dash+xml' ? 'mpd' : '';
    if (manifest) streams.add(manifest === 'mpd' ? 'DASH' : 'HLS');
    if (/\.(m4s|ts|cmfv|cmfa)$/.test(path)) {
      streams.add('媒体分片'); return;
    }
    const suffix = path.match(/\.(mp4|webm|mov|m4v|ogv|mkv|m4a|mp3|wav|flac|vtt|srt)$/)?.[1];
    const format = manifest || suffix || (Object.hasOwn(mimeTypes, mime) ? mimeTypes[mime] : '');
    if (!blob && !format && (!resolution || source !== 'current')) return;

    const old = items.get(url.href);
    if (old) {
      old.format = manifest || old.format || format;
      old.resolution ||= resolution;
      old.title ||= title;
      return;
    }
    if (items.size < 100 || (manifest && items.size<150)) items.set(url.href, { url: url.href, format, source, title, resolution, blob, duration: Number.isFinite(duration) ? duration : 0 });
  }

  const players = [...document.querySelectorAll('video, audio')];
  let singleTitle;
  for (const video of players) {
    const title = playerTitle(video);
    if (players.length === 1) singleTitle = title;
    const resolution = video.videoWidth ? video.videoWidth + '×' + video.videoHeight : '';
    add(video.currentSrc, 'current', '', resolution, video.duration, title);
    add(video.getAttribute('src'), 'tag', '', '', 0, title);
    for (const child of video.querySelectorAll('source[src]')) {
      add(child.getAttribute('src'), 'tag', child.type, '', 0, title);
    }
  }
  for (const track of document.querySelectorAll('track[src]')) {
    if (track.src) add(track.src, 'tag');
  }
  // 资源记录仅作补充。优先取最近的请求，避免重复显示同一个 URL。
  for (const entry of performance.getEntriesByType('resource').reverse()) {
    if (['video', 'audio', 'track', 'fetch', 'xmlhttprequest', 'other'].includes(entry.initiatorType)) {
      add(entry.name, 'resource');
    }
  }
  const defaultTitle = singleTitle || pageTitle;
  return { items: [...items.values()], streams: [...streams], defaultTitle };
}

// 只在原文档尝试保存可读取的 Blob。MediaSource 不能当作完整文件读取。
export async function saveBlob(raw, stem) {
  const url = new URL(raw);
  if (url.protocol !== 'blob:' || url.origin !== location.origin) return false;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const mime = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    await response.body?.cancel();
    const types = new Map([
      ['video/mp4', 'mp4'], ['video/webm', 'webm'], ['video/ogg', 'ogv'],
      ['video/quicktime', 'mov'], ['video/x-m4v', 'm4v'], ['video/x-matroska', 'mkv']
    ]);
    if (!response.ok || !types.has(mime)) return false;
    const link = document.createElement('a');
    link.href = url.href;
    link.download = stem + '.' + types.get(mime);
    link.click();
    return true;
  } catch {
    return false;
  }
}

export function collect(frames) {
  const streams = new Set();
  const main = frames.find(f=>f.frameId === 0)?.result || frames[0]?.result;
  const defaultTitle = main?.defaultTitle || '';
  const unique = new Map();
  const priority = { current: 0, tag: 1, resource: 2, network: 3 };
  for (const { result, documentId } of frames) {
    if (!result) continue;
    for (const type of result.streams) streams.add(type);
    for (const item of result.items) {
      const old = unique.get(item.url);
      const title = item.title || old?.title || '';
      if (old && item.size) old.size = item.size;
      if (old && (item.format === 'm3u8' || item.format === 'mpd' || !old.format)) old.format = item.format;
      if (!old || priority[item.source] < priority[old.source]) {
        unique.set(item.url, { ...item, title, fallback:result.defaultTitle || defaultTitle, documentId });
      } else if (title) old.title = title;
    }
  }
  const items = [...unique.values()].sort((a, b) => Number(isManifest(b)) - Number(isManifest(a)) || priority[a.source] - priority[b.source]);
  return { items: items.slice(0, 100), streams: [...streams], defaultTitle };
}

export function cleanStem(value = '') {
  const base = value.replace(/\s+/g, ' ').trim()
    .replace(/\.(?:m3u8|mpd|mp4|webm|mov|m4v|ogv|mkv|m4a|mp3|wav|flac|vtt|srt)$/i, '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/g, '_')
    .replace(/\.{2,}/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(base) || !/[^_ ]/.test(base)) return '';
  return Array.from(base).slice(0, 58).join('').replace(/[. ]+$/, '');
}

export function fileStem(item, index) {
  let original = '';
  if (!item.blob) {
    try { original = decodeURIComponent(new URL(item.url).pathname.split('/').pop()); } catch {}
  }
  return cleanStem(item.title) || cleanStem(item.fallback) || cleanStem(original) || '视频 ' + index;
}

export function fileName(item, index) {
  const stem = fileStem(item, index);
  return item.format ? stem + '.' + item.format : stem.replace(/\./g,'_');
}

export const isManifest = item => ['m3u8', 'mpd'].includes(item.format);
export function kind(item) {
  if (isManifest(item)) return item.format === 'mpd' ? 'DASH' : 'HLS';
  if (['srt', 'vtt'].includes(item.format)) return '字幕';
  if (['mp3','m4a','wav','flac'].includes(item.format)) return '音频';
  return item.blob ? 'Blob' : '视频';
}
export function clock(sec) {
  const n = Math.max(0, Math.floor(sec));
  return [Math.floor(n/3600) || null, Math.floor(n/60)%60, n%60]
    .filter(v => v !== null).map(v => String(v).padStart(2, '0')).join(':');
}
export function size(bytes) {
  return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.ceil(bytes / 1024) + ' KB';
}
