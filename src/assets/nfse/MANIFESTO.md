# Artefatos oficiais da NFS-e (Sefin Nacional)

Arquivos fixos, validados somente em memória (sem rede). Atualizações oficiais
entram como mudança revisada, com novo diretório, hashes e fixtures. O manifesto
em código é `src/nfse/dps/nfse-artefatos.ts`; os testes conferem os hashes.

## pr-20261124 (oficial)

- Fonte: https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/esquemas-xsd-producao-restrita-20261124.zip
- Obtido em 07/12/2026. SHA-256 do zip:
  `1ca83c1a7929f6d5684c9a17700fe3d3a375e4ea12b7ccb832bfc369768902c0`
- Conteúdo: rótulo de versão 1.00|1.01, com os Releases 1 e 2 da NT 009
  (CST/cClassTrib reposicionados, `indDest`/`dest` em `infDPS`,
  `verCalcIBSCBS`, CNPJ alfanumérico). Arquivos sem alteração.

## v1.02-provisorio-simulacao (derivado, uso exclusivo em SIMULACAO)

- Cópia de `pr-20261124` com uma única alteração em `tiposSimples_v1.01.xsd`:
  `TVerNFSe` passa de `1\.00|1\.01` para `1\.02`.
- Motivo: o pacote XSD oficial da 1.02 (NT 009 v1.02, Releases 1–3) não estava
  publicado no Portal em 07/12/2026. A estrutura que o Kontabb emite no piloto
  segue o Anexo VI v1.04.02 e coincide com este pacote nos grupos usados.
- Campos 1.02 ausentes deste pacote (não emitidos no piloto): `cMotivoEmisTI`,
  `tpNFSeDebito`, `tpNFSeCredito`, `regApIBSCBSSN`, `cAtvSN`, `indZFMALC`,
  `indDoacao`, `gPgtoVinc`, `gIBSCBSAjuste`, `emitRepres`.
- Nunca usado em HOMOLOGACAO ou PRODUCAO: o validador recusa pacote que não
  esteja marcado como oficial para a versão.

## Referências normativas da 1.02

- NT SE/CGNFS-e 009 v1.02 (23/10/2026), SHA-256
  `1f68683881d15ec09af01a786ed52861dad0af18d5878665d23d082a5f75a3b0`.
- Anexo VI LeiautesRN_RTC_IBSCBS v1.04.02, SHA-256
  `5c585d80f6c789bd0180131ae526829ced4a4833d89c7d0c323be8965c319697`.
