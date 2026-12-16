// The emails Atlas sends, as plain text and simple HTML. Every value from a person (a
// name, an organization's name) is escaped in the HTML: an organization called
// "<script>" must arrive as text, not as markup.

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Subjects and plain text are not HTML, but a line break in a subject could forge headers
// in some mail clients, and long names make poor subjects.
const oneLine = (value: string, max = 80) => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function layout(paragraphs: string[], action: { label: string; url: string }, footer: string): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 16px">${p}</p>`).join("");
  return `<!doctype html>
<html><body style="margin:0;padding:32px 16px;background:#f6f6f4;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1c1a;line-height:1.5">
<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e4e4df;border-radius:12px;padding:32px">
<p style="margin:0 0 24px;font-weight:600;letter-spacing:-0.01em">Atlas</p>
${body}
<p style="margin:24px 0"><a href="${escapeHtml(action.url)}" style="display:inline-block;background:#1c1c1a;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:500">${escapeHtml(action.label)}</a></p>
<p style="margin:0;font-size:13px;color:#6b6b66">${footer}</p>
</div></body></html>`;
}

export interface InvitationEmailInput {
  organizationName: string;
  inviterName: string;
  role: string;
  url: string;
  expiresAt: Date;
}

export function invitationEmail(input: InvitationEmailInput): RenderedEmail {
  const days = Math.max(1, Math.round((input.expiresAt.getTime() - Date.now()) / 86_400_000));
  const org = oneLine(input.organizationName);
  const inviter = oneLine(input.inviterName);
  const expiry = `The invitation works for ${days} day${days === 1 ? "" : "s"}, and only for this email address.`;
  return {
    subject: `${inviter} invited you to ${org} on Atlas`,
    text: [
      `${inviter} invited you to join ${org} on Atlas as ${input.role}.`,
      "Atlas answers questions from your team's documents, and shows where each answer comes from.",
      `Accept the invitation: ${input.url}`,
      expiry,
      "If you weren't expecting this, you can ignore it.",
    ].join("\n\n"),
    html: layout(
      [
        `<strong>${escapeHtml(inviter)}</strong> invited you to join <strong>${escapeHtml(org)}</strong> on Atlas as ${escapeHtml(input.role)}.`,
        "Atlas answers questions from your team&#39;s documents, and shows where each answer comes from.",
      ],
      { label: "Accept the invitation", url: input.url },
      `${escapeHtml(expiry)} If you weren&#39;t expecting this, you can ignore it.`,
    ),
  };
}

export function verificationEmail(input: { name: string | null; url: string }): RenderedEmail {
  const hello = input.name ? `Hi ${oneLine(input.name)},` : "Hi,";
  const expiry = "The link works for 24 hours, and signs you in.";
  return {
    subject: "Confirm your email for Atlas",
    text: [
      hello,
      "Confirm this is your email address to finish creating your Atlas account.",
      `Confirm your email: ${input.url}`,
      expiry,
      "If you didn't create an account, you can ignore this email.",
    ].join("\n\n"),
    html: layout(
      [escapeHtml(hello), "Confirm this is your email address to finish creating your Atlas account."],
      { label: "Confirm your email", url: input.url },
      `${expiry} If you didn&#39;t create an account, you can ignore this email.`,
    ),
  };
}

export function passwordResetEmail(input: { url: string }): RenderedEmail {
  const expiry = "The link works for 30 minutes, once. Choosing a new password signs you out everywhere else.";
  return {
    subject: "Reset your Atlas password",
    text: [
      "Someone asked to reset the password for your Atlas account. If it was you, choose a new one:",
      input.url,
      expiry,
      "If it wasn't you, ignore this email: your password stays as it is.",
    ].join("\n\n"),
    html: layout(
      ["Someone asked to reset the password for your Atlas account. If it was you, choose a new one."],
      { label: "Choose a new password", url: input.url },
      `${expiry} If it wasn&#39;t you, ignore this email: your password stays as it is.`,
    ),
  };
}
