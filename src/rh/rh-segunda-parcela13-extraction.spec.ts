import {
  extractDadosSegundaParcela13,
  isAdiantamento13,
  isSegundaParcela13,
} from '../common/pdf-extraction-rh';

// Texto extraído verbatim de `MILENA.pdf` (unpdf, mergePages: true).
// Folha de Décimo Terceiro 2ª Parcela — 2 funcionários, CNPJ 35.316.109/0001-17.
const textoMilena = `00051MILENA VEIGA & CIA LTDAEmpresa : End. : Ref.: ( AV GETULIO VARGAS, 2525 SALA 305 EDIF PREMIER FEIRA ) 01/12/2026 31/12/2026a Dpto : Página : 00001 Código Nome Ref. Sal. Contratual Adicionais Descontos Líquido TODOS Recibo FOLHA DE DÉCIMO TERCEIRO 2ª PARCELA 35.316.109/0001-17CNPJ/CEI: 000003 CLEIDE TRAJANO DA SILVA CASTIGLIONI 1.726,76 0010000 23/03/2024Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : AUX. DE DENTISTA 2a. Parcela Décimo Terceiro Salário 1.726,76012,00005 Insalubridade 20% 324,20012 1a. Parcela de Décimo Terceiro 1.187,58608 INSS 13o. Salário 160,26899 *************** ____/____/______ 2.050,96 1.347,84 703,12 Base INSS: 2.050,96 (Aliq.: 7,8139%) Base FGTS: 863,38 (Valor: 69,07) Base IRRF 13º: 1.890,70 000002 JAVAN DA SILVA PAIXÃO 1.899,57 0020001 05/11/2021Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : AUX. DE DENTISTA 2a. Parcela Décimo Terceiro Salário 1.899,57012,00005 Insalubridade 20% 324,20012 1a. Parcela de Décimo Terceiro 1.273,99608 INSS 13o. Salário 175,81899 *************** ____/____/______ 2.223,77 1.449,80 773,97 Base INSS: 2.223,77 (Aliq.: 7,9059%) Base FGTS: 949,78 (Valor: 75,98) Base IRRF 13º: 2.047,96 ********************* ********************* Resumo da folha Total Geral da Folha ( - ) Total de Descontos ( = ) Total Líquido ********************* Informações adicionais Total Funcionários Total INSS Total FGTS Total IRRF 4.274,73 Total Cotas Sal. Família 2.797,64 1.477,09 2 0 336,07 145,05 0,00`;

