import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import { KycError } from '../types/errors.js';

export default fp(async function errorHandlerPlugin(app: FastifyInstance) {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof KycError) {
      return reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message },
      });
    }

    if (error instanceof ZodError) {
      return reply.status(422).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: error.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
        },
      });
    }

    // Fastify JSON-schema validation (body/params/query) — a client error, not a 500.
    if ((error as any).validation) {
      return reply.status(422).send({
        error: { code: 'VALIDATION_ERROR', message: error.message },
      });
    }

    // Rate limit errors from @fastify/rate-limit
    if (error.statusCode === 429) {
      return reply.status(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' },
      });
    }

    // Other Fastify client errors (empty/malformed JSON body, wrong content type,
    // payload too large) carry a 4xx status — pass it through instead of a 500.
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.status(error.statusCode).send({
        error: { code: error.code || 'BAD_REQUEST', message: error.message },
      });
    }

    app.log.error(error);
    return reply.status(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'An internal error occurred' },
    });
  });
});
