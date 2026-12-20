// The national NFS-e through open-nfse, behind the package's own interface.
//
// Two rules shape every path here:
// 1. One idempotency key never produces two notes. The ledger in `RetryStore` holds each key, and a
//    second call reads the ledger before it sends anything.
// 2. open-nfse's `emitir` is never called in a retry loop. Each call that reaches the POST uses an
//    nDPS. A transient failure becomes `pendente`, and `reprocessarPendentes` sends the same signed
//    DPS again (same `infDPS.Id`, so never a second note).
import {
  Ambiente,
  NfseClient,
  NotFoundError,
  ReceitaRejectionError,
  UnreadableAuthorizedNfseError,
  ValidationError,
  buildDpsId,
  defaultIsTransient,
  gerarDanfse,
  isPendingEmission,
  parseNfseXml,
  type CancelarParams,
  type CancelarResult as OpenCancelarResult,
  type ConsultaConvenioResult,
  type DpsDryRunResult,
  type DpsStatusResult,
  type EmitirParams,
  type EmitirResult as OpenEmitirResult,
  type JustificativaCancelamento,
  type Logger,
  type NfseQueryResult,
  type OpcaoSimplesNacional,
  type PendingEvent,
  type RegimeEspecialTributacao,
  type ReplayItem,
  type RetryStore as OpenRetryStore,
  type ValoresInput,
} from "open-nfse";
import { NfseError, NfseInvalida, NfseRejeitada } from "./errors.js";
import type {
  CancelarResult,
  EmitirInput,
  EmitirResult,
  Nfse,
  NfseConfig,
  NfseLog,
  Nota,
  Pendente,
  Reprocessado,
  RetryStore,
  Servico,
} from "./types.js";

/** An open note older than this, with nothing waiting in the store, is checked against the Sefin. */
const STALE_MS = 10 * 60_000;

/** What the package calls on open-nfse's client. `NfseClient` and `NfseClientFake` both fit it. */
export type Cliente = {
  emitir(params: EmitirParams<"nt009"> & { dryRun: true }): Promise<DpsDryRunResult>;
  emitir(params: EmitirParams<"nt009"> & { dryRun?: false }): Promise<OpenEmitirResult<"nt009">>;
  cancelar(params: CancelarParams): Promise<OpenCancelarResult>;
  replayPendingEvents(store?: OpenRetryStore): Promise<ReplayItem[]>;
  fetchDpsStatus(idDps: string): Promise<DpsStatusResult>;
  fetchByChave(chaveAcesso: string): Promise<NfseQueryResult>;
  consultarConvenio(codigoMunicipio: string): Promise<ConsultaConvenioResult>;
  close(): Promise<void>;
};

/** Creates the issuer. It reads no environment variable: the caller passes every value. */
export function createNfse(config: NfseConfig): Nfse {
  checkConfig(config);
  const client = new NfseClient({
    layout: "nt009",
    ambiente: config.ambiente === "producao" ? Ambiente.Producao : Ambiente.ProducaoRestrita,
    certificado: { pfx: config.certificado.pfx, password: config.certificado.password },
    retryStore: openRetryStore(config.pendentes),
    logger: logger(config.log),
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  });
  return createNfseWith(client, config);
}

