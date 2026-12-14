import { ConfigService } from '@nestjs/config';
import { seconds, type ThrottlerModuleOptions } from '@nestjs/throttler';

export const THROTTLE_LIMIT_PADRAO = 100;

/** Limite global por minuto; THROTTLE_LIMIT_PER_MINUTE ausente = 100. */
export function buildThrottlerOptions(
  config: ConfigService,
): ThrottlerModuleOptions {
  const bruto = config.get<number | string>('THROTTLE_LIMIT_PER_MINUTE');
  const valor = Number(bruto);
  const limit =
    bruto !== undefined && bruto !== '' && Number.isInteger(valor)
      ? valor
      : THROTTLE_LIMIT_PADRAO;
  return [{ name: 'default', ttl: seconds(60), limit }];
}
