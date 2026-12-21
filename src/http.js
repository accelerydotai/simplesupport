import { timingSafeEqual } from 'node:crypto';

export const prefix = '/support';
export const internal = `${prefix}/internal`;

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function requireType(request, type) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) {
    throw new HttpError(415, 'unsupported_content_type');
  }
}

// A webhook signature covers the original bytes, including whitespace.
export async function readRawBody(request, type, limit = 64 * 1024) {
  requireType(request, type);
  const supplied = request.rawBody ?? request.body;
  if (supplied !== undefined) {
    if (!Buffer.isBuffer(supplied) && typeof supplied !== 'string') throw new HttpError(400, 'raw_body_required');
    if (Buffer.byteLength(supplied) > limit) throw new HttpError(413, 'body_too_large');
    return Buffer.from(supplied);
  }
  let size = 0;
  const buffers = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, 'body_too_large');
    buffers.push(buffer);
  }
  return Buffer.concat(buffers);
}

export async function readBody(request, type, limit) {
  // Express or a similar host may already have parsed the request.
  if (request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body)) {
    requireType(request, type);
    return request.body;
  }
  const raw = (await readRawBody(request, type, limit)).toString();
  if (type === 'application/x-www-form-urlencoded') {
    const body = Object.create(null);
    for (const [name, value] of new URLSearchParams(raw)) {
      if (Array.isArray(body[name])) body[name].push(value);
      else if (Object.hasOwn(body, name)) body[name] = [body[name], value];
      else body[name] = value;
    }
    return body;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export function reply(response, status, body, type = 'application/json') {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}

export function handler(routes, token) {
  const expected = token && Buffer.from(`Bearer ${token}`);
  return async (request, response, next) => {
    const target = request.originalUrl ?? request.url;
    // These routes are mounted at the application root. Ignore everything else.
    const path = target.split('?')[0];
    if (!path.startsWith(`${prefix}/`)) {
      if (next) return next();
      return reply(response, 404, { error: 'not_found' });
    }
    if (path === `${prefix}/health` && request.method === 'GET') return reply(response, 200, { ok: true });
    const route = routes[`${request.method} ${path}`];
    if (!route) return reply(response, 404, { error: 'not_found' });
    try {
      if (expected) {
        const provided = Buffer.from(request.headers.authorization ?? '');
        if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
          throw new HttpError(401, 'unauthorized');
        }
      }
      await route(request, response, new URL(target, 'http://localhost'));
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(JSON.stringify({ severity: 'ERROR', event: 'support_request_failed', path }));
      const status = error instanceof HttpError ? error.status : 503;
      reply(response, status, { error: error instanceof HttpError ? error.code : 'temporarily_unavailable' });
    }
  };
}

export function requireObject(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid_input');
  return input;
}
