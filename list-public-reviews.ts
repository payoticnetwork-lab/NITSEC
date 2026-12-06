import { defineAction } from "@agent-native/core/action";
import { avg, count, desc } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import { publicReviewCondition } from "../server/lib/review-visibility.js";

export default defineAction({
  description:
    "Public. List reviews that an admin approved AND whose author acknowledged the privacy notice AND explicitly opted in to publication (newest first), with the count and average overall rating of those reviews. Returns only rating, short name, category, text and date; never email, mobile, full name, institution or other private fields. Empty when nothing qualifies; these are not Google reviews.",
  // Anonymous read of already-approved, PII-free fields only.
  requiresAuth: false,
  readOnly: true,
  agentTool: false,
  http: { method: "GET" },
  schema: z.object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(20)
      .describe("Max reviews to return, 1-50; defaults to 20"),
    offset: z.coerce
      .number()
      .int()
      .min(0)
      .max(10000)
      .default(0)
      .describe("Number of reviews to skip for paging; defaults to 0"),
  }),
  outputSchema: z.object({
    source: z.literal("site"),
    total: z.number(),
    averageRating: z.number().nullable(),
    reviews: z.array(
      z.object({
        id: z.string(),
        rating: z.number(),
        displayName: z.string(),
        reviewerCategory: z.string().nullable(),
        body: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  }),
  run: async ({ limit, offset }) => {
    const db = getDb();
    // Public = approved by an admin AND the reviewer acknowledged the privacy
    // notice AND explicitly opted in to publication. Legacy rows with no
    // recorded acknowledgement (NULL) are never published.
    const approved = publicReviewCondition();

    const [[stats], rows] = await Promise.all([
      db
        .select({ total: count(), average: avg(schema.reviews.rating) })
        .from(schema.reviews)
        .where(approved),
      // Explicit projection: reviewer_email and moderation fields never leave
      // the database on this public path.
      db
        .select({
          id: schema.reviews.id,
          rating: schema.reviews.rating,
          displayName: schema.reviews.displayName,
          reviewerCategory: schema.reviews.reviewerCategory,
          body: schema.reviews.body,
          createdAt: schema.reviews.createdAt,
        })
        .from(schema.reviews)
        .where(approved)
        .orderBy(desc(schema.reviews.createdAt), desc(schema.reviews.id))
        .limit(limit)
        .offset(offset),
    ]);

    const total = stats?.total ?? 0;
    return {
      source: "site" as const,
      total,
      averageRating:
        total > 0 && stats?.average != null
          ? Math.round(Number(stats.average) * 10) / 10
          : null,
      reviews: rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  },
});
