import {
  extractDadosAdiantamentoSalarial,
  isAdiantamento13,
  isAdiantamentoSalarial,
  isSegundaParcela13,
} from '../common/pdf-extraction-rh';

// Texto de `adiantamento.pdf` (unpdf, mergePages: true), na ordem de leitura.
// Folha de Adiantamento — 5 funcionários, CNPJ 13.744.722/0001-00.
const funcionario = (
  cod: string,
  nome: string,
  sal: string,
  livro: string,
  folha: string,
  adm: string,
  cargo: string,
  valor: string,
) =>
  `${cod} ${nome} ${sal} ${livro}${folha} ${adm}Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : ${cargo} Adiantamento Salarial ${valor}406 *************** ____/____/______ ${valor} 0,00 ${valor} Base INSS: 0,00 (Aliq.: 0%) Base FGTS: 0,00 (Valor: 0,00) `;
const texto =
  '00045RITA RAIMUNDA CONCEICAO SILVA - MEEmpresa : End. : Ref.: ( R QUINTINO BOCAIUVA, 65 A ) 01/12/2026 31/12/2026a Dpto : Página : 00001 Código Nome Ref. Sal. Contratual Adicionais Descontos Líquido TODOS Recibo FOLHA DE ADIANTAMENTO 13744722000100CNPJ/CEI: ' +
  funcionario(
    '000025',
    'ALDENORA VITORIA DE CARVALHO',
    '1.682,00',
    '0000',
    '004',
    '02/06/2025',
    'COSTUREIRO (A)',
    '672,80',
  ) +
  funcionario(
    '000027',
    'JONAS SENA SILVA',
    '2.146,00',
    '0000',
    '003',
    '06/11/2026',
    'ESTOFADOR',
    '858,40',
  ) +
  funcionario(
    '000011',
    'MARCELO SANTANA BORGES',
    '2.800,00',
    '0002',
    '028',
    '15/01/2020',
    'ESTOFADOR PRÁTICO',
    '1.120,00',
  ) +
  funcionario(
    '000028',
    'RAIMUNDO GOMES DOS REIS FILHO',
    '1.661,00',
    '0000',
    '006',
    '12/11/2026',
    'AUXILIAR DE MARCENARIA',
    '664,40',
  ) +
  funcionario(
    '000016',
    'ZILDGAR CAMPOS DA SILVA',
    '1.621,00',
    '0002',
    '033',
    '13/09/2021',
    'AUX.ADMINISTRATIVO(A)',
    '648,40',
  ) +
  '********************* ********************* Resumo da folha Total Geral da Folha ( - ) Total de Descontos ( = ) Total Líquido ********************* Informações adicionais Total Funcionários Total INSS Total FGTS Total IRRF 3.964,00 Total Cotas Sal. Família 0,00 3.964,00 5 0 0,00 0,00 0,00';

describe('isAdiantamentoSalarial', () => {
  it('identifica a folha de adiantamento salarial', () => {
    expect(isAdiantamentoSalarial(texto)).toBe(true);
  });

  it('não confunde com adiantamento do 13º, 2ª parcela ou folha mensal', () => {
    expect(isAdiantamentoSalarial('FOLHA DE ADIANTAMENTO DE 13º')).toBe(false);
    expect(isAdiantamento13(texto)).toBe(false);
    expect(isSegundaParcela13(texto)).toBe(false);
    expect(isAdiantamentoSalarial('FOLHA DE PAGAMENTO')).toBe(false);
  });
});

describe('extractDadosAdiantamentoSalarial', () => {
  const result = extractDadosAdiantamentoSalarial(texto);

  it('extrai cabeçalho e totais', () => {
    expect(result).not.toBeNull();
    expect(result!.cnpj).toBe('13.744.722/0001-00');
    expect(result!.razaoSocial).toBe('RITA RAIMUNDA CONCEICAO SILVA - ME');
    expect(result!.competencia).toBe('12/2026');
    expect(result!.totalFuncionarios).toBe(5);
    expect(result!.funcionarios).toHaveLength(5);
    expect(result!.totalBruto).toBe(3964);
    expect(result!.totalDescontos).toBe(0);
    expect(result!.totalLiquido).toBe(3964);
  });

  it('mantém o cargo limpo e a rubrica 406 como provento', () => {
    const [aldenora, , marcelo] = result!.funcionarios;
    expect(aldenora.cargo).toBe('COSTUREIRO (A)');
    expect(aldenora.rubricas).toEqual([
      {
        codigo: '406',
        descricao: 'Adiantamento Salarial',
        referencia: null,
        tipo: 'PROVENTO',
        valor: 672.8,
      },
    ]);
    expect(aldenora.salarioLiquido).toBe(672.8);
    expect(marcelo.cargo).toBe('ESTOFADOR PRÁTICO');
    expect(marcelo.totalProventos).toBe(1120);
  });
});
