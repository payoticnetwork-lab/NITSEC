import { defineAction, defineActionErrors } from "@agent-native/core/action";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import { emailSchema } from "../server/lib/feedback-validation.js";

const errors = defineActionErrors("forbidden");

export default defineAction({
  description:
    "Operator only (CLI, never HTTP or agent): allow an email address to read private feedback and moderate reviews. Until at least one admin is added, every admin action is denied.",
  http: false,
  agentTool: false,
  mcpTool: false,
  retrySafe: true,
  errors,
  // Bootstrap gate: only a local operator running `pnpm action` may grant
  // admin access. There is no network path to this action.
  authorize: (_args, ctx) => {
    if (ctx?.caller !== "cli") {
      errors.fail(
        "Admins can only be added by an operator from the command line.",
        "forbidden",
        { statusCode: 403 },
      );
    }
  },
  schema: z.object({
    email: emailSchema.describe(
      "Email of the signed-in account that should become an admin",
    ),
  }),
  outputSchema: z.object({ email: z.string(), added: z.boolean() }),
  run: async ({ email }) => {
    const inserted = await getDb()
      .insert(schema.feedbackAdmins)
      .values({ email })
      .onConflictDoNothing({ target: schema.feedbackAdmins.email })
      .returning({ email: schema.feedbackAdmins.email });
    return { email, added: inserted.length > 0 };
  },
});
