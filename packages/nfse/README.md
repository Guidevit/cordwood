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
    regime: { opSimpNac: 3, regEspTrib: 0 },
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

`totalTributos` depends on the regime: leave it out for MEI, give `{ simplesNacional }` for ME/EPP, and `{ federal, estadual, municipal }` outside the Simples Nacional. Rules E0710 to E0713 refuse the other combinations.

### What `emitir` returns

| `status` | Meaning | What to do |
|---|---|---|
| `emitida` | The note exists. `chaveAcesso` and `xml` come with it. | Send the PDF to the customer. |
| `pendente` with `naFila: true` | The Sefin did not answer, or answered 5xx, 429, E1217 or E1206. The signed DPS waits in `pendentes`. | Nothing: `reprocessarPendentes` finishes it. |
| `pendente` with `naFila: false` | A check before the POST could not finish (a CEP lookup, for example). Nothing was sent and no number was used. | Call `emitir` again later with the same key. |
| `ilegivel` | The note was authorized, but its answer could not be read. | Keep `chaveAcesso`. The key never issues a second note. |

`emitir` throws in two cases:

| Error | When |
|---|---|
| `NfseRejeitada` | The Receita refused the DPS for a fiscal rule. `codigo` (E0718, for example) and `mensagens` say why. It is never retried. |
| `NfseInvalida` | A check before any request failed: a CPF or CNPJ digit, the CEP, the XML schema, a layout rule. No number was used. |

Both extend `NfseError`. Any other failure, such as a certificate the Sefin refuses, is an `NfseError` with the inner error in `cause`.

### One key, one note

The idempotency key is the Stripe invoice id. A second `emitir` with the same key reads the ledger in `pendentes` and returns the first answer. It sends nothing and uses no number. Two calls at the same moment are safe too: one issues the note, the other gets `pendente`.

A refused key stays refused. After you fix the data, pass `repetirRejeitada: true` to try the same key again.

Every call that reaches the POST uses a DPS number (`nDPS`). For that reason the package never puts open-nfse's `emitir` in a retry loop. It first checks the DPS with a placeholder number, then takes a number and stores the DPS id, then sends once.

## Retry what failed

Call `reprocessarPendentes` from one scheduled job, every few minutes. Never run two at once: two runs would send the same requests twice.

```ts
for (const item of await nfse.reprocessarPendentes()) {
  if (item.tipo === "emissao" && item.resultado === "emitida") await sendDanfse(item.idempotencyKey);
  if (item.tipo === "emissao" && item.resultado === "liberada") await emitAgain(item.idempotencyKey);
}
```

It sends each pending request again with the same signed DPS. A DPS the Sefin already turned into a note comes back as that note, never as a second one. It also asks the Sefin about any key left open by a crash. `liberada` means the Sefin has no note for that DPS and nothing waits for it, so the key is free for a new `emitir`.

Drain `pendentes` before you install a renewed certificate: the stored DPS were signed with the old one.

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

The Firestore collections are `nfseCounters`, `nfseNotas` and `nfsePendentes`. Pass `{ counters, notas, pendentes }` to rename them. The client rules must deny all three: only the server reads them.

A `DpsCounter` must be atomic for one CNPJ and series. A `RetryStore.reserve` must create the note only if the key holds nothing, in one step.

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
NFSE_P_TOT_TRIB_SN=6
```

The suite always uses `producao_restrita`. It stops if `NFSE_AMBIENTE` names anything else, and it stops if open-nfse's test endpoint is not `*.producaorestrita.nfse.gov.br`.

## Not in this version

- The Simples Nacional fields of NT 009 release 4. They wait for its XSD.
- The IBS/CBS group. Omitting it causes no technical rejection until 31/12/2026.
- Several services per company, batch emission and substitution.
