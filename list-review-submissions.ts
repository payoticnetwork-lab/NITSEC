import { defineAction } from "@agent-native/core/action";
import { and, count, desc, eq, ilike, or, type SQL } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import {
  authorizeFeedbackAdmin,
  containsPattern,
} from "../server/lib/feedback-admin.js";
import { isPubliclyVisible } from "../server/lib/review-visibility.js";

export default defineAction({
  description:
    "Admin only. List submitted reviews in any moderation state with all private fields (full name, email, mobile, institution, answers). Fails closed for non-admins.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  readOnly: true,
  // Contains PII: never persist in the browser cache beyond the page.
  persistInBrowser: false,
  http: { method: "GET" },
  schema: z.object({
    status: z
      .enum(["pending", "approved", "rejected", "all"])
      .default("pending")
      .describe(
        'Moderation status filter: "pending", "approved", "rejected" or "all"; defaults to "pending"',
      ),
    category: z
      .enum(["all", "student", "faculty", "parent", "department", "awareness"])
      .default("all")
      .describe('Reviewer category filter; defaults to "all"'),
    rating: z.coerce
      .number()
      .int()
      .min(0)
      .max(5)
      .default(0)
      .describe("Exact overall rating 1-5; 0 (default) means any rating"),
    search: z
      .string()
      .trim()
      .max(100)
      .default("")
      .describe(
        "Case-insensitive text search over reference, names, email, institution, topic and written feedback; empty means no search",
      ),
    id: z
      .string()
      .trim()
      .max(64)
      .default("")
      .describe(
        "Return only the review with this id; empty means no id filter",
      ),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(50)
      .describe("Max rows to return, 1-100; defaults to 50"),
    offset: z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .describe("Rows to skip for paging; defaults to 0"),
  }),
  outputSchema: z.object({
    total: z.number(),
    reviews: z.array(
      z.object({
        id: z.string(),
        rating: z.number(),
        reference: z.string().nullable(),
        reviewerCategory: z.string().nullable(),
        trainerRating: z.number().nullable(),
        fullName: z.string().nullable(),
        displayName: z.string(),
        reviewerEmail: z.string(),
        mobile: z.string().nullable(),
        institution: z.string().nullable(),
        body: z.string().nullable(),
        suggestions: z.string().nullable(),
        topic: z.string().nullable(),
        extraAnswers: z.record(z.string(), z.string()).nullable(),
        publishConsent: z.boolean(),
        privacyAcknowledgedAt: z.string().nullable(),
        adultConfirmedAt: z.string().nullable(),
        isPublic: z.boolean(),
        moderationStatus: z.string(),
        moderatedAt: z.string().nullable(),
        moderatedBy: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  }),
  run: async ({ status, category, rating, search, id, limit, offset }) => {
    const db = getDb();
    const filters: (SQL | undefined)[] = [
      status === "all"
        ? undefined
        : eq(schema.reviews.moderationStatus, status),
      category === "all"
        ? undefined
        : eq(schema.reviews.reviewerCategory, category),
      rating === 0 ? undefined : eq(schema.reviews.rating, rating),
      id ? eq(schema.reviews.id, id) : undefined,
    ];
    if (search) {
      const pattern = containsPattern(search);
      filters.push(
        or(
          ilike(schema.reviews.reference, pattern),
          ilike(schema.reviews.fullName, pattern),
          ilike(schema.reviews.displayName, pattern),
          ilike(schema.reviews.reviewerEmail, pattern),
          ilike(schema.reviews.institution, pattern),
          ilike(schema.reviews.topic, pattern),
          ilike(schema.reviews.body, pattern),
          ilike(schema.reviews.suggestions, pattern),
        ),
      );
    }
    const where = and(...filters);

    const [[stats], rows] = await Promise.all([
      db.select({ total: count() }).from(schema.reviews).where(where),
      db
        .select({
          id: schema.reviews.id,
          rating: schema.reviews.rating,
          reference: schema.reviews.reference,
          reviewerCategory: schema.reviews.reviewerCategory,
          trainerRating: schema.reviews.trainerRating,
          fullName: schema.reviews.fullName,
          displayName: schema.reviews.displayName,
          reviewerEmail: schema.reviews.reviewerEmail,
          mobile: schema.reviews.mobile,
          institution: schema.reviews.institution,
          body: schema.reviews.body,
          suggestions: schema.reviews.suggestions,
          topic: schema.reviews.topic,
          extraAnswers: schema.reviews.extraAnswers,
          publishConsentAt: schema.reviews.publishConsentAt,
          privacyAcknowledgedAt: schema.reviews.privacyAcknowledgedAt,
          adultConfirmedAt: schema.reviews.adultConfirmedAt,
          moderationStatus: schema.reviews.moderationStatus,
          moderatedAt: schema.reviews.moderatedAt,
          moderatedBy: schema.reviews.moderatedBy,
          createdAt: schema.reviews.createdAt,
        })
        .from(schema.reviews)
        .where(where)
        .orderBy(desc(schema.reviews.createdAt), desc(schema.reviews.id))
        .limit(limit)
        .offset(offset),
    ]);

    return {
      total: stats?.total ?? 0,
      reviews: rows.map(({ publishConsentAt, ...r }) => ({
        ...r,
        publishConsent: publishConsentAt !== null,
        // Same rule as `list-public-reviews`: approved + consent + privacy ack.
        isPublic: isPubliclyVisible({ ...r, publishConsentAt }),
        privacyAcknowledgedAt: r.privacyAcknowledgedAt?.toISOString() ?? null,
        adultConfirmedAt: r.adultConfirmedAt?.toISOString() ?? null,
        moderatedAt: r.moderatedAt ? r.moderatedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  },
});
