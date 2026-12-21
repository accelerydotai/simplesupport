import { randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';

// The same tests run against the Firestore emulator when it is available.
export function testDatabase(t) {
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const db = new Firestore({ projectId: 'demo-simplesupport', databaseId: 'test-' + randomUUID().slice(0, 12) });
    t.after(() => db.terminate());
    return db;
  }
  const tables = new Map();
  let queue = Promise.resolve();
  function collection(name) {
    if (!tables.has(name)) tables.set(name, new Map());
    const data = tables.get(name);
    const doc = (id) => ({
      id, table: data,
      async get() {
        const value = structuredClone(data.get(id));
        return { id, exists: value !== undefined, data: () => value };
      },
    });
    function where(field, _operator, match) {
      let first = '';
      let count = Infinity;
      return {
        orderBy() { return this; },
        limit(value) { count = value; return this; },
        startAfter(id) { first = id; return this; },
        async get() {
          const ids = [...data.keys()].sort().filter((id) => id > first && data.get(id)[field] === match);
          return { docs: await Promise.all(ids.slice(0, count).map((id) => doc(id).get())) };
        },
      };
    }
    return { doc, where };
  }
  return {
    collection,
    runTransaction(operation) {
      const pending = queue.then(async () => {
        const writes = [];
        const tx = {
          get: (ref) => ref.get(),
          getAll: (...refs) => Promise.all(refs.map((ref) => ref.get())),
          delete: (ref) => writes.push(() => ref.table.delete(ref.id)),
          set(ref, update, options) {
            const value = structuredClone(update);
            writes.push(() => ref.table.set(ref.id, { ...(options?.merge && ref.table.get(ref.id)), ...value }));
          },
          update: (ref, value) => tx.set(ref, value, { merge: true }),
          create: (ref, value) => tx.set(ref, value),
        };
        const result = await operation(tx);
        for (const write of writes) write();
        return result;
      });
      queue = pending.catch(() => {});
      return pending;
    },
  };
}
