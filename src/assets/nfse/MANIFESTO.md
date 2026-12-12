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

## v1.02 (oficial)
- Fonte: https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/esquemas-xsd-v1.02-20261208.zip
- Obtido em 10/12/2026. SHA-256 do zip:
  `1674752917cda3f7d7ba318c4550e2dd9a1c5af93009680f24f42616db4529e3`
- Hashes por arquivo em `src/nfse/dps/nfse-artefatos.ts` (conferidos em teste).
- Diferenças em relação a `pr-20261124`: `TVerNFSe` = `1.02`; chave `NFS` +
  9 + 14 + 22 dígitos + 4 alfanuméricos (código aleatório) + DV; Ids de evento
  (`PRE`, `EVT`) no mesmo comprimento com o novo padrão; novo grupo opcional
  `emitRepres` (`TCEmitRepres`) em `infDPS`; `infDPS/valores/trib` opcional;
  `gAjusteBCLocImoveis` limitado a 10; ordem de `xTpDesconto`/`vDesconto`.
- Anexos complementares baixados (hashes): Anexo I v1.02 (20261210)
  `8cfdca673129cba16ec570a6cc87a13251b367f14947f7e6c11e6f82ca068f6a`;
  Anexo II v1.02 (20261208)
  `134e0cc3a449c7b74b7148148d8a25345d81d7b419146faaf5269332a88ca37c`.
- O pacote provisório de simulação foi removido.
## Referências normativas da 1.02

- NT SE/CGNFS-e 009 v1.02 (23/10/2026), SHA-256
  `1f68683881d15ec09af01a786ed52861dad0af18d5878665d23d082a5f75a3b0`.
- Anexo VI LeiautesRN_RTC_IBSCBS v1.04.02, SHA-256
  `5c585d80f6c789bd0180131ae526829ced4a4833d89c7d0c323be8965c319697`.
## Tabelas de domínio (`tabelas/`)
JSON versionados, servidos por `GET /api/admin/nfse/tabelas/:tabela` e usados
para validar o catálogo de serviços (`NfseTabelasService`). Cada arquivo
registra fonte, versão, data e SHA-256 do arquivo de origem. Para atualizar,
baixe as fontes e rode `scripts/nfse-tabelas/gerar_tabelas.py`.
- `lista-servicos-nacional.json` e `nbs.json`: Anexo B v1.01 (22/01/2026),
  `documentacao-atual/anexo-b-nbs2-lista-servico-nacional-snnfse-v1.01-20260122.xlsx`.
- `cindop.json`: Anexo VII v1.03.00 (NT 009), linhas com `indNFSe = S`,
  `rtc/anexovii-indop_ibscbs_v1-03-00-nt009.xlsx`.
- `cst-ibscbs.json` e `cclasstrib.json`: dados abertos da calculadora de
  tributos (`piloto-cbs.tributos.gov.br/.../dados-abertos/situacoes-tributarias`
  e `classificacoes-tributarias`), filtrados para o documento NFS-e (tipo 91).
- `correlacao-servico.json`: Anexo VIII v01.02.00 (26/10/2026). Material em
  elaboração segundo o Portal; usado só para sugerir NBS, cIndOp e cClassTrib.
  Códigos ausentes das tabelas vigentes são descartados nas sugestões.
- Não há tabela nacional de código de tributação municipal: cada município
  define os seus.
