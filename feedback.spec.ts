import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { ActionRunContext } from "@agent-native/core/action";
import { getDbExec } from "@agent-native/core/db";
import { runWithRequestContext } from "@agent-native/core/server/request-context";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { getDb, schema } from "../server/db";
import { createAuthUserTable, insertAuthUser } from "../server/lib/auth-test-helpers";
import { generateReviewReference } from "../server/lib/feedback-validation";
import { isPubliclyVisible } from "../server/lib/review-visibility";
import addAdmin from "./add-feedback-admin";
import getAdminSession from "./get-admin-session";
import getAnalytics from "./get-feedback-analytics";
import listContacts from "./list-contact-messages";
import listAdmins from "./list-feedback-admins";
import listPublic from "./list-public-reviews";
import listReviews from "./list-review-submissions";
import markHandled from "./mark-contact-handled";
import moderate from "./moderate-review";
import submitContact from "./submit-contact-message";
import submitReview from "./submit-review";

const ADMIN = "admin@example.test";
const uuid = () => crypto.randomUUID();
let privateReviewId = "";

function validReview(overrides: Record<string, unknown> = {}) {
  return {
    submissionId: uuid(),
    reviewerCategory: "student",
    rating: 5,
    fullName: "Pat Example Kumar",
    email: "pat@example.test",
    institution: "Example College",
    mobile: "9876543210",
    body: "Great service, would recommend.",
    publishConsent: true,
    privacyAcknowledged: true as const,
    adultConfirmed: true as const,
    ...overrides,
  };
}

/** Runs an action through its schema + authorize guard like the framework does. */
async function call(
  action: any,
  input: Record<string, unknown>,
  opts: { email?: string; caller?: ActionRunContext["caller"] } = {},
) {
  const ctx = {
    userEmail: opts.email,
    caller: opts.caller ?? "http",
  } as ActionRunContext;
  return runWithRequestContext({ userEmail: opts.email }, async () => {
    // Mirror dispatch: validate (and default/normalize) input with the schema.
    return action.run(action.schema.parse(input), ctx);
  });
}

beforeAll(async () => {
  const dir = path.resolve(__dirname, "../drizzle/migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const statements = readFileSync(path.join(dir, file), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sql of statements) await getDbExec().execute(sql);
  }
  // Admins must be verified framework accounts, not just allowlisted emails.
  await createAuthUserTable();
  await insertAuthUser(ADMIN, { verified: true });
});

describe("public submissions", () => {
  it("stores a review as pending and reads it back", async () => {
    const input = validReview();
    const res = await call(submitReview, input);
    expect(res).toMatchObject({
      id: input.submissionId,
      moderationStatus: "pending",
      alreadyReceived: false,
    });
    expect((res as any).reference).toMatch(
      new RegExp(`^TSN-REV-${new Date().getUTCFullYear()}-[A-Z2-9]{8}$`),
    );
    const [row] = await getDb().select().from(schema.reviews);
    expect(row?.moderationStatus).toBe("pending");
    expect(row?.displayName).toBe("Pat K.");
    expect(row?.privacyAcknowledgedAt).toBeTruthy();
    expect(row?.adultConfirmedAt).toBeTruthy();
    // Pending reviews are not public.
    const pub = await call(listPublic, { limit: 20, offset: 0 });
    expect(pub).toMatchObject({ total: 0, reviews: [], averageRating: null });
  });

  it("is idempotent for a retried submission and rejects id reuse with other content", async () => {
    const input = validReview({ email: "retry@example.test" });
    const first: any = await call(submitReview, input);
    const again = await call(submitReview, input);
    expect(again).toMatchObject({
      alreadyReceived: true,
      reference: first.reference,
    });
    await expect(
      call(submitReview, { ...input, body: "A different body entirely." }),
    ).rejects.toThrow(/already used/);
    const rows = await getDb().select().from(schema.reviews);
    expect(rows.filter((r) => r.id === input.submissionId)).toHaveLength(1);
  });

  it("rejects honeypot submissions without storing them", async () => {
    const input = validReview({
      email: "bot@example.test",
      website: "http://spam",
    });
    await expect(call(submitReview, input)).rejects.toThrow();
    const rows = await getDb().select().from(schema.reviews);
    expect(rows.some((r) => r.id === input.submissionId)).toBe(false);
  });

  it("throttles per email", async () => {
    const email = "flood@example.test";
    for (let i = 0; i < 3; i++) {
      await call(submitReview, validReview({ email }));
    }
    await expect(call(submitReview, validReview({ email }))).rejects.toThrow(
      /Too many/,
    );
  });

  it("stores contact messages", async () => {
    const id = uuid();
    const res = await call(submitContact, {
      submissionId: id,
      name: "Sam",
      email: "sam@example.test",
      message: "Hello, I have a question.",
      privacyAcknowledged: true,
    });
    expect(res).toMatchObject({ id, alreadyReceived: false });
    const rows = await getDb().select().from(schema.contactMessages);
    expect(rows.map((r) => r.id)).toContain(id);
    const row = rows.find((r) => r.id === id);
    expect(row?.privacyAcknowledgedAt).toBeInstanceOf(Date);
  });

  it("rejects contact messages without privacy acknowledgement and stores nothing", async () => {
    const base = {
      name: "Sam",
      email: "noconsent@example.test",
      message: "Hello, I have a question.",
    };
    for (const extra of [
      {},
      { privacyAcknowledged: false },
      { privacyAcknowledged: "true" },
      { privacyAcknowledged: null },
    ]) {
      const id = uuid();
      await expect(
        call(submitContact, { submissionId: id, ...base, ...extra }),
      ).rejects.toThrow();
      const rows = await getDb()
        .select()
        .from(schema.contactMessages)
        .where(eq(schema.contactMessages.id, id));
      expect(rows, JSON.stringify(extra)).toHaveLength(0);
    }
  });
});

