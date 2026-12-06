import { defineAction, defineActionErrors } from "@agent-native/core/action";
import { and, count, eq, gte } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import {
  REVIEWER_CATEGORIES,
  clientSubmissionIdSchema,
  emailSchema,
  extraAnswersSchema,
  generateReviewReference,
  honeypotSchema,
  optionalMobileSchema,
  optionalText,
  personNameSchema,
  publicDisplayName,
} from "../server/lib/feedback-validation.js";

const errors = defineActionErrors("rejected", "rate_limited", "id_conflict");

/** Max reviews accepted per email address per hour. */
const MAX_PER_EMAIL_PER_HOUR = 3;
/** Max reviews accepted site-wide per hour (storage flood ceiling). */
const MAX_PER_HOUR = 300;
const HOUR_MS = 60 * 60 * 1000;
/** Retries if a generated reference collides with an existing one. */
const MAX_REFERENCE_ATTEMPTS = 5;

const rating = (label: string) =>
  z
    .number(`${label} is required.`)
    .int(`${label} must be a whole number.`)
    .min(1, `${label} must be between 1 and 5.`)
    .max(5, `${label} must be between 1 and 5.`);

const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export default defineAction({
  description:
    "Public. Submit TSN portal feedback: reviewer category, overall rating, name, email, privacy acknowledgment and adult confirmation (required) plus optional details. Stored durably as pending moderation and returns a TSN-REV reference. Only shown publicly if the reviewer opted in and an admin approves it. Fails if it could not be saved.",
  // Anonymous visitors must be able to submit. Safe because the action only
  // inserts a validated, throttled, pending row and returns no stored data.
  requiresAuth: false,
  agentTool: false,
  retrySafe: true,
  errors,
  schema: z.object({
    submissionId: clientSubmissionIdSchema,
    reviewerCategory: z
      .enum(REVIEWER_CATEGORIES, {
        error:
          "Choose one of: student, faculty, parent, department, awareness.",
      })
      .describe(
        'Who is giving feedback: "student", "faculty", "parent", "department" or "awareness"',
      ),
    rating: rating("Overall rating").describe("Overall rating, integer 1-5"),
    trainerRating: rating("Trainer rating")
      .optional()
      .describe("Optional trainer rating, integer 1-5; omit if not given"),
    fullName: personNameSchema.describe(
      "Reviewer's full name, 1-100 characters (private; only a short form like 'Priya K.' can ever be shown publicly)",
    ),
    email: emailSchema,
    institution: optionalText("Institution", 1, 150).describe(
      "Optional institution / organisation, up to 150 characters; omit or leave blank if none",
    ),
    mobile: optionalMobileSchema.describe(
      "Optional mobile number (private), 7-15 digits with optional leading +; spaces, dashes and parentheses are ignored",
    ),
    body: optionalText("Feedback", 3, 2000).describe(
      "Optional written feedback, 3-2000 characters; omit or leave blank if none",
    ),
    suggestions: optionalText("Suggestions", 3, 2000).describe(
      "Optional suggestions for improvement, 3-2000 characters; omit or leave blank if none",
    ),
    topic: optionalText("Topic", 1, 150).describe(
      "Optional training topic or programme this feedback is about, up to 150 characters",
    ),
    extraAnswers: extraAnswersSchema
      .optional()
      .describe(
        "Optional extra form answers: object of lowercase_snake_case key -> text up to 500 characters, at most 20 entries (private, admin-only)",
      ),
    publishConsent: z
      .boolean()
      .default(false)
      .describe(
        "Optional, defaults to false. true means the reviewer agrees their rating, written feedback and short name (e.g. 'Priya K.') may be shown publicly once approved",
      ),
    privacyAcknowledged: z
      .literal(true, {
        error: "You must acknowledge the privacy notice to submit feedback.",
      })
      .describe(
        "Required, must be true: reviewer acknowledged the privacy notice",
      ),
    adultConfirmed: z
      .literal(true, {
        error:
          "You must confirm you are 18 or older to submit feedback through this form.",
      })
      .describe(
        "Required, must be true: reviewer confirms they are 18 or older",
      ),
    website: honeypotSchema,
  }),
  outputSchema: z.object({
    id: z.string(),
    reference: z.string(),
    moderationStatus: z.literal("pending"),
    createdAt: z.string(),
    alreadyReceived: z.boolean(),
    message: z.string(),
  }),
  run: async (input) => {
    if (input.reviewerCategory === "student" && (!input.institution || !input.mobile)) {
      errors.noWrite("Students must enter an institution and a mobile number.", "rejected", { statusCode: 400 });
    }
    if (input.website && input.website.trim() !== "") {
      errors.noWrite("This submission could not be accepted.", "rejected", {
        statusCode: 400,
      });
    }

    const db = getDb();
    const since = new Date(Date.now() - HOUR_MS);

    // Idempotent replay: same id + same content means the earlier insert
    // already succeeded, so report it instead of creating a duplicate.
    const [existing] = await db
      .select()
      .from(schema.reviews)
      .where(eq(schema.reviews.id, input.submissionId))
      .limit(1);
    if (existing) {
      if (
        existing.reviewerEmail !== input.email ||
        existing.fullName !== input.fullName ||
        existing.reviewerCategory !== input.reviewerCategory ||
        existing.rating !== input.rating ||
        existing.trainerRating !== (input.trainerRating ?? null) ||
        existing.institution !== (input.institution ?? null) ||
        existing.mobile !== (input.mobile ?? null) ||
        existing.topic !== (input.topic ?? null) ||
        Boolean(existing.publishConsentAt) !== input.publishConsent ||
        existing.body !== (input.body ?? null) ||
        existing.suggestions !== (input.suggestions ?? null) ||
        !sameJson(existing.extraAnswers, input.extraAnswers)
      ) {
        errors.noWrite(
          "This submission id was already used. Reload the form and try again.",
          "id_conflict",
          { statusCode: 409 },
        );
      }
      if (!existing.reference) {
        // A row from before references existed cannot be replayed as a receipt.
        return errors.noWrite(
          "This submission id was already used. Reload the form and try again.",
          "id_conflict",
          { statusCode: 409 },
        );
      }
      return {
        id: existing.id,
        reference: existing.reference,
        moderationStatus: "pending" as const,
        createdAt: existing.createdAt.toISOString(),
        alreadyReceived: true,
        message:
          "Your feedback was already received and is awaiting moderation.",
      };
    }

    const [[perEmail], [site]] = await Promise.all([
      db
        .select({ n: count() })
        .from(schema.reviews)
        .where(
          and(
            eq(schema.reviews.reviewerEmail, input.email),
            gte(schema.reviews.createdAt, since),
          ),
        ),
      db
        .select({ n: count() })
        .from(schema.reviews)
        .where(gte(schema.reviews.createdAt, since)),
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

    const now = new Date();
    let stored:
      | { id: string; reference: string | null; createdAt: Date }
      | undefined;
    let alreadyReceived = false;

    for (let attempt = 0; attempt < MAX_REFERENCE_ATTEMPTS; attempt++) {
      const inserted = await db
        .insert(schema.reviews)
        .values({
          id: input.submissionId,
          reference: generateReviewReference(now),
          reviewerCategory: input.reviewerCategory,
          rating: input.rating,
          trainerRating: input.trainerRating ?? null,
          fullName: input.fullName,
          displayName: publicDisplayName(input.fullName),
          reviewerEmail: input.email,
          mobile: input.mobile ?? null,
          institution: input.institution ?? null,
          body: input.body ?? null,
          suggestions: input.suggestions ?? null,
          topic: input.topic ?? null,
          extraAnswers: input.extraAnswers ?? null,
          publishConsentAt: input.publishConsent ? now : null,
          privacyAcknowledgedAt: now,
          adultConfirmedAt: now,
          moderationStatus: "pending",
          createdAt: now,
          updatedAt: now,
        })
        // Conflicts on either the id (replay/race) or the reference (random
        // collision) are told apart by the read-back below.
        .onConflictDoNothing()
        .returning({ id: schema.reviews.id });

      // Never report success unless the row is read back from storage.
      [stored] = await db
        .select({
          id: schema.reviews.id,
          reference: schema.reviews.reference,
          createdAt: schema.reviews.createdAt,
        })
        .from(schema.reviews)
        .where(eq(schema.reviews.id, input.submissionId))
        .limit(1);
      if (stored) {
        alreadyReceived = inserted.length === 0;
        break;
      }
      // Not stored: the generated reference collided. Retry with a new one.
    }

    if (!stored || !stored.reference) {
      throw new Error("Review was not persisted.");
    }

    return {
      id: stored.id,
      reference: stored.reference,
      moderationStatus: "pending" as const,
      createdAt: stored.createdAt.toISOString(),
      alreadyReceived,
      message:
        "Thank you. Your feedback was received and is awaiting moderation.",
    };
  },
});
