import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import { createRequests } from './requests.js';

export function createState(db) {
  const calls = db.collection('supportCalls');
  const sessions = db.collection('supportVoiceSessions');
  const recordings = db.collection('supportRecordings');
  const mail = db.collection('supportMail');

  async function change(ref, callback) {
    return db.runTransaction(async (transaction) => {
      const previous = (await transaction.get(ref)).data();
      const { update, result } = await callback(previous, transaction);
      if (update) transaction.set(ref, update, { merge: true });
      return result;
    });
  }

  // Keep transient dialogue, challenge data and caller fingerprints out of
  // durable consent records. A dropped call may never send a final callback.
  function accessCall(id, callback) {
    const call = calls.doc(id);
    const session = sessions.doc(id);
    return db.runTransaction(async (tx) => {
      const [record, active] = await tx.getAll(call, session);
      const previous = record.exists ? { ...record.data(), ...active.data() } : undefined;
      if (!callback) return previous;
      const { update, result } = await callback(previous, tx);
      if (!update) return result;
      const audit = { ...update };
      const transient = {};
      for (const key of ['callerKey', 'history', 'issueTitle', 'challenge', 'choices']) {
        if (!Object.hasOwn(audit, key)) continue;
        transient[key] = audit[key];
        delete audit[key];
      }
      tx.set(call, audit, { merge: true });
      if (['end', 'dial'].includes(update.voiceStep) || (update.choice && update.choice !== 'accepted')) {
        tx.delete(session);
      } else if (Object.keys(transient).length) {
        tx.set(session, { ...transient, purgeAt: new Date(Date.now() + 2 * 3600_000) }, { merge: true });
      }
      return result;
    });
  }

  async function withLease(ref, kind, operation, initial) {
    const owner = randomUUID();
    const current = await change(ref, (data) => {
      if (!data && !initial) throw new HttpError(404, `${kind}_not_found`);
      if (data?.lease?.until > Date.now()) throw new HttpError(503, `${kind}_busy`);
      // Longer than the managed service's maximum request duration.
      const lease = { owner, until: Date.now() + 31 * 60_000 };
      return { update: { ...(!data && initial), lease }, result: data ?? initial };
    });
    const save = async (fields) => {
      await change(ref, (data) => {
        if (data?.lease?.owner !== owner || data.lease.until <= Date.now()) {
          throw new HttpError(503, `${kind}_lease_lost`);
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
        console.error(JSON.stringify({ severity: 'ERROR', event: `support_${kind}_failed`, id: ref.id, stage: current.stage, code }));
        await save({ lastError: { code, time: new Date().toISOString() } });
      }
      throw error;
    } finally {
      await change(ref, (data) => data?.lease?.owner === owner ? { update: { lease: null } } : {});
    }
  }

  return {
    requests: createRequests(db),
    call: (id) => accessCall(id),
    changeCall: accessCall,
    attachRecording(callId, id) {
      return db.runTransaction(async (transaction) => {
        const call = calls.doc(callId);
        const recording = recordings.doc(id);
        const [parent, existing] = await transaction.getAll(call, recording);
        const data = parent.data();
        if (data?.choice !== 'accepted' || (data.recordingId && data.recordingId !== id)) return false;
        if (data.voiceStep && data.voiceStep !== 'dial' && !data.automated) return false;
        if (existing.exists) return existing.data().callId === callId;
        transaction.update(call, { recordingId: id });
        transaction.delete(sessions.doc(callId));
        transaction.create(recording, {
          callId, productId: data.productId, operatorAccepted: Boolean(data.operatorAccepted),
          automated: Boolean(data.automated), owner: data.owner ?? null, target: data.target ?? null,
          destination: data.destination ?? null,
          stage: 'queued', createdAt: new Date().toISOString(),
        });
        return true;
      });
    },
    withRecording(id, operation) {
      return withLease(recordings.doc(id), 'recording', operation);
    },
    withMail(id, initial, operation) {
      return withLease(mail.doc(id), 'mail', operation, initial);
    },
    async mail(id) {
      return (await mail.doc(id).get()).data();
    },
    changeMail(id, callback) {
      return change(mail.doc(id), callback);
    },
  };
}
