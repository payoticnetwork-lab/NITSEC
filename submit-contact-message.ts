import { defineAction, defineActionErrors } from "@agent-native/core/action";
import { and, count, eq, gte } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import {
  cleanText,
  clientSubmissionIdSchema,
  emailSchema,
  honeypotSchema,
  personNameSchema,
} from "../server/lib/feedback-validation.js";

const errors = defineActionErrors("rejected", "rate_limited", "id_conflict");

/** Max contact messages accepted per email address per hour. */
const MAX_PER_EMAIL_PER_HOUR = 5;
/** Max contact messages accepted site-wide per hour (storage flood ceiling). */
const MAX_PER_HOUR = 300;
const HOUR_MS = 60 * 60 * 1000;

export default defineAction({
  description:
    "Public. Send a private contact message (name, email, optional subject, message) with privacyAcknowledged=true (required). Stored durably with the time of acknowledgement and readable only by admins. Fails if it could not be saved.",
  // Anonymous visitors must be able to contact the business. Safe because the
  // action only inserts a validated, throttled row and returns no stored data.
  requiresAuth: false,
  agentTool: false,
  retrySafe: true,
  errors,
  schema: z.object({
    submissionId: clientSubmissionIdSchema,
    name: personNameSchema,
    email: emailSchema,
    subject: cleanText("Subject", 1, 150)
      .optional()
      .describe("Optional subject line, 1-150 characters; omit if none"),
    message: cleanText("Message", 10, 5000).describe(
      "Message text, 10-5000 characters",
    ),
    privacyAcknowledged: z
      .literal(true, {
        error: "You must acknowledge the privacy notice to send a message.",
      })
      .describe(
        "Required, must be true: sender acknowledged the privacy notice",
      ),
    website: honeypotSchema,
  }),
  outputSchema: z.object({
    id: z.string(),
    createdAt: z.string(),
    alreadyReceived: z.boolean(),
    message: z.string(),
  }),
  run: async (input) => {
    if (input.website && input.website.trim() !== "") {
      errors.noWrite("This message could not be accepted.", "rejected", {
        statusCode: 400,
      });
    }

    const db = getDb();
    const since = new Date(Date.now() - HOUR_MS);

    // Idempotent replay: same id + same content means the earlier insert
    // already succeeded, so report it instead of creating a duplicate.
    const [existing] = await db
      .select()
      .from(schema.contactMessages)
      .where(eq(schema.contactMessages.id, input.submissionId))
      .limit(1);
    if (existing) {
      if (
        existing.email !== input.email ||
        existing.message !== input.message ||
        existing.name !== input.name
      ) {
        errors.noWrite(
          "This submission id was already used. Reload the form and try again.",
          "id_conflict",
          { statusCode: 409 },
        );
      }
      return {
        id: existing.id,
        createdAt: existing.createdAt.toISOString(),
        alreadyReceived: true,
        message: "Your message was already received.",
      };
    }

    const [[perEmail], [site]] = await Promise.all([
      db
        .select({ n: count() })
        .from(schema.contactMessages)
        .where(
          and(
            eq(schema.contactMessages.email, input.email),
            gte(schema.contactMessages.createdAt, since),
          ),
        ),
      db
        .select({ n: count() })
        .from(schema.contactMessages)
        .where(gte(schema.contactMessages.createdAt, since)),
    ]);
    if (
      (perEmail?.n ?? 0) >= MAX_PER_EMAIL_PER_HOUR ||
      (site?.n ?? 0) >= MAX_PER_HOUR
    ) {
      errors.noWrite(
        "Too many submissions right now. Please try again later.",
        "rate_limited",
        { statusCode: 429 },
      );
    }

    const inserted = await db
      .insert(schema.contactMessages)
      .values({
        id: input.submissionId,
        name: input.name,
        email: input.email,
        subject: input.subject ?? null,
        message: input.message,
        privacyAcknowledgedAt: new Date(),
      })
      .onConflictDoNothing({ target: schema.contactMessages.id })
      .returning({ id: schema.contactMessages.id });

    // Never report success unless the row is read back from storage.
    const [stored] = await db
      .select({
        id: schema.contactMessages.id,
        createdAt: schema.contactMessages.createdAt,
      })
      .from(schema.contactMessages)
      .where(eq(schema.contactMessages.id, input.submissionId))
      .limit(1);
    if (!stored) {
      throw new Error("Contact message was not persisted.");
    }

    return {
      id: stored.id,
      createdAt: stored.createdAt.toISOString(),
      alreadyReceived: inserted.length === 0,
      message: "Thank you. Your message was received.",
    };
  },
});
