// The package's own types. None of them comes from open-nfse, so the library inside can be replaced
// without changing an app that uses `@cordwood/nfse`.

/** The A1 certificate (ICP-Brasil) as a PKCS#12 file and its password, both from a secret manager. */
export type Certificado = { pfx: Buffer; password: string };

export type Emitente = {
  /** 14 characters, no mask. An alphanumeric CNPJ is accepted (IN RFB 2.229/2024). */
  cnpj: string;
  /** IBGE code of the issuing municipality, 7 digits. */
  codMunicipio: string;
  inscricaoMunicipal?: string;
  /**
   * `opSimpNac`: 1 not in the Simples Nacional, 2 MEI, 3 ME/EPP.
   * `regEspTrib`: 0 none, 1 cooperative, 2 estimate, 3 municipal microenterprise, 4 notary,
   * 5 self-employed professional, 6 professional partnership, 9 other.
   * `regApTribSN`, required for ME/EPP and refused for the others (E0166, E0162): 1 federal and
   * municipal taxes through the Simples Nacional, 2 federal through it and municipal outside,
   * 3 both outside.
   */
  regime: { opSimpNac: 1 | 2 | 3; regEspTrib: number; regApTribSN?: 1 | 2 | 3 };
};

/** The one service the company sells, as the first version issues a single service per company. */
export type Servico = {
  /** National service code (LC 116 and its annex), 6 digits. */
  cTribNac: string;
  /** NBS code, 9 digits. */
  cNBS: string;
  /** The text the note shows. */
  descricao: string;
  /**
   * ISS rate in percent (2.5 means 2.5 %). Leave it out when the municipality is in the national
   * system: the system then fills the rate the municipality configured.
   */
  aliqIss?: number;
  /**
   * The approximate share of taxes the note shows (Lei da Transparência), in percent. Rules E0710 to
   * E0713 decide which form a regime takes:
   * - MEI (`opSimpNac` 2): leave it out.
   * - ME/EPP (`opSimpNac` 3): `{ simplesNacional }`, the Simples Nacional rate.
   * - Not in the Simples Nacional (`opSimpNac` 1): `{ federal, estadual, municipal }`.
   */
  totalTributos?: { simplesNacional: number } | { federal: number; estadual: number; municipal: number };
  /** The IBS/CBS group of the note. Required when `NfseConfig.ibsCbsObrigatorio` is set. */
  ibsCbs?: IbsCbs;
};

/**
 * The IBS/CBS group (`IBSCBS`) for a service sold in Brazil. The package computes no tax: the
 * codes go as given. With this group, `cNBS` is required (E0322).
 */
export type IbsCbs = {
  /** CST of IBS/CBS, 3 digits. */
  cst: string;
  /** Tax classification, 6 digits, in the CST's group (E0959). */
  cClassTrib: string;
  /** Presumed credit code, 2 digits. */
  cCredPres?: string;
  /** Regular taxation (`gTribRegular`). */
  tributacaoRegular?: { cst: string; cClassTrib: string };
  /**
   * The customer is the final consumer. Required: once the group is sent, every field the
   * official notice of 29/10/2026 asks for must be there, and the schema lets this one through.
   */
  consumidorFinal: boolean;
  /** Operation indicator (`cIndOp`), 6 digits. Required for the same reason. */
  cIndOp: string;
  /** Operation type (`tpOper`), 1 to 5. */
  tpOper?: 1 | 2 | 3 | 4 | 5;
};

/**
 * Checks one CEP. Resolves `true` when it exists and `false` when it does not. Throw when the
 * service behind it is unreachable: `emitir` then answers `pendente`.
 */
export type CepCheck = (cep: string) => Promise<boolean>;

/** A national address. */
export type Endereco = {
  /** IBGE code, 7 digits. */
  codMunicipio: string;
  /** 8 digits, no mask. */
  cep: string;
  logradouro: string;
  numero: string;
  bairro: string;
  complemento?: string;
};

/**
 * The customer who pays. Rule E0239 of layout 1.02 asks for the document and the address when
 * IBS/CBS applies, so both are always required here.
 */
export type Tomador = {
  documento: { cpf: string } | { cnpj: string };
  nome: string;
  email: string;
  endereco: Endereco;
};

export type Ambiente = "producao" | "producao_restrita";

/** Where the next DPS number comes from, per environment, company and series. */
export interface DpsCounter {
  /**
   * Returns the next number of the series: 1 to 15 digits, no leading zero. It must be atomic
   * for one `{ ambiente, cnpj, serie }`: two calls never return the same number. Each environment
   * counts apart.
   */
  next(scope: { ambiente: Ambiente; cnpj: string; serie: string }): Promise<string>;
}

/**
 * What the package knows about one idempotency key. Only `emitindo` and `pendente` are open: the
 * others are final.
 */
export type Nota =
  /**
   * A call holds the key. `idDps` and `dhEmi` are set once the DPS has its number. `desde` and
   * `dhEmi` are epoch ms. `dhEmi` is the DPS's issue time: a note found by `idDps` is this key's
   * only if its embedded DPS has the same `dhEmi`, since the id alone repeats when a number is
   * used twice.
   */
  | { status: "emitindo"; desde: number; idDps?: string; dhEmi?: number }
  /**
   * The answer is unknown: a timeout, an unclear answer, a failure after the POST started. It
   * waits for `reprocessarPendentes`. `motivo` is an error name or a code, never a message.
   */
  | { status: "pendente"; desde: number; idDps: string; dhEmi: number; motivo: string }
  | { status: "emitida"; idDps: string; chaveAcesso: string; xml: string }
  /** Authorized, but the answer could not be read. Never issued again. */
  | { status: "ilegivel"; idDps: string; chaveAcesso: string; xml?: string }
  /** Refused by the Receita. Issued again only when the caller asks with `repetirRejeitada`. */
  | { status: "rejeitada"; codigo: string; idDps?: string; dhEmi?: number };

