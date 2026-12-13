-- Medição de homologação: SOMENTE LEITURA. Rode com psql contra o banco de
-- homologação, em sessão com `SET default_transaction_read_only = on;`.
-- Nada aqui escreve em tabelas de negócio. Não cole valores de token, cookie
-- ou hash nos resultados que forem guardados.
SET default_transaction_read_only = on;

-- 1) pg_stat_statements está pré-carregada e instalada?
--    Sem shared_preload_libraries com pg_stat_statements, a seção 2 não funciona.
SHOW shared_preload_libraries;
SELECT extname, extversion FROM pg_extension WHERE extname = 'pg_stat_statements';

-- 2) Consultas por requisição = delta de calls / número de requisições.
--    a) Antes do lote de requisições, guarde o instantâneo (temp table some ao
--       fim da sessão; usar TEMP exige permissão de criação temporária e não
--       altera tabelas do sistema). Se não puder criar TEMP, copie o resultado.
--    b) Rode o lote (scripts/medir-latencia-http.mjs) com N requisições.
--    c) Repita a consulta e subtraia as calls.
--    Observação: pg_stat_statements_reset() exige privilégio e decisão do
--    operador; prefira o delta a zerar o contador compartilhado.
--    As consultas mais relevantes têm "FROM \"session\"" e "navegadores_autorizados".
SELECT queryid, calls, rows, round(mean_exec_time::numeric, 3) AS media_ms,
       left(regexp_replace(query, '\s+', ' ', 'g'), 160) AS consulta
  FROM pg_stat_statements
 WHERE query ILIKE '%FROM "session"%'
    OR query ILIKE '%navegadores_autorizados%'
 ORDER BY calls DESC
 LIMIT 30;
--    Escritas por requisição: compare calls de INSERT/UPDATE/DELETE em
--    session, navegadores_autorizados e eventos_auditoria entre os instantâneos.
SELECT queryid, calls, left(regexp_replace(query, '\s+', ' ', 'g'), 160) AS consulta
  FROM pg_stat_statements
 WHERE query ~* '^\s*(insert|update|delete)'
   AND (query ILIKE '%"session"%' OR query ILIKE '%navegadores_autorizados%'
        OR query ILIKE '%eventos_auditoria%')
 ORDER BY calls DESC
 LIMIT 30;

-- 3) EXPLAIN (ANALYZE, BUFFERS) da consulta de sessão. Substitua os literais
--    de exemplo por um token de uma sessão de teste e DESCARTE o plano com o
--    valor: ele aparece em "Index Cond"/"Filter". Redija antes de guardar.
--    EXPLAIN ANALYZE de SELECT é seguro (não escreve).
EXPLAIN (ANALYZE, BUFFERS)
SELECT s.id, s.tipo, s.user_id, u.name, u.email, u.role, s.expires_at,
       s.navegador_id, s.versao_seguranca, s.mfa_confirmado_em, s.sessao_origem_id,
       us.versao_seguranca, n.id, n.user_id, n.segredo_hash, n.expira_em,
       n.revogado_em, o.id, o.tipo, o.user_id, o.expires_at, o.navegador_id,
       o.versao_seguranca
  FROM session s
  JOIN "user" u ON u.id = s.user_id
  LEFT JOIN usuarios_seguranca us ON us.user_id = u.id
  LEFT JOIN navegadores_autorizados n ON n.id = s.navegador_id
  LEFT JOIN session o ON o.id = s.sessao_origem_id
 WHERE s.token = 'TOKEN_DE_TESTE' OR s.token_hash = 'HASH_SHA256_DO_TOKEN_DE_TESTE'
 LIMIT 1;

-- 3b) Consulta de navegador (listagem do titular).
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, nome, criado_via, expira_em, revogado_em, ultimo_login_em
  FROM navegadores_autorizados
 WHERE user_id = 'ID_DE_USUARIO_DE_TESTE'
 ORDER BY criado_em DESC
 LIMIT 50;

-- 4) Índices das tabelas session e navegadores_autorizados com volume real.
SELECT c.relname AS tabela, c.reltuples::bigint AS linhas_estimadas,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS tamanho_total
  FROM pg_class c
 WHERE c.relname IN ('session', 'navegadores_autorizados') AND c.relkind = 'r';
SELECT tablename, indexname, indexdef
  FROM pg_indexes
 WHERE tablename IN ('session', 'navegadores_autorizados')
 ORDER BY tablename, indexname;
SELECT relname AS tabela, indexrelname AS indice, idx_scan, idx_tup_read, idx_tup_fetch
  FROM pg_stat_user_indexes
 WHERE relname IN ('session', 'navegadores_autorizados')
 ORDER BY relname, indexrelname;
SELECT relname, seq_scan, seq_tup_read, idx_scan, n_live_tup, n_dead_tup,
       last_autovacuum, last_autoanalyze
  FROM pg_stat_user_tables
 WHERE relname IN ('session', 'navegadores_autorizados');
