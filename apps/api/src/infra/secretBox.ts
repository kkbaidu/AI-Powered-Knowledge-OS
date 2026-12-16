import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Authenticated encryption for secrets Atlas must keep (ADR-043): AES-256-GCM with a fresh
// 12-byte IV each time. The tag means a changed or forged value fails to open, so the same
// box also seals values handed to the browser and read back (a cookie), not only rows.
// Format: "v1.<iv>.<tag>.<ciphertext>", base64url.
const VERSION = "v1";

export interface SecretBox {
  seal(plaintext: string, context: string): string;
  // null when the value was not sealed by this key, for this context, or was changed.
  open(sealed: string, context: string): string | null;
}

// `context` is bound in as associated data: a token sealed for one purpose (a connection's
// refresh token) cannot be passed off as another (a sign-in cookie), even with the same key.
export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error("The secret box needs a 32-byte key");
  return {
    seal(plaintext, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return [VERSION, iv, cipher.getAuthTag(), body].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(".");
    },
    open(sealed, context) {
      const [version, iv, tag, body] = sealed.split(".");
      if (version !== VERSION || !iv || !tag || body === undefined) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
    },
  };
}
