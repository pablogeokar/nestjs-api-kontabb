import { ConferenciaSimples } from './simples-conferencia';
import {
  identidadeServico,
  registrarPreferencia,
} from './simples-preferencias-servico';
import {
  classificarServicoSimples,
  servicoMemorizavel,
} from './simples-servicos';

const dados = {
  codigoTributacaoNacional: '17.02.05',
  codigoNbs: '1.1411.00.00',
  itemListaServico: '17.02',
  cnae: '7490-1/01',
};
const servico = classificarServicoSimples(dados);
const regra = {
  competenciaOrigem: '2026-12',
  tratamento: 'ANEXO_III' as const,
  fundamento: 'Fundamento de teste do grupo',
};
const regras = new Map([[identidadeServico(servico), regra]]);
const nova = () => new ConferenciaSimples('empresa', '2027-01', [], regras);

it('usa os códigos normalizados e preserva o fundamento da regra entre anos', () => {
  const conf = nova();
  expect(
    conf.servico(
      classificarServicoSimples({
        ...dados,
        codigoTributacaoNacional: '170205',
        codigoNbs: '114110000',
        cnae: '7490101',
      }),
      'id',
      '10',
      30000n,
    ),
  ).toBe('ANEXO_III');
  expect(conf.servicos[0]).toMatchObject({
    regraAprendida: regra,
    revisao: null,
  });
  expect(() =>
    registrarPreferencia(
      { chave: conf.servicos[0].chave, acao: 'SALVAR' },
      '2027-01',
      conf.servicos,
    ),
  ).toThrow('NFS-e revisada');
});

it.each([
  { codigoTributacaoNacional: '170204' },
  { codigoNbs: null },
  { cnae: null },
  { itemListaServico: '01.01' },
])(
  'não propaga a regra quando os dados mudam ou entram em conflito %j',
  (mudanca) => {
    const conf = nova();
    conf.servico(
      classificarServicoSimples({ ...dados, ...mudanca }),
      'id',
      '10',
      30000n,
    );
    expect(conf.servicos[0].regraAprendida).toBeUndefined();
  },
);

it.each([
  { itemListaServico: null, cnae: '8591100' },
  { itemListaServico: '9998', cnae: null },
  { ...dados, codigoNbs: '000000000' },
  { ...dados, codigoNbs: '118064000' },
  { ...dados, itemListaServico: '01.01' },
])(
  'não memoriza identificadores insuficientes ou conflitantes %j',
  (entrada) => {
    const resultado = classificarServicoSimples(entrada);
    expect(servicoMemorizavel(resultado)).toBe(false);
    const chave = 'a'.repeat(64);
    expect(() =>
      registrarPreferencia({ chave, acao: 'SALVAR' }, '2027-01', [
        {
          ...resultado,
          chave,
          revisao: {
            chave,
            tratamento: 'ANEXO_III',
            fundamento: 'Exceção da nota',
          },
        },
      ]),
    ).toThrow('NFS-e revisada');
  },
);

it('preserva o serviço municipal identificado pelo item e CNAE', () => {
  const municipal = classificarServicoSimples({
    itemListaServico: '08.02',
    cnae: '8591100',
  });
  expect(servicoMemorizavel(municipal)).toBe(true);
  expect(identidadeServico(municipal)).not.toBe(
    identidadeServico({ ...municipal, item: '0801' }),
  );
});
