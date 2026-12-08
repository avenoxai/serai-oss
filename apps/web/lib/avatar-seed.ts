// Pure, dependency-free avatar-seed derivation shared by the client account-menu and the
// server request-context. The rule: use a user-chosen shuffle seed if one has been saved to
// profile metadata, otherwise fall back to the immutable user id. Kept @supabase-free so it is
// safe to import in both the browser bundle and server code.
export function deriveAvatarSeed(userId: string, stored: unknown): string {
  const seed = typeof stored === "string" && stored.length > 0 ? stored : userId;
  return seed.normalize("NFC");
}
