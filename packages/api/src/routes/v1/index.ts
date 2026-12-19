import type { FastifyInstance } from 'fastify';
import sessionRoutes from './sessions.js';
import documentRoutes from './documents.js';
import selfieRoutes from './selfie.js';
import faceLivenessRoutes from './faceLiveness.js';
import addressRoutes from './address.js';
import webhookRoutes from './webhooks.js';
import apiKeyRoutes from './apiKeys.js';
import adminRoutes from './admin.js';
import verificationLinkRoutes from './verificationLinks.js';
import reviewRoutes from './review.js';

export default async function v1Routes(app: FastifyInstance) {
  app.register(sessionRoutes);
  app.register(documentRoutes);
  app.register(selfieRoutes);
  app.register(faceLivenessRoutes);
  app.register(addressRoutes);
  app.register(webhookRoutes);
  app.register(apiKeyRoutes);
  app.register(adminRoutes);
  app.register(verificationLinkRoutes);
  app.register(reviewRoutes);
}
