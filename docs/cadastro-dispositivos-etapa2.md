# Cadastro de navegadores confiáveis — Etapa 2 (piloto: web, extensão e pareamento)
Fonte: `PROMPT-CADASTRO-DISPOSITIVOS.md`. A Etapa 1 (`cadastro-dispositivos-etapa1.md`) entregou a API. Esta etapa acrescenta o pareamento da extensão na API, as telas do `web/` (login pendente, Perfil → Segurança, autorização da extensão), o pareamento na `extensao/` e a validação em pilha real. Com `STAFF_DEVICE_PILOT_USER_IDS` vazia, o comportamento é o de antes das etapas.
Validação com a instalação real do Chrome da equipe **não foi feita** (ver `.agents/tasks/cadastro-dispositivos-etapa2/relatorio.md`).
## 1. Rotas novas
Prefixo global `/api`. Ambas ficam no `AuthExtensaoController` (`src/auth/auth-extensao.controller.ts`) e respondem `Cache-Control: no-store`.
| Método | Caminho | Proteção | Corpo | Resposta |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/extension/pareamento/autorizar` | `TrustedOriginGuard` + `@TrustedOriginOnly`, `AuthGuard`, `@StaffOnly`, `@RequireRecentMfa`, só sessão `WEB_STAFF`, limite 10 em 15 min por usuário (`ext-pareamento:<userId>`) | `{ extensaoId: ^[a-p]{32}$, desafio: 43 caracteres base64url }` | `200 { codigo, expiraEm }` |
| POST | `/api/auth/extension/pareamento/resgatar` | Sem cookie e sem `AuthGuard`. Exige `Origin` exatamente `chrome-extension://<id>` (sem barra final) com `id` em `STAFF_EXTENSION_IDS` | `{ codigo, verificador }`, ambos com 43 caracteres base64url | `200 { token, expiraEm, usuario: { id, name, email, role } }` |
Erros de `autorizar`: `403 EXTENSAO_NAO_PERMITIDA` (ID fora da lista ou lista vazia), `403 MFA_RECENTE_NECESSARIO`, `401 SESSAO_INVALIDA`, `429 RATE_LIMITED`. Erros de `resgatar`: qualquer falha de pareamento responde `401 PAREAMENTO_INVALIDO`, sem distinguir o motivo (inclui `Origin` ausente, código expirado, reusado ou inexistente, verificador errado, sessão web encerrada, navegador revogado ou versão de segurança trocada). Formato inválido nos DTOs responde `400` do `ValidationPipe`, sem código estável.
Tabela nova: `pareamentos_extensao` (migração `drizzle/0030_volatile_madame_web.sql`, só `CREATE`). Auditoria: `EXTENSAO_PAREADA` com `{ navegadorId }`, entidade `sessao` (id da sessão `EXTENSAO`). Nenhum código, verificador ou token vai para log, auditoria, URL ou mensagem de erro.
## 2. `STAFF_EXTENSION_IDS`
- Variável da API, lista CSV de IDs de extensão, cada um `^[a-p]{32}$`. Opcional: vazia desliga o pareamento (sem erro de boot). Está em `src/config/env.validation.ts` e `.env.example`.
- Cada ambiente (produção, homologação, local) tem a sua lista. O ID de uma instalação sem compactação depende do caminho da pasta: copie o ID de `chrome://extensions` de cada instalação da equipe para a lista do ambiente. O manifest não fixa `key` (a distribuição da extensão continua como dívida registrada no [guia da Etapa 3](cadastro-dispositivos-etapa3.md)).
- O ID não fica em código nem no `web/`. A extensão informa `chrome.runtime.id` ao abrir o painel (`?ext=<id>`, não é segredo) e a API recusa o que não está na lista.
## 3. Fluxo de pareamento
1. No popup, **Autorizar pelo painel** abre `{painel}/admin/autorizar-extensao?ext=<id>` do ambiente que corresponde à URL da API digitada. Sem sessão web, o painel leva ao `/login` (sem `?next`); a pessoa entra e clica de novo na extensão.
2. A página valida `ext` e envia `{ type: "kontabb:pareamento:iniciar" }` por `chrome.runtime.sendMessage` (exige `externally_connectable.matches` com a origem do painel). A extensão gera o verificador (32 bytes aleatórios, base64url), guarda em `chrome.storage.session` (vale 5 min) e devolve só o desafio `base64url(sha256(verificador))` (RFC 7636, S256). Um `iniciar` repetido mantém só o último verificador.
3. A página chama `POST /auth/extension/pareamento/autorizar` com o TOTP recente (se a API responder `MFA_RECENTE_NECESSARIO`, abre o diálogo de TOTP, reautentica e repete tudo). Novo `autorizar` apaga o código pendente da mesma sessão web. O código vale 60 s.
4. A página entrega `{ type: "kontabb:pareamento:codigo", codigo }` à extensão. A extensão apaga o verificador **antes** do `fetch` e chama `resgatar` com `credentials: 'omit'`.
5. A API, numa transação, trava a linha e confere validade, ID da extensão (`Origin`), sessão web (existente, `WEB_STAFF`, não expirada, mesma `versao_seguranca`), navegador ativo e titular, e compara S256 em tempo constante. Cria a sessão `EXTENSAO` (até 1 h, nunca além do fim da sessão web, `mfa_confirmado_em` nulo), audita e consome o código. Verificador errado ou `Origin` de outra extensão queima o código. `Origin` ausente ou malformado é recusado antes de tocar no código e não o queima. Toda falha fecha o acesso.
6. A extensão grava `{ apiBase, user, token, expiresAt }` em `chrome.storage.session`. **Sair** chama `POST /auth/logout` com o próprio Bearer e revoga só esse token.
Logout da sessão web, troca de senha, revogação ou expiração do navegador e incremento da versão de segurança invalidam código e token.
## 4. Escopo efetivo da extensão
A sessão `EXTENSAO` usa Bearer e só passa nas 5 rotas marcadas com `@ExtensionAccess`:
- `GET /api/auth/session`
- `POST /api/auth/logout`
- `GET /api/admin/guias`
- `PATCH /api/guias/:id/pagar`
- `PATCH /api/guias/:id/comprovante`
Todas as demais (troca de senha, exclusão de guia, perfil, fiscal, usuários, solicitações de navegador, novo pareamento) respondem `403 EXTENSAO_ROTA_NAO_PERMITIDA`. Token `WEB_STAFF` em Bearer segue recusado. O manifest (`0.9.0`) só ganhou `externally_connectable` (`https://www.kontabb.com.br/*`, `https://kontabb.com.br/*`, `http://localhost/*`); nenhuma permissão nova.
O login por senha da extensão continua só para contas fora da exigência, recolhido em `<details>`; conta sob a exigência (piloto ou `STAFF_DEVICE_ENFORCE_ALL`) recebe `403 LOGIN_EXTENSAO_NAO_PERMITIDO` e o formulário some. A Etapa 3 não remove o formulário (a flag desligada e o rollback dependem dele); ver o [guia da Etapa 3](cadastro-dispositivos-etapa3.md).
## 5. Semente e testes de pilha real
Pré-requisitos: contêiner `api-database-1` ativo e o banco `kontabb_dispositivos_test` migrado. Nunca use `api/.env`: o `DATABASE_URL` dele aponta para bancos reais.
```bash
# Migrar e conferir só o banco de teste
cd /Users/pablo/dev/kontabb/api
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test pnpm db:migrate
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test pnpm db:check
# Testes de integração PostgreSQL da API (suítes puladas sem DISPOSITIVOS_TEST_URL)
DISPOSITIVOS_TEST_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test pnpm exec jest src/auth --runInBand
# Pilha real: compila a API e roda a validação ponta a ponta do piloto
pnpm build
cd /Users/pablo/dev/kontabb/web
pnpm test:e2e:dispositivos
```
- `scripts/e2e-dispositivos-seed.ts` (compilado em `dist/scripts/e2e-dispositivos-seed.js`) recusa `DATABASE_URL` ausente, host não local e banco diferente de `kontabb_dispositivos_test`. É idempotente: recria 4 usuários fixos (ADMIN piloto, COLABORADOR piloto, ADMIN fora do piloto, CLIENTE), zera `navegadores_primeiro_cadastro` e `app_rate_limits` do banco de teste e emite 2 convites de ativação. Senhas e convites vão só para um JSON `0600` num caminho novo informado por argumento; a saída padrão não os mostra.
- `web/playwright.dispositivos.config.ts` sobe a API compilada em `:3422` (cwd = diretório temporário, para nunca carregar `api/.env`) e o `web` em `http://localhost:3421` (`localhost`, não `127.0.0.1`, porque `APP_URL` entra na lista de `Origin` confiáveis). O `webServer` do web roda `pnpm build && next start`: o rewrite `/api/*` é fixado na compilação, então depois disso refaça `pnpm build` normal antes de usar o `.next` para outra coisa. Roda só `chromium`, em sequência (9 cenários).
- `DISPOSITIVOS_TEST_URL` pode sobrescrever a URL, mas só para host local e banco `kontabb_dispositivos_test`.
- Specs com API simulada (outros níveis): `pnpm exec playwright test tests/e2e/login-staff-pendente.spec.ts` e `pnpm test:e2e:seguranca` (precisa de `pnpm build` antes; `tests/e2e/seguranca-navegadores.spec.ts` e `autorizar-extensao.spec.ts` ficam pulados na config padrão porque as páginas leem a API no servidor). Extensão: `cd /Users/pablo/dev/kontabb/extensao && node --test test/*.test.js` (não use `node --test test/`).
- A pilha real deixa `STAFF_EXTENSION_IDS` com um ID fictício e **não** exercita o pareamento com um Chrome real.
- O `ThrottlerGuard` global (100 req/min por IP) é compartilhado por todo o tráfego do `web` (navegador, `proxy.ts` e Server Components chegam do mesmo IP). Nos testes, `helpers/limite.ts` cancela prefetch e espera a janela. Em produção, antes da Etapa 3, um `429` em `/auth/session` virava redirecionamento ao `/login`. A Etapa 3 corrige no web (429 vira `503` com `Retry-After`, sem logout) e torna o limite configurável por `THROTTLE_LIMIT_PER_MINUTE`; ver [guia da Etapa 3](cadastro-dispositivos-etapa3.md).
## 6. `--saida-arquivo` (comando de convites)
`pnpm seguranca:staff emitir-convite ... --execute --expect-database <banco> --expect-host <host> --saida-arquivo /caminho/absoluto/novo.txt` grava o convite em arquivo novo `0600` (flag `wx`, nunca sobrescreve) e a saída padrão mostra só o id do convite e o caminho. O caminho precisa ser absoluto, estar numa pasta existente fora do repositório e não existir; a validação ocorre antes de emitir. Sem a opção, o convite aparece uma vez na saída padrão, como antes.
Atenção: o script `pnpm seguranca:staff` usa `node --env-file=.env` e, portanto, lê `api/.env`. Para operar contra o banco de teste, rode sem esse script e com `DATABASE_URL` explícita:
```bash
cd /Users/pablo/dev/kontabb/api
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test \
  node -r ts-node/register -r tsconfig-paths/register scripts/seguranca-staff.ts emitir-convite ...
```
