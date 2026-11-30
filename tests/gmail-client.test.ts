import { expect, it } from "vitest";
import { GoogleGmailClient } from "../apps/api/src/services/gmail-client";
const config = {
  clientId: "local-test.apps.googleusercontent.com",
  clientSecret: "local-only-client-secret",
  redirectUri: "http://localhost:5173/auth/gmail/callback",
  environment: "test" as const,
};
const scope = "openid email https://www.googleapis.com/auth/gmail.send";
it("requests offline send-only consent with state and PKCE at Google's fixed endpoint", () => {
  const c = new GoogleGmailClient(config);
  const url = new URL(c.authorizationUrl("a".repeat(64), "b".repeat(43)));
  expect(url.origin + url.pathname).toBe(
    "https://accounts.google.com/o/oauth2/v2/auth",
  );
  expect(url.searchParams.get("scope")).toBe(scope);
  expect(url.searchParams.get("state")).toBe("a".repeat(64));
  expect(url.searchParams.get("code_challenge")).toBe("b".repeat(43));
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("access_type")).toBe("offline");
  expect(url.searchParams.get("prompt")).toContain("consent");
  expect(url.searchParams.has("client_secret")).toBe(false);
});
it("exchanges the authorization code server-side and requires verified Google identity", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher: typeof fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url) === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init.body));
      expect(body.get("code_verifier")).toBe("v".repeat(43));
      expect(body.get("redirect_uri")).toBe(config.redirectUri);
      expect(body.get("client_secret")).toBe(config.clientSecret);
      return Response.json({
        access_token: "local-access",
        refresh_token: "local-refresh",
        token_type: "Bearer",
        expires_in: 3600,
        scope,
      });
    }
    expect(String(url)).toBe(
      "https://openidconnect.googleapis.com/v1/userinfo",
    );
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer local-access",
    );
    return Response.json({
      sub: "local-google-subject",
      email: "sender@example.test",
      email_verified: true,
    });
  };
  const result = await new GoogleGmailClient(config, fetcher).exchange(
    "local-code",
    "v".repeat(43),
  );
  expect(result).toMatchObject({
    refreshToken: "local-refresh",
    account: { subject: "local-google-subject", email: "sender@example.test" },
  });
  expect(calls.every((c) => c.init.redirect === "error" && c.init.signal)).toBe(
    true,
  );
});
it("does not accept missing refresh tokens, partial consent or unverified email", async () => {
  for (const changed of ["refresh", "scope", "identity"]) {
    const fetcher: typeof fetch = async (url) =>
      String(url).endsWith("/token")
        ? Response.json({
            access_token: "local-access",
            refresh_token: changed === "refresh" ? undefined : "local-refresh",
            token_type: "Bearer",
            expires_in: 3600,
            scope: changed === "scope" ? "openid email" : scope,
          })
        : Response.json({
            sub: "local-subject",
            email: "sender@example.test",
            email_verified: changed !== "identity",
          });
    await expect(
      new GoogleGmailClient(config, fetcher).exchange("code", "v".repeat(43)),
    ).rejects.toThrow();
  }
});
it("recognizes revoked refresh authorization without exposing Google's error description", async () => {
  const fetcher: typeof fetch = async () =>
    Response.json(
      {
        error: "invalid_grant",
        error_description: "do-not-expose-local-token",
      },
      { status: 400 },
    );
  await expect(
    new GoogleGmailClient(config, fetcher).refresh("local-refresh"),
  ).rejects.toMatchObject({ code: "GMAIL_REAUTHORIZATION_REQUIRED" });
  try {
    await new GoogleGmailClient(config, fetcher).refresh("local-refresh");
  } catch (e) {
    expect(String(e)).not.toContain("do-not-expose-local-token");
  }
});
it("separates Gmail acceptance, definitive rejection and uncertain results without retries", async () => {
  for (const [status, body, wanted] of [
    [200, { id: "abc123" }, "provider_accepted"],
    [200, {}, "uncertain"],
    [400, { error: { message: "bad message" } }, "rejected"],
    [500, { error: { message: "temporary" } }, "uncertain"],
  ] as const) {
    let count = 0;
    const fetcher: typeof fetch = async (url, init = {}) => {
      count++;
      expect(String(url)).toBe(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      );
      expect(new Headers(init.headers).get("Authorization")).toBe(
        "Bearer local-access",
      );
      expect(JSON.parse(String(init.body))).toEqual({ raw: "bG9jYWw" });
      return Response.json(body, { status });
    };
    expect(
      (
        await new GoogleGmailClient(config, fetcher).send(
          "local-access",
          "bG9jYWw",
        )
      ).status,
    ).toBe(wanted);
    expect(count).toBe(1);
  }
  let count = 0;
  const failed: typeof fetch = async () => {
    count++;
    throw Error("timeout after POST");
  };
  expect(
    (
      await new GoogleGmailClient(config, failed).send(
        "local-access",
        "bG9jYWw",
      )
    ).status,
  ).toBe("uncertain");
  expect(count).toBe(1);
});
it("rejects production HTTP and test transport injection", () => {
  expect(
    () => new GoogleGmailClient({ ...config, environment: "production" }),
  ).toThrow();
  expect(
    () =>
      new GoogleGmailClient(
        {
          ...config,
          redirectUri: "https://app.example.test/auth/gmail/callback",
          environment: "production",
        },
        fetch,
      ),
  ).toThrow();
});
