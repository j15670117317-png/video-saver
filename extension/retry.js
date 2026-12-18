export const RETRY_MS = 120_000;

// 同一个任务的所有分片共用一个等待信号。等待期间不占用下载并发额度。
export class RetryGate {
  until = 0;
  pending = null;
  constructor(signal, onChange) {
    this.onChange = onChange;
    signal.addEventListener('abort', () => this.wake(), {once:true});
  }
  schedule(delay=0, access=null) {
    const until = Date.now() + Math.max(RETRY_MS, delay);
    if (this.pending && (!delay || until<=this.until)) return;
    this.until = until;
    if (!this.pending) this.pending = new Promise(resolve=>{ this.resolve=resolve; });
    clearTimeout(this.timer);
    const tick = () => {
      const remaining=this.until-Date.now();
      if (remaining>0) this.timer=setTimeout(tick,Math.min(remaining,2_147_000_000));
      else this.wake();
    };
    tick();
    this.onChange?.(until,access);
  }
  wake() {
    if (!this.pending) return;
    clearTimeout(this.timer);
    this.until=0;
    this.pending=null;
    this.resolve();
    this.onChange?.(0);
  }
}

const networkErrors = new Set([
  'NETWORK_FAILED','NETWORK_TIMEOUT','NETWORK_DISCONNECTED','NETWORK_SERVER_DOWN',
  'SERVER_UNREACHABLE','SERVER_CONTENT_LENGTH_MISMATCH','SERVER_FAILED'
]);

export function canRetryDownload(item, extensionId) {
  return !!item && item.byExtensionId===extensionId && /^https?:\/\//i.test(item.url) &&
    networkErrors.has(item.error) && item.state==='interrupted';
}
export const alarmName = id=>'net-retry-'+id;
