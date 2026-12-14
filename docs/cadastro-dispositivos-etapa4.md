# Cadastro de navegadores confiáveis: Etapa 4 (habilitação presencial do staff e proteção de CLIENTE)
Guia operacional e de referência da API. A Etapa 4 entregou os mecanismos, mas **não ativou nada**: `CLIENTE_PROTECAO_HABILITADA` fica ausente/`false` em todo ambiente real e nenhuma empresa está marcada como obrigatória. Quem decide ligar cada passo é o responsável pelo produto. Contexto: [Etapa 1](cadastro-dispositivos-etapa1.md), [Etapa 2](cadastro-dispositivos-etapa2.md) e [Etapa 3](cadastro-dispositivos-etapa3.md).

Nenhum comando ou resposta abaixo deve ser copiado para chat, ticket ou log com senha, TOTP, convite, código, código de recuperação, token ou cookie. Os exemplos usam só placeholders (`<...>`). Todas as rotas têm o prefixo `/api`. As telas correspondentes são da etapa web (FEAT-004); aqui só a API.

## 1. Parâmetros

### Variáveis de ambiente (lidas uma vez no boot)
| Variável | Efeito |
| --- | --- |
| `CLIENTE_PROTECAO_HABILITADA` | `true` ou `false`. Ausente = `false`. Qualquer outro valor derruba o boot. `true` exige `STAFF_TOTP_ENCRYPTION_KEY` (mesma regra do staff). Com `false`: ativação voluntária, marcação de empresa e login protegido de CLIENTE ficam desligados e as rotas novas de cliente respondem `403 PROTECAO_CLIENTE_DESABILITADA`. Sessões `WEB_CLIENTE` já emitidas continuam válidas. O reset de CLIENTE por ADMIN e o link "não fui eu" **não dependem** da flag (servem também para desfazer). |
| `STAFF_DEVICE_PILOT_USER_IDS`, `STAFF_DEVICE_ENFORCE_ALL`, `STAFF_TOTP_ENCRYPTION_KEY` | Sem mudança (ver Etapa 3). A exigência do staff agora também vem da coluna `usuarios_seguranca.protecao_exigida_em` (ver 2.1): a conta está sob a exigência se estiver na config **ou** com a coluna preenchida. |

### Validades e limites
| Item | Valor |
| --- | --- |
| Convite curto do painel (habilitação presencial) | formato `XXXXX-XXXXX` (50 bits), 15 min, uso único, 5 tentativas por desafio, limite por conta já existente. O ADMIN o vê uma só vez. |
| Convite do comando `seguranca:staff` | `kvc_...`, inalterado (contingência). |
| Código de e-mail da ativação do CLIENTE | `XXXX-XXXX`, 10 min, 5 tentativas, máx. 5 envios por hora por conta, reenvio só após 60 s. |
| Desafio `ATIVACAO_CLIENTE` | 15 min, 5 tentativas de confirmação; não é renovado. |
| Códigos de recuperação | 10 por conta, `XXXX-XXXX-XXXX`, uso único; errar vale 5 tentativas em 15 min por conta. |
| Sessão `WEB_CLIENTE` | 7 dias, só por cookie. |
| Navegador de CLIENTE e de ADMIN | sem expiração. COLABORADOR: 30 dias. |
| Token do link "não fui eu" | 32 bytes, só o sha256 no banco, 7 dias, uso único; 5 tentativas por hora por token. |
| Reset por ADMIN | justificativa de 10 a 300 caracteres e confirmação de identidade por telefone. |

## 2. Operação

### Login em navegador cadastrado

Após validar a senha de ADMIN, COLABORADOR ou CLIENTE com proteção e autenticador ativos, `POST /api/auth/login` confere o cookie de navegador da própria conta. Com cadastro vigente, retorna `AUTENTICADO`, emite a sessão `WEB_STAFF` ou `WEB_CLIENTE` vinculada ao navegador e atualiza o último login. A sessão começa com `mfa_confirmado_em` nulo. Ações que exigem confirmação recente continuam pedindo o código. Sair encerra a sessão e mantém o cadastro do navegador.

Cada conta tem um cookie de navegador próprio, com sufixo derivado do identificador do usuário. Alternar entre contas no mesmo perfil do navegador preserva os cadastros. Se o cookie específico estiver ausente, a API ainda aceita o cookie antigo após validar o vínculo com a conta. No próximo login reconhecido, grava o cookie específico. Se o cookie antigo já foi sobrescrito, é necessário autorizar o navegador uma vez.

Sem cadastro vigente, a API retorna a etapa `TOTP`. Para ADMIN e COLABORADOR, o aplicativo continua obrigatório nessa etapa. A ativação inicial e a extensão mantêm seus fluxos anteriores. Para CLIENTE, o login preserva os indicadores de primeiro acesso e suspensão.

