import pricingJson from "../../data/pricing.json" with { type: "json" };
import modelInfoJson from "../../data/model-info.json" with { type: "json" };
import { parseRemotePricing } from "./pricing-schema.ts";
import { parseRemoteModelInfo } from "./model-info-schema.ts";
import type { RemotePricingData } from "./usage.ts";
import type { RemoteModelInfoData } from "./model-info.ts";

// Language-neutral bundled data shared by the TS app and the Rust core
// (crates/heimdall-core includes the same JSON files at compile time).
// JSON modules have a null prototype; clone into plain objects and normalize
// through the shared schemas so the in-memory shape matches what the former
// generated TS constants produced.
export const BUILTIN_PRICING_DATA: RemotePricingData = parseRemotePricing(
  JSON.parse(JSON.stringify(pricingJson)),
);
export const BUILTIN_MODEL_INFO_DATA: RemoteModelInfoData = parseRemoteModelInfo(
  JSON.parse(JSON.stringify(modelInfoJson)),
) as RemoteModelInfoData;
