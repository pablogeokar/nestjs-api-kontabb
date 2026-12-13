import { plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsNotIn,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

export enum Environment {
  Development = 'development',
  Production = 'production',
  Test = 'test',
}

export enum SefazAmbiente {
  Homologacao = 'HOMOLOGACAO',
  Producao = 'PRODUCAO',
}

// Lista vazia é válida; cada item é um ID simples, sem espaços.
const PILOT_IDS_PATTERN =
  /^\s*(?:[A-Za-z0-9_-]+(?:\s*,\s*[A-Za-z0-9_-]+)*)?\s*$/;

// Lista vazia é válida; cada item é um ID de extensão do Chrome (32 letras a-p).
const EXTENSION_IDS_PATTERN = /^\s*(?:[a-p]{32}(?:\s*,\s*[a-p]{32})*)?\s*$/;
export class EnvironmentVariables {
  @IsEnum(Environment)
  NODE_ENV: Environment = Environment.Development;

  @IsString()
  DATABASE_URL: string;

  @IsString()
  @MinLength(32)
  BETTER_AUTH_SECRET: string;

  @IsString()
  @IsOptional()
  PORT?: string;

  @IsString()
  APP_URL: string;

  @IsString()
  R2_ACCOUNT_ID: string;

  @IsString()
  R2_ACCESS_KEY_ID: string;

  @IsString()
  R2_SECRET_ACCESS_KEY: string;

  @IsString()
  R2_BUCKET_NAME: string;

  @IsEnum(SefazAmbiente, {
    message: 'SEFAZ_AMBIENTE deve ser HOMOLOGACAO ou PRODUCAO',
  })
  SEFAZ_AMBIENTE: SefazAmbiente;

  @IsString()
  @MinLength(32, {
    message: 'CERTIFICATE_ENCRYPTION_KEY deve ter no mínimo 32 caracteres',
  })
  @Matches(/^[\x21-\x7e]+$/, {
    message:
      'CERTIFICATE_ENCRYPTION_KEY deve conter apenas caracteres ASCII visíveis, sem espaços',
  })
  @IsNotIn(['your-secret-key-at-least-32-characters-long'], {
    message: 'CERTIFICATE_ENCRYPTION_KEY não pode usar o valor de exemplo',
  })
  CERTIFICATE_ENCRYPTION_KEY: string;

  @IsString()
  @IsOptional()
  CRON_SECRET?: string;

  // F07: feature flag `sped.blocoG.leiauteHomologado`. Fonte única de verdade
  // consumida por efd-icms-ipi.service.ts.
  //
  // Gate de liberação (Fase 2, tarefa 6.1): o default permanece `false`; só
  // deve ser `true` DEPOIS que ambas as pré-condições fiscais estiverem
  // satisfeitas — fixtures normativas verdes (tarefa 5, concluída) E validação
  // no PVA por UF/perfil (tarefa 6.2, pendente). A liberação é config-driven de
  // propósito (sem hardcode): um humano vira a chave após o aceite do PVA.
  // Enquanto `false`, a geração de arquivos EFD que exijam Bloco G é bloqueada.
  @IsString()
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: 'SPED_BLOCO_G_LEIAUTE_HOMOLOGADO deve ser "true" ou "false"',
  })
  SPED_BLOCO_G_LEIAUTE_HOMOLOGADO?: string;

  // Piloto de navegadores confiáveis para staff: CSV de IDs de `user.id`.
  // Vazio/ausente = comportamento atual para todas as contas.
  @IsString()
  @IsOptional()
  @Matches(PILOT_IDS_PATTERN, {
    message:
      'STAFF_DEVICE_PILOT_USER_IDS deve ser uma lista separada por vírgula de IDs (letras, números, "_" e "-")',
  })
  STAFF_DEVICE_PILOT_USER_IDS?: string;
  // Amplia a exigência de navegador confiável a todo ADMIN/COLABORADOR.
  // Ausente = desligada. Só ligar após validação manual e medição em homologação.
  @IsString()
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: "STAFF_DEVICE_ENFORCE_ALL deve ser 'true' ou 'false'",
  })
  STAFF_DEVICE_ENFORCE_ALL?: string;
  // Proteção de CLIENTE por navegador confiável (Etapa 4). Ausente = desligada.
  // Ligada, exige STAFF_TOTP_ENCRYPTION_KEY.
  @IsString()
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: "CLIENTE_PROTECAO_HABILITADA deve ser 'true' ou 'false'",
  })
  CLIENTE_PROTECAO_HABILITADA?: string;
  // Pareamento da extensão: CSV de IDs de extensão do Chrome aceitos neste
  // ambiente. Vazio/ausente = pareamento desligado.
  @IsString()
  @IsOptional()
  @Matches(EXTENSION_IDS_PATTERN, {
    message:
      'STAFF_EXTENSION_IDS deve ser uma lista separada por vírgula de IDs de extensão (32 letras de a a p)',
  })
  STAFF_EXTENSION_IDS?: string;

  // Chave dedicada à cifra dos segredos TOTP do staff (distinta dos demais
  // segredos). Obrigatória quando houver ID no piloto.
  @IsString()
  @IsOptional()
  @MinLength(32, {
    message: 'STAFF_TOTP_ENCRYPTION_KEY deve ter no mínimo 32 caracteres',
  })
  STAFF_TOTP_ENCRYPTION_KEY?: string;

  // Limite global do ThrottlerGuard por minuto. Ausente = 100.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  THROTTLE_LIMIT_PER_MINUTE?: number;
  @IsString()
  @IsOptional()
  MAILTRAP_API_URL?: string;

  @IsString()
  @IsOptional()
  MAILTRAP_API_TOKEN?: string;

  @IsString()
  @IsOptional()
  MAILTRAP_SENDER_EMAIL?: string;

  @IsString()
  @IsOptional()
  MAILTRAP_SENDER_NAME?: string;

  @IsString()
  @IsOptional()
  EMAIL_ASSETS_BASE_URL?: string;
}

