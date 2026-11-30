import { expect, it } from "vitest";
import { parseKeyring } from "../apps/api/src/security/credential-vault";
import {
  encryptMailSecret,
  decryptMailSecret,
} from "../apps/api/src/security/mail-vault";
const ring = parseKeyring(
  JSON.stringify({ mail: "11".repeat(32) }),
  "mail",
  "22".repeat(32),
)!;
const context = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  id: "22222222-2222-4222-8222-222222222222",
  purpose: "gmail_refresh" as const,
};
it("binds protected mail tokens to company, purpose and connection", () => {
  const plain = Buffer.from("synthetic-refresh-token");
  const envelope = encryptMailSecret(plain, context, ring);
  expect(envelope.blob.includes(plain)).toBe(false);
  expect(decryptMailSecret(envelope, context, ring)).toEqual(plain);
  for (const changed of [
    { ...context, tenantId: "33333333-3333-4333-8333-333333333333" },
    { ...context, id: "44444444-4444-4444-8444-444444444444" },
    { ...context, purpose: "oauth_state" as const },
  ])
    expect(() => decryptMailSecret(envelope, changed, ring)).toThrow();
});
it("opens earlier keys during rotation and rejects tampering", () => {
  const envelope = encryptMailSecret(Buffer.from("local-only"), context, ring);
  const rotated = {
    active: "next",
    keys: { ...ring.keys, next: Buffer.alloc(32, 7) },
  };
  expect(decryptMailSecret(envelope, context, rotated).toString()).toBe(
    "local-only",
  );
  const tampered = { ...envelope, blob: Buffer.from(envelope.blob) };
  tampered.blob[20] ^= 1;
  expect(() => decryptMailSecret(tampered, context, rotated)).toThrow();
  expect(() =>
    decryptMailSecret(envelope, context, {
      active: "next",
      keys: { next: rotated.keys.next },
    }),
  ).toThrow();
});
it.each(["oauth_state", "gmail_refresh"] as const)(
  "canonicalizes UUID spelling for %s while preserving isolation",
  (purpose) => {
    const canonical = {
      tenantId: "aabbccdd-aabb-4aab-8aab-aabbccddeeff",
      id: "ffeeddcc-bbaa-4aab-8aab-ffeeddccbbaa",
      purpose,
    };
    const envelope = encryptMailSecret(
      Buffer.from("synthetic-token"),
      {
        ...canonical,
        tenantId: canonical.tenantId.toUpperCase(),
        id: canonical.id.toUpperCase(),
      },
      ring,
    );
    expect(decryptMailSecret(envelope, canonical, ring).toString()).toBe(
      "synthetic-token",
    );
    expect(() =>
      decryptMailSecret(
        envelope,
        { ...canonical, tenantId: "11111111-1111-4111-8111-111111111111" },
        ring,
      ),
    ).toThrow();
  },
);
