import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import {
  documentoPodeSerExcluido,
  ExclusaoDocumentoFiscalService,
  MOTIVO_CTE_EXCLUIVEL,
} from './exclusao-documento-fiscal.service';
import { DistribuicaoDfeService } from './distribuicao-dfe.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalPeriodSelectionService } from './fiscal-period-selection.service';

/**
 * Exclusão individual de documento fiscal contra PostgreSQL isolado.
 * Habilite com ESCRITURACAO_TEST_URL (banco `kontabb_escrituracao_test`).
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite('exclusão de documento fiscal com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const clienteId = randomUUID();
  const ator = randomUUID();

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_escrituracao_test'
    )
      throw new Error(
        'Use exclusivamente PostgreSQL local descartável kontabb_escrituracao_test.',
      );
    client = postgres(url!, { max: 4 });
    db = drizzle(client, { schema });
    await db.insert(schema.clientes).values({
      id: clienteId,
      cnpj: String(Date.now() + 3)
        .padStart(14, '0')
        .slice(-14),
      razaoSocial: 'Cliente de exclusão',
    } as never);
    // A auditoria referencia o usuário que executou a exclusão.
    await db.insert(schema.user).values({
      id: ator,
      name: 'Equipe de teste',
      email: `${ator}@teste.local`,
    } as never);
  });

  afterAll(async () => {
    await db
      .delete(schema.eventosAuditoria)
      .where(eq(schema.eventosAuditoria.entidadeId, clienteId));
    await db.delete(schema.clientes).where(eq(schema.clientes.id, clienteId));
    await db.delete(schema.user).where(eq(schema.user.id, ator));
    await client.end();
  });

  function servico() {
    const deleteMany = jest.fn().mockResolvedValue({ failedKeys: [] });
    const logger = { error: jest.fn() };
    const service = new ExclusaoDocumentoFiscalService(
      { db } as never,
      { deleteMany } as never,
      logger as never,
      new FiscalClosingService(
        { db } as never,
        new FiscalPeriodSelectionService(),
      ),
    );
    return { service, deleteMany };
  }

  async function criarCte(
    over: {
      escrituravel?: boolean;
      motivo?: string | null;
      tipoDocumento?: string;
      escrituracaoStatus?: string;
      dataEmissao?: Date;
    } = {},
  ) {
    const id = randomUUID();
    const xmlKey = `fiscal/teste/${id}.xml`;
    await db.insert(schema.documentosFiscais).values({
      id,
      clienteId,
      chaveAcesso: randomUUID().replace(/-/g, '').padEnd(44, '0'),
      nsu: 123,
      tipoDocumento: over.tipoDocumento ?? 'CTE',
      modelo: over.tipoDocumento === 'NFE' ? '55' : '57',
      numeroDocumento: '363485',
      emitenteCnpjCpf: '12345678000195',
      destinatarioCnpjCpf: '98765432000110',
      dataEmissao: over.dataEmissao ?? new Date('2026-10-27T12:00:00'),
      valorTotal: '60.90',
      xmlKey,
      danfeKey: `fiscal/teste/${id}.pdf`,
      situacao: 'AUTORIZADA',
      escriturado:
        (over.escrituracaoStatus ?? 'NAO_ESCRITURAVEL') !== 'NAO_ESCRITURAVEL',
      escrituracaoStatus: over.escrituracaoStatus ?? 'NAO_ESCRITURAVEL',
    } as never);
    if ((over.tipoDocumento ?? 'CTE') === 'CTE') {
      const escrituravel = over.escrituravel ?? false;
      await db.insert(schema.documentosFiscaisCteEscrituracao).values({
        documentoFiscalId: id,
        clienteId,
        escrituravel,
        motivoNaoEscrituravel: escrituravel
          ? null
          : (over.motivo ?? MOTIVO_CTE_EXCLUIVEL),
        tomadorCnpjCpf: '11222333000181',
        tomadorPapel: 'TERCEIRO',
        tpCte: '0',
        tpServ: '0',
        modal: '01',
        cfopXml: '5353',
        cfop: '1353',
        valorTotalServico: '60.90',
        valorReceber: '60.90',
      } as never);
    }
    await db.insert(schema.eventosFiscais).values({
      documentoFiscalId: id,
      tipoEvento: 'CCE',
      codigoEvento: '110111',
      sequenciaEvento: 1,
    } as never);
    return { id, xmlKey };
  }

  const existe = async (id: string) =>
    (
      await db
        .select({ id: schema.documentosFiscais.id })
        .from(schema.documentosFiscais)
        .where(eq(schema.documentosFiscais.id, id))
    ).length > 0;

  it('exclui CT-e em que a empresa não é tomadora nem prestadora, com dependentes, XML e auditoria', async () => {
    const { id, xmlKey } = await criarCte();
    const { service, deleteMany } = servico();
    const resultado = await service.excluir({
      documentoId: id,
      actorUserId: ator,
      requestId: 'req-1',
    });
    expect(resultado).toEqual({
      documento_id: id,
      tipo_documento: 'CTE',
      objetos_nao_removidos: 0,
    });
    expect(await existe(id)).toBe(false);
    const cte = await db
      .select()
      .from(schema.documentosFiscaisCteEscrituracao)
      .where(eq(schema.documentosFiscaisCteEscrituracao.documentoFiscalId, id));
    expect(cte).toHaveLength(0);
    const eventos = await db
      .select()
      .from(schema.eventosFiscais)
      .where(eq(schema.eventosFiscais.documentoFiscalId, id));
    expect(eventos).toHaveLength(0);
    expect(deleteMany).toHaveBeenCalledWith([xmlKey, `fiscal/teste/${id}.pdf`]);
    const [auditoria] = await db
      .select()
      .from(schema.eventosAuditoria)
      .where(
        and(
          eq(schema.eventosAuditoria.entidadeId, clienteId),
          eq(schema.eventosAuditoria.acao, 'DOCUMENTO_FISCAL_EXCLUIDO'),
        ),
      );
    expect(auditoria.dados).toMatchObject({
      documentoId: id,
      tipoDocumento: 'CTE',
      origem: 'DISTRIBUICAO_SEFAZ',
    });
    expect(JSON.stringify(auditoria.dados)).not.toMatch(/\d{44}/);
  });

  it('preserva o documento e o storage quando a auditoria falha', async () => {
    const { id } = await criarCte();
    const { service, deleteMany } = servico();
    await expect(
      service.excluir({
        documentoId: id,
        actorUserId: randomUUID(),
        requestId: 'req-ator-inexistente',
      }),
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    expect(await existe(id)).toBe(true);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ['NF-e não escriturável', { tipoDocumento: 'NFE' }],
    [
      'CT-e escriturável',
      { escrituravel: true, escrituracaoStatus: 'ESCRITURADO' },
    ],
    ['CT-e não escriturável por outro motivo', { motivo: 'CTE_CANCELADO' }],
  ])('recusa %s e não toca no storage', async (_nome, over) => {
    const { id } = await criarCte(over);
    const { service, deleteMany } = servico();
    await expect(
      service.excluir({ documentoId: id, actorUserId: ator, requestId: 'r' }),
    ).rejects.toThrow(UnprocessableEntityException);
    expect(await existe(id)).toBe(true);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('recusa quando a competência tem fechamento fechado', async () => {
    const { id } = await criarCte({
      dataEmissao: new Date('2026-08-10T12:00:00'),
    });
    await db.insert(schema.fiscalFechamentos).values({
      clienteId,
      obrigacao: 'EFD_ICMS_IPI',
      competencia: '2026-08-01',
      estado: 'FECHADO',
      corrente: true,
      fechadoEm: new Date(),
      motorVersao: 'teste',
      hashEntradas: 'a'.repeat(64),
    } as never);
    const { service, deleteMany } = servico();
    await expect(
      service.excluir({ documentoId: id, actorUserId: ator, requestId: 'r' }),
    ).rejects.toThrow(ConflictException);
    expect(await existe(id)).toBe(true);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('recusa quando outra obrigação da competência está fechada', async () => {
    const { id } = await criarCte({
      dataEmissao: new Date('2026-07-10T12:00:00'),
    });
    await db.insert(schema.fiscalFechamentos).values({
      clienteId,
      obrigacao: 'EFD_CONTRIBUICOES',
      competencia: '2026-07-01',
      estado: 'FECHADO',
      corrente: true,
      fechadoEm: new Date(),
      motorVersao: 'teste',
      hashEntradas: 'b'.repeat(64),
    } as never);
    const { service } = servico();
    await expect(
      service.excluir({ documentoId: id, actorUserId: ator, requestId: 'r' }),
    ).rejects.toThrow('EFD_CONTRIBUICOES');
    expect(await existe(id)).toBe(true);
  });
  it('a listagem de documentos marca exclusao_permitida só no CT-e elegível', async () => {
    const elegivel = await criarCte();
    const outroMotivo = await criarCte({ motivo: 'CTE_CANCELADO' });
    const nfe = await criarCte({ tipoDocumento: 'NFE' });
    const distribuicao = new DistribuicaoDfeService(
      { db } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const lista = await distribuicao.listDocumentosFiscais({
      clienteId,
      pagination: { page: 1, limit: 100, offset: 0 },
    } as never);
    const flag = (id: string) =>
      lista.data.find((d) => d.id === id)?.exclusao_permitida;
    expect(flag(elegivel.id)).toBe(true);
    expect(flag(outroMotivo.id)).toBe(false);
    expect(flag(nfe.id)).toBe(false);
  });

  it('documento inexistente é 404', async () => {
    const { service } = servico();
    await expect(
      service.excluir({
        documentoId: randomUUID(),
        actorUserId: ator,
        requestId: 'r',
      }),
    ).rejects.toThrow('não encontrado');
  });
});

describe('documentoPodeSerExcluido', () => {
  const base = {
    tipoDocumento: 'CTE',
    escrituracaoStatus: 'NAO_ESCRITURAVEL',
    cteEscrituravel: false,
    cteMotivoNaoEscrituravel: MOTIVO_CTE_EXCLUIVEL,
  };
  it('só o CT-e em que a empresa não é tomadora nem prestadora', () => {
    expect(documentoPodeSerExcluido(base)).toBe(true);
    expect(documentoPodeSerExcluido({ ...base, tipoDocumento: 'NFE' })).toBe(
      false,
    );
    expect(
      documentoPodeSerExcluido({ ...base, escrituracaoStatus: 'ESCRITURADO' }),
    ).toBe(false);
    expect(documentoPodeSerExcluido({ ...base, cteEscrituravel: true })).toBe(
      false,
    );
    expect(documentoPodeSerExcluido({ ...base, cteEscrituravel: null })).toBe(
      false,
    );
    expect(
      documentoPodeSerExcluido({ ...base, cteMotivoNaoEscrituravel: 'OUTRO' }),
    ).toBe(false);
  });
});
