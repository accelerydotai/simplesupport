import { createPrivateKey, sign } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from './http.js';

const endpoint = 'https://api.github.com';
const credentialsSchema = z.object({
  appId: z.union([z.string().min(1), z.number().int().positive()]),
  privateKey: z.string().min(1),
  installations: z.record(z.string(), z.union([z.string().regex(/^\d+$/), z.number().int().positive()])),
});
export class GitHubError extends Error {
  constructor(status) {
    super('GitHub request failed');
    this.status = status;
  }
}

export function createGitHub(rawCredentials, fetcher = fetch) {
  const credentials = credentialsSchema.parse(rawCredentials);
  const key = createPrivateKey(credentials.privateKey);
  const tokens = new Map();
  const pending = new Map();
  const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

  async function request(path, token, method = 'GET', body) {
    const response = await fetcher(`${endpoint}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'x-github-api-version': '2026-03-10', 'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new GitHubError(response.status);
    return response.json();
  }

  async function appToken(repository) {
    const name = repository.toLowerCase();
    const installation = Object.hasOwn(credentials.installations, name) && credentials.installations[name];
    if (!installation) throw new Error('GitHub repository has no configured installation');
    const cached = tokens.get(name);
    if (cached?.expires > Date.now() + 60_000) return cached.token;
    if (pending.has(name)) return pending.get(name);

    const now = Math.floor(Date.now() / 1000);
    const payload = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iat: now - 60, exp: now + 540, iss: String(credentials.appId) })}`;
    const jwt = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url')}`;
    const load = request(`/app/installations/${installation}/access_tokens`, jwt, 'POST', {
      repositories: [repository.split('/')[1]], permissions: { issues: 'write' },
    }).then((value) => {
      tokens.set(name, { token: value.token, expires: Date.parse(value.expires_at) });
      return value.token;
    }).finally(() => pending.delete(name));
    pending.set(name, load);
    return load;
  }

  async function forProduct(item) {
    const { repository, label } = item.ticket;
    const path = `/repos/${repository.split('/').map(encodeURIComponent).join('/')}`;
    const token = await appToken(repository);
    const repo = await request(path, token);
    if (repo.private !== true || repo.full_name?.toLowerCase() !== repository.toLowerCase()) {
      throw new Error('Support repository must be private and match the configured name');
    }
    const issueValue = (issue) => ({
      number: issue.number, url: issue.html_url, title: issue.title, body: issue.body, state: issue.state,
      labels: issue.labels.map((item) => item.name),
    });
    async function get(number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new HttpError(400, 'invalid_issue_number');
      const issue = await request(`${path}/issues/${number}`, token);
      if (issue.pull_request || !issue.labels.some((item) => item.name === label)) {
        throw new HttpError(404, 'issue_not_found_for_product');
      }
      return issueValue(issue);
    }
    async function prepareCreate() {
      await request(`${path}/labels/${encodeURIComponent(label)}`, token);
      return async ({ title, body }) => issueValue(
        await request(`${path}/issues`, token, 'POST', { title, body, labels: [label] }),
      );
    }
    return {
      get,
      prepareCreate,
      async create(input) {
        return (await prepareCreate())(input);
      },
      async comment({ number, body }) {
        await get(number);
        const comment = await request(`${path}/issues/${number}/comments`, token, 'POST', { body });
        return { id: comment.id, url: comment.html_url };
      },
      async update({ number, title, body, state }) {
        const current = await get(number);
        if (body !== undefined) {
          const markers = (current.body ?? '').split(/\r?\n/).filter((line) => /^<!-- simplesupport:RE[0-9a-f]{32} -->$/i.test(line));
          if (markers.length) body = [body, ...markers].join('\n\n');
        }
        return issueValue(await request(`${path}/issues/${number}`, token, 'PATCH', { title, body, state }));
      },
      async find(marker, since) {
        const query = new URLSearchParams({ state: 'all', since, per_page: '100', sort: 'created', direction: 'desc' });
        for (let page = 1; ; page++) {
          query.set('page', String(page));
          const issues = await request(`${path}/issues?${query}`, token);
          const match = issues.find((issue) => !issue.pull_request && issue.body?.split(/\r?\n/).includes(marker));
          if (match) return issueValue(match);
          if (issues.length < 100) return null;
        }
      },
    };
  }

  return { forProduct };
}

export function githubTicketAdapter(github) {
  return {
    async find({ product, marker, since }) {
      return (await github.forProduct(product)).find(marker, since);
    },
    async prepare({ product }) {
      const issues = await github.forProduct(product);
      return issues.prepareCreate();
    },
  };
}
