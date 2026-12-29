// Unit tests on open-nfse's own fake client: no network, no certificate.
import {
  HttpStatusError,
  InvalidCepError,
  ReceitaRejectionError,
  TimeoutError,
  UnauthorizedError,
  UnreadableAuthorizedNfseError,
  type ReplayItem,
} from "open-nfse";
import { NfseClientFake } from "open-nfse/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NfseError, NfseInvalida, NfseRejeitada } from "./errors.js";
import { createInMemoryDpsCounter, createInMemoryRetryStore } from "./memory.js";
import { createNfse, createNfseWith, openRetryStore, semDados, type Cliente } from "./nfse.js";
import type { DpsCounter, EmitirInput, NfseConfig, NfseLog, RetryStore } from "./types.js";

const CNPJ = "11222333000181";
const SAO_PAULO = "3550308";
/** The package keys every note by environment: this is the test config's. */
const K = (key: string) => `producao_restrita/${key}`;
const OLD = () => Date.now() - 11 * 60_000;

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

type Params = { dryRun?: boolean; cepValidator?: unknown; skipCepValidation?: boolean };

/**
 * The fake, with a count of the calls that would reach the Sefin's POST. `post` replaces what the
 * POST does; `check` what the dry run does.
 */
function counted(
  fake: NfseClientFake<"nt009">,
  hooks: { post?: (params: Params) => Promise<unknown>; check?: (params: Params) => Promise<unknown> } = {},
) {
  const calls = { posts: 0, checks: 0, params: [] as Params[] };
  const client: Cliente = {
    emitir: (async (params: Params) => {
      calls.params.push(params);
      if (params.dryRun) {
        calls.checks++;
        if (hooks.check) return hooks.check(params);
      } else {
        calls.posts++;
        if (hooks.post) return hooks.post(params);
      }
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
  const counter: DpsCounter & { calls: number } = {
    calls: 0,
    next(scope) {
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

/** The DPS id and issue time the ledger holds for an open key. */
async function dpsOf(key: string): Promise<{ idDps: string; dhEmi: number }> {
  const nota = (await store.open()).find((entry) => entry.key === K(key))?.nota;
  if (!nota || (nota.status !== "pendente" && nota.status !== "emitindo") || !nota.idDps || !nota.dhEmi)
    throw new Error("no open DPS");
  return { idDps: nota.idDps, dhEmi: nota.dhEmi };
}
const idDpsOf = async (key: string) => (await dpsOf(key)).idDps;

/** The DPS id and issue time embedded in a note the fake issued. */
async function dpsOfNote(chaveAcesso: string): Promise<{ idDps: string; dhEmi: number }> {
  const { infDPS } = (await fake.fetchByChave(chaveAcesso)).nfse.infNFSe.DPS;
  return { idDps: infDPS.Id, dhEmi: infDPS.dhEmi.getTime() };
}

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
    expect(calls.posts).toBe(1);
    expect(calls.checks).toBe(1);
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
    const nfse = createNfseWith(counted(fake).client, config);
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
    expect(await nfse.emitir(input("in_4"))).toEqual({ status: "pendente", motivo: "TimeoutError", naFila: true });
    expect(await idDpsOf("in_4")).toMatch(/^DPS\d{7}2/);

    expect((await nfse.emitir(input("in_4"))).status).toBe("pendente");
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

  it("stops an invalid CPF before any number is taken, frees the key, and keeps the CPF out of the error", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    const bad = input("in_6");
    bad.tomador.documento = { cpf: "12345678900" };
    const error = await nfse.emitir(bad).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NfseInvalida);
    expect((error as NfseInvalida).regra).toMatch(/^cpf:/);
    expect((error as Error).message).not.toContain("12345678900");
    expect((error as Error).cause).toBeUndefined();
    expect(calls.posts).toBe(0);
    expect(counter.calls).toBe(0);
    expect(await store.reserve(K("in_6"), { status: "emitindo", desde: 0 })).toBeUndefined();
  });

  it("refuses an empty key and a value of zero", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    await expect(nfse.emitir(input(" "))).rejects.toBeInstanceOf(NfseInvalida);
    await expect(nfse.emitir(input("in_7", { valor: 0 }))).rejects.toBeInstanceOf(NfseInvalida);
  });

  it("stores an authorized note it could not read, and never issues it again", async () => {
    const { client, calls } = counted(fake, {
      post: async () => {
        throw new UnreadableAuthorizedNfseError({
          chaveAcesso: "3".repeat(50),
          idDps: "DPS",
          xmlNfse: "<NFSe/>",
          cause: new Error("parser"),
        });
      },
    });
    const nfse = createNfseWith(client, config);
    const first = await nfse.emitir(input("in_8"));
    expect(first).toEqual({ status: "ilegivel", chaveAcesso: "3".repeat(50), xml: "<NFSe/>" });
    expect(await nfse.emitir(input("in_8"))).toEqual(first);
    expect(calls.posts).toBe(1);
    expect(logs.some((l) => l.evento === "nfse.emitir.autorizada_ilegivel")).toBe(true);
  });
});

describe("regimes", () => {
  it("issues for a company outside the Simples Nacional, a MEI and an ME/EPP", async () => {
    const regimes: Pick<NfseConfig, "emitente" | "servico">[] = [
      { emitente: config.emitente, servico: config.servico },
      {
        emitente: { ...config.emitente, regime: { opSimpNac: 2, regEspTrib: 0 } },
        servico: { ...config.servico, totalTributos: undefined },
      },
      {
        emitente: { ...config.emitente, regime: { opSimpNac: 3, regEspTrib: 0, regApTribSN: 1 } },
        servico: { ...config.servico, totalTributos: { simplesNacional: 6 } },
      },
    ];
    for (const [i, regime] of regimes.entries()) {
      const nfse = createNfseWith(counted(fake).client, { ...config, ...regime });
      expect((await nfse.emitir(input(`in_regime_${i}`))).status).toBe("emitida");
    }
  });

  it("asks for regApTribSN for ME/EPP and refuses it for the others", () => {
    const me = { ...config.emitente, regime: { opSimpNac: 3 as const, regEspTrib: 0 } };
    expect(() => createNfseWith(counted(fake).client, { ...config, emitente: me })).toThrow(/E0166/);
    const out = { ...config.emitente, regime: { opSimpNac: 1 as const, regEspTrib: 0, regApTribSN: 1 as const } };
    expect(() => createNfseWith(counted(fake).client, { ...config, emitente: out })).toThrow(/E0162/);
  });
});

describe("after the POST started", () => {
  it.each([
    ["a 408 from a gateway", () => new HttpStatusError(408, "<html>timeout</html>")],
    ["a 409", () => new HttpStatusError(409, undefined)],
    ["a failure to save the pending entry", () => new Error("store down")],
    ["a timeout thrown past open-nfse", () => new TimeoutError(60_000)],
  ])("keeps the key and its DPS id on %s", async (_, make) => {
    const { client, calls } = counted(fake, { post: async () => { throw make(); } });
    const nfse = createNfseWith(client, config);
    const result = await nfse.emitir(input("in_20"));
    expect(result).toMatchObject({ status: "pendente", naFila: true });
    expect(await idDpsOf("in_20")).toMatch(/^DPS/);
    expect((await nfse.emitir(input("in_20"))).status).toBe("pendente");
    expect(calls.posts).toBe(1);
  });

  it.each(["UNKNOWN", "E0014"])("does not take %s as a refusal", async (codigo) => {
    const { client } = counted(fake, {
      post: async () => {
        throw new ReceitaRejectionError({ mensagens: [{ codigo, descricao: "unclear" }] });
      },
    });
    const nfse = createNfseWith(client, config);
    expect(await nfse.emitir(input("in_21"))).toEqual({ status: "pendente", motivo: codigo, naFila: true });
  });

  it("frees the key when the Sefin refuses the certificate", async () => {
    const { client } = counted(fake, { post: async () => { throw new UnauthorizedError(undefined); } });
    const nfse = createNfseWith(client, config);
    await expect(nfse.emitir(input("in_22"))).rejects.toBeInstanceOf(NfseError);
    expect(await store.open()).toEqual([]);
  });
});

describe("repetirRejeitada", () => {
  it("lets only one of two calls at once take the refused key back", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    await store.write(K("in_30"), { status: "rejeitada", codigo: "E0718" });
    const again = input("in_30", { repetirRejeitada: true });
    const results = await Promise.all([nfse.emitir(again), nfse.emitir(again)]);
    expect(results.map((r) => r.status).sort()).toEqual(["emitida", "pendente"]);
    expect(calls.posts).toBe(1);
  });

  it("returns the note the refused DPS became instead of issuing a second one", async () => {
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, config);
    const issued = await nfse.emitir(input("in_31"));
    if (issued.status !== "emitida") throw new Error("expected a note");
    await store.write(K("in_31"), { status: "rejeitada", codigo: "E0014", ...(await dpsOfNote(issued.chaveAcesso)) });
    expect(await nfse.emitir(input("in_31", { repetirRejeitada: true }))).toEqual(issued);
    expect(calls.posts).toBe(1);
  });
});

