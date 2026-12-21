import { GoogleAuth } from 'google-auth-library';
import { requireSetting } from './config.js';
import { HttpError, internal } from './http.js';

// Only forward credentials to the configured origin. HTTP is for loopback tests.
export function workerClient(env) {
  const url = new URL(requireSetting(env, 'SUPPORT_WORKER_URL'));
  const token = env.SUPPORT_INTERNAL_TOKEN;
  const local = token && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.href !== url.origin + '/') {
    throw new Error('SUPPORT_WORKER_URL must be an HTTPS origin');
  }
  const auth = new GoogleAuth();
  let client;
  return async (route, input, timeout = 11_000) => {
    const signal = AbortSignal.timeout(timeout);
    if (!token && !client) client = await auth.getIdTokenClient(url.origin);
    const headers = token ? new Headers({ authorization: `Bearer ${token}` }) : await client.getRequestHeaders();
    headers.set('content-type', 'application/json');
    const result = await fetch(`${url.origin}${internal}/${route}`, {
      method: 'POST', headers, redirect: 'error', signal, body: JSON.stringify(input),
    });
    if (!result.ok) throw new HttpError(result.status, 'worker_request_failed');
    return result.json();
  };
}
