import {
  runtimeV2EvidenceVersion,
  runtimeV2ObservationDigest,
} from "../../lib/runtime-v2";
import { extractReadFileWindowMetadata } from "../../lib/readFileWindow";

/**
 * A read window is presentation evidence, not file-version authority. Exact
 * read_file evidence always hashes the complete raw file so Plan review and
 * post-approval freshness checks compare the same bytes. Non-`read_file` tools
 * and unverified `read_file` outputs return an `obs:` observation digest so
 * they can never masquerade as a disk file version.
 */
export async function resolveRuntimeV2SourceEvidenceVersion(input: {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly output: unknown;
  readonly readExactFile?: () => Promise<unknown>;
}): Promise<string> {
  if (input.toolName !== "read_file") {
    return runtimeV2ObservationDigest(input.output);
  }
  if (input.args.__raw === true) {
    return runtimeV2EvidenceVersion(input.output);
  }
  const observedVersion = typeof input.output === "string"
    ? extractReadFileWindowMetadata(input.output)?.contentVersion
    : "";
  if (/^sha256-[a-f0-9]{64}$/.test(observedVersion || "")) {
    return observedVersion!;
  }
  if (input.readExactFile) {
    return runtimeV2EvidenceVersion(await input.readExactFile());
  }
  return runtimeV2ObservationDigest(input.output);
}