/** The issuer on a given client: open-nfse's fake in the tests. */
export function createNfseWith(client: Cliente, config: NfseConfig): Nfse {
  checkConfig(config);
  const store = config.pendentes;
  const openStore = openRetryStore(store);
  const log = (nivel: NfseLog["nivel"], evento: string, dados?: Record<string, unknown>) =>
    config.log?.({ nivel, evento, ...(dados ? { dados } : {}) });
  const { cnpj, codMunicipio } = config.emitente;
  const serie = config.serie;

  async function emitir(input: EmitirInput): Promise<EmitirResult> {
    const key = input.idempotencyKey?.trim();
    if (!key) throw new NfseInvalida("idempotencyKey is empty");
    const params = emitirParams(config, input);

    const existing = await store.reserve(key, { status: "emitindo", desde: Date.now() });
    if (existing) {
      const answer = answerFor(existing, input);
      if (answer) return answer;
      // A refused key the caller asked to try again: take it back.
      await store.write(key, { status: "emitindo", desde: Date.now() });
    }

    // 1. Every offline check (CPF/CNPJ digits, layout rules, the XSD, the CEP) with a placeholder
    //    number. Nothing is sent and no number is used.
    try {
      await client.emitir({ ...params, nDPS: "1", dryRun: true });
    } catch (error) {
      await store.release(key);
      if (defaultIsTransient(error)) {
        log("warn", "nfse.emitir.check_transient", { idempotencyKey: key, erro: errorName(error) });
        return { status: "pendente", motivo: message(error), naFila: false };
      }
      throw mapError(error);
    }

    // 2. The number, and the DPS id that comes with it, in the ledger before the POST: a crash after
    //    this line leaves an id that `reprocessarPendentes` can look up.
    let nDPS: string;
    try {
      nDPS = await config.numeracao.next({ cnpj, serie });
    } catch (error) {
      await store.release(key);
      throw new NfseError("the DPS counter failed", { cause: error });
    }
    const idDps = buildDpsId({ cLocEmi: codMunicipio, tipoInsc: "CNPJ", inscricaoFederal: cnpj, serie, nDPS });
    await store.write(key, { status: "emitindo", desde: Date.now(), idDps });

    // 3. One POST. The checks already ran, so they are skipped here.
    let result: OpenEmitirResult<"nt009">;
    try {
      result = await client.emitir({ ...params, nDPS, dryRun: false, skipValidation: true, skipCepValidation: true });
    } catch (error) {
      if (error instanceof UnreadableAuthorizedNfseError) {
        const nota: Nota = {
          status: "ilegivel",
          idDps,
          chaveAcesso: error.chaveAcesso,
          ...(error.xmlNfse ? { xml: error.xmlNfse } : {}),
        };
        await store.write(key, nota);
        log("error", "nfse.emitir.autorizada_ilegivel", { idempotencyKey: key, chaveAcesso: error.chaveAcesso });
        return { status: "ilegivel", chaveAcesso: error.chaveAcesso, ...(error.xmlNfse ? { xml: error.xmlNfse } : {}) };
      }
      if (error instanceof ReceitaRejectionError) {
        await store.write(key, { status: "rejeitada", codigo: error.codigo, mensagem: error.descricao });
        log("warn", "nfse.emitir.rejeitada", { idempotencyKey: key, codigo: error.codigo });
        throw mapError(error);
      }
      if (defaultIsTransient(error)) {
        // open-nfse catches the POST's transient failures itself, so this is a defect upstream. The
        // note may exist: keep the DPS id, and `reprocessarPendentes` asks the Sefin.
        await store.write(key, { status: "pendente", desde: Date.now(), idDps, motivo: message(error) });
        return { status: "pendente", motivo: message(error), naFila: true };
      }
      // A certificate refused (401, 403) or a local defect: no note was authorized.
      await store.release(key);
      throw mapError(error);
    }

    if (result.status === "ok") {
      const { chaveAcesso, xmlNfse } = result.nfse;
      await store.write(key, { status: "emitida", idDps, chaveAcesso, xml: xmlNfse });
      log("info", "nfse.emitir.emitida", { idempotencyKey: key, chaveAcesso });
      return { status: "emitida", chaveAcesso, xml: xmlNfse };
    }
    const motivo = message(result.error);
    await store.write(key, { status: "pendente", desde: Date.now(), idDps: result.pending.idDps, motivo });
    log("warn", "nfse.emitir.pendente", { idempotencyKey: key, idDps: result.pending.idDps, erro: errorName(result.error) });
    return { status: "pendente", motivo, naFila: true };
  }

  async function cancelar(
    chaveAcesso: string,
    motivo: { codigo: 1 | 2 | 9; texto: string },
  ): Promise<CancelarResult> {
    if (![1, 2, 9].includes(motivo.codigo)) throw new NfseInvalida(`unknown cancellation code ${motivo.codigo}`);
    let result: OpenCancelarResult;
    try {
      result = await client.cancelar({
        chaveAcesso,
        autor: { CNPJ: cnpj },
        cMotivo: String(motivo.codigo) as JustificativaCancelamento,
        xMotivo: motivo.texto,
      });
    } catch (error) {
      if (defaultIsTransient(error)) {
        // Nothing was stored. The Sefin keeps one cancellation per note, so calling again is safe.
        return { status: "pendente", motivo: message(error), naFila: false };
      }
      throw mapError(error);
    }
    if (result.status === "ok") {
      log("info", "nfse.cancelar.cancelada", { chaveAcesso });
      return { status: "cancelada", xmlEvento: result.evento.xmlEvento };
    }
    log("warn", "nfse.cancelar.pendente", { chaveAcesso, erro: errorName(result.error) });
    return { status: "pendente", motivo: message(result.error), naFila: true };
  }

  async function reprocessarPendentes(): Promise<Reprocessado[]> {
    const before = new Map((await openStore.list()).map((entry) => [entry.id, entry]));
    const items = await client.replayPendingEvents(openStore);
    const open = await store.open();
    const keyOf = new Map<string, string>();
    for (const { key, nota } of open) {
      if ((nota.status === "emitindo" || nota.status === "pendente") && nota.idDps) keyOf.set(nota.idDps, key);
    }
    const out: Reprocessado[] = [];
    const settled = new Set<string>();

    for (const item of items) {
      const entry = before.get(item.id);
      if (!entry) continue;
      if (!isPendingEmission(entry)) {
        const chaveAcesso = entry.chaveNfse;
        if (item.status === "success") out.push({ tipo: "cancelamento", chaveAcesso, resultado: "cancelada" });
        else if (item.status === "still_pending")
          out.push({ tipo: "cancelamento", chaveAcesso, resultado: "pendente", motivo: message(item.error) });
        else if (item.status === "failed_permanent")
          out.push({ tipo: "cancelamento", chaveAcesso, resultado: "rejeitada", motivo: message(item.error) });
        continue;
      }
      settled.add(entry.idDps);
      const key = keyOf.get(entry.idDps);
      if (!key) {
        log("warn", "nfse.reprocessar.sem_chave", { idDps: entry.idDps, status: item.status });
        continue;
      }
      out.push(await settleEmission(key, entry.idDps, item));
    }

    // Entries the replay skipped (their `notBefore` is ahead) still wait in the store.
    for (const entry of await openStore.list()) if (isPendingEmission(entry)) settled.add(entry.idDps);

    // Open notes with nothing waiting for them: a crash between the number and the answer, or a
    // pending entry the replay already dropped. Ask the Sefin.
    for (const { key, nota } of open) {
      if (nota.status !== "emitindo" && nota.status !== "pendente") continue;
      if (nota.idDps && settled.has(nota.idDps)) continue;
      if (nota.status === "emitindo" && Date.now() - nota.desde < STALE_MS) continue; // still in flight
      out.push(await reconcile(key, nota));
    }
    return out;
  }

  async function settleEmission(key: string, idDps: string, item: ReplayItem): Promise<Reprocessado> {
    const base = { tipo: "emissao" as const, idempotencyKey: key };
    switch (item.status) {
      case "success_emission": {
        const { chaveAcesso, xmlNfse } = item.emission;
        await store.write(key, { status: "emitida", idDps, chaveAcesso, xml: xmlNfse });
        return { ...base, resultado: "emitida", chaveAcesso };
      }
      case "success_emission_unreadable": {
        const { chaveAcesso, xmlNfse } = item.error;
        await store.write(key, { status: "ilegivel", idDps, chaveAcesso, ...(xmlNfse ? { xml: xmlNfse } : {}) });
        return { ...base, resultado: "ilegivel", chaveAcesso };
      }
      case "still_pending": {
        const motivo = message(item.error);
        await store.write(key, { status: "pendente", desde: Date.now(), idDps, motivo });
        return { ...base, resultado: "pendente", motivo };
      }
      case "failed_permanent": {
        // open-nfse asked `GET /dps/{id}` first: no note came from this DPS.
        const error = item.error;
        const codigo = error instanceof ReceitaRejectionError ? error.codigo : errorName(error);
        await store.write(key, { status: "rejeitada", codigo, mensagem: message(error) });
        return { ...base, resultado: "rejeitada", motivo: message(error) };
      }
      default:
        return { ...base, resultado: "pendente" };
    }
  }

  async function reconcile(key: string, nota: Nota & { status: "emitindo" | "pendente" }): Promise<Reprocessado> {
    const base = { tipo: "emissao" as const, idempotencyKey: key };
    if (!nota.idDps) {
      // The call stopped before it took a number: nothing was sent.
      await store.release(key);
      return { ...base, resultado: "liberada" };
    }
    let status: DpsStatusResult;
    try {
      status = await client.fetchDpsStatus(nota.idDps);
    } catch (error) {
      if (error instanceof NotFoundError) {
        await store.release(key);
        log("info", "nfse.reprocessar.liberada", { idempotencyKey: key, idDps: nota.idDps });
        return { ...base, resultado: "liberada" };
      }
      return { ...base, resultado: "pendente", motivo: message(error) };
    }
    try {
      const found = await client.fetchByChave(status.chaveAcesso);
      await store.write(key, { status: "emitida", idDps: nota.idDps, chaveAcesso: found.chaveAcesso, xml: found.xmlNfse });
      return { ...base, resultado: "emitida", chaveAcesso: found.chaveAcesso };
    } catch (error) {
      if (defaultIsTransient(error)) {
        return { ...base, resultado: "pendente", chaveAcesso: status.chaveAcesso, motivo: message(error) };
      }
      // The note exists and its XML cannot be had: never issue it again.
      await store.write(key, { status: "ilegivel", idDps: nota.idDps, chaveAcesso: status.chaveAcesso });
      return { ...base, resultado: "ilegivel", chaveAcesso: status.chaveAcesso };
    }
  }

  async function pdf(xml: string): Promise<Buffer> {
    try {
      return await gerarDanfse(parseNfseXml(xml));
    } catch (error) {
      throw new NfseInvalida("the XML is not a readable NFS-e", { cause: error });
    }
  }

  async function municipioAderente(codigoMunicipio: string): Promise<boolean> {
    if (!/^\d{7}$/.test(codigoMunicipio)) throw new NfseInvalida("codMunicipio takes 7 digits");
    try {
      const result = await client.consultarConvenio(codigoMunicipio);
      return result.parametrosConvenio?.aderenteEmissorNacional === "1";
    } catch (error) {
      throw mapError(error);
    }
  }

  return { emitir, cancelar, pdf, reprocessarPendentes, municipioAderente, close: () => client.close() };
}

