/**
 * Small helpers that were copied verbatim into several control-api modules.
 * Each export below is byte-for-byte the same logic as the copies it replaced.
 */
import { createHash } from 'node:crypto';

const noStore = { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' };

export const present = v => v !== undefined && v !== '';
export const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const withTimeout=(promise,ms)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),ms);timer.unref?.();})]).finally(()=>clearTimeout(timer));};
export const digest = value => createHash('sha256').update(value).digest('hex');
export function respond(res, status, body, extra = {}) {
  res.writeHead(status, { ...noStore, ...extra });
  res.end(JSON.stringify(body));
}
