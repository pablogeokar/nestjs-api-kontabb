import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Piloto da política de navegadores confiáveis: lista de IDs de `user.id`
 * (STAFF_DEVICE_PILOT_USER_IDS). Lista vazia = ninguém no piloto.
 */
@Injectable()
export class StaffDevicePolicyConfig {
  private readonly pilotUserIds: ReadonlySet<string>;

  constructor(config: ConfigService) {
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
}
