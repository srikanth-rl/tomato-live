import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { bearer, errorResponses, Uuid } from '../../schemas.js';
import { answerQuestion } from './agent.js';

const Ask = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 1000 }),
  order_id: Type.Optional(Uuid),
}, { examples: [{ question: 'Where is my order?' }] });

export default async function supportRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['support'],
        summary: 'Ask "where is my order?" or "why is it late?"; answers come only from tool calls on real order data',
        description:
          'Uses Claude with tools (get_order, get_live_location, explain_delay, list_recent_orders) when ANTHROPIC_API_KEY is set, ' +
          'otherwise a rules engine over the same tools. `status` in the response is always read from the database.',
        security: bearer,
        body: Ask,
        response: errorResponses,
      },
      config: { rateLimit: 30 },
      onRequest: app.authorize('customer', 'admin'),
    },
    async (req) => answerQuestion(req.user, req.body.question, req.body.order_id, req.log),
  );
}