describe("input validation", () => {
  it("rejects invalid ratings, emails, consent and control characters", async () => {
    const bad: Array<Record<string, unknown>> = [
      { rating: 0 },
      { rating: 6 },
      { rating: 4.5 },
      { email: "not-an-email" },
      { privacyAcknowledged: false },
      { privacyAcknowledged: undefined },
      { adultConfirmed: false },
      { adultConfirmed: undefined },
      { reviewerCategory: "alumni" },
      { reviewerCategory: undefined },
      { trainerRating: 0 },
      { trainerRating: 6 },
      { mobile: "abc" },
      { extraAnswers: { "Bad Key": "x" } },
      { extraAnswers: { ok_key: "" } },
      { body: "x".repeat(2001) },
      { suggestions: "x".repeat(2001) },
      { fullName: "   " },
      { fullName: "bad\u0000name" },
      { submissionId: "not-a-uuid" },
    ];
    for (const override of bad) {
      expect(
        (submitReview as any).schema.safeParse(validReview(override)).success,
        JSON.stringify(override),
      ).toBe(false);
    }
  });

  it("normalizes email and trims text", () => {
    const out = (submitReview as any).schema.parse(
      validReview({ email: "  Mixed@Example.TEST ", fullName: "  Pat  " }),
    );
    expect(out.email).toBe("mixed@example.test");
    expect(out.fullName).toBe("Pat");
  });

  it("accepts a minimal submission: optional fields omitted, consent defaults to false", () => {
    const out = (submitReview as any).schema.parse({
      submissionId: uuid(),
      reviewerCategory: "parent",
      rating: 3,
      fullName: "Ann Lee",
      email: "ann@example.test",
      privacyAcknowledged: true,
      adultConfirmed: true,
    });
    expect(out.publishConsent).toBe(false);
    expect(out.body).toBeUndefined();
    expect(out.trainerRating).toBeUndefined();
  });

  it("treats blank optional fields as omitted and normalizes mobile", () => {
    const out = (submitReview as any).schema.parse(
      validReview({
        body: "   ",
        suggestions: "",
        institution: "",
        mobile: "+91 98765-43210",
        topic: null,
      }),
    );
    expect(out.body).toBeUndefined();
    expect(out.suggestions).toBeUndefined();
    expect(out.institution).toBeUndefined();
    expect(out.mobile).toBe("+919876543210");
    expect(out.topic).toBeUndefined();
  });

  it("stores the full optional payload and keeps non-consented reviews out of the public list", async () => {
    const input = validReview({
      email: "full@example.test",
      reviewerCategory: "faculty",
      trainerRating: 4,
      institution: "Example College",
      mobile: "9876543210",
      suggestions: "More hands-on labs please.",
      topic: "Cloud basics",
      extraAnswers: { heard_about_us: "Friend" },
      publishConsent: false,
    });
    const res: any = await call(submitReview, input);
    const [row] = await getDb()
      .select()
      .from(schema.reviews)
      .where(eq(schema.reviews.id, res.id));
    expect(row).toMatchObject({
      reviewerCategory: "faculty",
      trainerRating: 4,
      institution: "Example College",
      mobile: "9876543210",
      topic: "Cloud basics",
      extraAnswers: { heard_about_us: "Friend" },
      publishConsentAt: null,
    });

    privateReviewId = res.id;
  });

  it("requires institution and mobile for students on the server, but not for other categories", async () => {
    for (const override of [
      { institution: undefined },
      { institution: "   " },
      { mobile: undefined },
      { mobile: "" },
    ]) {
      const input = validReview({
        email: "student-gap@example.test",
        ...override,
      });
      await expect(
        call(submitReview, input),
        JSON.stringify(override),
      ).rejects.toThrow(/Students must enter/);
      const rows = await getDb()
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.id, input.submissionId));
      expect(rows).toHaveLength(0);
    }
    // Malformed mobile is still rejected by the schema for students.
    expect(
      (submitReview as any).schema.safeParse(validReview({ mobile: "12345" }))
        .success,
    ).toBe(false);

    const parent = validReview({
      email: "parent-ok@example.test",
      reviewerCategory: "parent",
      institution: undefined,
      mobile: undefined,
    });
    await expect(call(submitReview, parent)).resolves.toMatchObject({
      alreadyReceived: false,
    });
  });

  it("generates unique references", () => {
    const refs = new Set(
      Array.from({ length: 500 }, () => generateReviewReference()),
    );
    expect(refs.size).toBe(500);
  });
});

