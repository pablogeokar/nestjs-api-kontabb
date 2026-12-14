# Cadastro de navegadores confiáveis: Etapa 3 (expansão, implantação e recuperação)

Guia operacional. A Etapa 3 entregou o mecanismo de expansão, mas **não ativou nada**: `STAFF_DEVICE_ENFORCE_ALL` está ausente/`false` em todo ambiente real. Quem decide ligar cada passo é o responsável pelo produto, nunca o desenvolvimento. Contexto técnico: [Etapa 1](cadastro-dispositivos-etapa1.md) e [Etapa 2](cadastro-dispositivos-etapa2.md).

Nenhum comando abaixo deve receber ou imprimir senha, TOTP, convite, código, token ou cookie em chat, ticket ou log. Os exemplos usam só placeholders (`<...>`).

## 1. Parâmetros

Todos são lidos **uma vez no boot** da API. Mudar qualquer um exige reiniciar a API.

| Variável | Efeito |
| --- | --- |
| `STAFF_DEVICE_PILOT_USER_IDS` | Lista de `user.id` (CSV) sob a exigência. Vazia = ninguém. |
| `STAFF_DEVICE_ENFORCE_ALL` | `true` ou `false`. Ausente = `false`. Qualquer outro valor (`1`, `yes`, vazio) derruba o boot. Sob `true`, todo `ADMIN` e `COLABORADOR` fica sob a exigência. `CLIENTE` e `/rh/colaborador` não mudam. |
| `STAFF_TOTP_ENCRYPTION_KEY` | Chave de cifra dos segredos TOTP (mín. 32 caracteres; diferente de `BETTER_AUTH_SECRET`, `JWT_SECRET` e `CERTIFICATE_ENCRYPTION_KEY`). Obrigatória se a lista piloto não for vazia **ou** a flag for `true`; sem ela a API não sobe. |
| `STAFF_EXTENSION_IDS` | IDs da extensão do Chrome (32 letras a-p) aceitos no pareamento, CSV. Vazia = pareamento desligado. |
| `THROTTLE_LIMIT_PER_MINUTE` | Limite global do `ThrottlerGuard` por IP, inteiro de 1 a 100000. Ausente = 100 (valor anterior). |

"Sob a exigência" significa: o login de staff só devolve `AUTENTICACAO_PENDENTE` (nunca uma sessão `LEGADA` nem token cru), `POST /auth/extension/login` responde `403 LOGIN_EXTENSAO_NAO_PERMITIDO` e sessão `LEGADA` de staff responde `401 SESSAO_LEGADA_NAO_PERMITIDA`. A conta está sob a exigência se estiver na lista **ou** a flag for `true` (união).

| Lista piloto | `ENFORCE_ALL` | Resultado |
| --- | --- | --- |
| vazia | ausente/`false` | Estado atual: ninguém sob a exigência. |
| com IDs | ausente/`false` | Só os IDs listados. |
| vazia | `true` | Todo ADMIN e COLABORADOR. |
| com IDs | `true` | Todo ADMIN e COLABORADOR (a lista não restringe nem amplia). |
| qualquer | valor inválido | A API não sobe (falha fechada). |
| qualquer | `true`, sem `STAFF_TOTP_ENCRYPTION_KEY` | A API não sobe. |

## 2. Antes de ligar (pré-requisitos)

Só avance quando todos estiverem cumpridos e registrados.

1. **Staff sem autenticador ativo.** Consulta somente leitura (rode com sessão `SET default_transaction_read_only = on;`):

   ```sql
   SELECT u.id, u.email, u.role
     FROM "user" u
     LEFT JOIN usuarios_seguranca us ON us.user_id = u.id
    WHERE u.role IN ('ADMIN', 'COLABORADOR')
      AND us.totp_ativado_em IS NULL
    ORDER BY u.role, u.email;
   ```

   Cada linha é uma conta que, sob a exigência, só entra depois de ativar um autenticador.
2. **Convites de ativação** para essas contas, sempre com `--saida-arquivo` (arquivo novo `0600`, fora do repositório). Simule primeiro (sem `--execute`) e depois execute:

   ```bash
   cd /Users/pablo/dev/kontabb/api
   pnpm seguranca:staff emitir-convite --email <staff> --tipo ativacao \
     --executor "<operador>" --justificativa "<ticket: motivo>" --confirmo-identidade \
     --execute --expect-database <banco> --expect-host <host> \
     --saida-arquivo /caminho/absoluto/novo-convite.txt
   ```

   Repasse o conteúdo por canal separado do e-mail e apague o arquivo depois. Nunca cole convite em chat, ticket ou log. `pnpm seguranca:staff` usa `--env-file=.env`: confira o banco com `--expect-database` e `--expect-host`.
