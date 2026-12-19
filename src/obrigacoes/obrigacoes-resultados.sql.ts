import { sql } from 'drizzle-orm';
import { arrayCompetencias } from './obrigacoes-apuracao.sql';
import type { ObrigacoesPainelDto } from './obrigacoes.dto';

const clienteJson = sql`jsonb_build_object(
  'id', c.id, 'razaoSocial', c.razao_social, 'nomeFantasia', c.nome_fantasia,
  'cnpj', c.cnpj, 'cpf', c.cpf, 'tipoPessoa', c.tipo_pessoa,
  'regimeTributario', c.regime_tributario, 'apuraIcms', c.apura_icms
)`;

const mesJson = sql`jsonb_build_object(
  'competencia', to_char(m.mes, 'YYYY-MM'),
  'esperadas', m.esperadas, 'enviadas', m.enviadas, 'faltantes', m.faltantes,
  'atrasadas', m.atrasadas, 'extrasCount', m.extras, 'statusGeral', m.status_geral
)`;

// A mesma seleção alimenta a contagem, o resumo e o LIMIT/OFFSET.
function selecaoPainel(query: ObrigacoesPainelDto) {
  const tipos = query.tipo
    ? sql`(a.codigo = ${query.tipo} OR ${query.tipo} = ANY(a.codigos_enviados))`
    : sql`true`;
  const status = query.status;
  let condicao = sql`true`;
  if (status === 'ATRASADAS') condicao = sql`a.status = 'ATRASADA'`;
  if (status === 'PENDENTES')
    condicao = sql`a.status IN ('PENDENTE', 'ATRASADA')`;
  if (status === 'COMPLETOS') condicao = sql`m.status_geral = 'COMPLETO'`;

  if (
    !query.tipo &&
    (status === 'COMPLETOS' || status === 'TODOS' || !status)
  ) {
    return condicao;
  }

  return sql`EXISTS (
    SELECT 1 FROM apuradas a
    WHERE a.cliente_id = m.cliente_id AND a.mes = m.mes AND ${tipos} AND ${condicao}
  )`;
}

function resumoJson(filtrar: boolean) {
  const grupo = filtrar ? sql`selecionados` : sql`mapa`;
  const porTipo = filtrar
    ? sql`AND EXISTS (
        SELECT 1 FROM selecionados s
        WHERE s.cliente_id = a.cliente_id AND s.mes = a.mes
      )`
    : sql.empty();

  return sql`SELECT jsonb_build_object(
    'totalClientesAtivos', count(*)::int,
    'clientesCompletos', count(*) FILTER (WHERE m.status_geral = 'COMPLETO')::int,
    'clientesComPendencia', count(*) FILTER (WHERE m.faltantes > 0)::int,
    'clientesComAtraso', count(*) FILTER (WHERE m.atrasadas > 0)::int,
    'obrigacoesEsperadas', coalesce(sum(m.esperadas), 0)::int,
    'obrigacoesEnviadas', coalesce(sum(m.enviadas), 0)::int,
    'obrigacoesFaltantes', coalesce(sum(m.faltantes), 0)::int,
    'obrigacoesAtrasadas', coalesce(sum(m.atrasadas), 0)::int,
    'extrasEnviadas', coalesce(sum(m.extras), 0)::int,
    'porTipo', coalesce((
      SELECT jsonb_agg(to_jsonb(t) ORDER BY t.faltantes DESC, t.codigo, t.categoria)
      FROM (
        SELECT a.categoria, a.codigo, a.label, count(*)::int AS esperadas,
               count(*) FILTER (WHERE a.status = 'ENVIADA')::int AS enviadas,
               count(*) FILTER (WHERE a.status <> 'ENVIADA')::int AS faltantes
        FROM apuradas a
        WHERE a.mes = ref.mes AND a.origem IS NOT NULL
        ${porTipo}
        GROUP BY a.categoria, a.codigo, a.label
      ) t
    ), '[]'::jsonb)
  ) FROM ${grupo} m WHERE m.mes = ref.mes`;
}

