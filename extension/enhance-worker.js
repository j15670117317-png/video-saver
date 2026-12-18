import {Job} from './engine.js';

const job = new Job();
self.onmessage = async ({data})=>{
  if (data.cancel) { job.cancel(); return; }
  job.durations=data.durations;
  let last = -Infinity;
  try {
    const blob = await job.merge(data.blobs, false, data.handle, progress=>{
      if (performance.now()-last<150 && progress<1) return;
      last=performance.now();
      self.postMessage({progress});
    }, data.options, dimensions=>self.postMessage({dimensions}));
    self.postMessage({done:true,blob});
  } catch (error) {
    self.postMessage({error:error.message || '无法增强该视频，请保留原画。'});
  }
};
