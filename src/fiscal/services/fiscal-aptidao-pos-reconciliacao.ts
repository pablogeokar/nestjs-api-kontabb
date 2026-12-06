import { and, count, eq, sql } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import {
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import {
  aptidaoParaUpdate,
  decidirAptidaoDocumento,
  type DecisaoAptidaoDocumento,
} from './politica-aptidao-documento';

type DatabaseExecutor =
  | DatabaseService['db']
  | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

export interface ResultadoReavaliacaoDocumento {
  itensPersistidos: number;
  itensPendentes: number;
  itensDeclarados: number | null;
  divergenciaDeItens: boolean;
  aptidao: DecisaoAptidaoDocumento;
}

/**
 * Reavalia um documento sobre os itens que VENCERAM a reconciliação.
 *
 * O status calculado antes da reconciliação vem dos itens recém-resolvidos do
 * XML. Depois dela, os itens persistidos podem diferir: decisões manuais
 * preservadas, itens mantidos por vínculo de CIAP, posições movidas. Esta
 * função lê o estado atual do documento e dos itens (dentro da mesma
 * transação, sob os locks do protocolo) e:
 *
 * 1. confere a quantidade de itens persistidos com a declarada no XML e marca
 *    a integridade como DIVERGENTE quando não bate (um item fantasma ou
 *    faltante não pode compor um documento "íntegro");
 * 2. recalcula a aptidão pela política única, com manifestação, integridade e
 *    pendências de item atuais.
 *
 * Só se aplica a NF-e/NFC-e: NFS-e e CT-e não têm itens de mercadoria nessa
 * tabela.
 */
export async function reavaliarDocumentoPosReconciliacao(
  tx: DatabaseExecutor,
  documentoFiscalId: string,
): Promise<ResultadoReavaliacaoDocumento | null> {
  const [documento] = await tx
    .select({
      situacao: documentosFiscais.situacao,
      manifestacaoStatus: documentosFiscais.manifestacaoStatus,
      integridadeStatus: documentosFiscais.integridadeStatus,
      integridadeDetalhes: documentosFiscais.integridadeDetalhes,
      itensDeclarados: documentosFiscais.quantidadeItensDeclaradaXml,
    })
    .from(documentosFiscais)
    .where(eq(documentosFiscais.id, documentoFiscalId))
    .limit(1);
  if (!documento) return null;
  const [totais] = await tx
    .select({
      total: count(),
      pendentes: sql<number>`count(*) filter (where ${documentosFiscaisItens.cfopRevisaoNecessaria})`,
    })
    .from(documentosFiscaisItens)
    .where(
      and(eq(documentosFiscaisItens.documentoFiscalId, documentoFiscalId)),
    );
  const itensPersistidos = Number(totais?.total ?? 0);
  const itensPendentes = Number(totais?.pendentes ?? 0);
  const divergenciaDeItens =
    documento.itensDeclarados !== null &&
    documento.itensDeclarados !== undefined &&
    itensPersistidos !== documento.itensDeclarados;

  let integridadeStatus = documento.integridadeStatus;
  const patch: Record<string, unknown> = {};
  if (divergenciaDeItens) {
    const detalhes = (documento.integridadeDetalhes ?? {}) as {
      divergencias?: unknown[];
    };
    const divergencias = (detalhes.divergencias ?? []).filter(
      (d) =>
        (d as { codigo?: string })?.codigo !== 'ITENS_PERSISTIDOS_DIVERGENTES',
    );
    integridadeStatus = 'DIVERGENTE';
    patch.integridadeConferida = true;
    patch.integridadeStatus = 'DIVERGENTE';
    patch.integridadeDetalhes = {
      ...detalhes,
      status: 'DIVERGENTE',
      divergencias: [
        ...divergencias,
        {
          codigo: 'ITENS_PERSISTIDOS_DIVERGENTES',
          declarado: documento.itensDeclarados,
          persistido: itensPersistidos,
        },
      ],
    };
  }
  const aptidao = decidirAptidaoDocumento({
    situacao: documento.situacao,
    manifestacaoStatus: documento.manifestacaoStatus,
    integridadeStatus,
    itensPendentes,
  });
  await tx
    .update(documentosFiscais)
    .set({
      ...patch,
      ...aptidaoParaUpdate(aptidao),
      atualizadoEm: sql`clock_timestamp()`,
    })
    .where(eq(documentosFiscais.id, documentoFiscalId));
  return {
    itensPersistidos,
    itensPendentes,
    itensDeclarados: documento.itensDeclarados ?? null,
    divergenciaDeItens,
    aptidao,
  };
}