Na etapa `TOTP` de CLIENTE, a API inclui `permitirRecuperacao: true`. Tanto o modal do site quanto a página de login oferecem dois caminhos.

- **Solicitar aprovação** funciona sem o aplicativo nos dois navegadores. Após a senha, `POST /api/auth/cliente/solicitacoes-navegador` consome o desafio de login e devolve apenas o pedido pendente com um código de verificação de oito caracteres e a validade. Mantenha a janela aberta e, em outro navegador cadastrado na mesma conta, acesse **Perfil → Segurança da conta → Solicitações de navegador → Aprovar**. Clique em **Atualizar solicitações** se necessário. Confira o pedido e digite o código exibido na janela original. A aprovação exige a sessão `WEB_CLIENTE` vinculada ao navegador do titular. A janela original conclui o login automaticamente. Nenhuma das duas sessões ganha confirmação recente do autenticador com essa operação.
- **Usar código de recuperação** permite cadastrar o navegador com um dos códigos de uso único guardados na ativação e o código atual do autenticador. Sem outro navegador autorizado e sem códigos de recuperação, procure o escritório para validar a identidade e reiniciar a proteção.

### 2.1 Habilitar a segurança de um staff (presencial)
`POST /api/admin/usuarios/:id/habilitar-seguranca` (sem corpo). Exige sessão web de ADMIN com TOTP confirmado nos últimos 5 minutos e origem confiável. COLABORADOR recebe `403 SEM_PERMISSAO`; sem TOTP recente, `403 MFA_RECENTE_NECESSARIO`.
- Alvo: ADMIN ou COLABORADOR, diferente do próprio ator e sem autenticador ativo (`404 USUARIO_NAO_ELEGIVEL`, `400 HABILITACAO_PROPRIA`, `409 SEGURANCA_JA_ATIVA`).
- Em uma transação: grava `protecao_exigida_em`, emite o convite curto (operador `admin:<id>`, justificativa fixa `HABILITACAO_PRESENCIAL`) e audita `HABILITACAO_STAFF_EMITIDA` (ator = ADMIN). Chamar de novo invalida o convite anterior.
- Resposta (`Cache-Control: no-store`): `{ convite, expiraEm }`. **O segredo TOTP não passa pelo ADMIN**: nasce na máquina da pessoa, que digita o convite no login (maiúsculas, hífen e espaços são tolerados).
- Efeito imediato, sem reiniciar a API: o login da conta passa a pedir ativação e a sessão `LEGADA` dela responde `401 SESSAO_LEGADA_NAO_PERMITIDA`.
- `GET /api/admin/usuarios` passa a devolver `segurancaAtiva` (autenticador ativo) e `exigida` (config ou coluna) por usuário.
- A listagem também retorna `podeConvidarStaff` no nível da paginação (sessão de ADMIN `WEB_STAFF`). O painel oculta a ação na própria conta e em sessões antigas, inclusive após criar um usuário. A confirmação recente é do administrador que emite o convite.

#### Primeira ativação por e-mail

Quando ainda não há ADMIN com autenticador ativo nem registro em `navegadores_primeiro_cadastro`, a listagem indica `podeAtivarPrimeiroAdmin: true` para o administrador com sessão legada. A API precisa da chave `STAFF_TOTP_ENCRYPTION_KEY` e do envio de e-mail configurados. Não é necessário colocar a conta no piloto.

1. Em **Usuários → Ativar minha segurança**, confirme sua senha e clique em **Enviar instruções por e-mail**. A rota `POST /api/admin/usuarios/primeiro-admin/enviar` recebe apenas `senha`, exige ADMIN e origem confiável e usa o e-mail cadastrado da própria conta. Retorna apenas a validade e define o cookie de pré-autenticação.
2. Na mesma janela, digite o código de uso único recebido. Há 5 minutos para concluir tudo. Cada conta pode pedir um envio por minuto e cinco por hora. Um novo envio substitui o código inicial anterior.
3. Leia o QR Code com o aplicativo autenticador, informe os seis dígitos e confirme o cadastro do navegador. A exigência de proteção, o autenticador e o navegador são gravados juntos. Abandonar o processo ou falhar na entrega do e-mail não bloqueia a conta.
4. A primeira confirmação bem-sucedida encerra essa opção para todos. O ADMIN já pode convidar os demais pela listagem. A revogação de navegadores não reabre a ativação inicial. Para recuperação ou ambiente já sob exigência sem acesso ao painel, use o [procedimento operacional da etapa 3](cadastro-dispositivos-etapa3.md).

