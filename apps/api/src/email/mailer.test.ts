import { SendEmailCommand, type SESv2Client } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { createSesMailer } from "./mailer.js";

const email = parseConfig({
  POSTGRES_USER: "atlas",
  POSTGRES_PASSWORD: "secret",
  POSTGRES_DB: "atlas",
  POSTGRES_PORT: "5432",
  REDIS_PORT: "6379",
  MINIO_PORT: "9000",
  MINIO_ROOT_USER: "minio",
  MINIO_ROOT_PASSWORD: "miniosecret",
  JWT_ACCESS_SECRET: "test-secret-that-is-at-least-32-chars-long",
  MAIL_FROM: "Atlas <no-reply@example.com>",
}).email;

describe("the SES mailer", () => {
  it("sends one message from the configured address, in text and HTML", async () => {
    const sent: SendEmailCommand[] = [];
    const client = { send: async (command: SendEmailCommand) => void sent.push(command) } as unknown as SESv2Client;
    await createSesMailer(email, "eu-north-1", client).send({ to: "ada@example.com", subject: "Confirm", text: "Hi", html: "<p>Hi</p>" });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(SendEmailCommand);
    expect(sent[0]!.input).toEqual({
      FromEmailAddress: "Atlas <no-reply@example.com>",
      Destination: { ToAddresses: ["ada@example.com"] },
      Content: {
        Simple: {
          Subject: { Data: "Confirm", Charset: "UTF-8" },
          Body: { Text: { Data: "Hi", Charset: "UTF-8" }, Html: { Data: "<p>Hi</p>", Charset: "UTF-8" } },
        },
      },
    });
  });

  it("fails the send when SES refuses, so the outbox retries it", async () => {
    const client = {
      send: async () => {
        throw new Error("Email address is not verified");
      },
    } as unknown as SESv2Client;
    await expect(createSesMailer(email, "eu-north-1", client).send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).rejects.toThrow(
      /not verified/,
    );
  });
});
