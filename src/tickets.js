import { z } from 'zod';
import { HttpError } from './http.js';

const gracePeriod = 5 * 60_000;
const result = z.object({
  url: z.url({ protocol: /^https$/ }), number: z.number().int().positive().optional(), id: z.number().int().positive().optional(),
});

function scrub(text, length) {
  return text.normalize('NFKC')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted email]')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[redacted link]')
    .replace(/\+?\d[\d ().-]{6,}\d/g, '[redacted number]')
    .replace(/[@\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, length);
}

function ticketText({ summary, link, email }, marker) {
  const field = (label, text) => label + '\n\n    ' + (scrub(text, 700) || 'None stated');
  const sections = [field('Reported issue', summary.issue), field('Requested outcome', summary.requestedOutcome)];
  if (email) sections.unshift('Email support');
  else sections.push(field('Operator commitments', summary.commitments));
  if (link) sections.push('[Call transcript](' + link + ') · Google Cloud access required');
  sections.push(marker);
  return { title: scrub(summary.title, 150) || 'Support case', body: sections.join('\n\n') };
}

// Persist intent before the write. A lost response must reconcile against the
// same destination and marker before a caller can authorize a second attempt.
export async function fileTicket({ product, adapter, requests, marker, current, save, describe, confirmNoIssue = false }) {
  if (current.ticket) return current.ticket;
  const { target, owner, ticketIntent } = current;
  const destination = JSON.stringify(product.ticket);
  if ((current.destination && current.destination !== destination) ||
    (ticketIntent && ticketIntent.destination !== destination)) throw new HttpError(409, 'ticket_destination_changed');
  if (target && owner) await requests.assertLinked(owner, target);
  async function finish(ticket) {
    const value = result.parse(ticket);
    if (owner && !target) await requests.link(owner, value);
    await save({ ticket: value, stage: target ? 'comment_posted' : 'ticket_created' });
    return value;
  }
  if (ticketIntent) {
    const found = await adapter.find({ product, target, marker, since: ticketIntent.since });
    if (found) return finish(found);
    if (!confirmNoIssue || Date.now() - Date.parse(ticketIntent.startedAt) < gracePeriod) {
      throw new HttpError(409, 'ticket_creation_unconfirmed');
    }
  }
  const ticket = ticketText(await describe(), marker);
  if (target && owner) await requests.assertLinked(owner, target);
  const create = product.ticket.type === 'github'
    ? await adapter.prepare({ product, target })
    : (input) => adapter.create({ product, ...input });
  const now = Date.now();
  await save({
    ticketIntent: {
      startedAt: new Date(now).toISOString(), destination,
      since: ticketIntent?.since ?? new Date(now - gracePeriod).toISOString(),
    },
  });
  return finish(await create({ marker, ...ticket }));
}