// Texto extraído verbatim de `padaria.pdf` (unpdf, mergePages: true).
// Folha de Décimo Terceiro 2ª Parcela multi-página — 13 funcionários, CNPJ 07.754.759/0001-09.
const textoPadaria = `00003PADARIA RIO DE CONTAS LTDAEmpresa : End. : Ref.: ( RUA RIO DE CONTAS Nº, 436 ) 01/12/2026 31/12/2026a Dpto : Página : 00001 Código Nome Ref. Sal. Contratual Adicionais Descontos Líquido TODOS Recibo FOLHA DE DÉCIMO TERCEIRO 2ª PARCELA 07754759000109CNPJ/CEI: 000024 ANTONIO CARLOS BARBOSA NASCIMENTO 2.211,00 0270001 01/11/2020Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : FORNEIRO Benefício de 24/11/2026 até 08/01/2027 (220:00) 2a. Parcela Décimo Terceiro Salário 2.026,75011,00005 Adic.Tempo de Serviço 44,22033 1a. Parcela de Décimo Terceiro 1.127,61608 INSS 13o. Salário 162,06899 *************** ____/____/______ 2.070,97 1.289,67 781,30 Base INSS: 2.070,97 (Aliq.: 7,8253%) Base FGTS: 943,36 (Valor: 75,46) Base IRRF 13º: 1.908,91 000039 ANTONIO PEREIRA DA SILVA NETO 2.211,00 0420001 20/08/2025Admissão : Folha. :Livro: Dep IR : Dep SF :1 1 Função : FORNEIRO Férias de 03/11/2026 até 02/12/2026 Dia(s) 2 (014:40) 2a. Parcela Décimo Terceiro Salário 2.211,00012,00005 1a. Parcela de Décimo Terceiro 1.105,50608 INSS 13o. Salário 174,67899 *************** ____/____/______ 2.211,00 1.280,17 930,83 Base INSS: 2.211,00 (Aliq.: 7,9%) Base FGTS: 1.105,50 (Valor: 88,44) Base IRRF 13º: 2.036,33 000042 CARLA SANTOS DE JESUS 1.662,00 0450001 07/03/2026Admissão : Folha. :Livro: Dep IR : Dep SF :1 1 Função : BALCONISTA 2a. Parcela Décimo Terceiro Salário 1.385,00010,00005 1a. Parcela de Décimo Terceiro 554,00608 INSS 13o. Salário 103,87899 *************** ____/____/______ 1.385,00 657,87 727,13 Base INSS: 1.385,00 (Aliq.: 7,5%) Base FGTS: 831,00 (Valor: 66,48) Base IRRF 13º: 1.281,13 000003 EDUARDO DE OLIVEIRA BISPO 2.279,00 0040001 01/08/2006Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : PADEIRO 2a. Parcela Décimo Terceiro Salário 2.279,00012,00005 Adic.Tempo de Serviço 113,95033 1a. Parcela de Décimo Terceiro 1.196,47608 INSS 13o. Salário 191,04899 *************** ____/____/______ 2.392,95 1.387,51 1.005,44 Base INSS: 2.392,95 (Aliq.: 7,9834%) Base FGTS: 1.196,48 (Valor: 95,71) Base IRRF 13º: 2.201,91 00003PADARIA RIO DE CONTAS LTDAEmpresa : End. : Ref.: ( RUA RIO DE CONTAS Nº, 436 ) 01/12/2026 31/12/2026a Dpto : Página : 00002 Código Nome Ref. Sal. Contratual Adicionais Descontos Líquido TODOS Recibo FOLHA DE DÉCIMO TERCEIRO 2ª PARCELA 07754759000109CNPJ/CEI: 000043 ISAILTON RODRIGUES PORTUGAL 2.211,00 0460001 22/09/2026Admissão : Folha. :Livro: Dep IR : Dep SF :1 1 Função : MASSEIRO 2a. Parcela Décimo Terceiro Salário 552,75003,00005 1a. Parcela de Décimo Terceiro 92,13608 INSS 13o. Salário 41,45899 *************** ____/____/______ 552,75 133,58 419,17 Base INSS: 552,75 (Aliq.: 7,5%) Base FGTS: 460,62 (Valor: 36,84) Base IRRF 13º: 511,30 000044 ISLANNE DE LEMOS BANDEIRA 1.662,00 0470001 19/10/2026Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : BALCONISTA 2a. Parcela Décimo Terceiro Salário 277,00002,00005 1a. Parcela de Décimo Terceiro 69,25608 INSS 13o. Salário 20,77899 *************** ____/____/______ 277,00 90,02 186,98 Base INSS: 277,00 (Aliq.: 7,5%) Base FGTS: 207,75 (Valor: 16,62) Base IRRF 13º: 256,23 000028 LUIZ ANTONIO FERREIRA PORTO 2.211,00 0310001 04/04/2022Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : FORNEIRO 2a. Parcela Décimo Terceiro Salário 2.211,00012,00005 1a. Parcela de Décimo Terceiro 1.105,50608 INSS 13o. Salário 174,67899 *************** ____/____/______ 2.211,00 1.280,17 930,83 Base INSS: 2.211,00 (Aliq.: 7,9%) Base FGTS: 1.105,50 (Valor: 88,44) Base IRRF 13º: 2.036,33 000032 MANUELE DE OLIVEIRA MARQUES 1.662,00 0350001 04/10/2022Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : CAIXA DE PADARIA 2a. Parcela Décimo Terceiro Salário 1.662,00012,00005 Quebra de Caixa 166,20013 1a. Parcela de Décimo Terceiro 914,10608 INSS 13o. Salário 140,21899 *************** ____/____/______ 1.828,20 1.054,31 773,89 Base INSS: 1.828,20 (Aliq.: 7,6692%) Base FGTS: 914,10 (Valor: 73,12) Base IRRF 13º: 1.687,99 000036 MARIO FELISBERTO NASCIMENTO 2.279,00 0390001 08/03/2024Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : PADEIRO 2a. Parcela Décimo Terceiro Salário 2.279,00012,00005 1a. Parcela de Décimo Terceiro 1.139,50608 INSS 13o. Salário 180,79899 *************** ____/____/______ 2.279,00 1.320,29 958,71 Base INSS: 2.279,00 (Aliq.: 7,9328%) Base FGTS: 1.139,50 (Valor: 91,16) Base IRRF 13º: 2.098,21 00003PADARIA RIO DE CONTAS LTDAEmpresa : End. : Ref.: ( RUA RIO DE CONTAS Nº, 436 ) 01/12/2026 31/12/2026a Dpto : Página : 00003 Código Nome Ref. Sal. Contratual Adicionais Descontos Líquido TODOS Recibo FOLHA DE DÉCIMO TERCEIRO 2ª PARCELA 07754759000109CNPJ/CEI: 000035 MARISA DOS SANTOS SILVA PORTUGAL 1.662,00 0380001 25/01/2024Admissão : Folha. :Livro: Dep IR : Dep SF :1 1 Função : BALCONISTA 2a. Parcela Décimo Terceiro Salário 1.662,00012,00005 1a. Parcela de Décimo Terceiro 831,00608 INSS 13o. Salário 125,26899 *************** ____/____/______ 1.662,00 956,26 705,74 Base INSS: 1.662,00 (Aliq.: 7,5367%) Base FGTS: 831,00 (Valor: 66,48) Base IRRF 13º: 1.536,74 000037 REBECA SANTOS DE FRANÇA 1.662,00 0400001 11/04/2024Admissão : Folha. :Livro: Dep IR : Dep SF :1 1 Função : BALCONISTA 2a. Parcela Décimo Terceiro Salário 1.662,00012,00005 1a. Parcela de Décimo Terceiro 831,00608 INSS 13o. Salário 125,26899 *************** ____/____/______ 1.662,00 956,26 705,74 Base INSS: 1.662,00 (Aliq.: 7,5367%) Base FGTS: 831,00 (Valor: 66,48) Base IRRF 13º: 1.536,74 000019 ROSANE PEREIRA DE OLIVEIRA 1.739,56 0220001 01/08/2019Admissão : Folha. :Livro: Dep IR : Dep SF :1 0 Função : AJUDANTE DE PRODUCAO Férias de 03/11/2026 até 02/12/2026 Dia(s) 2 (014:40) 2a. Parcela Décimo Terceiro Salário 1.739,56012,00005 Adic.Tempo de Serviço 34,79033 1a. Parcela de Décimo Terceiro 887,17608 INSS 13o. Salário 135,37899 *************** ____/____/______ 1.774,35 1.022,54 751,81 Base INSS: 1.774,35 (Aliq.: 7,6292%) Base FGTS: 887,18 (Valor: 70,97) Base IRRF 13º: 1.638,98 000034 TATIANE BRANDÃO SANTANA 1.662,00 0370001 07/08/2023Admissão : Folha. :Livro: Dep IR : Dep SF :0 0 Função : BALCONISTA 2a. Parcela Décimo Terceiro Salário 1.662,00012,00005 1a. Parcela de Décimo Terceiro 831,00608 INSS 13o. Salário 125,26899 *************** ____/____/______ 1.662,00 956,26 705,74 Base INSS: 1.662,00 (Aliq.: 7,5367%) Base FGTS: 831,00 (Valor: 66,48) Base IRRF 13º: 1.536,74 ********************* ********************* Resumo da folha Total Geral da Folha ( - ) Total de Descontos ( = ) Total Líquido ********************* Informações adicionais Total Funcionários Total INSS Total FGTS Total IRRF 21.968,22 Total Cotas Sal. Família 12.384,91 9.583,31 13 0 1.700,68 902,68 0,00`;