/** The answer a key already in the ledger gives, or `undefined` to issue it again. */
function answerFor(nota: Nota, input: EmitirInput): EmitirResult | undefined {
  switch (nota.status) {
    case "emitida":
      return { status: "emitida", chaveAcesso: nota.chaveAcesso, xml: nota.xml };
    case "ilegivel":
      return { status: "ilegivel", chaveAcesso: nota.chaveAcesso, ...(nota.xml ? { xml: nota.xml } : {}) };
    case "pendente":
      return { status: "pendente", motivo: nota.motivo, naFila: true } satisfies Pendente;
    case "emitindo":
      return { status: "pendente", motivo: "another call is issuing this note", naFila: true };
    case "rejeitada":
      if (input.repetirRejeitada) return undefined;
      throw new NfseRejeitada([{ codigo: nota.codigo, descricao: nota.mensagem }]);
  }
}

function emitirParams(config: NfseConfig, input: EmitirInput): EmitirParams<"nt009"> {
  if (!Number.isFinite(input.valor) || input.valor <= 0) throw new NfseInvalida("valor must be above zero");
  const { emitente, servico } = config;
  const { tomador } = input;
  const documento = "cpf" in tomador.documento ? { CPF: tomador.documento.cpf } : { CNPJ: tomador.documento.cnpj };
  return {
    emitente: {
      cnpj: emitente.cnpj,
      codMunicipio: emitente.codMunicipio,
      ...(emitente.inscricaoMunicipal ? { inscricaoMunicipal: emitente.inscricaoMunicipal } : {}),
      regime: {
        opSimpNac: String(emitente.regime.opSimpNac) as OpcaoSimplesNacional,
        regEspTrib: String(emitente.regime.regEspTrib) as RegimeEspecialTributacao,
      },
    },
    serie: config.serie,
    ...(input.competencia ? { dCompet: input.competencia } : {}),
    servico: { cTribNac: servico.cTribNac, cNBS: servico.cNBS, descricao: servico.descricao },
    valores: valores(input.valor, servico),
    tomador: {
      documento,
      nome: tomador.nome,
      email: tomador.email,
      endereco: {
        codMunicipio: tomador.endereco.codMunicipio,
        cep: tomador.endereco.cep,
        logradouro: tomador.endereco.logradouro,
        numero: tomador.endereco.numero,
        bairro: tomador.endereco.bairro,
        ...(tomador.endereco.complemento ? { complemento: tomador.endereco.complemento } : {}),
      },
    },
  };
}

