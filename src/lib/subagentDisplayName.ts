/** Names are presentation only. A persisted scope key can be a hash, even
 * in the name field of older snapshots. Keep the full objective in details. */
export function subagentDisplayName(job: {
  readonly name?: string;
  readonly scopeKey?: string;
  readonly allowedPaths?: readonly string[];
  readonly objective?: string;
}): string {
  const name = job.name?.trim();
  const internalKey = job.scopeKey?.includes(":");
  if (name && (!internalKey || name !== job.scopeKey)) return name;
  const paths = job.allowedPaths || [];
  const primary = paths[0]?.split(/[\\/]/).filter(Boolean).pop();
  if (primary && primary !== ".") return paths.length > 1 ? `${primary} +${paths.length - 1}` : primary;
  return job.objective?.trim().slice(0, 48) || (internalKey ? "" : job.scopeKey || "");
}
