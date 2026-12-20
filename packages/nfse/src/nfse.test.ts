// Unit tests on open-nfse's own fake client: no network, no certificate.
import { UnreadableAuthorizedNfseError, type ReplayItem } from "open-nfse";
import { NfseClientFake } from "open-nfse/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { NfseError, NfseInvalida, NfseRejeitada } from "./errors.js";
import { createInMemoryDpsCounter, createInMemoryRetryStore } from "./memory.js";
import { createNfse, createNfseWith, openRetryStore, type Cliente } from "./nfse.js";
import type { DpsCounter, EmitirInput, NfseConfig, NfseLog, RetryStore } from "./types.js";

const CNPJ = "11222333000181";
const SAO_PAULO = "3550308";

const input = (idempotencyKey: string, overrides: Partial<EmitirInput> = {}): EmitirInput => ({
  idempotencyKey,
  valor: 199.9,
  tomador: {
    documento: { cpf: "52998224725" },
    nome: "Ana Souza",
    email: "ana@example.org",
    endereco: {
      codMunicipio: SAO_PAULO,
      cep: "01310100",
      logradouro: "Avenida Paulista",
      numero: "1000",
      bairro: "Bela Vista",
    },
  },
  competencia: new Date("2026-12-01T12:00:00Z"),
  ...overrides,
});

/** The fake, with a count of the calls that would reach the Sefin's POST. */
function counted(fake: NfseClientFake<"nt009">) {
  const calls = { posts: 0, checks: 0 };
  const client: Cliente = {
    emitir: (async (params: { dryRun?: boolean }) => {
      if (params.dryRun) calls.checks++;
      else calls.posts++;
      return fake.emitir(params as never);
    }) as unknown as Cliente["emitir"],
    cancelar: (params) => fake.cancelar(params),
    replayPendingEvents: (store) => fake.replayPendingEvents(store),
    fetchDpsStatus: (idDps) => fake.fetchDpsStatus(idDps),
    fetchByChave: (chave) => fake.fetchByChave(chave),
    consultarConvenio: (cod) => fake.consultarConvenio(cod),
    close: () => fake.close(),
  };
  return { client, calls };
}

function countingCounter(): DpsCounter & { calls: number } {
  const inner = createInMemoryDpsCounter();
  const counter = {
    calls: 0,
    next(scope: { cnpj: string; serie: string }) {
      counter.calls++;
      return inner.next(scope);
    },
  };
  return counter;
}

let fake: NfseClientFake<"nt009">;
let store: RetryStore;
let counter: ReturnType<typeof countingCounter>;
let logs: NfseLog[];
let config: NfseConfig;

beforeEach(() => {
  fake = new NfseClientFake({ layout: "nt009" });
  store = createInMemoryRetryStore();
  counter = countingCounter();
  logs = [];
  config = {
    ambiente: "producao_restrita",
    certificado: { pfx: Buffer.from("unused"), password: "unused" },
    emitente: { cnpj: CNPJ, codMunicipio: SAO_PAULO, regime: { opSimpNac: 1, regEspTrib: 0 } },
    serie: "00001",
    servico: {
      cTribNac: "010101",
      cNBS: "115022000",
      descricao: "Monitoramento de marcas",
      totalTributos: { federal: 13.45, estadual: 0, municipal: 2 },
    },
    numeracao: counter,
    pendentes: store,
    log: (event) => logs.push(event),
  };
});