describe('isSegundaParcela13', () => {
  it('identifica a folha de 13º 2ª parcela', () => {
    expect(isSegundaParcela13(textoMilena)).toBe(true);
    expect(isSegundaParcela13(textoPadaria)).toBe(true);
  });

  it('não confunde com adiantamento nem com folha mensal', () => {
    expect(isAdiantamento13(textoMilena)).toBe(false);
    expect(isSegundaParcela13('FOLHA DE ADIANTAMENTO DE 13º')).toBe(false);
    expect(isSegundaParcela13('FOLHA DE PAGAMENTO')).toBe(false);
  });
});

describe('extractDadosSegundaParcela13 - MILENA (2 funcionários)', () => {
  const result = extractDadosSegundaParcela13(textoMilena);

  it('extrai cabeçalho e totais', () => {
    expect(result).not.toBeNull();
    expect(result!.cnpj).toBe('35.316.109/0001-17');
    expect(result!.razaoSocial).toBe('MILENA VEIGA & CIA LTDA');
    expect(result!.competencia).toBe('12/2026');
    expect(result!.periodoInicio).toBe('2026-12-01');
    expect(result!.periodoFim).toBe('2026-12-31');
    expect(result!.totalFuncionarios).toBe(2);
    expect(result!.funcionarios).toHaveLength(2);
    expect(result!.totalBruto).toBe(4274.73);
    expect(result!.totalDescontos).toBe(2797.64);
    expect(result!.totalLiquido).toBe(1477.09);
    expect(result!.totalInss).toBe(336.07);
    expect(result!.totalFgts).toBe(145.05);
    expect(result!.totalIrrf).toBe(0);
  });

  it('extrai rubricas, bases e classifica INSS 13º e 1ª parcela como desconto', () => {
    const cleide = result!.funcionarios[0];
    expect(cleide.codigoFuncionario).toBe('000003');
    expect(cleide.nomeCompleto).toBe('CLEIDE TRAJANO DA SILVA CASTIGLIONI');
    expect(cleide.cargo).toBe('AUX. DE DENTISTA');
    expect(cleide.dataAdmissao).toBe('23/03/2024');
    expect(cleide.totalProventos).toBe(2050.96);
    expect(cleide.totalDescontos).toBe(1347.84);
    expect(cleide.salarioLiquido).toBe(703.12);
    expect(cleide.baseInss).toBe(2050.96);
    expect(cleide.aliquotaInss).toBe(7.8139);
    expect(cleide.baseFgts).toBe(863.38);
    expect(cleide.valorFgts).toBe(69.07);
    expect(cleide.baseIrrf).toBe(1890.7);
    expect(
      cleide.rubricas.map((r) => [r.codigo, r.descricao, r.tipo, r.valor]),
    ).toEqual([
      ['005', '2a. Parcela Décimo Terceiro Salário', 'PROVENTO', 1726.76],
      ['012', 'Insalubridade 20%', 'PROVENTO', 324.2],
      ['608', '1a. Parcela de Décimo Terceiro', 'DESCONTO', 1187.58],
      ['899', 'INSS 13o. Salário', 'DESCONTO', 160.26],
    ]);
  });
});

