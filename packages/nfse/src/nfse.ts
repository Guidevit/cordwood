// The national NFS-e through open-nfse, behind the package's own interface.
//
// Two rules shape every path here:
// 1. One idempotency key never produces two notes. The ledger in `RetryStore` holds each key, and a
//    second call reads the ledger before it sends anything. Once the POST may have started, the key
//    is freed only on a proven refusal: every unclear outcome stays `pendente` with its DPS id.
// 2. open-nfse's `emitir` is never called in a retry loop. Each call that reaches the POST uses an
//    nDPS. A transient failure becomes `pendente`, and `reprocessarPendentes` sends the same signed
//    DPS again (same `infDPS.Id`, so never a second note).
import {
  Ambiente as OpenAmbiente,
  ForbiddenError,
  HttpStatusError,
  InvalidCepError,
  InvalidCnpjError,
  InvalidCpfError,
  NfseClient,
  NotFoundError,
  ReceitaRejectionError,
  RuleViolationError,
  UnauthorizedError,
  UnreadableAuthorizedNfseError,
  ValidationError,
  XsdValidationError,
  buildDpsId,
  defaultIsTransient,
  gerarDanfse,
  isPendingEmission,
  parseNfseXml,
  type CancelarParams,
  type CancelarResult as OpenCancelarResult,
  type CepValidator,
  type ConsultaConvenioResult,
  type DpsDryRunResult,
  type DpsStatusResult,
  type EmitirParams,
  type EmitirResult as OpenEmitirResult,
  type IbsCbsInputNt009,
  type IndicadorFinal,
  type JustificativaCancelamento,
  type Logger,
  type NfseQueryResult,
  type OpcaoSimplesNacional,
  type PendingEvent,
  type RegimeApuracaoSimplesNacional,
  type RegimeEspecialTributacao,
  type ReplayItem,
  type RetryStore as OpenRetryStore,
  type TipoOperacao,
  type ValoresInput,
} from "open-nfse";
import { NfseError, NfseInvalida, NfseRejeitada } from "./errors.js";
import type {
  Ambiente,
  CancelarResult,
  CepCheck,
  EmitirInput,
  EmitirResult,
  IbsCbs,
  Nfse,
  NfseConfig,
  NfseLog,
  Nota,
  Pendente,
  Reprocessado,
  RetryStore,
  Servico,
} from "./types.js";

/**
 * An open note older than this, with nothing waiting in the store, is checked against the Sefin.
 * Younger, it may still be in flight, or the Sefin may not show it yet.
 */
const STALE_MS = 10 * 60_000;

/**
 * Answers that do not prove the DPS was refused: `UNKNOWN` is an error body open-nfse could not
 * read, and E0014 (series and number already exist) on a first POST can mean the note is there.
 */
const UNCLEAR_REJECTIONS = new Set(["UNKNOWN", "E0014"]);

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
    ambiente: config.ambiente === "producao" ? OpenAmbiente.Producao : OpenAmbiente.ProducaoRestrita,
    certificado: { pfx: config.certificado.pfx, password: config.certificado.password },
    retryStore: openRetryStore(config.pendentes, config.ambiente),
    logger: logger(config.log),
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  });
  return createNfseWith(client, config);
}

