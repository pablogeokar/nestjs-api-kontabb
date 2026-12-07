import { Module, type OnModuleInit } from '@nestjs/common';
import { AppLogger } from '../common/logger.service';
import { validarConfiguracaoNaInicializacao } from './autorizador/nfse-destinos';
import { AuthModule } from '../auth/auth.module';
import { ClientesModule } from '../clientes/clientes.module';
import { NfseController } from './nfse.controller';
import { NfseAdminController } from './nfse-admin.controller';
import { NfseAcessoService } from './nfse-acesso.service';
import { NfseConfigService } from './nfse-config.service';
import { NfseContextoService } from './nfse-contexto.service';
import { NfseProntidaoService } from './nfse-prontidao.service';
import { NfseRascunhoService } from './nfse-rascunho.service';
import { NfseEmissaoService } from './nfse-emissao.service';

@Module({
  imports: [AuthModule, ClientesModule],
  controllers: [NfseController, NfseAdminController],
  providers: [
    NfseAcessoService,
    NfseConfigService,
    NfseContextoService,
    NfseProntidaoService,
    NfseRascunhoService,
    NfseEmissaoService,
  ],
})
export class NfseModule implements OnModuleInit {
  constructor(private readonly logger: AppLogger) {}

  onModuleInit() {
    const { ambiente, avisos } = validarConfiguracaoNaInicializacao();
    this.logger.info('nfse_ambiente', { ambiente });
    for (const aviso of avisos)
      this.logger.warn('nfse_configuracao', { aviso });
  }
}
