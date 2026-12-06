import { sql } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import type {
  FechamentoEscopo,
  FiscalClosingService,
} from './fiscal-closing.service';

type DatabaseExecutor =
  | DatabaseService['db']
  | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/**
 * Protocolo de locks da escrituração fiscal.
 *
 * Todo escritor que altera um documento fiscal (importação manual, DF-e,
 * manifestação, edição de CFOP/destinação, reprocessamento) adquire advisory
 * locks transacionais NESTA ORDEM, e só nela:
 *
 *   1. DOCUMENTO   `fiscal-doc:{clienteId}:{chaveAcesso}`
 *      Cobre também a manifestação do destinatário: manifestar é alterar o
 *      mesmo documento lógico, não um recurso à parte.
 *   2. FECHAMENTO  `fiscal-fechamento:{clienteId}:{obrigacao}:{competencia}`
 *      (FiscalClosingService.chaveLockEscopo)
 *
 * Quem precisa de vários documentos (reprocessamento) adquire todos os locks
 * de documento em ordem lexicográfica de chave e só depois os de fechamento,
 * também em ordem lexicográfica. Nenhum escritor pede lock de documento
 * depois de ter pedido lock de fechamento, o que elimina o ciclo de espera.
 *
 * Locks de linha (`FOR UPDATE`) vêm DEPOIS dos advisory locks: ler o item com
 * `FOR UPDATE` antes do lock de fechamento inverte a ordem de quem já segura o
 * fechamento e quer atualizar o item.
 */
export function chaveLockDocumento(clienteId: string, chaveAcesso: string) {
  return `fiscal-doc:${clienteId}:${chaveAcesso}`;
}

export async function adquirirLockDocumento(
  tx: DatabaseExecutor,
  clienteId: string,
  chaveAcesso: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${chaveLockDocumento(clienteId, chaveAcesso)}, 0))`,
  );
}

/** Ordena e deduplica chaves de lock de documento para aquisição em lote. */
export function ordenarDocumentosParaLock<
  T extends { clienteId: string; chaveAcesso: string },
>(documentos: T[]): T[] {
  const porChave = new Map<string, T>();
  for (const documento of documentos)
    porChave.set(
      chaveLockDocumento(documento.clienteId, documento.chaveAcesso),
      documento,
    );
  return [...porChave.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, documento]) => documento);
}

export const OBRIGACAO_FECHAMENTO_ESCRITURACAO = 'EFD_ICMS_IPI' as const;

/**
 * Competência 'AAAA-MM' de fechamento de um documento: prioriza a data fiscal
 * (`date`) e cai para o mês UTC do timestamp de emissão. `null` quando não há
 * como derivá-la.
 */
export function competenciaFechamentoDocumento(
  dataEmissaoFiscal: string | null,
  dataEmissao: Date | null,
): string | null {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-\d{2}$/.exec(dataEmissaoFiscal ?? '');
  if (match) return `${match[1]}-${match[2]}`;
  if (dataEmissao instanceof Date && !Number.isNaN(dataEmissao.getTime()))
    return `${dataEmissao.getUTCFullYear()}-${String(
      dataEmissao.getUTCMonth() + 1,
    ).padStart(2, '0')}`;
  return null;
}
/**
 * Escopo de fechamento (EFD ICMS/IPI, competência de emissão) de um
 * documento. `null` quando não há cliente ou competência.
 */
export function resolverEscopoFechamentoDocumento(origem: {
  clienteId: string | null;
  dataEmissaoFiscal: string | null;
  dataEmissao: Date | null;
}): FechamentoEscopo | null {
  if (!origem.clienteId) return null;
  const competencia = competenciaFechamentoDocumento(
    origem.dataEmissaoFiscal,
    origem.dataEmissao,
  );
  if (!competencia) return null;
  return {
    clienteId: origem.clienteId,
    obrigacao: OBRIGACAO_FECHAMENTO_ESCRITURACAO,
    competencia,
  };
}
/**
 * Adquire o lock de fechamento do escopo e abre (ou reutiliza) a revisão
 * pós-fechamento quando a competência já foi entregue. Pressupõe que os locks
 * de documento já foram adquiridos.
 */
export async function travarFechamentoEscopo(
  closing: Pick<
    FiscalClosingService,
    'withEscopoLock' | 'sinalizarRevisaoPosFechamento'
  >,
  tx: Parameters<FiscalClosingService['withEscopoLock']>[0],
  escopo: FechamentoEscopo,
): Promise<void> {
  await closing.withEscopoLock(tx, escopo, () =>
    closing.sinalizarRevisaoPosFechamento(tx, escopo),
  );
}
