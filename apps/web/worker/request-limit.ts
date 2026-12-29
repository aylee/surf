// Best-effort protection per isolate. Counts expire each UTC minute. Never
// log or export the peer key. The global limit also bounds the map size.
export function minuteBudget(perPeer: number, totalLimit: number) {
  const counts = new Map<string, number>();
  let minute = -1;
  let total = 0;
  return (request: Request, now: Date) => {
    const current = Math.floor(now.getTime() / 60_000);
    if (minute !== current) {
      minute = current;
      total = 0;
      counts.clear();
    }
    const peer = request.headers.get("CF-Connecting-IP")?.slice(0, 64) ?? "local";
    const used = counts.get(peer) ?? 0;
    const allowed = used < perPeer && total < totalLimit;
    if (allowed) {
      total++;
      counts.set(peer, used + 1);
    }
    return {
      allowed,
      headers: {
        "RateLimit-Limit": String(perPeer),
        "RateLimit-Remaining": String(allowed ? perPeer - used - 1 : 0),
        "RateLimit-Reset": String(60 - now.getUTCSeconds()),
      },
    };
  };
}
