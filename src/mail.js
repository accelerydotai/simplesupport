import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError, internal, readBody, reply } from './http.js';
import { incoming } from './email.js';
import { keyFor, productKey } from './requests.js';
import { fileTicket } from './tickets.js';

const linkLifetime = 48 * 60 * 60_000;
const idFor = (recipient, sender, messageId) => 'message-' + keyFor(recipient, sender, messageId);
const threadKey = (id) => 'thread-' + id;
const outgoingId = (mailbox) => '<' + randomUUID() + '@' + mailbox.split('@')[1] + '>';
const replySubject = (subject) => /^re:/i.test(subject) ? subject : 'Re: ' + (subject || 'Support request');
const link = z.strictObject({ threadId: z.uuid(), token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) });
const submission = link.extend({
  productId: z.string().min(1).max(63), subject: z.string().trim().min(1).max(150),
  details: z.string().trim().min(1).max(8000), outcome: z.string().trim().max(1000).default(''),
});

function validate(schema, input) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'invalid_support_request');
  return parsed.data;
}

async function rememberReference(state, recipient, sender, messageId, threadId) {
  await state.changeMail(idFor(recipient, sender, messageId), (previous) => {
    if (previous && previous.threadId !== threadId) throw new HttpError(409, 'message_already_bound');
    return { update: { threadId, done: true } };
  });
}

// Resend chooses a Message-ID after accepting the send. Only consult the
// provider if the reply has no known reference. Never search a mailbox or
// take a provider ID from the incoming message.
const pendingKey = (recipient, customer) => 'outgoing-' + keyFor(recipient, customer);

async function rememberSend(state, recipient, customer, threadId, receipt) {
  if (!receipt?.resendId) return;
  const entry = { id: receipt.resendId, threadId };
  await state.changeMail(pendingKey(recipient, customer), (current) => ({
    update: { pending: [entry, ...(current?.pending ?? [])].slice(0, 5) },
  }));
}

async function findThread(state, mail, resend) {
  const { to, from, references } = mail;
  for (const reference of references) {
    const known = await state.mail(idFor(to, from, reference));
    if (known?.threadId) return known.threadId;
  }
  if (!resend || !references.length) return;
  const key = pendingKey(to, from);
  const { pending = [] } = await state.mail(key) ?? {};
  for (const { id, threadId } of pending) {
    const actual = await resend.sentMessageId(id, from);
    if (actual) await rememberReference(state, to, from, actual, threadId);
    await state.changeMail(key, (current) => ({
      update: { pending: current.pending.filter((item) => item.id !== id) },
    }));
    if (actual && references.includes(actual)) return threadId;
  }
}

function checkLink(thread, { threadId, token }, recipient) {
  if (thread?.recipient !== recipient || thread.expiresAt <= Date.now() || thread.linkHash !== keyFor(threadId, token)) {
    throw new HttpError(410, 'invalid_or_expired_link');
  }
}

// Retry explicit provider rejections. A lost acknowledgement can mean the mail was sent.
function safeToRetry(error) {
  return error.responseCode >= 400 && error.responseCode < 600;
}

