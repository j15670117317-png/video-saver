import { alarmName, canRetryDownload, RETRY_MS } from './retry.js';

// Chrome 的下载会在弹窗关闭后继续。用一次性闹钟唤醒休眠的 MV3 后台。
export function registerDownloadRetries(api) {
  const {alarms,downloads,storage:{session},runtime}=api;
  const queue=new Map();
  function serial(id, action) {
    const next=(queue.get(id)||Promise.resolve()).then(action).catch(()=>{
      console.warn('拾片未能恢复下载，请在下载记录中检查任务。');
    });
    queue.set(id,next);
    next.then(()=>{ if (queue.get(id)===next) queue.delete(id); });
    return next;
  }
  async function clear(id) {
    const key=alarmName(id);
    await alarms.clear(key);
    await session.remove(key);
  }
  async function schedule(id) {
    const key=alarmName(id);
    if ((await session.get(key))[key]) return;
    const when=Date.now()+RETRY_MS;
    await session.set({[key]:when});
    try { await alarms.create(key,{when}); }
    catch (error) { await session.remove(key); throw error; }
  }
  async function check(id) {
    const [entry]=await downloads.search({id});
    if (canRetryDownload(entry,runtime.id)) await schedule(id);
    else if ((await session.get(alarmName(id)))[alarmName(id)]) await clear(id);
  }
  async function resume(id) {
    const key=alarmName(id);
    const due=(await session.get(key))[key];
    if (!due) return;
    if (due>Date.now()) return alarms.create(key,{when:due});
    await clear(id);
    const [entry]=await downloads.search({id});
    if (!canRetryDownload(entry,runtime.id)) return;
    const newer=async()=> (await downloads.search({url:entry.url,startedAfter:entry.startTime}))
      .some(d=>d.id!==id && d.byExtensionId===runtime.id);
    if (await newer()) return;
    if (globalThis.navigator?.onLine===false) return schedule(id);
    if (entry.canResume) {
      // Chrome 可能接受后台 resume 调用但仍保持中断，需核实实际状态。
      try { await downloads.resume(id); } catch { /* 下面重新检查任务 */ }
      await new Promise(resolve=>setTimeout(resolve,1500));
      const [current]=await downloads.search({id});
      if (!canRetryDownload(current,runtime.id) || await newer()) return;
      if (current.bytesReceived!==entry.bytesReceived || current.error!==entry.error) {
        await schedule(id);
        return;
      }
    }
    // 无法续传则重新发起下载，保留另存窗口，避免悄悄写到其他位置。
    const name=entry.filename?.split(/[\\/]/).pop();
    const options={url:entry.url,conflictAction:'uniquify',saveAs:true};
    if (name) options.filename=name;
    await downloads.download(options);
  }

  downloads.onChanged.addListener(delta=>{
    if (delta.state?.current==='interrupted' || delta.error?.current) {
      return serial(delta.id,()=>check(delta.id));
    }
    if (delta.state || delta.paused) return serial(delta.id,async()=>{
      const key=alarmName(delta.id);
      if ((await session.get(key))[key]) await check(delta.id);
    });
  });
  downloads.onErased.addListener(id=>serial(id,()=>clear(id)));
  alarms.onAlarm.addListener(({name})=>{
    const match=/^net-retry-(\d+)$/.exec(name);
    if (match) return serial(Number(match[1]),()=>resume(Number(match[1])));
  });
  runtime.onMessage.addListener((message,sender,reply)=>{
    if (sender.id!==runtime.id || message.type!=='stopRetry' || !Number.isInteger(message.id)) return;
    serial(message.id,()=>clear(message.id)).then(()=>reply(true));
    return true;
  });
}