Para testar com dois administradores sem autenticador, compile a API e rode `E2E_PRIMEIRO_ADMIN=1 pnpm test:e2e:etapa4 primeiro-admin` em `web` com o banco local de testes. O servidor de e-mail é simulado.

### 2.2 Ativação do CLIENTE e empresa obrigatória
Rotas `auth/cliente/protecao/*` e `admin/clientes/:id/protecao-obrigatoria` (detalhes e códigos de erro no código e no Swagger). Resumo: o cliente abre a ativação logado (`abrir`, com a senha) ou é levado a ela no login quando a empresa é obrigatória; confirma o código enviado ao e-mail real da empresa (`clientes.emails[0]`), lê o QR do autenticador, confirma o TOTP e recebe os 10 códigos de recuperação uma única vez. A máquina vira confiável sem prazo. Marcar a empresa envia o e-mail de instruções; desmarcar não desativa quem já ativou.

### 2.3 Reset de segurança de CLIENTE por ADMIN (identidade por telefone)
`POST /api/admin/clientes/:id/seguranca/resetar` (`:id` é o id da **empresa**). Corpo: `{ "justificativa": "<10 a 300 caracteres>", "confirmoIdentidadePorTelefone": true }`. Exige sessão web de ADMIN com TOTP recente. Antes de chamar, confirme a identidade do titular por telefone cadastrado.
- Numa transação: trava o usuário, apaga o autenticador, soma 1 em `versao_seguranca`, apaga **todas** as sessões (inclusive `LEGADA`), revoga os navegadores (motivo `RESET_POR_ADMIN`), cancela solicitações pendentes ou aprovadas, apaga desafios pendentes e códigos de recuperação, grava `reinicios_seguranca_cliente` (a justificativa fica **só** aí) e audita `SEGURANCA_CLIENTE_REINICIADA` com o id do reinício.
- A requisição seguinte da conta falha (sessão apagada). Se a empresa é obrigatória, o próximo login volta à ativação; senão a conta volta ao fluxo sem proteção.
- Depois do commit, e-mail de texto fixo ao titular (e-mail real da empresa; cliente suspenso ou sem e-mail não recebe).
- Erros: `400 JUSTIFICATIVA_INVALIDA`, `400 IDENTIDADE_NAO_CONFIRMADA`, `404 CLIENTE_NAO_ENCONTRADO`, `409 CLIENTE_SEM_USUARIO`.

### 2.4 Ver e revogar navegadores de qualquer conta
- `GET /api/auth/admin/navegadores?papel=STAFF|CLIENTE&busca=&limite=` (padrão `STAFF`, limite 200, máximo 500).
- `POST /api/auth/navegadores/:id/revogar`: ADMIN com TOTP recente revoga de qualquer papel; apaga as sessões do navegador e avisa o titular.
- `GET /api/admin/clientes/:id/seguranca`: estado da empresa (obrigatória, proteção ativa, códigos restantes, navegadores).

### 2.5 Link "não fui eu"
Todo navegador cadastrado (primeiro, convite, aprovação, ativação de cliente, recuperação) gera um e-mail ao titular com `${APP_URL}/nao-fui-eu#t=<token>`. O token fica no **fragmento** da URL: nunca chega a servidor, proxy, log ou `Referer`. A página da web (FEAT-004) lê o fragmento, apaga-o da URL e só chama a API depois de o titular confirmar.
`POST /api/auth/navegadores/nao-fui-eu` com `{ "token": "<token>" }`. Público, exige origem confiável, **não autentica nem cria sessão ou cookie**. Confirmar, em uma transação: consome o token (`UPDATE` condicional: duas chamadas paralelas, uma vence), revoga o navegador (motivo `NAO_FUI_EU`), apaga as sessões dele, cancela solicitações da conta e audita `NAO_FUI_EU_CONFIRMADO` (ator nulo). Depois do commit avisa o titular e todos os ADMIN (texto fixo). Token inexistente, malformado, expirado ou reutilizado: sempre o mesmo `400 LINK_INVALIDO`.

## 3. Inventário de consumidores (D1): Bearer e `x-auth-response-token`
O único emissor do token cru é `AuthController.login` (devolve o token quando há `Authorization` ou `x-auth-response-token: 1`). Conferido: nenhum consumidor em `web/` (o login usa só cookie), nenhum em `extensao/` (login e pareamento são só de staff), `scripts/` só tem Bearer de staff, de extensão e de teste próprio, `CronController` usa `CRON_SECRET` fora do `AuthGuard`, e o portal do colaborador (`/rh/colaborador`) tem token próprio, fora do `AuthService`.
Decisão: conta CLIENTE com proteção ativa ou em empresa obrigatória **nunca** recebe token cru (o login devolve `AUTENTICACAO_PENDENTE` ou `AUTENTICADO` com cookie de sessão), a sessão `WEB_CLIENTE` só vale por cookie (Bearer = 401) e a sessão `LEGADA` dessa conta responde `401 SESSAO_LEGADA_NAO_PERMITIDA`. Nenhuma integração é preservada porque não há consumidor aprovado. CLIENTE sem proteção e fora de empresa obrigatória mantém o contrato atual, inclusive `x-auth-response-token` (dívida registrada).
Fora do escopo: `/rh/colaborador`, prévia de cliente (o `AuthGuard` valida a sessão do staff antes do `x-client-preview-id`), `completeFirstLogin` do cliente (troca de senha do primeiro login permanece; a ativação ocorre antes dele, então não há outras sessões a invalidar) e a extensão.

