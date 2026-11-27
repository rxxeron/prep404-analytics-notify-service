import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { requireStaffRole } from '../middleware/rbac.middleware';
import { NotificationService } from '../services/notification.service';
import { SupabaseAuthVerificationError, verifySupabaseAccessToken } from '../services/supabase_auth.service';

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'prep404.com',
  'www.prep404.com',
  'fourzerofour.tech',
  'www.fourzerofour.tech',
]);

function isAllowedExternalUrl(raw?: string): boolean {
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function resolveCandidateUserId(req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!bearer) {
    await reply.status(401).send({ error: 'Authentication required.' });
    return null;
  }
  try {
    return (await verifySupabaseAccessToken(bearer)).id;
  } catch (err) {
    const statusCode = err instanceof SupabaseAuthVerificationError ? err.statusCode : 503;
    await reply.status(statusCode).send({
      error: err instanceof Error ? err.message : 'Unable to verify candidate session.',
    });
    return null;
  }
}

export const notificationRoutes: FastifyPluginAsync<{ db: Pool }> = async (
  app: FastifyInstance,
  opts: { db: Pool }
) => {
  const service = new NotificationService(opts.db);

  // 1. REGISTER OR UPDATE DEVICE TOKEN (P0-1: Verified candidate identity only)
  app.post('/api/v1/user/device-token', async (req, reply) => {
    const userId = await resolveCandidateUserId(req, reply);
    if (!userId) return;

    const schema = z.object({
      deviceId: z.string().min(1),
      fcmToken: z.string().min(1),
      platform: z.enum(['android', 'ios', 'web']),
      appVersion: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid device registration data', details: parsed.error.issues });
    }

    await service.registerDeviceToken({ ...parsed.data, userId });
    return { success: true, message: 'Device token registered successfully' };
  });

  // 2. TRACK NOTIFICATION TAP, DISPLAY OR DISMISSAL TELEMETRY (P0-1: Verified identity or null)
  app.post('/api/v1/telemetry/notifications/event', async (req, reply) => {
    const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    let verifiedUserId: string | undefined;
    if (bearer) {
      try {
        verifiedUserId = (await verifySupabaseAccessToken(bearer)).id;
      } catch {
        verifiedUserId = undefined;
      }
    }

    const schema = z.object({
      notificationId: z.string().min(1),
      campaignId: z.string().optional(),
      event: z.enum(['delivered', 'displayed', 'opened', 'action_clicked', 'dismissed']),
      actionId: z.string().optional(),
      appState: z.enum(['foreground', 'background', 'terminated']).optional(),
      deviceInfo: z.record(z.any()).optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid telemetry event', details: parsed.error.issues });
    }

    await service.recordNotificationEvent({ ...parsed.data, userId: verifiedUserId });
    return { success: true, logged: true };
  });

  // 3. GET IN-APP INBOX NOTIFICATIONS (P0-1: Verified candidate identity only)
  app.get('/api/v1/user/notifications', async (req, reply) => {
    const userId = await resolveCandidateUserId(req, reply);
    if (!userId) return;

    const query = req.query as { limit?: string };
    const limit = Math.min(100, Math.max(1, query.limit ? parseInt(query.limit, 10) || 30 : 30));
    const result = await service.getInboxNotifications(userId, limit);
    return { success: true, ...result };
  });

  // 4. MARK NOTIFICATION AS READ (P0-1: Verified candidate identity only)
  app.patch('/api/v1/user/notifications/:id/read', async (req, reply) => {
    const userId = await resolveCandidateUserId(req, reply);
    if (!userId) return;

    const params = req.params as { id: string };
    await service.markAsRead(params.id, userId);
    return { success: true, message: 'Notification marked as read' };
  });

  // 5. DISPATCH SINGLE NOTIFICATION (P0-1: Staff-only + allowlisted externalUrl)
  app.post(
    '/api/v1/notifications/dispatch',
    { preHandler: requireStaffRole(['super_admin', 'scheduler', 'support']) },
    async (req, reply) => {
      const schema = z.object({
        userId: z.string().uuid(),
        title: z.string().min(1),
        body: z.string().min(1),
        imageUrl: z.string().url().optional(),
        eventType: z.string().optional(),
        actionType: z.enum(['app_open', 'deep_link', 'web_link']).optional(),
        targetRoute: z.string().optional(),
        externalUrl: z.string().optional(),
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid notification dispatch payload', details: parsed.error.issues });
      }
      if (!isAllowedExternalUrl(parsed.data.externalUrl)) {
        return reply.status(400).send({ error: 'externalUrl must point to an official Prep404 HTTPS domain.' });
      }

      const res = await service.dispatch(parsed.data);
      return { success: true, notificationId: res.id };
    }
  );

  // 6. MANAGEMENT: BROADCAST PUSH NOTIFICATION (P0-1: Staff-only + allowlisted externalUrl)
  app.post(
    '/api/v1/management/notifications/broadcast',
    { preHandler: requireStaffRole(['super_admin', 'scheduler']) },
    async (req, reply) => {
      const schema = z.object({
        audience: z.enum(['all', 'university', 'user']),
        universityCode: z.string().optional(),
        userId: z.string().uuid().optional(),
        title: z.string().min(1),
        body: z.string().min(1),
        imageUrl: z.string().url().optional(),
        eventType: z.string().optional(),
        actionType: z.enum(['app_open', 'deep_link', 'web_link']).optional(),
        targetRoute: z.string().optional(),
        externalUrl: z.string().optional(),
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid broadcast payload',
          details: parsed.error.issues,
        });
      }
      if (!isAllowedExternalUrl(parsed.data.externalUrl)) {
        return reply.status(400).send({ error: 'externalUrl must point to an official Prep404 HTTPS domain.' });
      }

      const result = await service.broadcast(parsed.data);
      return { ...result };
    }
  );

  // 7. MANAGEMENT: NOTIFICATIONS HISTORY & TELEMETRY (P0-1: Staff-only)
  app.get(
    '/api/v1/management/notifications/history',
    { preHandler: requireStaffRole(['super_admin', 'scheduler', 'support']) },
    async (req) => {
      const query = req.query as { limit?: string };
      const limit = query.limit ? parseInt(query.limit, 10) : 30;
      const history = await service.getNotificationHistory(limit);
      return { success: true, ...history };
    }
  );
};