3. **Convite de cadastro de navegador para o primeiro ADMIN** (`--tipo navegador`, mesmo formato e mesmo `--saida-arquivo`). Só vale para ADMIN com autenticador ativo. O auto-cadastro do primeiro navegador depende de `navegadores_primeiro_cadastro`; se o ambiente já teve navegador, ele não reabre.
4. **IDs reais em `STAFF_EXTENSION_IDS`.** Copie o ID de `chrome://extensions` de cada instalação da equipe para a lista do ambiente. O ID depende do caminho da pasta em instalação sem compactação.
5. **Validação manual no Chrome real** do pareamento (Etapa 2, item pendente) e **medição em homologação** (seção 7) concluídas.

## 3. Sequência de ativação

Cada passo é uma decisão do responsável pelo produto, com observação antes do seguinte.

1. Cumprir a seção 2.
2. Ampliar `STAFF_DEVICE_PILOT_USER_IDS` por grupos pequenos (primeiro os ADMINs, depois os COLABORADORES) e reiniciar a API a cada alteração.
3. Observar: logins pendentes, solicitações de navegador, `429` e a medição.
4. Por último, `STAFF_DEVICE_ENFORCE_ALL=true` e reiniciar.

## 4. Rollback da expansão

1. Voltar `STAFF_DEVICE_ENFORCE_ALL` para `false` (ou remover) e reiniciar a API.
2. **Não se perde nada**: navegadores, solicitações, TOTP, convites e sessões `WEB_STAFF` e `EXTENSAO` seguem no banco e continuam válidas (a política delas não depende da flag).
3. **Sessões `LEGADA` de staff voltam a valer** até expirar (até 7 dias). Se o motivo do rollback for incidente, revogue-as logo após o reinício (operação de escrita, decisão do responsável; rode em transação e confira a contagem antes de confirmar):

   ```sql
   BEGIN;
   DELETE FROM session
    WHERE tipo = 'LEGADA'
      AND user_id IN (SELECT id FROM "user" WHERE role IN ('ADMIN', 'COLABORADOR'));
   -- confira o número de linhas e então COMMIT (ou ROLLBACK)
   ```
4. Contas que já ativaram TOTP só usam o desafio se estiverem na lista piloto; as demais voltam ao login por senha.
5. **Conta sem acesso** (sem navegador confiável, sem autenticador ou com autenticador perdido): recuperação por conta, depois de verificar a identidade por um canal independente:

   ```bash
   pnpm seguranca:staff recuperar-autenticador --email <staff> \
     --executor "<operador>" --justificativa "<ticket: motivo>" --confirmo-identidade \
     --execute --expect-database <banco> --expect-host <host> \
     --saida-arquivo /caminho/absoluto/novo-convite.txt
   ```

   Apaga TOTP e sessões da conta, revoga navegadores e emite um convite de ativação (detalhes na Etapa 1, §4). Não reabre o auto-cadastro.

## 5. Operação da extensão

- **Pareamento:** o usuário abre `/admin/autorizar-extensao` no painel logado e autoriza; a extensão recebe um código de uso único e troca por uma sessão `EXTENSAO` Bearer de até 1 h, nunca além da sessão web que a autorizou.
- **Expiração:** passada 1 h, ou ao sair, ou ao trocar a senha, revogar o navegador ou encerrar a sessão web, é preciso parear de novo.
- **Perda de acesso:** se o navegador do titular for revogado ou expirar, a extensão perde acesso; o titular recupera o navegador pelo painel e pareia de novo.
- **ID novo da extensão** (reinstalação ou outro caminho): acrescente o ID a `STAFF_EXTENSION_IDS` e reinicie; sem isso o pareamento é recusado.
- **Formulário de senha:** só aparece com a exigência desligada para a conta. Sob a exigência a API responde `403 LOGIN_EXTENSAO_NAO_PERMITIDO` e o formulário some. O rollback o traz de volta.
- **`429` no resgate:** o resgate tem limite de 30 por 60 s por ID de extensão (`ext-resgate:<id>`, só depois de confirmar que o ID está na lista). Custo aceito: quem forjar o `Origin` de um ID permitido pode travar novos pareamentos por até 60 s por janela. Sessões já emitidas não são afetadas e o `ThrottlerGuard` segue limitando por IP.

## 6. Consumidores Bearer e escopo efetivo

- **Sessão `EXTENSAO` (Bearer)**: só passa nas 5 rotas com `@ExtensionAccess`: `GET /api/auth/session`, `POST /api/auth/logout`, `GET /api/admin/guias`, `PATCH /api/guias/:id/pagar`, `PATCH /api/guias/:id/comprovante`. As demais respondem `403 EXTENSAO_ROTA_NAO_PERMITIDA`.
- **`CronController`**: `Authorization: Bearer <CRON_SECRET>` em `/api/cron/*`, credencial própria fora do `AuthGuard`.
- **Todo o resto é recusado**: `WEB_STAFF` em Bearer dá 401; outras credenciais Bearer não têm consumidor aprovado. O cabeçalho `x-auth-response-token` continua existindo para CLIENTE e contas fora da exigência (dívida registrada, não removido nesta etapa). Na Etapa 4, CLIENTE com proteção ativa ou em empresa obrigatória deixa de receber o token cru (ver [Etapa 4](cadastro-dispositivos-etapa4.md), seção 3).

