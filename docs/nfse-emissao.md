# Emissão de NFS-e (Sefin Nacional)

Módulo opt-in `EMISSAO_NFSE`. Código em `src/nfse/`; artefatos XSD fixos em
`src/assets/nfse/` (ver `MANIFESTO.md`).

## Ambientes

| `NFSE_AMBIENTE` | Autorizador | Uso |
| --- | --- | --- |
| `SIMULACAO` (padrão) | Simulador em memória, sem rede | Desenvolvimento, CI, previews |
| `HOMOLOGACAO` | Sefin produção restrita, `tpAmb=2` | Implantação dedicada, banco/bucket próprios |
| `PRODUCAO` | Sefin produção, `tpAmb=1` | Somente com `NFSE_TRANSMISSAO_ATIVA=true` |

URLs só existem em `src/nfse/autorizador/nfse-destinos.ts`. Enquanto o
`basePath` da versão estiver `null`, a barreira recusa a chamada
(`NFSE_CONTRATO_PENDENTE`). Fora da simulação, o pacote XSD da versão precisa
estar marcado como oficial em `src/nfse/dps/nfse-artefatos.ts`.

## Fluxo

1. `POST /api/cliente/nfse/:id/emitir` (cabeçalho `Idempotency-Key`) congela o
   snapshot, reserva a DPS e grava o comando; responde 202.
2. O worker (`NfseWorkerService`) prepara a DPS 1.02, assina, valida no XSD,
   grava o XML no storage (`nfse/<ambiente>/<empresa>/<emissão>/`) e envia.
3. Resultado incerto (timeout, 5xx, 429, duplicidade, resposta inválida) passa
   a `EM_CONSULTA`; a retomada consulta pelo Id da DPS antes de qualquer reenvio
   e reenvia somente os mesmos bytes.
4. Em produção, o XML autorizado é projetado em `documentos_fiscais`
   (`projecao_estado`). Conflito não altera a autorização.
5. Cancelamento (`POST /:id/cancelar`) só quando a configuração vigente permite
   cancelamento direto; caso contrário a orientação configurada é exibida.

## Cron

`GET /api/cron/nfse` com `Authorization: Bearer <CRON_SECRET>`, a cada minuto.
Processa comandos pendentes, reconsulta incertos, retoma leases vencidos e
reprojeta pendências. O disparo após `emitir` é imediato; o cron é a
garantia de recuperação.

## Ativação e pausa

- Ativar um piloto: registrar CNPJ/município/serviços, versão, ambiente, prova
  de homologação (campo "evidência") e responsável na configuração do emissor;
  habilitar o módulo no cliente (somente ADMIN).
- Pausar novos envios em produção: `NFSE_TRANSMISSAO_ATIVA=false`. Consultas de
  recuperação, downloads e eventos já aceitos continuam disponíveis.
- Comandos de empresa com acesso revogado e sem tentativa ficam `SUSPENSO` e
  retomam quando o acesso volta.

## Pendências antes da homologação

- Pacote XSD 1.02 oficial (DPS e eventos) e `basePath` dos novos endpoints.
- Nomes de campos e status no OpenAPI 1.02 (`dpsXmlGZipB64`,
  `nfseXmlGZipB64`, `pedidoRegistroEventoXmlGZipB64`, `eventoXmlGZipB64`).
- Perfil de assinatura (RSA-SHA256/C14N) e leiaute do DANFSe (NT 008, URL de
  consulta pública).