function valores(valor: number, servico: Servico): ValoresInput {
  const total = servico.totalTributos;
  return {
    vServ: valor,
    ...(servico.aliqIss !== undefined ? { aliqIss: servico.aliqIss } : {}),
    ...(total && "simplesNacional" in total ? { pTotTribSN: total.simplesNacional } : {}),
    ...(total && "federal" in total
      ? { pTotTrib: { pTotTribFed: total.federal, pTotTribEst: total.estadual, pTotTribMun: total.municipal } }
      : {}),
  };
}

function checkConfig(config: NfseConfig): void {
  if (config.ambiente !== "producao" && config.ambiente !== "producao_restrita")
    throw new NfseError(`unknown ambiente: ${String(config.ambiente)}`);
  const serie = Number(config.serie);
  if (!/^\d{1,5}$/.test(config.serie) || serie < 1 || serie > 49999)
    throw new NfseError("serie must be 00001 to 49999");
  if (!/^[0-9A-Z]{12}\d{2}$/.test(config.emitente.cnpj)) throw new NfseError("emitente.cnpj takes 14 characters, no mask");
  if (!/^\d{7}$/.test(config.emitente.codMunicipio)) throw new NfseError("emitente.codMunicipio takes 7 digits");
  if (!config.numeracao || !config.pendentes) throw new NfseError("numeracao and pendentes are required");
}

