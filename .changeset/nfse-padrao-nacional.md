---
"@cordwood/nfse": minor
---

New package: issue the national NFS-e (Padrão Nacional, layout 1.02) yourself, with an ICP-Brasil A1 certificate and no broker. `createNfse` gives `emitir` (once per idempotency key, such as the Stripe invoice id), `cancelar`, `pdf`, `reprocessarPendentes` and `municipioAderente`. An unclear answer after the POST keeps the key and its DPS id until the Sefin answers for it. Errors and the ledger carry codes, never personal data, and each environment keeps its own notes. `@cordwood/nfse/firestore` adds an atomic DPS counter and the store on Firestore.
