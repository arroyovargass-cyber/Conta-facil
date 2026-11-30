import { expect, it } from "vitest";
import { GoogleGmailClient } from "../apps/api/src/services/gmail-client";
import { GmailInvoiceMail } from "../apps/api/src/services/gmail-invoice-mail";
const config = {
  clientId: "local.apps.googleusercontent.com",
  clientSecret: "local-only-google-secret",
  redirectUri: "http://localhost:5173/auth/gmail/callback",
  environment: "test" as const,
};
const input = {
  fiscalEnvironment: "test" as const,
  invoiceId: "local-invoice",
  recipient: "customer@example.test",
  companyName: "Empresa local",
  xml: Buffer.from("<xml-local/>"),
  pdf: Buffer.from("%PDF-local"),
  haciendaResponse: Buffer.from("<respuesta-local/>"),
};
const messageId = (mime: string) =>
  mime
    .split("\r\n\r\n")[0]
    .replace(/\r\n[ \t]+/g, " ")
    .match(/^Message-ID: ([^\r\n]+)/m)?.[1];
it("sends MIME with the verified mailbox, stable Message-ID and all fiscal attachments", async () => {
  const messages: string[] = [];
  const client = new GoogleGmailClient(config, async (url, init = {}) => {
    if (String(url).endsWith("/token"))
      return Response.json({
        access_token: "local-access",
        token_type: "Bearer",
        expires_in: 3600,
      });
    messages.push(
      Buffer.from(JSON.parse(String(init.body)).raw, "base64url").toString(),
    );
    return Response.json({ id: "local123" });
  });
  const mail = new GmailInvoiceMail({
    accountEmail: "sender@example.test",
    refreshToken: "local-refresh",
    client,
    beforeSend: async () => true,
  });
  expect((await mail.send(input)).status).toBe("provider_accepted");
  expect((await mail.send(input)).status).toBe("provider_accepted");
  const mime = messages[0];
  expect(mime).toContain("From: sender@example.test");
  expect(mime).toContain("To: customer@example.test");
  expect(mime).toContain("Ambiente de pruebas.");
  for (const filename of [
    "factura.xml",
    "factura.pdf",
    "respuesta-hacienda.xml",
  ])
    expect(mime).toContain("filename=" + filename);
  for (const payload of [input.xml, input.pdf, input.haciendaResponse])
    expect(mime).toContain(payload.toString("base64"));
  const id = messageId(mime);
  expect(id).toBeTruthy();
  expect(id).not.toContain(input.invoiceId);
  expect(messageId(messages[1])).toBe(id);
});
it("does not dispatch after authorization or connection generation becomes invalid", async () => {
  let sends = 0,
    expired = 0;
  for (const revoke of [true, false]) {
    const client = new GoogleGmailClient(config, async (url) => {
      if (String(url).endsWith("/token"))
        return revoke
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({
              access_token: "local-access",
              token_type: "Bearer",
              expires_in: 3600,
            });
      sends++;
      return Response.json({ id: "unexpected" });
    });
    const result = await new GmailInvoiceMail({
      accountEmail: "sender@example.test",
      refreshToken: "local-refresh",
      client,
      beforeSend: async () => false,
      onRevoked: async () => {
        expired++;
      },
    }).send(input);
    expect(result.status).toBe("rejected");
  }
  expect(expired).toBe(1);
  expect(sends).toBe(0);
});
it("retains uncertainty after a send timeout and never retries the POST", async () => {
  let sends = 0;
  const client = new GoogleGmailClient(config, async (url) => {
    if (String(url).endsWith("/token"))
      return Response.json({
        access_token: "local-access",
        token_type: "Bearer",
        expires_in: 3600,
      });
    sends++;
    throw Error("local timeout after POST");
  });
  const result = await new GmailInvoiceMail({
    accountEmail: "sender@example.test",
    refreshToken: "local-refresh",
    client,
    beforeSend: async () => true,
  }).send(input);
  expect(result.status).toBe("uncertain");
  expect(sends).toBe(1);
});
it("rejects injected headers before requesting an access token or sending", async () => {
  let calls = 0;
  const client = new GoogleGmailClient(config, async () => {
    calls++;
    throw Error();
  });
  const result = await new GmailInvoiceMail({
    accountEmail: "sender@example.test",
    refreshToken: "local-refresh",
    client,
    beforeSend: async () => true,
  }).send({ ...input, companyName: "Empresa\r\nBcc: other@example.test" });
  expect(result.status).toBe("rejected");
  expect(calls).toBe(0);
});
