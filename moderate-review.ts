import { defineAction, defineActionErrors } from "@agent-native/core/action";
import { getRequestUserEmail } from "@agent-native/core/server/request-context";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import {
  authorizeFeedbackAdmin,
  normalizeEmail,
} from "../server/lib/feedback-admin.js";
import { reviewMachine } from "../server/lib/review-machine.js";

const errors = defineActionErrors("not_found", "invalid_transition");

export default defineAction({
  description:
    "Admin only. Approve (publish) or reject (unpublish) a submitted review by id. Allowed: pending/rejected -> approved, pending/approved -> rejected. Fails closed for non-admins.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  errors,
  schema: z.object({
    id: z.string().min(1).max(64).describe("Review id"),
    decision: z
      .enum(["approve", "reject"])
      .describe('"approve" makes the review public; "reject" hides it'),
  }),
  outputSchema: z.object({
    id: z.string(),
    moderationStatus: z.enum(["pending", "approved", "rejected"]),
    changed: z.boolean(),
  }),
  run: async ({ id, decision }) => {
    const db = getDb();
    const target = decision === "approve" ? "approved" : "rejected";
    const admin = normalizeEmail(getRequestUserEmail() ?? "");
    const now = new Date();

    // Compare-and-set against the machine's legal source states.
    const [updated] = await db
      .update(schema.reviews)
      .set({
        moderationStatus: target,
        moderatedAt: now,
        moderatedBy: admin || null,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.reviews.id, id),
          inArray(schema.reviews.moderationStatus, [
            ...reviewMachine.fromStates(decision),
          ]),
        ),
      )
      .returning({
        id: schema.reviews.id,
        moderationStatus: schema.reviews.moderationStatus,
      });
    if (updated) {
      return {
        id: updated.id,
        moderationStatus: reviewMachine.parseState(updated.moderationStatus),
        changed: true,
      };
    }

    const [current] = await db
      .select({
        id: schema.reviews.id,
        moderationStatus: schema.reviews.moderationStatus,
      })
      .from(schema.reviews)
      .where(eq(schema.reviews.id, id))
      .limit(1);
    if (!current) {
      return errors.fail("Review not found.", "not_found", {
        statusCode: 404,
      });
    }
    const state = reviewMachine.parseState(current.moderationStatus);
    if (state === target) {
      // Already in the requested state: a benign no-op.
      return { id: current.id, moderationStatus: state, changed: false };
    }
    return errors.fail(
      `Cannot ${decision} a review that is ${state}.`,
      "invalid_transition",
      { statusCode: 409, details: { current: state } },
    );
  },
});
