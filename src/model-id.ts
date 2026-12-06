export function stripModelSnapshotSuffix(modelId: string): string {
  // Dated snapshots use -YYYY-MM-DD or -MMDD (e.g. deepseek-v4-flash-0731).
  return modelId.replace(/-(\d{4}-\d{2}-\d{2}|\d{4})$/, "");
}
