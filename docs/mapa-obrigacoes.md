# Mapa mensal de obrigações

O painel em `/admin#mapa-obrigacoes` usa as entregas registradas em guias e folhas e infere as obrigações esperadas com o cadastro, o departamento pessoal e até seis competências anteriores. A inferência começa no mês de criação do cliente. O nível de urgência usa dias de referência e a data da Bahia. Os valores servem ao acompanhamento operacional. A origem e as entregas de cada tipo aparecem no detalhe.

O numerador da cobertura conta tipos esperados com pelo menos um envio. Entregas adicionais de um mesmo tipo ficam no detalhe. O marcador `+N` conta os tipos de envio fora do conjunto esperado. A transição entre DARF e INSS pode satisfazer uma única obrigação previdenciária do departamento pessoal. Cada documento exibe seu tipo original.

## Contratos HTTP

- `GET /api/admin/obrigacoes/painel` retorna o checklist em foco, a matriz de 6 ou 12 competências e o resumo da seleção antes da paginação. Os filtros de tipo e status se aplicam à competência em foco. Com tipo e atraso combinados, a obrigação daquele tipo precisa estar em atraso.
- `GET /api/admin/clientes/:clientId/obrigacoes?competencia=AAAA-MM` retorna o detalhe de um cliente ativo. Os downloads usam as rotas autenticadas de guias e RH.
- `GET /api/admin/dashboard/resumo` mantém o contrato anterior e acrescenta a cobertura por obrigação em `fechamento`. O alerta de atraso usa a competência padrão em fechamento mesmo quando outro mês está em foco.

A API deve estar disponível antes da publicação do frontend. A apuração usa os schemas e índices existentes.

## Verificação local

Execute `pnpm test --runInBand obrigacoes` em `api/`. Para incluir o cenário SQL, aponte `OBRIGACOES_TEST_DATABASE_URL` para um PostgreSQL local descartável com nome terminado em `_test`. A suíte prepara o banco com as migrations existentes.

Com a API e o frontend de teste em execução, rode `pnpm test:e2e obrigacoes-dashboard.spec.ts` em `web/`. Defina `E2E_ADMIN_IDENTIFIER`, `E2E_ADMIN_PASSWORD` e `E2E_OBRIGACOES_CNPJ`. A empresa de teste deve ser ativa, do Simples Nacional e estar sem DAS na competência padrão em fechamento.
