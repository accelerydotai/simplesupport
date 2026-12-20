import { Firestore } from '@google-cloud/firestore';
import { Storage } from '@google-cloud/storage';
import tasks from '@google-cloud/tasks';
import { createAgent, agentHandler } from './agent.js';
import { registry, requireSetting, forwardingNumbers } from './config.js';
import { createGitHub, githubTicketAdapter } from './github.js';
import { createAuthorizedGitHub } from './github-authorization.js';
import { createIntake } from './intake.js';
import { twilioWebhookVerifier } from './twilio-webhooks.js';
import { mediaStorage, twilioRecordings } from './media.js';
import { openAI } from './openai.js';
import { createState } from './state.js';
import { internal } from './http.js';
import { createWorker } from './worker.js';

export { defineSupportAction } from './agent.js';

function internalAuth(env) {
  if (env.SUPPORT_INTERNAL_TOKEN) return env.SUPPORT_INTERNAL_TOKEN;
  if (env.K_SERVICE && env.SUPPORT_TRUST_CLOUD_RUN_IAM === 'true') return undefined;
  throw new Error('Internal routes require a bearer token or explicit Cloud Run IAM configuration');
}

function githubClient(products, env, options) {
  if (![...products.byId.values()].some((item) => item.ticket.type === 'github')) return undefined;
  if (options.github) return options.github;
  if (env.SUPPORT_GITHUB_AUTH_DATABASE) return createAuthorizedGitHub(env);
  return createGitHub(JSON.parse(requireSetting(env, 'SUPPORT_GITHUB_APP')));
}

export function createSupportAgent(config, options = {}) {
  const products = registry(config);
  const github = githubClient(products, options.env ?? process.env, options);
  return createAgent({ products, github, actions: config.actions });
}

function cloudQueue(env, projectId) {
  const queue = new tasks.CloudTasksClient();
  const parent = queue.queuePath(projectId, requireSetting(env, 'SUPPORT_REGION'), requireSetting(env, 'SUPPORT_QUEUE'));
  const audience = new URL(requireSetting(env, 'SUPPORT_WORKER_URL')).origin;
  const serviceAccountEmail = requireSetting(env, 'SUPPORT_TASK_CALLER');
  return async (id) => {
    try {
      await queue.createTask({
        parent, task: {
          name: `${parent}/tasks/recording-${id}`,
          dispatchDeadline: { seconds: 300 },
          httpRequest: {
            httpMethod: 'POST', url: `${audience}${internal}/download`,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ recordingId: id })),
            oidcToken: { audience, serviceAccountEmail },
          },
        },
      });
    } catch (error) {
      if (error.code !== 6) throw error; // ALREADY_EXISTS
    }
  };
}

export function createSupportHandler(config, options = {}) {
  const env = options.env ?? process.env;
  const role = options.role ?? env.SUPPORT_ROLE;
  if (role === 'agent') return agentHandler(createSupportAgent(config, options), internalAuth(env));
  if (role !== 'intake' && role !== 'worker') throw new Error('SUPPORT_ROLE must be intake, worker or agent');

  const products = registry(config);
  const projectId = requireSetting(env, 'SUPPORT_PROJECT');
  const state = options.state ?? createState(new Firestore({
    projectId, databaseId: requireSetting(env, 'SUPPORT_DATABASE'),
  }));

  if (role === 'intake') {
    if (!products.byNumber.size) throw new Error('Configure at least one support phone number');
    const ringTimeout = config.ringTimeout ?? 15;
    const maxCallSeconds = config.maxCallSeconds ?? 3600;
    if (!Number.isInteger(ringTimeout) || ringTimeout < 5 || ringTimeout > 30 ||
      !Number.isInteger(maxCallSeconds) || maxCallSeconds < 60 || maxCallSeconds > 3600) {
      throw new Error('Invalid ring timeout or call time limit');
    }
    return createIntake({
      state, products, numbers: forwardingNumbers(env, products), enqueue: options.enqueue ?? cloudQueue(env, projectId),
      publicBaseUrl: requireSetting(env, 'SUPPORT_PUBLIC_URL'),
      accountSid: requireSetting(env, 'SUPPORT_TWILIO_ACCOUNT'),
      verifyWebhook: twilioWebhookVerifier(env), ringTimeout, maxCallSeconds,
    });
  }

  const token = internalAuth(env);
  const github = githubClient(products, env, options);
  const adapters = { github: github && githubTicketAdapter(github), custom: config.ticketAdapter };
  for (const product of products.byId.values()) {
    const adapter = adapters[product.ticket.type];
    const create = product.ticket.type === 'github' ? adapter?.prepare : adapter?.create;
    if (typeof adapter?.find !== 'function' || typeof create !== 'function') {
      throw new Error('Every product requires a ticket adapter that can create and find tickets');
    }
  }
  const audioBucket = requireSetting(env, 'SUPPORT_AUDIO_BUCKET');
  const transcriptsBucket = requireSetting(env, 'SUPPORT_TRANSCRIPTS_BUCKET');
  const storage = new Storage({ projectId });
  return createWorker({
    state, products, token, audioBucket, adapters,
    storage: options.storage ?? mediaStorage(storage.bucket(audioBucket), storage.bucket(transcriptsBucket)),
    twilio: options.twilio ?? twilioRecordings({
      accountSid: requireSetting(env, 'SUPPORT_TWILIO_ACCOUNT'),
      ...JSON.parse(requireSetting(env, 'SUPPORT_TWILIO_MEDIA')),
    }),
    model: options.model ?? openAI({
      apiKey: requireSetting(env, 'SUPPORT_OPENAI_API_KEY'),
      transcriptionModel: config.transcriptionModel, summaryModel: config.summaryModel,
    }),
    split: options.split,
  });
}
