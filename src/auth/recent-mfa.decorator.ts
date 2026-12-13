import { SetMetadata } from '@nestjs/common';

export const RECENT_MFA_KEY = 'recentMfa';

/** Janela de MFA recente sobre `session.mfa_confirmado_em`. */
export const RECENT_MFA_WINDOW_MS = 5 * 60 * 1000;

/** Exige TOTP confirmado nos últimos 5 minutos (403 MFA_RECENTE_NECESSARIO). */
export const RequireRecentMfa = () => SetMetadata(RECENT_MFA_KEY, true);
