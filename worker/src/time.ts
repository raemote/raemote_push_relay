export function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

export function utcDay(now: number): string {
  return new Date(now * 1000).toISOString().slice(0, 10);
}

export function nextMidnight(now: number): number {
  const date = new Date(now * 1000);
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) / 1000);
}
