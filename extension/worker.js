import { registerDownloadRetries } from './native-retry.js';
registerDownloadRetries(chrome);

// 只有用户明确开启检测的标签页才缓存候选项。保留到关闭该页或关闭浏览器。
const store = chrome.storage.session;
const types = {
  'application/vnd.apple.mpegurl':'m3u8', 'application/x-mpegurl':'m3u8',
  'audio/mpegurl':'m3u8', 'audio/x-mpegurl':'m3u8','application/dash+xml':'mpd',
  'video/mp4':'mp4', 'video/webm':'webm', 'video/quicktime':'mov', 'audio/mp4':'m4a',
  'audio/mpeg':'mp3','text/vtt':'vtt','audio/flac':'flac','audio/wav':'wav'
};
const queue = new Map();
function update(tabId, fn) {
  const key = 'watch-' + tabId;
  const run = (queue.get(tabId) || Promise.resolve()).then(async () => {
    const old = (await store.get(key))[key];
    const items = fn(old);
    if (items === undefined) return;
    if (items === null) await store.remove(key);
    else await store.set({[key]:items});
    await chrome.action.setBadgeText({tabId, text: items ? String(items.length || '●') : ''}).catch(()=>{});
  }).catch(()=>{});
  queue.set(tabId, run);
  run.then(()=>{ if (queue.get(tabId) === run) queue.delete(tabId); });
  return run;
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message.type !== 'watch') return;
  update(message.tabId, () => message.enabled ? [] : null).then(()=>reply(true));
  return true;
});
chrome.tabs.onRemoved.addListener(id => {
  update(id, old => old ? null : undefined);
  if (centers.has(id)) clearJobs(id);
  else store.get('center-'+id).then(data=>{ if (data['center-'+id]) clearJobs(id); });
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status === 'loading') update(id, old => old ? [] : undefined);
});
chrome.webRequest.onHeadersReceived.addListener(event => {
  if (event.initiator?.startsWith('chrome-extension://') || event.tabId < 0 || event.statusCode < 200 || event.statusCode >= 300 ||
      event.method !== 'GET' || event.url.length > 8192) return;
  const url = new URL(event.url);
  if (url.username || url.password || /\.(ts|m4s|cmfv|cmfa)$/i.test(url.pathname)) return;
  const header = name => event.responseHeaders.find(h => h.name.toLowerCase() === name)?.value || '';
  const mime = header('content-type').split(';')[0].trim().toLowerCase();
  const format = (Object.hasOwn(types, mime) && types[mime]) ||
    url.pathname.match(/\.(mp4|m3u8|mpd|webm|mov|m4a|mp3|vtt|srt)$/i)?.[1].toLowerCase();
  if (!format) return;
  const size = Number(header('content-range').split('/')[1] || header('content-length')) || 0;
  update(event.tabId, items => {
    if (!items || items.some(i => i.url === url.href)) return;
    const next = [{url:url.href, source:'network', format, size}, ...items];
    return next.sort((a,b)=>Number(['m3u8','mpd'].includes(b.format))-Number(['m3u8','mpd'].includes(a.format))).slice(0,80);
  });
}, {urls:['http://*/*','https://*/*'], types:['media','xmlhttprequest','other']}, ['responseHeaders']);

// 串行查找和创建任务中心，防止连续点击时并发创建多个标签页。
// 用扩展上下文定位自己的页面，无需读取其他网站的标签页信息。
const centerUrl = chrome.runtime.getURL('center.html');
const centers = new Set();
let opening = Promise.resolve();
async function clearJobs(id) {
  centers.delete(id);
  const data = await store.get();
  await store.remove(['center-'+id,...Object.keys(data).filter(k=>k.startsWith('job-') && data[k].owner===id)]);
}
async function openTask({windowId,item}) {
  const win = await chrome.windows.get(windowId);
  const contexts = await chrome.runtime.getContexts({contextTypes:['TAB'], documentUrls:[centerUrl]});
  let tab;
  for (const id of new Set([...contexts.map(c=>c.tabId), ...centers])) {
    const candidate = await chrome.tabs.get(id).catch(()=>null);
    if (!candidate || ![candidate.pendingUrl,candidate.url].includes(centerUrl) &&
        !contexts.some(c=>c.tabId===id && c.frameId===0)) {
      await clearJobs(id);
      continue;
    }
    if (candidate.incognito===win.incognito) { tab=candidate; break; }
  }
  if (!tab) tab = await chrome.tabs.create({windowId, url:centerUrl, active:false});
  centers.add(tab.id);
  await store.set({['center-'+tab.id]:true});
  if (item.mode !== 'center') {
    const key='job-'+crypto.randomUUID();
    await store.set({[key]:{...item,owner:tab.id,created:Date.now()}});
  }
  await chrome.tabs.update(tab.id,{active:true});
  if (tab.windowId!==windowId) await chrome.windows.update(tab.windowId,{focused:true});
}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if (message.type!=='openTask' || sender.url!==chrome.runtime.getURL('popup.html')) return;
  const run = opening.then(()=>openTask(message));
  opening = run.catch(()=>{});
  run.then(()=>reply({ok:true}),()=>reply({ok:false}));
  return true;
});
