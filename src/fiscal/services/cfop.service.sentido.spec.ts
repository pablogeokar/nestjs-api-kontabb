import { CfopService, marcarSentidoIndeterminado } from './cfop.service';

const CLIENTE = '12.345.678/0001-95';
const OUTRO = '98765432000110';
const TERCEIRO = '11222333000181';

describe('CfopService.analisarSentidoOperacao', () => {
  const service = new CfopService({} as never, {} as never);
  const analisar = (
    emitente: string,
    tpNf: string | null | undefined,
    destinatario?: string,
  ) => service.analisarSentidoOperacao(CLIENTE, emitente, tpNf, destinatario);

  it('emissão própria de saída e de entrada é conclusiva', () => {
    expect(analisar('12345678000195', '1', OUTRO)).toEqual({
      tipo: 'SAIDA',
      indeterminado: false,
    });
    expect(analisar('12345678000195', '0', OUTRO)).toEqual({
      tipo: 'ENTRADA',
      indeterminado: false,
    });
  });

  it('NFC-e anônima emitida pelo declarante, sem destinatário, é conclusiva', () => {
    expect(analisar('12345678000195', '1', undefined)).toEqual({
      tipo: 'SAIDA',
      indeterminado: false,
    });
  });

  it('compra de terceiro e devolução documentada pelo fornecedor são conclusivas', () => {
    expect(analisar(OUTRO, '1', '12345678000195')).toEqual({
      tipo: 'ENTRADA',
      indeterminado: false,
    });
    expect(analisar(OUTRO, '0', '12345678000195')).toEqual({
      tipo: 'SAIDA',
      indeterminado: false,
    });
  });

  it('declarante que não é emitente nem destinatário fica indeterminado, sem presumir entrada como fato', () => {
    expect(analisar(OUTRO, '1', TERCEIRO)).toEqual({
      tipo: 'ENTRADA',
      indeterminado: true,
      motivo: 'CLIENTE_NAO_PARTICIPA',
    });
    expect(analisar(OUTRO, '1', undefined)).toMatchObject({
      indeterminado: true,
      motivo: 'CLIENTE_NAO_PARTICIPA',
    });
  });

  it.each([null, undefined, '', '2', 'X'])(
    'tpNF %p é indeterminado',
    (tpNf) => {
      expect(analisar('12345678000195', tpNf, OUTRO)).toMatchObject({
        indeterminado: true,
        motivo: 'TPNF_INVALIDO',
      });
    },
  );

  it('CNPJ alfanumérico e formatado do declarante é reconhecido', () => {
    const alfa = new CfopService({} as never, {} as never);
    expect(
      alfa.analisarSentidoOperacao(
        '12.ABC.345/01DE-35',
        '12ABC34501DE35',
        '1',
        OUTRO,
      ),
    ).toMatchObject({ tipo: 'SAIDA' });
  });
});

describe('marcarSentidoIndeterminado', () => {
  it('exige revisão e preserva o motivo estruturado mais específico', () => {
    const marcado = marcarSentidoIndeterminado(
      {
        cfop: '1949',
        revisaoNecessaria: false,
        origemResolucao: 'ALGORITMO',
        motivoResolucao: 'convertido',
      },
      'CLIENTE_NAO_PARTICIPA',
    );
    expect(marcado).toMatchObject({
      revisaoNecessaria: true,
      motivosRevisao: ['SENTIDO_INDETERMINADO'],
    });
    expect(marcado.motivoResolucao).toContain('CLIENTE_NAO_PARTICIPA');
    expect(marcado.motivoResolucao).toContain('convertido');
    expect(
      marcarSentidoIndeterminado(
        {
          cfop: '1949',
          revisaoNecessaria: true,
          motivosRevisao: ['CFOP_DESTINO_NAO_CADASTRADO'],
          origemResolucao: 'PENDENTE_CLASSIFICACAO',
        },
        'TPNF_INVALIDO',
      ).motivosRevisao,
    ).toEqual(['SENTIDO_INDETERMINADO', 'CFOP_DESTINO_NAO_CADASTRADO']);
  });
});