## 4. Conferência (somente leitura)
Rode com `SET default_transaction_read_only = on;` e nunca imprima hash, token ou segredo.
```sql
-- Staff sob a exigência pela coluna e se já ativou o autenticador
SELECT u.id, u.role, us.protecao_exigida_em, (us.totp_ativado_em IS NOT NULL) AS autenticador
  FROM "user" u JOIN usuarios_seguranca us ON us.user_id = u.id
 WHERE us.protecao_exigida_em IS NOT NULL ORDER BY us.protecao_exigida_em;

-- Empresas obrigatórias e se o usuário já ativou
SELECT c.id, c.protecao_obrigatoria_em, (us.totp_ativado_em IS NOT NULL) AS ativada
  FROM clientes c LEFT JOIN usuarios_seguranca us ON us.user_id = c.user_id
 WHERE c.protecao_obrigatoria;

-- Resets de CLIENTE (sem a justificativa)
SELECT id, cliente_user_id, admin_user_id, criado_em FROM reinicios_seguranca_cliente ORDER BY criado_em DESC LIMIT 50;

-- Navegadores revogados por "não fui eu" ou reset
SELECT id, user_id, motivo_revogacao, revogado_em FROM navegadores_autorizados
 WHERE motivo_revogacao IN ('NAO_FUI_EU', 'RESET_POR_ADMIN') ORDER BY revogado_em DESC LIMIT 50;

-- Tokens "não fui eu" ainda válidos
SELECT count(*) FROM tokens_nao_fui_eu WHERE usado_em IS NULL AND expira_em > now();
```

## 5. Rollback
Nada abaixo apaga dados de segurança já gravados; a migração `0031` **não é revertida** (ela só amplia CHECKs e acrescenta objetos; reverter os CHECKs falharia com linhas novas).
1. **Desligar a proteção de CLIENTE**: `CLIENTE_PROTECAO_HABILITADA=false` e reiniciar a API. O login de CLIENTE volta ao fluxo atual; contas que já ativaram passam a entrar só com senha (decisão do responsável antes de desligar). Sessões `WEB_CLIENTE` ficam órfãs ao voltar a versão do código e expiram em 7 dias.
2. **Empresas**: `UPDATE clientes SET protecao_obrigatoria = false, protecao_obrigatoria_em = NULL WHERE protecao_obrigatoria;`
3. **Staff habilitado pelo painel**: `UPDATE usuarios_seguranca SET protecao_exigida_em = NULL WHERE protecao_exigida_em IS NOT NULL;` (a mudança vale na requisição seguinte; contas na config do boot continuam sob a exigência até remover `STAFF_DEVICE_PILOT_USER_IDS`/`STAFF_DEVICE_ENFORCE_ALL`).
4. Para uma conta específica, use o reset (2.3, cliente) ou `pnpm seguranca:staff` (staff).
Faça backup antes de qualquer `UPDATE` e rode-os só com autorização do responsável.

## 6. Medição local de autenticação
`DATABASE_URL=<banco de teste local> pnpm medir:auth -- --saida-arquivo <novo.md>` (o script recusa banco ou host fora de `kontabb_dispositivos_test` local). Resultado desta etapa, já com o `LEFT JOIN clientes` na consulta de sessão (300 requisições sequenciais, banco de teste quase vazio; **não substitui homologação**):

| Cenário | Consultas/req | Escritas/req | p50 (ms) | p95 (ms) |
| --- | --- | --- | --- | --- |
| `/api/auth/session`, LEGADA | 1 | 0 | 2,53 | 3,12 |
| `/api/auth/session`, WEB_STAFF | 1 | 0 | 2,89 | 3,85 |
| `/api/admin/guias`, LEGADA | 3 | 0 | 3,46 | 4,87 |
| `/api/admin/guias`, WEB_STAFF | 3 | 0 | 3,77 | 5,08 |
| `/api/admin/guias`, EXTENSAO | 3 | 0 | 3,72 | 4,78 |

A leitura de autenticação continua em **1 consulta e 0 escritas** por requisição.