// Os metadados de documentos são materializados só para os clientes da página.
const detalheCtes = sql`
  , arquivos AS MATERIALIZED (
    SELECT d.cliente_id, d.mes, d.categoria, d.codigo,
           jsonb_agg(jsonb_build_object(
             'id', d.id, 'tipo', d.tipo, 'fonte', d.fonte, 'arquivoNome', d.arquivo_nome,
             'vencimento', d.vencimento, 'valor', d.valor::text, 'criadoEm', d.criado_em AT TIME ZONE 'UTC',
             'numeroParcelamento', d.numero_parcelamento,
             'statusDocumento', CASE WHEN d.status = 'PAGO' THEN 'PAGO'
                  WHEN d.status IS NOT NULL AND d.vencimento < cal.hoje THEN 'VENCIDO'
                  ELSE d.status END
           ) ORDER BY d.criado_em DESC, d.id) AS entregas
    FROM documentos d
    JOIN pagina p USING (cliente_id, mes)
    CROSS JOIN calendario cal
    GROUP BY d.cliente_id, d.mes, d.categoria, d.codigo
  ),
  itens AS MATERIALIZED (
    SELECT a.cliente_id, a.mes, a.categoria, a.codigo, a.status, a.origem,
           jsonb_build_object(
             'categoria', a.categoria, 'codigo', a.codigo, 'label', coalesce(a.label, a.codigo),
             'entregas', coalesce((
               SELECT jsonb_path_query_array(jsonb_agg(ar.entregas ORDER BY ar.codigo), '$[*][*]')
               FROM arquivos ar
               WHERE ar.cliente_id = a.cliente_id AND ar.mes = a.mes AND ar.categoria = a.categoria
                 AND ar.codigo = ANY(a.codigos_enviados)
             ), '[]'::jsonb)
           ) AS item
    FROM apuradas a
    JOIN pagina p USING (cliente_id, mes)
  ),
  detalhes AS (
    SELECT cliente_id, mes,
           coalesce(jsonb_agg(item || jsonb_build_object('origemInferencia', origem, 'status', status)
              ORDER BY CASE status WHEN 'ATRASADA' THEN 0 WHEN 'PENDENTE' THEN 1 ELSE 2 END, categoria, codigo)
              FILTER (WHERE origem IS NOT NULL), '[]'::jsonb) AS itens,
           coalesce(jsonb_agg(item ORDER BY categoria, codigo)
              FILTER (WHERE origem IS NULL), '[]'::jsonb) AS extras
    FROM itens
    GROUP BY cliente_id, mes
  )
`;

const detalheJson = sql`${mesJson} || jsonb_build_object(
  'alertas', m.alertas, 'itens', coalesce(d.itens, '[]'::jsonb), 'extras', coalesce(d.extras, '[]'::jsonb)
)`;

export function resultadoPainel(
  competencia: string,
  mesesVisiveis: string[],
  query: ObrigacoesPainelDto,
  page: number,
  pageSize: number,
) {
  return sql`
    , foco AS (SELECT ${competencia + '-01'}::date AS mes),
    selecionados AS (
      SELECT m.*, c.razao_social
      FROM mapa m
      JOIN foco ref USING (mes)
      JOIN clientes_base c ON c.id = m.cliente_id
      WHERE ${selecaoPainel(query)}
    ),
    pagina AS (
      SELECT *
      FROM selecionados
      ORDER BY faltantes DESC, atrasadas DESC, razao_social, cliente_id
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}::bigint
    )
    ${detalheCtes}
    , historicos AS (
      SELECT m.cliente_id, jsonb_object_agg(to_char(m.mes, 'YYYY-MM'), ${mesJson}) AS meses
      FROM mapa m
      JOIN pagina p USING (cliente_id)
      WHERE m.mes = ANY(${arrayCompetencias(mesesVisiveis)}::date[])
      GROUP BY m.cliente_id
    )
    SELECT (${resumoJson(true)}) AS resumo,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'cliente', ${clienteJson},
          'competenciaAtual', ${detalheJson},
          'historico', h.meses
        ) ORDER BY m.faltantes DESC, m.atrasadas DESC, m.razao_social, m.cliente_id)
        FROM pagina m
        JOIN clientes_base c ON c.id = m.cliente_id
        LEFT JOIN detalhes d USING (cliente_id, mes)
        JOIN historicos h USING (cliente_id)
      ), '[]'::jsonb) AS data
    FROM foco ref
  `;
}

export const resultadoDetalhe = sql`
  , pagina AS (SELECT * FROM mapa)
  ${detalheCtes}
  SELECT ${clienteJson} AS cliente,
         ${detalheJson} AS detalhe
  FROM pagina m
  JOIN clientes_base c ON c.id = m.cliente_id
  LEFT JOIN detalhes d USING (cliente_id, mes)
`;

export const resultadoFechamento = sql`
  SELECT to_char(ref.mes, 'YYYY-MM') AS competencia,
         (${resumoJson(false)}) AS resumo,
         (SELECT count(*)::int FROM clientes_base) - (
           SELECT count(DISTINCT g.cliente_id)::int
           FROM guias_base g WHERE g.periodo = to_char(ref.mes, 'MM/YYYY')
         ) AS "semGuia",
         (SELECT count(*)::int FROM clientes_base) - (
           SELECT count(DISTINCT f.cliente_id)::int
           FROM folhas_base f WHERE f.competencia = to_char(ref.mes, 'MM/YYYY')
         ) AS "semFolha",
         coalesce((
           SELECT jsonb_agg(jsonb_build_object('cliente', t.razao_social, 'faltantes', t.faltantes)
                   ORDER BY t.faltantes DESC, t.atrasadas DESC, t.razao_social, t.cliente_id)
           FROM (
             SELECT c.razao_social, m.faltantes, m.atrasadas, m.cliente_id
             FROM mapa m
             JOIN clientes_base c ON c.id = m.cliente_id
             WHERE m.mes = ref.mes AND m.atrasadas > 0
             ORDER BY m.faltantes DESC, m.atrasadas DESC, c.razao_social, m.cliente_id
             LIMIT 5
           ) t
         ), '[]'::jsonb) AS "clientesPrioritarios"
  FROM meses ref
`;
