import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Keyring, VaultEnvelope } from "./credential-vault";

export type MailVaultContext = {
  tenantId: string;
  id: string;
  purpose: "oauth_state" | "gmail_refresh";
};
function aad(context: MailVaultContext): Buffer {
  z.uuid().parse(context.tenantId);
  z.uuid().parse(context.id);
  z.enum(["oauth_state", "gmail_refresh"]).parse(context.purpose);
  return Buffer.from(
    JSON.stringify([
      "conta-agil:mail:v1",
      context.tenantId.toLowerCase(),
      context.purpose,
      context.id.toLowerCase(),
    ]),
  );
}
export function encryptMailSecret(
  plain: Buffer,
  context: MailVaultContext,
  keyring: Keyring,
): VaultEnvelope {
  if (
    !plain.length ||
    plain.length > 65536 ||
    keyring.keys[keyring.active]?.length !== 32
  )
    throw Error("Bóveda de correo no disponible.");
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    keyring.keys[keyring.active],
    iv,
  );
  cipher.setAAD(aad(context));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    keyId: keyring.active,
    blob: Buffer.concat([iv, cipher.getAuthTag(), body]),
  };
}
export function decryptMailSecret(
  envelope: VaultEnvelope,
  context: MailVaultContext,
  keyring: Keyring,
): Buffer {
  try {
    const key = keyring.keys[envelope.keyId];
    if (
      key?.length !== 32 ||
      envelope.blob.length < 29 ||
      envelope.blob.length > 65564
    )
      throw Error();
    const cipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.blob.subarray(0, 12),
    );
    cipher.setAAD(aad(context));
    cipher.setAuthTag(envelope.blob.subarray(12, 28));
    return Buffer.concat([
      cipher.update(envelope.blob.subarray(28)),
      cipher.final(),
    ]);
  } catch {
    throw Error("No se pudo abrir la autorización protegida de correo.");
  }
}
