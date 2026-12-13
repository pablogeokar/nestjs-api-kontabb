import { BadRequestException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AuthGuard } from '../../auth/auth.guard';
import { ROLES_KEY } from '../../auth/roles.decorator';
import {
  AdminFiscalApuracaoController,
  ClienteFiscalApuracaoController,
} from './fiscal-apuracao.controller';

type ApuracaoIcmsArgs = {
  clienteId: string;
  dataInicio: Date;
  dataFim: Date;
};

type Deps = {
  clientesService: { getClientForUser: jest.Mock };
  fiscalItensService: { getApuracaoIcms: jest.Mock };
};

function createController(overrides?: Partial<Deps>) {
  const deps: Deps = {
    clientesService: {
      getClientForUser: jest.fn().mockResolvedValue({ id: 'cliente-1' }),
    },
    fiscalItensService: {
      getApuracaoIcms: jest.fn().mockResolvedValue({
        total_creditos: '0.00',
        total_debitos: '0.00',
        saldo_apurado: '0.00',
        creditos_frete_cte: '0.00',
        observacao: null,
      }),
    },
    ...overrides,
  };
  const controller = new ClienteFiscalApuracaoController(
    deps.clientesService as never,
    {} as never, // ciapService
    {} as never, // difalService
    {} as never, // guiasService
    {} as never, // entregasService
    {} as never, // pisCofinsService
    deps.fiscalItensService as never,
    {} as never, // closingService
    {} as never, // onboardingMatrizService
    {} as never, // rolloutInventarioService
    {} as never, // rolloutMetricasService
  );
  return { controller, deps };
}

const user = { id: 'user-1' } as never;

