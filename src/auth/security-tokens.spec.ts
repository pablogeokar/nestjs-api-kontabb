import {
  generateInviteCode,
  generateShortCode,
  generateToken,
  normalizeInvite,
  normalizeShortCode,
  safeEqual,
  sha256Hex,
} from './security-tokens';

describe('security-tokens', () => {
  it('gera tokens base64url de 32 bytes e distintos', () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it('calcula sha256 hex conhecido', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('compara em tempo constante, inclusive com tamanhos diferentes', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
  });

  it('gera código curto XXXX-XXXX sem caracteres ambíguos', () => {
    for (let i = 0; i < 200; i += 1) {
      expect(generateShortCode()).toMatch(
        /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/,
      );
    }
  });

  it('normaliza a digitação do código curto', () => {
    expect(normalizeShortCode(' abcd efgh ')).toBe('ABCD-EFGH');
    expect(normalizeShortCode('abcd-efgh')).toBe('ABCD-EFGH');
    expect(normalizeShortCode('abc')).toBe('ABC');
  });

  it('gera o convite curto XXXXX-XXXXX e normaliza a digitação', () => {
    const convite = generateInviteCode();
    expect(convite).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(
      normalizeInvite(` ${convite.toLowerCase().replace('-', ' ')} `),
    ).toBe(convite);
    expect(normalizeInvite('abcde-fghjk')).toBe('ABCDE-FGHJK');
  });
  it('não altera convites kvc_ do comando operacional', () => {
    expect(normalizeInvite('kvc_AbC-dEf_123')).toBe('kvc_AbC-dEf_123');
  });
});