describe("admin gating and moderation", () => {
  let reviewId: string;

  beforeAll(async () => {
    const input = validReview({ email: "mod@example.test" });
    reviewId = input.submissionId;
    await call(submitReview, input);
  });

  it("denies admin actions to anonymous and non-admin callers, and when no admin exists", async () => {
    await expect(call(listReviews, { status: "all" })).rejects.toThrow(
      /Sign in/,
    );
    await expect(
      call(listReviews, { status: "all" }, { email: ADMIN }),
    ).rejects.toThrow(/do not have access/);
    await expect(
      call(listContacts, { handled: "all" }, { email: ADMIN }),
    ).rejects.toThrow(/do not have access/);
  });

  it("only the CLI can add an admin", async () => {
    await expect(
      call(addAdmin, { email: ADMIN }, { caller: "http" }),
    ).rejects.toThrow(/command line/);
    await expect(
      call(addAdmin, { email: ADMIN }, { caller: "cli" }),
    ).resolves.toMatchObject({ email: ADMIN, added: true });
  });

  it("an approved review without publication consent stays out of the public list", async () => {
    await call(
      moderate,
      { id: privateReviewId, decision: "approve" },
      { email: ADMIN },
    );
    const pub: any = await call(listPublic, { limit: 50, offset: 0 });
    expect(pub.reviews.some((r: any) => r.id === privateReviewId)).toBe(false);
    const admin: any = await call(
      listReviews,
      { status: "approved" },
      { email: ADMIN },
    );
    const mine = admin.reviews.find((r: any) => r.id === privateReviewId);
    expect(mine).toMatchObject({
      publishConsent: false,
      isPublic: false,
      mobile: "9876543210",
      fullName: "Pat Example Kumar",
    });
  });

  it("admin can list with PII, moderate, and public sees only approved without PII", async () => {
    const list: any = await call(
      listReviews,
      { status: "pending" },
      { email: ADMIN },
    );
    expect(
      list.reviews.find((r: any) => r.id === reviewId)?.reviewerEmail,
    ).toBe("mod@example.test");

    const res = await call(
      moderate,
      { id: reviewId, decision: "approve" },
      { email: ADMIN },
    );
    expect(res).toMatchObject({ moderationStatus: "approved", changed: true });
    await expect(
      call(moderate, { id: reviewId, decision: "approve" }, { email: ADMIN }),
    ).resolves.toMatchObject({ changed: false });
    await expect(
      call(moderate, { id: "missing", decision: "approve" }, { email: ADMIN }),
    ).rejects.toThrow(/not found/);

    const pub: any = await call(listPublic, { limit: 20, offset: 0 });
    expect(pub.total).toBe(1);
    expect(pub.reviews[0].id).toBe(reviewId);
    expect(Object.keys(pub.reviews[0]).sort()).toEqual([
      "body",
      "createdAt",
      "displayName",
      "id",
      "rating",
      "reviewerCategory",
    ]);
    expect(JSON.stringify(pub)).not.toContain("example.test");
    expect(JSON.stringify(pub)).not.toContain("Example Kumar");
    expect(pub.reviews[0].displayName).toBe("Pat K.");

    await call(
      moderate,
      { id: reviewId, decision: "reject" },
      { email: ADMIN },
    );
    const after: any = await call(listPublic, { limit: 20, offset: 0 });
    expect(after.total).toBe(0);
  });

  it("never publishes approved reviews lacking privacy acknowledgement or publication consent", async () => {
    const base = {
      rating: 4,
      displayName: "Legacy L.",
      reviewerEmail: "legacy@example.test",
      moderationStatus: "approved",
    };
    const ids = {
      legacyNoAck: uuid(),
      ackNoConsent: uuid(),
      both: uuid(),
    };
    const now = new Date();
    await getDb()
      .insert(schema.reviews)
      .values([
        // Legacy row: consented to publish but never acknowledged privacy.
        {
          ...base,
          id: ids.legacyNoAck,
          publishConsentAt: now,
          privacyAcknowledgedAt: null,
        },
        // Acknowledged privacy but did not consent to publication.
        {
          ...base,
          id: ids.ackNoConsent,
          publishConsentAt: null,
          privacyAcknowledgedAt: now,
        },
        {
          ...base,
          id: ids.both,
          publishConsentAt: now,
          privacyAcknowledgedAt: now,
        },
      ]);
    try {
      const pub: any = await call(listPublic, { limit: 50, offset: 0 });
      const listed = pub.reviews.map((r: any) => r.id);
      expect(listed).toContain(ids.both);
      expect(listed).not.toContain(ids.legacyNoAck);
      expect(listed).not.toContain(ids.ackNoConsent);
      // The count only covers publishable rows.
      expect(pub.total).toBe(listed.length);
    } finally {
      for (const id of Object.values(ids)) {
        await getDb().delete(schema.reviews).where(eq(schema.reviews.id, id));
      }
    }
  });

  it("admin can mark contact messages handled", async () => {
    const id = uuid();
    await call(submitContact, {
      submissionId: id,
      name: "Lee",
      email: "lee@example.test",
      message: "Please call me back.",
      privacyAcknowledged: true,
    });
    const done: any = await call(
      markHandled,
      { id, handled: true },
      { email: ADMIN },
    );
    expect(done.handledAt).toBeTruthy();
    const open: any = await call(
      listContacts,
      { handled: "open" },
      { email: ADMIN },
    );
    expect(open.messages.some((m: any) => m.id === id)).toBe(false);
  });
});