/** The issuer on a given client: open-nfse's fake in the tests. */
export function createNfseWith(client: Cliente, config: NfseConfig): Nfse {
  checkConfig(config);
  const { ambiente, serie } = config;
  const { cnpj, codMunicipio } = config.emitente;
  // Each environment has its own keys in the same store.
  const ledger = scopedLedger(config.pendentes, ambiente);
  const openStore = openRetryStore(config.pendentes, ambiente);
  const cep = cepOptions(config.validarCep);
  const log = (nivel: NfseLog["nivel"], evento: string, dados?: Record<string, unknown>) =>
    config.log?.({ nivel, evento, ...(dados ? { dados } : {}) });

  async function emitir(input: EmitirInput): Promise<EmitirResult> {
    const key = input.idempotencyKey?.trim();
    if (!key) throw new NfseInvalida("idempotencyKey is empty", "idempotencyKey");
    const params = emitirParams(config, input);

    const existing = await ledger.reserve(key, { status: "emitindo", desde: Date.now() });
    if (existing) {
      const answer = answerFor(existing, input);
      if (answer) return answer;
      // A refused key the caller asked to try again. First make sure no note of this key came of
      // it. A note of another DPS with the same id is not ours: the key goes on to a new number.
      if (existing.status === "rejeitada" && existing.idDps) {
        const found = await lookUp(key, existing.idDps, existing.dhEmi);
        if (found !== "none" && found !== "foreign") return found;
      }
      if (!(await ledger.take(key, "rejeitada", { status: "emitindo", desde: Date.now() })))
        return { status: "pendente", motivo: "in_flight", naFila: true };
    }

    // 1. Every offline check (CPF/CNPJ digits, layout rules, the XSD, the CEP) with a placeholder
    //    number. Nothing is sent and no number is used.
    try {
      await client.emitir({ ...params, ...cep, nDPS: "1", dryRun: true });
    } catch (error) {
      await ledger.release(key);
      const unavailable = error instanceof InvalidCepError && error.reason === "api_unavailable";
      if (unavailable || defaultIsTransient(error)) {
        const motivo = unavailable ? "cep:api_unavailable" : errorName(error);
        log("warn", "nfse.emitir.check_unavailable", { idempotencyKey: key, motivo });
        return { status: "pendente", motivo, naFila: false };
      }
      throw mapError(error);
    }

    // 2. The number, and the DPS id that comes with it, in the ledger before the POST: a crash after
    //    this line leaves an id that `reprocessarPendentes` can look up.
    let nDPS: string;
    try {
      nDPS = await config.numeracao.next({ ambiente, cnpj, serie });
    } catch {
      await ledger.release(key);
      throw new NfseError("the DPS counter failed");
    }
    const idDps = buildDpsId({ cLocEmi: codMunicipio, tipoInsc: "CNPJ", inscricaoFederal: cnpj, serie, nDPS });
    // The XML carries the issue time to the second: choose it here and keep it beside the id.
    const dhEmi = Math.floor(Date.now() / 1000) * 1000;
    await ledger.write(key, { status: "emitindo", desde: Date.now(), idDps, dhEmi });

    // 3. One POST. The checks already ran, so they are skipped here.
    let result: OpenEmitirResult<"nt009">;
    try {
      result = await client.emitir({
        ...params,
        nDPS,
        dhEmi: new Date(dhEmi),
        dryRun: false,
        skipValidation: true,
        skipCepValidation: true,
      });
    } catch (error) {
      if (error instanceof UnreadableAuthorizedNfseError) {
        const xml = error.xmlNfse ? { xml: error.xmlNfse } : {};
        await ledger.write(key, { status: "ilegivel", idDps, chaveAcesso: error.chaveAcesso, ...xml });
        log("error", "nfse.emitir.autorizada_ilegivel", { idempotencyKey: key, chaveAcesso: error.chaveAcesso });
        return { status: "ilegivel", chaveAcesso: error.chaveAcesso, ...xml };
      }
      if (error instanceof ReceitaRejectionError && !UNCLEAR_REJECTIONS.has(error.codigo)) {
        await ledger.write(key, { status: "rejeitada", codigo: error.codigo, idDps, dhEmi });
        log("warn", "nfse.emitir.rejeitada", { idempotencyKey: key, codigo: error.codigo });
        throw mapError(error);
      }
      if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
        // The Sefin refused the certificate itself (401, 403): the DPS was never processed.
        await ledger.release(key);
        throw mapError(error);
      }
      // Anything else proves nothing: a timeout whose pending entry could not be saved, a 408 or
      // 409 from a gateway, an unclear body. The note may exist, so the key keeps its DPS id and
      // `reprocessarPendentes` asks the Sefin before anything is sent again.
      const motivo = motivoOf(error);
      await ledger.write(key, { status: "pendente", desde: Date.now(), idDps, dhEmi, motivo });
      log("warn", "nfse.emitir.incerta", { idempotencyKey: key, idDps, motivo });
      return { status: "pendente", motivo, naFila: true };
    }

    if (result.status === "ok") {
      const { chaveAcesso, xmlNfse } = result.nfse;
      await ledger.write(key, { status: "emitida", idDps, chaveAcesso, xml: xmlNfse });
      log("info", "nfse.emitir.emitida", { idempotencyKey: key, chaveAcesso });
      return { status: "emitida", chaveAcesso, xml: xmlNfse };
    }
    const motivo = motivoOf(result.error);
    await ledger.write(key, { status: "pendente", desde: Date.now(), idDps: result.pending.idDps, dhEmi, motivo });
    log("warn", "nfse.emitir.pendente", { idempotencyKey: key, idDps: result.pending.idDps, motivo });
    return { status: "pendente", motivo, naFila: true };
  }

  /**
   * The note this key's DPS became, if the Sefin has one: recorded under `key`. `none` when the
   * Sefin has no note for the id. `foreign` when it has one from another DPS with the same id (a
   * number used twice): that note belongs to someone else, and it is never recorded or returned.
   */
  async function lookUp(key: string, idDps: string, dhEmi: number | undefined): Promise<EmitirResult | "none" | "foreign"> {
    let status: DpsStatusResult;
    try {
      status = await client.fetchDpsStatus(idDps);
    } catch (error) {
      if (error instanceof NotFoundError) return "none";
      return { status: "pendente", motivo: motivoOf(error), naFila: false };
    }
    let found: NfseQueryResult;
    try {
      found = await client.fetchByChave(status.chaveAcesso);
    } catch (error) {
      if (defaultIsTransient(error)) return { status: "pendente", motivo: motivoOf(error), naFila: false };
      // A note exists for the id, but it cannot be read, so it cannot be shown to be this key's.
      log("error", "nfse.dps.nao_verificada", { idempotencyKey: key, idDps, motivo: motivoOf(error) });
      return { status: "pendente", motivo: "unverified", naFila: false };
    }
    const issuedAt = found.nfse.infNFSe.DPS.infDPS.dhEmi;
    if (dhEmi === undefined || !(issuedAt instanceof Date) || issuedAt.getTime() !== dhEmi) {
      log("error", "nfse.dps.de_outra_nota", { idempotencyKey: key, idDps });
      return "foreign";
    }
    await ledger.write(key, { status: "emitida", idDps, chaveAcesso: found.chaveAcesso, xml: found.xmlNfse });
    return { status: "emitida", chaveAcesso: found.chaveAcesso, xml: found.xmlNfse };
  }

  async function cancelar(
    chaveAcesso: string,
    motivo: { codigo: 1 | 2 | 9; texto: string },
  ): Promise<CancelarResult> {
    if (![1, 2, 9].includes(motivo.codigo)) throw new NfseInvalida(`unknown cancellation code ${motivo.codigo}`, "cMotivo");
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
        return { status: "pendente", motivo: motivoOf(error), naFila: false };
      }
      throw mapError(error);
    }
    if (result.status === "ok") {
      log("info", "nfse.cancelar.cancelada", { chaveAcesso });
      return { status: "cancelada", xmlEvento: result.evento.xmlEvento };
    }
    const why = motivoOf(result.error);
    log("warn", "nfse.cancelar.pendente", { chaveAcesso, motivo: why });
    return { status: "pendente", motivo: why, naFila: true };
  }

  async function reprocessarPendentes(): Promise<Reprocessado[]> {
    const before = new Map((await openStore.list()).map((entry) => [entry.id, entry]));
    const items = await client.replayPendingEvents(openStore);
    const open = await ledger.open();
    const keyOf = new Map<string, { key: string; nota: Nota }>();
    for (const entry of open) {
      const { nota } = entry;
      if ((nota.status === "emitindo" || nota.status === "pendente") && nota.idDps) keyOf.set(nota.idDps, entry);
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
          out.push({ tipo: "cancelamento", chaveAcesso, resultado: "pendente", motivo: motivoOf(item.error) });
        else if (item.status === "failed_permanent")
          out.push({ tipo: "cancelamento", chaveAcesso, resultado: "rejeitada", motivo: motivoOf(item.error) });
        continue;
      }
      settled.add(entry.idDps);
      const owner = keyOf.get(entry.idDps);
      if (!owner) {
        log("warn", "nfse.reprocessar.sem_chave", { idDps: entry.idDps, status: item.status });
        continue;
      }
      out.push(await settleEmission(owner.key, owner.nota, entry.idDps, item));
    }

    // Entries the replay skipped (their `notBefore` is ahead) still wait in the store.
    for (const entry of await openStore.list()) if (isPendingEmission(entry)) settled.add(entry.idDps);

    // Open notes with nothing waiting for them: a crash between the number and the answer, an
    // unclear answer, or a pending entry that could not be saved. Ask the Sefin once they are old
    // enough that a note the Sefin made would show.
    for (const { key, nota } of open) {
      if (nota.status !== "emitindo" && nota.status !== "pendente") continue;
      if (nota.idDps && settled.has(nota.idDps)) continue;
      if (Date.now() - nota.desde < STALE_MS) continue;
      out.push(await reconcile(key, nota));
    }
    return out;
  }

  async function settleEmission(key: string, nota: Nota, idDps: string, item: ReplayItem): Promise<Reprocessado> {
    const base = { tipo: "emissao" as const, idempotencyKey: key };
    switch (item.status) {
      case "success_emission": {
        const { chaveAcesso, xmlNfse } = item.emission;
        await ledger.write(key, { status: "emitida", idDps, chaveAcesso, xml: xmlNfse });
        return { ...base, resultado: "emitida", chaveAcesso };
      }
      case "success_emission_unreadable": {
        const { chaveAcesso, xmlNfse } = item.error;
        await ledger.write(key, { status: "ilegivel", idDps, chaveAcesso, ...(xmlNfse ? { xml: xmlNfse } : {}) });
        return { ...base, resultado: "ilegivel", chaveAcesso };
      }
      case "still_pending": {
        const motivo = motivoOf(item.error);
        await ledger.write(key, { status: "pendente", desde: Date.now(), idDps, dhEmi: dhEmiOf(nota), motivo });
        return { ...base, resultado: "pendente", motivo };
      }
      case "failed_permanent": {
        // open-nfse asked `GET /dps/{id}` first: no note came from this DPS. With E0014, the id's
        // note is another DPS's (a number used twice), so the key is free for a new number.
        const codigo = motivoOf(item.error);
        if (codigo === "E0014") {
          await ledger.release(key);
          log("error", "nfse.dps.de_outra_nota", { idempotencyKey: key, idDps });
          return { ...base, resultado: "liberada", motivo: codigo };
        }
        await ledger.write(key, { status: "rejeitada", codigo, idDps, dhEmi: dhEmiOf(nota) });
        return { ...base, resultado: "rejeitada", motivo: codigo };
      }
      default:
        return { ...base, resultado: "pendente" };
    }
  }

  async function reconcile(key: string, nota: Nota & { status: "emitindo" | "pendente" }): Promise<Reprocessado> {
    const base = { tipo: "emissao" as const, idempotencyKey: key };
    if (!nota.idDps) {
      // The call stopped before it took a number: nothing was sent.
      await ledger.release(key);
      return { ...base, resultado: "liberada" };
    }
    const found = await lookUp(key, nota.idDps, nota.dhEmi);
    if (found === "none" || found === "foreign") {
      await ledger.release(key);
      log("info", "nfse.reprocessar.liberada", { idempotencyKey: key, idDps: nota.idDps });
      return { ...base, resultado: "liberada", ...(found === "foreign" ? { motivo: "foreign_note" } : {}) };
    }
    if (found.status === "pendente") return { ...base, resultado: "pendente", motivo: found.motivo };
    return { ...base, resultado: found.status, chaveAcesso: found.chaveAcesso };
  }

  async function pdf(xml: string): Promise<Buffer> {
    try {
      return await gerarDanfse(parseNfseXml(xml));
    } catch {
      throw new NfseInvalida("the XML is not a readable NFS-e", "xml");
    }
  }

  async function municipioAderente(codigoMunicipio: string): Promise<boolean> {
    if (!/^\d{7}$/.test(codigoMunicipio)) throw new NfseInvalida("codMunicipio takes 7 digits", "codMunicipio");
    try {
      const result = await client.consultarConvenio(codigoMunicipio);
      return result.parametrosConvenio?.aderenteEmissorNacional === "1";
    } catch (error) {
      throw mapError(error);
    }
  }

  return { emitir, cancelar, pdf, reprocessarPendentes, municipioAderente, close: () => client.close() };
}

