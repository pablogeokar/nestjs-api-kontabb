# Cadastro de navegadores confiáveis — Etapa 1 (Base da API)

Fonte: `PROMPT-CADASTRO-DISPOSITIVOS.md`. Esta etapa entrega só a API: política de autorização, tabelas, fluxo de cadastro, comando operacional e este inventário. `web/` e `extensao/` não mudam (Etapas 2 e 3). Com `STAFF_DEVICE_PILOT_USER_IDS` vazia, o comportamento é o de antes da etapa.

## 1. Inventário de rotas

Gerado lendo os metadados Nest (`@Controller`, verbo, `@UseGuards`, `@Roles`/`@StaffOnly`/`@AdminOnly`, `@ExtensionAccess`, `@RequireRecentMfa`, `@TrustedOriginOnly`) de todos os `*.controller.ts` em `src/`. Total: **373 rotas** em 53 controllers. Todas levam o prefixo global `/api`. Quando o handler não tem `@Roles`, vale o papel do controller; sem papel, qualquer usuário autenticado entra (inclui CLIENTE, e o controller filtra por dono).

Guards: `AuthGuard` aplica a política central (`authorizeRequest`): tipo de sessão, cookie de navegador, versão, `@ExtensionAccess`, papéis e `@RequireRecentMfa`. `RequirePasswordChangedGuard` bloqueia conta com troca de senha pendente. `ColaboradorAuthGuard` e `ColaboradorRequirePasswordChangedGuard` são o portal `/rh/colaborador`, com cookie próprio, fora da política de staff. `TrustedOriginGuard` confere `Origin` nas rotas de pré-autenticação.

### 1.1 Rotas sem `AuthGuard`

| Método | Caminho | Handler | Credencial |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | `AuthController.login` | Pública: autentica por credenciais, sessão própria ou token de redefinição; a política de sessão é aplicada dentro do `AuthService`. |
| POST | `/api/auth/extension/login` | `AuthController.extensionLogin` | Pública: autentica por credenciais, sessão própria ou token de redefinição; a política de sessão é aplicada dentro do `AuthService`. |
| POST | `/api/auth/logout` | `AuthController.logout` | Sem `AuthGuard`: o controller aplica a mesma política (`authorizeRequest`) e aceita sessão `EXTENSAO` (`@ExtensionAccess`). |
| GET | `/api/auth/session` | `AuthController.getSession` | Sem `AuthGuard`: o controller aplica a mesma política (`authorizeRequest`) e aceita sessão `EXTENSAO` (`@ExtensionAccess`). |
| POST | `/api/auth/forgot-password` | `AuthController.forgotPassword` | Pública: autentica por credenciais, sessão própria ou token de redefinição; a política de sessão é aplicada dentro do `AuthService`. |
| POST | `/api/auth/reset-password` | `AuthController.resetPassword` | Pública: autentica por credenciais, sessão própria ou token de redefinição; a política de sessão é aplicada dentro do `AuthService`. |
| GET | `/api/cron/storage-cleanup` | `CronController.runStorageCleanup` | Cron: `Authorization: Bearer <CRON_SECRET>` conferido no controller (credencial própria, sem sessão). |
| GET | `/api/cron/nfse` | `CronController.runNfse` | Cron: `Authorization: Bearer <CRON_SECRET>` conferido no controller (credencial própria, sem sessão). |
| GET | `/api/cron/fiscal-sync` | `CronController.runFiscalSync` | Cron: `Authorization: Bearer <CRON_SECRET>` conferido no controller (credencial própria, sem sessão). |
| GET | `/api/cron/crm-overdue-notices` | `CronController.runCrmOverdueNotices` | Cron: `Authorization: Bearer <CRON_SECRET>` conferido no controller (credencial própria, sem sessão). |
| GET | `/api/cron/financeiro-rotina-mensal` | `CronController.runFinanceiroRotina` | Cron: `Authorization: Bearer <CRON_SECRET>` conferido no controller (credencial própria, sem sessão). |
| POST | `/api/public/faturamento/verificar` | `FaturamentoPublicoController.verificar` | Pública (sem sessão). |
| POST | `/api/public/faturamento/documento` | `FaturamentoPublicoController.documento` | Pública (sem sessão). |
| GET | `/api/health` | `HealthController.check` | Pública (saúde). |

Rotas com guard próprio (não são `AuthGuard`): as 14 `ColaboradorAuthGuard` abaixo (portal RH, cookie próprio) e as 4 rotas de pré-autenticação com `TrustedOriginGuard` (cookie de pré-autenticação, sem sessão).

### 1.2 Rotas com guard de sessão (`AuthGuard`) e rotas de outros guards

Coluna "Marcas": `@ExtensionAccess` (única autorização de sessão `EXTENSAO`), `@RequireRecentMfa` (TOTP confirmado nos últimos 5 min), `@TrustedOriginOnly` (Origin na lista exata).


#### AuditoriaController (`src/auditoria/auditoria.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/auditoria` | `listar` | AuthGuard | ADMIN | — |
| GET | `/api/admin/auditoria/:id` | `obter` | AuthGuard | ADMIN | — |

#### AuthMfaController (`src/auth/auth-mfa.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/auth/mfa/ativacao/iniciar` | `iniciarAtivacao` | TrustedOriginGuard | qualquer autenticado | @TrustedOriginOnly |
| POST | `/api/auth/mfa/ativacao/confirmar` | `confirmarAtivacao` | TrustedOriginGuard | qualquer autenticado | @TrustedOriginOnly |
| POST | `/api/auth/mfa/verificar` | `verificar` | TrustedOriginGuard | qualquer autenticado | @TrustedOriginOnly |
| POST | `/api/auth/solicitacoes-navegador/concluir` | `concluir` | TrustedOriginGuard | qualquer autenticado | @TrustedOriginOnly |
| POST | `/api/auth/mfa/reautenticar` | `reautenticar` | TrustedOriginGuard, AuthGuard | ADMIN, COLABORADOR | — |

