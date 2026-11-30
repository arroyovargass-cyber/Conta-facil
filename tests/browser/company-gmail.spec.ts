import { expect, test, type Page } from "@playwright/test";
import { workspace } from "../support/workspace";
import { totp } from "../support/totp";

async function menu(page: Page) {
  const button = page.getByRole("button", { name: "Abrir menú", exact: true });
  if (await button.isVisible()) await button.click();
}
async function company(page: Page) {
  await menu(page);
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Mi empresa", exact: true })
    .click();
  await page
    .getByRole("tab", { name: "Facturación electrónica", exact: true })
    .click();
}
async function login(page: Page, f: Awaited<ReturnType<typeof workspace>>) {
  await page.goto("/");
  await page
    .getByRole("combobox", { name: "Tipo de identificación", exact: true })
    .selectOption("other");
  await page.getByLabel("Número de identificación").fill(f.identification);
  await page.getByLabel("Contraseña", { exact: true }).fill(f.password);
  await page
    .getByRole("button", { name: "Iniciar sesión", exact: true })
    .click();
  await page.getByRole("button", { name: "Configurar autenticador" }).click();
  await page.getByText("Usar clave manual", { exact: true }).click();
  await page
    .getByLabel("Código de 6 dígitos")
    .fill(totp(await page.locator("details code").innerText()));
  await page.getByRole("button", { name: "Verificar y continuar" }).click();
  await page
    .getByRole("button", { name: /Empresa Norte/ })
    .filter({ hasText: f.tag })
    .click();
  await company(page);
}
const configuration = (tenant: string, enabled = true) => ({
  tenant_id: tenant,
  provider: "smtp",
  status: "disconnected",
  revision: 0,
  email: null,
  gmail_available: enabled,
  smtp_available: false,
});

