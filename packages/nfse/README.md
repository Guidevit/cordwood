# @cordwood/nfse

Issues the national NFS-e (Sistema Nacional NFS-e, Padrão Nacional) for each payment, with your company's own A1 certificate and no broker. One invoice gives one note, however often the webhook arrives.

```bash
pnpm add @cordwood/nfse
```

Node 22.19 or later. Server only: the certificate must never reach a browser bundle.

The package wraps [`open-nfse`](https://github.com/fm-s/open-nfse), pinned at exactly `0.12.2`, on layout 1.02 (NT 009). Nothing from `open-nfse` appears in this package's types, so the library inside can change without changing your app.

## Before the first note

1. Buy an ICP-Brasil **A1** certificate for the company's CNPJ. You get a `.pfx` file and its password.
2. Check that your municipality adhered to the national emitter: `municipioAderente(codMunicipio)`.
3. Issue a test note in **produção restrita** (see [Test against produção restrita](#test-against-produção-restrita)) before you switch `ambiente` to `producao`.

## Issue a note

```ts
import { createNfse } from "@cordwood/nfse";
import { createFirestoreDpsCounter, createFirestoreRetryStore } from "@cordwood/nfse/firestore";

export const nfse = createNfse({
  ambiente: "producao_restrita",
  certificado: { pfx: await secrets.buffer("NFSE_PFX"), password: await secrets.text("NFSE_PFX_PASSWORD") },
  emitente: {
    cnpj: "11222333000181",
    codMunicipio: "3550308",
    regime: { opSimpNac: 3, regEspTrib: 0, regApTribSN: 1 },
  },
  serie: "00001",
  servico: {
    cTribNac: "010101",
    cNBS: "115022000",
    descricao: "Monitoramento de marcas",
    totalTributos: { simplesNacional: 6 },
  },
  numeracao: createFirestoreDpsCounter(db),
  pendentes: createFirestoreRetryStore(db),
  log: (event) => console.log(event.nivel, event.evento, event.dados),
});

// On Stripe's invoice.paid:
const result = await nfse.emitir({
  idempotencyKey: invoice.id,
  valor: invoice.amount_paid / 100,
  tomador: {
    documento: { cpf: "52998224725" },
    nome: "Ana Souza",
    email: "ana@example.org",
    endereco: { codMunicipio: "3550308", cep: "01310100", logradouro: "Avenida Paulista", numero: "1000", bairro: "Bela Vista" },
  },
});
```

The package reads no environment variable. The certificate comes from your secret manager, as a `Buffer` and a password.

The regime decides two fields:

| `opSimpNac` | `regApTribSN` | `totalTributos` |
|---|---|---|
| 1, not in the Simples Nacional | leave it out (E0162) | `{ federal, estadual, municipal }` |
| 2, MEI | leave it out (E0162) | leave it out |
| 3, ME/EPP | required (E0166): 1, 2 or 3 | `{ simplesNacional }` |

`createNfse` refuses a `regApTribSN` that does not fit the regime. Rules E0710 to E0713 refuse the other `totalTributos` combinations.

### IBS/CBS

`servico.ibsCbs` adds the IBS/CBS group: `{ cst, cClassTrib, consumidorFinal, cIndOp }`, plus `cCredPres`, `tributacaoRegular` and `tpOper` when they apply. The package computes no tax, and the group needs `cNBS` (E0322).

Once the group is sent, every field it requires must be there (official notice of 29/10/2026). The XML schema lets a group without `cIndOp` or the final-consumer flag through, so `createNfse` checks these two itself.

The official texts promise no rejection for a note without the group only until 31/12/2026. The date it becomes mandatory depends on the regime and the service code, so the package does not decide it by a date. Set `ibsCbsObrigatorio: true` once it applies to the company: `createNfse` then refuses to start without `servico.ibsCbs`.

### What `emitir` returns

| `status` | Meaning | What to do |
|---|---|---|
| `emitida` | The note exists. `chaveAcesso` and `xml` come with it. | Send the PDF to the customer. |
| `pendente` with `naFila: true` | The outcome is unknown. The Sefin did not answer, answered 5xx, 429, E1217 or E1206, or gave an answer that proves nothing: an unreadable error body (`UNKNOWN`), E0014 on a first POST, or a gateway's 408 or 409. The key keeps its DPS id. | Nothing: `reprocessarPendentes` finishes it. |
| `pendente` with `naFila: false` | A check before the POST could not finish, such as the CEP service being out. Nothing was sent and no number was used. | Call `emitir` again later with the same key. |
| `ilegivel` | The note was authorized, but its answer could not be read. | Keep `chaveAcesso`. The key never issues a second note. |

`emitir` throws in two cases:

| Error | When |
|---|---|
| `NfseRejeitada` | The Receita refused the DPS for a fiscal rule. `codigo` (E0718, for example) and `mensagens` say why. It is never retried. |
| `NfseInvalida` | A check before any request failed: a CPF or CNPJ digit, the CEP, the XML schema, a layout rule. No number was used. |

Both extend `NfseError`. A certificate the Sefin refuses (401, 403) is an `NfseError`, and the key is freed: the DPS was never processed.

`NfseInvalida.regra` names the check: a rule code such as `E0166`, or `cpf:check_digit`, `cep:not_found`, `xsd`. `pendente.motivo` is an error name or a code (`TimeoutError`, `http_503`, `E1217`, `cep:api_unavailable`).

### No personal data in errors and logs

Error messages, `motivo` and the ledger hold names, codes and fields only, never the text of the inner library, which can carry the customer's CPF or CNPJ. The inner error is not kept as `cause`. In the events `log` receives from open-nfse, a CPF, a CNPJ or an e-mail inside a text is masked as `***`.

### One key, one note

The idempotency key is the Stripe invoice id. A second `emitir` with the same key reads the ledger in `pendentes` and returns the first answer. It sends nothing and uses no number. Two calls at the same moment are safe too: one issues the note, the other gets `pendente`.

A refused key stays refused. After you fix the data, pass `repetirRejeitada: true` to try the same key again. The package first asks the Sefin whether the refused DPS became a note after all, and returns that note if it did. Then it takes the key back in one atomic step, so two calls at once issue at most one note.

Once the POST may have started, the key is freed only on a proven refusal. Every unclear outcome stays `pendente` with its DPS id until the Sefin answers for it.

Every call that reaches the POST uses a DPS number (`nDPS`). For that reason the package never puts open-nfse's `emitir` in a retry loop. It first checks the DPS with a placeholder number, then takes a number and stores the DPS id, then sends once.

## Retry what failed

Call `reprocessarPendentes` from one scheduled job, every few minutes. Never run two at once: two runs would send the same requests twice.

```ts
for (const item of await nfse.reprocessarPendentes()) {
  if (item.tipo === "emissao" && item.resultado === "emitida") await sendDanfse(item.idempotencyKey);
  if (item.tipo === "emissao" && item.resultado === "liberada") await emitAgain(item.idempotencyKey);
}
```

It sends each pending request again with the same signed DPS. A DPS the Sefin already turned into a note comes back as that note, never as a second one. It also asks the Sefin (`GET /dps/{id}`) about any key left open for more than ten minutes with nothing waiting for it: a crash, an unclear answer, or a pending entry that could not be saved.

A DPS id holds only the municipality, the CNPJ, the series and the number. If a number is used twice, for example by a counter restored from a backup or a series shared with another system, the note found by the id is another customer's. The package therefore chooses the DPS issue time (`dhEmi`) before the POST and keeps it in the ledger beside the id. It accepts a found note only when the `dhEmi` of the DPS embedded in it is the same. When it differs, the package never records or returns that note. It frees the key, logs the error event `nfse.dps.de_outra_nota`, and the result is `liberada`, so the next `emitir` takes a new number. `liberada` means the Sefin has no note for that DPS and nothing waits for it, so the key is free for a new `emitir`.

Drain `pendentes` before you install a renewed certificate: the stored DPS were signed with the old one.

## The CEP check

Before a DPS is sent, open-nfse checks each CEP on ViaCEP. When ViaCEP is out, `emitir` answers `pendente` with `naFila: false` and `motivo: "cep:api_unavailable"`. Nothing was sent.

To use another source, pass `validarCep: async (cep) => boolean`. Resolve `false` for a CEP that does not exist, and throw when your source is unreachable. `validarCep: false` skips the check.

## Cancel

```ts
await nfse.cancelar(chaveAcesso, { codigo: 1, texto: "Erro na emissão da nota fiscal" });
```

`codigo` is 1 for an issue error, 2 for a service not provided, 9 for other reasons. The text takes 15 to 255 characters. The result is `cancelada` with the event's XML, or `pendente`. A rejection throws `NfseRejeitada`.

## The DANFSe PDF

```ts
const pdf: Buffer = await nfse.pdf(result.xml);
```

The national DANFSe API is suspended since 03/08/2026 (NT 008), so the package draws the PDF locally. It needs no network and no certificate.

## Storage

`createNfse` takes two interfaces, `DpsCounter` and `RetryStore`. Write your own for another database, or use these:

| Import | What |
|---|---|
| `@cordwood/nfse/firestore` | `createFirestoreDpsCounter(db)`: the next number in a Firestore transaction. `createFirestoreRetryStore(db)`: the ledger and the pending requests. `firebase-admin` is an optional peer. |
| `@cordwood/nfse` | `createInMemoryDpsCounter()` and `createInMemoryRetryStore()`, for tests. They forget everything on restart. |

The Firestore collections are `nfseCounters`, `nfseNotas` and `nfsePendentes`. Pass `{ counters, notas, pendentes }` to rename them. For a series another system already used, pass `start`, the last number it used, to `createFirestoreDpsCounter`. A series with no counter document yet then starts after it, and a counter already in Firestore keeps its own number. The client rules must deny all three: only the server reads them.

One store can serve both environments. The package keys every note and pending request by `ambiente`, and the counter counts each environment apart, so an invoice tested in produção restrita never counts as issued in production.

A `DpsCounter` must be atomic for one environment, CNPJ and series. `RetryStore.reserve` must create the note only if the key holds nothing, and `RetryStore.take` must replace it only while its status is the one asked for, each in one step.

## Test against produção restrita

`pnpm test:nfse` issues a real note in produção restrita and cancels it. Run it by hand. Put these in the repository's `.env`, which git ignores:

```bash
NFSE_PFX_PATH=/path/outside/the/repo/company.pfx
NFSE_PFX_PASSWORD=...
NFSE_CNPJ=11222333000181
NFSE_COD_MUNICIPIO=3550308
NFSE_CTRIBNAC=010101
NFSE_CNBS=115022000
NFSE_OP_SIMP_NAC=3
NFSE_REG_AP_TRIB_SN=1
NFSE_P_TOT_TRIB_SN=6
```

The suite always uses `producao_restrita`. It stops if `NFSE_AMBIENTE` names anything else, and it stops if open-nfse's test endpoint is not `*.producaorestrita.nfse.gov.br`.

## Not in this version

- The Simples Nacional fields of NT 009 release 4. They wait for its XSD.
- IBS/CBS for real estate and movable goods (`imovel`, `bensMoveis`).
- Several services per company, batch emission and substitution.
