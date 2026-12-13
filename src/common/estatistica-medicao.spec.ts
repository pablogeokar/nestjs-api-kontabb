import { percentil, redigirPlano } from './estatistica-medicao';

describe('percentil', () => {
  const valores = [15, 20, 35, 40, 50];

  it('usa nearest-rank', () => {
    expect(percentil(valores, 30)).toBe(20);
    expect(percentil(valores, 40)).toBe(20);
    expect(percentil(valores, 50)).toBe(35);
    expect(percentil(valores, 100)).toBe(50);
  });

  it('não depende da ordem de entrada e não altera a lista', () => {
    const entrada = [50, 15, 40, 20, 35];
    expect(percentil(entrada, 50)).toBe(35);
    expect(entrada).toEqual([50, 15, 40, 20, 35]);
  });

  it('p=0 devolve o mínimo e lista de um item devolve o item', () => {
    expect(percentil(valores, 0)).toBe(15);
    expect(percentil([7], 95)).toBe(7);
  });

  it('p95 de 1..100 é 95', () => {
    const cem = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentil(cem, 95)).toBe(95);
    expect(percentil(cem, 50)).toBe(50);
  });

  it('lança para lista vazia e p fora de 0..100', () => {
    expect(() => percentil([], 50)).toThrow();
    expect(() => percentil(valores, -1)).toThrow();
    expect(() => percentil(valores, 101)).toThrow();
    expect(() => percentil(valores, Number.NaN)).toThrow();
  });
});

describe('redigirPlano', () => {
  it('troca literais entre aspas simples por ?', () => {
    const plano =
      "Index Cond: ((token_hash = 'abc123def') AND (x = 'a''b')) Filter: (y = '')";
    expect(redigirPlano(plano)).toBe(
      "Index Cond: ((token_hash = '?') AND (x = '?')) Filter: (y = '?')",
    );
  });

  it('mantém texto sem literais', () => {
    expect(redigirPlano('Seq Scan on session (cost=0.00..1.00)')).toBe(
      'Seq Scan on session (cost=0.00..1.00)',
    );
  });
});
