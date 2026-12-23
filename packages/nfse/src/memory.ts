// In-memory stores, for tests and local runs. Nothing survives a restart, so production uses a
// database (see `@cordwood/nfse/firestore`).
import type { DpsCounter, Nota, RetryStore } from "./types.js";

/** A counter per `{ ambiente, cnpj, serie }`. The first number is `start + 1`. */
export function createInMemoryDpsCounter(start = 0): DpsCounter {
  const last = new Map<string, number>();
  return {
    async next({ ambiente, cnpj, serie }) {
      const key = `${ambiente}/${cnpj}/${serie}`;
      const value = (last.get(key) ?? start) + 1;
      last.set(key, value);
      return String(value);
    },
  };
}

export function createInMemoryRetryStore(): RetryStore {
  const notas = new Map<string, Nota>();
  const pending = new Map<string, string>();
  return {
    async reserve(key, nota) {
      const existing = notas.get(key);
      if (existing) return existing;
      notas.set(key, nota);
      return undefined;
    },
    async write(key, nota) {
      notas.set(key, nota);
    },
    async take(key, from, nota) {
      if (notas.get(key)?.status !== from) return false;
      notas.set(key, nota);
      return true;
    },
    async release(key) {
      notas.delete(key);
    },
    async open() {
      return [...notas]
        .filter(([, nota]) => nota.status === "emitindo" || nota.status === "pendente")
        .map(([key, nota]) => ({ key, nota }));
    },
    async savePending(id, data) {
      pending.set(id, data);
    },
    async listPending() {
      return [...pending].map(([id, data]) => ({ id, data }));
    },
    async deletePending(id) {
      pending.delete(id);
    },
  };
}
