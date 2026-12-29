// Issues and cancels a real note in produção restrita, the Sefin's test environment: `pnpm test:nfse`,
// by hand, with the A1 certificate and the company's data in `.env`. Skipped everywhere else.
//
//   NFSE_PFX_PATH          path to the .pfx file (never commit it)
//   NFSE_PFX_PASSWORD
//   NFSE_CNPJ              14 characters, no mask
//   NFSE_COD_MUNICIPIO     IBGE, 7 digits
//   NFSE_INSCRICAO_MUNICIPAL  optional
//   NFSE_OP_SIMP_NAC       1, 2 or 3 (default 3, ME/EPP)
//   NFSE_REG_AP_TRIB_SN    1, 2 or 3, for ME/EPP only (default 1)
//   NFSE_P_TOT_TRIB_SN     Simples Nacional rate in percent, for ME/EPP (default 6)
//   NFSE_CTRIBNAC          national service code, 6 digits
//   NFSE_CNBS              NBS code, 9 digits
//   NFSE_SERIE             default 00001
//   NFSE_AMBIENTE          optional; any value but producao_restrita stops the run
import { readFileSync } from "node:fs";
import { AMBIENTE_ENDPOINTS } from "open-nfse";
import { afterAll, describe, expect, it } from "vitest";
import { createInMemoryDpsCounter, createInMemoryRetryStore } from "./memory.js";
import { createNfse } from "./nfse.js";
import type { NfseConfig, NfseLog } from "./types.js";

const env = (name: string) => process.env[name]?.trim() ?? "";

// This suite never writes to production, whatever `.env` says.
if (env("NFSE_AMBIENTE") && env("NFSE_AMBIENTE") !== "producao_restrita")
  throw new Error(`test:nfse runs only in producao_restrita, not ${env("NFSE_AMBIENTE")}`);
if (!AMBIENTE_ENDPOINTS.PRODUCAO_RESTRITA.sefin.includes(".producaorestrita.nfse.gov.br"))
  throw new Error("open-nfse's produção restrita endpoint is not the test host");

const usable = ["NFSE_PFX_PATH", "NFSE_PFX_PASSWORD", "NFSE_CNPJ", "NFSE_COD_MUNICIPIO", "NFSE_CTRIBNAC", "NFSE_CNBS"]
  .every((name) => env(name) !== "");

describe.skipIf(!usable)("against produção restrita", () => {
  const opSimpNac = Number(env("NFSE_OP_SIMP_NAC") || "3") as 1 | 2 | 3;
  const logs: NfseLog[] = [];
  const config: NfseConfig = {
    ambiente: "producao_restrita",
    certificado: { pfx: usable ? readFileSync(env("NFSE_PFX_PATH")) : Buffer.alloc(0), password: env("NFSE_PFX_PASSWORD") },
    emitente: {
      cnpj: env("NFSE_CNPJ"),
      codMunicipio: env("NFSE_COD_MUNICIPIO"),
      ...(env("NFSE_INSCRICAO_MUNICIPAL") ? { inscricaoMunicipal: env("NFSE_INSCRICAO_MUNICIPAL") } : {}),
      regime: {
        opSimpNac,
        regEspTrib: 0,
        ...(opSimpNac === 3 ? { regApTribSN: Number(env("NFSE_REG_AP_TRIB_SN") || "1") as 1 | 2 | 3 } : {}),
      },
    },
    serie: env("NFSE_SERIE") || "00001",
    servico: {
      cTribNac: env("NFSE_CTRIBNAC"),
      cNBS: env("NFSE_CNBS"),
      descricao: "cordwood test:nfse - nota de teste em producao restrita",
      ...(opSimpNac === 3 ? { totalTributos: { simplesNacional: Number(env("NFSE_P_TOT_TRIB_SN") || "6") } } : {}),
    },
    // Seconds since the epoch: each run starts past the numbers the last one used.
    numeracao: createInMemoryDpsCounter(Math.floor(Date.now() / 1000)),
    pendentes: createInMemoryRetryStore(),
    log: (event) => logs.push(event),
    timeoutMs: 30_000,
  };
  const nfse = usable ? createNfse(config) : undefined;
  let chaveAcesso = "";

  afterAll(async () => {
    await nfse?.close();
    if (logs.length) console.info(logs.map((l) => `${l.nivel} ${l.evento}`).join("\n"));
  });

  it("answers whether the municipality adhered", async () => {
    expect(typeof (await nfse!.municipioAderente(config.emitente.codMunicipio))).toBe("boolean");
  }, 60_000);

  it("issues a note, and the same key gives it back", async () => {
    const input = {
      idempotencyKey: `in_test_${Date.now()}`,
      valor: 1,
      tomador: {
        documento: { cpf: "52998224725" },
        nome: "Tomador de Teste",
        email: "tomador@example.org",
        endereco: {
          codMunicipio: "3550308",
          cep: "01310100",
          logradouro: "Avenida Paulista",
          numero: "1000",
          bairro: "Bela Vista",
        },
      },
    };
    const result = await nfse!.emitir(input);
    expect(result.status).toBe("emitida");
    if (result.status !== "emitida") return;
    chaveAcesso = result.chaveAcesso;
    expect(await nfse!.emitir(input)).toEqual(result);
    expect((await nfse!.pdf(result.xml)).subarray(0, 4).toString()).toBe("%PDF");
  }, 120_000);

  it("cancels it", async () => {
    expect(chaveAcesso).not.toBe("");
    const result = await nfse!.cancelar(chaveAcesso, { codigo: 1, texto: "Nota de teste emitida pelo cordwood" });
    expect(result.status).toBe("cancelada");
  }, 120_000);
});
