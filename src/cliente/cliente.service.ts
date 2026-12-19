import { ConflictException, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { account, clientes } from '../database/schema';
import { AuthService } from '../auth/auth.service';
import { AppLogger } from '../common/logger.service';

export type CompleteFirstLoginResult =
  | { ok: true }
  | {
      ok: false;
      code: 'CLIENT_NOT_FOUND' | 'ALREADY_COMPLETED' | 'INVALID_PASSWORD';
    };

@Injectable()
export class ClienteService {
  constructor(
    private readonly database: DatabaseService,
    private readonly authService: AuthService,
    private readonly logger: AppLogger,
  ) {}

  async completeFirstLogin(input: {
    requestId?: string;
    userId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<CompleteFirstLoginResult> {
    const [client] = await this.database.db
      .select({ id: clientes.id, primeiroLogin: clientes.primeiroLogin })
      .from(clientes)
      .where(eq(clientes.userId, input.userId))
      .limit(1);

    if (!client) return { ok: false, code: 'CLIENT_NOT_FOUND' };
    if (!client.primeiroLogin) return { ok: false, code: 'ALREADY_COMPLETED' };

    // Verify current password
    const [acc] = await this.database.db
      .select({ password: account.password })
      .from(account)
      .where(
        and(
          eq(account.userId, input.userId),
          eq(account.providerId, 'credential'),
        ),
      )
      .limit(1);

    if (!acc?.password) return { ok: false, code: 'INVALID_PASSWORD' };

    const valid = await this.authService.verifyPassword(
      input.currentPassword,
      acc.password,
    );
    if (!valid) return { ok: false, code: 'INVALID_PASSWORD' };

    const oldHash = acc.password;
    const newHash = await this.authService.hashPassword(input.newPassword);
    const completed = await this.database.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(clientes)
        .set({ primeiroLogin: false })
        .where(
          and(
            eq(clientes.id, client.id),
            eq(clientes.userId, input.userId),
            eq(clientes.primeiroLogin, true),
            eq(clientes.suspenso, false),
          ),
        )
        .returning({ id: clientes.id });
      if (!claimed) return false;
      const [updated] = await tx
        .update(account)
        .set({ password: newHash, updatedAt: new Date() })
        .where(
          and(
            eq(account.userId, input.userId),
            eq(account.providerId, 'credential'),
            eq(account.password, oldHash),
          ),
        )
        .returning({ id: account.id });
      if (!updated)
        throw new ConflictException(
          'Credencial alterada. Faça login novamente.',
        );
      await this.authService.invalidateAccountAccess(tx, input.userId);
      return true;
    });
    if (!completed) return { ok: false, code: 'ALREADY_COMPLETED' };

    this.logger.info('first_login_completed', {
      requestId: input.requestId,
      userId: input.userId,
      entityType: 'CLIENTE',
      entityId: client.id,
      operation: 'first_login',
      result: 'success',
    });

    return { ok: true };
  }
}
