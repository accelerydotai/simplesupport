import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';
import { requireSetting } from './config.js';
import { createGitHubClient, githubRequester } from './github.js';
import { HttpError } from './http.js';

const tokenResponse = z.object({
  access_token: z.string().startsWith('ghu_'),
  refresh_token: z.string().startsWith('ghr_'),
  expires_in: z.number().int().positive(),
  refresh_token_expires_in: z.number().int().positive(),
});
const refreshBeforeMs = 60_000;
const refreshLeaseMs = 45_000;
const refreshWaitMs = 20_000;

export async function githubOAuthForm(path, values, fetcher = fetch) {
  const response = await fetcher(`https://github.com${path}`, {
    method: 'POST', body: new URLSearchParams(values), headers: { accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok && !result.error) throw new HttpError(503, 'github_authorization_unavailable');
  return result;
}

export function githubOAuthTokens(response) {
  const parsed = tokenResponse.safeParse(response);
  if (!parsed.success) throw new HttpError(503, 'github_reauthorization_required');
  const now = Date.now();
  return {
    token: parsed.data.access_token, expiresAt: now + parsed.data.expires_in * 1000,
    refreshToken: parsed.data.refresh_token, refreshExpiresAt: now + parsed.data.refresh_token_expires_in * 1000,
  };
}

export function githubAuthorizationDocument(db) {
  return db.collection('githubAuthorization').doc('current');
}

export function createAuthorizedGitHub(env, options = {}) {
  const db = options.db ?? new Firestore({
    projectId: requireSetting(env, 'SUPPORT_PROJECT'),
    databaseId: requireSetting(env, 'SUPPORT_GITHUB_AUTH_DATABASE'),
  });
  const ref = githubAuthorizationDocument(db);
  const fetcher = options.fetcher ?? fetch;

  function change(callback) {
    return db.runTransaction(async (transaction) => {
      const current = (await transaction.get(ref)).data();
      const { update, result } = callback(current);
      if (update) transaction.set(ref, update);
      return result;
    });
  }

  async function refresh(authorization, owner) {
    let tokens;
    try {
      const result = await githubOAuthForm('/login/oauth/access_token', {
        client_id: authorization.clientId, grant_type: 'refresh_token', refresh_token: authorization.refreshToken,
      }, fetcher);
      if (result.error === 'bad_refresh_token') throw new HttpError(503, 'github_reauthorization_required');
      if (result.error) throw new HttpError(503, 'github_authorization_unavailable');
      tokens = githubOAuthTokens(result);
    } catch (error) {
      await change((current) => current?.lease?.owner === owner ? { update: { ...current, lease: null } } : {});
      throw error;
    }
    // A new authorization from the CLI takes precedence over a refresh already in flight.
    await change((current) => current?.lease?.owner === owner ? { update: { ...current, ...tokens, lease: null } } : {});
  }

  function repositoryGrant(authorization, repository) {
    if (!authorization) throw new HttpError(503, 'github_authorization_required');
    const name = repository.toLowerCase();
    if (!Object.hasOwn(authorization.repositories, name)) throw new HttpError(403, 'github_repository_not_authorized');
    return authorization.repositories[name];
  }

  async function credentials(repository) {
    const owner = randomUUID();
    const deadline = Date.now() + refreshWaitMs;
    while (Date.now() < deadline) {
      const current = (await ref.get()).data();
      const repositoryId = repositoryGrant(current, repository);
      if (!(current.lease?.until > Date.now())) {
        if (current.expiresAt > Date.now() + refreshBeforeMs) return { token: current.token, repositoryId };

        const reserved = await change((latest) => {
          repositoryGrant(latest, repository);
          const now = Date.now();
          if (latest.expiresAt > now + refreshBeforeMs || latest.lease?.until > now) return {};
          if (!(latest.refreshExpiresAt > now)) throw new HttpError(503, 'github_reauthorization_required');
          return { update: { ...latest, lease: { owner, until: now + refreshLeaseMs } }, result: latest };
        });
        if (reserved) {
          await refresh(reserved, owner);
          continue;
        }
      }
      await delay(250);
    }
    throw new HttpError(503, 'github_authorization_temporarily_unavailable');
  }

  return createGitHubClient(credentials, githubRequester(fetcher));
}
