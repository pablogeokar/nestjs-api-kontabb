import 'reflect-metadata';
import { validate } from './env.validation';

const baseConfig = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:password@localhost:5432/kontabb_test',
  APP_URL: 'http://localhost:3000',
  R2_ACCOUNT_ID: 'account',
  R2_ACCESS_KEY_ID: 'access-key',
  R2_SECRET_ACCESS_KEY: 'secret-key',
  R2_BUCKET_NAME: 'bucket',
  SEFAZ_AMBIENTE: 'HOMOLOGACAO',
  CERTIFICATE_ENCRYPTION_KEY: 'test-certificate-key-32-characters-long',
};

describe('environment validation', () => {
  it('uses BETTER_AUTH_SECRET as the canonical setting', () => {
    const result = validate({
      ...baseConfig,
      BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
    });

    expect(result.BETTER_AUTH_SECRET).toBe(
      'canonical-secret-with-at-least-32-chars',
    );
  });

  it('supports JWT_SECRET as a deprecated fallback', () => {
    const result = validate({
      ...baseConfig,
      JWT_SECRET: 'legacy-secret-with-at-least-32-characters',
    });

    expect(result.BETTER_AUTH_SECRET).toBe(
      'legacy-secret-with-at-least-32-characters',
    );
  });

  it('rejects conflicting current and legacy secrets', () => {
    expect(() =>
      validate({
        ...baseConfig,
        BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
        JWT_SECRET: 'different-legacy-secret-with-32-characters',
      }),
    ).toThrow('valores diferentes');
  });

  it.each(['HOMOLOGACAO', 'PRODUCAO'])(
    'accepts %s as SEFAZ_AMBIENTE',
    (sefazAmbiente) => {
      const result = validate({
        ...baseConfig,
        BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
        SEFAZ_AMBIENTE: sefazAmbiente,
      });

      expect(result.SEFAZ_AMBIENTE).toBe(sefazAmbiente);
    },
  );

  it.each(['DISTRIBUICAO', 'producao', '', undefined])(
    'rejects invalid SEFAZ_AMBIENTE: %s',
    (sefazAmbiente) => {
      expect(() =>
        validate({
          ...baseConfig,
          BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
          SEFAZ_AMBIENTE: sefazAmbiente,
        }),
      ).toThrow('SEFAZ_AMBIENTE');
    },
  );

  it.each([
    'short-key',
    'invalid certificate key with spaces and 32 chars',
    'chave-inválida-com-caracteres-não-ascii-123456',
    'your-secret-key-at-least-32-characters-long',
    undefined,
  ])('rejects invalid CERTIFICATE_ENCRYPTION_KEY', (encryptionKey) => {
    expect(() =>
      validate({
        ...baseConfig,
        BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
        CERTIFICATE_ENCRYPTION_KEY: encryptionKey,
      }),
    ).toThrow('CERTIFICATE_ENCRYPTION_KEY');
  });

  it('treats SPED_BLOCO_G_LEIAUTE_HOMOLOGADO as optional (Fase 0 default off)', () => {
    const result = validate({
      ...baseConfig,
      BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
    });

    expect(result.SPED_BLOCO_G_LEIAUTE_HOMOLOGADO).toBeUndefined();
  });

  it.each(['true', 'false'])(
    'accepts %s for SPED_BLOCO_G_LEIAUTE_HOMOLOGADO',
    (value) => {
      const result = validate({
        ...baseConfig,
        BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
        SPED_BLOCO_G_LEIAUTE_HOMOLOGADO: value,
      });

      expect(result.SPED_BLOCO_G_LEIAUTE_HOMOLOGADO).toBe(value);
    },
  );

  it.each(['1', '0', 'yes', 'sim', 'TRUE'])(
    'rejects invalid SPED_BLOCO_G_LEIAUTE_HOMOLOGADO: %s',
    (value) => {
      expect(() =>
        validate({
          ...baseConfig,
          BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
          SPED_BLOCO_G_LEIAUTE_HOMOLOGADO: value,
        }),
      ).toThrow('SPED_BLOCO_G_LEIAUTE_HOMOLOGADO');
    },
  );

  describe('CRON_SECRET production requirement', () => {
    const prodConfig = {
      ...baseConfig,
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
    };

    it('throws in production when CRON_SECRET is missing', () => {
      expect(() => validate({ ...prodConfig, CRON_SECRET: undefined })).toThrow(
        'CRON_SECRET é obrigatório em produção',
      );
    });

    it('throws in production when CRON_SECRET is shorter than 32 chars', () => {
      expect(() =>
        validate({ ...prodConfig, CRON_SECRET: 'too-short' }),
      ).toThrow('CRON_SECRET é obrigatório em produção');
    });

    it('passes in production with a 32+ char CRON_SECRET', () => {
      const result = validate({
        ...prodConfig,
        CRON_SECRET: 'a'.repeat(32),
      });

      expect(result.CRON_SECRET).toBe('a'.repeat(32));
    });

    it('keeps CRON_SECRET optional outside production', () => {
      const result = validate({
        ...baseConfig,
        NODE_ENV: 'development',
        BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
      });

      expect(result.CRON_SECRET).toBeUndefined();
    });
  });

  describe('piloto de navegadores do staff', () => {
    const base = {
      ...baseConfig,
      BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
    };
    const totpKey = 'staff-totp-key-with-at-least-32-characters';

    it('mantém o env anterior válido sem as variáveis novas', () => {
      const result = validate(base);
      expect(result.STAFF_DEVICE_PILOT_USER_IDS).toBeUndefined();
      expect(result.STAFF_TOTP_ENCRYPTION_KEY).toBeUndefined();
    });

    it('aceita as variáveis vazias (como em .env.example)', () => {
      const result = validate({
        ...base,
        STAFF_DEVICE_PILOT_USER_IDS: '',
        STAFF_TOTP_ENCRYPTION_KEY: '',
      });
      expect(result.STAFF_DEVICE_PILOT_USER_IDS).toBe('');
      expect(result.STAFF_TOTP_ENCRYPTION_KEY).toBeUndefined();
    });

    it('aceita lista piloto com chave própria', () => {
      const result = validate({
        ...base,
        STAFF_DEVICE_PILOT_USER_IDS: 'user_1, user-2',
        STAFF_TOTP_ENCRYPTION_KEY: totpKey,
      });
      expect(result.STAFF_TOTP_ENCRYPTION_KEY).toBe(totpKey);
    });

    it.each(['user 1', 'a,,b', ',a', 'a;b', 'a,b,'])(
      'recusa lista piloto malformada: %s',
      (ids) => {
        expect(() =>
          validate({
            ...base,
            STAFF_DEVICE_PILOT_USER_IDS: ids,
            STAFF_TOTP_ENCRYPTION_KEY: totpKey,
          }),
        ).toThrow('STAFF_DEVICE_PILOT_USER_IDS');
      },
    );

    it('aceita STAFF_EXTENSION_IDS ausente, vazia ou com IDs válidos', () => {
      const a = 'a'.repeat(32);
      const b = 'p'.repeat(32);
      expect(validate(base).STAFF_EXTENSION_IDS).toBeUndefined();
      expect(
        validate({ ...base, STAFF_EXTENSION_IDS: '' }).STAFF_EXTENSION_IDS,
      ).toBe('');
      expect(
        validate({ ...base, STAFF_EXTENSION_IDS: `${a}, ${b}` })
          .STAFF_EXTENSION_IDS,
      ).toBe(`${a}, ${b}`);
    });
    it.each([
      'abc',
      `${'a'.repeat(31)}q`,
      `${'a'.repeat(32)},`,
      `${'a'.repeat(32)};${'b'.repeat(32)}`,
      'A'.repeat(32),
    ])('recusa STAFF_EXTENSION_IDS malformada: %s', (ids) => {
      expect(() => validate({ ...base, STAFF_EXTENSION_IDS: ids })).toThrow(
        'STAFF_EXTENSION_IDS',
      );
    });
    it('aceita STAFF_DEVICE_ENFORCE_ALL ausente ou false sem chave TOTP', () => {
      expect(validate(base).STAFF_DEVICE_ENFORCE_ALL).toBeUndefined();
      expect(
        validate({ ...base, STAFF_DEVICE_ENFORCE_ALL: 'false' })
          .STAFF_DEVICE_ENFORCE_ALL,
      ).toBe('false');
    });

    it.each(['TRUE', '1', 'sim', ''])(
      'recusa STAFF_DEVICE_ENFORCE_ALL inválida: %p',
      (valor) => {
        expect(() =>
          validate({ ...base, STAFF_DEVICE_ENFORCE_ALL: valor }),
        ).toThrow('STAFF_DEVICE_ENFORCE_ALL');
      },
    );

    it("recusa STAFF_DEVICE_ENFORCE_ALL='true' sem chave TOTP", () => {
      expect(() =>
        validate({ ...base, STAFF_DEVICE_ENFORCE_ALL: 'true' }),
      ).toThrow('STAFF_TOTP_ENCRYPTION_KEY');
    });

    it("aceita STAFF_DEVICE_ENFORCE_ALL='true' com chave TOTP própria", () => {
      expect(
        validate({
          ...base,
          STAFF_DEVICE_ENFORCE_ALL: 'true',
          STAFF_TOTP_ENCRYPTION_KEY: totpKey,
        }).STAFF_DEVICE_ENFORCE_ALL,
      ).toBe('true');
    });

    it("recusa chave TOTP igual ao segredo com ENFORCE_ALL='true'", () => {
      expect(() =>
        validate({
          ...base,
          STAFF_DEVICE_ENFORCE_ALL: 'true',
          STAFF_TOTP_ENCRYPTION_KEY: base.BETTER_AUTH_SECRET,
        }),
      ).toThrow('diferente de BETTER_AUTH_SECRET');
    });

    it('exige a chave TOTP quando há ID piloto', () => {
      expect(() =>
        validate({ ...base, STAFF_DEVICE_PILOT_USER_IDS: 'user_1' }),
      ).toThrow('STAFF_TOTP_ENCRYPTION_KEY');
    });

    it('recusa chave TOTP curta', () => {
      expect(() =>
        validate({ ...base, STAFF_TOTP_ENCRYPTION_KEY: 'curta' }),
      ).toThrow('STAFF_TOTP_ENCRYPTION_KEY');
    });

    it('recusa chave TOTP igual ao segredo de sessão', () => {
      expect(() =>
        validate({
          ...base,
          STAFF_DEVICE_PILOT_USER_IDS: 'user_1',
          STAFF_TOTP_ENCRYPTION_KEY: base.BETTER_AUTH_SECRET,
        }),
      ).toThrow('diferente de BETTER_AUTH_SECRET');
    });

    it('recusa chave TOTP igual à chave de certificados', () => {
      expect(() =>
        validate({
          ...base,
          STAFF_DEVICE_PILOT_USER_IDS: 'user_1',
          STAFF_TOTP_ENCRYPTION_KEY: baseConfig.CERTIFICATE_ENCRYPTION_KEY,
        }),
      ).toThrow('CERTIFICATE_ENCRYPTION_KEY');
    });
  });

  it.each([1, 100000, '250'])('accepts THROTTLE_LIMIT_PER_MINUTE=%p', (v) => {
    const result = validate({
      ...baseConfig,
      BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
      THROTTLE_LIMIT_PER_MINUTE: v,
    });
    expect(result.THROTTLE_LIMIT_PER_MINUTE).toBe(Number(v));
  });
  it.each(['0', '-1', 'abc', '100001', '1.5'])(
    'rejects THROTTLE_LIMIT_PER_MINUTE=%p',
    (v) => {
      expect(() =>
        validate({
          ...baseConfig,
          BETTER_AUTH_SECRET: 'canonical-secret-with-at-least-32-chars',
          THROTTLE_LIMIT_PER_MINUTE: v,
        }),
      ).toThrow('THROTTLE_LIMIT_PER_MINUTE');
    },
  );
});