#### AuthNavegadoresController (`src/auth/auth-navegadores.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/auth/solicitacoes-navegador` | `listarSolicitacoes` | AuthGuard | ADMIN | — |
| POST | `/api/auth/solicitacoes-navegador/:id/aprovar` | `aprovar` | AuthGuard | ADMIN | @RequireRecentMfa |
| POST | `/api/auth/solicitacoes-navegador/:id/recusar` | `recusar` | AuthGuard | ADMIN | @RequireRecentMfa |
| GET | `/api/auth/navegadores` | `listarProprios` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/auth/admin/navegadores` | `listarStaff` | AuthGuard | ADMIN | — |
| POST | `/api/auth/navegadores/:id/revogar` | `revogar` | AuthGuard | ADMIN, COLABORADOR | — |

#### AuthController (`src/auth/auth.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/auth/change-password` | `changePassword` | AuthGuard | qualquer autenticado | — |

#### ContadoresController (`src/cadastros/contadores/contadores.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/cadastros/contadores/:id/certificado` | `certificadoStatus` | AuthGuard | ADMIN | — |
| POST | `/api/admin/cadastros/contadores/:id/certificado` | `uploadCertificado` | AuthGuard | ADMIN | — |
| DELETE | `/api/admin/cadastros/contadores/:id/certificado` | `removerCertificado` | AuthGuard | ADMIN | — |
| GET | `/api/admin/cadastros/contadores` | `listar` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/cadastros/contadores/:id` | `obter` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/cadastros/contadores` | `criar` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/cadastros/contadores/:id` | `atualizar` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/cadastros/contadores/:id` | `excluir` | AuthGuard | ADMIN, COLABORADOR | — |

#### ClienteController (`src/cliente/cliente.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/cliente/logo` | `getLogo` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/modulos` | `getModulos` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/perfil` | `getPerfil` | AuthGuard | qualquer autenticado | — |
| POST | `/api/cliente/logo` | `uploadLogo` | AuthGuard | qualquer autenticado | — |
| PATCH | `/api/cliente/first-login` | `completeFirstLogin` | AuthGuard | qualquer autenticado | — |

#### ClientesMeController (`src/cliente/cliente.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/clientes/me` | `me` | AuthGuard | qualquer autenticado | — |

#### ClientesController (`src/clientes/clientes.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/clientes` | `list` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/clientes/consulta-cep/:cep` | `lookupCep` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/clientes/consulta-cnpj/:cnpj` | `lookupCnpj` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/clientes/:id` | `get` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/clientes` | `create` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/clientes/batch` | `batchCreate` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/clientes/:id` | `update` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/clientes/:id/suspender` | `suspend` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/clientes/:id/reativar` | `reactivate` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/clientes/:id` | `delete` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/clientes/:id/logo` | `uploadLogo` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/clientes/:id/logo` | `deleteLogo` | AuthGuard | ADMIN, COLABORADOR | — |

#### ColaboradorFotoController (`src/colaborador/colaborador-foto.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/colaborador/foto` | `getFoto` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/colaborador/foto/imagem` | `getImagem` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |
| POST | `/api/colaborador/foto` | `upload` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |
| DELETE | `/api/colaborador/foto` | `remove` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |

#### ColaboradorLogoController (`src/colaborador/colaborador-logo.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/colaborador/logo/imagem` | `getImagem` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |

#### ColaboradorController (`src/colaborador/colaborador.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/colaborador/auth/login` | `login` | ColaboradorAuthGuard | qualquer autenticado | — |
| POST | `/api/colaborador/auth/logout` | `logout` | ColaboradorAuthGuard | qualquer autenticado | — |
| GET | `/api/colaborador/auth/session` | `getSession` | ColaboradorAuthGuard | qualquer autenticado | — |
| GET | `/api/colaborador/logo` | `getLogo` | ColaboradorAuthGuard | qualquer autenticado | — |
| POST | `/api/colaborador/auth/trocar-senha` | `trocarSenha` | ColaboradorAuthGuard | qualquer autenticado | — |
| GET | `/api/colaborador/perfil` | `getPerfil` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/colaborador/recibos` | `listRecibos` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/colaborador/recibos/:id` | `getRecibo` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/colaborador/recibos/:id/pdf` | `getReciboPdf` | ColaboradorAuthGuard, ColaboradorRequirePasswordChangedGuard | qualquer autenticado | — |

#### CrmController (`src/crm/crm.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/crm/clientes/:clienteId/boas-vindas` | `reenviarEmailBoasVindas` | AuthGuard | ADMIN | — |
| POST | `/api/admin/crm/clientes/:clienteId/obrigacoes-vencidas` | `enviarEmailObrigacoesVencidas` | AuthGuard | ADMIN | — |

#### FinanceiroAdminController (`src/financeiro/controllers/financeiro-admin.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/financeiro/tipos-lancamento` | `listTipos` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/tipos-lancamento` | `createTipo` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/financeiro/tipos-lancamento/:id` | `updateTipo` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/servicos-contrato` | `listServicosContrato` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/contratos/preferencias` | `getContratoPreferencias` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/financeiro/contratos/preferencias` | `putContratoPreferencias` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/contratos` | `listContratos` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/contratos/cliente/:clienteId` | `getContrato` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/contratos/cliente/:clienteId/pdf` | `imprimirContrato` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/financeiro/contratos/cliente/:clienteId` | `upsertContrato` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/contratos/cliente/:clienteId/aditivos` | `listarAditivos` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/contratos/cliente/:clienteId/reajustes/previa` | `previaReajuste` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/contratos/cliente/:clienteId/reajustes` | `reajustar` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/contratos/cliente/:clienteId/aditivos/:aditivoId/pdf` | `imprimirAditivo` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/lancamentos` | `listLancamentos` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/lancamentos` | `createLancamento` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/financeiro/lancamentos/:id/cancelar` | `cancelarLancamento` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/faturas` | `listFaturas` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/faturas/gerar-lote` | `gerarLote` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/financeiro/faturas/movimentacao` | `excluirMovimentacao` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/faturas/avulsa` | `gerarAvulsa` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/faturas/:id` | `getFatura` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/faturas/:id/pdf` | `imprimirFatura` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/faturas/:id/baixas/:baixaId/recibo` | `imprimirRecibo` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/faturas/:id/cancelar` | `cancelarFatura` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/faturas/:id/baixas` | `registrarBaixa` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/financeiro/baixas/:id/estornar` | `estornarBaixa` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/financeiro/dashboard` | `getDashboard` | AuthGuard | ADMIN, COLABORADOR | — |

