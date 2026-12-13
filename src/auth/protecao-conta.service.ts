import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { clientes, usuariosSeguranca } from '../database/schema';
import { isStaffRole } from './session-policy';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import type { DbTransaction } from './staff-security.service';

export type EtapaLogin = 'ATIVACAO_TOTP' | 'TOTP' | 'ATIVACAO_CLIENTE';

/** Banco ou transação: só o `select` é usado. */
type Leitor = Pick<DbTransaction, 'select'>;

/**
 * Decide, por conta, se o login passa por desafio. Staff: configuração
 * (piloto/enforce-all) OU habilitação presencial (`protecao_exigida_em`).
 * CLIENTE (só com CLIENTE_PROTECAO_HABILITADA): autenticador ativo segue o
 * desafio TOTP; empresa obrigatória sem autenticador cai na ativação.
 */
@Injectable()
export class ProtecaoContaService {
  constructor(
    private readonly database: DatabaseService,
    private readonly devicePolicy: StaffDevicePolicyConfig,
  ) {}

  private async carregar(userId: string, leitor: Leitor) {
    const [dados] = await leitor
      .select({
        totp: usuariosSeguranca.totpSegredoCifrado,
        exigidaEm: usuariosSeguranca.protecaoExigidaEm,
      })
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, userId))
      .limit(1);
    return { totp: dados?.totp ?? null, exigidaEm: dados?.exigidaEm ?? null };
  }

  /** Empresa do usuário marcada como obrigatória (D2: EXISTS por user_id). */
  private async empresaObrigatoria(
    userId: string,
    leitor: Leitor,
  ): Promise<boolean> {
    const [empresa] = await leitor
      .select({ obrigatoria: clientes.protecaoObrigatoria })
      .from(clientes)
      .where(eq(clientes.userId, userId))
      .limit(1);
    return empresa?.obrigatoria === true;
  }

  /** Staff sob a exigência: configuração OU coluna `protecao_exigida_em`. */
  async contaStaffExigida(
    userId: string,
    role: string,
    leitor: Leitor = this.database.db,
  ): Promise<boolean> {
    if (!isStaffRole(role)) return false;
    if (this.devicePolicy.isEnforced(userId)) return true;
    return (await this.carregar(userId, leitor)).exigidaEm !== null;
  }

  /** Etapa do login pós-senha; `null` = fluxo atual, sem desafio. */
  async etapaDeLogin(
    userId: string,
    role: string,
    leitor: Leitor = this.database.db,
  ): Promise<EtapaLogin | null> {
    if (isStaffRole(role)) {
      const dados = await this.carregar(userId, leitor);
      const exigida =
        this.devicePolicy.isEnforced(userId) || dados.exigidaEm !== null;
      if (!exigida) return null;
      return dados.totp ? 'TOTP' : 'ATIVACAO_TOTP';
    }
    if (role !== 'CLIENTE' || !this.devicePolicy.clienteProtecaoHabilitada) {
      return null;
    }
    const dados = await this.carregar(userId, leitor);
    if (dados.totp) return 'TOTP';
    return (await this.empresaObrigatoria(userId, leitor))
      ? 'ATIVACAO_CLIENTE'
      : null;
  }
}
