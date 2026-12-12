import { Module, forwardRef } from '@nestjs/common';
import { ClientesController } from './clientes.controller';
import { ClientesService } from './clientes.service';
import { AuthModule } from '../auth/auth.module';
import { StorageModule } from '../storage/storage.module';
import { CnpjLookupService } from './cnpj-lookup.service';
import { CepLookupService } from './cep-lookup.service';
import { IbgeMunicipiosService } from './ibge-municipios.service';
import { CrmModule } from '../crm/crm.module';

@Module({
  imports: [
    forwardRef(() => AuthModule),
    StorageModule,
    forwardRef(() => CrmModule),
  ],
  controllers: [ClientesController],
  providers: [
    ClientesService,
    CnpjLookupService,
    IbgeMunicipiosService,
    CepLookupService,
  ],
  exports: [ClientesService, IbgeMunicipiosService, CnpjLookupService],
})
export class ClientesModule {}
