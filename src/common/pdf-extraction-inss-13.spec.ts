import { extractDadosFiscais } from './pdf-extraction';

// Texto das guias de INSS do 13º salário (DARF SENDA), na ordem de leitura do PDF.
const guia = (cnpj: string, valor: string, numero: string) =>
  `Documento de Arrecadação de Receitas Federais ${cnpj} RITA RAIMUNDA CONCEICAO SILVA Período de Apuração Data de Vencimento Número do Documento ${numero} Pagar este documento até 18/12/2026 Observações Nº Recibo Declaração: 50000563550080 13º salário Valor Total do Documento ${valor} CNPJ Razão Social 2026 18/12/2026 Código Denominação Principal Multa Juros Total Composição do Documento de Arrecadação 1082 CONTR PREV DESCONTA SEGURADO-EMPREGADO/AVULSO ${valor} ${valor} 21 CP SEGURADOS - EMPREGADOS/AVULSOS - 13 SALÁRIO PA:2026 Vencimento:18/12/2026 Totais ${valor} ${valor} SENDA (Versão:1.8.0) Página: 1 / 1 14/12/2026 12:16:21`;

describe('extractDadosFiscais - INSS do 13º salário', () => {
  it.each([
    ['13.744.722/0001-00', '655,80', '07.16.26348.0738131-8'],
    ['18.103.272/0001-82', '374,65', '07.16.26348.0738073-7'],
    ['07.754.759/0001-09', '1.700,68', '07.16.26348.0738221-7'],
  ])('usa competência 13/2026 (%s)', (cnpj, valor, numero) => {
    const dados = extractDadosFiscais(guia(cnpj, valor, numero));
    expect(dados.tipo).toBe('INSS');
    expect(dados.periodo).toBe('13/2026');
    expect(dados.vencimento).toBe('18/12/2026');
    expect(dados.valor).toBe(valor);
  });

  it('mantém a competência mensal em guia de INSS sem 13º salário', () => {
    const texto =
      'Documento de Arrecadação de Receitas Federais 07.754.759/0001-09 Período de Apuração 11/2026 Pagar este documento até 20/12/2026 1082 CONTR PREV DESCONTA SEGURADO Valor Total do Documento 100,00';
    const dados = extractDadosFiscais(texto);
    expect(dados.periodo).toBe('11/2026');
  });
});
