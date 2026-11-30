import React, { useEffect, useRef, useState } from "react";
import { apiRequest, post } from "../../api/client";

type MailStatus = {
  tenant_id: string;
  provider: "smtp" | "gmail";
  status: "connected" | "disconnected" | "reauthorization_required";
  revision: number;
  email: string | null;
  gmail_available: boolean;
  smtp_available: boolean;
};
export function GmailConnection({
  tenantId,
  enabled,
  editing,
}: {
  tenantId: string;
  enabled: boolean;
  editing: boolean;
}) {
  const [status, setStatus] = useState<MailStatus | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const context = useRef(tenantId),
    generation = useRef(0),
    lock = useRef(false);
  context.current = tenantId;
  useEffect(() => {
    const controller = new AbortController(),
      seq = ++generation.current;
    setStatus(null);
    setError("");
    setBusy(false);
    lock.current = false;
    if (tenantId)
      void apiRequest<MailStatus>(`/companies/${tenantId}/mail`, {
        signal: controller.signal,
      })
        .then((data) => {
          if (
            controller.signal.aborted ||
            generation.current !== seq ||
            context.current !== tenantId
          )
            return;
          if (data.tenant_id !== tenantId)
            throw new Error(
              "La respuesta de correo no corresponde a la empresa activa.",
            );
          setStatus(data);
        })
        .catch((e) => {
          if (!controller.signal.aborted && generation.current === seq)
            setError(e.message);
        });
    return () => {
      controller.abort();
      generation.current++;
    };
  }, [tenantId]);
  async function act(action: "gmail/start" | "gmail/disconnect" | "smtp") {
    if (!status || !enabled || editing || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const seq = generation.current;
    try {
      const data = await post(`/companies/${tenantId}/mail/${action}`, {
        expected_revision: status.revision,
      });
      if (seq !== generation.current || context.current !== tenantId) return;
      if (action === "gmail/start") {
        const url = new URL(data.authorization_url);
        if (
          url.origin !== "https://accounts.google.com" ||
          url.pathname !== "/o/oauth2/v2/auth"
        )
          throw new Error("No se pudo abrir el consentimiento de Google.");
        window.location.assign(url.href);
      } else {
        if (data.tenant_id !== tenantId)
          throw new Error(
            "La respuesta de correo no corresponde a la empresa activa.",
          );
        setStatus(data);
      }
    } catch (e: any) {
      if (seq === generation.current && context.current === tenantId)
        setError(e.message);
    } finally {
      if (seq === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
  }
  const disabled = !enabled || editing || busy;
  return (
    <section
      className="company-credentials"
      aria-label="Entrega de comprobantes por Gmail"
    >
      <h3>Correo de comprobantes con Gmail</h3>
      <p>
        Autoriza una cuenta para esta empresa. Gmail enviará el XML firmado, el
        PDF y la respuesta de Hacienda cuando el comprobante esté aceptado.
      </p>
      <p>
        La cuenta conectada será el remitente. Solo se solicita permiso para
        enviar; no se lee la bandeja de entrada.
      </p>
      {!tenantId ? (
        <p>Guarda primero la empresa para conectar Gmail.</p>
      ) : (
        <>
          {editing && (
            <p>
              Guarda o cancela los cambios de la empresa antes de conectar
              Gmail.
            </p>
          )}
          {!enabled && !editing && (
            <p>Activa la empresa antes de gestionar su correo.</p>
          )}
          {error && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
          {!status && !error && <p>Consultando conexión de correo…</p>}
          {status && (
            <>
              {!status.gmail_available && (
                <p>
                  La conexión con Google está pendiente de configurar en el
                  servidor.
                </p>
              )}
              {status.provider === "gmail" ? (
                <>
                  {status.status === "connected" && (
                    <p>
                      Cuenta conectada: <strong>{status.email}</strong>
                    </p>
                  )}
                  {status.status === "reauthorization_required" && (
                    <p>
                      La autorización de Gmail expiró o fue revocada. Vuelve a
                      conectar la cuenta.
                    </p>
                  )}
                  {status.status === "disconnected" && (
                    <p>
                      Gmail desconectado. Vuelve a conectarlo para enviar
                      comprobantes.
                    </p>
                  )}
                </>
              ) : (
                <p>
                  {status.smtp_available
                    ? "Entrega seleccionada: SMTP del sistema."
                    : "No hay un servicio de entrega configurado para esta empresa."}
                </p>
              )}
              <div className="company-actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={disabled || !status.gmail_available}
                  onClick={() => void act("gmail/start")}
                >
                  {status.provider === "gmail"
                    ? "Reconectar Gmail"
                    : "Conectar Gmail"}
                </button>
                {status.provider === "gmail" &&
                  status.status !== "disconnected" && (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={disabled}
                      onClick={() => void act("gmail/disconnect")}
                    >
                      Desconectar Gmail
                    </button>
                  )}
                {status.provider === "gmail" && status.smtp_available && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={disabled}
                    onClick={() => void act("smtp")}
                  >
                    Usar SMTP del sistema
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
