import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { RedisService } from '../redis/redis.service';
import { SupabaseAuthVerificationError, verifySupabaseAccessToken } from '../services/supabase_auth.service';
import { recordLearnerEvent } from '../services/learner_analytics.service';

function detectUniversityCode(explicitCode?: string | null, examTitle?: string | null, examId?: string | null): string {
  const raw = `${explicitCode || ''} ${examTitle || ''} ${examId || ''}`.toUpperCase();
  for (const code of ['BRACU', 'NSU', 'AUST', 'AIUB', 'EWU', 'IUB', 'UIU', 'UAP', 'DIU', 'BUET', 'DU']) {
    if (raw.includes(code) || (code === 'BRACU' && raw.includes('BRAC'))) return code;
  }
  return explicitCode?.toUpperCase() || 'GENERAL';
}

export const learnerAnalyticsRoutes: FastifyPluginAsync<{ db: Pool; redis?: RedisService }> = async (app: FastifyInstance, { db, redis }) => {
  const resolveUser = async (req: any, reply: any): Promise<string | null> => {
    const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) { reply.code(401).send({ error: 'Sign in to access learner analytics.' }); return null; }
    try { return (await verifySupabaseAccessToken(token)).id; }
    catch (error) {
      const status = error instanceof SupabaseAuthVerificationError ? error.statusCode : 503;
      reply.code(status).send({ error: status === 401 ? 'Your sign-in has expired. Sign in again.' : 'Sign-in verification is temporarily unavailable.' });
      return null;
    }
  };

  // Server-computed Exam Submissions & Script History for Flutter ExamHistoryScreen
  app.get('/api/v1/user/analytics-submissions', async (req, reply) => {
    const userId = await resolveUser(req, reply);
    if (!userId) return;

    try {
      const [subRes, outcomesRes] = await Promise.all([
        db.query(`
          SELECT
            es.id,
            es.exam_id AS "examId",
            es.score,
            es.correct_count AS "correctCount",
            es.wrong_count AS "wrongCount",
            es.unanswered_count AS "unansweredCount",
            es.time_taken_seconds AS "timeTakenSeconds",
            es.answers,
            es.questions_snapshot AS "questionsSnapshot",
            es.is_practice AS "isPractice",
            es.submitted_at AS "submittedAt",
            e.title AS "examTitle",
            e.track AS "examTrack",
            e.total_marks AS "totalMarks",
            COALESCE(e.negative_mark_per_question, 0.0) AS "negativeMarkPerQuestion",
            u.code AS "universityCode"
          FROM public.exam_submissions es
          LEFT JOIN public.exams e ON e.id = es.exam_id
          LEFT JOIN public.universities u ON u.id = e.target_university_id
          WHERE es.user_id = $1::uuid
          ORDER BY es.submitted_at DESC
          LIMIT 100;
        `, [userId]),
        db.query(`
          SELECT
            COUNT(*) FILTER (WHERE last_outcome = 'mistake')::int AS "totalMistakes",
            COUNT(*) FILTER (WHERE last_outcome = 'skipped')::int AS "totalSkipped"
          FROM public.exam_question_outcomes
          WHERE user_id = $1::uuid;
        `, [userId]).catch(() => ({ rows: [{ totalMistakes: 0, totalSkipped: 0 }] })),
      ]);

      const submissions = subRes.rows.map((row: any) => {
        const score = Number(row.score ?? 0);
        const totalMarks = Number(row.totalMarks ?? 50) || 50;
        const correctCount = Number(row.correctCount ?? 0);
        const wrongCount = Number(row.wrongCount ?? 0);
        const skippedCount = Number(row.unansweredCount ?? 0);
        const totalQuestions = (correctCount + wrongCount + skippedCount) || 25;
        const negPerQ = Number(row.negativeMarkPerQuestion ?? 0);
        const uCode = detectUniversityCode(row.universityCode || row.examTrack, row.examTitle, row.examId);

        return {
          id: row.id,
          examId: row.examId,
          title: row.examTitle || 'Admission Model Test',
          score,
          totalMarks,
          totalQuestions,
          correctCount,
          wrongCount,
          negativeMark: Number((wrongCount * negPerQ).toFixed(2)),
          skippedCount,
          timeTakenSeconds: Number(row.timeTakenSeconds ?? 0),
          rank: 1,
          totalCandidates: 1,
          isPassed: score >= totalMarks * 0.4,
          questions: Array.isArray(row.questionsSnapshot) ? row.questionsSnapshot : [],
          userAnswers: row.answers && typeof row.answers === 'object' ? row.answers : {},
          universityCode: uCode,
          isPractice: Boolean(row.isPractice),
          submittedAt: row.submittedAt,
        };
      });

      const vault = outcomesRes.rows[0] || { totalMistakes: 0, totalSkipped: 0 };
      return reply.send({
        success: true,
        submissions,
        vaultSummary: {
          totalMistakes: Number(vault.totalMistakes ?? 0),
          totalSkipped: Number(vault.totalSkipped ?? 0),
        },
      });
    } catch (error) {
      req.log.error({ err: error }, 'Unable to load candidate exam submissions');
      return reply.code(503).send({ error: 'Exam history is temporarily unavailable.' });
    }
  });

  app.get('/api/v1/user/analytics-consent', async (req, reply) => {
    const userId = await resolveUser(req, reply); if (!userId) return;
    try {
      const result = await db.query(`SELECT enabled, policy_version AS "policyVersion", updated_at AS "updatedAt"
        FROM public.learner_analytics_consent WHERE user_id=$1::uuid`, [userId]);
      return {
        enabled: result.rows.length === 0 ? true : Boolean(result.rows[0]?.enabled),
        policyVersion: result.rows[0]?.policyVersion || '2026-10-v1',
        updatedAt: result.rows[0]?.updatedAt || null
      };
    } catch (error) { req.log.error({ err: error }, 'Unable to read analytics consent'); return reply.code(503).send({ error: 'Analytics settings are temporarily unavailable.' }); }
  });

  app.put('/api/v1/user/analytics-consent', async (req, reply) => {
    const userId = await resolveUser(req, reply); if (!userId) return;
    const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Choose whether optional analytics are enabled.' });
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const previous = await client.query(`SELECT enabled FROM public.learner_analytics_consent WHERE user_id=$1::uuid FOR UPDATE`, [userId]);
      const previouslyEnabled = previous.rows.length === 0 ? true : previous.rows[0]?.enabled === true;
      const shouldRecordGrant = parsed.data.enabled && !previouslyEnabled;
      await client.query(`INSERT INTO public.learner_analytics_consent (user_id, enabled, policy_version, updated_at)
        VALUES ($1::uuid, $2, '2026-10-v1', now())
        ON CONFLICT (user_id) DO UPDATE SET enabled=EXCLUDED.enabled, policy_version=EXCLUDED.policy_version, updated_at=now()`, [userId, parsed.data.enabled]);
      if (!parsed.data.enabled) await client.query('DELETE FROM public.learner_analytics_events WHERE user_id=$1::uuid', [userId]);
      if (shouldRecordGrant) {
        await client.query(`INSERT INTO public.learner_analytics_events (user_id,event_name)
          VALUES ($1::uuid,'analytics_consent_granted')`, [userId]);
      }
      await client.query('COMMIT');
      return { enabled: parsed.data.enabled, policyVersion: '2026-10-v1', deletedEventsOnWithdrawal: !parsed.data.enabled };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); req.log.error({ err: error }, 'Unable to update analytics consent'); return reply.code(503).send({ error: 'Analytics settings could not be saved.' }); }
    finally { client.release(); }
  });

  app.post('/api/v1/user/analytics-events/app-open', async (req, reply) => {
    const userId = await resolveUser(req, reply); if (!userId) return;
    const parsed = z.object({
      deviceType: z.enum(['android', 'ios', 'web', 'other']).optional(),
      appVersion: z.string().regex(/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(\+[0-9]{1,6})?$/).optional(),
      locale: z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8}){0,3}$/).optional(),
    }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'App analytics context is invalid.' });
    const rateKey = `analytics_app_open:${createHash('sha256').update(userId).digest('hex')}`;
    const rate = await redis?.checkRateLimit(rateKey, 30, 60);
    if (rate && !rate.allowed) return reply.code(202).send({ accepted: false });
    try { await recordLearnerEvent(db, userId, 'app_open', parsed.data); return reply.code(202).send({ accepted: true }); }
    catch (error) { req.log.warn({ err: error }, 'Optional learner event was not recorded'); return reply.code(202).send({ accepted: false }); }
  });
};