describe("the CEP check", () => {
  it("answers pendente, with nothing sent, when the CEP service is out", async () => {
    const { client, calls } = counted(fake, {
      check: async () => {
        throw new InvalidCepError("01310100", "api_unavailable", "HTTP 503");
      },
    });
    const nfse = createNfseWith(client, config);
    expect(await nfse.emitir(input("in_40"))).toEqual({ status: "pendente", motivo: "cep:api_unavailable", naFila: false });
    expect(calls.posts).toBe(0);
    expect(counter.calls).toBe(0);
    expect(await store.open()).toEqual([]);
  });

  it("uses the app's own check, and skips it when told to", async () => {
    const checked: string[] = [];
    const own = counted(fake);
    await createNfseWith(own.client, { ...config, validarCep: async (cep) => (checked.push(cep), true) }).emitir(input("in_41"));
    const validator = own.calls.params[0]?.cepValidator as { validate(cep: string): Promise<unknown> };
    await validator.validate("01310100");
    expect(checked).toEqual(["01310100"]);
    await expect(
      createNfseWith(own.client, { ...config, validarCep: async () => false }).emitir(input("in_42")),
    ).resolves.toBeTruthy();
    const refusing = own.calls.params.at(-2)?.cepValidator as { validate(cep: string): Promise<unknown> };
    await expect(refusing.validate("00000000")).rejects.toMatchObject({ reason: "not_found" });

    const skip = counted(fake);
    await createNfseWith(skip.client, { ...config, validarCep: false }).emitir(input("in_43"));
    expect(skip.calls.params[0]?.skipCepValidation).toBe(true);
  });
});