describe('ClienteFiscalApuracaoController — apurarIcms', () => {
  it('converte a competência AAAA-MM no intervalo do mês no servidor', async () => {
    const { controller, deps } = createController();

    await controller.apurarIcms('2026-02', user);

    const [call] = deps.fiscalItensService.getApuracaoIcms.mock.calls[0] as [
      ApuracaoIcmsArgs,
    ];
    expect(call.clienteId).toBe('cliente-1');
    expect(call.dataInicio.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    // Fevereiro de 2026 tem 28 dias.
    expect(call.dataFim.toISOString()).toBe('2026-02-28T23:59:59.999Z');
  });

  it('devolve o resultado dentro do envelope { data }', async () => {
    const apuracao = {
      total_creditos: '10.00',
      total_debitos: '100.00',
      saldo_apurado: '90.00',
      creditos_frete_cte: '0.00',
      observacao: null,
    };
    const { controller } = createController({
      fiscalItensService: {
        getApuracaoIcms: jest.fn().mockResolvedValue(apuracao),
      },
    });

    const response = await controller.apurarIcms('2026-01', user);

    expect(response).toEqual({ data: apuracao });
  });

  it('cada competência é convertida no seu próprio intervalo', async () => {
    const { controller, deps } = createController();

    await controller.apurarIcms('2026-01', user);
    await controller.apurarIcms('2026-02', user);

    const chamadas = deps.fiscalItensService.getApuracaoIcms.mock.calls as [
      ApuracaoIcmsArgs,
    ][];
    const [primeira] = chamadas[0];
    const [segunda] = chamadas[1];
    expect(primeira.dataInicio.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(primeira.dataFim.toISOString()).toBe('2026-01-31T23:59:59.999Z');
    expect(segunda.dataInicio.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(segunda.dataFim.toISOString()).toBe('2026-02-28T23:59:59.999Z');
  });

  it('rejeita competência inválida com BadRequest sem consultar o serviço', async () => {
    const { controller, deps } = createController();

    await expect(controller.apurarIcms('2026-13', user)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      controller.apurarIcms('fevereiro', user),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.fiscalItensService.getApuracaoIcms).not.toHaveBeenCalled();
  });
});

describe('AdminFiscalApuracaoController — guarda de staff preservada (R6.4)', () => {
  it('mantém o AuthGuard aplicado no controller admin', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      AdminFiscalApuracaoController,
    ) as unknown[];
    expect(guards).toContain(AuthGuard);
  });

  it('mantém o @StaffOnly (roles ADMIN/COLABORADOR) no controller admin', () => {
    // @StaffOnly() aplica SetMetadata(ROLES_KEY, ['ADMIN', 'COLABORADOR']).
    const roles = Reflect.getMetadata(
      ROLES_KEY,
      AdminFiscalApuracaoController,
    ) as unknown;
    expect(roles).toEqual(['ADMIN', 'COLABORADOR']);
  });
});

describe('AdminFiscalApuracaoController — DIFAL de entrada', () => {
  it('consulta a empresa e a competência selecionadas pela equipe fiscal', async () => {
    const data = { total_difal_recolher: '120.48', total_fcp_recolher: '0.00' };
    const apurarCompetencia = jest.fn().mockResolvedValue(data);
    const controller = new AdminFiscalApuracaoController(
      {} as never,
      { apurarCompetencia } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(
      controller.apurarDifal('empresa-1', '2026-10'),
    ).resolves.toEqual({
      data,
    });
    expect(apurarCompetencia).toHaveBeenCalledWith({
      clienteId: 'empresa-1',
      competencia: '2026-10',
    });
  });
});

describe('ClienteFiscalApuracaoController — memória de cálculo da Antecipação Parcial', () => {
  function montar(clienteDoUsuario: { id: string } | null) {
    const apurarCompetencia = jest.fn().mockResolvedValue({
      antecipacao_parcial: {
        total_apurado: '85.00',
        itens: [{ item_id: 'i1' }],
      },
    });
    const gerarEspelhoPreviaAntecipacao = jest
      .fn()
      .mockResolvedValue(Buffer.from('%PDF-teste'));
    const controller = new ClienteFiscalApuracaoController(
      {
        getClientForUser: jest.fn().mockResolvedValue(clienteDoUsuario),
      } as never,
      {} as never,
      { apurarCompetencia } as never,
      { gerarEspelhoPreviaAntecipacao } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const res = { setHeader: jest.fn(), send: jest.fn() };
    return {
      controller,
      apurarCompetencia,
      gerarEspelhoPreviaAntecipacao,
      res,
    };
  }

  it('gera o PDF da própria empresa e nomeia o arquivo como memória de cálculo', async () => {
    const t = montar({ id: 'cliente-1' });
    await t.controller.memoriaAntecipacaoParcial(
      '2026-10',
      user,
      t.res as never,
    );
    expect(t.apurarCompetencia).toHaveBeenCalledWith({
      clienteId: 'cliente-1',
      competencia: '2026-10',
    });
    expect(t.gerarEspelhoPreviaAntecipacao).toHaveBeenCalledWith(
      expect.objectContaining({
        clienteId: 'cliente-1',
        totalApurado: '85.00',
      }),
    );
    expect(t.res.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      'inline; filename="memoria-calculo-antecipacao-2026-10.pdf"',
    );
    expect(t.res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store',
    );
    expect(t.res.send).toHaveBeenCalledWith(Buffer.from('%PDF-teste'));
  });

  it('rejeita competência inválida e usuário sem empresa', async () => {
    const t = montar({ id: 'cliente-1' });
    await expect(
      t.controller.memoriaAntecipacaoParcial('2026-13', user, t.res as never),
    ).rejects.toThrow(BadRequestException);
    expect(t.apurarCompetencia).not.toHaveBeenCalled();
    const semEmpresa = montar(null);
    await expect(
      semEmpresa.controller.memoriaAntecipacaoParcial(
        '2026-10',
        user,
        semEmpresa.res as never,
      ),
    ).rejects.toThrow('Empresa não encontrada');
    expect(semEmpresa.apurarCompetencia).not.toHaveBeenCalled();
  });
});

describe('AdminFiscalApuracaoController — reabertura de fechamento', () => {
  it('reabre a competência em nome do usuário autenticado', async () => {
    const data = { competencia: '2026-10', reabertos: [] };
    const reabrirCompetencia = jest.fn().mockResolvedValue(data);
    const controller = new AdminFiscalApuracaoController(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { reabrirCompetencia } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      controller.reabrirFechamento(
        { clienteId: 'empresa-1', competencia: '2026-10' },
        { id: 'user-1' } as never,
      ),
    ).resolves.toEqual({ data });
    expect(reabrirCompetencia).toHaveBeenCalledWith({
      clienteId: 'empresa-1',
      competencia: '2026-10',
      atorUserId: 'user-1',
    });
  });
});
