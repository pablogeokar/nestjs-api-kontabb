import {
  decidirAptidaoDocumento,
  manifestacaoBloqueiaEscrituracao,
} from './politica-aptidao-documento';

const base = { situacao: 'AUTORIZADA', itensPendentes: 0 };

describe('decidirAptidaoDocumento', () => {
  it('autorizada, sem bloqueio e sem pendência é escriturada', () => {
    expect(
      decidirAptidaoDocumento({ ...base, integridadeStatus: 'OK' }),
    ).toEqual({
      escriturado: true,
      escrituracaoStatus: 'ESCRITURADO',
      motivos: [],
    });
  });

  it.each(['CIENCIA', 'DESCONHECIDA', 'NAO_REALIZADA'])(
    'manifestação %s mantém o bloqueio mesmo com itens resolvidos',
    (manifestacaoStatus) => {
      expect(
        decidirAptidaoDocumento({
          ...base,
          manifestacaoStatus,
          integridadeStatus: 'OK',
        }),
      ).toMatchObject({
        escriturado: false,
        escrituracaoStatus: 'NAO_ESCRITURAVEL',
        motivos: ['MANIFESTACAO_BLOQUEANTE'],
      });
    },
  );

  it.each([undefined, null, 'SEM_MANIFESTACAO', 'CONFIRMADA'])(
    'manifestação %s não bloqueia',
    (manifestacaoStatus) => {
      expect(manifestacaoBloqueiaEscrituracao(manifestacaoStatus)).toBe(false);
    },
  );

  it('situação não autorizada prevalece sobre qualquer outra dimensão', () => {
    expect(
      decidirAptidaoDocumento({
        ...base,
        situacao: 'CANCELADA',
        manifestacaoStatus: 'CONFIRMADA',
        integridadeStatus: 'OK',
      }),
    ).toMatchObject({
      escriturado: false,
      escrituracaoStatus: 'NAO_ESCRITURAVEL',
    });
  });

  it('integridade não conferida e item pendente aparecem com motivos próprios', () => {
    expect(
      decidirAptidaoDocumento({
        ...base,
        integridadeStatus: 'NAO_CONFERIDA',
        itensPendentes: 2,
      }),
    ).toEqual({
      escriturado: true,
      escrituracaoStatus: 'PENDENTE_REVISAO',
      motivos: ['INTEGRIDADE_NAO_CONFERIDA', 'ITEM_PENDENTE'],
    });
  });

  it('canal que não conhece a integridade não a presume', () => {
    expect(decidirAptidaoDocumento(base).escrituracaoStatus).toBe(
      'ESCRITURADO',
    );
  });

  it('é idempotente para o mesmo estado', () => {
    const entrada = {
      ...base,
      manifestacaoStatus: 'CONFIRMADA',
      integridadeStatus: 'OK',
    };
    expect(decidirAptidaoDocumento(entrada)).toEqual(
      decidirAptidaoDocumento(entrada),
    );
  });
});
