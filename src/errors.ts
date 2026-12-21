import type { FastifyError, FastifyInstance } from 'fastify';

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', message, details);
export const unauthorized = (message = 'Missing or invalid token') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'Not allowed for this role') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);

const PG_ERRORS: Record<string, [number, string, string]> = {
  '22P02': [400, 'VALIDATION_ERROR', 'Malformed identifier'],
  '23503': [422, 'INVALID_REFERENCE', 'Referenced entity does not exist'],
  '23505': [409, 'CONFLICT', 'Duplicate resource'],
  '23514': [409, 'CONFLICT', 'Constraint violated'],
};

export function registerErrorHandling(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError & { code?: string }, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err.validation) {
      const details = err.validation.map((v) => ({
        field: (v.instancePath || '').replace(/^\//, '').replace(/\//g, '.') || (v.params as any)?.missingProperty,
        message: v.message,
      }));
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: `Invalid ${err.validationContext ?? 'request'}`, details },
      });
    }
    if (err.code?.startsWith('FST_JWT') || err.code === 'FAST_JWT_EXPIRED') {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: err.message } });
    }
    const pg = err.code && PG_ERRORS[err.code];
    if (pg) return reply.status(pg[0]).send({ error: { code: pg[1], message: pg[2] } });
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code ?? 'BAD_REQUEST', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url.split('?')[0]} not found` } }),
  );
}
