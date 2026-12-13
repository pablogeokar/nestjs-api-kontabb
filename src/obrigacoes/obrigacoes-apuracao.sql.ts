import { sql } from 'drizzle-orm';
import { CATALOGO_OBRIGACOES } from './obrigacoes-catalogo';
import {
  gerarJanelaCompetencias,
  type calendarioObrigacoes,
} from './obrigacoes-competencia';
import type { ObrigacoesPainelDto } from './obrigacoes.dto';

// Os elementos vêm de competências validadas e contêm apenas dígitos e separadores.
export function arrayCompetencias(competencias: string[]) {
  return `{${competencias.join(',')}}`;
}

export function apuracaoObrigacoes(
  calendario: ReturnType<typeof calendarioObrigacoes>,
  competencias: string[],
  filtros: Pick<ObrigacoesPainelDto, 'search' | 'regime' | 'tipoPessoa'> & {
    clienteId?: string;
  } = {},
) {
  const periodos = [
    ...new Set(
      competencias.flatMap((mes) =>
        gerarJanelaCompetencias(mes, 7).map(({ br }) => br),
      ),
    ),
  ];
  const busca = filtros.search?.trim();
  const buscaLiteral = busca?.replace(/[\\%_]/g, '\\$&') ?? '';
  const documento = busca?.replace(/[./\s-]/g, '') ?? '';
  const buscaDocumento = /^[a-z\d]+$/i.test(documento)
    ? `%${documento}%`
    : null;

  return sql`
    WITH calendario AS (
      SELECT ${calendario.hoje}::date AS hoje,
             ${calendario.competenciaFechamento + '-01'}::date AS fechamento
    ),
    meses AS (
      SELECT unnest(${arrayCompetencias(competencias.map((mes) => mes + '-01'))}::date[]) AS mes
    ),
    catalogo AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(CATALOGO_OBRIGACOES)}::jsonb)
        AS t(categoria text, codigo text, label text, recorrente boolean, prazo int, parcelamento boolean)
    ),
    clientes_base AS (
      SELECT c.id, c.razao_social, c.nome_fantasia, c.cnpj, c.cpf, c.tipo_pessoa,
             c.regime_tributario, c.apura_icms, c.tipo_contribuinte_icms,
             c.modulos_habilitados ? 'DEPARTAMENTO_PESSOAL' AS modulo_dp,
             date_trunc('month', c.criado_em)::date AS inicio
      FROM clientes c
      WHERE NOT c.suspenso
        ${filtros.clienteId ? sql`AND c.id = ${filtros.clienteId}::uuid` : sql.empty()}
        ${filtros.tipoPessoa ? sql`AND c.tipo_pessoa = ${filtros.tipoPessoa}` : sql.empty()}
        ${
          filtros.regime === 'PF'
            ? sql`AND c.tipo_pessoa = 'PF'`
            : filtros.regime
              ? sql`AND c.tipo_pessoa = 'PJ' AND c.regime_tributario = ${filtros.regime}`
              : sql.empty()
        }
        ${
          busca
            ? sql`AND (
          c.razao_social ILIKE ${`%${buscaLiteral}%`}
          OR c.nome_fantasia ILIKE ${`%${buscaLiteral}%`}
          OR c.cnpj ILIKE ${buscaDocumento} OR c.cpf ILIKE ${buscaDocumento}
        )`
            : sql.empty()
        }
    ),
    folhas_base AS (
      SELECT f.id, f.cliente_id, f.competencia,
             CASE WHEN r.folha_id IS NOT NULL THEN 'RESCISAO' ELSE f.tipo END AS tipo,
             f.documento_id, f.arquivo_nome, f.total_liquido, f.criado_em
      FROM folhas_pagamento f
      JOIN clientes_base c ON c.id = f.cliente_id
      LEFT JOIN rescisoes r ON r.folha_id = f.id AND r.cliente_id = f.cliente_id
      WHERE f.competencia = ANY(${arrayCompetencias(periodos)}::text[])
    ),
    guias_base AS (
      SELECT g.id, g.cliente_id, g.periodo, g.tipo, g.arquivo_nome, g.vencimento,
             g.valor, g.status, g.criado_em, g.numero_parcelamento
      FROM guias g
      JOIN clientes_base c ON c.id = g.cliente_id
      WHERE g.periodo = ANY(${arrayCompetencias(periodos)}::text[])
    ),
    documentos AS (
      SELECT g.id, g.cliente_id,
             make_date(right(g.periodo, 4)::int, left(g.periodo, 2)::int, 1) AS mes,
             CASE WHEN g.tipo = 'FOLHA-PAGAMENTO' THEN 'RH' ELSE 'GUIA' END AS categoria,
             CASE WHEN g.tipo = 'FOLHA-PAGAMENTO' THEN 'FOLHA_MENSAL' ELSE g.tipo END AS codigo,
             g.tipo, 'GUIA'::text AS fonte, g.arquivo_nome, g.vencimento, g.valor, g.status,
             g.criado_em, g.numero_parcelamento
      FROM guias_base g
      WHERE g.tipo <> 'FOLHA-PAGAMENTO' OR NOT EXISTS (
        SELECT 1 FROM folhas_base f
        WHERE f.cliente_id = g.cliente_id AND f.competencia = g.periodo
          AND (f.tipo = 'FOLHA_MENSAL' OR f.documento_id = g.id)
      )
      UNION ALL
      SELECT f.id, f.cliente_id,
             make_date(right(f.competencia, 4)::int, left(f.competencia, 2)::int, 1),
             'RH', f.tipo, f.tipo, 'RH', f.arquivo_nome, NULL::date,
             f.total_liquido, NULL::text, f.criado_em, NULL::text
      FROM folhas_base f
    ),
    tipos_entregues AS (
      SELECT cliente_id, mes, categoria, codigo, bool_or(fonte = 'RH') AS folha_oficial
      FROM documentos
      GROUP BY cliente_id, mes, categoria, codigo
    ),
    empregados AS (
      SELECT DISTINCT fr.cliente_id
      FROM funcionarios_rh fr
      JOIN clientes_base c ON c.id = fr.cliente_id AND c.modulo_dp
      WHERE fr.ativo
    ),
    historico_tipos AS (
      SELECT d.cliente_id, m.mes, d.categoria, d.codigo, count(*) AS ocorrencias,
             bool_or(d.mes = m.mes - interval '1 month') AS mes_anterior,
             bool_or(d.folha_oficial) AS folha_oficial
      FROM meses m
      CROSS JOIN calendario cal
      JOIN tipos_entregues d ON d.mes >= m.mes - interval '6 months'
        AND d.mes < m.mes AND d.mes <= date_trunc('month', cal.hoje)
      JOIN clientes_base c ON c.id = d.cliente_id AND d.mes >= c.inicio
      GROUP BY d.cliente_id, m.mes, d.categoria, d.codigo
    ),
    historico_perfil AS (
      SELECT cliente_id, mes, bool_or(folha_oficial) AS teve_folha,
             bool_or(codigo = 'INSS') AS teve_inss, bool_or(codigo = 'DARF') AS teve_darf
      FROM historico_tipos
      GROUP BY cliente_id, mes
    ),
    perfis AS (
      SELECT c.id AS cliente_id, m.mes, c.tipo_pessoa, c.regime_tributario, c.apura_icms,
             c.tipo_contribuinte_icms, extract(month FROM m.mes) IN (3, 6, 9, 12) AS trimestre,
             c.modulo_dp AND (e.cliente_id IS NOT NULL OR coalesce(h.teve_folha, false)) AS dp,
             CASE WHEN h.teve_inss AND NOT h.teve_darf THEN 'INSS' ELSE 'DARF' END AS previdencia
      FROM clientes_base c
      JOIN meses m ON m.mes >= c.inicio
      LEFT JOIN empregados e ON e.cliente_id = c.id
      LEFT JOIN historico_perfil h ON h.cliente_id = c.id AND h.mes = m.mes
    ),
    regras AS (
      SELECT p.cliente_id, p.mes, t.categoria, t.codigo, true AS cadastro
      FROM perfis p
      CROSS JOIN LATERAL (VALUES
        ('GUIA', 'DAS', p.tipo_pessoa = 'PJ' AND p.regime_tributario = 'SIMPLES_NACIONAL'),
        ('GUIA', 'ICMS', p.tipo_pessoa = 'PJ' AND (
          (p.regime_tributario = 'SIMPLES_NACIONAL' AND p.apura_icms)
          OR (p.regime_tributario IN ('LUCRO_PRESUMIDO', 'LUCRO_REAL')
            AND (p.apura_icms OR p.tipo_contribuinte_icms = 'CONTRIBUINTE'))
        )),
        ('GUIA', 'PIS', p.tipo_pessoa = 'PJ' AND p.regime_tributario IN ('LUCRO_REAL', 'LUCRO_PRESUMIDO')),
        ('GUIA', 'COFINS', p.tipo_pessoa = 'PJ' AND p.regime_tributario IN ('LUCRO_REAL', 'LUCRO_PRESUMIDO')),
        ('GUIA', 'IRPJ', p.tipo_pessoa = 'PJ' AND (
          p.regime_tributario = 'LUCRO_REAL' OR (p.regime_tributario = 'LUCRO_PRESUMIDO' AND p.trimestre)
        )),
        ('GUIA', 'CSLL', p.tipo_pessoa = 'PJ' AND (
          p.regime_tributario = 'LUCRO_REAL' OR (p.regime_tributario = 'LUCRO_PRESUMIDO' AND p.trimestre)
        )),
        ('RH', 'FOLHA_MENSAL', p.dp),
        ('GUIA', 'FGTS', p.dp),
        ('GUIA', p.previdencia, p.dp)
      ) AS t(categoria, codigo, aplicavel)
      WHERE t.aplicavel

      UNION ALL

      SELECT h.cliente_id, h.mes, h.categoria,
             CASE WHEN p.dp AND h.codigo IN ('DARF', 'INSS') THEN p.previdencia ELSE h.codigo END,
             false
      FROM historico_tipos h
      JOIN perfis p USING (cliente_id, mes)
      JOIN catalogo t USING (categoria, codigo)
      WHERE t.recorrente AND (h.ocorrencias >= 2 OR (t.parcelamento AND h.mes_anterior))
        AND (p.regime_tributario IS DISTINCT FROM 'LUCRO_PRESUMIDO'
             OR p.tipo_pessoa <> 'PJ' OR p.trimestre OR h.codigo NOT IN ('IRPJ', 'CSLL'))
    ),
    esperadas AS (
      SELECT cliente_id, mes, categoria, codigo,
             CASE WHEN bool_and(cadastro) THEN 'CADASTRO'
                  WHEN bool_or(cadastro) THEN 'CADASTRO_E_HISTORICO'
                  ELSE 'HISTORICO' END AS origem
      FROM regras
      GROUP BY cliente_id, mes, categoria, codigo
    ),
    envios AS (
      SELECT d.cliente_id, d.mes, d.categoria,
             CASE WHEN p.dp AND d.codigo IN ('DARF', 'INSS') THEN p.previdencia ELSE d.codigo END AS codigo,
             array_agg(d.codigo) AS codigos_enviados
      FROM tipos_entregues d
      JOIN meses m USING (mes)
      LEFT JOIN perfis p USING (cliente_id, mes)
      GROUP BY d.cliente_id, d.mes, d.categoria, 4
    ),
    apuradas AS (
      SELECT cliente_id, mes, categoria, codigo, t.label, e.origem, v.codigos_enviados,
             CASE WHEN v.cliente_id IS NOT NULL THEN 'ENVIADA'
                  WHEN mes < cal.fechamento OR (mes = cal.fechamento AND
                    extract(day FROM cal.hoje) > least(t.prazo,
                      extract(day FROM date_trunc('month', cal.hoje) + interval '1 month - 1 day'))
                  ) THEN 'ATRASADA'
                  ELSE 'PENDENTE' END AS status
      FROM esperadas e
      FULL JOIN envios v USING (cliente_id, mes, categoria, codigo)
      LEFT JOIN catalogo t USING (categoria, codigo)
      CROSS JOIN calendario cal
    ),
    totais_mes AS (
      SELECT a.cliente_id, a.mes,
             count(*) FILTER (WHERE origem IS NOT NULL)::int AS esperadas,
             count(*) FILTER (WHERE origem IS NOT NULL AND status = 'ENVIADA')::int AS enviadas,
             count(*) FILTER (WHERE status <> 'ENVIADA')::int AS faltantes,
             count(*) FILTER (WHERE status = 'ATRASADA')::int AS atrasadas,
             count(*) FILTER (WHERE origem IS NULL)::int AS extras,
             bool_or(codigo = 'FOLHA_MENSAL' AND status = 'ENVIADA') AS folha_enviada,
             bool_or(codigo = 'FGTS' AND status = 'ENVIADA') AS fgts_enviado,
             bool_or(codigo IN ('DARF', 'INSS') AND status = 'ENVIADA') AS previdencia_enviada,
             bool_or(codigo = 'RESCISAO' AND status = 'ENVIADA') AS rescisao_enviada
      FROM apuradas a
      GROUP BY a.cliente_id, a.mes
    ),
    mapa AS (
      SELECT c.id AS cliente_id, m.mes,
             coalesce(t.esperadas, 0) AS esperadas, coalesce(t.enviadas, 0) AS enviadas,
             coalesce(t.faltantes, 0) AS faltantes, coalesce(t.atrasadas, 0) AS atrasadas,
             coalesce(t.extras, 0) AS extras,
             CASE WHEN coalesce(t.esperadas, 0) = 0 THEN 'SEM_OBRIGACOES'
                  WHEN t.atrasadas > 0 THEN 'CRITICO'
                  WHEN t.faltantes > 0 THEN 'PARCIAL'
                  ELSE 'COMPLETO' END AS status_geral,
             array_remove(ARRAY[
               CASE WHEN t.folha_enviada AND (NOT t.fgts_enviado OR NOT t.previdencia_enviada)
                    THEN 'FOLHA_SEM_ENCARGO' END,
               CASE WHEN t.rescisao_enviada AND NOT t.fgts_enviado
                    THEN 'RESCISAO_CONFERIR_FGTS' END
             ], NULL) AS alertas
      FROM clientes_base c
      CROSS JOIN meses m
      LEFT JOIN totais_mes t ON t.cliente_id = c.id AND t.mes = m.mes
    )
  `;
}
