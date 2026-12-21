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
import { workerClient } from './worker-client.js';
import { createVoiceSupport, hasDirectory } from './voice.js';
import { mailboxFor } from './email.js';
import { resendSender } from './resend.js';
import { sendgridSender, sendgridWebhook } from './sendgrid.js';
import { emailResponder, mailWorkerRoutes } from './mail.js';
import { resendReceiver, resendWebhook } from './resend-inbound.js';
import { keyFor } from './requests.js';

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

function supportState(env, options) {
  return options.state ?? createState(new Firestore({
    projectId: requireSetting(env, 'SUPPORT_PROJECT'), databaseId: requireSetting(env, 'SUPPORT_DATABASE'),
  }));
}

function mailProvider(env) {
  const provider = env.SUPPORT_MAIL_PROVIDER ?? 'resend';
  if (provider !== 'resend' && provider !== 'sendgrid') throw new Error('Invalid SUPPORT_MAIL_PROVIDER');
  return provider;
}

function mailSender(env, options) {
  if (options.sendMail) return options.sendMail;
  return mailProvider(env) === 'sendgrid'
    ? sendgridSender(env, options.sendgridFetch) : resendSender(env);
}

export function createSupportAgent(config, options = {}) {
  const products = registry(config);
  const env = options.env ?? process.env;
  const github = githubClient(products, env, options);
  const enabled = (name) => !config.actions?.some((action) => action.name === name) &&
    [...products.byId.values()].some((item) => item.actions.includes(name));
  const state = ['set_support_contact', 'link_issue', 'reply_by_email'].some(enabled) ? supportState(env, options) : undefined;
  const replyByEmail = enabled('reply_by_email') && emailResponder({
    products, state, sendMail: mailSender(env, options), recipient: mailboxFor(env),
  });
  return createAgent({ products, github, actions: config.actions, state, replyByEmail });
}

function cloudQueue(env, projectId, { setting, name, route, field }) {
  const queue = new tasks.CloudTasksClient();
  const parent = queue.queuePath(projectId, requireSetting(env, 'SUPPORT_REGION'), requireSetting(env, setting));
  const audience = new URL(requireSetting(env, 'SUPPORT_WORKER_URL')).origin;
  const serviceAccountEmail = requireSetting(env, 'SUPPORT_TASK_CALLER');
  return async (id, input = { [field]: id }) => {
    try {
      await queue.createTask({
        parent, task: {
          name: `${parent}/tasks/${name}-${id}`,
          dispatchDeadline: { seconds: 300 },
          httpRequest: {
            httpMethod: 'POST', url: `${audience}${internal}/${route}`,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify(input)),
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
  const state = supportState(env, options);
  const verifyCallers = [...products.byId.values()].some((item) => hasDirectory(item, config));
  const provider = mailProvider(env);
  const useResend = env.SUPPORT_RESEND_RECEIVING === 'true';
  const useSendGrid = env.SUPPORT_SENDGRID_RECEIVING === 'true';
  if ((useResend && provider !== 'resend') || (useSendGrid && provider !== 'sendgrid') ||
    (useResend || useSendGrid) !== Boolean(products.mailProducts.size)) {
    throw new Error('Enable receiving for the selected email provider and configure mailProductIds together');
  }

  if (role === 'intake') {
    if (!products.byNumber.size && !products.mailProducts.size) throw new Error('Configure at least one support phone number');
    const ringTimeout = config.ringTimeout ?? 15;
    const maxCallSeconds = config.maxCallSeconds ?? 3600;
    if (!Number.isInteger(ringTimeout) || ringTimeout < 5 || ringTimeout > 30 ||
      !Number.isInteger(maxCallSeconds) || maxCallSeconds < 60 || maxCallSeconds > 3600) {
      throw new Error('Invalid ring timeout or call time limit');
    }
    const needsWorker = verifyCallers || products.mailProducts.size || [...products.byId.values()].some((item) => item.voice.mode === 'ai');
    let emailRoutes;
    if (useResend) {
      emailRoutes = resendWebhook(env, options.enqueueMail ?? cloudQueue(env, projectId, {
        setting: 'SUPPORT_MAIL_QUEUE', name: 'resend', route: 'resend', field: 'emailId',
      }));
    }
    if (useSendGrid) {
      const enqueue = options.enqueueMail ?? cloudQueue(env, projectId, {
        setting: 'SUPPORT_MAIL_QUEUE', name: 'sendgrid', route: 'sendgrid',
      });
      emailRoutes = sendgridWebhook(env, (mail) => enqueue(keyFor(mail.to, mail.from, mail.messageId), mail));
    }
    return createIntake({
      config, state, products, worker: needsWorker ? workerClient(env) : undefined,
      emailRoutes, numbers: forwardingNumbers(env, products),
      enqueue: options.enqueue ?? cloudQueue(env, projectId, {
        setting: 'SUPPORT_QUEUE', name: 'recording', route: 'download', field: 'recordingId',
      }),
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
  const model = options.model ?? openAI({
    apiKey: requireSetting(env, 'SUPPORT_OPENAI_API_KEY'),
    transcriptionModel: config.transcriptionModel, summaryModel: config.summaryModel, voiceModel: config.voiceModel,
  });
  const sendMail = verifyCallers || products.mailProducts.size ? mailSender(env, options) : undefined;
  const voice = createVoiceSupport({ config, state, products, github, sendMail, model });
  const mailRoutes = products.mailProducts.size ? mailWorkerRoutes({
    state, products, config, sendMail, model, adapter: adapters.github, publicBaseUrl: requireSetting(env, 'SUPPORT_PUBLIC_URL'),
    recipient: mailboxFor(env),
    resend: useResend ? resendReceiver(env, options.resendFetch) : undefined,
  }) : undefined;
  return createWorker({
    state, products, token, audioBucket, transcriptsBucket, adapters, voice, model, mailRoutes,
    storage: options.storage ?? mediaStorage(storage.bucket(audioBucket), storage.bucket(transcriptsBucket)),
    twilio: options.twilio ?? twilioRecordings({
      accountSid: requireSetting(env, 'SUPPORT_TWILIO_ACCOUNT'),
      ...JSON.parse(requireSetting(env, 'SUPPORT_TWILIO_MEDIA')),
    }),
    split: options.split,
  });
}
