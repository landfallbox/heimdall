// Community source corroboration radar (spec §6).
//
// Community sources (X/Twitter, forums) are unreliable by default. A claim
// becomes adoptable only when it survives the corroboration rules; otherwise
// it stays on the candidate watchlist and never touches production data.
//
// Rules (locked decision #4):
//   1. Official account -> accurate, adoptable outright.
//   2. >= 2 independent sources agree on the value AND none of them is
//      labeled rumor -> adoptable.
//   3. A rumor-labeled source agreeing with an unlabeled one does NOT
//      corroborate: clickbait authors echo each other; that agreement is
//      treated as clickbait echo -> watchlist.
//   4. Anything else -> watchlist (alert only, never auto-publish).
//
// Collection adapters (which feeds claims into evaluateCommunityClaims) are
// wired separately once a source API is available; the engine itself is
// source-agnostic.

/**
 * @param {{ claims: Array<{
 *   source: string,
 *   value: any,
 *   isRumor?: boolean,
 *   isOfficialAccount?: boolean,
 *   fetchedAt?: string
 * }> }} input
 * @returns {{ verdict: "adopt" | "watchlist", reasons: string[] }}
 */
export function evaluateCommunityClaims({ claims = [] }) {
  const reasons = [];
  const relevant = claims.filter((c) => c.value !== undefined && c.value !== null);
  if (relevant.length === 0) {
    return { verdict: "watchlist", reasons: ["no community claims to evaluate"] };
  }

  // Rule 1: an official account's statement is accurate by default.
  const official = relevant.filter((c) => c.isOfficialAccount === true);
  if (official.length > 0) {
    reasons.push(`official account statement from ${official.map((c) => c.source).join(", ")}: adoptable`);
    return { verdict: "adopt", reasons };
  }

  // Group agreeing claims by value; track whether any agreement partner is
  // rumor-labeled (rule 3) or fully independent (rule 2).
  const groups = new Map(); // key(value) -> { sources, hasRumor }
  for (const claim of relevant) {
    const key = JSON.stringify(claim.value);
    const group = groups.get(key) ?? { sources: [], hasRumor: false };
    group.sources.push(claim.source);
    if (claim.isRumor) group.hasRumor = true;
    groups.set(key, group);
  }

  for (const [value, group] of groups) {
    if (group.sources.length >= 2 && !group.hasRumor) {
      reasons.push(
        `${group.sources.join(" + ")} independently agree on ${describeValue(value)}: adoptable`,
      );
      return { verdict: "adopt", reasons };
    }
    if (group.sources.length >= 2 && group.hasRumor) {
      reasons.push(
        `${group.sources.join(" + ")} agree but a rumor-labeled source is involved: treated as clickbait echo, watchlist`,
      );
    }
  }

  reasons.push("claims lack multi-source corroboration: watchlist");
  return { verdict: "watchlist", reasons };
}

function describeValue(serialized) {
  try {
    const value = JSON.parse(serialized);
    if (typeof value === "string") return `"${value}"`;
    if (typeof value === "number") return String(value);
    return JSON.stringify(value);
  } catch {
    return serialized;
  }
}
