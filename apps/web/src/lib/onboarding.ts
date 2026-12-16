// Small rules for joining Atlas: reading an invitation link, naming an organization, and
// naming people.

// An invitation link is APP_URL/#invitation=<token>. The token is after "#" so it never
// reaches a server (ADR-036); only this page reads it.
export function invitationToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("invitation")?.trim();
  return token ? token : null;
}

// The API wants a slug (lowercase letters, digits, single hyphens, 3 to 50 characters). It
// is never shown, so it is made from the name. A name with no Latin letters, or one that is
// already taken, gets a short random ending.
export function slugFrom(name: string, suffix = ""): string {
  const base = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const parts = [base, suffix].filter(Boolean);
  const slug = parts.join("-");
  return slug.length >= 3 ? slug : [slug || "org", randomSuffix()].join("-");
}

export const randomSuffix = () => Math.random().toString(36).slice(2, 6).padEnd(4, "0");

export const personName = (p: { displayName: string | null; email: string }) => p.displayName ?? p.email;

// How long an invitation still works, rounded up: a new one "expires in 7 days".
export function expiresIn(iso: string, now: Date = new Date()): string {
  const days = Math.ceil((new Date(iso).getTime() - now.getTime()) / 86_400_000);
  return days <= 1 ? "Expires within a day" : `Expires in ${days} days`;
}
