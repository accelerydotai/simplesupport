import { createPrivateKey, sign } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from './http.js';

const endpoint = 'https://api.github.com';
const appCredentials = z.object({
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

export function githubRequester(fetcher = fetch) {
  return async (path, token, method = 'GET', body) => {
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
  };
}

export function githubRepoPath(repository) {
  return `/repos/${repository.split('/').map(encodeURIComponent).join('/')}`;
}

export function createGitHub(rawCredentials, fetcher = fetch) {
  const { appId, privateKey, installations } = appCredentials.parse(rawCredentials);
  const key = createPrivateKey(privateKey);
  const request = githubRequester(fetcher);
  const tokens = new Map();
  const pending = new Map();
  const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return createGitHubClient((repository) => {
    const name = repository.toLowerCase();
    const installation = Object.hasOwn(installations, name) && installations[name];
    if (!installation) throw new Error('GitHub repository has no configured installation');
    const cached = tokens.get(name);
    if (cached?.expires > Date.now() + 60_000) return cached;
    if (pending.has(name)) return pending.get(name);

    const now = Math.floor(Date.now() / 1000);
    const payload = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
    const jwt = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url')}`;
    const load = request(`/app/installations/${installation}/access_tokens`, jwt, 'POST', {
      repositories: [repository.split('/')[1]], permissions: { issues: 'write' },
    }).then((value) => {
      const credentials = { token: value.token, expires: Date.parse(value.expires_at) };
      tokens.set(name, credentials);
      return credentials;
    }).finally(() => pending.delete(name));
    pending.set(name, load);
    return load;
  }, request);
}

export function createGitHubClient(getCredentials, request = githubRequester()) {
  async function forProduct(item) {
    const { repository, label } = item.ticket;
    const labels = [...new Set([label, ...item.ticket.additionalLabels ?? []])];
    const path = githubRepoPath(repository);
    const { token, repositoryId } = await getCredentials(repository);
    const repo = await request(path, token);
    if (repo.private !== true || repo.full_name?.toLowerCase() !== repository.toLowerCase() ||
      (repositoryId !== undefined && repo.id !== repositoryId)) {
      throw new Error('Support repository must be private and match the configured name');
    }
    const issueValue = (issue) => ({
      id: issue.id, number: issue.number, url: issue.html_url, title: issue.title, body: issue.body, state: issue.state,
      labels: issue.labels.map((item) => item.name),
    });
    const belongs = (issue) => !issue.pull_request && labels.every((required) => issue.labels.some((item) => item.name === required));
    async function get(number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new HttpError(400, 'invalid_issue_number');
      const issue = await request(`${path}/issues/${number}`, token);
      if (!belongs(issue) || issue.number !== number) throw new HttpError(404, 'issue_not_found_for_product');
      return issueValue(issue);
    }
    async function comments(number, page) {
      const result = await request(`${path}/issues/${number}/comments?per_page=100&page=${page}`, token);
      return result.map((comment) => ({
        id: comment.id, url: comment.html_url, body: comment.body,
        author: comment.user?.login, createdAt: comment.created_at,
      }));
    }
    async function prepareComment({ number, issueId }) {
      const issue = await get(number);
      if (!Number.isSafeInteger(issueId) || issue.id !== issueId || issue.state !== 'open') {
        throw new HttpError(409, 'support_issue_unavailable');
      }
      return async ({ body }) => {
        const comment = await request(`${path}/issues/${number}/comments`, token, 'POST', { body });
        return { id: issue.id, number, url: comment.html_url };
      };
    }
    async function prepareCreate() {
      await Promise.all(labels.map((item) => request(`${path}/labels/${encodeURIComponent(item)}`, token)));
      return async ({ title, body }) => issueValue(
        await request(`${path}/issues`, token, 'POST', { title, body, labels }),
      );
    }
    return {
      get,
      prepareCreate,
      prepareComment,
      async listComments({ number, page = 1 }) {
        await get(number);
        return comments(number, page);
      },
      async findComment({ number, issueId }, marker) {
        const issue = await get(number);
        if (issue.id !== issueId) throw new HttpError(409, 'support_issue_unavailable');
        for (let page = 1; ; page++) {
          const results = await comments(number, page);
          const match = results.find((item) => item.body?.split(/\r?\n/).includes(marker));
          if (match) return { id: issue.id, number, url: match.url };
          if (results.length < 100) return null;
        }
      },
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
          const markers = (current.body ?? '').split(/\r?\n/).filter((line) => /^<!-- simplesupport:(RE[0-9a-f]{32}|mail-[0-9a-f]{64}) -->$/i.test(line));
          if (markers.length) body = [body, ...markers].join('\n\n');
        }
        return issueValue(await request(`${path}/issues/${number}`, token, 'PATCH', { title, body, state }));
      },
      async find(marker, since) {
        const query = new URLSearchParams({ state: 'all', since, per_page: '100', sort: 'created', direction: 'desc' });
        for (let page = 1; ; page++) {
          query.set('page', String(page));
          const issues = await request(`${path}/issues?${query}`, token);
          const match = issues.find((issue) => belongs(issue) && issue.body?.split(/\r?\n/).includes(marker));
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
    async find({ product, marker, since, target }) {
      const issues = await github.forProduct(product);
      return target ? issues.findComment(target, marker) : issues.find(marker, since);
    },
    async prepare({ product, target }) {
      const issues = await github.forProduct(product);
      return target ? issues.prepareComment(target) : issues.prepareCreate();
    },
  };
}
