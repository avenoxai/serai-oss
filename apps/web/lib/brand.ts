export const BRAND_NAME = "Serai";

// Canonical production origin for the public marketing surface. Used as Next's
// `metadataBase` so relative OG/Twitter image URLs (e.g. /landing/og.jpg) resolve to an
// absolute production URL in the prerendered HTML — without it Next emits the image as a
// localhost URL and every social unfurl (X / Slack / iMessage / LinkedIn) breaks.
export const SITE_URL = "https://serai.run";

export const BRAND_DESCRIPTION =
  "Agent-first memory, approvals, receipts, skills, and tool routing.";

export const BRAND_ASSETS = {
  mark: "/brand/serai-mark.svg",
  wordmark: "/brand/serai-wordmark.svg",
  lockup: "/brand/serai-lockup.svg",
  favicon: "/favicon.svg"
} as const;
