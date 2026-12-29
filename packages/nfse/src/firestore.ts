// `@cordwood/nfse/firestore`: the counter and the store on Firestore, through firebase-admin. An
// app without Firebase never imports this file, and firebase-admin stays an optional peer.
import type { DocumentData, Firestore } from "firebase-admin/firestore";
import type { DpsCounter, Nota, RetryStore } from "./types.js";

export type FirestoreNfseOptions = {
  /** The collection of counters, one document per environment, CNPJ and series. Default `nfseCounters`. */
  counters?: string;
  /** The ledger, one document per idempotency key. Default `nfseNotas`. */
  notas?: string;
  /** The pending requests, one document per entry. Default `nfsePendentes`. */
  pendentes?: string;
  /**
   * For a series already in use elsewhere: the last number that system used. A counter with no
   * document yet starts after it. Default 0. A counter already in Firestore keeps its own number.
   */
  start?: number;
};

// A Firestore document id cannot hold a slash, and `.` or `..` alone are reserved.
const docId = (value: string) => encodeURIComponent(value).replaceAll(".", "%2E");

/**
 * The next nDPS in one transaction: two calls at once never get the same number, because the
 * second transaction retries on the first one's write.
 */
export function createFirestoreDpsCounter(db: Firestore, options: FirestoreNfseOptions = {}): DpsCounter {
  const collection = db.collection(options.counters ?? "nfseCounters");
  const start = options.start ?? 0;
  if (!Number.isSafeInteger(start) || start < 0) throw new Error("start must be a whole number, 0 or more");
  return {
    next({ ambiente, cnpj, serie }) {
      const ref = collection.doc(docId(`${ambiente}_${cnpj}_${serie}`));
      return db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const last = snapshot.exists ? Number(snapshot.get("last")) : start;
        if (!Number.isSafeInteger(last) || last < 0) throw new Error(`counter ${ref.id} holds no number`);
        const value = last + 1;
        tx.set(ref, { ambiente, cnpj, serie, last: value, updatedAt: new Date() });
        return String(value);
      });
    },
  };
}

const OPEN: Nota["status"][] = ["emitindo", "pendente"];
// gRPC ALREADY_EXISTS: `create` on a document that is there.
const ALREADY_EXISTS = 6;

export function createFirestoreRetryStore(db: Firestore, options: FirestoreNfseOptions = {}): RetryStore {
  const notas = db.collection(options.notas ?? "nfseNotas");
  const pendentes = db.collection(options.pendentes ?? "nfsePendentes");
  const toNota = (data: DocumentData | undefined) => {
    const { key: _key, ...nota } = data ?? {};
    return nota as Nota;
  };

  return {
    async reserve(key, nota) {
      const ref = notas.doc(docId(key));
      try {
        await ref.create({ key, ...nota });
        return undefined;
      } catch (error) {
        if ((error as { code?: unknown }).code !== ALREADY_EXISTS) throw error;
        const snapshot = await ref.get();
        // Released between the two calls: try once more.
        if (!snapshot.exists) return this.reserve(key, nota);
        return toNota(snapshot.data());
      }
    },
    async write(key, nota) {
      await notas.doc(docId(key)).set({ key, ...nota });
    },
    take(key, from, nota) {
      const ref = notas.doc(docId(key));
      return db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        if (!snapshot.exists || snapshot.get("status") !== from) return false;
        tx.set(ref, { key, ...nota });
        return true;
      });
    },
    async release(key) {
      await notas.doc(docId(key)).delete();
    },
    async open() {
      const snapshot = await notas.where("status", "in", OPEN).get();
      return snapshot.docs.map((doc) => ({ key: String(doc.get("key")), nota: toNota(doc.data()) }));
    },
    async savePending(id, data) {
      await pendentes.doc(docId(id)).set({ id, data });
    },
    async listPending() {
      const snapshot = await pendentes.get();
      return snapshot.docs.map((doc) => ({ id: String(doc.get("id")), data: String(doc.get("data")) }));
    },
    async deletePending(id) {
      await pendentes.doc(docId(id)).delete();
    },
  };
}
