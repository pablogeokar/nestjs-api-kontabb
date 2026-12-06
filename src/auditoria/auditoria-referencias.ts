import { isUUID } from 'class-validator';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.service';
import {
  clientes,
  contadores,
  documentosFiscais,
  documentosFiscaisItens,
  eventosAuditoria,
  financeiroFaturas,
  financeiroLancamentos,
  fiscalApuracoesGuias,
  fiscalEntregas,
  fiscalSimplesBeneficios,
  fiscalSimplesSublimites,
  folhasPagamento,
  funcionariosRh,
  guias,
  regrasFiscais,
  relatoriosFaturamento,
  rescisoes,
  user,
} from '../database/schema';

interface EventoComReferencias {
  entidadeTipo: string;
  entidadeId: string;
  funcionarioId: string | null;
  dados: Record<string, unknown>;
}

interface Referencia {
  id: string;
  nome: string;
  clienteId?: string | null;
}

type Consulta = (ids: string[]) => PromiseLike<Referencia[]>;

function consultas(db: DatabaseService['db']): Record<string, Consulta> {
  return {
    CLIENTE: (ids) =>
      db
        .select({ id: clientes.id, nome: clientes.razaoSocial })
        .from(clientes)
        .where(inArray(clientes.id, ids)),
    USUARIO: (ids) =>
      db
        .select({ id: user.id, nome: user.name })
        .from(user)
        .where(inArray(user.id, ids)),
    CONTADOR: (ids) =>
      db
        .select({ id: contadores.id, nome: contadores.nome })
        .from(contadores)
        .where(inArray(contadores.id, ids)),
    FUNCIONARIO: (ids) =>
      db
        .select({
          id: funcionariosRh.id,
          nome: funcionariosRh.nomeCompleto,
          clienteId: funcionariosRh.clienteId,
        })
        .from(funcionariosRh)
        .where(inArray(funcionariosRh.id, ids)),
    DOCUMENTO_FISCAL: (ids) =>
      db
        .select({
          id: documentosFiscais.id,
          nome: sql<string>`concat(
      CASE ${documentosFiscais.tipoDocumento} WHEN 'NFE' THEN 'NF-e' WHEN 'NFCE' THEN 'NFC-e' WHEN 'CTE' THEN 'CT-e' WHEN 'NFSE' THEN 'NFS-e' ELSE 'Documento fiscal' END,
      ' nº ', ${documentosFiscais.numeroDocumento}
    )`,
          clienteId: documentosFiscais.clienteId,
        })
        .from(documentosFiscais)
        .where(inArray(documentosFiscais.id, ids)),
    DOCUMENTO_FISCAL_ITEM: (ids) =>
      db
        .select({
          id: documentosFiscaisItens.id,
          nome: sql<string>`concat('Item ', ${documentosFiscaisItens.numeroItem}, ' · ', ${documentosFiscaisItens.descricao})`,
          clienteId: documentosFiscaisItens.clienteId,
        })
        .from(documentosFiscaisItens)
        .where(inArray(documentosFiscaisItens.id, ids)),
    FINANCEIRO_FATURA: (ids) =>
      db
        .select({
          id: financeiroFaturas.id,
          nome: sql<string>`concat('Fatura nº ', ${financeiroFaturas.numero})`,
          clienteId: financeiroFaturas.clienteId,
        })
        .from(financeiroFaturas)
        .where(inArray(financeiroFaturas.id, ids)),
    FINANCEIRO_LANCAMENTO: (ids) =>
      db
        .select({
          id: financeiroLancamentos.id,
          nome: financeiroLancamentos.descricao,
          clienteId: financeiroLancamentos.clienteId,
        })
        .from(financeiroLancamentos)
        .where(inArray(financeiroLancamentos.id, ids)),
    GUIA: (ids) =>
      db
        .select({
          id: guias.id,
          nome: sql<string>`concat(${guias.tipo}, ' · ', ${guias.periodo})`,
          clienteId: guias.clienteId,
        })
        .from(guias)
        .where(inArray(guias.id, ids)),
    FISCAL_GUIA: (ids) =>
      db
        .select({
          id: fiscalApuracoesGuias.id,
          nome: sql<string>`concat(${fiscalApuracoesGuias.tipoGuia}, ' · ', to_char(${fiscalApuracoesGuias.competencia}, 'MM/YYYY'))`,
          clienteId: fiscalApuracoesGuias.clienteId,
        })
        .from(fiscalApuracoesGuias)
        .where(inArray(fiscalApuracoesGuias.id, ids)),
    FISCAL_ENTREGA: (ids) =>
      db
        .select({
          id: fiscalEntregas.id,
          nome: sql<string>`concat(replace(${fiscalEntregas.obrigacao}, '_', ' '), ' · ', to_char(${fiscalEntregas.competencia}, 'MM/YYYY'))`,
          clienteId: fiscalEntregas.clienteId,
        })
        .from(fiscalEntregas)
        .where(inArray(fiscalEntregas.id, ids)),
    FISCAL_SIMPLES_BENEFICIO: (ids) =>
      db
        .select({
          id: fiscalSimplesBeneficios.id,
          nome: fiscalSimplesBeneficios.descricao,
        })
        .from(fiscalSimplesBeneficios)
        .where(inArray(fiscalSimplesBeneficios.id, ids)),
    FISCAL_SIMPLES_SUBLIMITE: (ids) =>
      db
        .select({
          id: fiscalSimplesSublimites.id,
          nome: sql<string>`concat('Sublimite de ', ${fiscalSimplesSublimites.uf}, ' · ', ${fiscalSimplesSublimites.anoVigencia})`,
        })
        .from(fiscalSimplesSublimites)
        .where(inArray(fiscalSimplesSublimites.id, ids)),
    REGRA_FISCAL: (ids) =>
      db
        .select({
          id: regrasFiscais.id,
          nome: regrasFiscais.nomeRegra,
          clienteId: regrasFiscais.clienteId,
        })
        .from(regrasFiscais)
        .where(inArray(regrasFiscais.id, ids)),
    RELATORIO_FATURAMENTO: (ids) =>
      db
        .select({
          id: relatoriosFaturamento.id,
          nome: sql<string>`concat('Relatório nº ', ${relatoriosFaturamento.numero})`,
          clienteId: relatoriosFaturamento.clienteId,
        })
        .from(relatoriosFaturamento)
        .where(inArray(relatoriosFaturamento.id, ids)),
    FOLHA_PAGAMENTO: (ids) =>
      db
        .select({
          id: folhasPagamento.id,
          nome: sql<string>`concat('Folha de pagamento · ', ${folhasPagamento.competencia})`,
          clienteId: folhasPagamento.clienteId,
        })
        .from(folhasPagamento)
        .where(inArray(folhasPagamento.id, ids)),
    RESCISAO: (ids) =>
      db
        .select({
          id: rescisoes.id,
          nome: sql<string>`concat('Rescisão de ', ${rescisoes.funcionarioNome})`,
          clienteId: rescisoes.clienteId,
        })
        .from(rescisoes)
        .where(inArray(rescisoes.id, ids)),
  };
}

