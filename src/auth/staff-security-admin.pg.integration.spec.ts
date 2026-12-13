import { randomUUID } from 'node:crypto';
import { count, eq, inArray } from 'drizzle-orm';
import { AppLogger } from '../common/logger.service';
import { DatabaseService } from '../database/database.service';
import {
  convitesSeguranca,
  desafiosAutenticacao,
  eventosAuditoria,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  session,
  solicitacoesNavegador,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { generateToken, sha256Hex } from './security-tokens';
import { StaffSecurityAdminService } from './staff-security-admin.service';
import { StaffSecurityService } from './staff-security.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;

suite('comando operacional de convites e recuperação no PostgreSQL', () => {
  let database: DatabaseService;
  let admin: StaffSecurityAdminService;
  let convites: ConvitesSegurancaService;
  const ids: string[] = [];
  const logs: string[] = [];
  const emails: string[] = [];
  const config = {
    getOrThrow: () => url,
  };

  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !['localhost', '127.0.0.1'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_dispositivos_test'
    ) {
      throw new Error(
        'Use o PostgreSQL local de teste kontabb_dispositivos_test.',
      );
    }
    database = new DatabaseService(config as never);
    const logger = new AppLogger();
    for (const metodo of ['info', 'warn', 'error'] as const) {
      jest.spyOn(logger, metodo).mockImplementation((...args: unknown[]) => {
        logs.push(JSON.stringify(args));
      });
    }
    const mail = {
      sendSecurityNoticeEmail: jest.fn((params: unknown) => {
        emails.push(JSON.stringify(params));
        return Promise.resolve(true);
      }),
    };
    admin = new StaffSecurityAdminService(
      database,
      new StaffSecurityService(),
      mail as never,
      logger,
    );
    convites = new ConvitesSegurancaService(database);
  });

  afterAll(async () => {
    if (!database) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      if (ids.length > 0) {
        const { db } = database;
        await db
          .delete(eventosAuditoria)
          .where(inArray(eventosAuditoria.entidadeId, ids));
        await db.delete(session).where(inArray(session.userId, ids));
        await db.delete(user).where(inArray(user.id, ids));
      }
    } finally {
      await database.onModuleDestroy();
    }
  });

  async function criarUsuario(role: 'ADMIN' | 'COLABORADOR' | 'CLIENTE') {
    const id = randomUUID();
    const email = `${id}@teste.local`;
    await database.db.insert(user).values({ id, name: 'Teste', email, role });
    ids.push(id);
    return { id, email };
  }

  async function ativarTotp(userId: string) {
    await database.db
      .insert(usuariosSeguranca)
      .values({
        userId,
        totpSegredoCifrado: 'v1:x:y:z',
        totpAtivadoEm: new Date(),
        totpUltimoContador: 123,
      })
      .onConflictDoUpdate({
        target: usuariosSeguranca.userId,
        set: { totpSegredoCifrado: 'v1:x:y:z', totpAtivadoEm: new Date() },
      });
  }

  const pedido = (email: string, extra: object = {}) => ({
    email,
    operador: 'Fulano (so:teste)',
    justificativa: 'teste automatizado',
    simular: false,
    ...extra,
  });

  async function convitesDe(userId: string) {
    return database.db
      .select()
      .from(convitesSeguranca)
      .where(eq(convitesSeguranca.userId, userId));
  }

  async function auditoriaDe(userId: string) {
    return database.db
      .select()
      .from(eventosAuditoria)
      .where(eq(eventosAuditoria.entidadeId, userId));
  }

  describe('emitirConvite', () => {
    it('grava só o hash, expira em 30 min e audita sem o segredo', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const r = await admin.emitirConvite({
        ...pedido(colab.email),
        finalidade: 'ATIVACAO_TOTP',
      });
      expect(r.convite).toMatch(/^kvc_/);
      const [linha] = await convitesDe(colab.id);
      expect(linha.segredoHash).toBe(sha256Hex(r.convite!));
      expect(JSON.stringify(linha)).not.toContain(r.convite!);
      const minutos = (linha.expiraEm.getTime() - Date.now()) / 60_000;
      expect(minutos).toBeGreaterThan(29);
      expect(minutos).toBeLessThanOrEqual(30);
      const eventos = await auditoriaDe(colab.id);
      expect(eventos).toHaveLength(1);
      expect(eventos[0]).toMatchObject({
        acao: 'CONVITE_SEGURANCA_EMITIDO',
        atorUserId: null,
      });
      expect(eventos[0].dados).toMatchObject({
        operador: 'Fulano (so:teste)',
        finalidade: 'ATIVACAO_TOTP',
        conviteId: r.conviteId,
      });
      expect(JSON.stringify(eventos)).not.toContain(r.convite!);
      expect(logs.join('')).not.toContain(r.convite!);
      // Texto livre fica só em convites_seguranca, fora da auditoria.
      expect(eventos[0].dados).not.toHaveProperty('justificativa');
      expect(JSON.stringify(eventos)).not.toContain('teste automatizado');
      expect(linha.justificativa).toBe('teste automatizado');
    });

    it('nova emissão da mesma finalidade invalida a anterior', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const a = await admin.emitirConvite({
        ...pedido(colab.email),
        finalidade: 'ATIVACAO_TOTP',
      });
      const b = await admin.emitirConvite({
        ...pedido(colab.email),
        finalidade: 'ATIVACAO_TOTP',
      });
      expect(
        await convites.validar(colab.id, ['ATIVACAO_TOTP'], a.convite!),
      ).toBeNull();
      expect(
        await convites.validar(colab.id, ['ATIVACAO_TOTP'], b.convite!),
      ).not.toBeNull();
    });

    it('convite de navegador exige ADMIN com TOTP ativo', async () => {
      const colab = await criarUsuario('COLABORADOR');
      await ativarTotp(colab.id);
      const adminSemTotp = await criarUsuario('ADMIN');
      const cliente = await criarUsuario('CLIENTE');
      for (const alvo of [colab, adminSemTotp]) {
        await expect(
          admin.emitirConvite({
            ...pedido(alvo.email),
            finalidade: 'CADASTRO_NAVEGADOR',
          }),
        ).rejects.toMatchObject({ code: 'CONVITE_NAVEGADOR_NAO_PERMITIDO' });
      }
      await expect(
        admin.emitirConvite({
          ...pedido(cliente.email),
          finalidade: 'ATIVACAO_TOTP',
        }),
      ).rejects.toMatchObject({ code: 'USUARIO_NAO_ELEGIVEL' });
      await expect(
        admin.emitirConvite({
          ...pedido('inexistente@teste.local'),
          finalidade: 'ATIVACAO_TOTP',
        }),
      ).rejects.toMatchObject({ code: 'USUARIO_NAO_ELEGIVEL' });
      expect(await convitesDe(colab.id)).toHaveLength(0);
      expect(await convitesDe(adminSemTotp.id)).toHaveLength(0);

      const adminTotp = await criarUsuario('ADMIN');
      await ativarTotp(adminTotp.id);
      const ok = await admin.emitirConvite({
        ...pedido(adminTotp.email),
        finalidade: 'CADASTRO_NAVEGADOR',
        validadeMinutos: 1440,
      });
      expect(ok.convite).toBeDefined();
    });

    it('simulação não grava nada', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const r = await admin.emitirConvite({
        ...pedido(colab.email, { simular: true }),
        finalidade: 'ATIVACAO_TOTP',
      });
      expect(r.simulado).toBe(true);
      expect(r.convite).toBeUndefined();
      expect(await convitesDe(colab.id)).toHaveLength(0);
      expect(await auditoriaDe(colab.id)).toHaveLength(0);
      const seg = await database.db
        .select()
        .from(usuariosSeguranca)
        .where(eq(usuariosSeguranca.userId, colab.id));
      expect(seg).toHaveLength(0);
    });
  });

  describe('recuperarAutenticador', () => {
    it('revoga tudo em uma transação, emite convite de ativação e não reabre o auto-cadastro', async () => {
      const adm = await criarUsuario('ADMIN');
      await ativarTotp(adm.id);
      const segNavegador = generateToken();
      const [nav] = await database.db
        .insert(navegadoresAutorizados)
        .values({
          userId: adm.id,
          nome: 'N',
          segredoHash: sha256Hex(segNavegador),
          criadoVia: 'PRIMEIRO',
        })
        .returning({ id: navegadoresAutorizados.id });
      const sessaoWeb = randomUUID();
      await database.db.insert(session).values({
        id: sessaoWeb,
        tipo: 'WEB_STAFF',
        tokenHash: sha256Hex(generateToken()),
        userId: adm.id,
        expiresAt: new Date(Date.now() + 3_600_000),
        versaoSeguranca: 1,
        navegadorId: nav.id,
      });
      await database.db.insert(session).values({
        id: randomUUID(),
        tipo: 'LEGADA',
        token: generateToken(),
        userId: adm.id,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      const [sol] = await database.db
        .insert(solicitacoesNavegador)
        .values({
          userId: adm.id,
          segredoHash: sha256Hex(generateToken()),
          codigoHash: sha256Hex('x'),
          nome: 'S',
          expiraEm: new Date(Date.now() + 600_000),
        })
        .returning({ id: solicitacoesNavegador.id });
      await database.db.insert(desafiosAutenticacao).values({
        userId: adm.id,
        segredoHash: sha256Hex(generateToken()),
        versaoSeguranca: 1,
        expiraEm: new Date(Date.now() + 300_000),
      });
      const antigo = await admin.emitirConvite({
        ...pedido(adm.email),
        finalidade: 'CADASTRO_NAVEGADOR',
      });
      const marcosAntes = await database.db
        .select({ n: count() })
        .from(navegadoresPrimeiroCadastro);

      const r = await admin.recuperarAutenticador(pedido(adm.email));

      expect(r.finalidade).toBe('ATIVACAO_TOTP');
      expect(r.sessoesApagadas).toBe(2);
      const eventosRecuperacao = (await auditoriaDe(adm.id)).filter(
        (e) => e.acao === 'RECUPERACAO_OPERACIONAL',
      );
      expect(eventosRecuperacao).toHaveLength(1);
      expect(eventosRecuperacao[0].dados).not.toHaveProperty('justificativa');
      const [seg] = await database.db
        .select()
        .from(usuariosSeguranca)
        .where(eq(usuariosSeguranca.userId, adm.id));
      expect(seg).toMatchObject({
        totpSegredoCifrado: null,
        totpAtivadoEm: null,
        totpUltimoContador: null,
        versaoSeguranca: 2,
      });
      expect(
        await database.db
          .select()
          .from(session)
          .where(eq(session.userId, adm.id)),
      ).toHaveLength(0);
      const [navDepois] = await database.db
        .select()
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.id, nav.id));
      expect(navDepois.revogadoEm).not.toBeNull();
      expect(navDepois.motivoRevogacao).toBe('RECUPERACAO_OPERACIONAL');
      const [solDepois] = await database.db
        .select()
        .from(solicitacoesNavegador)
        .where(eq(solicitacoesNavegador.id, sol.id));
      expect(solDepois.estado).toBe('CANCELADA');
      expect(
        await database.db
          .select()
          .from(desafiosAutenticacao)
          .where(eq(desafiosAutenticacao.userId, adm.id)),
      ).toHaveLength(0);
      expect(
        await convites.validar(adm.id, ['CADASTRO_NAVEGADOR'], antigo.convite!),
      ).toBeNull();
      expect(
        await convites.validar(adm.id, ['ATIVACAO_TOTP'], r.convite!),
      ).not.toBeNull();
      const marcosDepois = await database.db
        .select({ n: count() })
        .from(navegadoresPrimeiroCadastro);
      expect(marcosDepois[0].n).toBe(marcosAntes[0].n);

      const eventos = (await auditoriaDe(adm.id)).filter(
        (e) => e.acao === 'RECUPERACAO_OPERACIONAL',
      );
      expect(eventos).toHaveLength(1);
      expect(eventos[0].dados).toMatchObject({ conviteId: r.conviteId });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(emails.some((e) => e.includes(adm.email))).toBe(true);
      for (const saida of [
        JSON.stringify(eventos),
        logs.join(''),
        emails.join(''),
      ]) {
        expect(saida).not.toContain(r.convite!);
        expect(saida).not.toContain('v1:x:y:z');
      }
    });

    it('simulação não altera nada e recusa quem não é da equipe', async () => {
      const adm = await criarUsuario('ADMIN');
      await ativarTotp(adm.id);
      const r = await admin.recuperarAutenticador(
        pedido(adm.email, { simular: true }),
      );
      expect(r.simulado).toBe(true);
      const [seg] = await database.db
        .select()
        .from(usuariosSeguranca)
        .where(eq(usuariosSeguranca.userId, adm.id));
      expect(seg.totpAtivadoEm).not.toBeNull();
      expect(seg.versaoSeguranca).toBe(1);
      expect(await convitesDe(adm.id)).toHaveLength(0);
      const cliente = await criarUsuario('CLIENTE');
      await expect(
        admin.recuperarAutenticador(pedido(cliente.email)),
      ).rejects.toMatchObject({ code: 'USUARIO_NAO_ELEGIVEL' });
    });
  });

  it('identidadeBanco devolve o banco de teste', async () => {
    expect((await admin.identidadeBanco()).database).toBe(
      'kontabb_dispositivos_test',
    );
  });
});
