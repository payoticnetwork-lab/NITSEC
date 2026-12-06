import { defineAction, defineActionErrors } from "@agent-native/core/action";
import { getRequestUserEmail } from "@agent-native/core/server/request-context";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import {
  authorizeFeedbackAdmin,
  normalizeEmail,
} from "../server/lib/feedback-admin.js";

const errors = defineActionErrors("not_found");

export default defineAction({
  description:
    "Admin only. Mark a contact message handled (handled=true) or reopen it (handled=false). Fails closed for non-admins.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  retrySafe: true,
  errors,
  schema: z.object({
    id: z.string().min(1).max(64).describe("Contact message id"),
    handled: z
      .boolean()
      .describe("true marks the message handled; false reopens it"),
  }),
  outputSchema: z.object({
    id: z.string(),
    handledAt: z.string().nullable(),
  }),
  run: async ({ id, handled }) => {
    const admin = normalizeEmail(getRequestUserEmail() ?? "");
    const [row] = await getDb()
      .update(schema.contactMessages)
      .set(
        handled
          ? { handledAt: new Date(), handledBy: admin || null }
          : { handledAt: null, handledBy: null },
      )
      .where(eq(schema.contactMessages.id, id))
      .returning({
        id: schema.contactMessages.id,
        handledAt: schema.contactMessages.handledAt,
      });
    if (!row) {
      return errors.fail("Contact message not found.", "not_found", {
        statusCode: 404,
      });
    }
    return {
      id: row.id,
      handledAt: row.handledAt ? row.handledAt.toISOString() : null,
    };
  },
});
