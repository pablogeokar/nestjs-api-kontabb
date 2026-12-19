import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  normalizarModulos,
  temEmissaoNfse,
  MODULO_EMISSAO_NFSE,
  type ClienteModulo,
} from './clientes.modulos';
import { asc, eq, ilike, inArray, like, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { clientes, contadores, user } from '../database/schema';
import { resultRows } from '../common/db-result';
import { AppLogger } from '../common/logger.service';
import { StorageService } from '../storage/storage.service';
import { StorageCleanupService } from '../storage/storage-cleanup.service';
import type { PaginationParams, UserRole } from '../common/types';
import { AuthService } from '../auth/auth.service';
import { CLIENT_PROVISIONAL_PASSWORD, CrmService } from '../crm/crm.service';
import type {
  FonteConsultaCnpj,
  RegimeTributario,
  TipoContribuinteIcms,
} from './clientes.types';
import { resolveApuraIcms } from './clientes.types';

export interface StoredAddress {
  postalCode: string;
  street: string;
  number: string;
  complement: string;
  district: string;
  city: string;
  state: string;
}

export interface StoredCnae {
  code: string;
  description: string;
}

/** Dados do cadastro usados pela DeSTDA e pela EFD (undefined = não alterar). */
interface ClientDeclarationData {
  codigoMunicipioIbge?: string | null;
  nomeFantasia?: string | null;
  responsavelNome?: string | null;
  responsavelCpf?: string | null;
  responsavelCodAssinante?: string | null;
  telefone?: string | null;
  suframa?: string | null;
  nire?: string | null;
}
function normalizeDeclarationData(input: ClientDeclarationData) {
  const text = (value: string | null | undefined) =>
    value?.trim().replace(/\s+/g, ' ') || null;
  const digitsOrNull = (value: string | null | undefined) =>
    value?.replace(/\D/g, '') || null;
  return {
    codigoMunicipioIbge: digitsOrNull(input.codigoMunicipioIbge),
    nomeFantasia: text(input.nomeFantasia),
    responsavelNome: text(input.responsavelNome),
    responsavelCpf: digitsOrNull(input.responsavelCpf),
    responsavelCodAssinante: digitsOrNull(input.responsavelCodAssinante),
    telefone: text(input.telefone),
    suframa: digitsOrNull(input.suframa),
    nire: digitsOrNull(input.nire),
  };
}
interface ExistingClientFiscalConfig {
  tipoPessoa: string;
  regimeTributario: string | null;
  tipoContribuinteIcms: string | null;
  optanteSimplesNacional?: boolean | null;
}

interface ClientFiscalUpdateInput {
  regimeTributario?: RegimeTributario | null;
  apuraIcms?: boolean;
  inscricaoEstadual?: string | null;
  tipoContribuinteIcms?: TipoContribuinteIcms | null;
}

interface ClientSimplesNacionalInput {
  optanteSimplesNacional?: boolean | null;
  simplesNacionalFonte?: FonteConsultaCnpj | null;
}

@Injectable()
export class ClientesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly logger: AppLogger,
    private readonly storage: StorageService,
    private readonly storageCleanup: StorageCleanupService,
    private readonly authService: AuthService,
    private readonly crmService: CrmService,
  ) {}

  async listClients(input: { search: string; pagination: PaginationParams }) {
    const searchDocument = input.search
      .replace(/[^0-9A-Za-z]/g, '')
      .toUpperCase();
    const where = input.search
      ? or(
          ilike(clientes.razaoSocial, `%${input.search}%`),
          ilike(clientes.cnpj, `%${searchDocument}%`),
          ilike(clientes.cpf, `%${searchDocument}%`),
        )
      : undefined;

    const [countResult, rows] = await Promise.all([
      this.database.db
        .select({ count: sql<number>`count(*)` })
        .from(clientes)
        .where(where),
      this.database.db
        .select({
          id: clientes.id,
          tipoPessoa: clientes.tipoPessoa,
          cnpj: clientes.cnpj,
          cpf: clientes.cpf,
          companyName: clientes.razaoSocial,
          emails: clientes.emails,
          cep: clientes.cep,
          logradouro: clientes.logradouro,
          numero: clientes.numero,
          complemento: clientes.complemento,
          bairro: clientes.bairro,
          municipio: clientes.municipio,
          uf: clientes.uf,
          cnaePrincipalCodigo: clientes.cnaePrincipalCodigo,
          cnaePrincipalDescricao: clientes.cnaePrincipalDescricao,
          cnaesSecundarios: clientes.cnaesSecundarios,
          regimeTributario: clientes.regimeTributario,
          regimeCompetencia: clientes.regimeCompetencia,
          dataAberturaCnpj: clientes.dataAberturaCnpj,
          apuraIcms: clientes.apuraIcms,
          inscricaoEstadual: clientes.inscricaoEstadual,
          inscricaoMunicipal: clientes.inscricaoMunicipal,
          codigoMunicipioIbge: clientes.codigoMunicipioIbge,
          nomeFantasia: clientes.nomeFantasia,
          responsavelNome: clientes.responsavelNome,
          responsavelCpf: clientes.responsavelCpf,
          responsavelCodAssinante: clientes.responsavelCodAssinante,
          telefone: clientes.telefone,
          suframa: clientes.suframa,
          nire: clientes.nire,
          tipoContribuinteIcms: clientes.tipoContribuinteIcms,
          optanteSimplesNacional: clientes.optanteSimplesNacional,
          simplesNacionalFonte: clientes.simplesNacionalFonte,
          simplesNacionalConsultadoEm: clientes.simplesNacionalConsultadoEm,
          logoKey: clientes.logoKey,
          isFirstLogin: clientes.primeiroLogin,
          suspenso: clientes.suspenso,
          suspensoEm: clientes.suspensoEm,
          authUserId: clientes.userId,
          createdAt: clientes.criadoEm,
          contadorId: clientes.contadorId,
          modulosHabilitados: clientes.modulosHabilitados,
          contadorNome: contadores.nome,
          certStatus: sql<string | null>`(
            SELECT cd.status FROM certificados_digitais cd
            WHERE cd.cliente_id = clientes.id
              AND cd.status IN ('ATIVO', 'PRESTES_A_EXPIRAR', 'EXPIRADO')
            ORDER BY cd.validade_fim DESC
            LIMIT 1
          )`.as('cert_status'),
          certValidadeFim: sql<string | null>`(
            SELECT cd.validade_fim::text FROM certificados_digitais cd
            WHERE cd.cliente_id = clientes.id
              AND cd.status IN ('ATIVO', 'PRESTES_A_EXPIRAR', 'EXPIRADO')
            ORDER BY cd.validade_fim DESC
            LIMIT 1
          )`.as('cert_validade_fim'),
        })
        .from(clientes)
        .leftJoin(contadores, eq(contadores.id, clientes.contadorId))
        .where(where)
        .orderBy(asc(clientes.razaoSocial))
        .limit(input.pagination.limit)
        .offset(input.pagination.offset),
    ]);

    const data = await Promise.all(
      rows.map(async (client) => ({
        id: client.id,
        tipo_pessoa: client.tipoPessoa,
        cnpj: client.cnpj,
        cpf: client.cpf,
        company_name: client.companyName,
        emails: client.emails ?? [],
        address: this.mapAddress(client),
        primary_activity: client.cnaePrincipalCodigo
          ? {
              code: client.cnaePrincipalCodigo,
              description: client.cnaePrincipalDescricao ?? '',
            }
          : null,
        secondary_activities: this.normalizeStoredCnaes(
          client.cnaesSecundarios,
        ),
        regime_tributario: client.regimeTributario as RegimeTributario | null,
        regime_competencia: client.regimeCompetencia,
        data_abertura_cnpj: client.dataAberturaCnpj,
        apura_icms: client.apuraIcms,
        inscricao_estadual: client.inscricaoEstadual,
        inscricao_municipal: client.inscricaoMunicipal,
        codigo_municipio_ibge: client.codigoMunicipioIbge,
        nome_fantasia: client.nomeFantasia,
        responsavel_nome: client.responsavelNome,
        responsavel_cpf: client.responsavelCpf,
        responsavel_cod_assinante: client.responsavelCodAssinante,
        telefone: client.telefone,
        suframa: client.suframa,
        nire: client.nire,
        tipo_contribuinte_icms:
          client.tipoContribuinteIcms as TipoContribuinteIcms | null,
        optante_simples_nacional: client.optanteSimplesNacional,
        simples_nacional_fonte:
          client.simplesNacionalFonte as FonteConsultaCnpj | null,
        simples_nacional_consultado_em:
          client.simplesNacionalConsultadoEm?.toISOString() ?? null,
        logo_url: client.logoKey
          ? await this.storage.getSignedUrl(client.logoKey)
          : null,
        is_first_login: client.isFirstLogin,
        suspenso: client.suspenso,
        suspenso_em: client.suspensoEm?.toISOString() ?? null,
        auth_user_id: client.authUserId,
        created_at: client.createdAt.toISOString(),
        contador_id: client.contadorId,
        modulos_habilitados: normalizarModulos(client.modulosHabilitados),
        contador_nome: client.contadorNome,
        certificado: client.certStatus
          ? {
              status: client.certStatus as
                'ATIVO' | 'PRESTES_A_EXPIRAR' | 'EXPIRADO',
              validade_fim: client.certValidadeFim!,
            }
          : null,
      })),
    );

    return {
      total: Number(countResult[0]?.count ?? 0),
      data,
    };
  }

  async registerClient(
    input: {
      requestId?: string;
      actorUserId: string;
      tipoPessoa: 'PF' | 'PJ';
      regimeCompetencia?: boolean;
      dataAberturaCnpj?: string | null;
      companyName: string;
      cnpj: string;
      cpf: string;
      emails: string[];
      address?: StoredAddress;
      primaryActivity?: StoredCnae | null;
      secondaryActivities?: StoredCnae[];
      optanteSimplesNacional?: boolean | null;
      simplesNacionalFonte?: FonteConsultaCnpj | null;
      contadorId?: string | null;
      modulosHabilitados?: ClienteModulo[];
      /** Papel do ator; somente ADMIN pode habilitar NFS-e no cadastro. */
      actorRole?: UserRole;
    } & ClientDeclarationData,
  ) {
    if (
      temEmissaoNfse(input.modulosHabilitados) &&
      input.actorRole !== 'ADMIN'
    ) {
      throw new ForbiddenException({
        code: 'NFSE_MODULE_ADMIN_ONLY',
        message:
          'Somente administradores podem habilitar ou desabilitar a emissão de NFS-e.',
      });
    }
    const simplesNacional = this.normalizeSimplesNacionalRegistration(
      input.tipoPessoa,
      input,
    );
    const declaration = normalizeDeclarationData(input);
    const authIdentifier = input.tipoPessoa === 'PF' ? input.cpf : input.cnpj;
    const authEmail = `${authIdentifier}@kontabb.local`;
    const hashedPassword = await this.authService.hashPassword(
      CLIENT_PROVISIONAL_PASSWORD,
    );
    const authUserId = crypto.randomUUID();
    const contadorId = await this.resolveContadorId(input.contadorId);

    try {
      // Create auth user + account directly (matching better-auth structure)
      const emails = this.textArray(input.emails);
      const cnpjValue = input.tipoPessoa === 'PF' ? input.cpf : input.cnpj;
      const cpfValue = input.tipoPessoa === 'PF' ? input.cpf : null;
      const secondaryActivities = JSON.stringify(
        input.secondaryActivities ?? [],
      );
      const result = await this.database.db.execute(sql`
        WITH inserted_user AS (
          INSERT INTO "user" (id, name, email, email_verified, role, created_at, updated_at)
          VALUES (${authUserId}, ${input.companyName}, ${authEmail}, false, 'CLIENTE', now(), now())
          RETURNING id
        ),
        inserted_account AS (
          INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
          SELECT
            gen_random_uuid()::text,
            id,
            'credential',
            id,
            ${hashedPassword},
            now(),
            now()
          FROM inserted_user
          RETURNING user_id
        ),
        inserted_client AS (
          INSERT INTO clientes (
            tipo_pessoa, razao_social, cnpj, cpf, emails,
            cep, logradouro, numero, complemento, bairro, municipio, uf,
            cnae_principal_codigo, cnae_principal_descricao, cnaes_secundarios,
            regime_tributario, regime_competencia, data_abertura_cnpj, apura_icms, optante_simples_nacional,
            simples_nacional_fonte, simples_nacional_consultado_em,
            codigo_municipio_ibge, nome_fantasia, responsavel_nome, responsavel_cpf, responsavel_cod_assinante,
            telefone, suframa, nire,
            primeiro_login, user_id, contador_id, modulos_habilitados
          )
          SELECT
            ${input.tipoPessoa}, ${input.companyName}, ${cnpjValue}, ${cpfValue}, ${emails},
            ${this.nullableText(input.address?.postalCode)},
            ${this.nullableText(input.address?.street)},
            ${this.nullableText(input.address?.number)},
            ${this.nullableText(input.address?.complement)},
            ${this.nullableText(input.address?.district)},
            ${this.nullableText(input.address?.city)},
            ${this.nullableText(input.address?.state)},
            ${this.nullableText(input.primaryActivity?.code)},
            ${this.nullableText(input.primaryActivity?.description)},
            ${secondaryActivities}::jsonb,
            ${simplesNacional.regimeTributario}::text,
            ${input.regimeCompetencia ?? true}::boolean,
            ${input.dataAberturaCnpj ?? null}::date,
            ${simplesNacional.apuraIcms}::boolean,
            ${simplesNacional.optanteSimplesNacional}::boolean,
            ${simplesNacional.simplesNacionalFonte}::text,
            CASE WHEN ${simplesNacional.optanteSimplesNacional}::boolean IS NULL THEN NULL ELSE now() END,
            ${declaration.codigoMunicipioIbge}::text,
            ${declaration.nomeFantasia}::text,
            ${declaration.responsavelNome}::text,
            ${declaration.responsavelCpf}::text,
            ${declaration.responsavelCodAssinante}::text,
            ${declaration.telefone}::text,
            ${declaration.suframa}::text,
            ${declaration.nire}::text,
            true, id, ${contadorId}::uuid, ${JSON.stringify(normalizarModulos(input.modulosHabilitados))}::jsonb
          FROM inserted_user
          RETURNING id
        ),
        audit_event AS (
          INSERT INTO eventos_auditoria (ator_user_id, acao, entidade_tipo, entidade_id, dados)
          SELECT ${input.actorUserId}, 'CLIENTE_CRIADO', 'CLIENTE', id::text,
            jsonb_build_object(
              'tipoPessoa', ${input.tipoPessoa}::text,
              'regimeCompetencia', ${input.regimeCompetencia ?? true}::boolean,
              'optanteSimplesNacional', ${simplesNacional.optanteSimplesNacional}::boolean,
              'simplesNacionalFonte', ${simplesNacional.simplesNacionalFonte}::text,
              'emissaoNfse', ${temEmissaoNfse(input.modulosHabilitados)}::boolean
            )
          FROM inserted_client
          RETURNING id
        )
        SELECT id::text AS client_id FROM inserted_client
      `);

      const clientId = resultRows<{ client_id: string }>(result)[0]?.client_id;
      if (!clientId) throw new Error('CLIENT_INSERT_FAILED');

      this.enviarEmailBoasVindasAutomaticamente({
        clienteId: clientId,
        clientName: input.companyName,
        emails: input.emails,
        tipoPessoa: input.tipoPessoa,
        cnpj: cnpjValue,
        cpf: cpfValue,
        requestId: input.requestId,
        actorUserId: input.actorUserId,
      });

      return { ok: true as const, clientId };
    } catch (error: any) {
      this.logger.error('client_creation_failed', error, {
        requestId: input.requestId,
        userId: input.actorUserId,
        operation: 'client_creation',
      });
      if (this.isUniqueViolation(error)) {
        return { ok: false as const, code: 'DUPLICATE' };
      }
      return { ok: false as const, code: 'DATABASE_FAILED' };
    }
  }

  async updateClient(
    input: {
      clientId: string;
      actorUserId: string;
      companyName?: string;
      emails?: string[];
      address?: StoredAddress;
      primaryActivity?: StoredCnae | null;
      secondaryActivities?: StoredCnae[];
      regimeTributario?: RegimeTributario | null;
      regimeCompetencia?: boolean;
      dataAberturaCnpj?: string | null;
      apuraIcms?: boolean;
      inscricaoEstadual?: string | null;
      inscricaoMunicipal?: string | null;
      tipoContribuinteIcms?: TipoContribuinteIcms | null;
      optanteSimplesNacional?: boolean | null;
      simplesNacionalFonte?: FonteConsultaCnpj | null;
      contadorId?: string | null;
      modulosHabilitados?: ClienteModulo[];
      /** Papel do ator; somente ADMIN altera o opt-in de NFS-e. */
      actorRole?: UserRole;
    } & ClientDeclarationData,
  ) {
    if (input.contadorId) await this.assertContador(input.contadorId);
    const existingRows = await this.database.db
      .select({
        tipoPessoa: clientes.tipoPessoa,
        regimeTributario: clientes.regimeTributario,
        tipoContribuinteIcms: clientes.tipoContribuinteIcms,
        optanteSimplesNacional: clientes.optanteSimplesNacional,
        modulosHabilitados: clientes.modulosHabilitados,
      })
      .from(clientes)
      .where(eq(clientes.id, input.clientId))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return false;
    const nfseAnterior = temEmissaoNfse(existing.modulosHabilitados);
    const nfseNova =
      input.modulosHabilitados !== undefined
        ? temEmissaoNfse(input.modulosHabilitados)
        : nfseAnterior;
    const nfseAlterada = nfseAnterior !== nfseNova;
    if (nfseAlterada && input.actorRole !== 'ADMIN') {
      throw new ForbiddenException({
        code: 'NFSE_MODULE_ADMIN_ONLY',
        message:
          'Somente administradores podem habilitar ou desabilitar a emissão de NFS-e.',
      });
    }

    const simplesNacionalUpdate = this.normalizeSimplesNacionalUpdate(
      existing,
      input,
    );
    const fiscalUpdate = this.normalizeFiscalUpdate(
      existing,
      simplesNacionalUpdate.fiscalInput,
    );
    const emails = input.emails
      ? this.textArray(input.emails)
      : sql`NULL::text[]`;
    const hasAddress = input.address !== undefined;
    const hasPrimaryActivity = input.primaryActivity !== undefined;
    const hasSecondaryActivities = input.secondaryActivities !== undefined;
    const hasContadorId = input.contadorId !== undefined;
    const hasModulos = input.modulosHabilitados !== undefined;
    const modulosHabilitados = JSON.stringify(
      normalizarModulos(input.modulosHabilitados),
    );
    // Garantia atômica: quem não é ADMIN preserva o opt-in de NFS-e que está
    // no banco no momento da gravação, mesmo sob edição concorrente.
    const preservarNfseDoBanco = input.actorRole !== 'ADMIN';
    const hasDataAbertura = input.dataAberturaCnpj !== undefined;
    const hasInscricaoMunicipal = input.inscricaoMunicipal !== undefined;
    const inscricaoMunicipal =
      input.inscricaoMunicipal?.trim().toUpperCase() || null;
    if (existing.tipoPessoa === 'PF' && inscricaoMunicipal) {
      throw new BadRequestException(
        'Pessoa Física não possui inscrição municipal.',
      );
    }
    const declaration = normalizeDeclarationData(input);
    const secondaryActivities = JSON.stringify(input.secondaryActivities ?? []);
    const result = await this.database.db.execute(sql`
      WITH updated_client AS (
        UPDATE clientes
        SET
          razao_social = COALESCE(${input.companyName ?? null}::text, razao_social),
          emails = COALESCE(${emails}, emails),
          cep = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.postalCode)} ELSE cep END,
          logradouro = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.street)} ELSE logradouro END,
          numero = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.number)} ELSE numero END,
          complemento = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.complement)} ELSE complemento END,
          bairro = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.district)} ELSE bairro END,
          municipio = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.city)} ELSE municipio END,
          uf = CASE WHEN ${hasAddress} THEN ${this.nullableText(input.address?.state)} ELSE uf END,
          cnae_principal_codigo = CASE WHEN ${hasPrimaryActivity} THEN ${this.nullableText(input.primaryActivity?.code)} ELSE cnae_principal_codigo END,
          cnae_principal_descricao = CASE WHEN ${hasPrimaryActivity} THEN ${this.nullableText(input.primaryActivity?.description)} ELSE cnae_principal_descricao END,
          cnaes_secundarios = CASE WHEN ${hasSecondaryActivities} THEN ${secondaryActivities}::jsonb ELSE cnaes_secundarios END,
          regime_tributario = CASE WHEN ${fiscalUpdate.writeRegimeTributario} THEN ${fiscalUpdate.regimeTributario}::text ELSE regime_tributario END,
          regime_competencia = COALESCE(${input.regimeCompetencia ?? null}::boolean, regime_competencia),
          data_abertura_cnpj = CASE WHEN ${hasDataAbertura} THEN ${input.dataAberturaCnpj ?? null}::date ELSE data_abertura_cnpj END,
          apura_icms = CASE WHEN ${fiscalUpdate.writeApuraIcms} THEN ${fiscalUpdate.apuraIcms}::boolean ELSE apura_icms END,
          inscricao_estadual = CASE WHEN ${fiscalUpdate.writeInscricaoEstadual} THEN ${fiscalUpdate.inscricaoEstadual}::text ELSE inscricao_estadual END,
          inscricao_municipal = CASE WHEN ${hasInscricaoMunicipal} THEN ${inscricaoMunicipal}::text ELSE inscricao_municipal END,
          codigo_municipio_ibge = CASE WHEN ${input.codigoMunicipioIbge !== undefined} THEN ${declaration.codigoMunicipioIbge}::text ELSE codigo_municipio_ibge END,
          nome_fantasia = CASE WHEN ${input.nomeFantasia !== undefined} THEN ${declaration.nomeFantasia}::text ELSE nome_fantasia END,
          responsavel_nome = CASE WHEN ${input.responsavelNome !== undefined} THEN ${declaration.responsavelNome}::text ELSE responsavel_nome END,
          responsavel_cpf = CASE WHEN ${input.responsavelCpf !== undefined} THEN ${declaration.responsavelCpf}::text ELSE responsavel_cpf END,
          responsavel_cod_assinante = CASE WHEN ${input.responsavelCodAssinante !== undefined} THEN ${declaration.responsavelCodAssinante}::text ELSE responsavel_cod_assinante END,
          telefone = CASE WHEN ${input.telefone !== undefined} THEN ${declaration.telefone}::text ELSE telefone END,
          suframa = CASE WHEN ${input.suframa !== undefined} THEN ${declaration.suframa}::text ELSE suframa END,
          nire = CASE WHEN ${input.nire !== undefined} THEN ${declaration.nire}::text ELSE nire END,
          tipo_contribuinte_icms = CASE WHEN ${fiscalUpdate.writeTipoContribuinteIcms} THEN ${fiscalUpdate.tipoContribuinteIcms}::text ELSE tipo_contribuinte_icms END,
          optante_simples_nacional = CASE WHEN ${simplesNacionalUpdate.writeConsultation} THEN ${simplesNacionalUpdate.optanteSimplesNacional}::boolean ELSE optante_simples_nacional END,
          simples_nacional_fonte = CASE WHEN ${simplesNacionalUpdate.writeConsultation} THEN ${simplesNacionalUpdate.simplesNacionalFonte}::text ELSE simples_nacional_fonte END,
          simples_nacional_consultado_em = CASE
            WHEN ${simplesNacionalUpdate.writeConsultation} AND ${simplesNacionalUpdate.optanteSimplesNacional}::boolean IS NULL THEN NULL
            WHEN ${simplesNacionalUpdate.writeConsultation} THEN now()
            ELSE simples_nacional_consultado_em
          END,
          contador_id = CASE WHEN ${hasContadorId} THEN ${input.contadorId ?? null}::uuid ELSE contador_id END,
          modulos_habilitados = CASE WHEN ${hasModulos} THEN (
            SELECT COALESCE(jsonb_agg(m ORDER BY ord), '[]'::jsonb)
            FROM (
              SELECT m, ord FROM jsonb_array_elements_text(${modulosHabilitados}::jsonb) WITH ORDINALITY AS t(m, ord)
              WHERE m <> ${MODULO_EMISSAO_NFSE} OR NOT ${preservarNfseDoBanco}
              UNION ALL
              SELECT ${MODULO_EMISSAO_NFSE}, 99
              WHERE ${preservarNfseDoBanco} AND modulos_habilitados ? ${MODULO_EMISSAO_NFSE}
            ) x
          ) ELSE modulos_habilitados END
        WHERE id = ${input.clientId}::uuid
        RETURNING id
      ),
      audit_event AS (
        INSERT INTO eventos_auditoria (ator_user_id, acao, entidade_tipo, entidade_id, dados)
        SELECT ${input.actorUserId}, 'CLIENTE_ATUALIZADO', 'CLIENTE', id::text,
          (
            CASE WHEN ${simplesNacionalUpdate.writeConsultation} THEN jsonb_build_object(
              'consultaSimplesAtualizada', true,
              'optanteSimplesNacional', ${simplesNacionalUpdate.optanteSimplesNacional}::boolean,
              'simplesNacionalFonte', ${simplesNacionalUpdate.simplesNacionalFonte}::text
            ) ELSE '{}'::jsonb END
          )
          -- Rastreabilidade da resolução de apuraIcms (R6.2): quando o valor é
          -- escrito, registra o valor resolvido e a ORIGEM da decisão, de modo
          -- que a derivação seja auditável e nunca silenciosa.
          || (
            CASE WHEN ${fiscalUpdate.writeApuraIcms} THEN jsonb_build_object(
              'apuraIcms', ${fiscalUpdate.apuraIcms}::boolean,
              'apuraIcmsOrigem', ${fiscalUpdate.apuraIcmsOrigem}::text
            ) ELSE '{}'::jsonb END
          )
          || (
            CASE WHEN ${input.regimeCompetencia !== undefined} THEN jsonb_build_object(
              'regimeCompetencia', ${input.regimeCompetencia ?? null}::boolean
            ) ELSE '{}'::jsonb END
          )
          || (
            CASE WHEN ${hasDataAbertura} THEN jsonb_build_object(
              'dataAberturaCnpj', ${input.dataAberturaCnpj ?? null}::text
            ) ELSE '{}'::jsonb END
          )
          || (
            CASE WHEN ${nfseAlterada} THEN jsonb_build_object(
              'modulo', ${MODULO_EMISSAO_NFSE}::text,
              'emissaoNfseAnterior', ${nfseAnterior}::boolean,
              'emissaoNfseNova', ${nfseNova}::boolean
            ) ELSE '{}'::jsonb END
          )
        FROM updated_client
        RETURNING id
      )
      SELECT EXISTS (SELECT 1 FROM updated_client) AS updated
    `);
    return Boolean(resultRows<{ updated: boolean }>(result)[0]?.updated);
  }

  async deleteClient(input: {
    requestId?: string;
    clientId: string;
    actorUserId: string;
  }) {
    const result = await this.database.db.transaction(async (tx) => {
      // Acquire the parent lock before the deletion statement gets its snapshot.
      // This includes a photo committed while we were waiting for an upload.
      await tx
        .select({ id: clientes.id })
        .from(clientes)
        .where(eq(clientes.id, input.clientId))
        .for('update');
      return tx.execute(sql`
      WITH target_client AS MATERIALIZED (
        SELECT id, user_id, razao_social FROM clientes WHERE id = ${input.clientId}::uuid FOR UPDATE
      ),
      target_files AS MATERIALIZED (
        SELECT d.id, d.arquivo_key, d.comprovante_key
        FROM guias d INNER JOIN target_client c ON c.id = d.cliente_id
      ),
      target_photos AS MATERIALIZED (
        SELECT f.id, f.foto_key FROM funcionarios_rh f
        INNER JOIN target_client c ON c.id = f.cliente_id
        WHERE f.foto_key IS NOT NULL
      ),
      deleted_client AS (
        DELETE FROM clientes c USING target_client target WHERE c.id = target.id
        RETURNING c.id, c.user_id, c.razao_social
      ),
      deleted_user AS (
        DELETE FROM "user" u USING deleted_client client WHERE u.id = client.user_id RETURNING u.id
      ),
      candidate_keys AS (
        SELECT id, arquivo_key AS object_key FROM target_files
        UNION ALL
        SELECT id, comprovante_key FROM target_files WHERE comprovante_key IS NOT NULL
      ),
      cleanup_jobs AS (
        INSERT INTO storage_cleanup_jobs (object_key, entidade_tipo, entidade_id)
        SELECT keys.object_key, keys.entidade_tipo, keys.id::text FROM (
          SELECT id, object_key, 'DOCUMENTO' AS entidade_tipo FROM candidate_keys
          UNION ALL
          SELECT id, foto_key, 'FUNCIONARIO_FOTO' FROM target_photos
        ) keys
        WHERE EXISTS (SELECT 1 FROM deleted_client)
        ON CONFLICT (object_key) DO NOTHING
        RETURNING id
      ),
      audit_event AS (
        INSERT INTO eventos_auditoria (ator_user_id, acao, entidade_tipo, entidade_id, dados)
        SELECT ${input.actorUserId}, 'CLIENTE_EXCLUIDO', 'CLIENTE', id::text,
          jsonb_build_object('razaoSocial', razao_social, 'authUserRemovido', user_id IS NOT NULL, 'motivo', 'EXCLUSAO_ADMINISTRATIVA')
        FROM deleted_client
        RETURNING id
      )
      SELECT
        EXISTS (SELECT 1 FROM deleted_client) AS deleted,
        COALESCE((SELECT array_agg(id::text) FROM cleanup_jobs), ARRAY[]::text[]) AS job_ids
    `);
    });

    const row = resultRows<{ deleted: boolean; job_ids: string[] | null }>(
      result,
    )[0];
    if (!row?.deleted) return { deleted: false, cleanupPending: 0 };

    const cleanup = await this.storageCleanup.processJobs(row.job_ids ?? [], {
      requestId: input.requestId,
      userId: input.actorUserId,
      trigger: 'deletion',
    });
    return { deleted: true, cleanupPending: cleanup.failed };
  }

  async getClientForUser(userId: string) {
    const result = await this.database.db
      .select({
        id: clientes.id,
        companyName: clientes.razaoSocial,
        cnpj: clientes.cnpj,
        uf: clientes.uf,
        primeiroLogin: clientes.primeiroLogin,
        suspenso: clientes.suspenso,
        regimeTributario: clientes.regimeTributario,
        regimeCompetencia: clientes.regimeCompetencia,
        dataAberturaCnpj: clientes.dataAberturaCnpj,
        apuraIcms: clientes.apuraIcms,
        inscricaoEstadual: clientes.inscricaoEstadual,
        tipoContribuinteIcms: clientes.tipoContribuinteIcms,
        optanteSimplesNacional: clientes.optanteSimplesNacional,
        simplesNacionalFonte: clientes.simplesNacionalFonte,
        simplesNacionalConsultadoEm: clientes.simplesNacionalConsultadoEm,
        modulosHabilitados: clientes.modulosHabilitados,
      })
      .from(clientes)
      .where(eq(clientes.userId, userId))
      .limit(1);
    return result[0];
  }

  /**
   * Returns the first real email from the clientes.emails array for a given user.
   * Used by the password-reset flow to resolve a deliverable address
   * when the auth email is a non-routable @kontabb.local placeholder.
   */
  async getClientEmailByUserId(userId: string): Promise<string | null> {
    const result = await this.database.db
      .select({ emails: clientes.emails })
      .from(clientes)
      .where(eq(clientes.userId, userId))
      .limit(1);

    const emails = result[0]?.emails;
    return emails && emails.length > 0 ? emails[0] : null;
  }

  /**
   * Returns the primeiroLogin flag for a client user.
   * Used by auth endpoints to inform the frontend about first-login state.
   */
  async isFirstLogin(userId: string): Promise<boolean> {
    const result = await this.database.db
      .select({ primeiroLogin: clientes.primeiroLogin })
      .from(clientes)
      .where(eq(clientes.userId, userId))
      .limit(1);
    return result[0]?.primeiroLogin ?? false;
  }

  /**
   * Returns whether the client bound to the given auth user is suspended.
   * Used by the auth endpoints to surface a suspended flag to the frontend.
   */
  async isClientSuspended(userId: string): Promise<boolean> {
    const result = await this.database.db
      .select({ suspenso: clientes.suspenso })
      .from(clientes)
      .where(eq(clientes.userId, userId))
      .limit(1);
    return result[0]?.suspenso ?? false;
  }

  /**
   * Suspend or reactivate a client. When suspended the client is blocked from
   * the client area and stops receiving e-mail notifications. Keeps the
   * suspenso/suspenso_em pair coherent and writes an audit event.
   */
  async setClientSuspension(input: {
    clientId: string;
    actorUserId: string;
    suspenso: boolean;
  }): Promise<boolean> {
    const acao = input.suspenso ? 'CLIENTE_SUSPENSO' : 'CLIENTE_REATIVADO';
    return this.database.db.transaction(async (tx) => {
      const result = await tx.execute(sql`
      WITH updated_client AS (
        UPDATE clientes
        SET
          suspenso = ${input.suspenso}::boolean,
          suspenso_em = CASE WHEN ${input.suspenso}::boolean THEN now() ELSE NULL END
        WHERE id = ${input.clientId}::uuid
          AND suspenso IS DISTINCT FROM ${input.suspenso}::boolean
        RETURNING id, razao_social,user_id
      ),
      audit_event AS (
        INSERT INTO eventos_auditoria (ator_user_id, acao, entidade_tipo, entidade_id, dados)
        SELECT ${input.actorUserId}, ${acao}, 'CLIENTE', id::text,
          jsonb_build_object('razaoSocial', razao_social, 'suspenso', ${input.suspenso}::boolean)
        FROM updated_client
        RETURNING id
      )
      SELECT EXISTS (
        SELECT 1 FROM clientes WHERE id = ${input.clientId}::uuid
      ) AS exists,
      (SELECT user_id FROM updated_client) AS "userId"
    `);
      const row = resultRows<{ exists: boolean; userId: string | null }>(
        result,
      )[0];
      // Transições invalidam o acesso anterior. Repetir o mesmo estado é idempotente.
      if (row?.userId)
        await this.authService.invalidateAccountAccess(tx, row.userId);
      return Boolean(row?.exists);
    });
  }

  async getClientSummary(clientId: string) {
    const result = await this.database.db
      .select({
        id: clientes.id,
        portalUserName: user.name,
        tipoPessoa: clientes.tipoPessoa,
        cnpj: clientes.cnpj,
        cpf: clientes.cpf,
        razaoSocial: clientes.razaoSocial,
        cep: clientes.cep,
        logradouro: clientes.logradouro,
        numero: clientes.numero,
        complemento: clientes.complemento,
        bairro: clientes.bairro,
        municipio: clientes.municipio,
        uf: clientes.uf,
        cnaePrincipalCodigo: clientes.cnaePrincipalCodigo,
        cnaePrincipalDescricao: clientes.cnaePrincipalDescricao,
        cnaesSecundarios: clientes.cnaesSecundarios,
        regimeTributario: clientes.regimeTributario,
        regimeCompetencia: clientes.regimeCompetencia,
        dataAberturaCnpj: clientes.dataAberturaCnpj,
        apuraIcms: clientes.apuraIcms,
        inscricaoEstadual: clientes.inscricaoEstadual,
        inscricaoMunicipal: clientes.inscricaoMunicipal,
        codigoMunicipioIbge: clientes.codigoMunicipioIbge,
        nomeFantasia: clientes.nomeFantasia,
        responsavelNome: clientes.responsavelNome,
        responsavelCpf: clientes.responsavelCpf,
        responsavelCodAssinante: clientes.responsavelCodAssinante,
        telefone: clientes.telefone,
        suframa: clientes.suframa,
        nire: clientes.nire,
        tipoContribuinteIcms: clientes.tipoContribuinteIcms,
        optanteSimplesNacional: clientes.optanteSimplesNacional,
        simplesNacionalFonte: clientes.simplesNacionalFonte,
        simplesNacionalConsultadoEm: clientes.simplesNacionalConsultadoEm,
        logoKey: clientes.logoKey,
        suspenso: clientes.suspenso,
        suspensoEm: clientes.suspensoEm,
        contadorId: clientes.contadorId,
        modulosHabilitados: clientes.modulosHabilitados,
        contadorNome: contadores.nome,
      })
      .from(clientes)
      .leftJoin(contadores, eq(contadores.id, clientes.contadorId))
      .leftJoin(user, eq(clientes.userId, user.id))
      .where(eq(clientes.id, clientId))
      .limit(1);
    const client = result[0];
    if (!client) return undefined;
    return {
      id: client.id,
      portal_user_name: client.portalUserName,
      tipo_pessoa: client.tipoPessoa,
      cnpj: client.cnpj,
      cpf: client.cpf,
      company_name: client.razaoSocial,
      address: this.mapAddress(client),
      primary_activity: client.cnaePrincipalCodigo
        ? {
            code: client.cnaePrincipalCodigo,
            description: client.cnaePrincipalDescricao ?? '',
          }
        : null,
      secondary_activities: this.normalizeStoredCnaes(client.cnaesSecundarios),
      regime_tributario: client.regimeTributario as RegimeTributario | null,
      regime_competencia: client.regimeCompetencia,
      data_abertura_cnpj: client.dataAberturaCnpj,
      apura_icms: client.apuraIcms,
      inscricao_estadual: client.inscricaoEstadual,
      inscricao_municipal: client.inscricaoMunicipal,
      codigo_municipio_ibge: client.codigoMunicipioIbge,
      nome_fantasia: client.nomeFantasia,
      responsavel_nome: client.responsavelNome,
      responsavel_cpf: client.responsavelCpf,
      responsavel_cod_assinante: client.responsavelCodAssinante,
      telefone: client.telefone,
      suframa: client.suframa,
      nire: client.nire,
      tipo_contribuinte_icms:
        client.tipoContribuinteIcms as TipoContribuinteIcms | null,
      optante_simples_nacional: client.optanteSimplesNacional,
      simples_nacional_fonte:
        client.simplesNacionalFonte as FonteConsultaCnpj | null,
      simples_nacional_consultado_em:
        client.simplesNacionalConsultadoEm?.toISOString() ?? null,
      logo_url: client.logoKey
        ? await this.storage.getSignedUrl(client.logoKey)
        : null,
      suspenso: client.suspenso,
      suspenso_em: client.suspensoEm?.toISOString() ?? null,
      contador_id: client.contadorId,
      modulos_habilitados: normalizarModulos(client.modulosHabilitados),
      contador_nome: client.contadorNome,
    };
  }

  async findClientForUpload(identifier: string) {
    if (
      identifier.length !== 14 &&
      identifier.length !== 11 &&
      identifier.length !== 8
    ) {
      return undefined;
    }
    const where =
      identifier.length === 11
        ? eq(clientes.cpf, identifier)
        : identifier.length === 14
          ? eq(clientes.cnpj, identifier)
          : like(clientes.cnpj, `${identifier}%`);
    const result = await this.database.db
      .select({
        id: clientes.id,
        cnpj: clientes.cnpj,
        razaoSocial: clientes.razaoSocial,
        emails: clientes.emails,
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
        suspenso: clientes.suspenso,
      })
      .from(clientes)
      .where(where)
      .limit(1);
    return result[0];
  }

  async findRegisteredCnpjs(cnpjs: string[]) {
    const fullCnpjs = cnpjs.filter((c) => c.length === 14);
    const rootCnpjs = cnpjs.filter((c) => c.length === 8);
    const fullRows = (
      fullCnpjs.length
        ? await this.database.db
            .select({ cnpj: clientes.cnpj })
            .from(clientes)
            .where(inArray(clientes.cnpj, fullCnpjs))
        : []
    ) as Array<{ cnpj: string }>;
    const rootExpr = sql<string>`substring(${clientes.cnpj}, 1, 8)`;
    const rootRows = rootCnpjs.length
      ? await this.database.db
          .selectDistinct({ root: rootExpr })
          .from(clientes)
          .where(inArray(rootExpr, rootCnpjs))
      : [];
    const registeredRoots = new Set(rootRows.map((row) => row.root));
    return new Set([
      ...fullRows.map((r) => r.cnpj),
      ...rootCnpjs.filter((root) => registeredRoots.has(root)),
    ]);
  }

  async uploadLogo(input: {
    clientId: string;
    actorUserId: string;
    bytes: Buffer;
    mimeType: string;
    extension: string;
  }): Promise<{ ok: true; logoUrl: string } | { ok: false; code: string }> {
    // Check client exists and get current logo_key
    const existing = await this.database.db
      .select({
        id: clientes.id,
        logoKey: clientes.logoKey,
        cnpj: clientes.cnpj,
        cpf: clientes.cpf,
        tipoPessoa: clientes.tipoPessoa,
      })
      .from(clientes)
      .where(eq(clientes.id, input.clientId))
      .limit(1);
    if (!existing[0]) return { ok: false, code: 'NOT_FOUND' };

    const oldLogoKey = existing[0].logoKey;
    const cnpjCpf =
      existing[0].tipoPessoa === 'PF' && existing[0].cpf
        ? // CPF saneado para dígitos antes de virar segmento de chave R2
          // (transparente para o formato numérico já armazenado).
          existing[0].cpf.replace(/\D/g, '')
        : existing[0].cnpj;
    const newKey = this.storage.logoObjectKey({
      cnpjCpf,
      extension: input.extension,
    });

    try {
      await this.storage.upload(newKey, input.bytes, input.mimeType);

      await this.database.db
        .update(clientes)
        .set({ logoKey: newKey })
        .where(eq(clientes.id, input.clientId));

      // Clean up old logo if key changed (e.g., different extension)
      if (oldLogoKey && oldLogoKey !== newKey) {
        try {
          await this.storage.delete(oldLogoKey);
        } catch {
          // non-critical, old file will be orphaned
        }
      }

      const logoUrl = await this.storage.getSignedUrl(newKey);
      return { ok: true, logoUrl };
    } catch (error) {
      this.logger.error('logo_upload_failed', error, {
        userId: input.actorUserId,
        entityType: 'CLIENTE',
        entityId: input.clientId,
        operation: 'logo_upload',
      });
      return { ok: false, code: 'STORAGE_FAILED' };
    }
  }

  async deleteLogo(input: {
    clientId: string;
    actorUserId: string;
  }): Promise<{ ok: true } | { ok: false; code: string }> {
    const existing = await this.database.db
      .select({ id: clientes.id, logoKey: clientes.logoKey })
      .from(clientes)
      .where(eq(clientes.id, input.clientId))
      .limit(1);
    if (!existing[0]) return { ok: false, code: 'NOT_FOUND' };
    if (!existing[0].logoKey) return { ok: true }; // no logo to delete

    const logoKey = existing[0].logoKey;

    await this.database.db
      .update(clientes)
      .set({ logoKey: null })
      .where(eq(clientes.id, input.clientId));

    try {
      await this.storage.delete(logoKey);
    } catch {
      // non-critical
    }

    return { ok: true };
  }

  async getLogoUrl(clientId: string): Promise<string | null> {
    const result = await this.database.db
      .select({ logoKey: clientes.logoKey })
      .from(clientes)
      .where(eq(clientes.id, clientId))
      .limit(1);
    const logoKey = result[0]?.logoKey;
    if (!logoKey) return null;
    return this.storage.getSignedUrl(logoKey);
  }

  private normalizeSimplesNacionalRegistration(
    tipoPessoa: 'PF' | 'PJ',
    input: ClientSimplesNacionalInput,
  ) {
    const optanteSimplesNacional = input.optanteSimplesNacional ?? null;
    const simplesNacionalFonte = input.simplesNacionalFonte ?? null;

    if (tipoPessoa === 'PF' && optanteSimplesNacional !== null) {
      throw new BadRequestException(
        'Pessoa Física não possui opção pelo Simples Nacional.',
      );
    }
    if (optanteSimplesNacional === null && simplesNacionalFonte !== null) {
      throw new BadRequestException(
        'A fonte só pode ser informada com um resultado da consulta do Simples Nacional.',
      );
    }
    if (optanteSimplesNacional !== null && simplesNacionalFonte === null) {
      throw new BadRequestException(
        'A fonte da consulta do Simples Nacional é obrigatória.',
      );
    }

    const regimeTributario = optanteSimplesNacional
      ? ('SIMPLES_NACIONAL' as const)
      : null;
    // No cadastro inicial não há valor informado de apuraIcms: a resolução é
    // feita pelo resolvedor explícito (origem documentada), não por um default
    // oculto. Para Simples/sem regime o resultado é não apurar (R6.2).
    const { apuraIcms } = resolveApuraIcms({ regimeTributario });

    return {
      regimeTributario,
      apuraIcms,
      optanteSimplesNacional,
      simplesNacionalFonte,
    };
  }

  private normalizeSimplesNacionalUpdate(
    existing: ExistingClientFiscalConfig,
    input: ClientFiscalUpdateInput & ClientSimplesNacionalInput,
  ) {
    const writeConsultation = input.optanteSimplesNacional !== undefined;

    if (!writeConsultation && input.simplesNacionalFonte !== undefined) {
      throw new BadRequestException(
        'O resultado da consulta do Simples Nacional deve acompanhar a fonte.',
      );
    }
    if (!writeConsultation) {
      if (
        input.regimeTributario !== undefined &&
        existing.optanteSimplesNacional === true &&
        input.regimeTributario !== 'SIMPLES_NACIONAL'
      ) {
        throw new BadRequestException(
          'Consulte novamente o Simples Nacional antes de alterar este regime.',
        );
      }
      if (
        input.regimeTributario === 'SIMPLES_NACIONAL' &&
        existing.optanteSimplesNacional === false
      ) {
        throw new BadRequestException(
          'Consulte novamente o Simples Nacional antes de selecionar este regime.',
        );
      }
      return {
        writeConsultation: false,
        optanteSimplesNacional: null,
        simplesNacionalFonte: null,
        fiscalInput: input,
      };
    }

    const optanteSimplesNacional = input.optanteSimplesNacional ?? null;
    const simplesNacionalFonte = input.simplesNacionalFonte ?? null;
    if (existing.tipoPessoa === 'PF' && optanteSimplesNacional !== null) {
      throw new BadRequestException(
        'Pessoa Física não possui opção pelo Simples Nacional.',
      );
    }
    if (optanteSimplesNacional === null && simplesNacionalFonte !== null) {
      throw new BadRequestException(
        'A fonte só pode ser informada com um resultado da consulta do Simples Nacional.',
      );
    }
    if (optanteSimplesNacional !== null && simplesNacionalFonte === null) {
      throw new BadRequestException(
        'A fonte da consulta do Simples Nacional é obrigatória.',
      );
    }

    const fiscalInput: ClientFiscalUpdateInput = { ...input };
    if (optanteSimplesNacional === true) {
      fiscalInput.regimeTributario = 'SIMPLES_NACIONAL';
      fiscalInput.apuraIcms = false;
    } else if (optanteSimplesNacional === false) {
      const effectiveRegime =
        input.regimeTributario === undefined
          ? existing.regimeTributario
          : input.regimeTributario;
      if (effectiveRegime === 'SIMPLES_NACIONAL') {
        fiscalInput.regimeTributario = null;
        fiscalInput.apuraIcms = false;
      }
    }

    return {
      writeConsultation: true,
      optanteSimplesNacional,
      simplesNacionalFonte,
      fiscalInput,
    };
  }

  private normalizeFiscalUpdate(
    existing: ExistingClientFiscalConfig,
    input: ClientFiscalUpdateInput,
  ) {
    const writeRegimeTributario = input.regimeTributario !== undefined;
    const writeTipoContribuinteIcms = input.tipoContribuinteIcms !== undefined;
    const hasInscricaoEstadual = input.inscricaoEstadual !== undefined;
    const inscricaoEstadual =
      input.inscricaoEstadual?.trim().toUpperCase() || null;

    if (existing.tipoPessoa === 'PF') {
      if (input.regimeTributario != null) {
        throw new BadRequestException(
          'Pessoa Física não possui regime tributário.',
        );
      }
      if (
        input.apuraIcms === true ||
        input.tipoContribuinteIcms != null ||
        inscricaoEstadual
      ) {
        throw new BadRequestException(
          'Pessoa Física não possui configuração de regime tributário ou ICMS.',
        );
      }
      return {
        writeRegimeTributario,
        regimeTributario: null,
        writeApuraIcms: input.apuraIcms !== undefined,
        apuraIcms: false,
        // PF não tem regime tributário: a ausência de apuração é explícita,
        // não um default silencioso derivado de regime.
        apuraIcmsOrigem: 'SEM_REGIME' as const,
        writeInscricaoEstadual: hasInscricaoEstadual,
        inscricaoEstadual: null,
        writeTipoContribuinteIcms,
        tipoContribuinteIcms: null,
      };
    }

    const regimeTributario = (
      writeRegimeTributario ? input.regimeTributario : existing.regimeTributario
    ) as RegimeTributario | null;
    // Resolução EXPLÍCITA e AUDITÁVEL de apuraIcms (R6.2): nunca inferir um
    // valor silenciosamente. O resolvedor devolve a origem da decisão
    // (INFORMADO/REGIME_LUCRO_NORMAL/REGIME_SIMPLES_PADRAO/SEM_REGIME), que
    // fica disponível para auditoria. Ver semântica em clientes.types.ts.
    const writeApuraIcms =
      input.apuraIcms !== undefined || writeRegimeTributario;
    const { apuraIcms, origem: apuraIcmsOrigem } = resolveApuraIcms({
      regimeTributario,
      informado: input.apuraIcms,
    });

    const tipoContribuinteIcms = (
      writeTipoContribuinteIcms
        ? input.tipoContribuinteIcms
        : existing.tipoContribuinteIcms
    ) as TipoContribuinteIcms | null;
    const contribuinte = tipoContribuinteIcms === 'CONTRIBUINTE';

    return {
      writeRegimeTributario,
      regimeTributario: input.regimeTributario ?? null,
      writeApuraIcms,
      apuraIcms,
      apuraIcmsOrigem,
      writeInscricaoEstadual:
        hasInscricaoEstadual || (writeTipoContribuinteIcms && !contribuinte),
      inscricaoEstadual: contribuinte ? inscricaoEstadual : null,
      writeTipoContribuinteIcms,
      tipoContribuinteIcms: input.tipoContribuinteIcms ?? null,
    };
  }

  private enviarEmailBoasVindasAutomaticamente(input: {
    clienteId: string;
    clientName: string;
    emails: string[];
    tipoPessoa: 'PF' | 'PJ';
    cnpj: string;
    cpf: string | null;
    requestId?: string;
    actorUserId: string;
  }) {
    // O cadastro já foi confirmado no banco: o e-mail não deve atrasar nem
    // alterar sua resposta HTTP. O CRM registra cada desfecho; este catch
    // cobre apenas falhas inesperadas fora do contrato do serviço.
    void this.crmService
      .enviarEmailBoasVindasParaDados({
        ...input,
        provisionalPassword: CLIENT_PROVISIONAL_PASSWORD,
        suspenso: false,
      })
      .catch((error) => {
        this.logger.error('crm_welcome_email_failed', error, {
          requestId: input.requestId,
          userId: input.actorUserId,
          entityType: 'CLIENTE',
          entityId: input.clienteId,
          operation: 'crm_welcome_email',
          result: 'unexpected_failure',
        });
      });
  }

  private textArray(values: string[]) {
    if (!values.length) return sql`ARRAY[]::text[]`;
    return sql`ARRAY[${sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    )}]::text[]`;
  }

  private nullableText(value: string | undefined) {
    const normalized = value?.trim();
    return normalized ? normalized : null;
  }

  private mapAddress(client: {
    cep: string | null;
    logradouro: string | null;
    numero: string | null;
    complemento: string | null;
    bairro: string | null;
    municipio: string | null;
    uf: string | null;
  }) {
    const hasAddress = [
      client.cep,
      client.logradouro,
      client.numero,
      client.complemento,
      client.bairro,
      client.municipio,
      client.uf,
    ].some(Boolean);
    if (!hasAddress) return null;
    return {
      postal_code: client.cep ?? '',
      street: client.logradouro ?? '',
      number: client.numero ?? '',
      complement: client.complemento ?? '',
      district: client.bairro ?? '',
      city: client.municipio ?? '',
      state: client.uf ?? '',
    };
  }

  private normalizeStoredCnaes(value: unknown): StoredCnae[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const candidate = item as { code?: unknown; description?: unknown };
      if (
        typeof candidate.code !== 'string' ||
        !/^\d{7}$/.test(candidate.code)
      ) {
        return [];
      }
      return [
        {
          code: candidate.code,
          description:
            typeof candidate.description === 'string'
              ? candidate.description
              : '',
        },
      ];
    });
  }

  private async resolveContadorId(requested: string | null | undefined) {
    if (requested !== undefined) {
      if (requested) await this.assertContador(requested);
      return requested;
    }
    const rows = await this.database.db
      .select({ id: contadores.id })
      .from(contadores)
      .orderBy(asc(contadores.nome), asc(contadores.id))
      .limit(2);
    return rows.length === 1 ? rows[0].id : null;
  }

  private async assertContador(id: string) {
    const rows = await this.database.db
      .select({ id: contadores.id })
      .from(contadores)
      .where(eq(contadores.id, id))
      .limit(1);
    if (!rows[0]) throw new NotFoundException('Contador não encontrado.');
  }

  private isUniqueViolation(error: unknown) {
    const candidate = error as {
      code?: string;
      cause?: { code?: string };
    } | null;
    return candidate?.code === '23505' || candidate?.cause?.code === '23505';
  }
}
