import { z } from "zod";
import { isValidModelId } from "./model-info-schema.ts";
import type { RemotePricingData } from "./usage.ts";

const pricingSchema = z.object({
  currency: z.string().min(1),
  inputPerMillion: z.number().nonnegative(),
  cachedInputPerMillion: z.number().nonnegative().nullable(),
  outputPerMillion: z.number().nonnegative(),
});
const rateCardSchema = z.object({
  peak: pricingSchema,
  offPeak: pricingSchema,
});
const pricingTierSchema = z.object({
  condition: z.string().min(1),
  note: z.string().min(1).optional(),
  inputPerMillion: z.number().nonnegative(),
  cachedInputPerMillion: z.number().nonnegative().nullable().optional(),
  outputPerMillion: z.number().nonnegative(),
  isBase: z.boolean().optional(),
});
const tieredPricingSchema = z.object({
  pricing: pricingSchema,
  tiers: z.array(pricingTierSchema).min(1),
});
const remoteCatalogEntrySchema = z.object({
  sourceUrl: z.string().min(1).optional(),
  updatedAt: z.string().min(1).optional(),
  models: z.record(
    z.string().refine(isValidModelId, { message: "Invalid model ID" }),
    rateCardSchema.or(tieredPricingSchema).or(pricingSchema),
  ),
});
export const remotePricingSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  catalogs: z.record(z.string(), remoteCatalogEntrySchema),
});

export function parseRemotePricing(value: unknown): RemotePricingData {
  const result = remotePricingSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.length ? issue.path.join(".") : "value"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid remote pricing data: ${details}`);
  }
  return result.data as RemotePricingData;
}

// Validates `value` against the remote pricing schema but returns the
// original object unchanged so extra legacy fields survive.
export function validateRemotePricing(value: unknown): RemotePricingData {
  const result = remotePricingSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.length ? issue.path.join(".") : "value"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid remote pricing data: ${details}`);
  }
  return value as RemotePricingData;
}