export function validate(config: Record<string, unknown>) {
  const currentSecret = config.BETTER_AUTH_SECRET;
  const legacySecret = config.JWT_SECRET;

  if (
    typeof currentSecret === 'string' &&
    typeof legacySecret === 'string' &&
    currentSecret !== legacySecret
  ) {
    throw new Error(
      'BETTER_AUTH_SECRET e JWT_SECRET estão configurados com valores diferentes.',
    );
  }

  if (config.NODE_ENV === 'production') {
    const cronSecret = config.CRON_SECRET;
    if (typeof cronSecret !== 'string' || cronSecret.length < 32) {
      throw new Error(
        'CRON_SECRET é obrigatório em produção e deve ter no mínimo 32 caracteres.',
      );
    }
  }

  const pilotIds = config.STAFF_DEVICE_PILOT_USER_IDS;
  if (
    (typeof pilotIds === 'string' && pilotIds.trim() !== '') ||
    config.STAFF_DEVICE_ENFORCE_ALL === 'true' ||
    config.CLIENTE_PROTECAO_HABILITADA === 'true'
  ) {
    const totpKey = config.STAFF_TOTP_ENCRYPTION_KEY;
    if (typeof totpKey !== 'string' || totpKey.length < 32) {
      throw new Error(
        "STAFF_TOTP_ENCRYPTION_KEY é obrigatória (mínimo 32 caracteres) quando STAFF_DEVICE_PILOT_USER_IDS não está vazia, STAFF_DEVICE_ENFORCE_ALL é 'true' ou CLIENTE_PROTECAO_HABILITADA é 'true'.",
      );
    }
    if (
      totpKey === currentSecret ||
      totpKey === legacySecret ||
      totpKey === config.CERTIFICATE_ENCRYPTION_KEY
    ) {
      throw new Error(
        'STAFF_TOTP_ENCRYPTION_KEY deve ser diferente de BETTER_AUTH_SECRET e CERTIFICATE_ENCRYPTION_KEY.',
      );
    }
  }

  const normalizedConfig: Record<string, unknown> = {
    ...config,
    BETTER_AUTH_SECRET: currentSecret ?? legacySecret,
    // `STAFF_TOTP_ENCRYPTION_KEY=` vazia (como em .env.example) equivale a ausente.
    STAFF_TOTP_ENCRYPTION_KEY:
      config.STAFF_TOTP_ENCRYPTION_KEY === ''
        ? undefined
        : config.STAFF_TOTP_ENCRYPTION_KEY,
  };
  delete normalizedConfig.JWT_SECRET;

  const validatedConfig = plainToInstance(
    EnvironmentVariables,
    normalizedConfig,
    {
      enableImplicitConversion: true,
    },
  );
  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
  });

  if (errors.length > 0) {
    throw new Error(errors.toString());
  }
  return validatedConfig;
}
