import {TransferPool} from './transfer.js';
import {cleanStem,kind} from './media.js';

window.mediaPool=new TransferPool();
const $ = id=>document.getElementById(id);
const owner = (await chrome.tabs.getCurrent()).id;
const store = chrome.storage.session;
const tasks = new Map();
let current;
function select(task) {
  if (current && current!==task) {
    const player=current.frame.contentDocument?.getElementById('player');
    if (player && !player.srcObject) player.pause();
    current.frame.hidden=true;
    current.button.setAttribute('aria-pressed','false');
  }
  current=task;
  $('empty').hidden=!!task;
  if (!task) return;
  task.frame.hidden=false;
  task.button.setAttribute('aria-pressed','true');
  task.button.scrollIntoView({block:'nearest',inline:'nearest'});
}
function remove(key) {
  const task=tasks.get(key);
  if (!task) return;
  if ((task.busy || task.unsaved) && !confirm('移除此任务会丢失进度或未保存的视频，确定移除吗？')) return;
  task.entry.remove();
  task.frame.remove();
  tasks.delete(key);
  store.remove(key);
  $('count').textContent=tasks.size;
  if(current===task) select([...tasks.values()].at(-1));
}
function add(key,item) {
  if (!key.startsWith('job-') || item?.owner!==owner || tasks.has(key)) return;
  const entry=$('entry').content.firstElementChild.cloneNode(true);
  const button=entry.querySelector('.select');
  const title=entry.querySelector('strong'), desc=entry.querySelector('small'), bar=entry.querySelector('progress');
  const type=({record:'录制',local:'视频增强',watch:'本地播放',preview:'预览'})[item.mode] || kind(item);
  title.textContent=cleanStem(item.name) || (item.mode==='record'?'实时录制':'本地视频');
  title.title=title.textContent;
  desc.textContent=type+' · 准备中';
  const frame=document.createElement('iframe');
  frame.title=title.textContent;
  frame.src='task.html#'+key;
  const task={entry,button,frame};
  frame.addEventListener('taskchange',({detail})=>{
    task.busy=detail.busy;
    task.unsaved=detail.unsaved;
    if (detail.name) title.title=title.textContent=frame.title=detail.name;
    desc.title=desc.textContent=type+' · '+detail.label;
    bar.hidden=detail.progress===null;
    if (detail.progress==='waiting') bar.removeAttribute('value');
    else if (detail.progress!==null) bar.value=detail.progress;
  });
  button.onclick=()=>select(task);
  const close=entry.querySelector('.close');
  close.setAttribute('aria-label','移除 '+title.textContent);
  close.onclick=()=>remove(key);
  tasks.set(key,task);
  $('tasks').prepend(entry);
  $('count').textContent=tasks.size;
  $('panes').append(frame);
  select(task);
}
// 历史记录仅关联仍在任务中心的成片。关闭过的任务由用户选择本地文件播放。
window.findSavedTask=id=>{
  const task=[...tasks.values()].find(t=>t.frame.dataset.savedId===String(id));
  if (!task) return;
  return {play() {
    select(task);
    const video=task.frame.contentDocument.getElementById('player');
    video.scrollIntoView({block:'center'});
    video.play().catch(()=>{});
  }};
};
$('history').onclick=()=>{
  document.getElementById('log')?.remove();
  const frame=document.createElement('iframe');
  frame.id='log';frame.title='下载记录';frame.src='task.html#history';
  $('panes').append(frame);
  select({frame,button:$('history')});
};
for (const [id,mode] of [['watchLocal','watch'],['local','local']]) {
  $(id).onclick=()=>store.set({['job-'+crypto.randomUUID()]:{owner,mode,created:Date.now()}});
}
window.addEventListener('beforeunload',e=>{
  if ([...tasks.values()].some(t=>t.busy || t.unsaved)) {e.preventDefault();e.returnValue=true;}
});
chrome.storage.session.onChanged.addListener(changes=>{
  for (const [key,change] of Object.entries(changes)) add(key,change.newValue);
});
const saved=Object.entries(await store.get()).filter(([,v])=>v?.owner===owner);
for (const [key,item] of saved.sort((a,b)=>a[1].created-b[1].created)) add(key,item);
