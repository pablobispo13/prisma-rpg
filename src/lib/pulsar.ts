/**
 * Pulsar SDK — copie este arquivo para o app que você quer monitorar
 * (ex: src/lib/pulsar.ts). Não tem dependências.
 *
 * Variáveis de ambiente do app monitorado:
 *   PULSAR_URL=https://seu-pulsar.vercel.app
 *   PULSAR_KEY=psr_...            (gerada ao cadastrar o app no Pulsar)
 *   PULSAR_ENV=production         (opcional — detectado sozinho, ver detectEnvironment)
 *   PULSAR_CAPTURE=errors         (opcional — conteúdo das requisições, ver captureMode)
 *
 * A MESMA chave pode ser usada em todos os ambientes (local, preview, produção):
 * cada evento leva o ambiente e o painel filtra por ele.
 *
 * Sem PULSAR_URL/PULSAR_KEY o SDK não faz nada (útil em dev).
 * Falhas de envio são silenciosas: o Pulsar fora do ar nunca derruba o seu app.
 */

export type RequestDetails = {
  /** Parâmetros da query string (?a=1&b=2) */
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** Corpo enviado pelo cliente */
  body?: unknown;
  /** Resultado: o que o app respondeu (corpo da resposta), em toda requisição capturada */
  response?: unknown;
};

export type PulsarEvent = {
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  timestamp?: number;
  /** Rota "padrão" (ex: /api/characters/[id]). Se omitida, o Pulsar normaliza ids sozinho. */
  route?: string;
  ip?: string;
  userAgent?: string;
  userId?: string;
  error?: string;
  /** "production" | "preview" | "development". Se omitido, usa detectEnvironment(). */
  environment?: string;
  /** Conteúdo da requisição (já mascarado), conforme PULSAR_CAPTURE */
  details?: RequestDetails;
};

/**
 * Ambiente do app, nesta ordem:
 *  1. PULSAR_ENV    — força um valor (ex: "production" num `next start` local de teste)
 *  2. VERCEL_ENV    — "production" | "preview" | "development" (definido pela Vercel)
 *  3. NODE_ENV      — "production" vira production; qualquer outro, development (= local)
 */
export function detectEnvironment() {
  const env = process.env.PULSAR_ENV || process.env.VERCEL_ENV;
  if (env) return env;
  return process.env.NODE_ENV === "production" ? "production" : "development";
}

/**
 * O que enviar do CONTEÚDO das requisições (corpo, query, cabeçalhos, resposta):
 *  - "errors" (padrão): só das requisições com erro (status ≥ 400 ou exceção)
 *  - "all":    de todas (útil para depurar; gera mais dados)
 *  - "off":    nunca
 * Campos sensíveis (senha, token, cookie, authorization...) são mascarados
 * AQUI, antes de sair do app — e de novo no Pulsar.
 */
export function captureMode(): "off" | "errors" | "all" {
  const v = (process.env.PULSAR_CAPTURE || "errors").toLowerCase();
  return v === "all" || v === "off" ? v : "errors";
}

function shouldCapture(statusCode: number, error: unknown) {
  const mode = captureMode();
  if (mode === "off") return false;
  return mode === "all" || statusCode >= 400 || !!error;
}

const SEND_TIMEOUT_MS = 1500;
// Rotas que não vale a pena registrar (o próprio health check, assets...)
const IGNORE = [/^\/_next\//, /^\/favicon/, /\.(js|css|png|jpg|svg|ico|webp|woff2?)$/];

function config() {
  const url = process.env.PULSAR_URL;
  const key = process.env.PULSAR_KEY;
  return url && key ? { url: url.replace(/\/+$/, ""), key } : null;
}

// ------------------------------------------------------------------------
// Mascaramento local (o conteúdo sensível nunca sai do app)
// ------------------------------------------------------------------------

const SENSITIVE_WORDS = new Set([
  "password", "passwd", "pass", "senha", "pwd", "secret", "token", "authorization", "auth", "cookie",
  "session", "credential", "credentials", "otp", "pin", "cvv", "cvc", "cpf", "cnpj", "ssn", "signature",
]);
const SENSITIVE_JOINED = ["apikey", "accesskey", "privatekey", "secretkey", "cardnumber", "creditcard", "pulsarkey", "clientsecret"];
const DROPPED_HEADERS = new Set(["authorization", "cookie", "set-cookie", "x-pulsar-key", "proxy-authorization", "x-api-key"]);

function isSensitiveKey(key: string) {
  const words = key
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((w) => SENSITIVE_WORDS.has(w))) return true;
  const joined = words.join("");
  return SENSITIVE_JOINED.some((s) => joined.includes(s));
}

