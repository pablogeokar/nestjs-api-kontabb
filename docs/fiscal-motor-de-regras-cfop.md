# Motor de regras fiscais e catálogo de CFOPs

## Objetivo

Substituir a conversão linear de CFOP (troca do primeiro dígito) por uma
resolução **contextual** que considera a destinação econômica da mercadoria, o
NCM, o fornecedor e regras cadastradas — garantindo CFOP escriturado correto e o
direito a crédito coerente com a legislação (LC 87/96, Convênio ICMS 142/18,
RIPI).

## Catálogo de CFOPs

A tabela `cfops` é a matriz canônica. Cada CFOP carrega:

- `tipo_operacao` (`ENTRADA`/`SAIDA`) e `abrangencia`
  (`ESTADUAL`/`INTERESTADUAL`/`EXTERIOR`), derivados do primeiro dígito;
- `categoria_fiscal`: `COMPRA_REVENDA`, `COMPRA_INSUMO`, `USO_CONSUMO`,
  `ATIVO_IMOBILIZADO`, `DEVOLUCAO`, `TRANSFERENCIA`, `REMESSA_RETORNO`,
  `PRESTACAO_SERVICO` ou `OUTRAS`;
- `gera_credito_icms_padrao`: só é `true` para compras de revenda/insumo. Uso e
  consumo, ativo imobilizado e mercadoria recebida como substituído tributário
  **não** geram crédito automático.

O seed (`src/database/seeds/cfops.seed.ts`) cobre 250+ CFOPs (estaduais,
interestaduais e de exterior) e as equivalências de/para não triviais
(ex.: `5405 → 1403`). O seed usa **upsert**: rodar novamente sincroniza
descrição, categoria e crédito dos CFOPs existentes sem apagar dados.

```bash
pnpm db:seed:cfops
```

`cfop_equivalencias` mantém os de/para por cliente (sobrescrita) e globais.

## Motor de regras (`FiscalRuleEngineService`)

O método `evaluate(input)` resolve o CFOP escriturado em cascata. A ordem foi
aprovada em 05/12/2026 com a regra "o cadastro da própria empresa vence o geral":

1. **CFOP manual** confirmado no item (preservado pelo reprocessamento; não
   passa pelo motor). Se ficou inativo ou incompatível, o item vai para revisão
   com `REGRA_INATIVA` ou `DECISAO_MANUAL_INCOMPATIVEL`.
2. **Destinação manual** do item (entradas).
3. **Regra da empresa** (`regras_fiscais.cliente_id = X`).
   - Na **devolução com a compra de origem localizada e confirmada**, a compra
     referenciada vem logo depois da regra da empresa e decide o CFOP (ex.: compra
     `1403` → `5411`, `2403` → `6411`, `1102` → `5202`). Sem compra localizada,
     com compra pendente ou sem correspondência, segue a ordem abaixo.
4. **Equivalência da empresa** (`cfop_equivalencias.cliente_id = X`), no sentido
   escriturado. Destino inativo ou incompatível vira `REGRA_INATIVA`.
5. **Regra global** (`regras_fiscais.cliente_id = NULL`).
6. **Destinação inferida** com confiança alta (histórico) e regra contextual.
7. **Equivalência global e correspondências oficiais**: revenda com ST
   (`5405 → 1403`), CFOP mantido no sentido correto, troca de sentido quando o
   destino existe no catálogo e, na cascata legada, equivalência global.
8. **Revisão** (`PENDENTE_CLASSIFICACAO`): o item fica com o provisório `x949`
   do sentido e da abrangência corretos e o motivo estruturado. Nunca é reescrito
   cegamente nem fica com o CFOP do outro sentido.

