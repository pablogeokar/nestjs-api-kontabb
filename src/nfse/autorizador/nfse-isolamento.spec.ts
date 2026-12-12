import type { ContextoChamada, CredencialTransporte } from './nfse-autorizador';
import { criarAutorizador } from './nfse-autorizador.factory';
import { DESTINOS_OFICIAIS, resolverDestino } from './nfse-destinos';
import { NfseSefinAdapter } from './nfse-sefin.adapter';
import { NfseSimuladorAdapter, dvModulo11 } from './nfse-simulador.adapter';
import type {
  NfseTransporte,
  RequisicaoHttp,
  RespostaHttp,
} from './nfse-transporte';
import { compactarXml, descompactarXml } from './nfse-payload';
import { montarDpsId } from '../nfse-documentos';

const HOST_PRODUCAO = DESTINOS_OFICIAIS.find(
  (d) => d.ambiente === 'PRODUCAO',
)!.host;

class TransporteEspiao implements NfseTransporte {
  chamadas: RequisicaoHttp[] = [];
  constructor(private readonly resposta: Partial<RespostaHttp> = {}) {}
  enviar(req: RequisicaoHttp): Promise<RespostaHttp> {
    this.chamadas.push(req);
    return Promise.resolve({
      status: 500,
      headers: {},
      corpo: Buffer.from('{}'),
      ...this.resposta,
    });
  }
  get chamadasProducao() {
    return this.chamadas.filter((c) => c.url.host === HOST_PRODUCAO).length;
  }
}

const cred = (
  ambiente: CredencialTransporte['ambiente'],
): CredencialTransporte => ({
  ambiente,
  cnpj: '11222333000181',
  thumbprint: 'ab',
  chavePrivadaPem: 'x',
  certificadoPem: 'y',
});
const ctx = (
  amb: CredencialTransporte['ambiente'],
  extra: Partial<ContextoChamada> = {},
): ContextoChamada => ({
  ambienteComando: amb,
  ambienteDocumento: amb,
  versaoLeiaute: '1.02',
  confirmacaoOperacaoReal: true,
  credencial: cred(amb),
  ...extra,
});
const dpsId = montarDpsId({
  municipioIbge: '2927408',
  cnpj: '11222333000181',
  serie: '1',
  numero: 1,
})!;
const xmlProd = Buffer.from('<DPS><infDPS><tpAmb>1</tpAmb></infDPS></DPS>');

