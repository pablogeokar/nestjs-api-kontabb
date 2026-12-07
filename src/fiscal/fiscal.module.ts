import { ClassificacaoDestinacaoService } from './services/classificacao-destinacao.service';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StorageModule } from '../storage/storage.module';
import { ClientesModule } from '../clientes/clientes.module';
import { AdminFiscalController } from './controllers/admin-fiscal.controller';
import { ClienteFiscalController } from './controllers/cliente-fiscal.controller';
import {
  AdminCfopController,
  AdminEscrituracaoFiscalController,
  ClienteCfopController,
} from './controllers/cfop.controller';
import { CertificadoService } from './services/certificado.service';
import { NfeWizardService } from './services/nfewizard.service';
import { SefazConsultaControlService } from './services/sefaz-consulta-control.service';
import { DistribuicaoDfeService } from './services/distribuicao-dfe.service';
import { DanfeService } from './services/danfe.service';
import { FiscalCronService } from './services/fiscal-cron.service';
import { DacteService } from './services/dacte.service';
import { DanfeNfeService } from './services/danfe-nfe.pdf';
import { NfsePdfService } from './services/nfse-pdf.service';
import { ImportacaoXmlFiscalService } from './services/importacao-xml-fiscal.service';
import { FiscalItensService } from './services/fiscal-itens.service';
import { CfopService } from './services/cfop.service';
import { FiscalRuleEngineService } from './services/fiscal-rule-engine.service';
import { EscrituracaoFiscalService } from './services/escrituracao-fiscal.service';
import { ExclusaoDocumentoFiscalService } from './services/exclusao-documento-fiscal.service';
import { CiapService } from './services/ciap.service';
import { DifalEntradaService } from './services/difal-entrada.service';
import { FiscalGuiasService } from './services/fiscal-guias.service';
import { FiscalEntregasService } from './services/fiscal-entregas.service';
import { PerfilFiscalController } from './controllers/perfil-fiscal.controller';
import { EstabelecimentoPerfilService } from './services/estabelecimento-perfil.service';
import { FiscalPeriodSelectionService } from './services/fiscal-period-selection.service';
import { FiscalClosingService } from './services/fiscal-closing.service';
import { FiscalBooksProjectionService } from './services/fiscal-books-projection.service';
import { OnboardingMatrizService } from './services/onboarding-matriz.service';
import { RolloutInventarioService } from './services/rollout-inventario.service';
import { RolloutMetricasService } from './services/rollout-metricas.service';
import { PisCofinsService } from './services/pis-cofins.service';
import { RegrasFiscaisService } from './services/regras-fiscais.service';
import { RevisaoCfopService } from './services/revisao-cfop.service';
import { RevisaoCfopLoteService } from './services/revisao-cfop-lote.service';
import { RevisaoCfopDecisoesService } from './services/revisao-cfop-decisoes.service';
import { RevisaoCfopReaplicacaoService } from './services/revisao-cfop-reaplicacao.service';
import { FiscalNormativeCatalogService } from './services/fiscal-normative-catalog.service';
import { IcmsRegrasController } from './controllers/icms-regras.controller';
import { IcmsRegrasService } from './services/icms-regras.service';
import { RegrasEstaduaisController } from './controllers/regras-estaduais.controller';
import { RegrasEstaduaisService } from './services/regras-estaduais.service';
import {
  AdminFiscalApuracaoController,
  ClienteFiscalApuracaoController,
} from './controllers/fiscal-apuracao.controller';
import {
  AdminRegrasFiscaisController,
  ClienteRegrasFiscaisController,
} from './controllers/regras-fiscais.controller';
import { FiscalCteService } from './services/fiscal-cte.service';
import {
  AdminSpedEfdController,
  ClienteSpedEfdController,
} from './sped/sped-efd.controller';
import { EfdIcmsIpiService } from './sped/efd-icms-ipi.service';
import { SpedConfiguracaoService } from './sped/sped-configuracao.service';
import { SpedApuracaoContextoService } from './sped/sped-apuracao-contexto.service';
import { SpedInventarioService } from './sped/sped-inventario.service';
import {
  AdminDestdaController,
  ClienteDestdaController,
} from './destda/destda.controller';
import { DestdaService } from './destda/destda.service';
import { DestdaApuracaoService } from './destda/destda-apuracao.service';
import { DestdaConfiguracaoService } from './destda/destda-configuracao.service';
import {
  AdminSimplesNacionalController,
  ClienteSimplesNacionalController,
} from './controllers/simples-nacional.controller';
import { SimplesCalculadorService } from './services/simples-calculador.service';
import { SimplesNacionalService } from './services/simples-nacional.service';
import { SimplesNacionalRelatorioService } from './services/simples-nacional-relatorio.service';
import { ImportacaoChavesFiscalService } from './services/importacao-chaves-fiscal.service';
import { FiscalIssLivroService } from './services/fiscal-iss-livro.service';
import { SimplesBeneficiosController } from './controllers/simples-beneficios.controller';
import { SimplesBeneficiosService } from './services/simples-beneficios.service';
import { RecuperacaoPortalController } from './controllers/recuperacao-portal.controller';
import { RecuperacaoPortalService } from './services/recuperacao-portal.service';