describe('extractDadosSegundaParcela13 - PADARIA (13 funcionários, 3 páginas)', () => {
  const result = extractDadosSegundaParcela13(textoPadaria);

  it('extrai todos os funcionários e totais', () => {
    expect(result).not.toBeNull();
    expect(result!.cnpj).toBe('07.754.759/0001-09');
    expect(result!.razaoSocial).toBe('PADARIA RIO DE CONTAS LTDA');
    expect(result!.competencia).toBe('12/2026');
    expect(result!.totalFuncionarios).toBe(13);
    expect(result!.funcionarios).toHaveLength(13);
    expect(result!.totalBruto).toBe(21968.22);
    expect(result!.totalDescontos).toBe(12384.91);
    expect(result!.totalLiquido).toBe(9583.31);
    expect(result!.totalInss).toBe(1700.68);
    expect(result!.totalFgts).toBe(902.68);
  });

  it('soma de líquidos e descontos por funcionário bate com o resumo', () => {
    const f = result!.funcionarios;
    const soma = (k: 'salarioLiquido' | 'totalDescontos' | 'totalProventos') =>
      Math.round(f.reduce((a, x) => a + x[k], 0) * 100) / 100;
    expect(soma('salarioLiquido')).toBe(9583.31);
    expect(soma('totalDescontos')).toBe(12384.91);
    expect(soma('totalProventos')).toBe(21968.22);
    for (const x of f) {
      const desc = x.rubricas
        .filter((r) => r.tipo === 'DESCONTO')
        .reduce((a, r) => a + r.valor, 0);
      expect(Math.round(desc * 100) / 100).toBe(x.totalDescontos);
      expect(x.baseIrrf).not.toBeNull();
      expect(x.baseInss).not.toBeNull();
    }
  });

  it('não vaza benefício/férias para o cargo e mantém descrição completa', () => {
    const antonio = result!.funcionarios.find(
      (x) => x.codigoFuncionario === '000024',
    )!;
    expect(antonio.cargo).toBe('FORNEIRO');
    expect(antonio.rubricas.map((r) => r.codigo)).toEqual([
      '005',
      '033',
      '608',
      '899',
    ]);
    expect(antonio.rubricas[0].descricao).toBe(
      '2a. Parcela Décimo Terceiro Salário',
    );
    const rosane = result!.funcionarios.find(
      (x) => x.codigoFuncionario === '000019',
    )!;
    expect(rosane.cargo).toBe('AJUDANTE DE PRODUCAO');
    const manuele = result!.funcionarios.find(
      (x) => x.codigoFuncionario === '000032',
    )!;
    expect(manuele.rubricas.find((r) => r.codigo === '013')?.descricao).toBe(
      'Quebra de Caixa',
    );
  });
});
