/** Paid danger-check paths that should lead /.well-known/x402 (and other catalog lists). */
export const DANGER_DISCOVERY_PATHS = ["/rug-check", "/token-safety", "/honeypot-check"] as const;

/** Put the $0.01 danger tools first, then the remaining paths in their original order. */
export function leadWithDangerPaths<T extends string>(paths: readonly T[]): T[] {
  const present = new Set<string>(paths);
  const first = DANGER_DISCOVERY_PATHS.filter((p) => present.has(p)) as T[];
  const rest = paths.filter((p) => !(DANGER_DISCOVERY_PATHS as readonly string[]).includes(p));
  return [...first, ...rest];
}
