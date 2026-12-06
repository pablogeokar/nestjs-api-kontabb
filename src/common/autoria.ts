import type { CurrentUser } from './types';

export interface AutoriaUsuario {
  tipo: 'USUARIO';
  usuarioId: string;
  usuarioRepresentadoId?: string;
}

export type AutoriaOperacao = AutoriaUsuario | { tipo: 'AUTOMATICA' };

export function autoriaUsuario(
  user: Pick<CurrentUser, 'id' | 'impersonatedBy'>,
): AutoriaUsuario {
  return {
    tipo: 'USUARIO',
    usuarioId: user.impersonatedBy ?? user.id,
    ...(user.impersonatedBy ? { usuarioRepresentadoId: user.id } : {}),
  };
}
