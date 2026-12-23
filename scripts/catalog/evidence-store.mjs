// Evidence Store: the provenance layer of the catalog pipeline.
//
// Instead of only keeping final flat values, every (vendor, canonicalModelId,
// field) resolution is recorded with its candidates: who reported the value,
// at what tier, from which URL, when, and the exact quote supporting it.
// Benefits:
//   - traceability: every published value can be traced to a source;
//   - resilience: a vendor page being down never loses previously verified
//     evidence (the last good snapshot survives);
//   - lock protection: values curated by humans are marked locked and the
//     pipeline never overwrites them.
//
// Shape (persisted as data/catalog-evidence.json in CI):
// {
//   "schemaVersion": 1,
//   "vendors": {
//     "<vendor>": {
//       "<canonicalModelId>": {
//         "displayName": {
//           "candidates": [{ value, source, sourceUrl, tier, fetchedAt, quote }],
//           "resolved": { value, strategy, confidence },
//           "lockedBy": null | "manual"
//         }
//       }
//     }
//   }
// }
import { canonicalModelId } from "./aliases.mjs";

export const EVIDENCE_SCHEMA_VERSION = 1;

export const TIER_ORDER = { official: 4, structured: 3, search: 2, community: 1 };

/**
 * Records one source's claim for a field. Newer claims append; duplicates
 * (same source + value) refresh fetchedAt instead of stacking.
 * @param {any} store
 * @param {{ vendor: string, rawModelId: string, field: string, value: any, source: string, sourceUrl?: string, tier?: string, fetchedAt?: string, quote?: string }} claim
 * @returns {any}
 */
export function recordEvidence(store, { vendor, rawModelId, field, value, source, sourceUrl, tier, fetchedAt, quote }) {
  const id = canonicalModelId({ vendor, rawId: rawModelId });
  if (!id || value === undefined || value === null) return store;
  const vendors = store.vendors ??= {};
  const vendorEntry = vendors[vendor] ??= {};
  const modelEntry = vendorEntry[id] ??= {};
  const entries = (modelEntry[field] ??= { candidates: [], resolved: null, lockedBy: null });
  const candidates = entries.candidates;
  const duplicate = candidates.some(
    (c) => c.source === source && JSON.stringify(c.value) === JSON.stringify(value),
  );
  if (!duplicate) {
    candidates.push({ value, source, sourceUrl: sourceUrl ?? null, tier: tier ?? null, fetchedAt: fetchedAt ?? null, quote: quote ?? null });
  } else {
    const existing = candidates.find((c) => c.source === source && JSON.stringify(c.value) === JSON.stringify(value));
    existing.fetchedAt = fetchedAt ?? existing.fetchedAt;
    existing.sourceUrl = sourceUrl ?? existing.sourceUrl;
    existing.quote = quote ?? existing.quote;
  }
  // Keep the candidate list bounded (most recent first).
  entries.candidates = candidates
    .sort((a, b) => (b.fetchedAt ?? "").localeCompare(a.fetchedAt ?? ""))
    .slice(0, 12);
  return store;
}

/** Picks the resolved value from candidates: highest tier wins; within a
 * tier the most recent claim wins. Fields already curated by humans
 * (lockedBy === "manual") are never re-resolved. */
export function resolveEvidence(store, { vendor, modelId, field, now = new Date().toISOString() }) {
  const entry = store?.vendors?.[vendor]?.[modelId]?.[field];
  if (!entry || entry.lockedBy === "manual") return entry?.resolved ?? null;
  const candidates = entry.candidates ?? [];
  if (candidates.length === 0) return null;
  const best = candidates
    .slice()
    .sort(
      (a, b) =>
        ((TIER_ORDER[b.tier] ?? 0) - (TIER_ORDER[a.tier] ?? 0)) ||
        (b.fetchedAt ?? "").localeCompare(a.fetchedAt ?? ""),
    )[0];
  entry.resolved = { value: best.value, strategy: best.tier, confidence: best.tier === "official" ? "high" : "medium", resolvedAt: now };
  return entry.resolved;
}

/** Marks a field as human-curated: the pipeline must never overwrite it. */
export function lockEvidence(store, { vendor, modelId, field }) {
  const entry = store?.vendors?.[vendor]?.[modelId]?.[field];
  if (entry) entry.lockedBy = "manual";
  return store;
}

export function emptyEvidenceStore() {
  return { schemaVersion: EVIDENCE_SCHEMA_VERSION, vendors: {} };
}

export function readEvidenceStore(raw) {
  if (typeof raw !== "string" || !raw.trim()) return emptyEvidenceStore();
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.schemaVersion !== EVIDENCE_SCHEMA_VERSION) return emptyEvidenceStore();
    return parsed;
  } catch {
    return emptyEvidenceStore();
  }
}
