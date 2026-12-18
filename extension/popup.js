import { scanFrame, saveBlob, collect, fileName, fileStem, isManifest, kind, clock, size } from './media.js';

const $ = selector => document.querySelector(selector);
const refresh = $('#refresh');
const status = $('#status');
const list = $('#videos');
const hint = $('#hint');

const broad = ['http://*/*','https://*/*'];
let tabId, recordingTitle;
async function openTask(item) {
  const current = await chrome.windows.getCurrent();
  const reply = await chrome.runtime.sendMessage({type:'openTask',item,windowId:current.id});
  if (!reply?.ok) status.textContent = '无法打开任务中心，请重试。';
}
async function save(tabId, item, name) {
  if (isManifest(item)) {
    await openTask({...item,name});
    return '已加入任务中心。';
  }
  if (item.blob) {
    const [response] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [item.documentId] },
      func: saveBlob, args: [item.url, name]
    });
    return response?.result
      ? '已请求浏览器保存，请查看下载记录。'
      : '无法读取完整视频，可能是分段播放、类型未知或地址已失效。';
  }
  const options = { url: item.url, saveAs: true, conflictAction: 'uniquify' };
  if (item.format || item.title || item.fallback) options.filename = name;
  await chrome.downloads.download(options);
  return '已提交下载，请查看 Chrome 下载记录。';
}

function renderRow(tabId, item, index) {
  const row = $('#row').content.firstElementChild.cloneNode(true);
  const name = item.blob ? fileStem(item, index) : fileName(item, index);
  const host = new URL(new URL(item.url).origin).host;
  const label = kind(item);
  const origin = {resource:'请求记录',network:'网络',current:'播放器',tag:'页面'}[item.source];
  const heading = row.querySelector('strong');
  heading.textContent = name;
  heading.title = name;
  const detail = row.querySelector('.detail');
  detail.textContent = [label, origin, item.resolution, item.duration && clock(item.duration), item.size && size(item.size), host].filter(Boolean).join(' · ');
  detail.title = detail.textContent;
  const button = row.querySelector('.save');
  if (isManifest(item)) button.textContent = '选择画质';
  if (!item.blob && !isManifest(item) && label !== '字幕') {
    const preview = row.querySelector('.preview');
    preview.hidden = false;
    if (label === '视频') preview.textContent = '预览 / 增强';
    preview.onclick = () => openTask({...item,name,mode:'preview'});
  }
  const message = row.querySelector('small');
  if (item.blob) button.textContent = '尝试保存';
  button.setAttribute('aria-label', button.textContent + ' ' + name);
  button.onclick = async () => {
    button.disabled = true;
    message.className = '';
    message.textContent = '正在请求保存…';
    try {
      message.textContent = await save(tabId, item, name);
    } catch {
      message.className = 'error';
      message.textContent = '未启动下载。若没有取消保存，请播放视频后重新扫描。';
    } finally { button.disabled = false; }
  };
  list.append(row);
}

async function scan() {
  refresh.disabled = true;
  $('#watch').disabled = true;
  $('#revoke').hidden = !(await chrome.permissions.getAll()).origins?.length;
  list.replaceChildren();
  hint.hidden = true;
  status.textContent = '正在查找视频…';
  $('#site').textContent = '';
  recordingTitle = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:\/\//i.test(tab.url || '')) {
      status.textContent = '请在普通 HTTP 或 HTTPS 视频网页上打开扩展。';
      return;
    }
    tabId = tab.id;
    $('#site').textContent = new URL(tab.url).host;
    const key = 'watch-'+tab.id;
    const cached = (await chrome.storage.session.get(key))[key];
    const watching = Array.isArray(cached);
    $('#watch').textContent = watching ? '停止检测' : '增强检测';
    $('#watch').disabled = false;
    $('#watch').onclick = async () => {
      try {
        if (!watching && !await chrome.permissions.request({origins:broad})) return;
        await chrome.runtime.sendMessage({type:'watch',tabId,enabled:!watching});
        await scan();
      } catch { status.textContent = '未开启检测，请检查网站访问权限。'; }
    };
    let frames;
    try {
      frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true }, func: scanFrame
      });
    } catch {
      // 有的页面嵌入了不允许访问的播放器，至少尝试扫描主页面。
      frames = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: scanFrame });
    }
    if (cached) frames.push({result:{items:cached,streams:[]}});
    const { items, streams, defaultTitle } = collect(frames);
    recordingTitle = defaultTitle;
    status.textContent = items.length ? '找到 ' + items.length + ' 个媒体资源' : '暂未找到可保存的资源';
    items.forEach((item, i) => renderRow(tab.id, item, i + 1));
    const tips = [];
    if (watching) tips.push('正在检测此标签页。重新播放或刷新网页，再打开扩展查看新增资源。');
    if (streams.includes('媒体分片') && !items.some(isManifest)) tips.push('只检测到分片。可在播放前开启增强检测，或使用实时录制。');
    if (items.some(i => i.blob)) tips.push('Blob 仅在网页提供完整、可读取的视频文件时才能保存。');
    if (items.some(i => i.source === 'resource')) tips.push('请求记录可能包含预览片段或无声视频。');
    if (!items.length) tips.push('先播放几秒再扫描。跨站播放器可尝试在新标签页打开。');
    hint.textContent = tips.join('\n');
    hint.hidden = !tips.length;
  } catch {
    status.textContent = '无法访问此页，请在允许扩展运行的网页上重试。';
  } finally { refresh.disabled = false; }
}

$('#record').onclick = () => openTask({mode:'record',name:recordingTitle});
$('#history').onclick = () => openTask({mode:'center'});
$('#local').onclick = () => openTask({mode:'local'});
$('#revoke').onclick = async () => {
  const {origins} = await chrome.permissions.getAll();
  if (origins.length) await chrome.permissions.remove({origins});
  const keys = Object.keys(await chrome.storage.session.get()).filter(k=>k.startsWith('watch-'));
  await Promise.all(keys.map(key=>chrome.runtime.sendMessage({type:'watch',tabId:Number(key.slice(6)),enabled:false})));
  await scan();
};
refresh.onclick = scan;
scan();
