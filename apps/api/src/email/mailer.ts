import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import nodemailer from "nodemailer";
import type { Config } from "../config.js";

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

// What the outbox needs from a mail service: SMTP (Mailpit locally, or any provider with a
// host and a login, ADR-036), or Amazon SES's API on AWS (ADR-047). Tests use an in-memory one.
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

// SES through its API, signed with the task role's credentials: nothing to store or rotate.
// The role may send only as the verified domain. `client` is for tests.
export function createSesMailer(cfg: Config["email"], region: string, client = new SESv2Client({ region })): Mailer {
  return {
    async send(email) {
      await client.send(
        new SendEmailCommand({
          FromEmailAddress: cfg.from,
          Destination: { ToAddresses: [email.to] },
          Content: {
            Simple: {
              Subject: { Data: email.subject, Charset: "UTF-8" },
              Body: { Text: { Data: email.text, Charset: "UTF-8" }, Html: { Data: email.html, Charset: "UTF-8" } },
            },
          },
        }),
        // A hung request must not hold the outbox: the email is retried later.
        { abortSignal: AbortSignal.timeout(20_000) },
      );
    },
  };
}

export function createMailer(cfg: Config["email"]): Mailer {
  return cfg.transport.kind === "ses" ? createSesMailer(cfg, cfg.transport.region) : createSmtpMailer(cfg);
}
