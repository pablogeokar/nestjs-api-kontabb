import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { DatabaseService } from './database.service';
import {
  cfops,
  clientes,
  eventosAuditoria,
  financeiroLancamentos,
  financeiroTiposLancamento,
  regrasFiscais,
  user,
} from './schema';
import { FinanceiroLancamentosService } from '../financeiro/services/financeiro-lancamentos.service';
import { CfopService } from '../fiscal/services/cfop.service';
import { RegrasFiscaisService } from '../fiscal/services/regras-fiscais.service';

const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite('auditoria de operações sensíveis no PostgreSQL', () => {
  let database: DatabaseService;
  const actorId = randomUUID();
  const clienteId = randomUUID();
  const tipoId = randomUUID();
  const entidades: string[] = [];
  const cfop = '1556';

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['localhost', '127.0.0.1'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_escrituracao_test'
    ) {
      throw new Error(
        'Use o PostgreSQL local de teste kontabb_escrituracao_test.',
      );
    }
    database = new DatabaseService({ getOrThrow: () => url } as never);
    const { db } = database;
    await db.insert(user).values({
      id: actorId,
      name: 'Equipe de teste',
      email: `${actorId}@teste.local`,
    });
    await db.insert(clientes).values({
      id: clienteId,
      cnpj: String(Date.now()).padStart(14, '0'),
      razaoSocial: 'Cliente da auditoria',
    });
    await db
      .insert(cfops)
      .values({
        codigo: cfop,
        descricao: 'Uso e consumo',
        tipoOperacao: 'ENTRADA',
        abrangencia: 'ESTADUAL',
      })
      .onConflictDoNothing();
    await db.insert(financeiroTiposLancamento).values({
      id: tipoId,
      codigo: `AUD_${tipoId}`,
      nome: 'Cobrança de teste',
    });
  });

  afterAll(async () => {
    if (!database) return;
    const { db } = database;
    try {
      await db
        .delete(eventosAuditoria)
        .where(inArray(eventosAuditoria.entidadeId, entidades));
      await db
        .delete(regrasFiscais)
        .where(inArray(regrasFiscais.id, entidades));
      await db.delete(clientes).where(eq(clientes.id, clienteId));
      await db
        .delete(financeiroTiposLancamento)
        .where(eq(financeiroTiposLancamento.id, tipoId));
      await db.delete(user).where(eq(user.id, actorId));
    } finally {
      await database.onModuleDestroy();
    }
  });

  it('cancela uma cobrança uma vez e desfaz a mutação se a auditoria falhar', async () => {
    const { db } = database;
    const [lancamento] = await db
      .insert(financeiroLancamentos)
      .values({
        clienteId,
        tipoLancamentoId: tipoId,
        competencia: '10/2026',
        descricao: 'Cobrança de teste',
        valor: '50.00',
        dataLancamento: '2026-10-01',
      })
      .returning();
    entidades.push(lancamento.id);
    const service = new FinanceiroLancamentosService(database);

    await expect(
      service.cancelar(lancamento.id, randomUUID()),
    ).rejects.toMatchObject({ cause: { code: '23503' } });
    await expect(
      service.cancelar(lancamento.id, actorId, 'Cobrança duplicada'),
    ).resolves.toMatchObject({ status: 'CANCELADO' });
    await expect(service.cancelar(lancamento.id, actorId)).rejects.toThrow(
      'Apenas lançamentos pendentes',
    );
    const eventos = await db
      .select()
      .from(eventosAuditoria)
      .where(eq(eventosAuditoria.entidadeId, lancamento.id));
    expect(eventos).toHaveLength(1);
    expect(eventos[0]).toMatchObject({
      atorUserId: actorId,
      acao: 'FINANCEIRO_LANCAMENTO_CANCELADO',
      dados: { clienteId, motivo: 'Cobrança duplicada', valor: '50.00' },
    });
  });

  it('guarda versões da regra e preserva a identidade do ator após a exclusão da conta', async () => {
    const { db } = database;
    const atorRegra = randomUUID();
    await db.insert(user).values({
      id: atorRegra,
      name: 'Autor da regra',
      email: `${atorRegra}@teste.local`,
    });
    const service = new RegrasFiscaisService(
      database,
      {} as never,
      new CfopService(database, {} as never),
      {} as never,
    );
    const autoria = {
      tipo: 'USUARIO',
      usuarioId: atorRegra,
      usuarioRepresentadoId: actorId,
    } as const;
    try {
      const regra = await service.criar(
        { clienteId, nomeRegra: 'Regra de teste', cfopDestino: cfop },
        autoria,
      );
      entidades.push(regra.id);
      const input = { id: regra.id, clienteId, autoria };
      await service.atualizar({ ...input, patch: { cfopDestino: cfop } });
      await service.atualizar({
        ...input,
        patch: { prioridade: 20 },
        motivo: 'Alteração de prioridade',
      });
      await service.remover(input);
      await db.delete(user).where(eq(user.id, atorRegra));

      const eventos = await db
        .select()
        .from(eventosAuditoria)
        .where(eq(eventosAuditoria.entidadeId, regra.id));
      expect(eventos).toHaveLength(3);
      expect(
        eventos.every(
          (evento) =>
            evento.atorUserId === null &&
            evento.dados.atorUserIdOriginal === atorRegra,
        ),
      ).toBe(true);
      expect(
        eventos.find((evento) => evento.acao === 'REGRA_FISCAL_ATUALIZADA'),
      ).toMatchObject({
        dados: {
          usuarioRepresentadoId: actorId,
          motivo: 'Alteração de prioridade',
          antes: { prioridade: 100 },
          depois: { prioridade: 20 },
        },
      });
    } finally {
      await db.delete(user).where(eq(user.id, atorRegra));
    }
  });
});
