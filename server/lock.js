// Keyed async mutex: work for ONE key (a chat session, a call) runs strictly in order,
// while different keys run fully in parallel.
const tails = new Map();
export function withLock(key, fn) {
  const prev = tails.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  tails.set(key, next);
  next.finally(() => { if (tails.get(key) === next) tails.delete(key); }).catch(() => {});
  return next;
}
