// Community source adapters: feed claims into the corroboration radar.
//
// Collection itself needs per-source credentials (X API key, forum scrapers),
// which the user supplies later. The adapter layer is deliberately pluggable:
//   - env COMMUNITY_CLAIMS_FILE: a local JSON file of claims (testing, or
//     self-curated feeds);
//   - env COMMUNITY_CLAIMS_URL: any HTTP endpoint returning
//     [{ source, value, isRumor, isOfficialAccount }].
//
// Every claim is normalized and handed to evaluateCommunityClaims; adoptable
// claims are recorded into the evidence store at the "community" tier (the
// lowest tier: they fill only gaps nothing else covers, and never prices
// without further corroboration).
import { evaluateCommunityClaims } from "./community-radar.mjs";
import { canonicalModelId } from "./aliases.mjs";
import { recordEvidence } from "./evidence-store.mjs";

function normalizeClaims(raw, warn) {
  const claims = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== "object") continue;
    const id = canonicalModelId({ vendor: String(item.vendor ?? "community"), rawId: String(item.modelId ?? "") });
    if (!id) {
      warn(`community: skipping claim without a model id (${item.source ?? "?"})`);
      continue;
    }
    claims.push({
      source: String(item.source ?? "unknown"),
      value: { modelId: id, ...(item.fields ?? {}) },
      isRumor: Boolean(item.isRumor),
      isOfficialAccount: Boolean(item.isOfficialAccount),
    });
  }
  return claims;
}

/**
 * @param {{ fetchText?: (url: string) => Promise<string>, warn: (msg: string) => void, evidence: any }} deps
 * @returns {Promise<string[]>} adopted model ids (for the run report).
 */
export async function collectCommunityClaims({ fetchText, warn, evidence }) {
  const claimsFile = String(process.env.COMMUNITY_CLAIMS_FILE || "").trim();
  const claimsUrl = String(process.env.COMMUNITY_CLAIMS_URL || "").trim();
  if (!claimsFile && !claimsUrl) return [];

  let raw;
  try {
    if (claimsFile) {
      const fs = await import("node:fs");
      raw = JSON.parse(fs.readFileSync(claimsFile, "utf8"));
    } else {
      raw = JSON.parse(await fetchText(claimsUrl));
    }
  } catch (error) {
    warn(`community: fetch failed (${error.message}); continuing without it`);
    return [];
  }

  const claims = normalizeClaims(raw, warn);
  if (claims.length === 0) return [];

  const verdict = evaluateCommunityClaims({ claims });
  const adopted = new Set();
  if (verdict.verdict === "adopt") {
    // Official statements and multi-source corroborations share one value;
    // every claim in an adoptable batch is adoptable.
    for (const claim of claims) adopted.add(claim.value.modelId);
    for (const id of adopted) {
      for (const [key, value] of Object.entries(claimFields(claims))) {
        if (key === "modelId" || value === undefined || value === null) continue;
        recordEvidence(evidence, {
          vendor: "community", rawModelId: id, field: key, value,
          source: `community:${claims[0].source}`, sourceUrl: null,
          tier: "community", fetchedAt: new Date().toISOString(), quote: null,
        });
      }
    }
  } else {
    warn(`community radar: ${verdict.reasons.join("; ")}`);
  }
  return [...adopted];
}

function claimFields(claims) {
  const fields = {};
  for (const claim of claims) {
    for (const [key, value] of Object.entries(claim.value ?? {})) {
      if (key === "modelId") continue;
      if (fields[key] === undefined) fields[key] = value;
    }
  }
  return fields;
}