describe("emitir", () => {
  it("issues the note and records it under the key", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    const result = await nfse.emitir(input("in_1"));
    expect(result.status).toBe("emitida");
    if (result.status !== "emitida") return;
    expect(result.chaveAcesso).toMatch(/^[0-9A-Z]{50}$/);
    expect(result.xml).toContain(result.chaveAcesso);
    expect(fake.emittedChaves).toEqual([result.chaveAcesso]);
    expect(calls).toEqual({ posts: 1, checks: 1 });
    expect(counter.calls).toBe(1);
    expect(await store.open()).toEqual([]);
  });

  it("returns the same note for the same key and never takes a second number", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    const first = await nfse.emitir(input("in_2"));
    const second = await nfse.emitir(input("in_2"));
    expect(second).toEqual(first);
    expect(fake.emittedChaves).toHaveLength(1);
    expect(calls.posts).toBe(1);
    expect(counter.calls).toBe(1);
  });

  it("lets only one of two calls at once issue the note", async () => {
    const { client } = counted(fake);
    const nfse = createNfseWith(client, config);
    const results = await Promise.all([nfse.emitir(input("in_3")), nfse.emitir(input("in_3"))]);
    expect(results.map((r) => r.status).sort()).toEqual(["emitida", "pendente"]);
    expect(fake.emittedChaves).toHaveLength(1);
    expect(counter.calls).toBe(1);
  });

  it("gives a different note to a different key", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    const a = await nfse.emitir(input("in_a"));
    const b = await nfse.emitir(input("in_b"));
    expect(a.status === "emitida" && b.status === "emitida" && a.chaveAcesso !== b.chaveAcesso).toBe(true);
    expect(counter.calls).toBe(2);
  });

  it("turns retry_pending into pendente, and a repeat neither posts nor takes a number", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    fake.failNextEmit({ kind: "transient", message: "timeout" });
    const result = await nfse.emitir(input("in_4"));
    expect(result).toEqual({ status: "pendente", motivo: expect.any(String), naFila: true });
    const [open] = await store.open();
    expect(open?.key).toBe("in_4");
    expect(open?.nota).toMatchObject({ status: "pendente", idDps: expect.stringMatching(/^DPS\d{7}2/) });

    const again = await nfse.emitir(input("in_4"));
    expect(again.status).toBe("pendente");
    expect(calls.posts).toBe(1);
    expect(counter.calls).toBe(1);
    expect(fake.emittedChaves).toEqual([]);
  });

  it("maps a Receita rejection to NfseRejeitada and never sends the key again on its own", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    fake.failNextEmit({ kind: "rejection", codigo: "E0718", descricao: "Serviço não permitido" });
    const error = await nfse.emitir(input("in_5")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NfseRejeitada);
    expect((error as NfseRejeitada).codigo).toBe("E0718");
    expect((error as NfseRejeitada).mensagens).toEqual([{ codigo: "E0718", descricao: "Serviço não permitido" }]);

    await expect(nfse.emitir(input("in_5"))).rejects.toMatchObject({ name: "NfseRejeitada", codigo: "E0718" });
    expect(calls.posts).toBe(1);

    const fixed = await nfse.emitir(input("in_5", { repetirRejeitada: true }));
    expect(fixed.status).toBe("emitida");
    expect(calls.posts).toBe(2);
  });

  it("stops an invalid CPF before any number is taken, and frees the key", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    const bad = input("in_6");
    bad.tomador.documento = { cpf: "12345678900" };
    await expect(nfse.emitir(bad)).rejects.toBeInstanceOf(NfseInvalida);
    expect(calls.posts).toBe(0);
    expect(counter.calls).toBe(0);
    expect(await store.reserve("in_6", { status: "emitindo", desde: 0 })).toBeUndefined();
  });

  it("refuses an empty key and a value of zero", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    await expect(nfse.emitir(input(" "))).rejects.toBeInstanceOf(NfseInvalida);
    await expect(nfse.emitir(input("in_7", { valor: 0 }))).rejects.toBeInstanceOf(NfseInvalida);
  });

  it("stores an authorized note it could not read, and never issues it again", async () => {
    const { client } = counted(fake);
    let posts = 0;
    const unreadable: Cliente = {
      ...client,
      emitir: (async (params: { dryRun?: boolean }) => {
        if (params.dryRun) return client.emitir(params as never);
        posts++;
        throw new UnreadableAuthorizedNfseError({
          chaveAcesso: "3".repeat(50),
          idDps: "DPS",
          xmlNfse: "<NFSe/>",
          cause: new Error("parser"),
        });
      }) as unknown as Cliente["emitir"],
    };
    const nfse = createNfseWith(unreadable, config);
    const first = await nfse.emitir(input("in_8"));
    expect(first).toEqual({ status: "ilegivel", chaveAcesso: "3".repeat(50), xml: "<NFSe/>" });
    expect(await nfse.emitir(input("in_8"))).toEqual(first);
    expect(posts).toBe(1);
    expect(logs.some((l) => l.evento === "nfse.emitir.autorizada_ilegivel")).toBe(true);
  });
});

