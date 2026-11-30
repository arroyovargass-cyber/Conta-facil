# Gmail Invoice Delivery Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task in the current session. Preserve the independent numbering branch.

**Goal:** Entregar comprobantes aceptados mediante Gmail API, con autorización privada por empresa.

**Architecture:** Transporte Gmail añadido a la cola existente, OAuth por empresa y
estado operativo separado del historial fiscal. El regreso Google usa un puente
de cookie temporal y finalización POST autenticada para preservar SameSite Strict.

**Tech Stack:** React/TypeScript, Fastify, PostgreSQL RLS, Node crypto/fetch y Nodemailer existentes; sin dependencias nuevas.

**Spec:** `docs/superpowers/specs/2026-11-30-gmail-invoice-delivery-design.md`.

## Global Constraints

- Permisos Google: `openid email https://www.googleapis.com/auth/gmail.send`.
- Mantener MFA, RLS, CSRF, sesiones verificadas, autoridad global y aislamiento.
- Sin emisión real, correos externos de prueba, cambios remotos ni migraciones históricas editadas.
- No registrar secretos; endpoints Google fijos HTTPS sin redirects.
- Conservar aceptación fiscal, aceptación del proveedor y resultado incierto separados.

## Review Focus

- Cookie Strict ausente en callback: finalizar solo tras POST con sesión y CSRF.
- Estado expirado, repetido, ajeno o de otra sesión: rechazar sin guardar tokens.
- Credencial de otra empresa o propósito: fallar al descifrar.
- Cambio/desconexión durante un trabajo: evitar lectura/actualización de otra revisión.
- Timeout después del POST: conservar incertidumbre y evitar duplicados.

## Task 1: Cliente Google, cifrado y composición

Files: `services/gmail-client.ts`, `security/mail-vault.ts`,
`services/gmail-invoice-mail.ts`, `services/invoice-mail.ts`, `config.ts`.
Interfaces: GoogleGmailClient.authorizationUrl/exchange/refresh/userInfo/send;
mail vault encrypt/decrypt ligados a tenant, purpose y UUID; composición MIME
compartida para ambos transportes.

- [x] Escribir y observar fallar pruebas en `tests/gmail-client.test.ts`,
      `tests/mail-vault.test.ts`, `tests/gmail-invoice-mail.test.ts`.
- [x] Implementar scopes mínimos, consentimiento parcial, límites, clasificación
      HTTP y cuerpos MIME con los tres adjuntos y Message-ID opaco estable.
- [x] Ejecutar esas pruebas y `tests/invoice-mail.test.ts`.

## Task 2: Persistencia, permisos y flujo OAuth

Files: migración aditiva creada con CLI, `services/company-mail-store.ts`,
`modules/company-mail.ts`, `app.ts`.
Interfaces: estado operativo por tenant, estado OAuth de un uso, status/start/
complete/disconnect/SMTP; funciones de lectura y actualización cercadas por lease.

- [x] Añadir pruebas integradas con servidor restringido en
      `tests/integration/company-gmail.test.ts`: MFA/CSRF, cookie puente, replay,
      caducidad, otra sesión/empresa, usuario secundario, almacén cifrado y auditoría.
- [x] Crear/aplicar migración exclusivamente local; implementar rutas y almacén.
- [x] Verificar RLS y permisos del rol real, sin USAGE en auth ni BYPASSRLS.

## Task 3: Cola y requisitos de emisión

Files: `services/mail-delivery-settings.ts`, `services/emission-control.ts`,
`services/emission-worker-store.ts`, `services/emission-pipeline.ts`, migración.
Interfaces: metadatos de transporte no secretos para readiness y credenciales
Gmail únicamente para trabajos email autorizados.

- [x] Añadir pruebas fallidas Gmail sin SMTP, conexión revocada, Gmail por empresa,
      adjuntos, aceptación proveedor y timeout incierto; mantener casos SMTP existentes.
- [x] Integrar selección explícita de transporte, renovación OAuth y envío HTTPS;
      no cambiar el control de aceptación Hacienda ni los reintentos inciertos.
- [x] Ejecutar regresiones de emisión, almacén, acciones y ambientes.

## Task 4: Interfaz y retorno Google

Files: `features/companies/GmailConnection.tsx`, `CompanyWorkspace.tsx`, `app.tsx`.
Interfaces: componente por tenant; aviso/finalización OAuth tras restaurar sesión
y CSRF, sin tokens accesibles a JavaScript.

- [x] Añadir pruebas de interfaz en `tests/browser/company-gmail.spec.ts` para
      configuración ausente, cuenta conectada, desconexión y respuestas tardías.
- [x] Integrar controles existentes y textos españoles; guardar cambios pendientes
      de empresa antes de salir a Google. No rediseñar navegación.
- [x] Ejecutar pruebas desktop/móvil con API restringida.

## Task 5: Entrega y operación

- [x] Documentar Google Cloud, scopes, callback, claves de bóveda, testing,
      revocación, límites y prueba supervisada; actualizar `.env.example` sin valores.
- [ ] Ejecutar pruebas apropiadas, build y revisión de seguridad independiente.
- [ ] Preparar commit/PR y evidencia; publicación y secretos remotos quedan como
      paso final de autorización, sin enviar documentos fiscales reales.
