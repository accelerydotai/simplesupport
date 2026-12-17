import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';

export function createState(db) {
  const calls = db.collection('supportCalls');
  const recordings = db.collection('supportRecordings');

  async function change(ref, callback) {
    return db.runTransaction(async (transaction) => {
      const previous = (await transaction.get(ref)).data();
      const { update, result } = callback(previous);
      if (update) transaction.set(ref, update, { merge: true });
      return result;
    });
  }

  return {
    async call(id) {
      return (await calls.doc(id).get()).data();
    },
    changeCall(id, callback) {
      return change(calls.doc(id), callback);
    },
    attachRecording(callId, id) {
      return db.runTransaction(async (transaction) => {
        const call = calls.doc(callId);
        const recording = recordings.doc(id);
        const [parent, existing] = await transaction.getAll(call, recording);
        const data = parent.data();
        if (data?.choice !== 'accepted' || (data.recordingId && data.recordingId !== id)) return false;
        if (existing.exists) return existing.data().callId === callId;
        transaction.update(call, { recordingId: id });
        transaction.create(recording, {
          callId, productId: data.productId, operatorAccepted: Boolean(data.operatorAccepted),
          stage: 'queued', createdAt: new Date().toISOString(),
        });
        return true;
      });
    },
    async withRecording(id, operation) {
      const ref = recordings.doc(id);
      const owner = randomUUID();
      const current = await change(ref, (data) => {
        if (!data) throw new HttpError(404, 'recording_not_found');
        if (data.lease?.until > Date.now()) throw new HttpError(503, 'recording_busy');
        // Longer than the managed service's maximum request duration.
        return { update: { lease: { owner, until: Date.now() + 31 * 60_000 } }, result: data };
      });
      const save = async (fields) => {
        await change(ref, (data) => {
          if (data?.lease?.owner !== owner || data.lease.until <= Date.now()) {
            throw new HttpError(503, 'recording_lease_lost');
          }
          return { update: fields };
        });
        Object.assign(current, fields);
      };
      try {
        const result = await operation(current, save);
        if (current.lastError) await save({ lastError: null });
        return result;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 503) {
          const code = error instanceof HttpError ? error.code : 'provider_or_processing_error';
          console.error(JSON.stringify({ severity: 'ERROR', event: 'support_recording_failed', id, stage: current.stage, code }));
          await save({ lastError: { code, time: new Date().toISOString() } });
        }
        throw error;
      } finally {
        await change(ref, (data) => {
          return data?.lease?.owner === owner ? { update: { lease: null } } : {};
        });
      }
    },
  };
}