export function textoDaAuditoria(dados: unknown, campo: string) {
  if (!dados || typeof dados !== 'object' || Array.isArray(dados)) return null;
  const valor = (dados as Record<string, unknown>)[campo];
  return typeof valor === 'string' ? valor.trim().slice(0, 250) || null : null;
}

export function nomeRegistrado(evento: EventoComReferencias) {
  const { entidadeTipo, dados } = evento;
  switch (entidadeTipo) {
    case 'CLIENTE':
      return textoDaAuditoria(dados, 'razaoSocial');
    case 'USUARIO':
      return textoDaAuditoria(dados, 'nomeUsuario');
    case 'REGRA_FISCAL':
      return textoDaAuditoria(dados?.depois ?? dados?.antes, 'nomeRegra');
    case 'FINANCEIRO_FATURA': {
      const numero = textoDaAuditoria(dados, 'numero');
      return numero ? `Fatura nº ${numero}` : null;
    }
    case 'FINANCEIRO_LANCAMENTO':
      return textoDaAuditoria(dados, 'descricaoLancamento');
    case 'GUIA': {
      const tipo = textoDaAuditoria(dados, 'tipo');
      const periodo = textoDaAuditoria(dados, 'periodo');
      return tipo && periodo
        ? `${tipo} · ${periodo}`
        : textoDaAuditoria(dados, 'arquivoNome');
    }
    default:
      return null;
  }
}

