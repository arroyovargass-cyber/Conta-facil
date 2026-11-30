import { z } from "zod";

export const GMAIL_SCOPES =
  "openid email https://www.googleapis.com/auth/gmail.send";
export type GmailAccount = { email: string; subject: string };
export type GmailAuthorization = {
  accessToken: string;
  refreshToken: string;
  account: GmailAccount;
};
export type GmailSendResult = {
  status: "provider_accepted" | "rejected" | "uncertain";
  providerId?: string;
};
export class GmailError extends Error {
  constructor(readonly code: string) {
    super(
      code === "GMAIL_REAUTHORIZATION_REQUIRED"
        ? "La autorización de Gmail expiró o fue revocada. Vuelve a conectar la cuenta."
        : "No se pudo comprobar la autorización o el servicio de Gmail.",
    );
  }
}
type Configuration = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  environment: "development" | "test" | "production";
};
async function json(response: Response): Promise<Record<string, any>> {
  if (!response.body) throw new GmailError("GMAIL_INVALID_RESPONSE");
  const reader = response.body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 65536) throw new GmailError("GMAIL_INVALID_RESPONSE");
      parts.push(chunk.value);
    }
    const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object")
      throw Error();
    return value;
  } catch {
    await reader.cancel().catch(() => {});
    throw new GmailError("GMAIL_INVALID_RESPONSE");
  }
}
export class GoogleGmailClient {
  private readonly fetcher: typeof fetch;
  constructor(
    private readonly config: Configuration,
    fetcher?: typeof fetch,
  ) {
    const redirect = new URL(config.redirectUri);
    if (
      !config.clientId ||
      !config.clientSecret ||
      /[\r\n\x00]/.test(config.clientId + config.clientSecret) ||
      redirect.username ||
      redirect.password ||
      redirect.search ||
      redirect.hash ||
      (redirect.protocol !== "https:" &&
        !(
          config.environment !== "production" &&
          redirect.protocol === "http:" &&
          ["localhost", "127.0.0.1"].includes(redirect.hostname)
        )) ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
    )
      throw new GmailError("GMAIL_INVALID_CONFIGURATION");
    if (
      fetcher &&
      (config.environment !== "test" || process.env.NODE_ENV !== "test")
    )
      throw new GmailError("GMAIL_TEST_TRANSPORT_ONLY");
    this.fetcher = fetcher ?? fetch;
  }
  authorizationUrl(state: string, challenge: string): string {
    if (!/^[a-f0-9]{64}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
      throw new GmailError("GMAIL_INVALID_STATE");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: "code",
      scope: GMAIL_SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent select_account",
    }).toString();
    return url.toString();
  }
  private async token(parameters: Record<string, string>) {
    let response: Response;
    try {
      response = await this.fetcher("https://oauth2.googleapis.com/token", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          ...parameters,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }).toString(),
      });
    } catch {
      throw new GmailError("GMAIL_SERVICE_UNAVAILABLE");
    }
    const data = await json(response);
    if (!response.ok) {
      if (data.error === "invalid_grant")
        throw new GmailError("GMAIL_REAUTHORIZATION_REQUIRED");
      throw new GmailError("GMAIL_AUTHORIZATION_FAILED");
    }
    if (
      typeof data.access_token !== "string" ||
      !data.access_token.length ||
      data.access_token.length > 16384 ||
      String(data.token_type).toLowerCase() !== "bearer" ||
      !Number.isInteger(data.expires_in) ||
      data.expires_in < 1 ||
      data.expires_in > 86400
    )
      throw new GmailError("GMAIL_INVALID_RESPONSE");
    return data;
  }
  async exchange(code: string, verifier: string): Promise<GmailAuthorization> {
    if (
      !code ||
      code.length > 2048 ||
      /[\r\n\x00]/.test(code) ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)
    )
      throw new GmailError("GMAIL_INVALID_STATE");
    const data = await this.token({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: this.config.redirectUri,
    });
    if (
      typeof data.refresh_token !== "string" ||
      !data.refresh_token.length ||
      data.refresh_token.length > 16384 ||
      typeof data.scope !== "string" ||
      !data.scope
        .split(/\s+/)
        .includes("https://www.googleapis.com/auth/gmail.send")
    )
      throw new GmailError("GMAIL_OFFLINE_SCOPE_REQUIRED");
    const account = await this.userInfo(data.access_token);
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      account,
    };
  }
  async refresh(refreshToken: string): Promise<string> {
    if (!refreshToken || refreshToken.length > 16384)
      throw new GmailError("GMAIL_INVALID_AUTHORIZATION");
    const data = await this.token({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (
      typeof data.scope === "string" &&
      !data.scope
        .split(/\s+/)
        .includes("https://www.googleapis.com/auth/gmail.send")
    )
      throw new GmailError("GMAIL_REAUTHORIZATION_REQUIRED");
    return data.access_token;
  }
  async userInfo(accessToken: string): Promise<GmailAccount> {
    let response: Response;
    try {
      response = await this.fetcher(
        "https://openidconnect.googleapis.com/v1/userinfo",
        {
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + accessToken,
            Accept: "application/json",
          },
        },
      );
    } catch {
      throw new GmailError("GMAIL_SERVICE_UNAVAILABLE");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GmailError("GMAIL_IDENTITY_UNVERIFIED");
    }
    const data = await json(response);
    if (
      !z.email().safeParse(data.email).success ||
      data.email.length > 254 ||
      data.email_verified !== true ||
      typeof data.sub !== "string" ||
      !data.sub.length ||
      data.sub.length > 255 ||
      /[\x00-\x1f]/.test(data.sub)
    )
      throw new GmailError("GMAIL_IDENTITY_UNVERIFIED");
    return { email: data.email.toLowerCase(), subject: data.sub };
  }
  async send(accessToken: string, raw: string): Promise<GmailSendResult> {
    if (
      !accessToken ||
      !/^[A-Za-z0-9_-]+$/.test(raw) ||
      raw.length > 35 * 1024 * 1024
    )
      return { status: "rejected" };
    try {
      const response = await this.fetcher(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            Authorization: "Bearer " + accessToken,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ raw }),
        },
      );
      if (response.status >= 400 && response.status < 500) {
        await response.body?.cancel();
        return { status: "rejected" };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { status: "uncertain" };
      }
      const data = await json(response);
      return typeof data.id === "string" &&
        /^[A-Za-z0-9_-]{1,256}$/.test(data.id)
        ? { status: "provider_accepted", providerId: data.id }
        : { status: "uncertain" };
    } catch {
      return { status: "uncertain" };
    }
  }
}