**Escolha dentro de um escopo de regras (empresa ou global).** Vale a menor
prioridade numérica. Quando há regras de mesma prioridade que casam com o item e
chegam a resultados diferentes, vence a mais específica, isto é, a que tem mais
critérios preenchidos entre **CFOP de origem, NCM, fornecedor, UF e destinação**
(`especificidadeDaRegra`). O motivo da resolução registra o desempate. Empate
também na especificidade continua como `REGRA_CONFLITANTE` e o item vai para
revisão. Tipo de operação e CST/CSOSN de origem filtram a regra, mas não pesam no
desempate. Uma regra de prioridade maior vence uma mais específica de prioridade
menor, sem conflito.

O resultado (`RuleEvaluationResult`) traz o CFOP, o direito a crédito de
ICMS/IPI derivado da categoria do CFOP de destino, se exige CIAP ou DIFAL de
entrada, a origem da resolução e o motivo.

`CfopService.resolverCfopEquivalenteDetalhado` delega ao motor e só recorre à
cascata legada de equivalências quando o motor retorna `PENDENTE_CLASSIFICACAO`
sem bloquear o fallback.

## Regras cadastradas (`regras_fiscais`)

CRUD por escopo:

- Cliente administra as próprias regras. Admin/staff administra as globais.
- Critérios de match: tipo de operação, CFOP de origem, NCM, fornecedor, UF e
  destinação. Ações: CFOP de destino, crédito de ICMS/IPI, exige CIAP/DIFAL.

## Override de destinação por item

`documentos_fiscais_itens.destinacao_mercadoria` guarda a reclassificação manual
do item. Ao defini-la, o CFOP escriturado é **re-resolvido** pelo motor e o item
é atualizado (CFOP + flag de revisão). Informar `AUTOMATICA` limpa o override.

## Endpoints

