/**
 * Any failure the package throws. Its message holds an error name, a rule code or a field, never a
 * CPF, a CNPJ, a name or an address. The inner library's error is not kept.
 */
export class NfseError extends Error {
  override name = "NfseError";
}

/** One message of the Receita: its code (E0718, for example) and its text. */
export type MensagemReceita = { codigo: string; descricao: string };

/**
 * The Receita refused the DPS or the event for a fiscal rule. It is never retried: the data must
 * change first.
 */
export class NfseRejeitada extends NfseError {
  override name = "NfseRejeitada";
  readonly codigo: string;
  readonly mensagens: readonly MensagemReceita[];
  constructor(mensagens: readonly MensagemReceita[]) {
    const primeira = mensagens[0] ?? { codigo: "", descricao: "rejeitada" };
    super(`${primeira.codigo}: ${primeira.descricao}`);
    this.codigo = primeira.codigo;
    this.mensagens = mensagens;
  }
}

/**
 * The input failed a check made before any request: a CPF or CNPJ digit, a CEP, the XML schema
 * or a layout rule. Nothing was sent and no number was used.
 */
export class NfseInvalida extends NfseError {
  override name = "NfseInvalida";
  /** The rule or the check that failed: `E0166`, `cpf:check_digit`, `cep:not_found`, `xsd`. */
  readonly regra: string | undefined;
  constructor(message: string, regra?: string) {
    super(message);
    this.regra = regra;
  }
}
