/**
 * Integração do worker com PostgreSQL real, simulador e storage em memória.
 * Executa somente com NFSE_TEST_DATABASE_URL local e NFSE_TEST_ALLOW_TRUNCATE=1.
 */
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { NfseConfigService } from './nfse-config.service';
import { NfseEmissaoService } from './nfse-emissao.service';
import { NfseRascunhoService } from './nfse-rascunho.service';
import { NfseDocumentoService } from './nfse-documento.service';
import { NfseWorkerService } from './nfse-worker.service';
import {
  NfseSimuladorAdapter,
  type CenarioSimulacao,
} from './autorizador/nfse-simulador.adapter';
import { credencialSimulacao } from './dps/credencial-simulacao';

const url = process.env.NFSE_TEST_DATABASE_URL;
const seguro =
  !!url &&
  /@(localhost|127\.0\.0\.1)[:/]/.test(url) &&
  process.env.NFSE_TEST_ALLOW_TRUNCATE === '1';
const describeDb = seguro ? describe : describe.skip;
const CNPJ = '11222333000181';
jest.setTimeout(120_000);

class StorageMemoria {
  objetos = new Map<string, Buffer>();
  falharPrefixo: string | null = null;
  uploadIfAbsent(k: string, b: Buffer) {
    if (this.falharPrefixo && k.includes(this.falharPrefixo)) {
      return Promise.reject(new Error('R2 indisponível'));
    }
    if (this.objetos.has(k)) return Promise.resolve(false);
    this.objetos.set(k, Buffer.from(b));
    return Promise.resolve(true);
  }
  download(k: string) {
    const v = this.objetos.get(k);
    return v ? Promise.resolve(v) : Promise.reject(new Error('NoSuchKey'));
  }
}

class SimuladorContado extends NfseSimuladorAdapter {
  override enviarDps(...args: Parameters<NfseSimuladorAdapter['enviarDps']>) {
    chamadasEnvio += 1;
    return super.enviarDps(...args);
  }
}
let chamadasEnvio = 0;

const logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describeDb('worker da NFS-e', () => {
  let db: DatabaseService;
  let rascunhos: NfseRascunhoService;
  let emissao: NfseEmissaoService;
  let documentos: NfseDocumentoService;
  let worker: NfseWorkerService;
  let simulador: NfseSimuladorAdapter;
  const storage = new StorageMemoria();
  const cenarios = new Map<string, CenarioSimulacao>();
  let clienteId: string;
  let servicoId: string;
  const ator = 'user-worker-test';

  const criarWorker = () =>
    new NfseWorkerService(
      db,
      storage as never,
      {
        carregar: (_c: string, cnpj: string) => {
          const a1 = credencialSimulacao(cnpj);
          return Promise.resolve({
            a1,
            transporte: {
              ambiente: 'SIMULACAO',
              cnpj,
              thumbprint: a1.thumbprint,
              chavePrivadaPem: a1.chavePrivadaPem,
              certificadoPem: a1.certificadoPem,
            },
          });
        },
      } as never,
      { projetarNfseEmitida: jest.fn() } as never,
      logger as never,
      simulador,
    );

  beforeAll(async () => {
    process.env.NFSE_AMBIENTE = 'SIMULACAO';
    db = new DatabaseService({
      getOrThrow: () => url,
    } as unknown as ConfigService);
    rascunhos = new NfseRascunhoService(db);
    emissao = new NfseEmissaoService(db);
    documentos = new NfseDocumentoService(db, storage as never);
    simulador = new SimuladorContado(
      (dpsId) => cenarios.get(dpsId) ?? 'AUTORIZAR',
    );
    worker = criarWorker();
    await db.db.execute(sql`
      TRUNCATE nfse_comando_tentativas, nfse_eventos, nfse_comandos,
        nfse_emissao_historico, nfse_emissoes, nfse_dps_contadores,
        nfse_servicos, nfse_emissor_configuracoes, eventos_auditoria,
        clientes, "user" CASCADE`);
    await db.db.execute(
      sql`INSERT INTO "user" (id, name, email) VALUES (${ator}, 'T', 'w@t.com')`,
    );
    const rows = await db.db.execute(sql`
      INSERT INTO clientes (cnpj, razao_social, codigo_municipio_ibge, inscricao_municipal, regime_tributario, modulos_habilitados)
      VALUES (${CNPJ}, 'Empresa', '2927408', '12345', 'SIMPLES_NACIONAL', '["EMISSAO_NFSE"]'::jsonb) RETURNING id`);
    clienteId = (rows as unknown as { id: string }[])[0].id;
    await db.db.execute(
      sql`UPDATE clientes_perfis_fiscais SET vigencia_inicio = '2020-01-01' WHERE cliente_id = ${clienteId}`,
    );
    const config = new NfseConfigService(db);
    await config.salvarConfiguracao(
      clienteId,
      {
        ambiente: 'SIMULACAO',
        versao_leiaute: '1.02',
        regime_apuracao_sn: 1,
        serie: '1',
        vigencia_inicio: '2020-01-01',
        fonte: 'Teste',
        cancelamento_direto: true,
      },
      ator,
    );
    servicoId = (
      await config.criarServico(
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
      )
    ).id;
    await config.atualizarServico(
      clienteId,
      servicoId,
      { homologado: true },
      ator,
    );
  });

  afterAll(async () => {
    await db.onModuleDestroy();
  });

  const confirmar = async (chave: string) => {
    const r = await rascunhos.criar(
      clienteId,
      {
        competencia: '2026-11-01',
        tomador: { tipo: 'CNPJ', documento: '45723174000110', nome: 'Cliente' },
        servico_id: servicoId,
        descricao: 'Consultoria',
        valor_servico: '1000.00',
      },
      ator,
    );
    return emissao.confirmar(clienteId, r.id, r.revisao, chave, ator);
  };
  const estado = async (id: string) => {
    const r = await db.db.execute(sql`
      SELECT e.estado, e.chave_acesso, e.nfse_xml_hash, c.estado AS cmd
      FROM nfse_emissoes e LEFT JOIN nfse_comandos c ON c.emissao_id = e.id AND c.tipo = 'EMISSAO'
      WHERE e.id = ${id}`);
    return (
      r as unknown as {
        estado: string;
        chave_acesso: string | null;
        nfse_xml_hash: string | null;
        cmd: string;
      }[]
    )[0];
  };
  const liberarAgora = () =>
    db.db.execute(
      sql`UPDATE nfse_comandos SET proxima_tentativa_em = now() - interval '1 second', lease_ate = CASE WHEN estado = 'EM_EXECUCAO' THEN now() - interval '1 second' ELSE lease_ate END`,
    );

  it('autoriza, guarda XML com hash e serve DANFSe', async () => {
    const c = await confirmar('w-autoriza');
    const r = await worker.processar({ comandoIds: [c.comandoId] });
    expect(r).toMatchObject({ processados: 1, concluidos: 1 });
    const e = await estado(c.id);
    expect(e).toMatchObject({ estado: 'AUTORIZADA', cmd: 'CONCLUIDO' });
    const xml = await documentos.xmlNfse(clienteId, c.id);
    expect(xml.dados.toString()).toContain(c.dpsId);
    const pdf = await documentos.danfse(clienteId, c.id);
    expect(pdf.dados.subarray(0, 4).toString()).toBe('%PDF');
    const det = await documentos.detalhe(clienteId, c.id);
    expect(det.acoes).toMatchObject({
      cancelar: true,
      baixarXml: true,
      editar: false,
    });
  });

  it('timeout após autorizar: consulta pelo Id e não emite duas vezes', async () => {
    const c = await confirmar('w-timeout');
    cenarios.set(c.dpsId, 'TIMEOUT_APOS_AUTORIZAR');
    await worker.processar({ comandoIds: [c.comandoId] });
    expect(await estado(c.id)).toMatchObject({
      estado: 'EM_CONSULTA',
      cmd: 'INCERTO',
    });
    const antes = chamadasEnvio;
    await liberarAgora();
    await worker.processar({ comandoIds: [c.comandoId] });
    expect(await estado(c.id)).toMatchObject({
      estado: 'AUTORIZADA',
      cmd: 'CONCLUIDO',
    });
    expect(chamadasEnvio).toBe(antes);
  });

  it('falha do storage após autorizar é recuperada pela mesma operação', async () => {
    const c = await confirmar('w-storage');
    storage.falharPrefixo = '/nfse-';
    const r1 = await worker.processar({ comandoIds: [c.comandoId] });
    expect(r1.falhas).toBe(1);
    expect((await estado(c.id)).estado).toBe('EM_PROCESSAMENTO');
    storage.falharPrefixo = null;
    const antes = chamadasEnvio;
    await liberarAgora();
    await worker.processar({ comandoIds: [c.comandoId] });
    expect(await estado(c.id)).toMatchObject({ estado: 'AUTORIZADA' });
    expect(chamadasEnvio).toBe(antes);
  });

  it('rejeição oficial permite novo rascunho derivado', async () => {
    const c = await confirmar('w-rejeita');
    cenarios.set(c.dpsId, 'REJEITAR');
    await worker.processar({ comandoIds: [c.comandoId] });
    expect(await estado(c.id)).toMatchObject({
      estado: 'REJEITADA',
      cmd: 'FALHOU',
    });
    const novo = await documentos.novoRascunho(clienteId, c.id, ator);
    const det = await documentos.detalhe(clienteId, novo.id);
    expect(det.estado).toBe('RASCUNHO');
  });

  it('dois workers simultâneos processam o comando uma vez', async () => {
    const c = await confirmar('w-concorrente');
    const outro = criarWorker();
    const [a, b] = await Promise.all([
      worker.processar({ comandoIds: [c.comandoId] }),
      outro.processar({ comandoIds: [c.comandoId] }),
    ]);
    expect(a.processados + b.processados).toBe(1);
    expect((await estado(c.id)).estado).toBe('AUTORIZADA');
  });

  it('revogação antes da tentativa suspende; reativação retoma', async () => {
    const c = await confirmar('w-revoga');
    await db.db.execute(
      sql`UPDATE clientes SET modulos_habilitados = '[]'::jsonb WHERE id = ${clienteId}`,
    );
    await worker.processar({ comandoIds: [c.comandoId] });
    expect(await estado(c.id)).toMatchObject({
      estado: 'EM_PROCESSAMENTO',
      cmd: 'SUSPENSO',
    });
    await db.db.execute(
      sql`UPDATE clientes SET modulos_habilitados = '["EMISSAO_NFSE"]'::jsonb WHERE id = ${clienteId}`,
    );
    await liberarAgora();
    await worker.processar({ comandoIds: [c.comandoId] });
    expect((await estado(c.id)).estado).toBe('AUTORIZADA');
  });

  it('não consome comando de outro ambiente', async () => {
    const c = await confirmar('w-ambiente');
    await db.db.execute(
      sql`UPDATE nfse_comandos SET ambiente = 'PRODUCAO' WHERE id = ${c.comandoId}`,
    );
    const antes = chamadasEnvio;
    const r = await worker.processar({ comandoIds: [c.comandoId] });
    expect(r.processados).toBe(0);
    expect(chamadasEnvio).toBe(antes);
    await db.db.execute(
      sql`UPDATE nfse_comandos SET ambiente = 'SIMULACAO', estado = 'FALHOU' WHERE id = ${c.comandoId}`,
    );
  });

  it('cancelamento aceito e cancelamento rejeitado', async () => {
    const ok = await confirmar('w-cancela');
    await worker.processar({ comandoIds: [ok.comandoId] });
    const pedido = await documentos.solicitarCancelamento(
      clienteId,
      ok.id,
      {
        motivoCodigo: '2',
        motivo: 'Serviço não foi prestado ao tomador',
        chaveIdempotencia: 'cancela-1',
        confirmacaoReal: false,
      },
      ator,
    );
    const repetido = await documentos.solicitarCancelamento(
      clienteId,
      ok.id,
      {
        motivoCodigo: '2',
        motivo: 'Serviço não foi prestado ao tomador',
        chaveIdempotencia: 'cancela-1',
        confirmacaoReal: false,
      },
      ator,
    );
    expect(repetido).toMatchObject({
      comandoId: pedido.comandoId,
      repetida: true,
    });
    await worker.processar({ comandoIds: [pedido.comandoId] });
    expect((await estado(ok.id)).estado).toBe('CANCELADA');
    const det = await documentos.detalhe(clienteId, ok.id);
    expect(det.eventos[0]).toMatchObject({ estado: 'ACEITO', temXml: true });
    const pdf = await documentos.danfse(clienteId, ok.id);
    expect(pdf.dados.length).toBeGreaterThan(1000);

    const rej = await confirmar('w-cancela-rej');
    cenarios.set(rej.dpsId, 'REJEITAR_CANCELAMENTO');
    await worker.processar({ comandoIds: [rej.comandoId] });
    const p2 = await documentos.solicitarCancelamento(
      clienteId,
      rej.id,
      {
        motivoCodigo: '1',
        motivo: 'Erro na emissão do documento',
        chaveIdempotencia: 'cancela-2',
        confirmacaoReal: false,
      },
      ator,
    );
    await worker.processar({ comandoIds: [p2.comandoId] });
    expect((await estado(rej.id)).estado).toBe('AUTORIZADA');
    const d2 = await documentos.detalhe(clienteId, rej.id);
    expect(d2.eventos[0].estado).toBe('REJEITADO');
  });
});