/**
 * The package's persistence besides the counter. It holds two things:
 *
 * 1. The ledger of notes by idempotency key (`reserve`, `write`, `release`, `open`).
 * 2. The requests that failed for a transient reason, each an opaque string the package wrote
 *    (`savePending`, `listPending`, `deletePending`).
 *
 * Every write is idempotent: `write` and `savePending` replace, a delete of a missing id does nothing.
 */
export interface RetryStore {
  /**
   * Stores `nota` under `key` only if the key holds nothing, in one atomic step. Returns
   * `undefined` when this call stored it, or the note the key already holds.
   */
  reserve(key: string, nota: Nota): Promise<Nota | undefined>;
  write(key: string, nota: Nota): Promise<void>;
  /**
   * Replaces the key's note with `nota` only while its status is still `from`, in one atomic step.
   * Resolves `true` when it replaced it.
   */
  take(key: string, from: Nota["status"], nota: Nota): Promise<boolean>;
  release(key: string): Promise<void>;
  /** Every key whose note is `emitindo` or `pendente`. The package keys each one by environment. */
  open(): Promise<{ key: string; nota: Nota }[]>;

  savePending(id: string, data: string): Promise<void>;
  listPending(): Promise<{ id: string; data: string }[]>;
  deletePending(id: string): Promise<void>;
}

/**
 * One event for the app's log. It never carries the certificate or its password, and a CPF, CNPJ
 * or e-mail in a text is masked.
 */
export type NfseLog = {
  nivel: "debug" | "info" | "warn" | "error";
  evento: string;
  dados?: Record<string, unknown>;
};

export type NfseConfig = {
  /**
   * `producao_restrita` is the test environment. The ledger, the pending requests and the counter
   * keep each environment apart, so a note tested in one never counts in the other.
   */
  ambiente: Ambiente;
  /** From the secret manager, never from source. */
  certificado: Certificado;
  emitente: Emitente;
  /** API series, 00001 to 49999. */
  serie: string;
  servico: Servico;
  /** Next nDPS per (cnpj, serie). Must be atomic. */
  numeracao: DpsCounter;
  /** The ledger of notes and the emissions that failed for a transient reason. */
  pendentes: RetryStore;
  log?: (event: NfseLog) => void;
  /** How long one request to the Sefin may take. Default 60 s. */
  timeoutMs?: number;
  /**
   * How a CEP is checked before the DPS is sent. Default: open-nfse's lookup on ViaCEP. Pass your
   * own check, or `false` to skip it.
   */
  validarCep?: CepCheck | false;
  /** Refuse to start without `servico.ibsCbs`. Set it once IBS/CBS is mandatory for the company. */
  ibsCbsObrigatorio?: boolean;
};

export type EmitirInput = {
  /** The Stripe invoice id. The same key never produces two notes. */
  idempotencyKey: string;
  /** In reais, e.g. 199.9. */
  valor: number;
  tomador: Tomador;
  /** Month of the service. Default: today. */
  competencia?: Date;
  /** Try again a key the Receita refused before, after the data was fixed. */
  repetirRejeitada?: true;
};

export type Emitida = { status: "emitida"; chaveAcesso: string; xml: string };
/** The note exists, but its answer could not be read: store the key and never issue it again. */
export type Ilegivel = { status: "ilegivel"; chaveAcesso: string; xml?: string };
/**
 * Not issued yet. With `naFila`, `reprocessarPendentes` finishes it. Without it, nothing was sent
 * and no number was used: call `emitir` again later with the same key. `motivo` is an error name
 * or a code.
 */
export type Pendente = { status: "pendente"; motivo: string; naFila: boolean };

export type EmitirResult = Emitida | Ilegivel | Pendente;

export type CancelarResult =
  | { status: "cancelada"; xmlEvento: string }
  | Pendente;

/** What one run of `reprocessarPendentes` did. */
export type Reprocessado =
  | {
      tipo: "emissao";
      idempotencyKey: string;
      /**
       * `liberada`: the Sefin has no note for this DPS and nothing waits for it. The key is free:
       * call `emitir` again with it.
       */
      resultado: "emitida" | "ilegivel" | "pendente" | "rejeitada" | "liberada";
      chaveAcesso?: string;
      motivo?: string;
    }
  | {
      tipo: "cancelamento";
      chaveAcesso: string;
      resultado: "cancelada" | "pendente" | "rejeitada";
      motivo?: string;
    };

export type Nfse = {
  /** Issues the note for one payment, once per `idempotencyKey`. */
  emitir(input: EmitirInput): Promise<EmitirResult>;
  /** Cancels an issued note (event 101101). Code 1 issue error, 2 service not provided, 9 other. */
  cancelar(chaveAcesso: string, motivo: { codigo: 1 | 2 | 9; texto: string }): Promise<CancelarResult>;
  /** The DANFSe PDF, drawn locally: the national DANFSe API is suspended since 03/08/2026. */
  pdf(xml: string): Promise<Buffer>;
  /** Sends again what failed for a transient reason. Run it from one scheduled job, never two at once. */
  reprocessarPendentes(): Promise<Reprocessado[]>;
  /** Whether the municipality adhered to the national emitter. */
  municipioAderente(codMunicipio: string): Promise<boolean>;
  /** Releases the mTLS connection. */
  close(): Promise<void>;
};
