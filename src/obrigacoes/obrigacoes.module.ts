import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ObrigacoesAdminController } from './obrigacoes-admin.controller';
import { ObrigacoesService } from './obrigacoes.service';

@Module({
  imports: [AuthModule],
  controllers: [ObrigacoesAdminController],
  providers: [ObrigacoesService],
  exports: [ObrigacoesService],
})
export class ObrigacoesModule {}
