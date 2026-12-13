import { SetMetadata } from '@nestjs/common';

export const EXTENSION_ACCESS_KEY = 'extensionAccess';

/**
 * Marca handlers/classes que aceitam sessão do tipo EXTENSAO. Sem a marca, o
 * AuthGuard responde 403 EXTENSAO_ROTA_NAO_PERMITIDA para esse tipo de sessão.
 */
export const ExtensionAccess = () => SetMetadata(EXTENSION_ACCESS_KEY, true);