describe("admin screens data", () => {
  it("denies the session, analytics and admin-list actions to anonymous and non-admin callers", async () => {
    for (const action of [getAdminSession, getAnalytics, listAdmins]) {
      await expect(call(action, {})).rejects.toThrow(/Sign in/);
      await expect(
        call(action, {}, { email: "stranger@example.test" }),
      ).rejects.toThrow(/do not have access/);
    }
  });

  it("reports the admin session and allowlist", async () => {
    await expect(call(getAdminSession, {}, { email: ADMIN })).resolves.toEqual({
      email: ADMIN,
    });
    const res: any = await call(listAdmins, {}, { email: ADMIN });
    expect(res.admins.map((a: any) => a.email)).toContain(ADMIN);
  });

  it("filters reviews by search text, category, rating and id", async () => {
    const input = validReview({
      email: "filter@example.test",
      reviewerCategory: "parent",
      rating: 2,
      fullName: "Zed Uniquesurname",
      body: "Needle-in-haystack 100%_literal feedback.",
    });
    await call(submitReview, input);
    const run = (extra: Record<string, unknown>) =>
      call(listReviews, { status: "all", ...extra }, { email: ADMIN }) as any;

    const byName = await run({ search: "uniquesurname" });
    expect(byName.reviews.map((r: any) => r.id)).toEqual([input.submissionId]);
    // LIKE wildcards in the search text are matched literally.
    expect((await run({ search: "100%_literal" })).total).toBe(1);
    expect((await run({ search: "%" })).total).toBe(1);
    expect((await run({ search: "nomatchwhatsoever" })).total).toBe(0);
    expect(
      (await run({ category: "parent", rating: 2 })).total,
    ).toBeGreaterThan(0);
    expect(
      (await run({ category: "parent", rating: 2, search: "uniquesurname" }))
        .total,
    ).toBe(1);
    expect((await run({ rating: 1 })).total).toBe(0);
    const byId = await run({ id: input.submissionId });
    expect(byId.total).toBe(1);
    expect(byId.reviews[0].id).toBe(input.submissionId);
  });

  it("filters contact messages by search text and id", async () => {
    const id = uuid();
    await call(submitContact, {
      submissionId: id,
      name: "Searchable Sender",
      email: "searchable@example.test",
      subject: "Quote request",
      message: "Looking for a workshop quote.",
      privacyAcknowledged: true,
    });
    const run = (extra: Record<string, unknown>) =>
      call(listContacts, { handled: "all", ...extra }, { email: ADMIN }) as any;
    expect((await run({ search: "searchable sender" })).total).toBe(1);
    expect((await run({ search: "workshop quote" })).total).toBe(1);
    expect((await run({ search: "nomatchwhatsoever" })).total).toBe(0);
    expect((await run({ id })).messages[0].id).toBe(id);
  });

  it("computes analytics from the database without personal data", async () => {
    const all: any = await call(
      listReviews,
      { status: "all", limit: 100 },
      { email: ADMIN },
    );
    const contacts: any = await call(
      listContacts,
      { handled: "all", limit: 100 },
      { email: ADMIN },
    );
    const stats: any = await call(getAnalytics, {}, { email: ADMIN });

    expect(stats.reviews.total).toBe(all.total);
    for (const status of ["pending", "approved", "rejected"]) {
      expect(stats.reviews[status]).toBe(
        all.reviews.filter((r: any) => r.moderationStatus === status).length,
      );
    }
    const ratings = all.reviews.map((r: any) => r.rating as number);
    const avg =
      ratings.reduce((a: number, b: number) => a + b, 0) / ratings.length;
    expect(stats.reviews.averageRating).toBeCloseTo(avg, 2);
    expect(
      stats.reviews.ratingDistribution.reduce(
        (a: number, d: any) => a + d.count,
        0,
      ),
    ).toBe(all.total);
    expect(stats.reviews.monthly).toHaveLength(12);
    expect(
      stats.reviews.monthly.reduce((a: number, m: any) => a + m.count, 0),
    ).toBe(all.total);
    expect(stats.contacts.total).toBe(contacts.total);
    expect(stats.contacts.open).toBe(
      contacts.messages.filter((m: any) => !m.handledAt).length,
    );
    expect(stats.contacts.open + stats.contacts.handled).toBe(contacts.total);
    expect(JSON.stringify(stats)).not.toContain("example.test");
  });
});

