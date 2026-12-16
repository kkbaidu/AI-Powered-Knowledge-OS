import { describe, expect, it } from "vitest";
import { escapeHtml, invitationEmail } from "./templates.js";

const input = {
  organizationName: "Acme Legal",
  inviterName: "Grace Hopper",
  role: "Member",
  url: "https://atlas.example.com/#invitation=abc123",
  expiresAt: new Date(Date.now() + 7 * 86_400_000),
};

describe("invitationEmail", () => {
  it("says who invited you, to what, as what, and links to accept", () => {
    const email = invitationEmail(input);
    expect(email.subject).toBe("Grace Hopper invited you to Acme Legal on Atlas");
    expect(email.text).toContain("join Acme Legal on Atlas as Member");
    expect(email.text).toContain(input.url);
    expect(email.text).toContain("works for 7 days, and only for this email address");
    expect(email.html).toContain(`href="${input.url}"`);
  });

  it("puts names into the HTML as text, never as markup", () => {
    const email = invitationEmail({ ...input, organizationName: "<script>alert(1)</script>", inviterName: 'Eve "<b>"' });
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(email.html).toContain("Eve &quot;&lt;b&gt;&quot;");
  });

  it("keeps the subject on one short line", () => {
    const email = invitationEmail({ ...input, organizationName: `Acme\r\nBcc: everyone@example.com ${"x".repeat(200)}` });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.subject.length).toBeLessThan(140);
  });
});

describe("escapeHtml", () => {
  it("escapes the five characters that matter in HTML", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});
