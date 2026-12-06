import { defineAction } from "@agent-native/core/action";
import { asc } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import { authorizeFeedbackAdmin } from "../server/lib/feedback-admin.js";

export default defineAction({
  description:
    "Admin only. Read-only list of emails on the feedback admin allowlist. Admins are added only by an operator via the CLI-only add-feedback-admin action. Fails closed for non-admins.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  readOnly: true,
  persistInBrowser: false,
  http: { method: "GET" },
  schema: z.object({}),
  outputSchema: z.object({
    admins: z.array(z.object({ email: z.string(), createdAt: z.string() })),
  }),
  run: async () => {
    const rows = await getDb()
      .select()
      .from(schema.feedbackAdmins)
      .orderBy(asc(schema.feedbackAdmins.createdAt));
    return {
      admins: rows.map((a) => ({
        email: a.email,
        createdAt: a.createdAt.toISOString(),
      })),
    };
  },
});
