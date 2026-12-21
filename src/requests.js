import { createHash } from 'node:crypto';
import { FieldPath } from '@google-cloud/firestore';
import { z } from 'zod';
import { HttpError } from './http.js';
import { phone } from './config.js';

export const userId = z.string().trim().min(1).max(256);
export const contact = z.strictObject({ phone: z.string().regex(phone), verifiedEmail: z.email().max(254) });
const account = z.object({ userId, verifiedEmail: contact.shape.verifiedEmail });
const pageSize = 6;

export function keyFor(...fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function productKey(product) {
  return keyFor(product.id, product.ticket.repository.toLowerCase(), product.ticket.label,
    [...new Set(product.ticket.additionalLabels)].sort());
}

export function ownerFor(product, id) {
  return keyFor(productKey(product), userId.parse(id));
}

export function createRequests(db) {
  const contacts = db.collection('supportContacts');
  const phones = db.collection('supportPhones');
  const links = db.collection('supportIssues');
  const limits = db.collection('supportCodeLimits');

  async function setContact(product, { userId, contact }) {
    const owner = ownerFor(product, userId);
    const ref = contacts.doc(owner);
    const phoneKey = contact && keyFor(productKey(product), contact.phone);
    return db.runTransaction(async (tx) => {
      const previous = (await tx.get(ref)).data();
      if (phoneKey) {
        const assigned = (await tx.get(phones.doc(phoneKey))).data();
        if (assigned && assigned.owner !== owner) throw new HttpError(409, 'support_phone_already_registered');
      }
      if (previous && previous.phoneKey !== phoneKey) tx.delete(phones.doc(previous.phoneKey));
      if (contact) {
        tx.set(ref, { phoneKey });
        const emailKey = keyFor(productKey(product), contact.verifiedEmail);
        tx.set(phones.doc(phoneKey), { owner, verifiedEmail: contact.verifiedEmail, emailKey });
      } else {
        tx.delete(ref);
      }
      return { registered: Boolean(contact) };
    });
  }

  // Only the holder of the emailed form link can reach this lookup. A mailbox
  // shared by multiple accounts needs an explicit link_issue by a trusted app.
  async function ownerByEmail(product, verifiedEmail, hook) {
    if (hook) {
      const result = await hook({ productId: product.id, verifiedEmail });
      if (!result) return null;
      const verified = account.parse(result);
      return verified.verifiedEmail === verifiedEmail ? ownerFor(product, verified.userId) : null;
    }
    const emailKey = keyFor(productKey(product), verifiedEmail);
    const { docs } = await phones.where('emailKey', '==', emailKey).limit(2).get();
    return docs.length === 1 ? docs[0].data().owner : null;
  }

  async function lookup(product, caller, lookupSupportUser) {
    if (typeof caller !== 'string' || !phone.test(caller)) return null;
    if (lookupSupportUser) {
      const result = await lookupSupportUser({ productId: product.id, phone: caller });
      if (!result) return null;
      const { userId, verifiedEmail } = account.parse(result);
      return { owner: ownerFor(product, userId), verifiedEmail };
    }
    const phoneKey = keyFor(productKey(product), caller);
    return db.runTransaction(async (tx) => {
      const stored = (await tx.get(phones.doc(phoneKey))).data();
      if (!stored || (await tx.get(contacts.doc(stored.owner))).data()?.phoneKey !== phoneKey) return null;
      return stored;
    });
  }

  async function reserveCode(transaction, verifiedEmail) {
    const ref = limits.doc(keyFor(verifiedEmail.toLowerCase()));
    const last = (await transaction.get(ref)).data();
    const now = Date.now();
    const recent = (last?.times ?? []).filter((time) => time > now - 15 * 60_000);
    if (recent.length >= 3 || recent.at(-1) > now - 60_000) return false;
    transaction.set(ref, { times: [...recent, now] });
    return true;
  }

  async function link(owner, issue) {
    if (!Number.isSafeInteger(issue.id) || !Number.isSafeInteger(issue.number)) throw new Error('Invalid issue identity');
    const ref = links.doc(String(issue.id));
    await db.runTransaction(async (transaction) => {
      const current = (await transaction.get(ref)).data();
      if (current && current.owner !== owner) throw new HttpError(409, 'issue_already_linked');
      transaction.set(ref, { owner, issueId: issue.id, number: issue.number });
    });
    return { number: issue.number };
  }

  async function assertLinked(owner, target) {
    const link = (await links.doc(String(target.issueId)).get()).data();
    if (!owner || link?.owner !== owner || link.number !== target.number) {
      throw new HttpError(403, 'issue_not_linked');
    }
  }

  async function listOpen(owner, issues, cursor) {
    // Bound GitHub lookups per voice webhook, including when many old requests are closed.
    let query = links.where('owner', '==', owner).orderBy(FieldPath.documentId()).limit(pageSize + 1);
    if (cursor) query = query.startAfter(cursor);
    const { docs } = await query.get();
    const choices = await Promise.all(docs.slice(0, pageSize).map(async (doc) => {
      const { number, issueId } = doc.data();
      const issue = await issues.get(number).catch((error) => {
        if (error.status === 404) return null;
        throw error;
      });
      if (issue?.state !== 'open' || issue.id !== issueId) return null;
      return { number, issueId, title: issue.title.slice(0, 150) };
    }));
    return { choices: choices.filter(Boolean), cursor: docs.length > pageSize ? docs[pageSize - 1].id : null };
  }

  return { setContact, lookup, ownerByEmail, reserveCode, link, assertLinked, listOpen };
}