describe("admin aggregates are not limited by pagination", () => {
  const BULK = 130;

  beforeAll(async () => {
    const statuses = ["pending", "approved", "rejected"] as const;
    const categories = ["student", "faculty", "parent"] as const;
    await getDb()
      .insert(schema.reviews)
      .values(
        Array.from({ length: BULK }, (_, i) => ({
          id: uuid(),
          rating: (i % 5) + 1,
          reviewerCategory: categories[i % 3],
          displayName: `Bulk ${i}`,
          reviewerEmail: `bulk${i}@example.test`,
          moderationStatus: statuses[i % 3],
          publishConsentAt: i % 2 === 0 ? new Date() : null,
        })),
      );
    await getDb()
      .insert(schema.contactMessages)
      .values(
        Array.from({ length: 110 }, (_, i) => ({
          id: uuid(),
          name: `Bulk Sender ${i}`,
          email: `sender${i}@example.test`,
          message: `Bulk message ${i}`,
          handledAt: i % 4 === 0 ? new Date() : null,
        })),
      );
  });

  it("list totals exceed the page size and pages are stable and disjoint", async () => {
    const page = (offset: number) =>
      call(
        listReviews,
        { status: "all", limit: 100, offset },
        { email: ADMIN },
      ) as Promise<any>;
    const first = await page(0);
    const second = await page(100);
    expect(first.total).toBeGreaterThan(100);
    expect(first.reviews).toHaveLength(100);
    expect(second.reviews.length).toBe(first.total - 100);
    const ids = new Set(
      [...first.reviews, ...second.reviews].map((r: any) => r.id),
    );
    expect(ids.size).toBe(first.total);
  });

  it("analytics equal independent database aggregates, not what one page shows", async () => {
    const rows = await getDb().select().from(schema.reviews);
    const contacts = await getDb().select().from(schema.contactMessages);
    const stats: any = await call(getAnalytics, {}, { email: ADMIN });
    const page: any = await call(
      listReviews,
      { status: "all", limit: 100 },
      { email: ADMIN },
    );

    expect(rows.length).toBeGreaterThan(page.reviews.length);
    expect(stats.reviews.total).toBe(rows.length);
    expect(
      stats.reviews.pending + stats.reviews.approved + stats.reviews.rejected,
    ).toBe(rows.length);
    for (const status of ["pending", "approved", "rejected"]) {
      expect(stats.reviews[status]).toBe(
        rows.filter((r) => r.moderationStatus === status).length,
      );
    }
    expect(stats.reviews.averageRating).toBeCloseTo(
      rows.reduce((a, r) => a + r.rating, 0) / rows.length,
      2,
    );
    for (const d of stats.reviews.ratingDistribution) {
      expect(d.count).toBe(rows.filter((r) => r.rating === d.rating).length);
    }
    expect(stats.reviews.publicCount).toBe(
      rows.filter(
        (r) =>
          r.moderationStatus === "approved" &&
          r.publishConsentAt &&
          r.privacyAcknowledgedAt,
      ).length,
    );
    expect(
      stats.reviews.byCategory.reduce((a: number, c: any) => a + c.count, 0),
    ).toBe(rows.length);

    expect(stats.contacts.total).toBe(contacts.length);
    expect(stats.contacts.open).toBe(
      contacts.filter((m) => !m.handledAt).length,
    );
    expect(stats.contacts.handled).toBe(
      contacts.filter((m) => m.handledAt).length,
    );
  });

  it("search totals count all matches, beyond one page", async () => {
    const res: any = await call(
      listContacts,
      { handled: "all", search: "bulk message", limit: 20, offset: 0 },
      { email: ADMIN },
    );
    expect(res.total).toBe(110);
    expect(res.messages).toHaveLength(20);
  });
});

