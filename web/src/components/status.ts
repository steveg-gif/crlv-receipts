import type { DraftStatus } from "../../../shared/types.js";

const LABELS: Record<DraftStatus, string> = {
  extracting: "Reading…",
  extraction_failed: "Needs details",
  needs_review: "Draft",
  submitting: "Submitting…",
  submit_uncertain: "Check again",
  submit_failed: "Not submitted",
  partial: "Image not attached",
  submitted: "Submitted",
  discarded: "Discarded",
};

export const statusLabel = (s: DraftStatus | string) => LABELS[s as DraftStatus] ?? s;