/** Mascara campos sensíveis e limita o tamanho (profundidade, chaves, listas, textos). */
function scrub(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (depth >= 6) return "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => scrub(v, depth + 1));
    return value.length > 20 ? [...items, `… (+${value.length - 20} itens)`] : items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50))
      out[k] = isSensitiveKey(k) ? "[redacted]" : scrub(v, depth + 1);
    return out;
  }
  return undefined; // funções, símbolos, buffers...
}

function scrubHeaders(headers: Record<string, string | string[] | undefined>) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (DROPPED_HEADERS.has(key) || v == null) continue;
    out[key] = isSensitiveKey(key) ? "[redacted]" : String(Array.isArray(v) ? v.join(", ") : v).slice(0, 300);
  }
  return out;
}

function queryOf(url: string | undefined): Record<string, string> | undefined {
  if (!url || !url.includes("?")) return undefined;
  const params = new URLSearchParams(url.slice(url.indexOf("?") + 1).split("#")[0]);
  const out: Record<string, string> = {};
  for (const [k, v] of params) out[k] = isSensitiveKey(k) ? "[redacted]" : v.slice(0, 300);
  return Object.keys(out).length ? out : undefined;
}

/** Texto → JSON quando possível (corpo/resposta). Binários e vazios são ignorados. */
function parseBody(text: string | null | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 2000);
  }
}

function buildDetails(parts: { url?: string; headers?: Record<string, string | string[] | undefined>; body?: unknown; response?: unknown }): RequestDetails | undefined {
  const details: RequestDetails = {};
  const query = queryOf(parts.url);
  if (query) details.query = query;
  if (parts.headers) details.headers = scrubHeaders(parts.headers);
  if (parts.body !== undefined && parts.body !== "") details.body = scrub(parts.body);
  if (parts.response !== undefined && parts.response !== "") details.response = scrub(parts.response);
  return Object.keys(details).length ? details : undefined;
}

// ------------------------------------------------------------------------
// Envio
// ------------------------------------------------------------------------

/**
 * Mantém a função serverless viva até o envio terminar. Usa o mesmo contexto
 * que o pacote @vercel/functions lê (disponível em qualquer função da Vercel).
 */
function vercelWaitUntil(): ((p: Promise<unknown>) => void) | null {
  const ctx = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } } | undefined>)[
    Symbol.for("@vercel/request-context")
  ];
  return ctx?.get?.()?.waitUntil ?? null;
}

