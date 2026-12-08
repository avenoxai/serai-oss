export interface FakeSecretFixture {
  id: string;
  value: string;
}

const fakeHighEntropyBlob = Buffer.from("FAKE_TEST_HIGH_ENTROPY_BLOB_0001::".repeat(3)).toString("base64");

export const fakeSecretPositives: readonly FakeSecretFixture[] = Object.freeze([
  { id: "openai-key", value: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" },
  { id: "serai-agent-token", value: "sat_FAKETESTTOKENxxxxxxxxxxxxxxxx" },
  { id: "serai-owner-api-key", value: "serai_pat_FAKETESTTOKENxxxxxxxxxxxxxx" },
  { id: "serai-service-account-key", value: "serai_sk_FAKETESTTOKENxxxxxxxxxxxxxxx" },
  { id: "serai-claim-code", value: "SERAI-FAKE-TEST-CODE" },
  { id: "aws-access-key", value: "AKIAFAKETESTKEY00000" },
  { id: "jwt", value: "eyJFAKE000000.eyJFAKE111111.eyJFAKE222222" },
  { id: "supabase-token", value: "sbp_FAKETESTTOKENxxxxxxxxxxxxxxxx" },
  { id: "google-api-key", value: "AIzaFAKETESTTOKENxxxxxxxxxxxxxxxx" },
  { id: "high-entropy-base64", value: `secret: ${fakeHighEntropyBlob}` }
]);

export const fakeSecretNegatives: readonly FakeSecretFixture[] = Object.freeze([
  { id: "uuid", value: "550e8400-e29b-41d4-a716-446655440000" },
  { id: "sha256-hex", value: `sha256 ${"a".repeat(64)} verifies the chunk` },
  { id: "ordinary-prose", value: "review the encryption posture and the receipt chain ordering" },
  { id: "code-snippet", value: "const tokenLabel = 'example placeholder only';" },
  { id: "url", value: "https://example.test/docs?section=install" }
]);

export const fakeSeraiOwnedSecretIds = Object.freeze([
  "serai-agent-token",
  "serai-owner-api-key",
  "serai-service-account-key",
  "serai-claim-code"
] as const);
