import type { Mailer, OutgoingEmail } from "../email/mailer.js";

// Keeps what it is asked to send. failNext makes the next sends throw, like a mail server
// that is down.
export function createMemoryMailer() {
  const sent: OutgoingEmail[] = [];
  let failures = 0;
  const mailer: Mailer = {
    async send(email) {
      if (failures > 0) {
        failures--;
        throw new Error("Connection refused");
      }
      sent.push(email);
    },
  };
  return { mailer, sent, failNext: (times = 1) => void (failures = times) };
}