#### FinanceiroClienteController (`src/financeiro/controllers/financeiro-cliente.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/cliente/financeiro/resumo` | `resumo` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/cliente/financeiro/faturas` | `listFaturas` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/cliente/financeiro/faturas/:id` | `getFatura` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/cliente/financeiro/faturas/:id/pdf` | `imprimirFatura` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/cliente/financeiro/contrato/pdf` | `imprimirContrato` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/cliente/financeiro/faturas/:id/baixas/:baixaId/recibo` | `imprimirRecibo` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/cliente/financeiro/extrato` | `extrato` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |

#### AdminFiscalController (`src/fiscal/controllers/admin-fiscal.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/fiscal/certificados/upload` | `uploadCertificado` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/certificados` | `listCertificados` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/sincronizar` | `sincronizar` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/status` | `getStatusSincronizacao` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/documentos/importar-xml` | `importarXmls` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/fiscal/documentos/movimentacao` | `excluirMovimentacaoMes` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/documentos/importar-chaves/preview` | `analisarListagemChaves` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/documentos/importar-chaves/executar` | `executarImportacaoChaves` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/documentos/clientes` | `listClientesComDocumentos` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/documentos` | `listDocumentos` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/itens` | `listItens` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/fiscal/itens/:itemId/cfop` | `editarCfopItem` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/revisao-cfop/itens` | `listarRevisaoCfop` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/revisao-cfop/previa` | `previaLoteRevisaoCfop` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/revisao-cfop/previa/:previaId` | `obterPreviaLoteRevisaoCfop` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/revisao-cfop/aplicar` | `aplicarLoteRevisaoCfop` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/revisao-cfop/lotes/:loteId/contextos` | `contextosDoLote` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/revisao-cfop/decisoes-futuras` | `listarDecisoesFuturas` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/revisao-cfop/decisoes-futuras/simular` | `simularDecisaoFutura` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/revisao-cfop/decisoes-futuras` | `criarDecisaoFutura` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/revisao-cfop/decisoes-futuras/:id/pausar` | `pausarDecisaoFutura` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/revisao-cfop/decisoes-futuras/:id/nova-versao` | `novaVersaoDecisaoFutura` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/revisao-cfop/grupos` | `listarGruposRevisaoCfop` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/fiscal/revisao-cfop/itens/:itemId/cfop` | `corrigirCfopRevisao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/cte` | `listCtes` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/fiscal/cte/:documentoId/cfop` | `editarCfopCte` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/documentos/:id/itens` | `listItensDocumento` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/c190` | `getC190` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/d100` | `getD100` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/d190` | `getD190` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/cte/apuracao-icms` | `getApuracaoIcmsFrete` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/produtos-0200` | `getProdutos0200` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/livros-icms` | `getResumoLivros` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/livros-iss` | `getLivroIss` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/livros-iss/pdf` | `getLivroIssPdf` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/relatorios/apuracao-icms` | `getApuracaoIcms` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/fiscal/documentos/:id` | `excluirDocumento` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/documentos/:id/download-xml` | `downloadXml` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/documentos/:id/buscar-xml` | `buscarXmlCompleto` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/documentos/:id/danfe` | `getDanfe` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/dashboard` | `getDashboard` | AuthGuard | ADMIN, COLABORADOR | — |