describe('isolamento de ambientes: zero chamadas à produção', () => {
  const original = { ...process.env };
  const destinosOriginais = DESTINOS_OFICIAIS.map((d) => ({ ...d }));
  afterEach(() => {
    process.env = { ...original };
    DESTINOS_OFICIAIS.forEach((d, i) => Object.assign(d, destinosOriginais[i]));
  });
  const liberarContratoParaTeste = () => {
    for (const d of DESTINOS_OFICIAIS as unknown as {
      basePath: string | null;
    }[])
      d.basePath = '/teste';
  };

  it('simulação nunca recebe adaptador nacional', () => {
    delete process.env.NFSE_AMBIENTE;
    expect(criarAutorizador()).toBeInstanceOf(NfseSimuladorAdapter);
    process.env.NFSE_AMBIENTE = 'producao';
    expect(criarAutorizador()).toBeInstanceOf(NfseSimuladorAdapter);
  });

  it('contrato 1.02 pendente bloqueia antes do transporte', async () => {
    process.env.NFSE_AMBIENTE = 'PRODUCAO';
    process.env.NFSE_TRANSMISSAO_ATIVA = 'true';
    const t = new TransporteEspiao();
    const a = new NfseSefinAdapter('PRODUCAO', t);
    await expect(
      a.enviarDps(ctx('PRODUCAO'), xmlProd, dpsId),
    ).rejects.toMatchObject({ codigo: 'NFSE_CONTRATO_PENDENTE' });
    expect(t.chamadas).toHaveLength(0);
  });

  it.each([
    [
      'implantação de homologação com adaptador de produção',
      'HOMOLOGACAO',
      'PRODUCAO',
      ctx('PRODUCAO'),
    ],
    [
      'comando de produção consumido na homologação',
      'HOMOLOGACAO',
      'HOMOLOGACAO',
      ctx('HOMOLOGACAO', { ambienteComando: 'PRODUCAO' }),
    ],
    [
      'credencial de produção em homologação',
      'HOMOLOGACAO',
      'HOMOLOGACAO',
      ctx('HOMOLOGACAO', { credencial: cred('PRODUCAO') }),
    ],
    [
      'documento de homologação em produção',
      'PRODUCAO',
      'PRODUCAO',
      ctx('PRODUCAO', { ambienteDocumento: 'HOMOLOGACAO' }),
    ],
    ['interruptor global desligado', 'PRODUCAO', 'PRODUCAO', ctx('PRODUCAO')],
    [
      'envio real sem confirmação',
      'PRODUCAO',
      'PRODUCAO',
      ctx('PRODUCAO', { confirmacaoOperacaoReal: false }),
    ],
  ] as const)('%s', async (_n, implantacao, adaptador, contexto) => {
    liberarContratoParaTeste();
    process.env.NFSE_AMBIENTE = implantacao;
    if (_n !== 'interruptor global desligado')
      process.env.NFSE_TRANSMISSAO_ATIVA = 'true';
    else delete process.env.NFSE_TRANSMISSAO_ATIVA;
    const t = new TransporteEspiao();
    const a = new NfseSefinAdapter(adaptador, t);
    const dps =
      adaptador === 'PRODUCAO' ? xmlProd : Buffer.from('<tpAmb>2</tpAmb>');
    await expect(a.enviarDps(contexto, dps, dpsId)).rejects.toHaveProperty(
      'codigo',
    );
    expect(t.chamadasProducao).toBe(0);
  });

  it('tpAmb=1 forçado no XML em homologação não chega ao transporte', async () => {
    liberarContratoParaTeste();
    process.env.NFSE_AMBIENTE = 'HOMOLOGACAO';
    const t = new TransporteEspiao();
    const r = await new NfseSefinAdapter('HOMOLOGACAO', t).enviarDps(
      ctx('HOMOLOGACAO'),
      xmlProd,
      dpsId,
    );
    expect(r.tipo).toBe('INCERTO');
    expect(t.chamadas).toHaveLength(0);
  });

  it('caminho manipulado não escapa do host oficial', () => {
    liberarContratoParaTeste();
    process.env.NFSE_AMBIENTE = 'HOMOLOGACAO';
    expect(() =>
      resolverDestino(
        ctx('HOMOLOGACAO'),
        'CONSULTAR_DPS',
        '/../x',
        'HOMOLOGACAO',
      ),
    ).toThrow();
    expect(() =>
      resolverDestino(
        ctx('HOMOLOGACAO'),
        'CONSULTAR_DPS',
        `@${HOST_PRODUCAO}/x`,
        'HOMOLOGACAO',
      ),
    ).toThrow();
    const url = resolverDestino(
      ctx('HOMOLOGACAO'),
      'CONSULTAR_DPS',
      '/dps/x',
      'HOMOLOGACAO',
    );
    expect(url.host).not.toBe(HOST_PRODUCAO);
  });

  it('caminho positivo em produção restrita usa só o host de homologação e tpAmb=2', async () => {
    liberarContratoParaTeste();
    process.env.NFSE_AMBIENTE = 'HOMOLOGACAO';
    const t = new TransporteEspiao({ status: 503 });
    const r = await new NfseSefinAdapter('HOMOLOGACAO', t).enviarDps(
      ctx('HOMOLOGACAO'),
      Buffer.from('<DPS><tpAmb>2</tpAmb></DPS>'),
      dpsId,
    );
    expect(r).toMatchObject({ tipo: 'INCERTO', motivo: 'HTTP_5XX' });
    expect(t.chamadas).toHaveLength(1);
    expect(t.chamadas[0].url.host).toBe('sefin.producaorestrita.nfse.gov.br');
    expect(t.chamadasProducao).toBe(0);
  });
});

