# Gmail por empresa — evidencia de entrega

Fecha: 30 de noviembre de 2026. Propuesta [PR #10](https://github.com/arroyovargass-cyber/Conta-facil/pull/10), código verificado `5318dd2dffe7489aacc8dce8bfc32cd66464945b`. Rama `feat/gmail-invoice-delivery`, base
`fb5c544aeafd52bff993cd48d54880dfe2b2e327`. La numeración propuesta en PR #9
permanece separada. Graphify cubría exactamente la base; los contratos nuevos se
revisaron en el código y las pruebas del árbol de trabajo.

La entrega añade Gmail API HTTPS al flujo existente para evitar depender de los
puertos SMTP bloqueados por Render Free. Cada empresa autoriza una cuenta distinta
o la misma cuenta por consentimientos separados, con `openid`, `email` y
`gmail.send`. Se verifica la cuenta en Google antes de registrar la conexión.

La pantalla está en **Mi empresa → Facturación electrónica → Correo de
comprobantes con Gmail**. El propietario con MFA puede conectar, reconectar,
desconectar y seleccionar explícitamente SMTP si está configurado. El flujo
conserva los cambios de formulario pendientes y descarta respuestas de otra empresa.

El worker envía el XML firmado, el PDF y la respuesta XML únicamente para un
comprobante aceptado por Hacienda, con entrega solicitada y destinatario válido.
Conserva prueba/producción y las etiquetas de pruebas. La aceptación de Gmail se
registra por separado de la aceptación tributaria y no prueba llegada a la bandeja.
Los rechazos confirmados permiten recuperación explícita; una operación incierta
no se repite automáticamente. Los trabajos listos de PDF/correo continúan en un
número acotado de lotes sin exigir otra consulta de pantalla entre etapas.

## Archivos principales

| Área                     | Archivos                                                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth y secretos         | `apps/api/src/services/gmail-client.ts`, `apps/api/src/security/mail-vault.ts`, `apps/api/src/services/company-mail-store.ts`, `apps/api/src/modules/company-mail.ts`                           |
| Entrega y requisitos     | `apps/api/src/services/gmail-invoice-mail.ts`, `invoice-mail.ts`, `mail-delivery-settings.ts`, `emission-control.ts`, `emission-pipeline.ts`, `emission-worker-store.ts` en el mismo directorio |
| Configuración y despacho | `apps/api/src/config.ts`, `apps/api/src/app.ts`, `.env.example`                                                                                                                                 |
| Interfaz                 | `apps/web/src/features/companies/GmailConnection.tsx`, `CompanyWorkspace.tsx`, `apps/web/src/app.tsx`, `apps/web/src/features/billing/InvoiceActions.tsx`                                       |
| Operación                | `docs/deployment/gmail-delivery.md`                                                                                                                                                             |

No se instalaron dependencias nuevas ni se modificaron cálculos, XML, documentos
históricos, credenciales de Hacienda o consecutivos.

## Migración propuesta y verificada localmente

`supabase/migrations/20261130214531_gmail_invoice_delivery.sql` crea dos tablas
privadas: conexión operativa y estados OAuth de un uso. Activa RLS, limita los
accesos al rol restringido del servidor y al permiso empresarial del propietario.
No concede USAGE sobre Auth ni acceso de lectura a los tokens a los roles cliente.

Añade dos funciones de worker cercadas por lease para leer la configuración y
registrar autorización revocada sin sobreescribir una reconexión posterior. La
lectura de facturas obtiene solo metadatos de disponibilidad. La configuración de
correo no incrementa la versión fiscal de la empresa.

La migración nueva se iteró exclusivamente en PostgreSQL local. No se editaron
migraciones históricas aplicadas ni se ejecutó SQL remoto. Una prueba deliberada
reprodujo una fila sintética inválida por NULL; se limpió esa única fila local y
se verificó la restricción corregida, sin tocar datos reales.

## Resultados comprobados

- **649/649 pruebas Vitest, 88 archivos**, después de las correcciones finales.
- **Compilación de producción y TypeScript correctos**. Persiste la advertencia
  informativa de Vite por tamaño del bundle; no impide compilar.
- **10 escenarios de navegador verificados** en computadora y teléfono: 8 aprobados
  en la primera ejecución; los 2 retornos OAuth se corrigieron y aprobaron en una
  ejecución posterior. El aviso no aparecía en el selector empresarial y ahora sí.
- API integrada con `conta_facil_api`, sin superusuario, BYPASSRLS ni USAGE en Auth:
  propietario sin membresías empresariales, administrador secundario denegado,
  separación de empresas, MFA/CSRF, estado expirado/repetido, otra sesión con MFA,
  revocación durante intercambio Google y concurrencia de conexiones.
- Cifrado con propósito y UUID empresarial/conexión canónicos, rotación de claves,
  integridad, independencia de claves tributarias/correo y ausencia de secretos en
  respuestas/auditoría. El token solo se entrega al worker para un email autorizado.
- Gmail sin SMTP, adjuntos, precios/estados fiscales preservados, rechazo recuperable,
  reconexión, cambio de transporte, fallo incierto sin duplicación y reenvío real de
  API tras error. Desconectar una empresa conserva aislada la otra.

Se usaron cuentas, documentos y respuestas sintéticos locales. Google se simuló;
las pruebas de navegador probaron desconexión con el backend restringido real y
simularon el consentimiento externo. No se realizaron consentimientos reales,
correos externos ni emisiones fiscales reales.

Una revisión independiente encontró cambio de remitente durante un trabajo y
UUID en mayúsculas: ambos se reprodujeron y corrigieron. También se corrigieron
la atribución de auditoría al solicitante real y la aceptación de claves iguales
entre bóvedas. No quedaron observaciones menores diferidas.

## Decisiones y límites

1. Ejecutar el trabajo autorizado sin otra aprobación de diseño; usar un ledger
   local y una revisión final independiente. La integración remota se presenta
   como PR en borrador, preservando el worktree. Riesgo controlado: publicación
   accidental; Render se verificó con rama main, autoDeploy y previews apagados,
   y no hay workflows del repositorio que se disparen con esta rama.
2. Preservar la sesión Strict y finalizar por POST con CSRF/MFA; el callback público
   solo prepara un puente temporal HTTP-only. Riesgo: retorno OAuth sin sesión;
   cubierto por API y navegador. No se exponen códigos/tokens a React.
3. Separar transporte operativo del historial fiscal. Sin fila se conserva SMTP;
   desconectar Gmail lo bloquea y el cambio a SMTP exige selección explícita.
   Riesgo: usar otro remitente o alterar historia; cubierto por pruebas.
4. Exigir refresh token y comparar revisiones antes/después de Google. Riesgo:
   reconexión obsoleta después de desconectar; pruebas de replay y concurrencia.
5. Permitir reintento explícito de rechazo/no envío, conservando la incertidumbre y
   el comportamiento de exclusión de correo existente. Riesgo: duplicar un correo;
   probado en el worker y en las acciones reales de la API.
6. Iterar solo la migración nueva local, con restricciones verificables y sin
   modificación de esquemas remotos o histórico fiscal. Riesgo: discrepancia de
   esquema; expresiones y funciones finales ejecutadas en el PostgreSQL local.
7. Tratar la atribución errónea de auditoría como integridad y las claves compartidas
   como pérdida de independencia de bóvedas, aunque la revisión inicial las
   calificó menores. Ambas se corrigieron con regresiones RED→GREEN; costo si se
   omitieran: historial engañoso y compromiso compartido de secretos.
8. Encadenar trabajo listo con límite de ocho lotes, sin temporizador permanente.
   Riesgo: correo esperando otra consulta o trabajo continuo; regresiones del
   ciclo de vida de la aplicación RED→GREEN. Las consultas diferidas de Hacienda
   conservan sus controles/eventos existentes y la instancia gratuita puede dormir.

## Pendientes reales para activar Gmail

Crear el cliente OAuth web en Google Cloud, guardar ID/secreto y las dos variables
de bóveda en el entorno privado, aprobar la migración/despliegue y consentir cada
cuenta desde la aplicación. Seguir [la guía operativa](../deployment/gmail-delivery.md).
Los límites, caducidad del modo Testing y verificación de Google dependen de su
configuración real. La recepción en un buzón y la aceptación real de Hacienda
requieren una prueba supervisada posterior; esta entrega no las certifica.