function dhEmiOf(nota: Nota): number {
  return (nota.status === "emitindo" || nota.status === "pendente" || nota.status === "rejeitada") && nota.dhEmi
    ? nota.dhEmi
    : 0;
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
      return { status: "pendente", motivo: "in_flight", naFila: true };
    case "rejeitada":
      if (input.repetirRejeitada) return undefined;
      throw new NfseRejeitada([{ codigo: nota.codigo, descricao: "refused before; pass repetirRejeitada to try again" }]);
  }
}

/** The package's store as seen by one environment: every key carries the environment's prefix. */
function scopedLedger(store: RetryStore, ambiente: Ambiente) {
  const prefix = `${ambiente}/`;
  return {
    reserve: (key: string, nota: Nota) => store.reserve(prefix + key, nota),
    write: (key: string, nota: Nota) => store.write(prefix + key, nota),
    take: (key: string, from: Nota["status"], nota: Nota) => store.take(prefix + key, from, nota),
    release: (key: string) => store.release(prefix + key),
    async open() {
      return (await store.open())
        .filter(({ key }) => key.startsWith(prefix))
        .map(({ key, nota }) => ({ key: key.slice(prefix.length), nota }));
    },
  };
}

function emitirParams(config: NfseConfig, input: EmitirInput): EmitirParams<"nt009"> {
  if (!Number.isFinite(input.valor) || input.valor <= 0) throw new NfseInvalida("valor must be above zero", "valor");
  const { emitente, servico } = config;
  const { tomador } = input;
  const documento = "cpf" in tomador.documento ? { CPF: tomador.documento.cpf } : { CNPJ: tomador.documento.cnpj };
  const { regApTribSN } = emitente.regime;
  return {
    emitente: {
      cnpj: emitente.cnpj,
      codMunicipio: emitente.codMunicipio,
      ...(emitente.inscricaoMunicipal ? { inscricaoMunicipal: emitente.inscricaoMunicipal } : {}),
      regime: {
        opSimpNac: String(emitente.regime.opSimpNac) as OpcaoSimplesNacional,
        regEspTrib: String(emitente.regime.regEspTrib) as RegimeEspecialTributacao,
        ...(regApTribSN ? { regApTribSN: String(regApTribSN) as RegimeApuracaoSimplesNacional } : {}),
      },
    },
    serie: config.serie,
    ...(input.competencia ? { dCompet: input.competencia } : {}),
    servico: { cTribNac: servico.cTribNac, cNBS: servico.cNBS, descricao: servico.descricao },
    valores: valores(input.valor, servico),
    ...(servico.ibsCbs ? { ibsCbs: ibsCbs(servico.ibsCbs) } : {}),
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

function ibsCbs(group: IbsCbs): IbsCbsInputNt009 {
  return {
    classificacao: {
      CST: group.cst,
      cClassTrib: group.cClassTrib,
      ...(group.cCredPres ? { cCredPres: group.cCredPres } : {}),
      ...(group.tributacaoRegular
        ? { tributacaoRegular: { CSTReg: group.tributacaoRegular.cst, cClassTribReg: group.tributacaoRegular.cClassTrib } }
        : {}),
    },
    indFinal: (group.consumidorFinal ? "1" : "0") as IndicadorFinal,
    cIndOp: group.cIndOp,
    ...(group.tpOper ? { tpOper: String(group.tpOper) as TipoOperacao } : {}),
  };
}

/** The CEP check open-nfse runs in the dry run, as the config asks. */
function cepOptions(check: CepCheck | false | undefined): { skipCepValidation?: true; cepValidator?: CepValidator } {
  if (check === false) return { skipCepValidation: true };
  if (!check) return {};
  return {
    cepValidator: {
      async validate(cep) {
        let exists: boolean;
        try {
          exists = await check(cep);
        } catch {
          throw new InvalidCepError(cep, "api_unavailable");
        }
        if (!exists) throw new InvalidCepError(cep, "not_found");
        return { cep };
      },
    },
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
  const { opSimpNac, regApTribSN } = config.emitente.regime;
  if (opSimpNac === 3 && !regApTribSN) throw new NfseError("ME/EPP (opSimpNac 3) needs regime.regApTribSN (E0166)");
  if (opSimpNac !== 3 && regApTribSN) throw new NfseError("regime.regApTribSN is only for ME/EPP (E0162)");
  if (config.ibsCbsObrigatorio && !config.servico.ibsCbs)
    throw new NfseError("ibsCbsObrigatorio is set and servico.ibsCbs is missing");
  const group = config.servico.ibsCbs;
  if (group && (typeof group.consumidorFinal !== "boolean" || !/^\d{6}$/.test(group.cIndOp ?? "")))
    throw new NfseError("servico.ibsCbs needs consumidorFinal and a 6-digit cIndOp");
  if (!config.numeracao || !config.pendentes) throw new NfseError("numeracao and pendentes are required");
}

/**
 * open-nfse's store contract on top of the package's: each entry kept as JSON under the
 * environment's prefix, its dates revived.
 */
export function openRetryStore(store: RetryStore, ambiente: Ambiente): OpenRetryStore {
  const prefix = `${ambiente}/`;
  return {
    save: (entry) => store.savePending(prefix + entry.id, JSON.stringify(entry)),
    async list() {
      return (await store.listPending())
        .filter(({ id }) => id.startsWith(prefix))
        .map(({ data }) => revive(JSON.parse(data) as Record<string, unknown>));
    },
    delete: (id) => store.deletePending(prefix + id),
  };
}

function revive(entry: Record<string, unknown>): PendingEvent {
  for (const field of ["firstAttemptAt", "lastAttemptAt", "notBefore"]) {
    const value = entry[field];
    if (typeof value === "string") entry[field] = new Date(value);
  }
  return entry as unknown as PendingEvent;
}

/** open-nfse's log, with any CPF, CNPJ or e-mail in a text masked. */
function logger(log: NfseConfig["log"]): Logger {
  const to = (nivel: NfseLog["nivel"]) => (evento: string, dados?: Record<string, unknown>) =>
    log?.({ nivel, evento, ...(dados ? { dados: masked(dados) } : {}) });
  return { debug: to("debug"), info: to("info"), warn: to("warn"), error: to("error") };
}

function masked(dados: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(dados).map(([k, v]) => [k, typeof v === "string" ? semDados(v) : v instanceof Error ? errorName(v) : v]),
  );
}

// A CPF or a CNPJ (numeric or alphanumeric), with or without its mask, standing alone, and an e-mail.
const CPF = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;
const CNPJ = /\b[0-9A-Z]{2}\.?[0-9A-Z]{3}\.?[0-9A-Z]{3}\/?[0-9A-Z]{4}-?\d{2}\b/g;
const EMAIL = /[^\s@'"<>,;()]+@[^\s@'"<>,;()]+\.[A-Za-z]{2,}/g;

/** Masks the personal data a text may carry. DPS ids and access keys are longer runs and stay. */
export function semDados(text: string): string {
  return text.replace(EMAIL, "***").replace(CNPJ, "***").replace(CPF, "***");
}

/** A failure as a short code: the Receita's code, an HTTP status, or the error's class. */
function motivoOf(error: unknown): string {
  if (error instanceof ReceitaRejectionError) return error.codigo;
  if (error instanceof HttpStatusError) return `http_${error.status}`;
  return errorName(error);
}

/** An inner error as the package's own, with no personal data and no `cause`. */
function mapError(error: unknown): Error {
  if (error instanceof NfseError) return error;
  if (error instanceof ReceitaRejectionError) {
    return new NfseRejeitada(error.mensagens.map((m) => ({ codigo: m.codigo, descricao: semDados(m.descricao) })));
  }
  if (error instanceof InvalidCpfError) return new NfseInvalida(`a CPF failed its check (${error.reason})`, `cpf:${error.reason}`);
  if (error instanceof InvalidCnpjError) return new NfseInvalida(`a CNPJ failed its check (${error.reason})`, `cnpj:${error.reason}`);
  if (error instanceof InvalidCepError) return new NfseInvalida(`a CEP failed its check (${error.reason})`, `cep:${error.reason}`);
  if (error instanceof RuleViolationError) {
    return new NfseInvalida(`the DPS breaks rule ${error.rule ?? "of the layout"}`, error.rule ?? "rule");
  }
  if (error instanceof XsdValidationError) return new NfseInvalida("the DPS fails the XML schema", "xsd");
  if (error instanceof ValidationError) return new NfseInvalida(`the DPS failed a check (${error.name})`, error.name);
  if (error instanceof HttpStatusError) return new NfseError(`the Sefin answered ${error.status}`);
  return new NfseError(`the request failed (${errorName(error)})`);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