describe("reprocessarPendentes", () => {
  it("records the note a replay authorized", async () => {
    const { client } = counted(fake);
    // open-nfse's replay: it sends the stored entry again, gets the note and drops the entry.
    const replaying: Cliente = {
      ...client,
      replayPendingEvents: async (pending) => {
        const items: ReplayItem[] = [];
        for (const entry of (await pending?.list()) ?? []) {
          await pending?.delete(entry.id);
          const emission = { chaveAcesso: "4".repeat(50), xmlNfse: "<NFSe>4</NFSe>" };
          items.push({ id: entry.id, status: "success_emission", emission: emission as never });
        }
        return items;
      },
    };
    const nfse = createNfseWith(replaying, config);
    fake.failNextEmit({ kind: "transient" });
    await nfse.emitir(input("in_9"));
    const [open] = await store.open();
    const idDps = open?.nota.status === "pendente" ? open.nota.idDps : "";
    // The entry the real client saves on retry_pending (the fake saves none).
    const now = new Date();
    await openRetryStore(store).save({
      id: `emission:${idDps}`,
      kind: "emission",
      idDps,
      emitenteCnpj: CNPJ,
      serie: "00001",
      nDPS: "1",
      xmlAssinado: "<DPS/>",
      firstAttemptAt: now,
      lastAttemptAt: now,
      lastError: { message: "timeout", errorName: "TimeoutError", transient: true },
    });

    expect(await nfse.reprocessarPendentes()).toEqual([
      { tipo: "emissao", idempotencyKey: "in_9", resultado: "emitida", chaveAcesso: "4".repeat(50) },
    ]);
    expect(await nfse.emitir(input("in_9"))).toEqual({
      status: "emitida",
      chaveAcesso: "4".repeat(50),
      xml: "<NFSe>4</NFSe>",
    });
    expect(counter.calls).toBe(1);
    expect(await store.listPending()).toEqual([]);
  });

  it("frees a pending key when the Sefin has no note for its DPS and nothing waits for it", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    fake.failNextEmit({ kind: "transient" });
    await nfse.emitir(input("in_10"));
    expect(await nfse.reprocessarPendentes()).toEqual([
      { tipo: "emissao", idempotencyKey: "in_10", resultado: "liberada" },
    ]);
    const result = await nfse.emitir(input("in_10"));
    expect(result.status).toBe("emitida");
  });

  it("finds the note of a call that stopped after the POST", async () => {
    const { client } = counted(fake);
    const nfse = createNfseWith(client, config);
    const issued = await nfse.emitir(input("in_11"));
    if (issued.status !== "emitida") throw new Error("expected a note");
    expect(await store.open()).toEqual([]);
    // A crash: the ledger still says `emitindo`, ten minutes ago, with the DPS id.
    const idDps = (await fake.fetchByChave(issued.chaveAcesso)).nfse.infNFSe.DPS.infDPS.Id;
    await store.write("in_11", { status: "emitindo", desde: Date.now() - 11 * 60_000, idDps });
    expect(await nfse.reprocessarPendentes()).toEqual([
      { tipo: "emissao", idempotencyKey: "in_11", resultado: "emitida", chaveAcesso: issued.chaveAcesso },
    ]);
  });

  it("leaves a call in flight alone", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    await store.write("in_12", { status: "emitindo", desde: Date.now() });
    expect(await nfse.reprocessarPendentes()).toEqual([]);
    expect((await store.open()).map((e) => e.key)).toEqual(["in_12"]);
  });
});

