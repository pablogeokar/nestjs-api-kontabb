import { BadRequestException } from '@nestjs/common';
import {
  bloqueioRevisaoCfop,
  dataEmissaoDaFila,
  dentroDoRecorte,
  validarRecorteRevisaoCfop,
} from './revisao-cfop-elegibilidade';

const base = {
  modelo: '55',
  situacao: 'AUTORIZADA',
  xmlLeituraStatus: 'LIDO',
  cfopRevisaoNecessaria: true,
  motivos: ['DESTINACAO_AMBIGUA'],
};

describe('bloqueioRevisaoCfop', () => {
  it('item pendente de NF-e ou NFC-e autorizada é elegível', () => {
    expect(bloqueioRevisaoCfop(base)).toBeNull();
    expect(bloqueioRevisaoCfop({ ...base, modelo: '65' })).toBeNull();
  });
  it('integridade não conferida e XML indisponível não bloqueiam a correção', () => {
    expect(
      bloqueioRevisaoCfop({ ...base, xmlLeituraStatus: 'XML_INDISPONIVEL' }),
    ).toBeNull();
    expect(bloqueioRevisaoCfop({ ...base, xmlLeituraStatus: null })).toBeNull();
  });
  it.each([
    [{ modelo: '57' }, 'FORA_DO_ESCOPO'],
    [{ cfopRevisaoNecessaria: false }, 'FORA_DO_ESCOPO'],
    [{ situacao: 'CANCELADA' }, 'SITUACAO_IMPEDITIVA'],
    [
      { xmlLeituraStatus: 'IDENTIDADE_DIVERGENTE' },
      'XML_IDENTIDADE_DIVERGENTE',
    ],
    [{ motivos: ['SENTIDO_INDETERMINADO'] }, 'SENTIDO_INDETERMINADO'],
    [
      { motivos: ['REFERENCIA_PENDENTE', 'CFOP_SAIDA_PENDENTE'] },
      'REFERENCIA_PENDENTE',
    ],
    [
      { motivos: ['DECISAO_MANUAL_INCOMPATIVEL'] },
      'DECISAO_MANUAL_INCOMPATIVEL',
    ],
  ])('%o bloqueia com %s', (over, bloqueio) => {
    expect(bloqueioRevisaoCfop({ ...base, ...over })).toBe(bloqueio);
  });
});

describe('recorte da fila', () => {
  const recorte = {
    clienteId: 'c1',
    competencia: '2026-10',
    dataInicio: '2026-10-01',
    dataFim: '2026-10-31',
  };
  it('aceita intervalo real dentro da competência', () => {
    expect(() => validarRecorteRevisaoCfop(recorte)).not.toThrow();
  });
  it.each([
    [{ competencia: '2026-13' }, 'Competência inválida'],
    [{ dataFim: '2026-10-32' }, 'datas de emissão reais'],
    [{ dataInicio: '2026-02-30' }, 'datas de emissão reais'],
    [{ dataInicio: '2026-10-20', dataFim: '2026-10-10' }, 'posterior'],
    [{ dataFim: '2026-11-01' }, 'dentro da competência'],
  ])('recusa %o', (over, mensagem) => {
    expect(() => validarRecorteRevisaoCfop({ ...recorte, ...over })).toThrow(
      BadRequestException,
    );
    expect(() => validarRecorteRevisaoCfop({ ...recorte, ...over })).toThrow(
      mensagem,
    );
  });
  it('usa a data fiscal e, sem ela, o dia UTC do timestamp', () => {
    // 31/10 21:00 em São Paulo é 01/11 00:00 UTC: sem data fiscal, vale o UTC.
    const timestamp = new Date('2026-11-01T00:00:00Z');
    expect(dataEmissaoDaFila('2026-10-31', timestamp)).toBe('2026-10-31');
    expect(dataEmissaoDaFila(null, timestamp)).toBe('2026-11-01');
    expect(dataEmissaoDaFila(null, null)).toBeNull();
  });
  it('limites inclusivos', () => {
    expect(dentroDoRecorte(recorte, '2026-10-01')).toBe(true);
    expect(dentroDoRecorte(recorte, '2026-10-31')).toBe(true);
    expect(dentroDoRecorte(recorte, '2026-11-01')).toBe(false);
    expect(dentroDoRecorte(recorte, null)).toBe(false);
  });
});