#### AdminCfopController (`src/fiscal/controllers/cfop.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/cfops` | `list` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/cfops/equivalencias` | `listEquivalencias` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/cfops/:codigo` | `get` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/cfops` | `create` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/fiscal/cfops/:codigo` | `update` | AuthGuard | ADMIN | — |
| POST | `/api/admin/fiscal/cfops/equivalencias` | `createEquivalencia` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/fiscal/cfops/equivalencias/:id` | `updateEquivalencia` | AuthGuard | ADMIN | — |
| DELETE | `/api/admin/fiscal/cfops/equivalencias/:id` | `deleteEquivalencia` | AuthGuard | ADMIN | — |

#### AdminEscrituracaoFiscalController (`src/fiscal/controllers/cfop.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/fiscal/reprocessar-escrituracao` | `reprocessar` | AuthGuard | ADMIN | — |
| POST | `/api/admin/fiscal/reprocessar-escrituracao/previa` | `previa` | AuthGuard | ADMIN | — |

#### ClienteCfopController (`src/fiscal/controllers/cfop.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/fiscal/cfops` | `list` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/cfops/equivalencias` | `listEquivalencias` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/cfops/:codigo` | `get` | AuthGuard | qualquer autenticado | — |

#### ClienteFiscalController (`src/fiscal/controllers/cliente-fiscal.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/fiscal/certificado/upload` | `uploadCertificado` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/certificado` | `getCertificadoStatus` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/status` | `getStatusSincronizacao` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/documentos/importar-xml` | `importarXmls` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/documentos/importar-chaves/preview` | `analisarListagemChaves` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/documentos/importar-chaves/executar` | `executarImportacaoChaves` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/documentos` | `listDocumentos` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/itens` | `listItens` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/cte` | `listCtes` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/documentos/:id/itens` | `listItensDocumento` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/c190` | `getC190` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/d100` | `getD100` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/d190` | `getD190` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/cte/apuracao-icms` | `getApuracaoIcmsFrete` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/produtos-0200` | `getProdutos0200` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/livros-icms` | `getResumoLivros` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/livros-iss` | `getLivroIss` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/livros-iss/pdf` | `getLivroIssPdf` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/relatorios/apuracao-icms` | `getApuracaoIcms` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/documentos/:id/download-xml` | `downloadXml` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/documentos/:id/danfe` | `getDanfe` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/documentos/:id/buscar-xml` | `buscarXmlCompleto` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/documentos/:id/manifestar` | `manifestarDocumento` | AuthGuard | qualquer autenticado | — |

#### FaturamentoClienteController (`src/fiscal/controllers/faturamento.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/cliente/fiscal/faturamento` | `listar` | AuthGuard | CLIENTE | — |
| POST | `/api/cliente/fiscal/faturamento` | `emitir` | AuthGuard | CLIENTE | — |
| GET | `/api/cliente/fiscal/faturamento/:codigo/pdf` | `pdf` | AuthGuard | CLIENTE | — |

#### AdminFiscalApuracaoController (`src/fiscal/controllers/fiscal-apuracao.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/apuracao/fechamentos/status` | `statusFechamento` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/fechamentos/reabrir` | `reabrirFechamento` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/difal-entrada` | `apurarDifal` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/antecipacao-parcial/simular` | `simularAntecipacaoParcial` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/antecipacao-parcial/espelho` | `espelhoAntecipacaoParcial` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/rollout/inventario` | `inventarioRollout` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/rollout/metricas` | `metricasRollout` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/onboarding/matriz` | `matrizOnboarding` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/ciap/importar` | `importarBens` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/ciap/bens` | `registrarBem` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/ciap/apropriar` | `apropriarCiap` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/ciap/corrigir` | `corrigirApropriacaoCiap` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/ciap/migrar-identidade` | `migrarIdentidadeCiap` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/fiscal/apuracao/ciap/bens/:id/baixa` | `baixarBem` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/guias/central` | `centralGuias` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/apuracao/guias/:id/espelho` | `espelhoGuia` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/guias` | `criarGuia` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/fiscal/apuracao/guias/:id/pagamento` | `marcarPagamento` | AuthGuard | ADMIN, COLABORADOR | — |
| PATCH | `/api/admin/fiscal/apuracao/guias/:id/emissao-orgao` | `marcarEmitidaNoOrgao` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/guias/:id/eventos` | `registrarEventoPagamento` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/fiscal/apuracao/guias/:id` | `cancelarGuia` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/entregas` | `registrarEntrega` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/apuracao/entregas/retificar` | `retificarEntrega` | AuthGuard | ADMIN, COLABORADOR | — |

#### ClienteFiscalApuracaoController (`src/fiscal/controllers/fiscal-apuracao.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/fiscal/apuracao/icms` | `apurarIcms` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/resultado/:fechamentoId` | `projetarResultado` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/ciap/bens` | `listarBensCiap` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/ciap` | `apurarCiap` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/ciap/diagnostico` | `diagnosticarCiap` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/difal-entrada` | `apurarDifal` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/antecipacao-parcial/espelho` | `memoriaAntecipacaoParcial` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/pis-cofins` | `apurarPisCofins` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/guias` | `listarGuias` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/guias/resumo` | `resumoGuias` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/guias/:id/trilha` | `trilhaGuia` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/entregas` | `listarEntregas` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/onboarding/matriz` | `matrizOnboarding` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/rollout/inventario` | `inventarioRollout` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/apuracao/rollout/metricas` | `metricasRollout` | AuthGuard | qualquer autenticado | — |

#### IcmsRegrasController (`src/fiscal/controllers/icms-regras.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/icms/regras` | `consultar` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/icms/regras` | `salvar` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/fiscal/icms/regras/enquadramento` | `salvarEnquadramento` | AuthGuard | ADMIN | — |
| DELETE | `/api/admin/fiscal/icms/regras/enquadramento` | `removerEnquadramento` | AuthGuard | ADMIN | — |
| POST | `/api/admin/fiscal/icms/regras/homologar` | `homologar` | AuthGuard | ADMIN | — |

#### PerfilFiscalController (`src/fiscal/controllers/perfil-fiscal.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/clientes/:clienteId/perfis-fiscais` | `listar` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/clientes/:clienteId/perfis-fiscais` | `registrar` | AuthGuard | ADMIN | — |
| DELETE | `/api/admin/fiscal/clientes/:clienteId/perfis-fiscais/:perfilId` | `remover` | AuthGuard | ADMIN | — |

#### RecuperacaoPortalController (`src/fiscal/controllers/recuperacao-portal.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/fiscal/recuperacao-portal/preparar` | `preparar` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/recuperacao-portal/importar` | `importar` | AuthGuard | ADMIN, COLABORADOR | — |

#### RegrasEstaduaisController (`src/fiscal/controllers/regras-estaduais.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/regras-estaduais/difal` | `consultarDifal` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/regras-estaduais/difal` | `salvarDifal` | AuthGuard | ADMIN | — |
| GET | `/api/admin/fiscal/regras-estaduais/st` | `consultarSt` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/regras-estaduais/st` | `salvarSt` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/fiscal/regras-estaduais/st/fonte` | `aprovarFonteSt` | AuthGuard | ADMIN | — |
| DELETE | `/api/admin/fiscal/regras-estaduais/st` | `removerSt` | AuthGuard | ADMIN | — |

#### AdminRegrasFiscaisController (`src/fiscal/controllers/regras-fiscais.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| PATCH | `/api/admin/fiscal/regras/itens/:itemId/destinacao` | `definirDestinacao` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/regras/simular` | `simular` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/regras/globais` | `listarGlobais` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/regras/globais` | `criarGlobal` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/regras/globais/:id` | `atualizarGlobal` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/fiscal/regras/globais/:id` | `removerGlobal` | AuthGuard | ADMIN, COLABORADOR | — |

#### ClienteRegrasFiscaisController (`src/fiscal/controllers/regras-fiscais.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/fiscal/regras/simular` | `simular` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/regras` | `listar` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/regras` | `criar` | AuthGuard | qualquer autenticado | — |
| PUT | `/api/fiscal/regras/:id` | `atualizar` | AuthGuard | qualquer autenticado | — |
| DELETE | `/api/fiscal/regras/:id` | `remover` | AuthGuard | qualquer autenticado | — |
| PATCH | `/api/fiscal/regras/itens/:itemId/destinacao` | `definirDestinacao` | AuthGuard | qualquer autenticado | — |