## 7. Roteiro de medição

Critério do prompt: uma leitura de autenticação por requisição, zero escritas de autenticação no caminho e p95 dentro da variação da linha de base em medições repetidas.

1. **Local (banco de teste)**, só contra `kontabb_dispositivos_test` em host local (o script recusa outro banco ou host):

   ```bash
   cd /Users/pablo/dev/kontabb/api
   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test \
     pnpm medir:auth -- --saida-arquivo /caminho/absoluto/novo.md [--volume-sessoes N]
   ```

   Gera um Markdown com consultas e escritas por requisição, p50/p95 e planos redigidos. Os números locais estão em `.agents/tasks/cadastro-dispositivos-etapa3/medicao-local.md` e **não substituem a homologação** (sem rede, proxy, volume real nem concorrência).
2. **Homologação, latência HTTP** (somente GET; credencial só por variável de ambiente, nunca impressa):

   ```bash
   KONTABB_MEDICAO_COOKIE='<cabeçalho Cookie>' \
   pnpm medir:latencia -- --url-base https://<host-da-api> --confirmo-host <host-da-api> \
     --endpoint /api/auth/session --endpoint /api/admin/guias \
     --n 300 --concorrencia 1 --aquecimento 50
   ```

   Use `KONTABB_MEDICAO_BEARER` no lugar do cookie para medir a sessão `EXTENSAO` (um tipo por execução). `--pagina <caminho>` mede a navegação pelo Next. Repita 3 vezes e registre também quantos `429` ocorreram.
3. **Homologação, banco:** `scripts/medicao-homologacao.sql`, somente leitura, com `psql` (confere `shared_preload_libraries`/`pg_stat_statements`, consultas por requisição por delta de `calls`, `EXPLAIN (ANALYZE, BUFFERS)` e índices). Redija valores de token do plano antes de guardar.

Tabela a preencher em homologação (consultas e escritas por requisição; p50/p95 em ms):

| Cenário | Consultas/req | Escritas/req | p50 | p95 | `429` |
| --- | --- | --- | --- | --- | --- |
| `/auth/session`, antes (LEGADA) |  |  |  |  |  |
| `/auth/session`, depois (WEB_STAFF) |  |  |  |  |  |
| `/admin/guias`, antes (LEGADA) |  |  |  |  |  |
| `/admin/guias`, depois (WEB_STAFF) |  |  |  |  |  |
| `/admin/guias`, EXTENSAO (Bearer) |  |  |  |  |  |

Use a medição para decidir `THROTTLE_LIMIT_PER_MINUTE`; não escolha o valor sem ela.

## 8. Throttler e `trust proxy`

- **Causa:** `main.ts` não define `trust proxy`, então `req.ip` é o IP de quem chama a API. Todo o tráfego do web (rewrite `/api/*`, `proxy.ts`, Server Components) sai do mesmo IP e divide um balde de 100 req/min. Cada navegação faz ao menos duas leituras de `/auth/session`.
- **Correção aplicada:** (a) web: `429` de `/auth/session` deixa de significar "sem sessão"; rota protegida responde `503` com `Retry-After`, sem redirecionar ao `/login`, e `getCurrentSession` lança `SessaoIndisponivelError` só no `429`; (b) api: limite configurável por `THROTTLE_LIMIT_PER_MINUTE`.
- **`trust proxy` NÃO foi aplicado.** A cadeia real de proxies não foi validada e confiar em IP encaminhado sem isso permitiria forjar o IP. Procedimento para quem decidir depois: (1) medir em homologação quantos saltos há entre o cliente e a API; (2) confirmar que o proxy da borda **substitui** `X-Forwarded-For` em vez de acrescentar; (3) testar o acesso direto à API (sem a borda) e confirmar que não dá para forjar o IP; (4) só então `app.set('trust proxy', <n>)` por contagem de saltos, nunca `true`.

## 9. Convite no stdout (achado 5 da Etapa 1)

Sem mudança de código. O padrão do comando continua mostrar o convite uma vez na saída padrão; a mitigação é `--saida-arquivo`, obrigatório por este guia em toda emissão da expansão (que será em lote).

## 10. Dívida registrada

`x-auth-response-token` (contrato de CLIENTE e Bearer de servidor), cookie de sessão sem prefixo `__Host-`, `trust proxy` (seção 8) e distribuição da extensão (o manifest não fixa `key`).
