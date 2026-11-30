import type { AppConfig } from "../config";
import { parseKeyring } from "../security/credential-vault";
import { GoogleGmailClient } from "./gmail-client";

export type CompanyMailSettings = {
  provider: "smtp" | "gmail";
  status: "connected" | "disconnected" | "reauthorization_required";
  revision: number;
  connection_id?: string;
  key_id?: string;
  email?: string;
  refresh_ciphertext?: string;
};
export function smtpAvailable(config: AppConfig) {
  return !!(config.SMTP_HOST && config.SMTP_PORT && config.SMTP_FROM);
}
export function gmailClient(config: AppConfig): GoogleGmailClient | undefined {
  if (
    !config.GOOGLE_GMAIL_CLIENT_ID ||
    !config.GOOGLE_GMAIL_CLIENT_SECRET ||
    !parseKeyring(
      config.MAIL_KEYRING,
      config.MAIL_ACTIVE_KEY_ID,
      config.SESSION_KEY,
    )
  )
    return;
  try {
    return new GoogleGmailClient({
      clientId: config.GOOGLE_GMAIL_CLIENT_ID,
      clientSecret: config.GOOGLE_GMAIL_CLIENT_SECRET,
      redirectUri: config.APP_ORIGIN + "/auth/gmail/callback",
      environment: config.NODE_ENV,
    });
  } catch {
    return;
  }
}
export function mailAvailable(
  config: AppConfig,
  settings?: CompanyMailSettings | null,
) {
  if (!settings || settings.provider === "smtp") return smtpAvailable(config);
  const ring = parseKeyring(
    config.MAIL_KEYRING,
    config.MAIL_ACTIVE_KEY_ID,
    config.SESSION_KEY,
  );
  return !!(
    settings.status === "connected" &&
    settings.key_id &&
    ring?.keys[settings.key_id] &&
    gmailClient(config)
  );
}
