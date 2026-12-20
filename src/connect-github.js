#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';
import { Firestore } from '@google-cloud/firestore';
import { githubRepository } from './config.js';
import { githubAuthorizationDocument, githubOAuthForm, githubOAuthTokens } from './github-authorization.js';
import { githubRepoPath, githubRequester } from './github.js';

async function authorize(clientId) {
  const device = await githubOAuthForm('/login/device/code', { client_id: clientId, scope: 'offline_access' });
  if (device.error || !device.device_code || !device.user_code || !device.expires_in) {
    throw new Error('GitHub Device Flow could not start. Check the client ID and enable Device Flow on the App.');
  }
  console.log(`Open https://github.com/login/device and enter ${device.user_code} to authorize SimpleSupport.`);

  let interval = Math.max(device.interval ?? 5, 5) * 1000;
  const expires = Date.now() + device.expires_in * 1000;
  while (Date.now() + interval < expires) {
    await delay(interval);
    const result = await githubOAuthForm('/login/oauth/access_token', {
      client_id: clientId, device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (result.access_token) return githubOAuthTokens(result);
    if (result.error === 'slow_down') interval = Math.max((result.interval ?? 0) * 1000, interval + 5000);
    else if (result.error !== 'authorization_pending') throw new Error(`GitHub authorization failed. ${result.error ?? ''}`.trim());
  }
  throw new Error('GitHub authorization expired. Run the command again.');
}

try {
  const [action, projectId, databaseId, clientId, ...repositories] = process.argv.slice(2);
  if (action !== 'authorize' || !projectId || !databaseId || !/^[a-z0-9_]+$/i.test(clientId ?? '') ||
    !repositories.length || repositories.some((repo) => !githubRepository.test(repo) ||
      repo.split('/').some((part) => part === '.' || part === '..'))) {
    throw new Error('Usage: simplesupport-github authorize <project-id> <auth-database> <app-client-id> <owner/repo> [...]');
  }
  const db = new Firestore({ projectId, databaseId });
  try {
    const tokens = await authorize(clientId);
    const request = githubRequester();
    const grants = {};
    for (const name of new Set(repositories.map((repo) => repo.toLowerCase()))) {
      const repo = await request(githubRepoPath(name), tokens.token).catch(() => null);
      if (repo?.full_name?.toLowerCase() !== name || repo.private !== true || repo.archived ||
        ![repo.permissions?.admin, repo.permissions?.maintain, repo.permissions?.push, repo.permissions?.triage].includes(true) ||
        !Number.isSafeInteger(repo.id)) {
        throw new Error(`Install the App on ${name} and authorize with an account that can manage issues there.`);
      }
      grants[name] = repo.id;
    }
    await githubAuthorizationDocument(db).set({ ...tokens, clientId, repositories: grants });
    console.log(`Authorized SimpleSupport for ${Object.keys(grants).join(', ')}.`);
  } finally {
    await db.terminate();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
