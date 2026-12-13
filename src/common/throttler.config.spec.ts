import { buildThrottlerOptions } from './throttler.config';

const opcoes = (valor: unknown) =>
  buildThrottlerOptions({ get: () => valor } as never);

describe('buildThrottlerOptions', () => {
  it('usa 100 por minuto quando a variável está ausente', () => {
    expect(opcoes(undefined)).toEqual([
      { name: 'default', ttl: 60_000, limit: 100 },
    ]);
  });
  it.each([
    [1, 1],
    [100000, 100000],
    [250, 250],
    ['500', 500],
  ])('aceita %p', (entrada, esperado) => {
    expect(opcoes(entrada)).toEqual([
      { name: 'default', ttl: 60_000, limit: esperado },
    ]);
  });
});