#### SimplesBeneficiosController (`src/fiscal/controllers/simples-beneficios.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/simples/beneficios` | `listar` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/simples/beneficios` | `salvar` | AuthGuard | ADMIN, COLABORADOR | — |

#### AdminSimplesNacionalController (`src/fiscal/controllers/simples-nacional.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/simples/tabelas` | `listarTabelas` | AuthGuard | ADMIN | — |
| GET | `/api/admin/fiscal/simples/sublimites` | `listarSublimites` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/fiscal/simples/sublimites` | `salvarSublimite` | AuthGuard | ADMIN | — |
| POST | `/api/admin/fiscal/simples/tabelas` | `criarTabela` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/fiscal/simples/tabelas/:id` | `editarTabela` | AuthGuard | ADMIN | — |
| GET | `/api/admin/fiscal/simples/historico` | `listarHistorico` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/simples/historico` | `salvarHistorico` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/simples/apuracao` | `obterApuracao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/simples/apuracao/pdf` | `gerarRelatorioApuracao` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/simples/apurar` | `apurar` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/simples/fechar` | `fechar` | AuthGuard | ADMIN, COLABORADOR | — |

#### ClienteSimplesNacionalController (`src/fiscal/controllers/simples-nacional.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/fiscal/simples/tabelas` | `listarTabelas` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/simples/apuracao` | `obterApuracao` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/simples/receita-bruta` | `receitaBruta` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/simples/apuracao/pdf` | `gerarRelatorioApuracao` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/simples/elegibilidade` | `elegibilidade` | AuthGuard | qualquer autenticado | — |

#### AdminDestdaController (`src/fiscal/destda/destda.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/destda/configuracao` | `obterConfiguracao` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/destda/configuracao` | `atualizarConfiguracao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/destda/preview` | `preview` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/destda/gerar` | `gerar` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/destda/historico` | `historico` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/destda/arquivos/:id/download` | `baixar` | AuthGuard | ADMIN, COLABORADOR | — |

#### ClienteDestdaController (`src/fiscal/destda/destda.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/fiscal/destda/configuracao` | `obterConfiguracao` | AuthGuard | qualquer autenticado | — |
| PUT | `/api/fiscal/destda/configuracao` | `atualizarConfiguracao` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/destda/preview` | `preview` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/destda/gerar` | `gerar` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/destda/historico` | `historico` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/destda/arquivos/:id/download` | `baixar` | AuthGuard | qualquer autenticado | — |

#### AdminSpedEfdController (`src/fiscal/sped/sped-efd.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/fiscal/sped/configuracao` | `obterConfiguracao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/sped/contexto-apuracao` | `obterContextoApuracao` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/sped/contexto-apuracao` | `atualizarContextoApuracao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/sped/inventario` | `obterInventario` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/sped/inventario` | `atualizarInventario` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/fiscal/sped/configuracao` | `atualizarConfiguracao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/fiscal/sped/efd-icms-ipi/preview` | `preview` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/fiscal/sped/efd-icms-ipi/gerar` | `gerar` | AuthGuard | ADMIN, COLABORADOR | — |

#### ClienteSpedEfdController (`src/fiscal/sped/sped-efd.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/fiscal/sped/configuracao` | `obterConfiguracao` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/sped/contexto-apuracao` | `obterContextoApuracao` | AuthGuard | qualquer autenticado | — |
| PUT | `/api/fiscal/sped/contexto-apuracao` | `atualizarContextoApuracao` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/sped/inventario` | `obterInventario` | AuthGuard | qualquer autenticado | — |
| PUT | `/api/fiscal/sped/inventario` | `atualizarInventario` | AuthGuard | qualquer autenticado | — |
| PUT | `/api/fiscal/sped/configuracao` | `atualizarConfiguracao` | AuthGuard | qualquer autenticado | — |
| GET | `/api/fiscal/sped/efd-icms-ipi/preview` | `preview` | AuthGuard | qualquer autenticado | — |
| POST | `/api/fiscal/sped/efd-icms-ipi/gerar` | `gerar` | AuthGuard | qualquer autenticado | — |

#### ClientGuiasAdminController (`src/guias/guias-admin.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/clientes/:clientId/guias` | `list` | AuthGuard | ADMIN, COLABORADOR | — |

#### GuiasAdminController (`src/guias/guias-admin.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/guias` | `list` | AuthGuard | ADMIN, COLABORADOR | @ExtensionAccess |
| DELETE | `/api/admin/guias/:id` | `delete` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/guias/:id/notificar` | `notify` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/guias/:id/visualizacoes` | `views` | AuthGuard | ADMIN, COLABORADOR | — |

#### GuiasClienteController (`src/guias/guias-cliente.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/cliente/guias` | `list` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |

#### GuiasController (`src/guias/guias.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/guias/:id` | `getSignedUrl` | AuthGuard | qualquer autenticado | — |
| GET | `/api/guias/:id/comprovante` | `getReceiptSignedUrl` | AuthGuard | qualquer autenticado | — |
| PATCH | `/api/guias/:id/pagar` | `confirmPayment` | AuthGuard | qualquer autenticado | @ExtensionAccess |
| PATCH | `/api/guias/:id/comprovante` | `attachReceiptToPaidGuia` | AuthGuard | ADMIN, COLABORADOR | @ExtensionAccess |

#### DashboardController (`src/health/dashboard.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/dashboard/resumo` | `getResumo` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/dashboard` | `getDashboardData` | AuthGuard | ADMIN, COLABORADOR | — |