test("shows Gmail configuration prerequisites and does not request secrets", async ({
  page,
}) => {
  const f = await workspace({ companies: 2, systemAdmin: true });
  try {
    await page.route(`**/api/companies/${f.tenants[0]}/mail`, (r) =>
      r.fulfill({ json: configuration(f.tenants[0], false) }),
    );
    await login(page, f);
    await expect(
      page.getByRole("heading", { name: "Correo de comprobantes con Gmail" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "La conexión con Google está pendiente de configurar en el servidor.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Conectar Gmail", exact: true }),
    ).toBeDisabled();
    expect(
      await page
        .getByLabel(/Contraseña de Gmail|Token de Gmail|Secreto de Google/)
        .count(),
    ).toBe(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    ).toBe(true);
  } finally {
    await f.pool.end();
  }
});
test("disconnects the actual company connection and preserves its blocked selection after reload", async ({
  page,
}) => {
  const f = await workspace({ companies: 2, systemAdmin: true });
  try {
    await f.pool.query(
      "insert into private.company_mail_connections(tenant_id,revision,provider,status,email,google_subject,key_id,refresh_ciphertext) values($1,1,'gmail','connected','sender@example.test','synthetic','mail',$2)",
      [f.tenants[0], Buffer.alloc(32, 7)],
    );
    await login(page, f);
    await expect(
      page.getByText("sender@example.test", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Desconectar Gmail", exact: true })
      .click();
    await expect(
      page.getByText(
        "Gmail desconectado. Vuelve a conectarlo para enviar comprobantes.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByText("sender@example.test", { exact: true }),
    ).toHaveCount(0);
    const row = (
      await f.pool.query(
        "select provider,status,revision,refresh_ciphertext from private.company_mail_connections where tenant_id=$1",
        [f.tenants[0]],
      )
    ).rows[0];
    expect(row).toEqual({
      provider: "gmail",
      status: "disconnected",
      revision: 2,
      refresh_ciphertext: null,
    });
    await page.reload();
    await page
      .getByRole("button", { name: /Empresa Norte/ })
      .filter({ hasText: f.tag })
      .click();
    await company(page);
    await expect(
      page.getByText(
        "Gmail desconectado. Vuelve a conectarlo para enviar comprobantes.",
        { exact: true },
      ),
    ).toBeVisible();
  } finally {
    await f.pool.end();
  }
});
test("protects unsaved company edits before redirecting to Google", async ({
  page,
}) => {
  const f = await workspace({ companies: 2, systemAdmin: true });
  try {
    await page.route(`**/api/companies/${f.tenants[0]}/mail`, (r) =>
      r.fulfill({ json: configuration(f.tenants[0]) }),
    );
    await page.route(
      `**/api/companies/${f.tenants[0]}/mail/gmail/start`,
      (r) => {
        expect(r.request().postDataJSON()).toEqual({ expected_revision: 0 });
        expect(r.request().headers()["x-csrf-token"]).toBeTruthy();
        return r.fulfill({
          json: {
            authorization_url:
              "https://accounts.google.com/o/oauth2/v2/auth?state=synthetic",
          },
        });
      },
    );
    await page.route("https://accounts.google.com/**", (r) =>
      r.fulfill({
        contentType: "text/html",
        body: "Consentimiento de Google simulado",
      }),
    );
    await login(page, f);
    await page
      .getByRole("button", { name: "Editar empresa", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Conectar Gmail", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByText(
        "Guarda o cancela los cambios de la empresa antes de conectar Gmail.",
        { exact: true },
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancelar", exact: true }).click();
    await page
      .getByRole("button", { name: "Conectar Gmail", exact: true })
      .click();
    await expect(page).toHaveURL(/https:\/\/accounts\.google\.com\//);
    await expect(
      page.getByText("Consentimiento de Google simulado"),
    ).toBeVisible();
  } finally {
    await f.pool.end();
  }
});
test("completes the Google return once after restoring the authenticated CSRF session", async ({
  page,
}) => {
  const f = await workspace({ companies: 2, systemAdmin: true });
  let completions = 0;
  try {
    await login(page, f);
    await page.route("**/api/mail/gmail/complete", (r) => {
      completions++;
      expect(r.request().method()).toBe("POST");
      expect(r.request().headers()["x-csrf-token"]).toBeTruthy();
      expect(r.request().postDataJSON()).toEqual({});
      return r.fulfill({
        json: {
          ...configuration(f.tenants[0]),
          provider: "gmail",
          status: "connected",
        },
      });
    });
    await page.goto("/?gmail_pending=1");
    await expect.poll(() => completions).toBe(1);
    await expect(page).toHaveURL(/\/$/);
    await expect(
      page.getByText("Gmail conectado para la empresa autorizada.", {
        exact: true,
      }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "¿Con cuál empresa trabajamos?" }),
    ).toBeVisible();
    expect(completions).toBe(1);
  } finally {
    await f.pool.end();
  }
});
test("discards a late mail status when switching company", async ({ page }) => {
  const f = await workspace({ companies: 2, systemAdmin: true });
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    arrived = new Promise<void>((r) => {
      started = r;
    });
  try {
    await page.route(`**/api/companies/${f.tenants[0]}/mail`, async (r) => {
      started();
      await gate;
      await r
        .fulfill({
          json: {
            ...configuration(f.tenants[0]),
            provider: "gmail",
            status: "connected",
            email: "first@example.test",
          },
        })
        .catch(() => {});
    });
    await page.route(`**/api/companies/${f.tenants[1]}/mail`, (r) =>
      r.fulfill({
        json: {
          ...configuration(f.tenants[1]),
          provider: "gmail",
          status: "connected",
          email: "second@example.test",
        },
      }),
    );
    await login(page, f);
    await arrived;
    await menu(page);
    await page.locator(".company-select").click();
    await page
      .getByRole("button", { name: /Empresa Sur/ })
      .filter({ hasText: f.tag })
      .click();
    await company(page);
    await expect(
      page.getByText("second@example.test", { exact: true }),
    ).toBeVisible();
    release();
    await expect(
      page.getByText("first@example.test", { exact: true }),
    ).toHaveCount(0);
  } finally {
    release();
    await f.pool.end();
  }
});
