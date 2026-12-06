import { defineAction } from "@agent-native/core/action";
import { z } from "zod";

import {
  authorizeFeedbackAdmin,
  requireFeedbackAdmin,
} from "../server/lib/feedback-admin.js";

export default defineAction({
  description:
    "Admin only. Confirms the caller is a signed-in feedback admin and returns their email. Used by the admin screens as an access gate; responds 401 when signed out and 403 when not on the admin allowlist.",
  authorize: authorizeFeedbackAdmin,
  agentTool: false,
  readOnly: true,
  persistInBrowser: false,
  http: { method: "GET" },
  schema: z.object({}),
  outputSchema: z.object({ email: z.string() }),
  run: async (_args, ctx) => ({
    email: await requireFeedbackAdmin(_args, ctx),
  }),
});
