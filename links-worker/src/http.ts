/** Response helpers. Every response is `no-store`: edits and revocations
 *  must take effect on the next request, never after a cache expires. */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

const BASE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/**
 * Pages load only the Worker's own files: its stylesheet, font and icon, and on
 * pages that need it its one script. Nothing inline, nothing from elsewhere.
 */
const PAGE_CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SCRIPT_PAGE_CSP = `${PAGE_CSP}; script-src 'self'`;
/**
 * A file page's image preview is OneDrive's embed link. CSP checks every
 * redirect hop: 1drv.ms, then onedrive.live.com, then a thumbnail host under
 * svc.ms that varies by account (southcentralus1-medias.svc.ms, …), which
 * serves the image.
 */
const ONEDRIVE_IMAGES = 'https://1drv.ms https://onedrive.live.com https://*.svc.ms';
const PREVIEW_PAGE_CSP = `${PAGE_CSP.replace("img-src 'self'", `img-src 'self' ${ONEDRIVE_IMAGES}`)}; script-src 'self'`;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export function noContent(): Response {
  return new Response(null, { status: 204, headers: BASE_HEADERS });
}

export function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/** `script` loads the page script; `preview` also lets images come from OneDrive (and needs the script). */
export function page(body: string, status = 200, opts: { script?: boolean; preview?: boolean } = {}): Response {
  return new Response(body, {
    status,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': opts.preview ? PREVIEW_PAGE_CSP : opts.script ? SCRIPT_PAGE_CSP : PAGE_CSP,
    },
  });
}

/** A short link's redirect. `no-referrer` (in BASE_HEADERS) keeps the code from the destination. */
export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { ...BASE_HEADERS, Location: location } });
}

export function errorJson(err: HttpError): Response {
  return json({ error: err.code, ...(err.message !== err.code ? { message: err.message } : {}) }, err.status);
}

/**
 * The body as UTF-8 text, at most `maxBytes` bytes. The cap applies while
 * reading, so an oversized body is refused without being buffered: first by
 * its declared Content-Length, then by counting bytes as they arrive.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get('Content-Length');
  if (declared !== null && !(Number(declared) <= maxBytes)) throw new HttpError(413, 'too-large');
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, 'too-large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new HttpError(400, 'bad-json');
  }
}

/** A JSON request body, capped in size and required to be an object. */
export async function readJsonObject(request: Request, maxBytes = 4096): Promise<Record<string, unknown>> {
  const type = request.headers.get('Content-Type') ?? '';
  if (!type.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'json-required');
  const raw = await readBodyText(request, maxBytes);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'bad-json');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'bad-json');
  return body as Record<string, unknown>;
}

// ─── CORS (the Milkbox client only) ───

function allowedOrigins(env: Env): string[] {
  return env.ALLOWED_ORIGINS.split(/[\s,]+/).filter(Boolean);
}

/** CORS headers for an allowed Origin, or null when the origin isn't one. */
export function corsHeaders(request: Request, env: Env): Record<string, string> | null {
  const origin = request.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

export function withHeaders(response: Response, extra: Record<string, string> | null): Response {
  if (!extra) return response;
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(extra)) out.headers.set(name, value);
  return out;
}
