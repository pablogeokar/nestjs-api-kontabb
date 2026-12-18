import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { seedSimplesNacional } from '../../database/seeds/simples-nacional.seed';
import { seedSimplesBeneficios } from '../../database/seeds/simples-beneficios.seed';
import { SimplesBeneficiosService } from './simples-beneficios.service';
import { SimplesNacionalService } from './simples-nacional.service';
import { SimplesCalculadorService } from './simples-calculador.service';
import { BENEFICIO_BA_2026 } from './simples-beneficios';

// Nunca usa DATABASE_URL: somente banco descartável local, com nome fixo de teste.
const url = process.env.SIMPLES_BENEFICIOS_TEST_URL;
const suite = url ? describe : describe.skip;
suite('benefícios do Simples com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  let service: SimplesBeneficiosService;
  let baselineDir: string;
  const clienteId = randomUUID();
  const actorId = 'contador-beneficios-test';
  let apuracaoAntigaId: string;
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_beneficios_test'
    )
      throw new Error(
        'Use exclusivamente PostgreSQL local descartável kontabb_beneficios_test.',
      );
    client = postgres(url!, { max: 4 });
    db = drizzle(client, { schema });
    baselineDir = mkdtempSync(join(tmpdir(), 'kontabb-beneficios-migration-'));
    mkdirSync(join(baselineDir, 'meta'));
    const journal = JSON.parse(
      readFileSync(resolve('drizzle/meta/_journal.json'), 'utf8'),
    ) as { entries: Array<{ tag: string }> };
    const anteriores = { ...journal, entries: journal.entries.slice(0, 2) };
    for (const entry of anteriores.entries)
      copyFileSync(
        resolve(`drizzle/${entry.tag}.sql`),
        join(baselineDir, `${entry.tag}.sql`),
      );
    writeFileSync(
      join(baselineDir, 'meta/_journal.json'),
      JSON.stringify(anteriores),
    );
    await migrate(db, { migrationsFolder: baselineDir });
    await seedSimplesNacional(url!);
    await db.insert(schema.user).values({
      id: actorId,
      name: 'Contador Teste',
      email: 'beneficios@test.invalid',
      role: 'COLABORADOR',
    });
    // Aqui só existem as duas primeiras migrations. O insert do schema
    // atual também referencia colunas adicionadas depois dessa versão.
    await client`INSERT INTO clientes (id,cnpj,razao_social,uf,regime_tributario,data_abertura_cnpj)
      VALUES (${clienteId},'12345678000195','Empresa Teste','BA','SIMPLES_NACIONAL','2020-01-01')`;
    const [tabela] = await db
      .select()
      .from(schema.fiscalSimplesTabelas)
      .where(eq(schema.fiscalSimplesTabelas.ativo, true));
    const [antiga] = await db
      .insert(schema.fiscalSimplesApuracoes)
      .values({
        clienteId,
        tabelaId: tabela.id,
        competencia: '2026-09-01',
        rbt12: '10000.00',
        receitaBrutaMes: '1000.00',
        valorTotalDas: '40.00',
        status: 'FECHADO',
        corrente: true,
        memoriaCalculo: { motorVersao: 'simples-nacional@13' },
      })
      .returning();
    apuracaoAntigaId = antiga.id;
    await migrate(db, { migrationsFolder: resolve('drizzle') });
    service = new SimplesBeneficiosService({ db } as never);
  }, 30000);
  afterAll(async () => {
    if (client) await client.end();
    if (baselineDir) rmSync(baselineDir, { recursive: true, force: true });
  });

  it('migra banco existente preservando apuração fechada e semeia a regra idempotentemente', async () => {
    await seedSimplesBeneficios(url!);
    await seedSimplesBeneficios(url!);
    expect(await service.listar()).toHaveLength(1);
    const [antiga] = await db
      .select()
      .from(schema.fiscalSimplesApuracoes)
      .where(eq(schema.fiscalSimplesApuracoes.id, apuracaoAntigaId));
    expect(antiga).toMatchObject({
      status: 'FECHADO',
      valorTotalDas: '40.00',
      memoriaCalculo: { motorVersao: 'simples-nacional@13' },
    });
  });
  it('versiona, audita, rejeita edição obsoleta e preserva parametrização ao repetir seed', async () => {
    const nova = await service.salvar(
      {
        ...BENEFICIO_BA_2026,
        tipo: 'ISENCAO',
        ativo: false,
        versaoAnterior: 1,
      },
      actorId,
    );
    expect(nova.versao).toBe(2);
    await seedSimplesBeneficios(url!);
    expect((await service.listar())[0]).toMatchObject({
      versao: 2,
      ativo: false,
    });
    const antigas = await db
      .select()
      .from(schema.fiscalSimplesBeneficios)
      .where(
        eq(schema.fiscalSimplesBeneficios.codigo, BENEFICIO_BA_2026.codigo),
      );
    expect(antigas).toHaveLength(2);
    expect(antigas.find((row) => row.versao === 1)).toMatchObject({
      ativo: true,
      atual: false,
    });
    expect(
      await db
        .select()
        .from(schema.eventosAuditoria)
        .where(eq(schema.eventosAuditoria.entidadeId, nova.id)),
    ).toHaveLength(1);
    await expect(
      service.salvar(
        { ...BENEFICIO_BA_2026, tipo: 'ISENCAO', versaoAnterior: 1 },
        actorId,
      ),
    ).rejects.toThrow('alterado');
  });
  it('serializa cadastros concorrentes e impede regras sobrepostas', async () => {
    const input = {
      ...BENEFICIO_BA_2026,
      tipo: 'REDUCAO' as const,
      uf: 'SP',
      percentualReducao: '0.5000',
      versaoAnterior: 0,
    };
    const results = await Promise.allSettled(
      ['SP_A', 'SP_B'].map((codigo) =>
        service.salvar({ ...input, codigo }, actorId),
      ),
    );
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(results.filter((item) => item.status === 'rejected')).toHaveLength(
      1,
    );
  });
  it('mantém invariantes no PostgreSQL mesmo sem validação do DTO', async () => {
    await expect(
      db.insert(schema.fiscalSimplesBeneficios).values({
        ...BENEFICIO_BA_2026,
        codigo: 'INVALID_PERCENT',
        percentualReducao: '1.1000',
      }),
    ).rejects.toThrow();
    await expect(
      db
        .insert(schema.fiscalSimplesBeneficios)
        .values({ ...BENEFICIO_BA_2026, codigo: 'INVALID_UF', uf: 'XX' }),
    ).rejects.toThrow();
    await expect(
      db.insert(schema.fiscalSimplesBeneficios).values({
        ...BENEFICIO_BA_2026,
        codigo: 'INVALID_ACTIVITY',
        atividades: ['ANEXO_III'],
      }),
    ).rejects.toThrow();
  });
  it('apura e persiste a isenção, e bloqueia fechar após mudança dos parâmetros', async () => {
    await service.salvar(
      { ...BENEFICIO_BA_2026, tipo: 'ISENCAO', versaoAnterior: 2 },
      actorId,
    );
    await db.insert(schema.fiscalSimplesHistoricosMensais).values({
      clienteId,
      competencia: '2026-09-01',
      receitaBruta: '10000.00',
    });
    const [doc] = await db
      .insert(schema.documentosFiscais)
      .values({
        clienteId,
        chaveAcesso: '29261012345678000195550010000000011000000011',
        nsu: 1,
        tipoDocumento: 'NFE',
        modelo: '55',
        numeroDocumento: '1',
        emitenteCnpjCpf: '12345678000195',
        destinatarioCnpjCpf: '98765432000110',
        dataEmissao: new Date('2026-10-10T12:00:00Z'),
        dataEmissaoFiscal: '2026-10-10',
        valorTotal: '10000.00',
        tipoOperacaoEscriturada: 'SAIDA',
        tpNfXml: '1',
        xmlKey: 'test.xml',
      })
      .returning();
    await db.insert(schema.documentosFiscaisItens).values({
      clienteId,
      documentoFiscalId: doc.id,
      numeroItem: 1,
      codigoProduto: 'P1',
      descricao: 'Mercadoria',
      cfop: '5102',
      cfopXml: '5102',
      tipoOperacaoEscriturada: 'SAIDA',
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '10000.00',
      valorBrutoProduto: '10000.00',
      indTotal: '1',
      csosnIcms: '102',
    });
    const motor = new SimplesNacionalService(
      { db } as never,
      new SimplesCalculadorService(),
      null!,
      null!,
    );
    const apuracao = await motor.apurar({ clienteId, competencia: '2026-10' });
    expect(apuracao).toMatchObject({
      valor_total_das: '264.00',
      receita_bruta_mes: '10000.00',
      rbt12: '10000.00',
      memoria_calculo: { pendencias: [] },
    });
    expect(apuracao.itens[0]).toMatchObject({
      segregacao: 'ICMS_ISENTO',
      tributos_partilhados: { icms: '0.00' },
    });
    await service.salvar(
      {
        ...BENEFICIO_BA_2026,
        tipo: 'ISENCAO',
        ativo: false,
        versaoAnterior: 3,
      },
      actorId,
    );
    await expect(
      motor.fechar({
        clienteId,
        competencia: '2026-10',
        actorUserId: actorId,
        apuracaoId: apuracao.id,
      }),
    ).rejects.toMatchObject({
      response: { code: 'APURACAO_SIMPLES_BENEFICIOS_ALTERADOS' },
    });
    expect(
      (await motor.obterApuracao(clienteId, '2026-10')).valor_total_das,
    ).toBe('264.00');
  });
  it('lê o par nacional no JSON da NFS-e e grava revisão do ICMS com auditoria', async () => {
    const [doc] = await db
      .insert(schema.documentosFiscais)
      .values({
        clienteId,
        chaveAcesso: '1'.repeat(50),
        nsu: 2,
        tipoDocumento: 'NFSE',
        modelo: 'NFSE',
        numeroDocumento: '2',
        emitenteCnpjCpf: '12345678000195',
        destinatarioCnpjCpf: '98765432000110',
        dataEmissao: new Date('2026-10-11T12:00:00Z'),
        dataEmissaoFiscal: '2026-10-11',
        valorTotal: '500.00',
        tipoOperacaoEscriturada: 'SAIDA',
        tpNfXml: '1',
        xmlKey: 'teste-servico.xml',
        nfseDados: {
          codigoTributacaoNacional: '170205',
          codigoNbs: '114110000',
        },
      })
      .returning();
    await db.insert(schema.documentosFiscaisItens).values({
      clienteId,
      documentoFiscalId: doc.id,
      numeroItem: 1,
      codigoProduto: '1702',
      descricao: 'Tradução',
      itemListaServico: '1702',
      cfop: '5933',
      tipoOperacaoEscriturada: 'SAIDA',
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '500.00',
      valorBrutoProduto: '500.00',
      indTotal: '1',
    });
    await db
      .update(schema.documentosFiscaisItens)
      .set({ csosnIcms: '103' })
      .where(eq(schema.documentosFiscaisItens.codigoProduto, 'P1'));
    const motor = new SimplesNacionalService(
      { db } as never,
      new SimplesCalculadorService(),
      {
        abrir: jest.fn().mockRejectedValue(new Error('Validação concluída')),
      } as never,
      null!,
    );
    const input = { clienteId, competencia: '2026-10' };
    const apuracao = await motor.apurar(input);
    const dados = apuracao.memoria_calculo.classificacao as {
      mercadorias: { chave: string }[];
    };
    expect(dados).toMatchObject({
      servicos: [{ nacional: '170205', nbs: '114110000', anexo: 'ANEXO_V' }],
      basesIcms: { revisao: '10000.00' },
    });
    await expect(
      motor.fechar({ ...input, actorUserId: actorId, apuracaoId: apuracao.id }),
    ).rejects.toMatchObject({
      response: { code: 'APURACAO_SIMPLES_COM_PENDENCIAS' },
    });
    const revisao = {
      chave: dados.mercadorias[0].chave,
      tratamento: 'ICMS_ISENTO' as const,
      fundamento: 'Norma específica de teste',
    };
    const revisada = await motor.apurar(
      { ...input, revisoes: [revisao] },
      actorId,
    );
    expect(revisada.memoria_calculo).toMatchObject({
      pendencias: [],
      classificacao: {
        mercadorias: [{ revisao }],
        basesIcms: { isenta: '10000.00', tributada: '0.00' },
      },
    });
    expect(revisada.itens[0]).toMatchObject({
      segregacao: 'ICMS_ISENTO',
      valor_devido: '264.00',
    });
    expect(
      await db
        .select()
        .from(schema.eventosAuditoria)
        .where(eq(schema.eventosAuditoria.entidadeId, revisada.id)),
    ).toMatchObject([
      { atorUserId: actorId, acao: 'SIMPLES_CLASSIFICACAO_REVISADA' },
    ]);
    await expect(
      motor.apurar({ ...input, versaoAnterior: apuracao.versao }),
    ).rejects.toThrow('já foi atualizada');
    // Sem mudança, a validação entrega o rascunho ao serviço de fechamento.
    await expect(
      motor.fechar({ ...input, actorUserId: actorId, apuracaoId: revisada.id }),
    ).rejects.toThrow('Validação concluída');
    await db
      .update(schema.fiscalSimplesHistoricosMensais)
      .set({ folhaSalariosEncargos: '3000.00' })
      .where(eq(schema.fiscalSimplesHistoricosMensais.clienteId, clienteId));
    await expect(
      motor.fechar({ ...input, actorUserId: actorId, apuracaoId: revisada.id }),
    ).rejects.toMatchObject({
      response: { code: 'APURACAO_SIMPLES_BASE_ALTERADA' },
    });
  });
  it('aprende por empresa e serviço, recalcula Fator R e permite substituir ou esquecer a regra', async () => {
    const empresa = randomUUID();
    await client`INSERT INTO clientes (id,cnpj,razao_social,uf,regime_tributario,data_abertura_cnpj)
      VALUES (${empresa},'12345678000276','Empresa Serviços','BA','SIMPLES_NACIONAL','2020-01-01')`;
    await db.insert(schema.fiscalSimplesHistoricosMensais).values({
      clienteId: empresa,
      competencia: '2026-09-01',
      receitaBruta: '10000.00',
      folhaSalariosEncargos: '3000.00',
    });
    for (const [i, data] of [
      '2026-10-10',
      '2026-10-11',
      '2026-11-12',
      '2026-12-13',
    ].entries()) {
      const valor = i < 2 ? '5000.00' : '700.00';
      const [doc] = await db
        .insert(schema.documentosFiscais)
        .values({
          clienteId: empresa,
          chaveAcesso: String(i + 4).repeat(50),
          nsu: i + 1,
          tipoDocumento: 'NFSE',
          modelo: 'NFSE',
          numeroDocumento: String(i + 1),
          emitenteCnpjCpf: '12345678000276',
          destinatarioCnpjCpf: '98765432000110',
          dataEmissao: new Date(data + 'T12:00:00Z'),
          dataEmissaoFiscal: data,
          valorTotal: valor,
          tipoOperacaoEscriturada: 'SAIDA',
          tpNfXml: '1',
          xmlKey: 'grupo-' + i + '.xml',
        })
        .returning();
      await db.insert(schema.documentosFiscaisItens).values({
        clienteId: empresa,
        documentoFiscalId: doc.id,
        numeroItem: 1,
        codigoProduto: '1702',
        descricao: 'Serviço municipal',
        itemListaServico: '1702',
        cfop: '5933',
        tipoOperacaoEscriturada: 'SAIDA',
        unidadeComercial: 'UN',
        quantidadeComercial: '1',
        valorUnitarioComercial: valor,
        valorBrutoProduto: valor,
        indTotal: '1',
      });
    }
    const motor = new SimplesNacionalService(
      { db } as never,
      new SimplesCalculadorService(),
      {
        abrir: jest.fn().mockRejectedValue(new Error('Validação concluída')),
      } as never,
      null!,
    );
    const outubro = { clienteId: empresa, competencia: '2026-10' };
    const novembro = { ...outubro, competencia: '2026-11' };
    const previa = await motor.apurar(outubro);
    const servicos = (memoria: Record<string, unknown>) =>
      (memoria.classificacao as { servicos: { chave: string }[] }).servicos;
    const fundamento = 'Contrato do grupo de serviços';
    const revisoes = servicos(previa.memoria_calculo).map(({ chave }) => ({
      chave,
      tratamento: 'FATOR_R' as const,
      fundamento,
    }));
    expect(revisoes).toHaveLength(2);
    const pedido = {
      ...outubro,
      versaoAnterior: previa.versao,
      revisoes,
      preferenciaServico: { chave: revisoes[0].chave, acao: 'SALVAR' as const },
    };
    await expect(
      motor.apurar({ ...pedido, revisoes: [] }, actorId),
    ).rejects.toThrow('NFS-e revisada');
    const salva = await motor.apurar(pedido, actorId);
    expect(salva).toMatchObject({
      fator_r: '0.3000',
      memoria_calculo: {
        pendencias: [],
        classificacao: {
          servicos: [{ anexo: 'ANEXO_III' }, { anexo: 'ANEXO_III' }],
        },
      },
    });
    expect(
      await motor['carregarRegrasClassificacao'](clienteId, '2026-11-01'),
    ).toEqual({ servicos: new Map(), isencoes: new Map() });
    expect(
      await motor['carregarRegrasClassificacao'](empresa, '2026-10-01'),
    ).toEqual({ servicos: new Map(), isencoes: new Map() });
    // Um recálculo comum não revoga a decisão nem a reaplica no mês de origem.
    const refeita = await motor.apurar(outubro);
    expect(refeita.memoria_calculo.pendencias).toHaveLength(1);
    const herdada = await motor.obterApuracao(empresa, '2026-11');
    expect(herdada).toMatchObject({
      fator_r: '0.1500',
      memoria_calculo: {
        pendencias: [],
        classificacao: {
          servicos: [
            {
              regra: 'FATOR_R',
              anexo: 'ANEXO_V',
              revisao: null,
              regraAprendida: { competenciaOrigem: '2026-10', fundamento },
            },
          ],
        },
      },
    });
    const rascunho = await motor.apurar(novembro);
    await expect(
      motor.fechar({
        ...novembro,
        actorUserId: actorId,
        apuracaoId: rascunho.id,
      }),
    ).rejects.toThrow('Validação concluída');
    const chave = servicos(rascunho.memoria_calculo)[0].chave;
    const ajuste = {
      ...novembro,
      revisoes: [
        {
          chave,
          tratamento: 'ANEXO_III' as const,
          fundamento: 'Decisão para novembro',
        },
      ],
    };
    const avulsa = await motor.apurar(ajuste, actorId);
    expect(avulsa.fator_r).toBeNull();
    const dezembro = () => motor.obterApuracao(empresa, '2026-12');
    expect(await dezembro()).toMatchObject({
      memoria_calculo: { classificacao: { servicos: [{ regra: 'FATOR_R' }] } },
    });
    const atualizada = await motor.apurar(
      {
        ...ajuste,
        versaoAnterior: avulsa.versao,
        preferenciaServico: { chave, acao: 'SALVAR' },
      },
      actorId,
    );
    expect(await dezembro()).toMatchObject({
      memoria_calculo: {
        classificacao: {
          servicos: [
            {
              regra: 'ANEXO_III',
              regraAprendida: { competenciaOrigem: '2026-11' },
            },
          ],
        },
      },
    });
    const periodo = { clienteId: empresa, competencia: '2026-12' };
    const salvoAntesDaRemocao = await motor.apurar(periodo);
    await motor.apurar(
      {
        ...ajuste,
        versaoAnterior: atualizada.versao,
        preferenciaServico: { chave, acao: 'REMOVER' },
      },
      actorId,
    );
    expect((await dezembro()).id).toBe(salvoAntesDaRemocao.id);
    await expect(
      motor.fechar({
        ...periodo,
        actorUserId: actorId,
        apuracaoId: salvoAntesDaRemocao.id,
      }),
    ).rejects.toMatchObject({
      response: { code: 'APURACAO_SIMPLES_BASE_ALTERADA' },
    });
    expect(
      (await motor.apurar(periodo)).memoria_calculo.pendencias,
    ).toHaveLength(1);
  });
  it('memoriza a isenção por empresa e produto, respeita exceções e encerra a regra', async () => {
    const empresa = randomUUID();
    await client`INSERT INTO clientes (id,cnpj,razao_social,uf,regime_tributario,data_abertura_cnpj)
      VALUES (${empresa},'12345678000357','Comércio Teste','PR','SIMPLES_NACIONAL','2020-01-01')`;
    await db.insert(schema.fiscalSimplesHistoricosMensais).values({
      clienteId: empresa,
      competencia: '2026-09-01',
      receitaBruta: '10000.00',
    });
    for (const [i, data] of [
      '2026-10-10',
      '2026-11-11',
      '2026-12-12',
    ].entries()) {
      const valor = i ? '300.00' : '200.00';
      const [doc] = await db
        .insert(schema.documentosFiscais)
        .values({
          clienteId: empresa,
          chaveAcesso: String(3 + i).repeat(44),
          nsu: i + 1,
          tipoDocumento: 'NFE',
          modelo: '55',
          numeroDocumento: String(i + 1),
          emitenteCnpjCpf: '12345678000357',
          destinatarioCnpjCpf: '98765432000110',
          dataEmissao: new Date(data + 'T12:00:00Z'),
          dataEmissaoFiscal: data,
          valorTotal: valor,
          tipoOperacaoEscriturada: 'SAIDA',
          tpNfXml: '1',
          xmlKey: 'icms-' + i + '.xml',
        })
        .returning();
      await db.insert(schema.documentosFiscaisItens).values({
        clienteId: empresa,
        documentoFiscalId: doc.id,
        numeroItem: 1,
        codigoProduto: 'A-1',
        descricao: 'Produto A',
        ncm: '12345678',
        cfop: '5102',
        cfopXml: '5102',
        csosnIcms: '103',
        tipoOperacaoEscriturada: 'SAIDA',
        unidadeComercial: 'UN',
        quantidadeComercial: '1',
        valorUnitarioComercial: valor,
        valorBrutoProduto: valor,
        indTotal: '1',
      });
    }
    const motor = new SimplesNacionalService(
      { db } as never,
      new SimplesCalculadorService(),
      {
        abrir: jest.fn().mockRejectedValue(new Error('Validação concluída')),
      } as never,
      null!,
    );
    const outubro = { clienteId: empresa, competencia: '2026-10' };
    const novembro = { ...outubro, competencia: '2026-11' };
    const mercadoria = (memoria: Record<string, unknown>) =>
      (
        memoria.classificacao as {
          mercadorias: { chave: string; chaveRegra: string }[];
        }
      ).mercadorias[0];
    const previa = await motor.obterApuracao(empresa, '2026-10');
    const { chave, chaveRegra } = mercadoria(previa.memoria_calculo);
    expect(chaveRegra).toMatch(/^[a-f0-9]{64}$/);
    const fundamento = 'Norma estadual específica de teste';
    const pedido = {
      ...outubro,
      versaoAnterior: 0,
      revisoes: [{ chave, tratamento: 'ICMS_ISENTO' as const, fundamento }],
      preferenciaMercadoria: { chave, chaveRegra, acao: 'SALVAR' as const },
    };
    await expect(
      motor.apurar(
        {
          ...pedido,
          preferenciaMercadoria: {
            ...pedido.preferenciaMercadoria,
            chaveRegra: 'b'.repeat(64),
          },
        },
        actorId,
      ),
    ).rejects.toThrow('Confira o produto');
    await expect(
      motor.apurar(
        {
          ...pedido,
          revisoes: [{ chave, tratamento: 'SEM_ISENCAO', fundamento }],
        },
        actorId,
      ),
    ).rejects.toThrow('isenção de ICMS confirmada');
    const salva = await motor.apurar(pedido, actorId);
    expect(salva.memoria_calculo).toMatchObject({
      preferenciaMercadoria: { identidade: chaveRegra, regra: { fundamento } },
    });
    expect(
      await db
        .select()
        .from(schema.eventosAuditoria)
        .where(eq(schema.eventosAuditoria.entidadeId, salva.id)),
    ).toMatchObject([
      {
        atorUserId: actorId,
        dados: { preferenciaMercadoria: pedido.preferenciaMercadoria },
      },
    ]);
    expect(
      (await motor['carregarRegrasClassificacao'](clienteId, '2026-11-01'))
        .isencoes.size,
    ).toBe(0);
    expect(
      (await motor['carregarRegrasClassificacao'](empresa, '2026-10-01'))
        .isencoes.size,
    ).toBe(0);
    await motor.apurar(outubro);
    const herdada = await motor.apurar(novembro);
    expect(herdada).toMatchObject({
      receita_bruta_mes: '300.00',
      valor_total_das: '7.92',
      memoria_calculo: {
        pendencias: [],
        classificacao: {
          basesIcms: { isenta: '300.00', revisao: '0.00', tributada: '0.00' },
          mercadorias: [
            {
              produto: 'A-1',
              chaveRegra,
              tratamento: 'isenta',
              revisao: null,
              regraAprendida: { competenciaOrigem: '2026-10', fundamento },
            },
          ],
        },
      },
      itens: [
        { segregacao: 'ICMS_ISENTO', tributos_partilhados: { icms: '0.00' } },
      ],
    });
    await expect(
      motor.fechar({
        ...novembro,
        actorUserId: actorId,
        apuracaoId: herdada.id,
      }),
    ).rejects.toThrow('Validação concluída');
    const atual = mercadoria(herdada.memoria_calculo);
    expect(atual.chave).not.toBe(chave);
    const ajuste = {
      ...novembro,
      revisoes: [
        {
          chave: atual.chave,
          tratamento: 'SEM_ISENCAO' as const,
          fundamento: 'Exceção deste período',
        },
      ],
    };
    const avulsa = await motor.apurar(ajuste, actorId);
    expect(avulsa.valor_total_das).toBe('12.00');
    const dezembro = () => motor.obterApuracao(empresa, '2026-12');
    expect((await dezembro()).valor_total_das).toBe('7.92');
    await motor.apurar(
      {
        ...ajuste,
        versaoAnterior: avulsa.versao,
        preferenciaMercadoria: {
          chave: atual.chave,
          chaveRegra,
          acao: 'REMOVER',
        },
      },
      actorId,
    );
    expect((await dezembro()).memoria_calculo).toMatchObject({
      classificacao: { basesIcms: { revisao: '300.00', isenta: '0.00' } },
    });
  });
});