#### NfseAdminController (`src/nfse/nfse-admin.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/clientes/:id/nfse/configuracoes` | `listarConfiguracoes` | AuthGuard | ADMIN, COLABORADOR | — |
| PUT | `/api/admin/clientes/:id/nfse/configuracoes` | `salvarConfiguracao` | AuthGuard | ADMIN | — |
| GET | `/api/admin/clientes/:id/nfse/servicos` | `listarServicos` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/clientes/:id/nfse/servicos` | `criarServico` | AuthGuard | ADMIN | — |
| PATCH | `/api/admin/clientes/:id/nfse/servicos/:servicoId` | `atualizarServico` | AuthGuard | ADMIN | — |
| PUT | `/api/admin/clientes/:id/nfse/servicos/:servicoId` | `editarServico` | AuthGuard | ADMIN | — |
| GET | `/api/admin/clientes/:id/nfse/prontidao` | `avaliarProntidao` | AuthGuard | ADMIN, COLABORADOR | — |

#### NfseTabelasController (`src/nfse/nfse-tabelas.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/nfse/tabelas` | `fontes` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/nfse/tabelas/sugestoes/:codigo` | `sugestoes` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/nfse/tabelas/:tabela` | `buscar` | AuthGuard | ADMIN, COLABORADOR | — |

#### NfseController (`src/nfse/nfse.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/cliente/nfse/contexto` | `getContexto` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse` | `listar` | AuthGuard | qualquer autenticado | — |
| POST | `/api/cliente/nfse/rascunhos` | `criar` | AuthGuard | qualquer autenticado | — |
| PATCH | `/api/cliente/nfse/rascunhos/:id` | `atualizar` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse/tomadores` | `listarTomadores` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse/tomadores/:documento` | `consultarTomador` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse/:id` | `obter` | AuthGuard | qualquer autenticado | — |
| POST | `/api/cliente/nfse/:id/validar` | `validar` | AuthGuard | qualquer autenticado | — |
| POST | `/api/cliente/nfse/:id/emitir` | `emitir` | AuthGuard | qualquer autenticado | — |
| POST | `/api/cliente/nfse/:id/cancelar` | `cancelar` | AuthGuard | qualquer autenticado | — |
| POST | `/api/cliente/nfse/:id/novo-rascunho` | `novoRascunho` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse/:id/xml` | `xml` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse/:id/danfse` | `danfse` | AuthGuard | qualquer autenticado | — |
| GET | `/api/cliente/nfse/:id/eventos/:eventoId/xml` | `xmlEvento` | AuthGuard | qualquer autenticado | — |

#### ObrigacoesAdminController (`src/obrigacoes/obrigacoes-admin.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/obrigacoes/painel` | `painel` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/clientes/:clientId/obrigacoes` | `detalhe` | AuthGuard | ADMIN, COLABORADOR | — |

#### RhAdminController (`src/rh/rh-admin.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/rh/folhas` | `listFolhas` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId` | `getFolha` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId/funcionarios` | `listFolhaFuncionarios` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/clientes/:clienteId/folhas` | `listClienteFolhas` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/clientes/:clienteId/funcionarios` | `listClienteFuncionarios` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/clientes/:clienteId/resumo` | `getClienteResumo` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/recibo/:itemFolhaId` | `getRecibo` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/rh/folhas/:folhaId` | `deleteFolha` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId/download` | `downloadFolha` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId/recibos` | `getAllRecibos` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId/visualizacoes` | `listFolhaVisualizacoes` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId/rescisao` | `getRescisao` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/folhas/:folhaId/rescisao/documentos/:documentoId/download` | `downloadRescisaoDocumento` | AuthGuard | ADMIN, COLABORADOR | — |
| DELETE | `/api/admin/rh/folhas/:folhaId/rescisao/documentos/:documentoId` | `deleteRescisaoDocumento` | AuthGuard | ADMIN, COLABORADOR | — |
| GET | `/api/admin/rh/dashboard` | `dashboard` | AuthGuard | ADMIN, COLABORADOR | — |

#### RhClienteController (`src/rh/rh-cliente.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/rh/folhas` | `listFolhas` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/folhas/:folhaId` | `getFolha` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/folhas/:folhaId/download` | `downloadFolha` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/folhas/:folhaId/rescisao` | `getRescisao` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/folhas/:folhaId/rescisao/documentos/:documentoId/download` | `downloadRescisaoDocumento` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/folhas/:folhaId/funcionarios` | `listFolhaFuncionarios` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/folhas/:folhaId/recibos` | `getAllRecibos` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/funcionarios` | `listFuncionarios` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/funcionarios/:funcionarioId/historico` | `getHistorico` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/resumo` | `getResumo` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/recibo/:itemFolhaId` | `getRecibo` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |
| GET | `/api/rh/dashboard` | `dashboard` | AuthGuard, RequirePasswordChangedGuard | qualquer autenticado | — |

#### RhUploadController (`src/rh/rh-upload.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/rh/upload` | `upload` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/rh/folhas/:folhaId/rescisao/documentos` | `anexarDocumentoRescisao` | AuthGuard | ADMIN, COLABORADOR | — |

#### StorageAdminController (`src/storage/storage.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/storage/cleanup` | `cleanup` | AuthGuard | ADMIN | — |
| POST | `/api/admin/storage/reconcile` | `reconcile` | AuthGuard | ADMIN | — |

#### UploadController (`src/upload/upload.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| POST | `/api/admin/upload` | `upload` | AuthGuard | ADMIN, COLABORADOR | — |
| POST | `/api/admin/upload/validate` | `validate` | AuthGuard | ADMIN, COLABORADOR | — |

#### UsuariosController (`src/usuarios/usuarios.controller.ts`)