@Module({
  imports: [AuthModule, StorageModule, ClientesModule],
  controllers: [
    SimplesBeneficiosController,
    RecuperacaoPortalController,
    AdminFiscalController,
    ClienteFiscalController,
    AdminCfopController,
    ClienteCfopController,
    AdminEscrituracaoFiscalController,
    AdminSpedEfdController,
    ClienteSpedEfdController,
    AdminDestdaController,
    ClienteDestdaController,
    AdminFiscalApuracaoController,
    ClienteFiscalApuracaoController,
    ClienteRegrasFiscaisController,
    AdminRegrasFiscaisController,
    IcmsRegrasController,
    RegrasEstaduaisController,
    PerfilFiscalController,
    AdminSimplesNacionalController,
    ClienteSimplesNacionalController,
  ],
  providers: [
    SimplesBeneficiosService,
    RecuperacaoPortalService,
    ClassificacaoDestinacaoService,
    CertificadoService,
    NfeWizardService,
    SefazConsultaControlService,
    DistribuicaoDfeService,
    DacteService,
    DanfeNfeService,
    NfsePdfService,
    DanfeService,
    FiscalCronService,
    ImportacaoXmlFiscalService,
    ImportacaoChavesFiscalService,
    FiscalItensService,
    CfopService,
    FiscalRuleEngineService,
    FiscalCteService,
    EscrituracaoFiscalService,
    ExclusaoDocumentoFiscalService,
    EfdIcmsIpiService,
    SpedConfiguracaoService,
    SpedApuracaoContextoService,
    SpedInventarioService,
    DestdaService,
    DestdaApuracaoService,
    DestdaConfiguracaoService,
    CiapService,
    DifalEntradaService,
    FiscalGuiasService,
    FiscalEntregasService,
    FiscalPeriodSelectionService,
    EstabelecimentoPerfilService,
    FiscalClosingService,
    FiscalBooksProjectionService,
    OnboardingMatrizService,
    RolloutInventarioService,
    RolloutMetricasService,
    PisCofinsService,
    RegrasFiscaisService,
    RevisaoCfopService,
    RevisaoCfopLoteService,
    RevisaoCfopDecisoesService,
    RevisaoCfopReaplicacaoService,
    FiscalNormativeCatalogService,
    IcmsRegrasService,
    RegrasEstaduaisService,
    SimplesCalculadorService,
    SimplesNacionalService,
    SimplesNacionalRelatorioService,
    FiscalIssLivroService,
  ],
  exports: [
    CertificadoService,
    ImportacaoXmlFiscalService,
    DistribuicaoDfeService,
    FiscalCronService,
    CfopService,
    FiscalRuleEngineService,
    CiapService,
    DifalEntradaService,
    FiscalGuiasService,
    FiscalEntregasService,
    FiscalPeriodSelectionService,
    FiscalClosingService,
    FiscalBooksProjectionService,
    OnboardingMatrizService,
    RolloutInventarioService,
    RolloutMetricasService,
    PisCofinsService,
    FiscalNormativeCatalogService,
    SimplesNacionalService,
    FiscalIssLivroService,
  ],
})
export class FiscalModule {}
