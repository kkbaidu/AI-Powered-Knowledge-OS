import nodemailer from "nodemailer";
import type { Config } from "../config.js";

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

// What the outbox needs from a mail service. One implementation, SMTP, covers every
// provider Atlas might use (ADR-036): Mailpit locally, Amazon SES and Resend in production
// are all an SMTP host and a login. Tests use an in-memory one.
export interface Mailer {
  send(email: OutgoingEmail): Promise<void>;
}

export function createSmtpMailer(cfg: Config["email"]): Mailer {
  const transport = nodemailer.createTransport({
    host: cfg.smtp.host,
    port: cfg.smtp.port,
    // true: TLS from the first byte (port 465). false: STARTTLS if the server offers it.
    secure: cfg.smtp.secure,
    auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.password } : undefined,
    // A mail server that hangs must not hold the outbox: the email is retried later.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return {
    async send(email) {
      await transport.sendMail({ from: cfg.from, ...email });
    },
  };
}
