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
import { NfseDocumentoService } from './nfse-documento.service';
import { NfseWorkerService } from './nfse-worker.service';
import { NfseCredencialService } from './nfse-credencial.service';
import { NfseTomadoresService } from './nfse-tomadores.service';
import { NfseTabelasService } from './nfse-tabelas.service';
import { NfseTabelasController } from './nfse-tabelas.controller';
import { NFSE_AUTORIZADOR } from './autorizador/nfse-autorizador';
import { criarAutorizador } from './autorizador/nfse-autorizador.factory';
import { FiscalModule } from '../fiscal/fiscal.module';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [AuthModule, ClientesModule, FiscalModule, StorageModule],
  controllers: [NfseController, NfseAdminController, NfseTabelasController],
  providers: [
    NfseAcessoService,
    NfseConfigService,
    NfseContextoService,
    NfseProntidaoService,
    NfseRascunhoService,
    NfseEmissaoService,
    NfseDocumentoService,
    NfseWorkerService,
    NfseCredencialService,
    NfseTomadoresService,
    NfseTabelasService,
    { provide: NFSE_AUTORIZADOR, useFactory: () => criarAutorizador() },
  ],
  exports: [NfseWorkerService],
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
