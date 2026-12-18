import {Input,ALL_FORMATS,BlobSource,BufferTarget,Output,Mp4OutputFormat,Conversion} from './vendor/mediabunny.min.mjs';

// fMP4 原样追加。Chrome 不能直接追加 TS，将单个分片转封装，独立于最终保存流程。
self.onmessage=async ({data:{index,blob,init,separate}})=>{
  const input=new Input({formats:ALL_FORMATS,source:new BlobSource(blob)});
  try {
    let mime,bytes,start;
    if (init) {
      mime=await input.getMimeType();
      bytes=await blob.arrayBuffer();
    } else {
      const output=new Output({format:new Mp4OutputFormat({fastStart:'fragmented'}),target:new BufferTarget()});
      const conversion=await Conversion.init({input,output,tracks:'primary',showWarnings:false,
        video:{discard:index>0},audio:{discard:separate && index===0}});
      if (!conversion.isValid) throw Error();
      start=await input.getFirstTimestamp(conversion.utilizedTracks);
      await conversion.execute();
      mime=await output.getMimeType();
      bytes=output.target.buffer;
    }
    self.postMessage({index,mime,bytes,start},[bytes]);
  } catch { self.postMessage({error:true}); }
  finally { input.dispose(); }
};
