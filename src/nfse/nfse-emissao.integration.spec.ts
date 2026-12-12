/**
 * Integração com PostgreSQL real. Executa somente com NFSE_TEST_DATABASE_URL
 * apontando para um banco local descartável já migrado e NFSE_TEST_ALLOW_TRUNCATE=1
 * (o teste apaga todas as tabelas envolvidas).
 */
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { NfseConfigService } from './nfse-config.service';
import { NfseEmissaoService } from './nfse-emissao.service';
import { NfseRascunhoService } from './nfse-rascunho.service';
import { credencialSimulacao } from './dps/credencial-simulacao';
import {
  montarDadosDps,
  prepararDps,
  type SnapshotEmissao,
} from './dps/dps-preparacao';

const url = process.env.NFSE_TEST_DATABASE_URL;
// O teste executa TRUNCATE: exige banco local e confirmação explícita.
const seguro =
  !!url &&
  /@(localhost|127\.0\.0\.1)[:/]/.test(url) &&
  process.env.NFSE_TEST_ALLOW_TRUNCATE === '1';
const describeDb = seguro ? describe : describe.skip;
const CNPJ = '11222333000181';

describeDb('NFS-e: rascunho, reserva de DPS e idempotência', () => {
  let database: DatabaseService;
  let rascunhos: NfseRascunhoService;
  let emissao: NfseEmissaoService;
  let clienteId: string;
  let outroClienteId: string;
  let servicoId: string;
  let config: NfseConfigService;
  const ator = 'user-nfse-test';

  beforeAll(async () => {
    process.env.NFSE_AMBIENTE = 'SIMULACAO';
    database = new DatabaseService({
      getOrThrow: () => url,
    } as unknown as ConfigService);
    rascunhos = new NfseRascunhoService(database);
    emissao = new NfseEmissaoService(database);
    config = new NfseConfigService(database);
    await database.db.execute(sql`
      TRUNCATE nfse_comando_tentativas, nfse_eventos, nfse_comandos,
        nfse_emissao_historico, nfse_emissoes, nfse_dps_contadores,
        nfse_servicos, nfse_emissor_configuracoes, eventos_auditoria,
        clientes, "user" CASCADE`);
    await database.db.execute(sql`
      INSERT INTO "user" (id, name, email) VALUES (${ator}, 'T', 't@t.com')`);
    const inserir = async (cnpj: string) => {
      const rows = await database.db.execute(sql`
        INSERT INTO clientes (cnpj, razao_social, codigo_municipio_ibge, inscricao_municipal, regime_tributario)
        VALUES (${cnpj}, 'Empresa Teste', '2927408', '12345', 'SIMPLES_NACIONAL') RETURNING id`);
      return (rows as unknown as { id: string }[])[0].id;
    };
    clienteId = await inserir(CNPJ);
    // Perfil fiscal com vigência: a emissão exige regime comprovado na competência.
    await database.db.execute(sql`
      UPDATE clientes_perfis_fiscais SET vigencia_inicio = '2020-01-01'
      WHERE cliente_id = ${clienteId}`);
    outroClienteId = await inserir('45723174000110');
    await config.salvarConfiguracao(
      clienteId,
      {
        ambiente: 'SIMULACAO',
        versao_leiaute: '1.02',
        regime_apuracao_sn: 1,
        serie: '1',
        numero_inicial: 10,
        vigencia_inicio: '2020-01-01',
        fonte: 'Teste',
      },
      ator,
    );
    const servico = await config.criarServico(
      clienteId,
      {
        ambiente: 'SIMULACAO',
        codigo_tributacao_nacional: '010101',
        descricao: 'Serviço',
        aliquota_iss: '2.00',
        vigencia_inicio: '2020-01-01',
        fonte: 'Teste',
      },
      ator,
    );
    servicoId = servico.id;
    await config.atualizarServico(
      clienteId,
      servicoId,
      { homologado: true },
      ator,
    );
  });

  afterAll(async () => {
    await database.onModuleDestroy();
  });

  const rascunhoCompleto = () =>
    rascunhos.criar(
      clienteId,
      {
        competencia: '2026-11-01',
        tomador: { tipo: 'CPF', documento: '52998224725', nome: 'Fulano' },
        servico_id: servicoId,
        descricao: 'Consultoria',
        valor_servico: '1500.00',
      },
      ator,
    );

  it('valida documento do tomador e isola por empresa', async () => {
    await expect(
      rascunhos.criar(
        clienteId,
        { tomador: { tipo: 'CPF', documento: '11111111111', nome: 'X' } },
        ator,
      ),
    ).rejects.toMatchObject({ response: { code: 'NFSE_RASCUNHO_INVALIDO' } });
    const r = await rascunhoCompleto();
    await expect(rascunhos.obter(outroClienteId, r.id)).rejects.toThrow(
      'não encontrada',
    );
  });

  it('controla revisão otimista na edição', async () => {
    const r = await rascunhoCompleto();
    const novo = await rascunhos.atualizar(clienteId, r.id, {
      revisao: r.revisao,
      valor_servico: '1600.00',
    });
    expect(novo.revisao).toBe(2);
    await expect(
      rascunhos.atualizar(clienteId, r.id, { revisao: 1, descricao: 'x' }),
    ).rejects.toMatchObject({
      response: { code: 'NFSE_REVISAO_DESATUALIZADA' },
    });
  });

  it('confirma uma vez, é idempotente e rejeita corpo diferente', async () => {
    const r = await rascunhoCompleto();
    const a = await emissao.confirmar(
      clienteId,
      r.id,
      r.revisao,
      'chave-1',
      ator,
    );
    expect(a.estado).toBe('EM_PROCESSAMENTO');
    expect(a.dpsId).toMatch(/^DPS29274082\d{14}\d{5}\d{15}$/);
    const b = await emissao.confirmar(
      clienteId,
      r.id,
      r.revisao,
      'chave-1',
      ator,
    );
    expect(b).toMatchObject({ comandoId: a.comandoId, repetida: true });
    await expect(
      emissao.confirmar(clienteId, r.id, r.revisao + 1, 'chave-1', ator),
    ).rejects.toMatchObject({
      response: { code: 'NFSE_IDEMPOTENCIA_CONFLITO' },
    });
    await expect(
      emissao.confirmar(clienteId, r.id, r.revisao, 'chave-2', ator),
    ).rejects.toMatchObject({
      response: { code: 'NFSE_EMISSAO_EM_ANDAMENTO' },
    });
    await expect(
      rascunhos.atualizar(clienteId, r.id, { revisao: r.revisao + 1 }),
    ).rejects.toMatchObject({ response: { code: 'NFSE_NAO_EDITAVEL' } });
  });

  it('duas chaves simultâneas geram uma única emissão', async () => {
    const r = await rascunhoCompleto();
    const resultados = await Promise.allSettled([
      emissao.confirmar(clienteId, r.id, r.revisao, 'par-a', ator),
      emissao.confirmar(clienteId, r.id, r.revisao, 'par-b', ator),
    ]);
    expect(resultados.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const linhas = await database.db.execute(sql`
      SELECT count(*)::int AS n FROM nfse_comandos WHERE emissao_id = ${r.id}`);
    expect((linhas as unknown as { n: number }[])[0].n).toBe(1);
  });

  it('nunca repete número de DPS sob concorrência', async () => {
    const lote = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const r = await rascunhoCompleto();
        return emissao.confirmar(
          clienteId,
          r.id,
          r.revisao,
          `lote-${r.id}`,
          ator,
        );
      }),
    );
    const numeros = lote.map((x) => x.numeroDps);
    expect(new Set(numeros).size).toBe(numeros.length);
    expect(Math.min(...numeros)).toBeGreaterThanOrEqual(10);
  });

  it('bloqueia confirmação incompleta sem reservar número', async () => {
    const antes = await database.db.execute(
      sql`SELECT ultimo_numero FROM nfse_dps_contadores WHERE cliente_id = ${clienteId}`,
    );
    const r = await rascunhos.criar(clienteId, { descricao: 'só texto' }, ator);
    await expect(
      emissao.confirmar(clienteId, r.id, r.revisao, 'incompleta', ator),
    ).rejects.toMatchObject({ response: { code: 'NFSE_VALIDACAO' } });
    const depois = await database.db.execute(
      sql`SELECT ultimo_numero FROM nfse_dps_contadores WHERE cliente_id = ${clienteId}`,
    );
    expect(depois).toEqual(antes);
  });

  it('snapshot da confirmação gera DPS 1.02 assinada e válida', async () => {
    const r = await rascunhoCompleto();
    const c = await emissao.confirmar(clienteId, r.id, r.revisao, 'e2e', ator);
    const rows = await database.db.execute(
      sql`SELECT snapshot FROM nfse_emissoes WHERE id = ${r.id}`,
    );
    const snapshot = (rows as unknown as { snapshot: SnapshotEmissao }[])[0]
      .snapshot;
    const dados = montarDadosDps(snapshot, {
      ambiente: 'SIMULACAO',
      dpsId: c.dpsId,
      agora: new Date(),
    });
    const preparado = await prepararDps(dados, credencialSimulacao(CNPJ));
    expect(preparado).toMatchObject({ ok: true, versaoLeiaute: '1.02' });
  }, 60_000);

  it('prestador vem do cadastro: município, IM e regime com proveniência', async () => {
    const r = await rascunhoCompleto();
    await emissao.confirmar(clienteId, r.id, r.revisao, 'cadastro', ator);
    const rows = await database.db.execute(
      sql`SELECT snapshot->'prestador' AS p FROM nfse_emissoes WHERE id = ${r.id}`,
    );
    const p = (rows as unknown as { p: Record<string, unknown> }[])[0].p;
    expect(p).toMatchObject({
      municipioEmissaoIbge: '2927408',
      inscricaoMunicipal: '12345',
      perfilFiscal: 'SIMPLES_ME_EPP',
      perfilOrigem: { regimeCadastro: 'SIMPLES_NACIONAL', optanteMei: false },
    });
  });

  it('bloqueia confirmação quando o cadastro não tem município', async () => {
    await database.db.execute(
      sql`UPDATE clientes SET codigo_municipio_ibge = NULL WHERE id = ${clienteId}`,
    );
    try {
      const r = await rascunhoCompleto();
      await expect(
        emissao.confirmar(clienteId, r.id, r.revisao, 'sem-mun', ator),
      ).rejects.toMatchObject({
        response: {
          code: 'NFSE_VALIDACAO',
          errors: expect.arrayContaining([
            expect.objectContaining({ campo: 'prestador.municipio' }),
          ]) as unknown,
        },
      });
    } finally {
      await database.db.execute(
        sql`UPDATE clientes SET codigo_municipio_ibge = '2927408' WHERE id = ${clienteId}`,
      );
    }
  });

  it('bloqueia competência sem regime comprovado', async () => {
    await database.db.execute(sql`
      UPDATE clientes_perfis_fiscais SET vigencia_inicio = '2026-12-01'
      WHERE cliente_id = ${clienteId}`);
    try {
      const r = await rascunhoCompleto();
      await expect(
        emissao.confirmar(clienteId, r.id, r.revisao, 'baixa', ator),
      ).rejects.toMatchObject({
        response: {
          errors: expect.arrayContaining([
            expect.objectContaining({ campo: 'prestador.regime' }),
          ]) as unknown,
        },
      });
    } finally {
      await database.db.execute(sql`
        UPDATE clientes_perfis_fiscais SET vigencia_inicio = '2020-01-01'
        WHERE cliente_id = ${clienteId}`);
    }
  });
  it('edita serviço, remove a homologação se algo mudou e audita', async () => {
    const criado = await config.criarServico(
      clienteId,
      {
        ambiente: 'SIMULACAO',
        codigo_tributacao_nacional: '010201',
        descricao: 'Programação',
        aliquota_iss: '2.00',
        vigencia_inicio: '2020-01-01',
      },
      ator,
    );
    await config.atualizarServico(
      clienteId,
      criado.id,
      { homologado: true },
      ator,
    );
    const dados = {
      codigo_tributacao_nacional: '010201',
      descricao: 'Programação',
      aliquota_iss: '2',
      vigencia_inicio: '2020-01-01',
    };
    // Mesmo conteúdo ("2" = "2.00"): nada muda e a homologação fica.
    await expect(
      config.editarServico(clienteId, criado.id, dados, ator),
    ).resolves.toMatchObject({ alterado: false, homologacaoRemovida: false });
    await expect(
      config.editarServico(
        clienteId,
        criado.id,
        {
          ...dados,
          codigo_nbs: '115021000',
          ibscbs_cst: '000',
          ibscbs_class_trib: '000001',
        },
        ator,
      ),
    ).resolves.toMatchObject({ alterado: true, homologacaoRemovida: true });
    const [linha] = (await database.db.execute(sql`
      SELECT homologado, codigo_nbs, ibscbs_class_trib FROM nfse_servicos WHERE id = ${criado.id}::uuid`)) as unknown as {
      homologado: boolean;
      codigo_nbs: string;
      ibscbs_class_trib: string;
    }[];
    expect(linha).toEqual({
      homologado: false,
      codigo_nbs: '115021000',
      ibscbs_class_trib: '000001',
    });
    const [auditoria] = (await database.db.execute(sql`
      SELECT dados FROM eventos_auditoria WHERE acao = 'NFSE_SERVICO_EDITADO'
      ORDER BY criado_em DESC LIMIT 1`)) as unknown as {
      dados: { campos: string[] };
    }[];
    expect(auditoria.dados.campos.sort()).toEqual([
      'codigoNbs',
      'ibscbsClassTrib',
      'ibscbsCst',
    ]);
    // Outra empresa não edita o serviço.
    await expect(
      config.editarServico(outroClienteId, criado.id, dados, ator),
    ).rejects.toThrow('Serviço não encontrado');
    // Não pode colidir com outro serviço ativo de mesmo código e vigência.
    await expect(
      config.editarServico(
        clienteId,
        criado.id,
        { ...dados, codigo_tributacao_nacional: '010101' },
        ator,
      ),
    ).rejects.toMatchObject({ response: { code: 'NFSE_SERVICO_DUPLICADO' } });
  });
});