export async function resolverReferencias(
  db: DatabaseService['db'],
  eventos: EventoComReferencias[],
  incluirContexto = false,
) {
  const carregar = consultas(db);
  const grupos = new Map<string, Set<string>>();
  const referencias = new Map<string, Referencia>();
  const chave = (tipo: string, id: string) =>
    `${tipo}:${tipo === 'USUARIO' ? id : id.toLowerCase()}`;
  const buscar = (tipo: string, id: string | null | undefined) =>
    id ? referencias.get(chave(tipo, id)) : undefined;
  const adicionar = (tipo: string, id: string | null | undefined) => {
    if (
      !id ||
      !Object.hasOwn(carregar, tipo) ||
      (tipo !== 'USUARIO' && !isUUID(id))
    )
      return;
    const ids = grupos.get(tipo) ?? new Set<string>();
    ids.add(tipo === 'USUARIO' ? id : id.toLowerCase());
    grupos.set(tipo, ids);
  };
  for (const evento of eventos) {
    adicionar(evento.entidadeTipo, evento.entidadeId);
    adicionar('FUNCIONARIO', evento.funcionarioId);
    adicionar('CLIENTE', textoDaAuditoria(evento.dados, 'clienteId'));
    if (incluirContexto) {
      adicionar(
        'USUARIO',
        textoDaAuditoria(evento.dados, 'usuarioRepresentadoId'),
      );
      adicionar(
        'DOCUMENTO_FISCAL',
        textoDaAuditoria(evento.dados, 'documentoId'),
      );
    }
  }
  await Promise.all(
    Array.from(grupos, async ([tipo, ids]) => {
      if (tipo === 'CLIENTE') return;
      for (const ref of await carregar[tipo]([...ids]))
        referencias.set(chave(tipo, ref.id), ref);
    }),
  );

  const clientesFaltantes = new Set(grupos.get('CLIENTE'));
  for (const evento of eventos) {
    const clienteId = buscar(evento.entidadeTipo, evento.entidadeId)?.clienteId;
    if (clienteId) clientesFaltantes.add(clienteId);
  }
  if (clientesFaltantes.size > 0) {
    const clientesAtuais = await carregar.CLIENTE([...clientesFaltantes]);
    for (const ref of clientesAtuais) {
      referencias.set(chave('CLIENTE', ref.id), ref);
      clientesFaltantes.delete(ref.id);
    }
    if (clientesFaltantes.size > 0) {
      const historico = await db
        .selectDistinctOn([eventosAuditoria.entidadeId], {
          id: eventosAuditoria.entidadeId,
          nome: sql<string | null>`${eventosAuditoria.dados}->>'razaoSocial'`,
        })
        .from(eventosAuditoria)
        .where(
          and(
            eq(eventosAuditoria.entidadeTipo, 'CLIENTE'),
            eq(eventosAuditoria.acao, 'CLIENTE_EXCLUIDO'),
            inArray(eventosAuditoria.entidadeId, [...clientesFaltantes]),
          ),
        )
        .orderBy(
          eventosAuditoria.entidadeId,
          desc(eventosAuditoria.criadoEm),
          desc(eventosAuditoria.id),
        );
      for (const ref of historico) {
        if (ref.nome)
          referencias.set(chave('CLIENTE', ref.id), {
            id: ref.id,
            nome: ref.nome,
          });
      }
    }
  }
  return buscar;
}

export type BuscarReferencia = Awaited<ReturnType<typeof resolverReferencias>>;
