// 每个时间点都从首帧重新计算，避免 29.97 / 59.94 fps 长片逐帧取整后音画漂移。
export const TARGET_FPS=120;
export class FrameClock {
  constructor(rate, length) {
    if (![30,60].some(fps=>Math.abs(fps-rate)<fps*0.01))
      throw Error('检测到 '+(Number.isFinite(rate)?+rate.toFixed(2)+' fps':'未知帧率')+'，补帧仅支持 30 或 60 fps 片源，请选择「保留原帧率」。');
    if (!Number.isFinite(length) || length<=0) throw Error('无法确认视频时长，请保留原帧率。');
    this.rate=rate;
    this.length=length;
    this.total=Math.round(length*TARGET_FPS);
    this.index=0;
  }
  // 收到后一帧后，才知道两帧之间各个采样点的插值比例。片尾保持最后一帧。
  push(time, duration) {
    this.start ??= time;
    const prev=this.previous ?? time;
    const gap=time-prev;
    if (!Number.isFinite(time) || gap<0 || gap>3/this.rate || duration>3/this.rate)
      throw Error('视频时间戳不连续，已停止补帧，请保留原帧率。');
    const end=this.start+this.length;
    const last=time+duration>=end-0.00001;
    const frames=[];
    while (this.index<this.total) {
      const timestamp=this.start+this.index/TARGET_FPS;
      if (!last && timestamp>=time-0.000001) break;
      const next=++this.index===this.total ? end : this.start+this.index/TARGET_FPS;
      frames.push({timestamp,duration:next-timestamp,mix:gap ? Math.min(1,Math.max(0,(timestamp-prev)/gap)) : 1});
    }
    this.previous=time;
    return frames;
  }
  verify() {
    if (!this.total || this.index!==this.total)
      throw Error('补帧未覆盖完整视频，已停止导出，请保留原帧率。');
  }
}

export function luminance(rgba, y) {
  for (let i=0,k=0;i<y.length;i++,k+=4)
    y[i]=(54*rgba[k]+183*rgba[k+1]+19*rgba[k+2]+128)>>8;
}

// 在两帧的中间位置搜索对称位移。窗口比输出块大，让平坦区域也能参考附近轮廓。
export function motionField(a,b,w,h) {
  const block=Math.max(w,h)>960 ? 16 : 8;
  const stride=block/8;
  const columns=Math.ceil(w/block);
  const vectors=new Int8Array(columns*Math.ceil(h/block)*2);
  let difference=0, changed=0, count=0;
  for (let i=0;i<a.length;i+=17) {
    const d=Math.abs(a[i]-b[i]);
    difference+=d;
    if (d>25) changed++;
    count++;
  }
  // 大范围突变时保留硬切，避免把两个镜头叠在一起。
  if (difference>count*45 && changed>count*0.55) return null;
  for (let top=0,k=0;top<h;top+=block) {
    for (let left=0;left<w;left+=block,k+=2) {
      const margin=block;
      const x0=Math.max(margin,left-block/2), x1=Math.min(w-margin,left+block*1.5);
      const y0=Math.max(margin,top-block/2), y1=Math.min(h-margin,top+block*1.5);
      if (x1<=x0 || y1<=y0) continue;
      const pixels=Math.ceil((x1-x0)/stride)*Math.ceil((y1-y0)/stride);
      let best=Infinity, vx=0, vy=0;
      function tryVector(dx,dy) {
        const ax=Math.floor(dx/2), ay=Math.floor(dy/2);
        const offsetA=-ay*w-ax, offsetB=(dy-ay)*w+dx-ax;
        let cost=(Math.abs(dx)+Math.abs(dy))*pixels*0.08;
        for (let y=y0;y<y1;y+=stride) {
          for (let i=y*w+x0,stop=y*w+x1;i<stop;i+=stride)
            cost+=Math.abs(a[i+offsetA]-b[i+offsetB]);
          if (cost>=best) return;
        }
        best=cost; vx=dx; vy=dy;
      }
      tryVector(0,0);
      if (best<pixels) continue;
      for (let step=block/2;step>=1;step/=2) {
        const cx=vx, cy=vy;
        for (let dy=-step;dy<=step;dy+=step)
          for (let dx=-step;dx<=step;dx+=step)
            if (dx || dy) tryVector(cx+dx,cy+dy);
      }
      if (best<pixels*18) { vectors[k]=vx; vectors[k+1]=vy; }
    }
  }
  return {block,vectors};
}

// 沿位移反向采样两帧，再按时间混合。亚像素位移使用双线性插值。
export function interpolate(a,b,out,w,h,field,t) {
  if (!field) { out.set(t<0.5 ? a : b); return; }
  const {block,vectors}=field;
  const row=w*4;
  for (let y=0,k=0;y<h;y+=block) {
    for (let x=0;x<w;x+=block,k+=2) {
      const dx=vectors[k], dy=vectors[k+1];
      const sx=-dx*t, sy=-dy*t, ix=Math.floor(sx), iy=Math.floor(sy);
      const fx=sx-ix, fy=sy-iy;
      const tl=(1-fx)*(1-fy), tr=fx*(1-fy), bl=(1-fx)*fy, br=fx*fy;
      const xmax=Math.min(x+block,w), ymax=Math.min(y+block,h);
      for (let py=y;py<ymax;py++) {
        for (let px=x,i=py*row+x*4;px<xmax;px++,i+=4) {
          const ax=px+ix, ay=py+iy, bx=ax+dx, by=ay+dy;
          if ((!dx && !dy) || Math.min(ax,bx,ay,by)<0 || Math.max(ax,bx)>=w-1 || Math.max(ay,by)>=h-1) {
            for (let c=i;c<i+3;c++) out[c]=a[c]*(1-t)+b[c]*t;
          } else {
            for (let c=i,j=ay*row+ax*4,l=by*row+bx*4;c<i+3;c++,j++,l++) {
              const p=a[j]*tl+a[j+4]*tr+a[j+row]*bl+a[j+row+4]*br;
              const q=b[l]*tl+b[l+4]*tr+b[l+row]*bl+b[l+row+4]*br;
              out[c]=p*(1-t)+q*t;
            }
          }
          out[i+3]=255;
        }
      }
    }
  }
}
