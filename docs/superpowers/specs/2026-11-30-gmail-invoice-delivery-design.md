# Entrega de comprobantes mediante Gmail

## Objetivo y decisión

El propietario solicita continuar con Gmail en Conta Ágil alojado en Render
gratuito. Se implementa Gmail API por HTTPS con autorización Google por empresa.
El SMTP actual continúa disponible para instalaciones que ya lo tienen configurado.
No se cambia de alojamiento ni se contratan servicios. El remitente Gmail será la
cuenta verificada por Google, no una dirección escrita sin autorización.

Alternativas consideradas: SMTP de Gmail utiliza puertos bloqueados por Render
gratuito; un intermediario como Brevo no conserva necesariamente el remitente
Gmail y el usuario eligió Gmail. La API oficial satisface esa elección y reutiliza
la cola, XML, PDF, auditoría y tratamiento de resultados inciertos existentes.

## Contrato y seguridad

- Permisos Google: `openid email https://www.googleapis.com/auth/gmail.send`.
  No se solicitan permisos de lectura del buzón ni de contactos.
- Configuración global privada: `GOOGLE_GMAIL_CLIENT_ID`,
  `GOOGLE_GMAIL_CLIENT_SECRET`, `MAIL_KEYRING`, `MAIL_ACTIVE_KEY_ID`.
- Dos tablas privadas: conexión de correo operativa por empresa y estados OAuth
  efímeros de un solo uso, vinculados a usuario y sesión. RLS, MFA y el permiso
  existente `company.manage` protegen su administración; el propietario global
  sigue sin necesitar membresías empresariales.
- PKCE S256 y estado aleatorio, caducidad de diez minutos. Los verificadores y
  refresh tokens se cifran con AES-256-GCM, claves independientes y AAD que incluye
  propósito, empresa e identificador de conexión/estado.
- Se solicita `access_type=offline` y consentimiento; una conexión nueva sin
  refresh token o sin el permiso de envío no se instala. El estado guarda la
  revisión del transporte al iniciar; el guardado final usa CAS. Desconectar,
  cambiar transporte o reconectar invalida los OAuth pendientes anteriores.
- La cookie principal conserva `SameSite=Strict`. Una cookie OAuth cifrada,
  HttpOnly, Secure en producción y temporalmente Lax permite recibir el callback.
  El callback cambia esa cookie a Strict y redirige a la aplicación, sin guardar
  la conexión. La SPA completa mediante POST con sesión, Origin, CSRF y MFA; se
  verifica nuevamente la identidad y sesión original antes de consumir el estado.
- Código, tokens y secretos no se muestran en interfaz, logs, auditoría o commits.
  El callback descarta parámetros tras volver a la SPA y no acepta retornos externos.
- Los endpoints Google son fijos y HTTPS, con límites de tiempo/tamaño y sin
  seguir redirecciones. Identidad obtenida por OIDC UserInfo con email verificado.
  La autorización debe incluir efectivamente `gmail.send`.
- Elegir Gmail no modifica snapshots, credenciales de Hacienda ni consecutivos.
  Desconectar afecta solo a la empresa y bloquea futuros envíos Gmail; no activa
  SMTP silenciosamente ni revoca globalmente autorizaciones de otras empresas.
  Un control explícito permite volver al SMTP del sistema.
- Los trabajos leen credenciales únicamente mediante funciones internas
  restringidas a una concesión vigente y al actor realmente autorizado. Cambios de
  versión invalidan actualizaciones tardías sobre una conexión reemplazada.

## Flujo y estados

En Mi empresa → Facturación electrónica se muestra el transporte y la conexión.
El propietario puede conectar, reconectar, desconectar o seleccionar SMTP.
Una empresa nueva empieza sin Gmail conectado y no hereda ninguna credencial.

La disponibilidad Gmail sustituye al requisito SMTP cuando está seleccionado;
los demás requisitos fiscales permanecen. Tras aceptación Hacienda y PDF, la cola
envía MIME con XML firmado, PDF y respuesta. `provider_accepted` indica aceptación
por Gmail, no llegada al buzón ni aceptación fiscal. Errores definitivos y
resultados inciertos conservan sus estados separados; no se repite automáticamente
un POST de resultado incierto. Un refresh token revocado exige nueva autorización.
Un fallo comprobado antes del POST o un rechazo definitivo deja correo en error
y trabajo fallido recuperable, distinto de incertidumbre. Tras renovar el token
y componer MIME se revalidan actor, lease, transporte y revisión antes del POST.

## Dependencias operativas

Es necesario habilitar Gmail API y configurar un cliente OAuth web en un proyecto
Google Cloud del propietario. Callback: `<APP_ORIGIN>/auth/gmail/callback`.
El propietario debe autorizar cada cuenta desde Conta Ágil. El modo Testing y la
verificación de la aplicación se explicarán según las políticas Google vigentes;
no se promete duración indefinida del permiso ni entrega real antes de configurarlo.

La implementación y pruebas usan cuentas/documentos sintéticos locales. La
publicación, migración remota y configuración de secretos requieren autorización
específica de AGENTS.md. La revisión #9 de numeración sigue independiente.

## Referencias oficiales

- https://developers.google.com/workspace/gmail/api/guides/sending
- https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send
- https://developers.google.com/identity/protocols/oauth2/web-server
- https://developers.google.com/identity/openid-connect/openid-connect
- https://render.com/docs/free
