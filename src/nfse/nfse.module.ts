import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ClientesModule } from '../clientes/clientes.module';
import { NfseController } from './nfse.controller';
import { NfseAcessoService } from './nfse-acesso.service';
import { NfseContextoService } from './nfse-contexto.service';

@Module({
  imports: [AuthModule, ClientesModule],
  controllers: [NfseController],
  providers: [NfseAcessoService, NfseContextoService],
})
export class NfseModule {}
