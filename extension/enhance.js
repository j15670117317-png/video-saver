import {FrameClock, luminance, motionField, interpolate} from './interpolate.js';

// 保留横竖方向和比例，编码器要求宽高为偶数。超出上限时不偷偷缩小原片。
export function outputSize(w, h, mode) {
  if (![w,h].every(n=>Number.isFinite(n) && n>=2)) throw Error('无法识别视频尺寸。');
  const longer = Math.max(w,h), shorter = Math.min(w,h);
  if (longer>1920 || shorter>1080) throw Error('增强仅支持长边不超过 1920、短边不超过 1080 的视频，请保留原画。');
  const factor = mode==='upscale' ? Math.min(2,1920/longer,1080/shorter) : 1;
  const even = n=>2*Math.round(n*factor/2);
  return {width:even(w),height:even(h)};
}

// 在源分辨率处理亮度。先记录原始亮度，避免已修改的像素影响同一帧后续的邻域。
export function filterFrame(rgba, w, h, y) {
  luminance(rgba,y);
  for (let row=1;row<h-1;row++) {
    const end=(row+1)*w-1;
    for (let i=row*w+1;i<end;i++) {
      const c=y[i], l=y[i-1], r=y[i+1], u=y[i-w], d=y[i+w];
      const lo=Math.min(l,r,u,d,c), hi=Math.max(l,r,u,d,c);
      const span=hi-lo;
      const blur=(4*c+2*(l+r+u+d)+y[i-w-1]+y[i-w+1]+y[i+w-1]+y[i+w+1])/16;
      const detail=c-blur;
      // 平坦区域抑制小幅噪点，轮廓处提高局部对比度，限制过冲以减少白边。
      const gain=Math.min(0.9,Math.max(-0.65,(span-20)*0.045));
      const delta=Math.max(-10,lo-c-2,Math.min(10,hi-c+2,gain*detail));
      const k=i*4;
      rgba[k]+=delta;
      rgba[k+1]+=delta;
      rgba[k+2]+=delta;
    }
  }
}

export async function enhancementOptions(input, {mode, fps}, onSize) {
  if (!globalThis.VideoEncoder || !globalThis.VideoDecoder || !globalThis.OffscreenCanvas)
    throw Error('当前环境无法进行视频增强，请使用支持 WebCodecs 的 Chrome 或关闭增强。');
  const track=await input.getPrimaryVideoTrack();
  if (!track || !await track.canDecode()) throw Error('无法解码此视频，请尝试保存原文件。');
  if (await track.hasHighDynamicRange()) throw Error('暂不增强 HDR 视频，请保留原画。');
  const w=await track.getDisplayWidth(), h=await track.getDisplayHeight();
  const {width,height}=outputSize(w,h,mode);
  const source=new OffscreenCanvas(w,h);
  const ctx=source.getContext('2d',{willReadFrequently:true,alpha:false});
  const luma=new Uint8Array(w*h);
  const dest=width===w && height===h ? source : new OffscreenCanvas(width,height);
  const out=dest.getContext('2d',{alpha:false});
  if (!ctx || !out) throw Error('无法创建画布，请关闭增强后重试。');
  out.imageSmoothingEnabled=true;
  out.imageSmoothingQuality='high';
  let clock, previous, previousLuma, middle;
  if (fps) {
    const {averagePacketRate}=await track.computePacketStats(120);
    const length=await track.computeDuration()-Math.max(0,await track.getFirstTimestamp());
    clock=new FrameClock(averagePacketRate,length);
    previousLuma=new Uint8Array(w*h);
    middle=ctx.createImageData(w,h);
  }
  onSize?.({w,h,width,height,rate:clock?.rate});
  function render(image) {
    ctx.putImageData(image,0,0);
    if (dest!==source) out.drawImage(source,0,0,width,height);
    return dest;
  }
  const video={
    codec:'avc',allowTransformationMetadata:false,processedWidth:width,processedHeight:height,
    process(sample) {
      sample.draw(ctx,0,0,w,h);
      const image=ctx.getImageData(0,0,w,h);
      if (mode) filterFrame(image.data,w,h,luma);
      else luminance(image.data,luma);
      if (!clock) return render(image);

      const frames=clock.push(sample.timestamp,sample.duration);
      const result=[];
      let field;
      try {
        for (const {timestamp,duration,mix} of frames) {
          let pixels=image;
          if (mix<0.0001) pixels=previous;
          else if (mix<0.9999) {
            if (field===undefined) field=motionField(previousLuma,luma,w,h);
            interpolate(previous.data,image.data,middle.data,w,h,field,mix);
            pixels=middle;
          }
          // 每个输出点立即快照，共用画布不能直接作为多帧结果返回。
          const start=Math.round(timestamp*1e6);
          result.push(new VideoFrame(render(pixels),{
            timestamp:start,duration:Math.round((timestamp+duration)*1e6)-start
          }));
        }
      } catch (error) {
        result.forEach(frame=>frame.close());
        throw error;
      }
      previous=image;
      previousLuma.set(luma);
      return result;
    }
  };
  return {video, clock, track, width, height};
}

// 转码在独立线程执行，避免逐帧处理阻塞任务页。
export function enhanceVideo(blobs, options, handle, signal, durations, report) {
  signal.throwIfAborted();
  const worker=new Worker(new URL('./enhance-worker.js',import.meta.url),{type:'module'});
  const cancel=()=>worker.postMessage({cancel:true});
  signal.addEventListener('abort',cancel,{once:true});
  return new Promise((resolve,reject)=>{
    worker.onerror=()=>reject(Error('增强线程出错，请关闭增强或换用较小的视频。'));
    worker.onmessage=({data})=>{
      if (data.error) reject(signal.aborted ? signal.reason : Error(data.error));
      else if (data.done) resolve(data.blob);
      else report(data);
    };
    worker.postMessage({blobs, options, durations, handle:handle || null});
  }).finally(()=>{
    signal.removeEventListener('abort',cancel);
    worker.terminate();
  });
}
