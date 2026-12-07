import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClientesService } from '../clientes/clientes.service';
import { temEmissaoNfse } from '../clientes/clientes.modulos';
import type { CurrentUser } from '../common/types';

export interface NfseAcesso {
  clienteId: string;
}

/**
 * Autoriza o acesso de um usuário ao módulo de NFS-e. A role CLIENTE não basta:
 * exige vínculo atual, empresa ativa, primeiro login concluído, opt-in vigente
 * e bloqueia a prévia administrativa (impersonatedBy).
 */
@Injectable()
export class NfseAcessoService {
  constructor(private readonly clientesService: ClientesService) {}

  async autorizar(user: CurrentUser): Promise<NfseAcesso> {
    if (user.impersonatedBy) {
      throw new ForbiddenException({
        code: 'NFSE_PREVIEW_BLOCKED',
        message: 'O módulo de NFS-e não está disponível na prévia.',
      });
    }
    if (user.role !== 'CLIENTE') {
      throw new ForbiddenException({
        code: 'NFSE_FORBIDDEN',
        message: 'Sem permissão.',
      });
    }
    const client = await this.clientesService.getClientForUser(user.id);
    if (!client) {
      throw new NotFoundException({
        code: 'NFSE_CLIENT_NOT_FOUND',
        message: 'Cliente não encontrado.',
      });
    }
    if (client.suspenso || client.primeiroLogin) {
      throw new ForbiddenException({
        code: 'NFSE_ACCOUNT_NOT_ACTIVE',
        message: 'Acesso indisponível para esta conta.',
      });
    }
    if (!temEmissaoNfse(client.modulosHabilitados)) {
      throw new ForbiddenException({
        code: 'NFSE_MODULE_DISABLED',
        message: 'O módulo de emissão de NFS-e não está habilitado.',
      });
    }
    return { clienteId: client.id };
  }
}