export function mailWorkerRoutes({ state, products, config, sendMail, model, adapter, publicBaseUrl, recipient, resend }) {
  const publicUrl = new URL(publicBaseUrl);
  if (publicUrl.protocol !== 'https:' || publicUrl.href !== publicUrl.origin + '/') throw new Error('Invalid public URL');
  const { mailProducts } = products;
  const { requests } = state;

  async function invite(threadId, thread, save, mail) {
    if (thread.expiresAt > Date.now()) return;
    const allowed = await state.changeMail('limits-' + keyFor(mail.from.toLowerCase()), (current) => {
      const times = (current?.times ?? []).filter((time) => time > Date.now() - 3600_000);
      if (times.length >= 5) return { result: false };
      return { update: { times: [...times, Date.now()] }, result: true };
    });
    if (!allowed) throw new HttpError(429, 'mail_invitation_limit');
    const token = randomBytes(32).toString('base64url');
    const url = publicUrl.origin + '/support/request#' + threadId + '.' + token;
    const messageId = outgoingId(recipient);
    // Never persist the bearer token. A fetch of the page alone has no side effects.
    await save({
      linkHash: keyFor(threadId, token), expiresAt: Date.now() + linkLifetime,
      invitationId: messageId, stage: 'inviting',
    });
    await rememberReference(state, recipient, mail.from, messageId, threadId);
    let receipt;
    try {
      receipt = await sendMail({
        to: mail.from, subject: replySubject(mail.subject), messageId, inReplyTo: mail.messageId,
        text: 'Thanks for contacting support. Choose your product and tell us what happened using this private link:\n\n' +
          url + '\n\nThe link expires in 48 hours. Please keep it private. We open your request when you submit the form. ' +
          'After submitting, reply to this email to add details. For a new request, start a new email.',
      });
    } catch (error) {
      if (safeToRetry(error)) await save({ stage: 'received', expiresAt: 0, linkHash: null });
      throw error;
    }
    await rememberSend(state, recipient, mail.from, threadId, receipt);
    await save({ stage: 'invited' });
  }

  async function receive(input) {
    const mail = validate(incoming, input);
    if (mail.to !== recipient || mail.from.toLowerCase() === recipient) throw new HttpError(400, 'wrong_support_mailbox');
    const id = idFor(recipient, mail.from, mail.messageId);
    return state.withMail(id, { stage: 'received' }, async (current, save) => {
      if (current.done) return { accepted: true };
      const threadId = current.threadId ?? await findThread(state, mail, resend) ?? randomUUID();
      if (!current.threadId) await save({ threadId });
      const initial = { recipient, from: mail.from, root: mail.messageId, subject: mail.subject, stage: 'received' };
      await state.withMail(threadKey(threadId), initial, async (thread, saveThread) => {
        if (thread.from !== mail.from || thread.recipient !== recipient) throw new HttpError(403, 'thread_sender_mismatch');
        if (thread.ticketIntent && !thread.ticket) await createOrRecover(threadId, thread, saveThread);
        if (!thread.ticket) {
          if (thread.stage === 'inviting' && thread.expiresAt > Date.now()) {
            throw new HttpError(409, 'mail_delivery_unconfirmed');
          }
          await invite(threadId, thread, saveThread, mail);
          return;
        }
        const product = mailProducts.get(thread.productId);
        if (!product || thread.destination !== JSON.stringify(product.ticket)) {
          throw new HttpError(409, 'ticket_destination_changed');
        }
        if (!mail.text.trim()) return;
        const target = { number: thread.ticket.number, issueId: thread.ticket.id };
        if (!current.target) await save({ target, productId: product.id, destination: thread.destination });
        await fileTicket({
          product, requests, adapter, current, save, marker: `<!-- simplesupport:mail-${keyFor(id)} -->`,
          describe: async () => {
            const details = mail.text.replace(/https:\/\/\S+\/support\/request#\S+/gi, '[private support link]');
            return { email: true, summary: await model.summarize({ email: { details } }) };
          },
        });
        await saveThread({ lastMessageId: mail.messageId });
      });
      await save({ done: true });
      return { accepted: true };
    });
  }

  async function createOrRecover(threadId, current, save, fields) {
    const product = mailProducts.get(current.productId);
    if (!product) throw new HttpError(409, 'ticket_destination_changed');
    return fileTicket({
      product, adapter, requests, current, marker: `<!-- simplesupport:mail-${keyFor(threadId)} -->`,
      async save(update) {
        if (update.ticket) {
          const { id } = update.ticket;
          if (!Number.isSafeInteger(id)) throw new Error('Missing GitHub issue ID');
          await state.changeMail('issue-' + id, (previous) => {
            if (previous && previous.threadId !== threadId) throw new HttpError(409, 'issue_already_bound');
            return { update: { threadId } };
          });
        }
        await save(update);
      },
      async describe() {
        if (!fields) throw new HttpError(409, 'ticket_creation_unconfirmed');
        return { email: true, summary: await model.summarize({ email: fields }) };
      },
    });
  }

  async function form(input) {
    const request = validate(link, input);
    const thread = await state.mail(threadKey(request.threadId));
    checkLink(thread, request, recipient);
    if (thread.ticket) return { submitted: true };
    if (thread.ticketIntent) {
      await state.withMail(threadKey(request.threadId), null, async (current, save) => {
        checkLink(current, request, recipient);
        await createOrRecover(request.threadId, current, save);
      });
      return { submitted: true };
    }
    return { products: [...mailProducts.values()].map(({ id, name }) => ({ id, name })) };
  }

  async function submit(input) {
    const request = validate(submission, input);
    const { threadId, productId, subject, details, outcome } = request;
    const product = mailProducts.get(productId);
    if (!product) throw new HttpError(400, 'invalid_product');
    const id = threadKey(threadId);
    checkLink(await state.mail(id), request, recipient);
    return state.withMail(id, null, async (current, save) => {
      checkLink(current, request, recipient);
      if (current.ticket) return { submitted: true };
      const digest = keyFor(productId, subject, details, outcome);
      if (current.ticketIntent && current.digest !== digest) throw new HttpError(409, 'request_already_submitted');
      if (!current.ticketIntent) {
        const owner = await requests.ownerByEmail(product, current.from, config.lookupSupportUserByEmail);
        await save({ digest, owner, productId, destination: JSON.stringify(product.ticket) });
      }
      await createOrRecover(threadId, current, save, { subject, details, outcome });
      return { submitted: true };
    });
  }

  async function processResend(input) {
    const mail = await resend.received(input);
    return mail ? receive(mail) : { accepted: false };
  }

  const provider = resend ? { resend: processResend } : { sendgrid: receive };
  return Object.fromEntries(Object.entries({ ...provider, form, submit }).map(([name, action]) => [
    `POST ${internal}/${name}`, async (req, res) => {
      const limit = name === 'sendgrid' ? 128 * 1024 : undefined;
      reply(res, 200, await action(await readBody(req, 'application/json', limit)));
    },
  ]));
}

export function emailResponder({ state, sendMail, products, recipient }) {
  return async (product, issues, { number, body, requestId }) => {
    if (!products.mailProducts.has(product.id)) throw new HttpError(404, 'email_not_enabled');
    const issue = await issues.get(number);
    const binding = await state.mail('issue-' + issue.id);
    const thread = binding && await state.mail(threadKey(binding.threadId));
    if (thread?.recipient !== recipient || thread.productId !== product.id || thread.destination !== JSON.stringify(product.ticket) ||
      thread.ticket?.number !== number || thread.ticket.id !== issue.id) throw new HttpError(404, 'thread_not_found');
    if (issue.state !== 'open') throw new HttpError(409, 'support_issue_unavailable');
    const id = 'reply-' + keyFor(productKey(product), requestId);
    const digest = keyFor(issue.id, body);
    const messageId = outgoingId(recipient);
    const send = await state.changeMail(id, (current) => {
      if (current?.digest === digest && current.sent) return { result: false };
      if (current && (current.digest !== digest || !current.retry)) throw new HttpError(409, 'mail_delivery_unconfirmed');
      return { update: { messageId, digest, retry: false }, result: true };
    });
    if (send) {
      await rememberReference(state, recipient, thread.from, messageId, binding.threadId);
      let receipt;
      try {
        receipt = await sendMail({
          to: thread.from, subject: replySubject(thread.subject), messageId,
          inReplyTo: thread.lastMessageId ?? thread.root, text: body,
        });
      } catch (error) {
        if (safeToRetry(error)) await state.changeMail(id, () => ({ update: { retry: true } }));
        throw error;
      }
      await rememberSend(state, recipient, thread.from, binding.threadId, receipt);
      await state.changeMail(id, () => ({ update: { sent: true } }));
    }
    return { sent: true };
  };
}
