import { HttpException } from '@nestjs/common';

/** Erro HTTP com `code` estável (o HttpExceptionFilter repassa o código). */
export function erroHttp(
  status: 400 | 401 | 403 | 404 | 409,
  code: string,
  message: string,
): HttpException {
  return new HttpException({ code, message }, status);
}
