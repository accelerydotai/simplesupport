import { z } from 'zod';
import { recordingSid } from './config.js';
import { handler, HttpError, internal, readBody, reply, requireObject } from './http.js';
import { transcribeChannels } from './media.js';

const finalized = 'google.cloud.storage.object.v1.finalized';
const gracePeriod = 5 * 60_000;

function scrub(text, length) {
  return text.normalize('NFKC')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted email]')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[redacted link]')
    .replace(/\+?\d[\d ().-]{6,}\d/g, '[redacted number]')
    .replace(/[@\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, length);
}

function ticketText(summary, marker) {
  const field = (label, text) => `${label}\n\n    ${scrub(text, 700) || 'None stated'}`;
  return {
    title: scrub(summary.title, 150) || 'Phone support case',
    body: [
      field('Reported issue', summary.issue), field('Requested outcome', summary.requestedOutcome),
      field('Operator commitments', summary.commitments), marker,
    ].join('\n\n'),
  };
}

export function createWorker({ state, products, storage, twilio, model, adapters, audioBucket, token, split = transcribeChannels }) {
  async function download(id, current, save) {
    if (current.twilioDeleted) return { stage: current.stage };
    if (current.operatorAccepted && !current.audio) {
      const audio = await storage.storeAudio(id, twilio.download);
      await save({ audio, stage: 'audio_stored' });
    }
    await twilio.remove(id);
    await save({
      twilioDeleted: true, cleanupError: null,
      ...(!current.operatorAccepted ? { stage: 'discarded' } : {}),
    });
    return { stage: current.stage };
  }

  async function process(id, current, save, { generation, confirmNoIssue = false } = {}) {
    if (current.ticket || current.stage === 'discarded') return { stage: current.stage, ticket: current.ticket };
    if (!current.audio) throw new HttpError(503, 'audio_not_ready');
    if (generation && generation !== current.audio.generation) throw new HttpError(409, 'unexpected_audio_generation');
    const product = products.byId.get(current.productId);
    if (!product) throw new Error('Recorded product is missing from registry');
    const adapter = adapters[product.ticket.type];
    const destination = JSON.stringify(product.ticket);
    const marker = `<!-- simplesupport:${id} -->`;
    async function finish(ticket) {
      const value = z.object({ url: z.url({ protocol: /^https$/ }), number: z.number().int().positive().optional() }).parse(ticket);
      await save({ ticket: value, stage: 'ticket_created' });
      return { stage: current.stage, ticket: value };
    }
    if (current.ticketIntent) {
      if (current.ticketIntent.destination !== destination) throw new HttpError(409, 'ticket_destination_changed');
      const found = await adapter.find({ product, marker, since: current.ticketIntent.since });
      if (found) return finish(found);
      if (!confirmNoIssue || Date.now() - Date.parse(current.ticketIntent.startedAt) < gracePeriod) {
        throw new HttpError(409, 'ticket_creation_unconfirmed');
      }
    }
    let transcript = await storage.readTranscript(id);
    if (!transcript) {
      const wav = await storage.readAudio(id, current.audio);
      const channels = await split(wav, model.transcribe);
      transcript = await storage.storeTranscript(id, { recordingId: id, productId: product.id, channels });
    }
    if (current.stage !== 'transcript_saved') await save({ stage: 'transcript_saved' });
    const summary = await model.summarize(transcript);
    const ticket = ticketText(summary, marker);
    const create = product.ticket.type === 'github'
      ? await adapter.prepare({ product })
      : (input) => adapter.create({ product, ...input });
    const now = Date.now();
    await save({
      ticketIntent: {
        startedAt: new Date(now).toISOString(), destination,
        since: current.ticketIntent?.since ?? new Date(now - gracePeriod).toISOString(),
      },
    });
    return finish(await create({ marker, ...ticket }));
  }

  function validateId(id) {
    if (typeof id !== 'string' || !recordingSid.test(id)) throw new HttpError(400, 'invalid_recording_id');
  }

  async function cleanup(id, current, save) {
    try {
      return await download(id, current, save);
    } catch (error) {
      const code = current.audio || !current.operatorAccepted ? 'twilio_cleanup_failed' : 'audio_copy_failed';
      console.error(JSON.stringify({ severity: 'ERROR', event: 'support_cleanup_failed', id, code }));
      await save({ cleanupError: { code, time: new Date().toISOString() } });
      throw error;
    }
  }

  return handler({
    [`POST ${internal}/download`]: async (req, res) => {
      const { recordingId: id } = requireObject(await readBody(req, 'application/json'));
      validateId(id);
      await state.withRecording(id, (current, save) => cleanup(id, current, save));
      reply(res, 204);
    },
    [`POST ${internal}/audio-finalized`]: async (req, res) => {
      const event = requireObject(await readBody(req, 'application/json'));
      const name = typeof event.name === 'string' ? /^recordings\/(RE[0-9a-f]{32})\.wav$/i.exec(event.name) : null;
      if (req.headers['ce-type'] !== finalized || event.bucket !== audioBucket) {
        throw new HttpError(400, 'invalid_audio_event');
      }
      if (!name) return reply(res, 204);
      if (!/^\d+$/.test(event.generation)) throw new HttpError(400, 'invalid_audio_generation');
      try {
        await state.withRecording(name[1], (current, save) => process(name[1], current, save, { generation: String(event.generation) }));
      } catch (error) {
        // Eventarc needs a retry after an ambiguous write so it can reconcile the ticket.
        if (error instanceof HttpError && error.code === 'ticket_creation_unconfirmed') {
          throw new HttpError(503, error.code);
        }
        throw error;
      }
      reply(res, 204);
    },
    [`POST ${internal}/replay`]: async (req, res) => {
      const { recordingId: id, confirmNoIssue = false } = requireObject(await readBody(req, 'application/json'));
      validateId(id);
      if (typeof confirmNoIssue !== 'boolean') throw new HttpError(400, 'invalid_confirmation');
      const result = await state.withRecording(id, async (current, save) => {
        try {
          await cleanup(id, current, save);
        } catch (error) {
          if (!current.audio) throw error;
        }
        const result = await process(id, current, save, { confirmNoIssue });
        return { ...result, twilioCleanupPending: !current.twilioDeleted };
      });
      reply(res, 200, result);
    },
  }, token);
}