describe("cancelar", () => {
  it("cancels an issued note", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    const issued = await nfse.emitir(input("in_13"));
    if (issued.status !== "emitida") throw new Error("expected a note");
    const result = await nfse.cancelar(issued.chaveAcesso, { codigo: 1, texto: "Erro na emissão da nota fiscal" });
    expect(result.status).toBe("cancelada");
    expect(fake.cancelledChaves).toEqual([issued.chaveAcesso]);
  });

  it("maps a rejected cancellation to NfseRejeitada", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    const issued = await nfse.emitir(input("in_14"));
    if (issued.status !== "emitida") throw new Error("expected a note");
    fake.failNextCancel({ kind: "rejection", codigo: "E0840", descricao: "Prazo de cancelamento expirado" });
    await expect(
      nfse.cancelar(issued.chaveAcesso, { codigo: 2, texto: "Serviço não foi prestado ao cliente" }),
    ).rejects.toMatchObject({ name: "NfseRejeitada", codigo: "E0840" });
  });

  it("turns a transient failure into pendente", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    const issued = await nfse.emitir(input("in_15"));
    if (issued.status !== "emitida") throw new Error("expected a note");
    fake.failNextCancel({ kind: "transient" });
    const result = await nfse.cancelar(issued.chaveAcesso, { codigo: 9, texto: "Cancelamento pedido pelo cliente" });
    expect(result).toEqual({ status: "pendente", motivo: expect.any(String), naFila: false });
  });
});

describe("the rest", () => {
  it("reads the adherence to the national emitter", async () => {
    fake.seed.convenio(SAO_PAULO, {
      parametrosConvenio: {
        tipoConvenio: "1",
        aderenteAmbienteNacional: "1",
        aderenteEmissorNacional: "1",
        situacaoEmissaoPadraoContribuintesRFB: "1",
        aderenteMAN: "0",
      },
    });
    const nfse = createNfseWith(counted(fake).client, config);
    expect(await nfse.municipioAderente(SAO_PAULO)).toBe(true);
    expect(await nfse.municipioAderente("2111300")).toBe(false);
    await expect(nfse.municipioAderente("355")).rejects.toBeInstanceOf(NfseInvalida);
  });

  it("refuses an XML that is not an NFS-e for the PDF", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    await expect(nfse.pdf("<nada/>")).rejects.toBeInstanceOf(NfseInvalida);
  });

  it("keeps the pending entries' dates as dates", async () => {
    const at = new Date("2026-12-20T10:00:00Z");
    const adapter = openRetryStore(store);
    await adapter.save({
      id: "emission:x",
      kind: "emission",
      idDps: "x",
      emitenteCnpj: CNPJ,
      serie: "00001",
      nDPS: "1",
      xmlAssinado: "<DPS/>",
      firstAttemptAt: at,
      lastAttemptAt: at,
      notBefore: at,
      lastError: { message: "m", errorName: "TimeoutError", transient: true },
    });
    const [entry] = await adapter.list();
    expect(entry?.firstAttemptAt).toEqual(at);
    expect(entry?.notBefore).toBeInstanceOf(Date);
  });

  it("refuses a config it cannot use", () => {
    expect(() => createNfse({ ...config, ambiente: "homologacao" as never })).toThrow(NfseError);
    expect(() => createNfse({ ...config, serie: "50000" })).toThrow(/serie/);
    expect(() => createNfse({ ...config, emitente: { ...config.emitente, cnpj: "11.222.333/0001-81" } })).toThrow(
      /cnpj/,
    );
  });
});
