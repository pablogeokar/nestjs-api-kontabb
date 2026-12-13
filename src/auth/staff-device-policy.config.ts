import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Piloto da política de navegadores confiáveis: lista de IDs de `user.id`
 * (STAFF_DEVICE_PILOT_USER_IDS). Lista vazia = ninguém no piloto.
 * STAFF_DEVICE_ENFORCE_ALL='true' amplia a exigência a todo ADMIN/COLABORADOR
 * (desligada por padrão).
 */
@Injectable()
export class StaffDevicePolicyConfig {
  private readonly pilotUserIds: ReadonlySet<string>;
  private readonly enforceAll: boolean;

  constructor(config: ConfigService) {
    this.enforceAll = config.get<string>('STAFF_DEVICE_ENFORCE_ALL') === 'true';
    const raw = config.get<string>('STAFF_DEVICE_PILOT_USER_IDS') ?? '';
    this.pilotUserIds = new Set(
      raw
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    );
  }

  get userIds(): string[] {
    return [...this.pilotUserIds];
  }

  isPilot(userId: string): boolean {
    return this.pilotUserIds.has(userId);
  }
  /** Exigência vale para a conta: flag global ligada ou conta no piloto. */
  isEnforced(userId: string): boolean {
    return this.enforceAll || this.isPilot(userId);
  }
}