Cliente (`/api/fiscal/...`, empresa resolvida pela sessão):

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/fiscal/cfops` | Catálogo canônico (busca/paginação) |
| GET | `/fiscal/cfops/equivalencias` | Equivalências aplicáveis à empresa |
| POST | `/fiscal/regras/simular` | Simular a resolução de CFOP |
| GET | `/fiscal/regras` | Listar regras da empresa (e globais) |
| POST | `/fiscal/regras` | Criar regra da empresa |
| PUT | `/fiscal/regras/:id` | Atualizar regra da empresa |
| DELETE | `/fiscal/regras/:id` | Remover regra da empresa |
| PATCH | `/fiscal/regras/itens/:itemId/destinacao` | Definir destinação e re-resolver CFOP |

Admin/staff (`/api/admin/fiscal/...`, `clienteId` por query quando aplicável):

| Método | Rota | Descrição |
| --- | --- | --- |
| GET/POST/PUT/DELETE | `/admin/fiscal/cfops[...]` | CRUD do catálogo e equivalências |
| POST | `/admin/fiscal/regras/simular?clienteId=UUID` | Simular para uma empresa |
| GET/POST | `/admin/fiscal/regras/globais` | Listar/criar regras globais |
| PUT/DELETE | `/admin/fiscal/regras/globais/:id` | Atualizar/remover regra global |

## Interface

- Cliente: **Fiscal → Matriz de CFOPs** (`/cliente/fiscal/cfops`) traz o catálogo
  buscável, as equivalências e o **simulador em tempo real** do motor de regras.
- A edição de destinação está no drawer de itens de cada documento fiscal
  (**Fiscal → documento → aba Itens**), disponível para operações de entrada.

## Revisão de CFOP por período (etapa 1)

- `GET /admin/fiscal/revisao-cfop/itens`: itens correntes de NF-e e NFC-e (modelos 55 e 65) com `cfop_revisao_necessaria = true`, por empresa, competência (`AAAA-MM`) e intervalo de emissão inclusivo (`dataInicio`/`dataFim`, `AAAA-MM-DD`, dentro da competência). A data usada é `data_emissao_fiscal`; sem ela, o dia UTC de `data_emissao`, a mesma regra da competência do fechamento. Retorna uma linha por item, totais de itens, documentos e elegíveis, ordem por emissão, documento e item, e `bloqueio` quando a correção pela tabela não é permitida.
- Bloqueios (`revisao-cfop-elegibilidade.ts`): nota não autorizada, XML de outro documento, sentido indeterminado, referência de compra pendente e decisão manual incompatível. Integridade não conferida não bloqueia: a nota continua pendente pela integridade.
- `PATCH /admin/fiscal/revisao-cfop/itens/:itemId/cfop`: corrige uma linha pelo mesmo núcleo de `PATCH /admin/fiscal/itens/:itemId/cfop` (`editarCfopItem`). Sob lock, exige empresa e recorte (404), versão do item (`409 REVISAO_CFOP_ITEM_ALTERADO`) e elegibilidade (`422 REVISAO_CFOP_<BLOQUEIO>`). A trilha em `eventos_auditoria` registra `origem: REVISAO_CFOP`.
- A confirmação manual de CFOP, nos dois canais, recusa destino de abrangência diferente da do CFOP do XML.

## Revisão de CFOP em lote (etapa 2)

- `POST /admin/fiscal/revisao-cfop/previa`: recebe o recorte, o CFOP de destino, uma justificativa opcional e a seleção por `itemIds` **ou** por `filtros` (os mesmos da fila, inclusive `semelhanteA`) com `excluidos`. O servidor resolve o conjunto com as mesmas condições da listagem, valida cada linha (bloqueios da fila, sentido e abrangência do destino) e grava o plano em `fiscal_revisao_cfop_lotes` por 30 minutos, vinculado a quem o criou. Itens cujo CFOP atual já é o destino entram como `CONFIRMA_CODIGO_ATUAL`: a gravação resolve a pendência sem trocar o código.
- Limites: até 2.000 itens resolvidos por seleção e até 500 elegíveis por confirmação. Acima disso a prévia é recusada (`422 REVISAO_CFOP_SELECAO_GRANDE` ou `REVISAO_CFOP_LOTE_GRANDE`) e nada é aplicado. Medição no banco de teste isolado: 500 itens em 50 notas gravados em cerca de 2 s numa transação.
- `GET /admin/fiscal/revisao-cfop/previa/:id`: página da prévia (ou do lote aplicado, com `resultado`).
- `POST /admin/fiscal/revisao-cfop/aplicar` com `previaId` e `chaveIdempotencia`: grava exatamente os elegíveis da prévia, todos ou nenhum. Locks: documentos em ordem de chave, escopos de fechamento em ordem de competência (com sinalização de revisão pós-fechamento) e então as linhas dos itens, relidas e comparadas com a versão da prévia. Qualquer item alterado, fora do recorte, bloqueado ou incompatível recusa tudo com `409 REVISAO_CFOP_PREVIA_DESATUALIZADA`. A aptidão é recalculada uma vez por documento. Cada item recebe um evento de auditoria com `origem: REVISAO_CFOP_LOTE` e `protocolo` (o ID do lote), e o lote recebe `REVISAO_CFOP_LOTE_APLICADA`.
- Idempotência: repetir com a mesma chave devolve o resultado original (`repetida: true`), sem nova gravação. Outra chave na prévia já aplicada (`REVISAO_CFOP_PREVIA_JA_APLICADA`) ou a mesma chave noutra prévia (`REVISAO_CFOP_CHAVE_REUTILIZADA`) dão 409.
- Implantação: aplicar a migration `0019_revisao_cfop_lotes` (`pnpm db:migrate`) antes de publicar a API. A tabela é nova e não altera dados existentes.

## Reaplicação de decisões de CFOP a itens futuros (etapa 3)

Decisões em `fiscal_decisoes_cfop_futuras` (migration `0020`), uma linha por versão imutável. Nenhuma entra ativa por migração; toda ativação parte de um item já corrigido e confirmado pela equipe, com justificativa obrigatória e trilha em `eventos_auditoria`.

- **Equivalência (igualdade exata):** empresa (o estabelecimento declarante é o CNPJ do cadastro), contraparte do declarante, código do produto no emissor, NCM do XML, CFOP do XML (que define a abrangência), sentido para o declarante e CST/CSOSN de ICMS de origem. Sem contraparte, NCM, CFOP do XML ou código do produto, a decisão não pode ser criada. A finalidade da NF-e (`finNFe`) não é persistida hoje e por isso não entra nos critérios.
- **Vigência prospectiva:** a versão alcança um documento cuja primeira entrada no acervo (`documentos_fiscais.criado_em`, preservado nas reimportações e na troca de resumo por XML completo) está entre `ativada_em` e `encerrada_em`, e cuja emissão fiscal é igual ou posterior a `data_inicio`. Documentos já conhecidos antes da ativação, inclusive resumos, e notas com emissão anterior ao início ficam na revisão por período.
- **Modos:** `SUGERIR` (padrão) grava `cfop_sugerido` e `cfop_decisao_futura_id` e mantém o item pendente. `AUTOMATICO` grava o CFOP com `cfop_origem_resolucao = 'DECISAO_FUTURA'`, sem marcar `cfop_manual`, depois de validar catálogo, sentido e abrangência na execução. Devoluções e itens com `REGRA_CONFLITANTE` só recebem sugestão.
- **Precedência:** a decisão só age sobre item ainda pendente e elegível pela política da fila (os mesmos bloqueios). Decisões manuais e classificações conclusivas do motor não são tocadas. Duas versões aplicáveis com destinos diferentes marcam `REGRA_CONFLITANTE`.
- **Onde se aplica:** depois da reconciliação de itens na importação de XML e na distribuição DF-e (`aplicarDecisoesFuturasNoDocumento`), e no plano do reprocessamento (`comDecisaoFutura`), que a prévia mostra. A regra pura é a mesma (`decidirPorDecisoesFuturas`).
- **Pausa e versões:** pausar encerra a janela para novos documentos; documentos que entraram durante a vigência mantêm a decisão em reimportações e reprocessamentos. Alterar ou reativar cria nova versão com nova janela. Uma confirmação manual posterior desfaz o vínculo do item com a decisão.
- **Rotas:** `GET /admin/fiscal/revisao-cfop/lotes/:loteId/contextos`, `GET /admin/fiscal/revisao-cfop/decisoes-futuras?clienteId`, `POST .../decisoes-futuras/simular`, `POST .../decisoes-futuras`, `POST .../decisoes-futuras/:id/pausar` e `POST .../decisoes-futuras/:id/nova-versao`.
- **Implantação:** aplicar a migration `0020_decisoes_cfop_futuras` antes da API. A coluna nova em `documentos_fiscais_itens` é nula e não altera itens existentes.

## Fila agrupada por produto do fornecedor

- `GET /admin/fiscal/revisao-cfop/grupos`: mesmo recorte e filtros da fila por item, uma linha por fornecedor (contraparte) + código do produto + NCM + CFOP do XML + sentido. Traz itens, notas, elegíveis, CFOPs atuais, motivos, bloqueios, período de emissão, a sugestão quando todas as ocorrências concordam e, em grupo de uma ocorrência, o item e a versão para correção direta.
- As notas de um grupo saem de `GET /admin/fiscal/revisao-cfop/itens` com os filtros exatos `codigoProduto`, `contraparte`, `ncm`, `cfopXml` e `tipoOperacao`.
- A prévia do lote aceita `grupos` (até 200 produtos), dentro dos `filtros` atuais. Ocorrências bloqueadas do grupo ficam de fora com o motivo.
- A justificativa passou a ser opcional em todas as ações (lote, ativação, pausa e nova versão das decisões futuras). A autoria e a data já ficam em `eventos_auditoria`. Migration `0021_decisao_futura_justificativa_opcional`.
