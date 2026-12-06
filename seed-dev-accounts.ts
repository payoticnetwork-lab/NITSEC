import { defineAction, defineActionErrors } from "@agent-native/core/action";
import { getDbExec } from "@agent-native/core/db";
import { z } from "zod";

import { getDb, schema } from "../server/db.js";
import { DEV_ACCOUNTS, devSeedRefusal } from "../server/lib/dev-auth.js";

const errors = defineActionErrors("forbidden", "seed_refused", "server_unreachable");

/** A just-created account is at most this old; anything older is not ours to touch. */
const FRESH_ACCOUNT_WINDOW_MS = 2 * 60 * 1000;

async function accountExists(email: string): Promise<boolean> {
  const { rows } = await getDbExec().execute({
    sql: 'SELECT 1 AS present FROM "user" WHERE LOWER(email) = ? LIMIT 1',
    args: [email],
  });
  return rows.length > 0;
}

/**
 * Marks ONLY an account created within the last couple of minutes as verified.
 * Returns whether it is now verified. An older (pre-existing) row never matches.
 */
async function verifyFreshAccount(email: string, now: number): Promise<boolean> {
  await getDbExec().execute({
    sql: 'UPDATE "user" SET email_verified = TRUE WHERE LOWER(email) = ? AND created_at >= CAST(? AS TIMESTAMPTZ)',
    args: [email, new Date(now - FRESH_ACCOUNT_WINDOW_MS).toISOString()],
  });
  const { rows } = await getDbExec().execute({
    sql: 'SELECT email_verified FROM "user" WHERE LOWER(email) = ? LIMIT 1',
    args: [email],
  });
  const v = (rows[0] as Record<string, unknown> | undefined)?.email_verified;
  return v === true || v === 1 || v === "t" || v === "true" || v === "1";
}

export default defineAction({
  description:
    "Operator only (CLI, never HTTP or agent), development/test only: create the framework test accounts (admin and user) through the running dev server's own /_agent-native/auth/register endpoint. Newly created accounts are marked verified and the admin is allowlisted; accounts that already exist are never modified or promoted. Refuses unless MOCK_AUTH_ENABLED=true, NODE_ENV is development/test, this is not a deployed environment and no hosted database variable is configured.",
  http: false,
  agentTool: false,
  mcpTool: false,
  errors,
  authorize: (_args, ctx) => {
    if (ctx?.caller !== "cli") {
      errors.fail("Run this from the command line only.", "forbidden", {
        statusCode: 403,
      });
    }
  },
  schema: z.object({
    origin: z
      .string()
      .url()
      .default("http://localhost:8080")
      .describe(
        "Origin of the running dev server, e.g. http://localhost:8080; must be loopback",
      ),
  }),
  outputSchema: z.object({
    accounts: z.array(
      z.object({
        email: z.string(),
        role: z.enum(["admin", "user"]),
        status: z.enum(["created", "already_exists"]),
      }),
    ),
  }),
  run: async ({ origin }) => {
    const refusal = devSeedRefusal();
    if (refusal) {
      errors.noWrite(`Seeding refused: ${refusal}`, "seed_refused", { statusCode: 400 });
    }
    const host = new URL(origin).hostname;
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
      errors.noWrite("Seeding only talks to a loopback dev server.", "seed_refused", {
        statusCode: 400,
      });
    }

    const accounts: Array<{
      email: string;
      role: "admin" | "user";
      status: "created" | "already_exists";
    }> = [];

    for (const account of DEV_ACCOUNTS) {
      // Never touch an account that already exists: no register call, no
      // verification, no allowlisting. Someone else may own that email.
      if (await accountExists(account.email)) {
        accounts.push({ email: account.email, role: account.role, status: "already_exists" });
        continue;
      }

      const startedAt = Date.now();
      let res: Response;
      try {
        res = await fetch(new URL("/_agent-native/auth/register", origin), {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({
            email: account.email,
            password: account.password,
            name: account.name,
          }),
        });
      } catch {
        return errors.fail(
          `Could not reach the dev server at ${origin}. Start it with pnpm dev first.`,
          "server_unreachable",
          { statusCode: 503 },
        );
      }
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!(res.ok && body.ok)) {
        // Lost a race with another creator: treat as pre-existing, change nothing.
        if (/exist|already|taken/i.test(body.error ?? "")) {
          accounts.push({ email: account.email, role: account.role, status: "already_exists" });
          continue;
        }
        return errors.fail(
          `Registering ${account.email} failed (HTTP ${res.status}).`,
          "seed_refused",
          { statusCode: 502 },
        );
      }

      // Only an account this very run created (fresh row) is verified/allowlisted.
      const verified = await verifyFreshAccount(account.email, startedAt);
      if (!verified) {
        return errors.fail(
          `Created ${account.email} but could not verify it; it was not allowlisted.`,
          "seed_refused",
          { statusCode: 500 },
        );
      }
      if (account.role === "admin") {
        await getDb()
          .insert(schema.feedbackAdmins)
          .values({ email: account.email })
          .onConflictDoNothing({ target: schema.feedbackAdmins.email });
      }
      accounts.push({ email: account.email, role: account.role, status: "created" });
    }
    return { accounts };
  },
});