/** open-nfse's store contract on top of the package's: each entry kept as JSON, its dates revived. */
export function openRetryStore(store: RetryStore): OpenRetryStore {
  return {
    save: (entry) => store.savePending(entry.id, JSON.stringify(entry)),
    async list() {
      return (await store.listPending()).map(({ data }) => revive(JSON.parse(data) as Record<string, unknown>));
    },
    delete: (id) => store.deletePending(id),
  };
}

function revive(entry: Record<string, unknown>): PendingEvent {
  for (const field of ["firstAttemptAt", "lastAttemptAt", "notBefore"]) {
    const value = entry[field];
    if (typeof value === "string") entry[field] = new Date(value);
  }
  return entry as unknown as PendingEvent;
}

function logger(log: NfseConfig["log"]): Logger {
  const to = (nivel: NfseLog["nivel"]) => (evento: string, dados?: Record<string, unknown>) =>
    log?.({ nivel, evento, ...(dados ? { dados } : {}) });
  return { debug: to("debug"), info: to("info"), warn: to("warn"), error: to("error") };
}

function mapError(error: unknown): Error {
  if (error instanceof NfseError) return error;
  if (error instanceof ReceitaRejectionError) {
    return new NfseRejeitada(
      error.mensagens.map((m) => ({
        codigo: m.codigo,
        descricao: m.descricao,
        ...(m.complemento ? { complemento: m.complemento } : {}),
      })),
      { cause: error },
    );
  }
  if (error instanceof ValidationError) return new NfseInvalida(message(error), { cause: error });
  return new NfseError(message(error), { cause: error });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