describe("PII stays behind server-side admin guards", () => {
  const guarded = {
    "list-review-submissions": listReviews,
    "list-contact-messages": listContacts,
    "moderate-review": moderate,
    "mark-contact-handled": markHandled,
    "get-feedback-analytics": getAnalytics,
    "list-feedback-admins": listAdmins,
    "get-admin-session": getAdminSession,
  } as Record<string, any>;

  it("every admin action declares an admin authorize guard and is hidden from agents", () => {
    for (const name of Object.keys(guarded)) {
      // `defineAction` folds `authorize` into `run`, so check the declaration.
      const source = readFileSync(
        path.resolve(__dirname, `${name}.ts`),
        "utf8",
      );
      expect(source, name).toMatch(
        /authorize:\s*(authorizeFeedbackAdmin|authorizeAdmin)\b/,
      );
      expect(source, name).toMatch(/agentTool:\s*false/);
      expect(guarded[name].agentTool, name).toBe(false);
    }
  });

  it("PII-bearing reads are never persisted in the browser cache", () => {
    for (const name of [
      "list-review-submissions",
      "list-contact-messages",
      "get-feedback-analytics",
      "list-feedback-admins",
    ]) {
      expect(guarded[name].persistInBrowser, name).toBe(false);
    }
  });

  it("anonymous and non-admin callers never receive data from any admin action", async () => {
    const inputs: Record<string, Record<string, unknown>> = {
      "list-review-submissions": { status: "all" },
      "list-contact-messages": { handled: "all" },
      "moderate-review": { id: "x", decision: "approve" },
      "mark-contact-handled": { id: "x", handled: true },
      "get-feedback-analytics": {},
      "list-feedback-admins": {},
      "get-admin-session": {},
    };
    for (const [name, action] of Object.entries(guarded)) {
      await expect(call(action, inputs[name] ?? {}), name).rejects.toThrow(
        /Sign in/,
      );
      await expect(
        call(action, inputs[name] ?? {}, { email: "stranger@example.test" }),
        name,
      ).rejects.toThrow(/do not have access/);
    }
  });
});

