import { ConfigService } from '@nestjs/config';
import { Secret, TOTP } from 'otpauth';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffTotpService } from './staff-totp.service';

const CHAVE = 'staff-totp-key-with-at-least-32-characters';

function servico(chave = CHAVE) {
  const config = {
    get: (name: string) =>
      name === 'STAFF_TOTP_ENCRYPTION_KEY' ? chave : undefined,
  } as unknown as ConfigService;
  return new StaffTotpService(config);
}

describe('StaffTotpService', () => {
  // RFC 6238 (SHA-1): segredo ASCII "12345678901234567890", 8 dígitos no
  // apêndice B; os 6 últimos dígitos valem para o código de 6 dígitos.
  const segredoRfc = Secret.fromUTF8('12345678901234567890').base32;

  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('aceita o vetor RFC 6238 em t=%i', (segundos, codigo) => {
    const aceito = servico().verificarCodigo(
      segredoRfc,
      codigo,
      segundos * 1000,
    );
    expect(aceito).toEqual({ contador: Math.floor(segundos / 30) });
  });

  it('aceita a janela ±1 devolvendo o contador do código e recusa fora dela', () => {
    const totp = new TOTP({
      secret: Secret.fromBase32(segredoRfc),
      digits: 6,
      period: 30,
    });
    const agora = 1_700_000_000_000;
    const base = Math.floor(agora / 1000 / 30);
    const codigoDe = (delta: number) =>
      totp.generate({ timestamp: agora + delta * 30_000 });
    const svc = servico();
    expect(svc.verificarCodigo(segredoRfc, codigoDe(0), agora)?.contador).toBe(
      base,
    );
    expect(svc.verificarCodigo(segredoRfc, codigoDe(-1), agora)?.contador).toBe(
      base - 1,
    );
    expect(svc.verificarCodigo(segredoRfc, codigoDe(1), agora)?.contador).toBe(
      base + 1,
    );
    expect(svc.verificarCodigo(segredoRfc, codigoDe(-2), agora)).toBeNull();
    expect(svc.verificarCodigo(segredoRfc, codigoDe(2), agora)).toBeNull();
  });

  it('recusa código malformado', () => {
    const svc = servico();
    expect(svc.verificarCodigo(segredoRfc, '12345', 0)).toBeNull();
    expect(svc.verificarCodigo(segredoRfc, '12345a', 0)).toBeNull();
    expect(svc.verificarCodigo(segredoRfc, '', 0)).toBeNull();
  });

  it('gera segredo base32 e URI otpauth com emissor', () => {
    const svc = servico();
    const segredo = svc.gerarSegredo();
    expect(segredo).toMatch(/^[A-Z2-7]{32}$/);
    const uri = svc.montarOtpauthUri(segredo, 'a@b.com');
    expect(uri).toContain('otpauth://totp/');
    expect(uri).toContain('issuer=Kontabb');
    expect(uri).toContain(`secret=${segredo}`);
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
  });

  it('cifra e decifra no formato v1:iv:tag:dados', () => {
    const svc = servico();
    const segredo = svc.gerarSegredo();
    const cifrado = svc.cifrarSegredo(segredo, 'user_1');
    expect(cifrado.split(':')).toHaveLength(4);
    expect(cifrado.startsWith('v1:')).toBe(true);
    expect(cifrado).not.toContain(segredo);
    expect(svc.decifrarSegredo(cifrado, 'user_1')).toBe(segredo);
    expect(svc.cifrarSegredo(segredo, 'user_1')).not.toBe(cifrado);
  });

  it('falha ao decifrar com AAD (userId) errado', () => {
    const svc = servico();
    const cifrado = svc.cifrarSegredo(svc.gerarSegredo(), 'user_1');
    expect(() => svc.decifrarSegredo(cifrado, 'user_2')).toThrow();
  });

  it('falha ao decifrar dado adulterado, outra chave ou formato inválido', () => {
    const svc = servico();
    const cifrado = svc.cifrarSegredo(svc.gerarSegredo(), 'user_1');
    const partes = cifrado.split(':');
    const dados = Buffer.from(partes[3], 'base64url');
    dados[0] ^= 1;
    partes[3] = dados.toString('base64url');
    expect(() => svc.decifrarSegredo(partes.join(':'), 'user_1')).toThrow();
    expect(() =>
      servico('another-staff-key-with-at-least-32-chars').decifrarSegredo(
        cifrado,
        'user_1',
      ),
    ).toThrow();
    expect(() => svc.decifrarSegredo('v2:a:b:c', 'user_1')).toThrow();
    expect(() => svc.decifrarSegredo('lixo', 'user_1')).toThrow();
  });

  it('exige a chave configurada', () => {
    expect(() => servico('').cifrarSegredo('X', 'user_1')).toThrow(
      'STAFF_TOTP_ENCRYPTION_KEY',
    );
  });
});

describe('StaffDevicePolicyConfig', () => {
  const config = (valor?: string) =>
    ({ get: () => valor }) as unknown as ConfigService;

  it('lista vazia ou ausente não tem piloto', () => {
    expect(new StaffDevicePolicyConfig(config()).userIds).toEqual([]);
    expect(new StaffDevicePolicyConfig(config('  ')).isPilot('a')).toBe(false);
  });

  it('lê CSV com espaços e identifica pilotos', () => {
    const policy = new StaffDevicePolicyConfig(config('a, b ,c'));
    expect(policy.userIds).toEqual(['a', 'b', 'c']);
    expect(policy.isPilot('b')).toBe(true);
    expect(policy.isPilot('d')).toBe(false);
  });
  it('isEnforced: padrão desligado, flag ampla e união com a lista', () => {
    const cfg = (env: Record<string, string | undefined>) =>
      new StaffDevicePolicyConfig({
        get: (key: string) => env[key],
      } as unknown as ConfigService);
    expect(cfg({}).isEnforced('a')).toBe(false);
    expect(cfg({ STAFF_DEVICE_ENFORCE_ALL: 'false' }).isEnforced('a')).toBe(
      false,
    );
    expect(cfg({ STAFF_DEVICE_ENFORCE_ALL: 'TRUE' }).isEnforced('a')).toBe(
      false,
    );
    expect(cfg({ STAFF_DEVICE_ENFORCE_ALL: 'true' }).isEnforced('a')).toBe(
      true,
    );
    const uniao = cfg({ STAFF_DEVICE_PILOT_USER_IDS: 'b' });
    expect(uniao.isEnforced('b')).toBe(true);
    expect(uniao.isEnforced('a')).toBe(false);
    expect(uniao.isPilot('a')).toBe(false);
  });
});
