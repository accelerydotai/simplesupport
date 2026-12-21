import { z } from 'zod';
import { GitHubError } from './github.js';
import { handler, HttpError, internal, readBody, reply, requireObject } from './http.js';
import { contact, ownerFor, userId } from './requests.js';

export function defineSupportAction(action) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(action.name) || !action.description ||
    typeof action.run !== 'function' || typeof action.input?.safeParseAsync !== 'function') {
    throw new Error('An action requires a name, description, Zod input schema and run function');
  }
  return Object.freeze({ ...action, inputSchema: z.toJSONSchema(action.input, { io: 'input' }) });
}

const number = z.number().int().positive();
const title = z.string().trim().min(1).max(200);
const body = z.string().trim().max(30_000);

const defaults = [
  defineSupportAction({
    name: 'get_issue', description: 'Read an issue labeled for this product.',
    input: z.strictObject({ number }),
    run: ({ number }, { issues }) => issues.get(number),
  }),
  defineSupportAction({
    name: 'list_issue_comments', description: 'Read up to 100 comments on a product issue.',
    input: z.strictObject({ number, page: z.number().int().positive().optional() }),
    run: (input, { issues }) => issues.listComments(input),
  }),
  defineSupportAction({
    name: 'create_issue', description: 'Create an issue with the configured product label.',
    input: z.strictObject({ title, body }),
    run: (input, { issues }) => issues.create(input),
  }),
  defineSupportAction({
    name: 'comment_on_issue', description: 'Add a comment to a product issue.',
    input: z.strictObject({ number, body: body.min(1) }),
    run: (input, { issues }) => issues.comment(input),
  }),
  defineSupportAction({
    name: 'update_issue', description: 'Edit, open or close a product issue.',
    input: z.strictObject({ number, title: title.optional(), body: body.optional(), state: z.enum(['open', 'closed']).optional() }),
    run: (input, { issues }) => {
      if (Object.keys(input).length === 1) throw new HttpError(400, 'missing_issue_changes');
      return issues.update(input);
    },
  }),
];

export function createAgent({ products, actions = [], github, state, replyByEmail }) {
  const available = new Map(defaults.map((action) => [action.name, action]));
  const directory = defineSupportAction({
    name: 'set_support_contact', description: 'Register an account phone and its app-verified email, or pass null to revoke.',
    input: z.strictObject({ userId, contact: contact.nullable() }),
    run: (input, { product }) => state.requests.setContact(products.byId.get(product.id), input),
  });
  for (const action of [directory, defineSupportAction({
    name: 'link_issue', description: 'Associate an existing product issue with an application account.',
    input: z.strictObject({ userId, number }),
    run: async (input, { product, issues }) => {
      const issue = await issues.get(input.number);
      return state.requests.link(ownerFor(products.byId.get(product.id), input.userId), issue);
    },
  }), defineSupportAction({
    name: 'reply_by_email', description: 'Send an explicit reply to the sender of a product email thread.',
    input: z.strictObject({ number, body: body.min(1), requestId: z.uuid() }),
    run: (input, { product, issues }) => replyByEmail(products.byId.get(product.id), issues, input),
  })]) available.set(action.name, action);
  const customNames = new Set();
  for (const definition of actions) {
    const action = defineSupportAction(definition);
    if (customNames.has(action.name)) throw new Error(`Duplicate support action ${action.name}`);
    customNames.add(action.name);
    available.set(action.name, action);
  }

  const enabled = new Map();
  for (const product of products.byId.values()) {
    enabled.set(product.id, new Map([...new Set(product.actions)].map((name) => {
      const action = available.get(name);
      if (!action || (product.ticket.type !== 'github' && !customNames.has(name))) {
        throw new Error(`Invalid action ${name} for product ${product.id}`);
      }
      return [name, action];
    })));
  }

  const forProduct = (id) => {
    if (!enabled.has(id)) throw new HttpError(404, 'product_not_found');
    return enabled.get(id);
  };
  return Object.freeze({
    capabilities(productId) {
      return [...forProduct(productId).values()].map(({ name, description, inputSchema }) => ({
        name, description, inputSchema: structuredClone(inputSchema),
      }));
    },
    async run(productId, name, input) {
      const action = forProduct(productId).get(name);
      if (!action) throw new HttpError(404, 'action_not_enabled');
      const validated = await action.input.safeParseAsync(input);
      if (!validated.success) throw new HttpError(400, 'invalid_action_input');
      const item = products.byId.get(productId);
      const context = { product: Object.freeze({ id: item.id, name: item.name }) };
      try {
        if (item.ticket.type === 'github' && action !== directory) {
          const { get, create, comment, update, listComments } = await github.forProduct(item);
          context.issues = Object.freeze({ get, create, comment, update, listComments });
        }
        return await action.run(validated.data, Object.freeze(context));
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) throw new HttpError(404, 'github_resource_not_found');
        if (error instanceof GitHubError && error.status === 422) throw new HttpError(422, 'github_rejected_action');
        throw error;
      }
    },
  });
}

export function agentHandler(agent, token) {
  return handler({
    [`GET ${internal}/capabilities`]: async (_req, res, url) => {
      reply(res, 200, { capabilities: agent.capabilities(url.searchParams.get('productId')) });
    },
    [`POST ${internal}/actions`]: async (req, res) => {
      const body = requireObject(await readBody(req, 'application/json'));
      reply(res, 200, { result: await agent.run(body.productId, body.action, body.input) });
    },
  }, token);
}
