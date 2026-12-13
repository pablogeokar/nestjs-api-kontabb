import { buildTrustedOrigins, isTrustedOrigin } from './trusted-origins';

describe('trusted-origins', () => {
  it('inclui localhost fora de produção e remove duplicatas', () => {
    const origins = buildTrustedOrigins({
      appUrl: 'https://kontabb.com.br',
      isProduction: false,
    });
    expect(origins).toEqual([
      'https://www.kontabb.com.br',
      'https://kontabb.com.br',
      'http://localhost:3000',
    ]);
  });

  it('não inclui localhost em produção e inclui APP_URL', () => {
    const origins = buildTrustedOrigins({
      appUrl: 'https://app.exemplo.com',
      isProduction: true,
    });
    expect(origins).toEqual([
      'https://www.kontabb.com.br',
      'https://kontabb.com.br',
      'https://app.exemplo.com',
    ]);
  });

  it('compara a origem de forma exata', () => {
    const origins = buildTrustedOrigins({
      appUrl: 'https://kontabb.com.br',
      isProduction: true,
    });
    expect(isTrustedOrigin('https://kontabb.com.br', origins)).toBe(true);
    expect(isTrustedOrigin('https://kontabb.com.br.evil.com', origins)).toBe(
      false,
    );
    expect(isTrustedOrigin('https://kontabb.com.br/', origins)).toBe(false);
    expect(isTrustedOrigin(undefined, origins)).toBe(false);
    expect(isTrustedOrigin('', origins)).toBe(false);
  });
});
