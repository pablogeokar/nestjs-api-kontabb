import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * IDs de extensão do Chrome aceitos no pareamento (STAFF_EXTENSION_IDS).
 * Lista vazia = pareamento desligado.
 */
@Injectable()
export class StaffExtensionConfig {
  private readonly ids: ReadonlySet<string>;

  constructor(config: ConfigService) {
    const raw = config.get<string>('STAFF_EXTENSION_IDS') ?? '';
    this.ids = new Set(
      raw
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    );
  }

  isAllowed(id: string): boolean {
    return this.ids.has(id);
  }
}
