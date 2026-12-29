// Runs against the Firestore emulator (`pnpm test`).
import { randomUUID } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { createFirestoreDpsCounter, createFirestoreRetryStore } from "./firestore.js";

if (!process.env.FIRESTORE_EMULATOR_HOST)
  throw new Error("the Firestore emulator is not running: use `pnpm test`");

// An app of its own, so this suite never depends on another package's setup.
const db = getFirestore(initializeApp({ projectId: "demo-cordwood" }, `nfse-${randomUUID()}`));
const run = randomUUID().slice(0, 8);
const options = { counters: `nfseCounters_${run}`, notas: `nfseNotas_${run}`, pendentes: `nfsePendentes_${run}` };

describe("createFirestoreDpsCounter", () => {
  it("never gives the same number twice, even to calls made at once", async () => {
    const counter = createFirestoreDpsCounter(db, options);
    const scope = { ambiente: "producao_restrita" as const, cnpj: "12345678000195", serie: "00001" };
    const numbers = await Promise.all(Array.from({ length: 20 }, () => counter.next(scope)));
    expect(new Set(numbers).size).toBe(20);
    expect(numbers.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("counts each series apart", async () => {
    const counter = createFirestoreDpsCounter(db, options);
    expect(await counter.next({ ambiente: "producao_restrita", cnpj: "12345678000195", serie: "00002" })).toBe("1");
    expect(await counter.next({ ambiente: "producao_restrita", cnpj: "12345678000195", serie: "00002" })).toBe("2");
    expect(await counter.next({ ambiente: "producao_restrita", cnpj: "12345678000195", serie: "00003" })).toBe("1");
  });
});

describe("createFirestoreRetryStore", () => {
  const store = createFirestoreRetryStore(db, options);

  it("reserves a key once, and the second call reads the first one's note", async () => {
    const key = `in_${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => store.reserve(key, { status: "emitindo", desde: 1 })),
    );
    expect(results.filter((r) => r === undefined)).toHaveLength(1);
    expect(results.filter((r) => r !== undefined)).toEqual(
      Array.from({ length: 4 }, () => ({ status: "emitindo", desde: 1 })),
    );
  });

  it("writes, lists the open notes and releases", async () => {
    const open = `in_${randomUUID()}`;
    const done = `in_${randomUUID()}`;
    await store.write(open, { status: "pendente", desde: 2, idDps: "DPS1", dhEmi: 2000, motivo: "timeout" });
    await store.write(done, { status: "emitida", idDps: "DPS2", chaveAcesso: "c", xml: "<NFSe/>" });
    const keys = (await store.open()).map((entry) => entry.key);
    expect(keys).toContain(open);
    expect(keys).not.toContain(done);
    expect(await store.reserve(done, { status: "emitindo", desde: 3 })).toEqual({
      status: "emitida",
      idDps: "DPS2",
      chaveAcesso: "c",
      xml: "<NFSe/>",
    });
    await store.release(open);
    expect((await store.open()).map((entry) => entry.key)).not.toContain(open);
  });

  it("takes a key back only while it still holds the status asked for, once for calls made at once", async () => {
    const key = `in_${randomUUID()}`;
    await store.write(key, { status: "rejeitada", codigo: "E0718" });
    const taken = await Promise.all(
      Array.from({ length: 5 }, () => store.take(key, "rejeitada", { status: "emitindo", desde: 6 })),
    );
    expect(taken.filter(Boolean)).toHaveLength(1);
    expect(await store.take(key, "rejeitada", { status: "emitindo", desde: 7 })).toBe(false);
    expect(await store.take(`in_${randomUUID()}`, "rejeitada", { status: "emitindo", desde: 8 })).toBe(false);
  });

  it("starts a new series after the last number another system used", async () => {
    const counter = createFirestoreDpsCounter(db, { ...options, start: 41 });
    expect(await counter.next({ ambiente: "producao", cnpj: "12345678000195", serie: "00009" })).toBe("42");
    expect(() => createFirestoreDpsCounter(db, { start: -1 })).toThrow(/start/);
  });

  it("counts each environment apart", async () => {
    const counter = createFirestoreDpsCounter(db, options);
    expect(await counter.next({ ambiente: "producao", cnpj: "12345678000195", serie: "00001" })).toBe("1");
  });

  it("keeps a key with a slash or dots", async () => {
    const key = "a/b/../c";
    expect(await store.reserve(key, { status: "emitindo", desde: 4 })).toBeUndefined();
    expect(await store.reserve(key, { status: "emitindo", desde: 5 })).toEqual({ status: "emitindo", desde: 4 });
  });

  it("saves, lists and deletes pending entries", async () => {
    await store.savePending("emission:DPS1", '{"id":"emission:DPS1"}');
    await store.savePending("emission:DPS1", '{"id":"emission:DPS1","attempts":2}');
    expect(await store.listPending()).toEqual([{ id: "emission:DPS1", data: '{"id":"emission:DPS1","attempts":2}' }]);
    await store.deletePending("emission:DPS1");
    await store.deletePending("emission:DPS1");
    expect(await store.listPending()).toEqual([]);
  });
});