export function sendEvents(events: PulsarEvent[]): Promise<void> {
  const cfg = config();
  if (!cfg || !events.length) return Promise.resolve();
  return fetch(`${cfg.url}/api/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pulsar-key": cfg.key },
    body: JSON.stringify({ events }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
    .then(() => undefined)
    .catch(() => undefined);
}

/**
 * Envia um evento SEM nunca atrasar a resposta do app.
 * - Vercel: waitUntil mantém a função viva até o envio terminar.
 * - Servidor de longa duração (Docker, `next start`, Express): basta disparar.
 */
export function track(event: PulsarEvent): void {
  // A query string nunca vai no caminho (só em details.query, mascarada)
  const path = event.path.split(/[?#]/)[0] || "/";
  if (IGNORE.some((re) => re.test(path))) return;
  const promise = sendEvents([{ timestamp: Date.now(), environment: detectEnvironment(), ...event, path }]);
  vercelWaitUntil()?.(promise);
}

type HeaderBag = Record<string, string | string[] | undefined>;

function firstHeader(headers: HeaderBag, name: string) {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function clientIp(headers: HeaderBag, fallback?: string) {
  return firstHeader(headers, "x-forwarded-for")?.split(",")[0].trim() || firstHeader(headers, "x-real-ip") || fallback;
}

function errorMessage(err: unknown) {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * Intercepta res.json/res.send para guardar o resultado (corpo da resposta).
 * Não altera o que é enviado ao cliente.
 */
function captureResponse(res: unknown) {
  const r = res as { json?: (b: unknown) => unknown; send?: (b: unknown) => unknown };
  const box: { body?: unknown } = {};
  if (captureMode() === "off") return box;
  if (typeof r.json === "function") {
    const original = r.json.bind(res);
    r.json = (b: unknown) => {
      box.body = b;
      return original(b);
    };
  }
  if (typeof r.send === "function") {
    const original = r.send.bind(res);
    r.send = (b: unknown) => {
      if (box.body === undefined && (typeof b === "string" || (b && typeof b === "object" && !(b instanceof Uint8Array)))) box.body = b;
      return original(b);
    };
  }
  return box;
}

// ------------------------------------------------------------------------
// Next.js — Pages Router (src/pages/api/*)
// ------------------------------------------------------------------------

type NodeReq = { method?: string; url?: string; headers: HeaderBag; socket?: { remoteAddress?: string }; body?: unknown };
type NodeRes = { statusCode: number; headersSent?: boolean };

/**
 * export default withPulsar(handler)
 *
 * `getUserId` opcional: ex. (req) => req.user?.userId  (se o seu authenticate()
 * coloca o usuário em req.user, como no Prisma RPG).
 *
 * `getError` opcional: erro que o handler TRATOU (capturou e respondeu 5xx),
 * para o Pulsar registrar o motivo real em vez de só o status.
 *
 * `redactBody` opcional: mascara o corpo ANTES de sair do app, para segredos
 * que o mascaramento por nome de campo não pega (ex: { key: "SMTP_PASS", value: "..." }).
 *
 * Resultado (`details.response`), quando a requisição é capturada (erros no
 * modo padrão, todas com PULSAR_CAPTURE=all):
 *  - erros (status ≥ 400): o corpo da resposta inteiro (a mensagem devolvida);
 *  - sucessos: o corpo da resposta inteiro, A MENOS QUE o app defina `getSummary`.
 *
 * `getSummary` opcional: resumo do resultado (ex: { delivered: true }). Quando
 * definido, SUBSTITUI a resposta inteira nos sucessos — mesmo que devolva
 * undefined numa rota (aí não vai resultado nenhum). Use em apps cujas respostas
 * têm dados sensíveis (ex: o Sinal devolve a chave de API recém-criada).
 * Também é enviado nos sucessos não capturados (modo "errors"), como resultado
 * leve. Respeita PULSAR_CAPTURE=off.
 */
export function withPulsar<Req extends NodeReq, Res extends NodeRes>(
  handler: (req: Req, res: Res) => unknown | Promise<unknown>,
  options: {
    getUserId?: (req: Req) => string | undefined;
    getError?: (req: Req, res: Res) => unknown;
    redactBody?: (body: unknown, req: Req) => unknown;
    getSummary?: (req: Req, res: Res) => unknown;
    route?: string;
  } = {}
) {
  return async (req: Req, res: Res) => {
    const started = performance.now();
    const response = captureResponse(res);
    let error: unknown;
    try {
      return await handler(req, res);
    } catch (err) {
      error = err;
      throw err;
    } finally {
      error ??= safe(() => options.getError?.(req, res));
      // Exceção sem resposta enviada = o Next responde 500
      const statusCode = error && !res.headersSent ? 500 : res.statusCode;
      const summary = captureMode() === "off" ? undefined : safe(() => options.getSummary?.(req, res));
      // Resultado: em erros, a resposta inteira. Em sucessos, se o app definiu
      // getSummary, a resposta inteira NUNCA sai (só o resumo, que pode ser
      // vazio — ex: rota do Sinal que devolve uma chave de API recém-criada);
      // sem getSummary, vai a resposta inteira
      const responseBody =
        statusCode >= 400 ? (response.body !== undefined ? response.body : summary) : options.getSummary ? summary : response.body;
      track({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        route: options.route,
        statusCode,
        durationMs: Math.round(performance.now() - started),
        ip: clientIp(req.headers, req.socket?.remoteAddress),
        userAgent: firstHeader(req.headers, "user-agent"),
        userId: safe(() => options.getUserId?.(req)),
        error: error ? errorMessage(error) : undefined,
        details: shouldCapture(statusCode, error)
          ? safe(() =>
              buildDetails({
                url: req.url,
                headers: req.headers,
                // Se a máscara falhar, o corpo não vai (nunca o corpo cru)
                body: options.redactBody ? safe(() => options.redactBody!(req.body, req)) : req.body,
                response: responseBody,
              })
            )
          : summary !== undefined
            ? safe(() => buildDetails({ response: summary }))
            : undefined,
      });
    }
  };
}

// ------------------------------------------------------------------------
// Next.js — App Router (route.ts)
// ------------------------------------------------------------------------

/** Lê um corpo (Request/Response clonado) sem travar: desiste depois de 300ms (ex: streaming). */
async function readBody(source: { text: () => Promise<string>; headers: Headers } | null): Promise<unknown> {
  if (!source) return undefined;
  const type = source.headers.get("content-type") ?? "";
  // Streaming (SSE) nunca termina: ler o clone acumularia dados na memória
  if (type.includes("event-stream")) return undefined;
  if (type && !/json|text|form-urlencoded/.test(type)) return undefined; // binário/multipart: não guarda
  const text = await Promise.race([source.text().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 300))]);
  return parseBody(text);
}

/** export const GET = withPulsarRoute(async (req) => Response.json(...)) */
export function withPulsarRoute<Ctx>(
  handler: (req: Request, ctx: Ctx) => Response | Promise<Response>,
  options: { route?: string } = {}
) {
  return async (req: Request, ctx: Ctx) => {
    const started = performance.now();
    // Clona ANTES do handler ler o corpo (só se a captura estiver ligada)
    const reqCopy = captureMode() !== "off" && req.body ? safe(() => req.clone()) ?? null : null;
    const headers = Object.fromEntries(req.headers.entries());
    const base = {
      method: req.method,
      path: new URL(req.url).pathname,
      route: options.route,
      ip: req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? undefined,
      userAgent: req.headers.get("user-agent") ?? undefined,
    };

    let res: Response | undefined;
    let error: unknown;
    try {
      res = await handler(req, ctx);
      return res;
    } catch (err) {
      error = err;
      throw err;
    } finally {
      const statusCode = error || !res ? 500 : res.status;
      const durationMs = Math.round(performance.now() - started);
      const capture = shouldCapture(statusCode, error);
      // Clona o resultado AGORA, de forma síncrona: depois deste ponto o Next
      // começa a ler a resposta e o clone falharia ("body already used")
      const resCopy = capture && res ? safe(() => res!.clone()) ?? null : null;
      // A leitura dos corpos acontece depois da resposta pronta, em segundo plano
      const send = async () => {
        const details = capture
          ? buildDetails({
              url: req.url,
              headers,
              body: await readBody(reqCopy),
              response: await readBody(resCopy),
            })
          : undefined;
        track({ ...base, statusCode, durationMs, error: error ? errorMessage(error) : undefined, details });
      };
      const p = send().catch(() => undefined);
      vercelWaitUntil()?.(p);
    }
  };
}

// ------------------------------------------------------------------------
// Express / Node http
// ------------------------------------------------------------------------

type ExpressReq = NodeReq & { originalUrl?: string; route?: { path?: string }; baseUrl?: string; ip?: string };
type ExpressRes = NodeRes & { on: (ev: "finish", cb: () => void) => void; locals?: { error?: unknown } };

/** app.use(pulsarMiddleware()) — registre antes das rotas (e depois do express.json(), para ter o corpo). */
export function pulsarMiddleware(options: { getUserId?: (req: ExpressReq) => string | undefined } = {}) {
  return (req: ExpressReq, res: ExpressRes, next: () => void) => {
    const started = performance.now();
    const response = captureResponse(res);
    res.on("finish", () => {
      const route = req.route?.path ? `${req.baseUrl ?? ""}${req.route.path}` : undefined;
      const error = res.locals?.error;
      track({
        method: req.method ?? "GET",
        path: req.originalUrl ?? req.url ?? "/",
        route,
        statusCode: res.statusCode,
        durationMs: Math.round(performance.now() - started),
        ip: clientIp(req.headers, req.ip ?? req.socket?.remoteAddress),
        userAgent: firstHeader(req.headers, "user-agent"),
        userId: safe(() => options.getUserId?.(req)),
        error: error ? errorMessage(error) : undefined,
        details: shouldCapture(res.statusCode, error)
          ? safe(() =>
              buildDetails({
                url: req.originalUrl ?? req.url,
                headers: req.headers,
                body: req.body,
                response: response.body,
              })
            )
          : undefined,
      });
    });
    next();
  };
}
