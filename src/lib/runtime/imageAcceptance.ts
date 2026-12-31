// Bounded by the single visual transport slot. These are resource limits,
// independent of the subject, user language and desired appearance.
export const INSPECT_IMAGES = "inspect_images";
export const MAX_REVIEW_IMAGES = 6;
export const MAX_IMAGE_PATH_LENGTH = 512;
export const MAX_IMAGE_FINDINGS_LENGTH = 1000;

export interface ImageReviewReceipt {
  readonly inspectionKey: string;
  readonly providerKey: string;
  /** A script output has a disk digest in addition to the encoded preview digest. */
  readonly files: readonly (import("../imageInspection").ImageVersion & { readonly fileVersion?: string })[];
  readonly findings: string;
}
