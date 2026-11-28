/**
 * Envio de e-mail pelo Sinal (serviço de e-mail do ecossistema, projeto mail-api).
 * O SMTP, o remetente e os templates ficam no Sinal; aqui só chamamos a API dele.
 *
 * Variáveis de ambiente:
 *   SINAL_API_URL  — endereço do Sinal, ex: https://sinal.vercel.app (local: http://localhost:4000)
 *   SINAL_API_KEY  — chave gerada para o RPG no painel do Sinal (aba "Chaves de API")
 *
 * Sem o Sinal configurado em desenvolvimento, o e-mail é apenas impresso no console.
 * As funções lançam erro quando o envio falha, então os try/catch de
 * forgot-password e reset-password continuam valendo.
 */

const BRAND = { appName: "Prisma RPG", color: "#5a6bcf" };

export class MailApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public details?: unknown,
  ) {
    super(message);
    this.name = "MailApiError";
  }
}

async function call(path: string, body: Record<string, unknown>) {
  const base = process.env.SINAL_API_URL;
  const key = process.env.SINAL_API_KEY;
  if (!base || !key) {
    if (process.env.NODE_ENV === "production") {
      throw new MailApiError("Sinal não configurado (SINAL_API_URL/SINAL_API_KEY).", 0);
    }
    console.info(`[mailer] Sinal não configurado — e-mail ${path} para ${body.to}:\n${JSON.stringify(body, null, 2)}`);
    return { ok: true as const, delivered: false };
  }

  const res = await fetch(`${base.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new MailApiError(data.error || `Sinal respondeu ${res.status}`, res.status, data);
  return data as { ok: true; delivered: boolean; messageId?: string };
}

/** E-mail livre (sem template). O nome do remetente é o do RPG por padrão. */
export function sendMail(mail: { to: string; subject: string; text: string; html?: string; replyTo?: string }) {
  return call("/v1/send", { fromName: BRAND.appName, ...mail });
}

/** URL pública do app, usada nos links dos e-mails. Nunca derivada do header Host. */
export function getAppUrl() {
  const url = process.env.APP_URL;
  if (url) return url.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production") {
    throw new Error("APP_URL não configurada.");
  }
  return "http://localhost:3000";
}

/** Aviso de segurança enviado depois que a senha foi trocada. */
export async function sendPasswordChangedEmail(to: string, username: string, forgotLink: string) {
  await call("/v1/templates/password-changed", { to, username, forgotLink, brand: BRAND });
}

export async function sendPasswordResetEmail(to: string, username: string, link: string, minutes: number) {
  await call("/v1/templates/password-reset", { to, username, link, minutes, brand: BRAND });
}
