/** Any failure the package throws. `cause` holds the inner library's error, for the log. */
export class NfseError extends Error {
  override name = "NfseError";
}

/** One message of the Receita: its code (E0718, for example) and its text. */
export type MensagemReceita = { codigo: string; descricao: string; complemento?: string };

/**
 * The Receita refused the DPS or the event for a fiscal rule. It is never retried: the data must
 * change first.
 */
export class NfseRejeitada extends NfseError {
  override name = "NfseRejeitada";
  readonly codigo: string;
  readonly mensagens: readonly MensagemReceita[];
  constructor(mensagens: readonly MensagemReceita[], options?: { cause?: unknown }) {
    const primeira = mensagens[0] ?? { codigo: "", descricao: "rejeitada" };
    super(`${primeira.codigo}: ${primeira.descricao}`, options);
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
}
