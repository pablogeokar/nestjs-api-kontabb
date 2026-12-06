import { cfopProvisorio } from './documento-fiscal-operacao';

describe('cfopProvisorio', () => {
  it.each([
    ['5102', 'ENTRADA', '1949'],
    ['6102', 'ENTRADA', '2949'],
    ['7102', 'ENTRADA', '3949'],
    // CFOP de entrada no XML mantém a abrangência (antes o motor caía em 1949).
    ['2102', 'ENTRADA', '2949'],
    ['3102', 'ENTRADA', '3949'],
    ['1202', 'SAIDA', '5949'],
    ['2202', 'SAIDA', '6949'],
    ['3202', 'SAIDA', '7949'],
    ['6102', 'SAIDA', '6949'],
  ] as const)('%s em %s vira %s', (origem, tipo, esperado) => {
    expect(cfopProvisorio(origem, tipo)).toBe(esperado);
  });
});
