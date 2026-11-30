# Entrega de comprobantes con Gmail

Conta Ágil puede enviar por Gmail API HTTPS sin abrir puertos SMTP. Cada empresa
autoriza su cuenta de envío; la autorización se guarda cifrada en tablas privadas.
No necesita compartir la contraseña de Gmail ni una contraseña de aplicación.
Esta conexión envía correo y no importa ni lee facturas recibidas.

## Activación después de aprobar la publicación

1. En [Google Cloud Console](https://console.cloud.google.com/), crear o seleccionar
   un proyecto de la plataforma y habilitar **Gmail API**.
2. En **Google Auth Platform**, configurar Branding, Audience y Data Access.
   Usar un público que corresponda a las cuentas que lo utilizarán. Para pruebas
   externas, agregar explícitamente las cuentas Gmail como usuarios de prueba.
   Los permisos solicitados son `openid`, `email` y
   `https://www.googleapis.com/auth/gmail.send`.
3. Crear un cliente OAuth de tipo **Aplicación web**. Registrar exactamente:
   `https://conta-facil-pruebas.onrender.com/auth/gmail/callback` como URI de
   redirección autorizado. Para otro dominio, usar su `APP_ORIGIN` real más
   `/auth/gmail/callback`. No se utiliza el callback de Supabase para este flujo.
4. Guardar el ID y secreto **únicamente** en las variables privadas de Render:
   `GOOGLE_GMAIL_CLIENT_ID` y `GOOGLE_GMAIL_CLIENT_SECRET`. Provisionar además
   `MAIL_KEYRING` (objeto JSON de identificadores y claves aleatorias de 32 bytes,
   representadas con 64 dígitos hexadecimales) y `MAIL_ACTIVE_KEY_ID` (identificador
   presente en ese objeto). Mantener respaldo privado. No reutilizar la clave de
   sesión ni las claves de Hacienda; no publicar valores en GitHub, chat o logs.
5. Aplicar la migración aditiva `20261130214531_gmail_invoice_delivery.sql` y
   desplegar esta versión **solo después de la aprobación específica**. El orden
   es migración, variables y servidor; verificar `/api/health`. No hay cambios en
   el esquema Auth, credenciales tributarias ni numeración.
6. Iniciar sesión con MFA como propietario, seleccionar la empresa y abrir
   **Mi empresa → Facturación electrónica → Correo de comprobantes con Gmail**.
   Guardar o cancelar cambios empresariales pendientes antes de pulsar
   **Conectar Gmail**. Seleccionar la cuenta y conceder los permisos en Google.
   Volver usando el mismo navegador y sesión. La aplicación muestra una conexión
   confirmada únicamente después del intercambio de código en el servidor.

La cuenta debe tener Gmail habilitado. La dirección conectada será el remitente;
un correo escrito en la configuración empresarial no suplanta esa cuenta.
El check **Enviar comprobantes aceptados al correo del cliente** y el correo del
receptor siguen siendo necesarios. Su valor queda fijado en la preparación fiscal;
si se cambió después, revisar/actualizar la preparación antes de emitir.

## Prueba supervisada y estados

- La conexión no emite comprobantes ni envía mensajes de demostración por sí sola.
- Usar un comprobante legítimo del **ambiente de pruebas de Hacienda**, un correo
  receptor controlado y una confirmación explícita de emisión. Conservar los
  requisitos tributarios, certificado, revisión, actividad y numeración existentes.
- El trabajo de correo se habilita después de una **aceptación real de Hacienda**
  y genera el MIME con XML firmado, PDF y respuesta XML. Los mensajes del ambiente
  de pruebas llevan `[PRUEBAS]` y texto de ambiente de pruebas.
- `provider_accepted` significa que Gmail aceptó el mensaje, no que llegó a la
  bandeja del destinatario. Comprobar enviados, recibidos y spam en la prueba.
- Un fallo anterior al POST o un rechazo HTTP definitivo deja error recuperable.
  Corregir/reconectar y usar el reenvío explícito existente de la factura.
- Timeout, respuesta ilegible después del POST o error de servidor dejan resultado
  incierto y no se reenvían automáticamente. Revisar el correo enviado antes de
  cualquier conciliación manual. El Message-ID opaco estable ayuda a correlacionar;
  no se trata como una garantía de deduplicación de Google.

El servidor encadena los trabajos disponibles de respuesta aceptada, PDF y correo
sin exigir otra consulta de pantalla entre ellos. Cada evento procesa como máximo
ocho lotes de cuatro trabajos; se detiene si no hay trabajo listo. Las consultas
aplazadas de Hacienda conservan el flujo existente: usar **Actualizar estado** o
**Consultar en Hacienda** cuando esté pendiente. Esta mejora no incorpora un
planificador permanente para una instancia Render dormida.

## Caducidad, aislamiento y operación

Google documenta que una aplicación externa en **Testing**, cuando pide permisos
Gmail, normalmente obtiene refresh tokens que vencen a los siete días. Ese modo
sirve para pruebas y exige reconexión; comprobar el modo y las excepciones vigentes
en la consola. Para uso externo continuo, resolver la publicación/verificación que
Google exija para `gmail.send`, que es un permiso sensible. Publicar la pantalla de
consentimiento no equivale por sí solo a superar esa verificación.

No se promete correo ilimitado: se aplican cuotas de Gmail API, límites de la cuenta
y restricciones de Google Workspace. El código limita el MIME a 25 MiB; el tamaño
aceptable real depende también de Google. Un error 4xx se informa sin reintentos
automáticos. Gmail no elimina el arranque en frío de la instancia Render gratuita.

Desconectar borra la autorización local y deja Gmail seleccionado pero bloqueado;
no cambia silenciosamente a SMTP. Se puede elegir explícitamente SMTP del sistema
si está configurado. No se revoca globalmente el permiso Google al desconectar una
empresa porque la misma cuenta podría utilizarse en otra empresa. El propietario
puede revocar el acceso global desde su cuenta Google cuando corresponda.

Conservar las claves antiguas en `MAIL_KEYRING` mientras protejan autorizaciones
activas. Rotar `MAIL_ACTIVE_KEY_ID` solo cambia las nuevas autorizaciones. La pérdida
de una clave exige reconectar las cuentas afectadas. El cliente web jamás recibe
tokens. El callback usa un estado de un uso, PKCE y un puente HTTP-only de diez
minutos; la sesión principal conserva SameSite Strict y el cierre se realiza con
POST autenticado, CSRF y MFA. Los cambios de conexión invalidan consentimientos
anteriores pendientes. El worker revalida empresa, actor, lease y revisión antes
del POST; una revocación antigua no sobreescribe una conexión nueva.

## Fuentes oficiales comprobadas

- [Restricciones de Render Free](https://render.com/docs/free).
- [Envío MIME en Gmail API](https://developers.google.com/workspace/gmail/api/guides/sending).
- [Método users.messages.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send).
- [OAuth para aplicaciones web](https://developers.google.com/identity/protocols/oauth2/web-server).
- [Caducidad de refresh tokens](https://developers.google.com/identity/protocols/oauth2#expiration).
- [Permisos y clasificación Gmail](https://developers.google.com/workspace/gmail/api/auth/scopes).
- [Verificación de permisos sensibles](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification).
