/** Compact browser context for support reports. */
export function reportEnvironment(userAgent: string, maxTouchPoints: number): string {
  const agent = userAgent.trim().replace(/\s+/g, " ").slice(0, 240) || "unknown browser";
  const touch = Number.isFinite(maxTouchPoints) && maxTouchPoints > 0 ? "touch " + Math.floor(maxTouchPoints) : "no touch";
  return agent + "; " + touch;
}
