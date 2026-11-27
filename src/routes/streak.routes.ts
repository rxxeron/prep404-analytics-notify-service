import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Pool } from 'pg';
import { StreakService } from '../services/streak.service';
import { SupabaseAuthVerificationError, verifySupabaseAccessToken } from '../services/supabase_auth.service';

interface StreakRouteOptions {
  db: Pool;
}

async function resolveVerifiedCandidateId(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const bearer = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!bearer) {
    await reply.status(401).send({
      success: false,
      error: 'Authentication required to access streak data.',
    });
    return null;
  }
  try {
    return (await verifySupabaseAccessToken(bearer)).id;
  } catch (err) {
    const statusCode = err instanceof SupabaseAuthVerificationError ? err.statusCode : 503;
    await reply.status(statusCode).send({
      success: false,
      error: err instanceof Error ? err.message : 'Unable to verify candidate session.',
    });
    return null;
  }
}

export async function streakRoutes(fastify: FastifyInstance, options: StreakRouteOptions) {
  const { db } = options;
  const streakService = new StreakService(db);

  /**
   * GET /api/v1/user/streak (P0-2: Verified candidate identity only; ignores query.userId)
   */
  fastify.get(
    '/api/v1/user/streak',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = await resolveVerifiedCandidateId(request, reply);
      if (!userId) return;

      try {
        const details = await streakService.getStreakDetails(userId);
        return reply.send({
          success: true,
          streak: details,
        });
      } catch (err: any) {
        request.log.error({ err, userId }, 'Failed to fetch user streak details');
        return reply.status(500).send({
          success: false,
          error: 'Internal server error fetching streak details',
        });
      }
    }
  );

  /**
   * POST /api/v1/user/streak/record (P0-2: Verified identity + bounded single-practice increment)
   */
  fastify.post(
    '/api/v1/user/streak/record',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (
      request: FastifyRequest<{
        Body: { questionsCount?: number; examsCount?: number };
      }>,
      reply: FastifyReply
    ) => {
      const userId = await resolveVerifiedCandidateId(request, reply);
      if (!userId) return;

      // Clamp client-reported practice counts to prevent streak/question inflation
      const rawQ = Number(request.body?.questionsCount ?? 1);
      const qCount = Number.isFinite(rawQ) ? Math.min(5, Math.max(1, Math.trunc(rawQ))) : 1;
      const examCount = 0; // Authoritative exam completions are recorded server-side on exam submission

      try {
        const details = await streakService.recordActivity(userId, qCount, examCount);
        return reply.send({
          success: true,
          streak: details,
        });
      } catch (err: any) {
        request.log.error({ err, userId }, 'Failed to record streak activity');
        return reply.status(500).send({
          success: false,
          error: 'Internal server error recording streak activity',
        });
      }
    }
  );
}