| Método | Caminho | Handler | Guards | Papéis | Marcas |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/admin/usuarios` | `list` | AuthGuard | ADMIN | — |
| POST | `/api/admin/usuarios` | `create` | AuthGuard | ADMIN | — |
| PATCH | `/api/admin/usuarios/:id` | `update` | AuthGuard | ADMIN | — |
| DELETE | `/api/admin/usuarios/:id` | `delete` | AuthGuard | ADMIN | — |
| PATCH | `/api/admin/usuarios/:id/password` | `changePassword` | AuthGuard | ADMIN | — |

## 2. Consumidores de Bearer

O Bearer é aceito pela política só para sessão do tipo `EXTENSAO`, e só nas 5 rotas com `@ExtensionAccess`. Token `WEB_STAFF` em Bearer é recusado (401). Sessões `LEGADA` seguem aceitas por Bearer ou cookie para quem está fora da exigência (lista piloto ou `STAFF_DEVICE_ENFORCE_ALL`, ver [guia da Etapa 3](cadastro-dispositivos-etapa3.md)).

| Consumidor | Uso | Observação |
| --- | --- | --- |
| `extensao/popup.js:171` | `Authorization: Bearer ${session.token}` com o token de `POST /api/auth/extension/login` (sessão Bearer de 1 h) | Etapa 2 troca o login por senha pelo pareamento a partir de uma sessão web; `extension/login` já devolve 403 `LOGIN_EXTENSAO_NAO_PERMITIDO` para conta sob a exigência (piloto ou `STAFF_DEVICE_ENFORCE_ALL`). A Etapa 3 mantém a rota para contas fora da exigência e para rollback. |
| `CronController` (`src/cron/cron.controller.ts`) | `Authorization: Bearer <CRON_SECRET>` nas 5 rotas `/api/cron/*` | Credencial própria, sem sessão e fora do `AuthGuard`. Não muda. |
| `web/tests/e2e/simples-beneficios.spec.ts` | `Bearer COLABORADOR`/`CLIENTE`/`ADMIN` | Tokens falsos de mock do Playwright, sem chamada real à API. |
| Swagger (`src/main.ts`, esquema `session-token`) | `addBearerAuth` fora de produção; controllers marcam `@ApiBearerAuth('session-token')` | Só documentação. |
| Testes da API | `session-token.spec.ts`, `session-policy.spec.ts`, `auth.guard.spec.ts`, `extension-login.spec.ts`, `staff-devices.pg.integration.spec.ts`, `scripts/test-simples-beneficios-api.ts` | Sessões e tokens sintéticos. |

Conferência por grep em `web/` (`lib`, `app`, `components`, `hooks`, `server`, `scripts`, `tests`, `proxy.ts`, `next.config.ts`) e `extensao/`: nenhuma ocorrência de `x-auth-response-token`. O cabeçalho só existe no `AuthController` e continua para contas fora da exigência; a Etapa 3 não o remove (contrato de CLIENTE e de Bearer de servidor) e o registra como dívida ([guia da Etapa 3](cadastro-dispositivos-etapa3.md)). O `web/` autentica por cookie (`better-auth.session_token`), sem Bearer.

## 3. Decisões e parâmetros

- Piloto: `STAFF_DEVICE_PILOT_USER_IDS` (CSV de `user.id`, vazia por padrão). Fora da lista nada muda. Na lista: login só por desafio, sessão `LEGADA` de staff recusada (401 `SESSAO_LEGADA_NAO_PERMITIDA`), `extension/login` recusado, Bearer só para `EXTENSAO`. Sessões de tipo novo são sempre validadas por inteiro, mesmo se o ID sair da lista.
- Chave TOTP: `STAFF_TOTP_ENCRYPTION_KEY` (mín. 32 caracteres, diferente de `BETTER_AUTH_SECRET` e `CERTIFICATE_ENCRYPTION_KEY`; obrigatória quando a lista piloto não é vazia). AES-256-GCM, chave HKDF-SHA256, AAD = `userId`, formato `v1:iv:tag:dados`. O comando operacional não usa a chave.
- TOTP: biblioteca `otpauth` 9.6.0, SHA-1, 6 dígitos, 30 s, janela ±1; o contador aceito vai a `usuarios_seguranca.totp_ultimo_contador` com `UPDATE ... WHERE ultimo < contador` (anti-reuso atômico).
- Prazos: desafio de pré-autenticação 5 min; sessão `WEB_STAFF` 8 h absolutas; MFA recente 5 min; solicitação de navegador 30 min; navegador de não ADMIN expira 30 dias após o cadastro, e o de ADMIN nunca expira; convite 30 min por padrão e 24 h no máximo.
- Limites: 5 tentativas por desafio (coluna), 10 TOTP por conta em 15 min (`mfa-conta:<userId>`; ativação usa `mfa-ativacao:<userId>`), 5 tentativas do código de verificação por solicitação.
- Cookies: `__Host-kontabb-preauth`, `__Host-kontabb-device`, `__Host-kontabb-solicitacao` em produção (`Secure; HttpOnly; SameSite=Lax; Path=/`, sem `Domain`); fora dela, `kontabb-preauth`, `kontabb-device`, `kontabb-solicitacao`, sem `Secure`. O cookie de sessão mantém nome e formato assinado atuais.
- Primeiro navegador: `navegadores_primeiro_cadastro` (singleton) é a única trava. Revogar, expirar ou apagar navegadores, usuários ou sessões nunca reabre o auto-cadastro, nem a recuperação operacional.
- Códigos de erro: 401 `SESSAO_INVALIDA`, `NAVEGADOR_INVALIDO`, `SESSAO_LEGADA_NAO_PERMITIDA`, `CREDENCIAL_AMBIGUA`, `DESAFIO_INVALIDO`, `CODIGO_INVALIDO`, `CONVITE_INVALIDO`, `SOLICITACAO_INVALIDA`; 403 `SEM_PERMISSAO`, `MFA_RECENTE_NECESSARIO`, `EXTENSAO_ROTA_NAO_PERMITIDA`, `ORIGEM_NAO_AUTORIZADA`, `LOGIN_EXTENSAO_NAO_PERMITIDO`; 400 `CONFIRMACAO_NAVEGADOR_NECESSARIA`; 404 `NAVEGADOR_NAO_ENCONTRADO`; 409 `ETAPA_INVALIDA`, `SOLICITACAO_PENDENTE`, `SOLICITACAO_INDISPONIVEL`, `NAVEGADOR_JA_REVOGADO`; 429 `RATE_LIMITED`.
- Migração: `drizzle/0028_dispositivos_staff_base.sql` (aditiva: seis tabelas novas, colunas novas em `session`, `DROP NOT NULL` em `session.token`).
- Limitação conhecida: trocar a senha sem revogar navegadores não cancela uma solicitação já `APROVADA` e ainda não concluída; o prazo de 30 min limita a janela.

## 4. Convite e recuperação (comando operacional)

Comando: `pnpm seguranca:staff <subcomando> ...` (`scripts/seguranca-staff.ts`, no estilo de `reaplicar-simples-nacional.ts`). O padrão é **simulação**: valida tudo e não grava. Com `--execute` exige `--expect-database` e `--expect-host` iguais à conexão real. `--confirmo-identidade` é obrigatório: o operador afirma que verificou a identidade do titular por um canal independente. O operador registrado é `--executor` mais o usuário do sistema operacional.

```bash
# Convite de ativação do autenticador (qualquer staff)
pnpm seguranca:staff emitir-convite --email pessoa@kontabb.com.br --tipo ativacao \
  --executor "Nome do operador" --justificativa "Ticket 123: novo colaborador" --confirmo-identidade
# Depois de conferir a simulação:
pnpm seguranca:staff emitir-convite --email pessoa@kontabb.com.br --tipo ativacao \
  --executor "Nome do operador" --justificativa "Ticket 123: novo colaborador" --confirmo-identidade \
  --execute --expect-database <banco> --expect-host <host>

# Convite de navegador: só ADMIN com autenticador ativo (verificação extra do ADMIN sem navegador confiável)
pnpm seguranca:staff emitir-convite --tipo navegador --email admin@kontabb.com.br ...

# Recuperação de autenticador perdido ou comprometido
pnpm seguranca:staff recuperar-autenticador --email pessoa@kontabb.com.br \
  --executor "Nome do operador" --justificativa "Ticket 124: celular perdido" --confirmo-identidade
```

`--validade-minutos` vai de 1 a 1440 (padrão 30). O convite (`kvc_...`) aparece **uma única vez** na saída padrão: repasse por canal separado do e-mail e não o copie para chat, ticket ou log. No banco fica só o sha256, e nada disso vai para log, auditoria, URL ou e-mail. Emitir um convite novo da mesma finalidade invalida o anterior.

`--saida-arquivo <caminho absoluto>` (opcional, só com `--execute`) grava o convite em arquivo novo com modo `0600` em vez da saída padrão; a saída padrão mostra só o id do convite e o caminho. O caminho precisa ser absoluto, estar numa pasta existente fora do repositório e não existir ainda (nunca sobrescreve). A validação acontece antes de emitir o convite. Repasse o conteúdo por canal separado e apague o arquivo depois. Sem a opção, o comportamento anterior (stdout, uma vez) continua. Atenção: `pnpm seguranca:staff` carrega `--env-file=.env`; confira que o `DATABASE_URL` resultante é o do banco pretendido.
`recuperar-autenticador`, numa única transação: apaga o TOTP e o contador, incrementa a versão de segurança, apaga todas as sessões da conta, revoga os navegadores, cancela solicitações pendentes ou aprovadas, apaga desafios pendentes, invalida convites abertos, emite um convite de ativação e audita `RECUPERACAO_OPERACIONAL`. Depois do commit, avisa o titular por e-mail (melhor esforço, texto fixo). O marco do primeiro cadastro não é tocado. O titular entra com a senha, usa o convite para ativar um novo autenticador e, como não há navegador confiável, segue para solicitação (ou, sendo ADMIN, usa um convite de navegador).

Auditoria (`eventos_auditoria`, ator nulo): `CONVITE_SEGURANCA_EMITIDO` e `RECUPERACAO_OPERACIONAL` com `operador`, `finalidade`, `conviteId` e `justificativa`. O painel só exibe `operador` e `conviteId`.

## 5. Pendências

### Etapa 2 (web e extensão)
Concluída em `cadastro-dispositivos-etapa2.md` (validação com o Chrome real da equipe ainda pendente, ver `.agents/tasks/cadastro-dispositivos-etapa2/relatorio.md`):
- Concluído: estado pendente (`AUTENTICACAO_PENDENTE`, `SOLICITACAO_PENDENTE`) em `web/lib/auth-client.ts`, com telas de TOTP, ativação com QR, solicitação e código de verificação.
- Concluído: Perfil → Segurança (navegadores, revogação, reautenticação com TOTP, aprovação de solicitações por ADMIN).
- Concluído: pareamento da extensão (API, página `/admin/autorizar-extensao`, `externally_connectable`, `onMessageExternal`), com `@TrustedOriginOnly` no endpoint de autorização.
- Concluído: testes Playwright dos fluxos novos (API simulada e pilha real).
- Pendente: teste com o Chrome com a extensão realmente instalada.
- Pendente: conferir o `Origin` dos chamadores de `web/lib/api.ts` (chamadas de servidor não enviam `Origin` nem `Sec-Fetch-Site`).
- Pendente (movido para a Etapa 3): renomear o cookie de sessão para `__Host-` (exige mudança coordenada em `web/`).
### Etapa 3 (ativação geral)
Entregue em [guia da Etapa 3](cadastro-dispositivos-etapa3.md) (mecanismo `STAFF_DEVICE_ENFORCE_ALL`, scripts de medição, guia de implantação e rollback). Nada foi ativado; a ativação é decisão do usuário.
- Medição: scripts e números locais entregues; a medição em homologação continua pendente.
- Ativação: por `STAFF_DEVICE_PILOT_USER_IDS` em etapas e, por último, `STAFF_DEVICE_ENFORCE_ALL=true`, conforme o guia.
- Mudou em relação ao plano original desta seção: o login legado de staff, o token cru (`x-auth-response-token`) e `POST /auth/extension/login` **não** são removidos; ficam inativos para quem está sob a exigência e continuam para CLIENTE, para contas fora da exigência e para rollback.
