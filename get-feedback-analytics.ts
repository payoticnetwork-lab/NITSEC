import { defineAction } from "@agent-native/core/action";
import { count, desc, gte, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import { authorizeFeedbackAdmin } from "../server/lib/feedback-admin.js";
import { publicReviewCondition } from "../server/lib/review-visibility.js";

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const round2 = (n: number | null) =>
  n === null ? null : Math.round(n * 100) / 100;

export default defineAction({
  description:
    "Admin only. Aggregate review and contact-message statistics computed from the database (counts by moderation status, rating distribution, category and topic breakdowns, monthly volume, open/handled inquiries). Contains no personal data. Fails closed for non-admins.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  readOnly: true,
  persistInBrowser: false,
  http: { method: "GET" },
  schema: z.object({}),
  outputSchema: z.object({
    reviews: z.object({
      total: z.number(),
      pending: z.number(),
      approved: z.number(),
      rejected: z.number(),
      publicCount: z.number(),
      approvedNotPublic: z.number(),
      consentedCount: z.number(),
      withWrittenFeedback: z.number(),
      averageRating: z.number().nullable(),
      averageTrainerRating: z.number().nullable(),
      trainerRatingCount: z.number(),
      ratingDistribution: z.array(
        z.object({ rating: z.number(), count: z.number() }),
      ),
      byCategory: z.array(
        z.object({
          category: z.string().nullable(),
          count: z.number(),
          averageRating: z.number().nullable(),
        }),
      ),
      byTopic: z.array(z.object({ topic: z.string(), count: z.number() })),
      monthly: z.array(
        z.object({
          month: z.string(),
          count: z.number(),
          averageRating: z.number().nullable(),
        }),
      ),
    }),
    contacts: z.object({
      total: z.number(),
      open: z.number(),
      handled: z.number(),
      oldestOpenAt: z.string().nullable(),
      monthly: z.array(z.object({ month: z.string(), count: z.number() })),
    }),
  }),
  run: async () => {
    const db = getDb();
    const r = schema.reviews;
    const c = schema.contactMessages;

    // Monthly buckets cover the last 12 calendar months (UTC), inclusive.
    const now = new Date();
    const since = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1),
    );
    const reviewMonth = sql<string>`to_char(date_trunc('month', ${r.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`;
    const contactMonth = sql<string>`to_char(date_trunc('month', ${c.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`;

    const [
      [totals],
      distribution,
      categories,
      topics,
      reviewMonths,
      [contactTotals],
      contactMonths,
    ] = await Promise.all([
      db
        .select({
          total: count(),
          pending: sql<number>`count(*) filter (where ${r.moderationStatus} = 'pending')`,
          approved: sql<number>`count(*) filter (where ${r.moderationStatus} = 'approved')`,
          rejected: sql<number>`count(*) filter (where ${r.moderationStatus} = 'rejected')`,
          consented: sql<number>`count(*) filter (where ${r.publishConsentAt} is not null)`,
          // Same rule as `list-public-reviews` (approved + consent + privacy ack).
          publicCount: sql<number>`count(*) filter (where ${publicReviewCondition()})`,
          withBody: sql<number>`count(*) filter (where ${r.body} is not null or ${r.suggestions} is not null)`,
          avgRating: sql<string | null>`avg(${r.rating})`,
          avgTrainer: sql<string | null>`avg(${r.trainerRating})`,
          trainerCount: sql<number>`count(${r.trainerRating})`,
        })
        .from(r),
      db.select({ rating: r.rating, n: count() }).from(r).groupBy(r.rating),
      db
        .select({
          category: r.reviewerCategory,
          n: count(),
          avg: sql<string | null>`avg(${r.rating})`,
        })
        .from(r)
        .groupBy(r.reviewerCategory)
        .orderBy(desc(count())),
      db
        .select({ topic: r.topic, n: count() })
        .from(r)
        .where(isNotNull(r.topic))
        .groupBy(r.topic)
        .orderBy(desc(count()))
        .limit(8),
      db
        .select({
          month: reviewMonth,
          n: count(),
          avg: sql<string | null>`avg(${r.rating})`,
        })
        .from(r)
        .where(gte(r.createdAt, since))
        .groupBy(reviewMonth),
      db
        .select({
          total: count(),
          open: sql<number>`count(*) filter (where ${c.handledAt} is null)`,
          oldestOpen: sql<
            Date | string | null
          >`min(${c.createdAt}) filter (where ${c.handledAt} is null)`,
        })
        .from(c),
      db
        .select({ month: contactMonth, n: count() })
        .from(c)
        .where(gte(c.createdAt, since))
        .groupBy(contactMonth),
    ]);

    const distMap = new Map(distribution.map((d) => [d.rating, Number(d.n)]));

    const months: string[] = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + i, 1),
      );
      months.push(
        `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
      );
    }
    const reviewMonthMap = new Map(reviewMonths.map((m) => [m.month, m]));
    const contactMonthMap = new Map(contactMonths.map((m) => [m.month, m]));

    const total = Number(totals?.total ?? 0);
    const contactTotal = Number(contactTotals?.total ?? 0);
    const contactOpen = Number(contactTotals?.open ?? 0);
    const oldestOpen = contactTotals?.oldestOpen;

    return {
      reviews: {
        total,
        pending: Number(totals?.pending ?? 0),
        approved: Number(totals?.approved ?? 0),
        rejected: Number(totals?.rejected ?? 0),
        publicCount: Number(totals?.publicCount ?? 0),
        approvedNotPublic:
          Number(totals?.approved ?? 0) - Number(totals?.publicCount ?? 0),
        consentedCount: Number(totals?.consented ?? 0),
        withWrittenFeedback: Number(totals?.withBody ?? 0),
        averageRating: round2(toNumber(totals?.avgRating)),
        averageTrainerRating: round2(toNumber(totals?.avgTrainer)),
        trainerRatingCount: Number(totals?.trainerCount ?? 0),
        ratingDistribution: [5, 4, 3, 2, 1].map((rating) => ({
          rating,
          count: distMap.get(rating) ?? 0,
        })),
        byCategory: categories.map((row) => ({
          category: row.category,
          count: Number(row.n),
          averageRating: round2(toNumber(row.avg)),
        })),
        byTopic: topics.flatMap((row) =>
          row.topic ? [{ topic: row.topic, count: Number(row.n) }] : [],
        ),
        monthly: months.map((month) => {
          const row = reviewMonthMap.get(month);
          return {
            month,
            count: Number(row?.n ?? 0),
            averageRating: round2(toNumber(row?.avg)),
          };
        }),
      },
      contacts: {
        total: contactTotal,
        open: contactOpen,
        handled: contactTotal - contactOpen,
        oldestOpenAt: oldestOpen ? new Date(oldestOpen).toISOString() : null,
        monthly: months.map((month) => ({
          month,
          count: Number(contactMonthMap.get(month)?.n ?? 0),
        })),
      },
    };
  },
});
