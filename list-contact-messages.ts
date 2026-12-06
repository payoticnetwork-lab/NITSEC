import { defineAction } from "@agent-native/core/action";
import {
  and,
  count,
  desc,
  eq,
  ilike,
  isNotNull,
  isNull,
  or,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import {
  authorizeFeedbackAdmin,
  containsPattern,
} from "../server/lib/feedback-admin.js";

export default defineAction({
  description:
    "Admin only. List contact messages including sender name and email (PII). Fails closed for non-admins.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  readOnly: true,
  // Contains PII: never persist in the browser cache beyond the page.
  persistInBrowser: false,
  http: { method: "GET" },
  schema: z.object({
    handled: z
      .enum(["open", "handled", "all"])
      .default("open")
      .describe(
        'Filter: "open" (not yet handled), "handled" or "all"; defaults to "open"',
      ),
    search: z
      .string()
      .trim()
      .max(100)
      .default("")
      .describe(
        "Case-insensitive text search over name, email, subject and message; empty means no search",
      ),
    id: z
      .string()
      .trim()
      .max(64)
      .default("")
      .describe(
        "Return only the message with this id; empty means no id filter",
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
    messages: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        email: z.string(),
        subject: z.string().nullable(),
        message: z.string(),
        handledAt: z.string().nullable(),
        handledBy: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  }),
  run: async ({ handled, search, id, limit, offset }) => {
    const db = getDb();
    const filters: (SQL | undefined)[] = [
      handled === "all"
        ? undefined
        : handled === "open"
          ? isNull(schema.contactMessages.handledAt)
          : isNotNull(schema.contactMessages.handledAt),
      id ? eq(schema.contactMessages.id, id) : undefined,
    ];
    if (search) {
      const pattern = containsPattern(search);
      filters.push(
        or(
          ilike(schema.contactMessages.name, pattern),
          ilike(schema.contactMessages.email, pattern),
          ilike(schema.contactMessages.subject, pattern),
          ilike(schema.contactMessages.message, pattern),
        ),
      );
    }
    const where = and(...filters);

    const [[stats], rows] = await Promise.all([
      db.select({ total: count() }).from(schema.contactMessages).where(where),
      db
        .select()
        .from(schema.contactMessages)
        .where(where)
        .orderBy(
          desc(schema.contactMessages.createdAt),
          desc(schema.contactMessages.id),
        )
        .limit(limit)
        .offset(offset),
    ]);

    return {
      total: stats?.total ?? 0,
      messages: rows.map((m) => ({
        id: m.id,
        name: m.name,
        email: m.email,
        subject: m.subject,
        message: m.message,
        handledAt: m.handledAt ? m.handledAt.toISOString() : null,
        handledBy: m.handledBy,
        createdAt: m.createdAt.toISOString(),
      })),
    };
  },
});