describe("public eligibility: approved AND consent AND privacy acknowledgement", () => {
  const ids = {
    eligible: uuid(),
    legacyNoAck: uuid(),
    noConsent: uuid(),
    pending: uuid(),
    rejected: uuid(),
  };

  beforeAll(async () => {
    const base = (id: string, name: string) => ({
      id,
      rating: 4,
      displayName: name,
      reviewerEmail: `${name.toLowerCase().replace(/\W/g, "")}@legacy.test`,
      publishConsentAt: new Date(),
      privacyAcknowledgedAt: new Date(),
      moderationStatus: "approved",
    });
    await getDb()
      .insert(schema.reviews)
      .values([
        base(ids.eligible, "Eligible E."),
        // Legacy row: approved and consented, but no recorded acknowledgement.
        {
          ...base(ids.legacyNoAck, "Legacy L."),
          privacyAcknowledgedAt: null,
        },
        { ...base(ids.noConsent, "NoConsent N."), publishConsentAt: null },
        { ...base(ids.pending, "Pending P."), moderationStatus: "pending" },
        { ...base(ids.rejected, "Rejected R."), moderationStatus: "rejected" },
      ]);
  });

  const adminRows = async () => {
    const res: any = await call(
      listReviews,
      { status: "all", limit: 100 },
      { email: ADMIN },
    );
    return res.reviews as any[];
  };

  it("never publishes a legacy approved row without a privacy acknowledgement", async () => {
    const pub: any = await call(listPublic, { limit: 50, offset: 0 });
    const publicIds = pub.reviews.map((r: any) => r.id);
    expect(publicIds).toContain(ids.eligible);
    for (const id of [
      ids.legacyNoAck,
      ids.noConsent,
      ids.pending,
      ids.rejected,
    ]) {
      expect(publicIds).not.toContain(id);
    }
  });

  it("admin isPublic matches exactly what visitors can see", async () => {
    const rows = await adminRows();
    const byId = (id: string) => rows.find((r) => r.id === id);
    expect(byId(ids.eligible).isPublic).toBe(true);
    // The legacy row is approved with consent, yet admins must not be told it is public.
    expect(byId(ids.legacyNoAck)).toMatchObject({
      moderationStatus: "approved",
      publishConsent: true,
      privacyAcknowledgedAt: null,
      isPublic: false,
    });
    expect(byId(ids.noConsent).isPublic).toBe(false);
    expect(byId(ids.pending).isPublic).toBe(false);
    expect(byId(ids.rejected).isPublic).toBe(false);

    const pub: any = await call(listPublic, { limit: 50, offset: 0 });
    expect(
      rows
        .filter((r) => r.isPublic)
        .map((r) => r.id)
        .sort(),
    ).toEqual(pub.reviews.map((r: any) => r.id).sort());
  });

  it("analytics public count equals the public total and explains withheld approvals", async () => {
    const pub: any = await call(listPublic, { limit: 1, offset: 0 });
    const stats: any = await call(getAnalytics, {}, { email: ADMIN });
    expect(stats.reviews.publicCount).toBe(pub.total);
    expect(stats.reviews.approvedNotPublic).toBe(
      stats.reviews.approved - stats.reviews.publicCount,
    );
    // At least the legacy-no-ack and no-consent rows are approved but withheld.
    expect(stats.reviews.approvedNotPublic).toBeGreaterThanOrEqual(2);
  });

  it("the in-memory predicate agrees with the SQL condition", () => {
    const now = new Date();
    const row = {
      moderationStatus: "approved",
      privacyAcknowledgedAt: now,
      publishConsentAt: now,
    };
    expect(isPubliclyVisible(row)).toBe(true);
    expect(isPubliclyVisible({ ...row, privacyAcknowledgedAt: null })).toBe(
      false,
    );
    expect(isPubliclyVisible({ ...row, publishConsentAt: null })).toBe(false);
    expect(isPubliclyVisible({ ...row, moderationStatus: "pending" })).toBe(
      false,
    );
  });
});
