import { ConferenciaSimples } from './simples-conferencia';
import { chaveRegraMercadoria } from './simples-preferencias-mercadoria';

const produto = {
  produto: 'P1',
  ncm: '12345678',
  csosn: '103',
  cst: '',
  beneficio: 'BA01',
};
const contexto = {
  empresa: 'empresa',
  uf: 'BA',
  cfop: '5102',
  anexo: 'ANEXO_I',
  monofasico: false,
  regraEstadual: null as string | null,
};
const regra = {
  competenciaOrigem: '2026-12',
  tratamento: 'ICMS_ISENTO' as const,
  fundamento: 'Norma específica do Simples',
};
const identidade = chaveRegraMercadoria(
  'empresa',
  produto,
  'BA',
  '5102',
  'ANEXO_I',
  false,
  null,
)!;

function conferir(
  dados = produto,
  c = contexto,
  situacao: 'tributada' | 'foraDas' | 'st' | 'isenta' = 'tributada',
) {
  const conf = new ConferenciaSimples(
    c.empresa,
    '2027-01',
    [],
    new Map(),
    new Map([[identidade, regra]]),
  );
  conf.mercadoria(
    dados,
    c.anexo,
    c.monofasico,
    c.uf,
    1234n,
    situacao,
    c.regraEstadual,
    c.cfop,
  );
  return conf.finalizar((r) => r);
}

it('aplica a isenção só à base do novo período', () => {
  expect(conferir()).toMatchObject({
    mercadorias: [
      { tratamento: 'isenta', regraAprendida: regra, revisao: null },
    ],
    basesIcms: { isenta: '12.34', revisao: '0.00' },
    pendencias: [],
  });
});
it.each([
  { produto: 'P2' },
  { ncm: '12345679' },
  { csosn: '203' },
  { cst: '40' },
  { beneficio: '' },
])(
  'não replica entre mercadorias ou códigos fiscais distintos %j',
  (campos) => {
    expect(conferir({ ...produto, ...campos }).basesIcms.revisao).toBe('12.34');
  },
);
it.each([
  { empresa: 'outra' },
  { uf: 'SP' },
  { cfop: '6102' },
  { anexo: 'ANEXO_II' },
  { monofasico: true },
  { regraEstadual: 'BA v2' },
])('exige nova revisão se mudar o contexto %j', (campos) => {
  expect(conferir(produto, { ...contexto, ...campos }).basesIcms.revisao).toBe(
    '12.34',
  );
});
it.each(['st', 'foraDas', 'isenta'] as const)(
  'preserva o tratamento prioritário %s',
  (situacao) => {
    const resultado = conferir(produto, contexto, situacao);
    expect(resultado.mercadorias[0].regraAprendida).toBeUndefined();
    expect(resultado.mercadorias[0].chaveRegra).toBeUndefined();
    expect(resultado.basesIcms[situacao]).toBe('12.34');
  },
);
it.each([{ produto: ' ' }, { ncm: '' }, { ncm: '00000000' }, { ncm: '123' }])(
  'impede a memorização com identificação incompleta %j',
  (campos) => {
    expect(
      conferir({ ...produto, ...campos }).mercadorias[0].chaveRegra,
    ).toBeUndefined();
  },
);
