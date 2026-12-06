import { defineAction } from "@agent-native/core/action";
import { z } from "zod";

import { resolvePrincipal } from "../server/lib/authz.js";

export default defineAction({
  description:
    "Public. Returns the caller's own sign-in state and the role the server resolved for them (admin, user, or null when signed out). UI hint only: every protected action re-checks the role on the server.",
  // Anonymous callers must be able to ask "am I signed in?". Safe: it only
  // reports the caller's own identity and role, never anyone else's.
  requiresAuth: false,
  agentTool: false,
  mcpTool: false,
  readOnly: true,
  // Identity must never be painted from a stale browser cache.
  persistInBrowser: false,
  http: { method: "GET" },
  schema: z.object({}),
  outputSchema: z.object({
    // Compatibility field read by app/components/admin/AdminAccess.tsx. Always
    // false: sign-in is the framework's own page; there is no app-owned login.
    mockAuthEnabled: z.boolean(),
    authenticated: z.boolean(),
    email: z.string().nullable(),
    role: z.enum(["admin", "user"]).nullable(),
  }),
  run: async (_args, ctx) => {
    const principal = await resolvePrincipal(ctx);
    return {
      mockAuthEnabled: false,
      authenticated: principal !== null,
      email: principal?.email ?? null,
      role: principal?.role ?? null,
    };
  },
});
