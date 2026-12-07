import { Module } from '@nestjs/common';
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
export class NfseModule {}