describe("reprocessarPendentes", () => {
  it("records the note a replay authorized", async () => {
    // open-nfse's replay: it sends the stored entry again, gets the note and drops the entry.
    const { client } = counted(fake);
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
    const idDps = await idDpsOf("in_9");
    // The entry the real client saves on retry_pending (the fake saves none).
    const now = new Date();
    await openRetryStore(store, "producao_restrita").save({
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

  it("frees an old pending key when the Sefin has no note for its DPS and nothing waits for it", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    fake.failNextEmit({ kind: "transient" });
    await nfse.emitir(input("in_10"));
    // Young, it is left alone: the Sefin may not show the note yet.
    expect(await nfse.reprocessarPendentes()).toEqual([]);
    await store.write(K("in_10"), { status: "pendente", desde: OLD(), ...(await dpsOf("in_10")), motivo: "TimeoutError" });
    expect(await nfse.reprocessarPendentes()).toEqual([
      { tipo: "emissao", idempotencyKey: "in_10", resultado: "liberada" },
    ]);
    expect((await nfse.emitir(input("in_10"))).status).toBe("emitida");
  });

  it("finds the note of a call that stopped after the POST", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    const issued = await nfse.emitir(input("in_11"));
    if (issued.status !== "emitida") throw new Error("expected a note");
    // A crash: the ledger still says `emitindo`, eleven minutes ago, with the DPS id.
    await store.write(K("in_11"), { status: "emitindo", desde: OLD(), ...(await dpsOfNote(issued.chaveAcesso)) });
    expect(await nfse.reprocessarPendentes()).toEqual([
      { tipo: "emissao", idempotencyKey: "in_11", resultado: "emitida", chaveAcesso: issued.chaveAcesso },
    ]);
  });

  it("leaves a call in flight alone", async () => {
    const nfse = createNfseWith(counted(fake).client, config);
    await store.write(K("in_12"), { status: "emitindo", desde: Date.now() });
    expect(await nfse.reprocessarPendentes()).toEqual([]);
    expect((await store.open()).map((e) => e.key)).toEqual([K("in_12")]);
  });
});

describe("a note found by its DPS id", () => {
  /**
   * A number used twice: a counter that always answers 1, as one restored from a backup would.
   * The first key issues a note; the second key's DPS has the same id and a later `dhEmi`.
   */
  async function collision() {
    const reused: DpsCounter = { next: async () => "1" };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { client, calls } = counted(fake);
    const nfse = createNfseWith(client, { ...config, numeracao: reused });
    const other = await nfse.emitir(input("in_other"));
    if (other.status !== "emitida") throw new Error("expected a note");
    vi.setSystemTime(new Date("2026-12-29T10:05:00Z"));
    return { nfse, other, calls };
  }
  afterEach(() => vi.useRealTimers());

  it("is never taken for this key when the first POST answers E0014", async () => {
    const { nfse, other } = await collision();
    fake.failNextEmit({ kind: "rejection", codigo: "E0014", descricao: "DPS já existe" });
    expect(await nfse.emitir(input("in_70"))).toMatchObject({ status: "pendente", motivo: "E0014" });
    const mine = await dpsOf("in_70");
    expect(mine.idDps).toBe((await dpsOfNote(other.chaveAcesso)).idDps);

    vi.setSystemTime(new Date("2026-12-29T10:20:00Z"));
    expect(await nfse.reprocessarPendentes()).toEqual([
      { tipo: "emissao", idempotencyKey: "in_70", resultado: "liberada", motivo: "foreign_note" },
    ]);
    expect(logs.some((l) => l.nivel === "error" && l.evento === "nfse.dps.de_outra_nota")).toBe(true);
    // The key is free: the next call issues this customer's own note.
    const own = createNfseWith(counted(fake).client, config);
    const result = await own.emitir(input("in_70"));
    expect(result.status === "emitida" && result.chaveAcesso !== other.chaveAcesso).toBe(true);
  });

  it("frees the key when open-nfse's replay finds the id's note is another DPS's", async () => {
    const { client } = counted(fake);
    let idDps = "";
    const replaying: Cliente = {
      ...client,
      // open-nfse compares the signatures, sees another DPS, and answers failed_permanent.
      replayPendingEvents: async (pending) => {
        for (const entry of (await pending?.list()) ?? []) await pending?.delete(entry.id);
        const error = new ReceitaRejectionError({ mensagens: [{ codigo: "E0014", descricao: "DPS já existe" }] });
        return [{ id: `emission:${idDps}`, status: "failed_permanent", error }];
      },
    };
    const nfse = createNfseWith(replaying, config);
    fake.failNextEmit({ kind: "transient" });
    await nfse.emitir(input("in_71"));
    idDps = await idDpsOf("in_71");
    const now = new Date();
    await openRetryStore(store, "producao_restrita").save({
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
      { tipo: "emissao", idempotencyKey: "in_71", resultado: "liberada", motivo: "E0014" },
    ]);
    expect(await store.open()).toEqual([]);
    expect((await nfse.emitir(input("in_71"))).status).toBe("emitida");
  });

  it("is never returned by repetirRejeitada, which takes a new number instead", async () => {
    const { nfse, other, calls } = await collision();
    const theirs = await dpsOfNote(other.chaveAcesso);
    // A refused key whose DPS id is the other note's, issued five minutes earlier.
    await store.write(K("in_72"), { status: "rejeitada", codigo: "E0014", idDps: theirs.idDps, dhEmi: Date.now() });
    const posts = calls.posts;
    const own = createNfseWith(counted(fake).client, config);
    const result = await own.emitir(input("in_72", { repetirRejeitada: true }));
    expect(result.status === "emitida" && result.chaveAcesso !== other.chaveAcesso).toBe(true);
    expect(calls.posts).toBe(posts);
    void nfse;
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

describe("IBS/CBS", () => {
  it("sends the group when the service has one", async () => {
    const { client, calls } = counted(fake);
    const servico = { ...config.servico, ibsCbs: { cst: "000", cClassTrib: "000001", consumidorFinal: true, cIndOp: "030101" } };
    const nfse = createNfseWith(client, { ...config, servico });
    expect((await nfse.emitir(input("in_50"))).status).toBe("emitida");
    expect(calls.params[0]).toMatchObject({
      ibsCbs: { classificacao: { CST: "000", cClassTrib: "000001" }, indFinal: "1", cIndOp: "030101" },
    });
  });

  it("refuses to start without it when the config makes it mandatory", () => {
    expect(() => createNfseWith(counted(fake).client, { ...config, ibsCbsObrigatorio: true })).toThrow(/ibsCbs/);
  });

  it("refuses a group without consumidorFinal or cIndOp, which the schema would let through", () => {
    const partial = { cst: "000", cClassTrib: "000001" } as never;
    expect(() => createNfseWith(counted(fake).client, { ...config, servico: { ...config.servico, ibsCbs: partial } })).toThrow(
      /cIndOp/,
    );
  });
});

describe("environments", () => {
  it("keeps producao_restrita and producao apart in one store", async () => {
    const restrita = createNfseWith(counted(fake).client, config);
    const producao = createNfseWith(counted(new NfseClientFake({ layout: "nt009" })).client, {
      ...config,
      ambiente: "producao",
    });
    expect((await restrita.emitir(input("in_60"))).status).toBe("emitida");
    expect((await producao.emitir(input("in_60"))).status).toBe("emitida");
    fake.failNextEmit({ kind: "transient" });
    await restrita.emitir(input("in_61"));
    await store.write(K("in_61"), { status: "pendente", desde: OLD(), ...(await dpsOf("in_61")), motivo: "x" });
    expect(await producao.reprocessarPendentes()).toEqual([]);
  });
});

describe("the rest", () => {
  it("masks a CPF, a CNPJ and an e-mail in a text, and leaves DPS ids alone", () => {
    const id = "DPS355030821122233300018100001000000000000001";
    expect(semDados(`CPF 529.982.247-25 / 52998224725, CNPJ 11.222.333/0001-81, ana@example.org, ${id}`)).toBe(
      `CPF *** / ***, CNPJ ***, ***, ${id}`,
    );
  });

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
    const adapter = openRetryStore(store, "producao_restrita");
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
    expect(await openRetryStore(store, "producao").list()).toEqual([]);
  });

  it("refuses a config it cannot use", () => {
    expect(() => createNfse({ ...config, ambiente: "homologacao" as never })).toThrow(NfseError);
    expect(() => createNfse({ ...config, serie: "50000" })).toThrow(/serie/);
    expect(() => createNfse({ ...config, emitente: { ...config.emitente, cnpj: "11.222.333/0001-81" } })).toThrow(
      /cnpj/,
    );
  });
});