describe('classificação das respostas', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.NFSE_AMBIENTE = 'HOMOLOGACAO';
    for (const d of DESTINOS_OFICIAIS as unknown as {
      basePath: string | null;
    }[])
      d.basePath = '/teste';
  });
  afterEach(() => {
    process.env = { ...env };
    for (const d of DESTINOS_OFICIAIS as unknown as {
      basePath: string | null;
    }[])
      d.basePath = null;
  });
  const dps = Buffer.from('<DPS><tpAmb>2</tpAmb></DPS>');
  const enviar = (resp: Partial<RespostaHttp>) =>
    new NfseSefinAdapter('HOMOLOGACAO', new TransporteEspiao(resp)).enviarDps(
      ctx('HOMOLOGACAO'),
      dps,
      dpsId,
    );
  const json = (v: unknown) => Buffer.from(JSON.stringify(v));

  it('429 respeita Retry-After', async () => {
    expect(
      await enviar({ status: 429, headers: { 'retry-after': '7' } }),
    ).toMatchObject({ motivo: 'LIMITE_REQUISICOES', repetirAposMs: 7000 });
  });
  it('rejeição com código oficial e duplicidade como incerto', async () => {
    expect(
      await enviar({
        status: 400,
        corpo: json({ erros: [{ Codigo: 'E0121', Descricao: 'x' }] }),
      }),
    ).toMatchObject({ tipo: 'REJEITADA' });
    expect(
      await enviar({
        status: 400,
        corpo: json({ erros: [{ Codigo: 'E0014', Descricao: 'x' }] }),
      }),
    ).toMatchObject({ tipo: 'INCERTO', motivo: 'DUPLICIDADE' });
    expect(
      await enviar({ status: 400, corpo: Buffer.from('<html>') }),
    ).toMatchObject({ tipo: 'INCERTO' });
  });
  it('201 com NFS-e de outra DPS ou truncada é incerto', async () => {
    const chave = '2'.repeat(50);
    const outra = `<NFSe><infNFSe Id="NFS${chave}"><DPS><infDPS Id="DPS999"><tpAmb>2</tpAmb></infDPS></DPS></infNFSe></NFSe>`;
    expect(
      await enviar({
        status: 201,
        corpo: json({
          chaveAcesso: chave,
          nfseXmlGZipB64: compactarXml(Buffer.from(outra)),
        }),
      }),
    ).toMatchObject({ motivo: 'RESPOSTA_INVALIDA' });
    expect(
      await enviar({
        status: 201,
        corpo: json({ chaveAcesso: chave, nfseXmlGZipB64: 'H4sI' }),
      }),
    ).toMatchObject({ motivo: 'RESPOSTA_INVALIDA' });
    const certa = outra.replace('DPS999', dpsId);
    expect(
      await enviar({
        status: 201,
        corpo: json({
          chaveAcesso: chave,
          nfseXmlGZipB64: compactarXml(Buffer.from(certa)),
        }),
      }),
    ).toMatchObject({ tipo: 'AUTORIZADA', chaveAcesso: chave });
  });
  it('limita a descompressão', () => {
    expect(() =>
      descompactarXml(compactarXml(Buffer.alloc(3_000_000, 65))),
    ).toThrow();
  });
});

describe('simulador', () => {
  it('autoriza com chave 1.02 e recupera após timeout', async () => {
    const s = new NfseSimuladorAdapter(() => 'TIMEOUT_APOS_AUTORIZAR');
    const c = ctx('SIMULACAO');
    const xml = Buffer.from(
      `<DPS xmlns="http://www.sped.fazenda.gov.br/nfse"><infDPS Id="${dpsId}"><tpAmb>2</tpAmb></infDPS></DPS>`,
    );
    expect(await s.enviarDps(c, xml, dpsId)).toMatchObject({
      tipo: 'INCERTO',
      motivo: 'TIMEOUT',
    });
    const consulta = await s.consultarDps(c, dpsId);
    expect(consulta.tipo).toBe('ENCONTRADA');
    if (consulta.tipo === 'ENCONTRADA') {
      expect(consulta.chaveAcesso).toMatch(
        /^[0-9]{23}[0-9]{17}[0-9]{5}[0-9A-Z]{4}[0-9]$/,
      );
      const base = consulta.chaveAcesso.slice(0, 49);
      expect(consulta.chaveAcesso.slice(49)).toBe(dvModulo11(base));
      const nfse = await s.obterNfse(c, consulta.chaveAcesso);
      expect(nfse.tipo === 'OBTIDA' && nfse.nfseXml.toString()).toContain(
        'SEM VALIDADE JURÍDICA',
      );
    }
    expect(await s.enviarDps(c, xml, dpsId)).toMatchObject({
      motivo: 'DUPLICIDADE',
    });
  });
});
