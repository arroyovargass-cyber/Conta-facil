import nodemailer from "nodemailer";
import { z } from "zod";
import { GmailError, GoogleGmailClient } from "./gmail-client";
import {
  invoiceMailMessage,
  type InvoiceMailInput,
  type InvoiceMailResult,
} from "./invoice-mail";

export class GmailInvoiceMail {
  constructor(
    private readonly config: {
      accountEmail: string;
      refreshToken: string;
      client: GoogleGmailClient;
      beforeSend: () => Promise<boolean>;
      onRevoked?: () => Promise<void>;
    },
  ) {
    z.email().max(254).parse(config.accountEmail);
  }
  async send(input: InvoiceMailInput): Promise<InvoiceMailResult> {
    let messageId = "",
      accessToken = "";
    try {
      const message = invoiceMailMessage(input, this.config.accountEmail);
      messageId = message.messageId;
      // Stream transport only composes MIME in memory; it opens no SMTP socket.
      const composer = nodemailer.createTransport({
        streamTransport: true,
        buffer: true,
        newline: "windows",
      });
      const info = await composer.sendMail(message);
      if (
        !Buffer.isBuffer(info.message) ||
        info.message.length > 25 * 1024 * 1024
      )
        return { status: "rejected", messageId };
      accessToken = await this.config.client.refresh(this.config.refreshToken);
      // Revalidate the live lease/actor/connection after the external renewal.
      if (!(await this.config.beforeSend()))
        return { status: "rejected", messageId };
      const result = await this.config.client.send(
        accessToken,
        info.message.toString("base64url"),
      );
      return { status: result.status, messageId };
    } catch (error) {
      if (
        error instanceof GmailError &&
        error.code === "GMAIL_REAUTHORIZATION_REQUIRED"
      )
        await this.config.onRevoked?.().catch(() => {});
      // Composition and token renewal precede the send request. The client itself
      // returns uncertain when a send POST might already have taken effect.
      return { status: "rejected", messageId };
    } finally {
      accessToken = "";
    }
  }
}
