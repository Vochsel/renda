import { sql } from "drizzle-orm";
import {
  bigint, boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex,
} from "drizzle-orm/pg-core";

const id = (prefix: string) =>
  text("id").primaryKey().$defaultFn(() => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const orgs = pgTable("orgs", {
  id: id("org"),
  workosOrgId: text("workos_org_id").unique(),
  name: text("name").notNull(),
  // Anonymous trials (POST /api/v1/auth/trial): no user until someone claims it at /claim?token=…
  isTrial: boolean("is_trial").notNull().default(false),
  claimTokenHash: text("claim_token_hash").unique(),
  trialExpiresAt: timestamp("trial_expires_at", { withTimezone: true }),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  /** Version of the Terms (lib/legal.ts TERMS_VERSION) accepted for this workspace, and when. */
  termsVersion: text("terms_version"),
  termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }),
  /**
   * Account deletion (lib/account-deletion.ts): the row stays as an anonymised tombstone so usage_events and
   * billing (invoicing/tax records) keep their foreign key; purgedAt is set once its R2 objects are gone.
   */
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  purgedAt: timestamp("purged_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/** One row per anonymous trial, for per-IP rate limiting (IP stored hashed). */
export const trialRequests = pgTable("trial_requests", {
  id: id("trq"),
  ipHash: text("ip_hash").notNull(),
  orgId: text("org_id").references(() => orgs.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [index("trial_requests_ip_created_idx").on(t.ipHash, t.createdAt)]);

export const users = pgTable("users", {
  id: id("usr"),
  workosUserId: text("workos_user_id").notNull().unique(),
  email: text("email").notNull(),
  name: text("name"),
  termsVersion: text("terms_version"),
  termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const memberships = pgTable("memberships", {
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("owner"),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId] })]);

export const apiKeys = pgTable("api_keys", {
  id: id("key"),
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  hash: text("hash").notNull().unique(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("api_keys_org_idx").on(t.orgId)]);

export const deviceCodes = pgTable("device_codes", {
  deviceCodeHash: text("device_code_hash").primaryKey(),
  userCode: text("user_code").notNull().unique(),
  status: text("status", { enum: ["pending", "approved", "denied", "consumed"] }).notNull().default("pending"),
  orgId: text("org_id").references(() => orgs.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const assets = pgTable("assets", {
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  sha256: text("sha256").notNull(),
  filename: text("filename").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  contentType: text("content_type").notNull(),
  // Set once this org's uploaded bytes have been hashed and matched sha256 (see lib/assets.ts).
  // Until then the asset can't be used: knowing a hash isn't proof of having the file.
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  /** Last registration or use in a job; the retention sweep deletes registrations unused for 30 days. */
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.sha256] }),
  index("assets_sha256_idx").on(t.sha256),
  index("assets_last_used_idx").on(t.lastUsedAt),
]);

/** Fixed-window request counters for rate limiting (keys are hashed; see lib/ratelimit.ts). */
export const rateLimits = pgTable("rate_limits", {
  bucket: text("bucket").notNull(),
  key: text("key").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: bigint("count", { mode: "number" }).notNull().default(0),
}, (t) => [primaryKey({ columns: [t.bucket, t.key, t.windowStart] }), index("rate_limits_window_idx").on(t.windowStart)]);

export type JobOutput = {
  name: string;
  key: string;
  contentType: string;
  bytes: number;
  /** Render pass for non-beauty outputs (depth, normal, …). */
  pass?: string;
  /** Gallery metadata written by the worker (absent on outputs from before it existed). */
  width?: number;
  height?: number;
  thumbKey?: string;
  placeholder?: string;
};

/** Live metering snapshot: latest heartbeat per running container (chunk). Not billing — see usage_events. */
export type JobLive = {
  updatedAt: number;
  chunks: Record<string, { hardware: string; elapsed: number; at: number; final?: boolean }>;
};

/**
 * Hosted scene projects (lib/projects.ts): a folder of source files with linear, immutable versions. File bytes are
 * ordinary `assets/<sha256>` objects, shared between versions; the retention sweep keeps any asset a row in
 * project_files or project_proxies points at.
 */
export const projects = pgTable("projects", {
  id: id("prj"),
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  /** Unique per org; what the CLI and URLs use. */
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  /** Latest version number; 0 until the first push. */
  head: integer("head").notNull().default(0),
  /** Address of the public page (/p/<slug>); kept when unpublished so republishing restores the same link. */
  publicSlug: text("public_slug").unique(),
  /** The version the public page shows; null = not public. */
  publishedVersion: integer("published_version"),
  /** The public page follows new versions. */
  publishLatest: boolean("publish_latest").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("projects_org_slug_idx").on(t.orgId, t.slug), index("projects_org_updated_idx").on(t.orgId, t.updatedAt)]);

export const projectVersions = pgTable("project_versions", {
  id: id("ver"),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  number: integer("number").notNull(),
  message: text("message").notNull(),
  /** Project path of the scene to open and render. */
  entry: text("entry"),
  fileCount: integer("file_count").notNull(),
  totalBytes: bigint("total_bytes", { mode: "number" }).notNull(),
  createdBy: text("created_by"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("project_versions_number_idx").on(t.projectId, t.number)]);

export const projectFiles = pgTable("project_files", {
  versionId: text("version_id").notNull().references(() => projectVersions.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  orgId: text("org_id").notNull(),
  sha256: text("sha256").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  contentType: text("content_type").notNull(),
}, (t) => [primaryKey({ columns: [t.versionId, t.path] }), index("project_files_asset_idx").on(t.orgId, t.sha256)]);

/** A GLB of a version's scene with everything evaluated: made in the browser, or by a Blender render job. */
export const projectProxies = pgTable("project_proxies", {
  versionId: text("version_id").notNull().references(() => projectVersions.id, { onDelete: "cascade" }),
  /** The scene file it stands in for. */
  path: text("path").notNull(),
  orgId: text("org_id").notNull(),
  source: text("source", { enum: ["upload", "render"] }).notNull(),
  /** Null while the render job that makes it is running. */
  sha256: text("sha256"),
  size: bigint("size", { mode: "number" }),
  jobId: text("job_id"),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.versionId, t.path] }), index("project_proxies_asset_idx").on(t.orgId, t.sha256), index("project_proxies_job_idx").on(t.jobId)]);

export const jobs = pgTable("jobs", {
  id: id("job"),
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  createdBy: text("created_by"),
  kind: text("kind", { enum: ["scene", "hyperframes"] }).notNull().default("scene"),
  status: text("status", {
    enum: ["queued", "planning", "rendering", "encoding", "succeeded", "failed", "canceled"],
  }).notNull().default("queued"),
  priority: text("priority", { enum: ["economy", "standard", "rush"] }).notNull().default("standard"),
  package: jsonb("package").notNull(),
  name: text("name"),
  engine: text("engine"),
  hardware: text("hardware"),
  progress: real("progress").notNull().default(0),
  warnings: jsonb("warnings").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  error: text("error"),
  outputs: jsonb("outputs").$type<JobOutput[]>().notNull().default(sql`'[]'::jsonb`),
  secondsCpu: doublePrecision("seconds_cpu").notNull().default(0),
  secondsGpuL4: doublePrecision("seconds_gpu_l4").notNull().default(0),
  secondsGpuL40s: doublePrecision("seconds_gpu_l40s").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  live: jsonb("live").$type<JobLive>(),
  cached: boolean("cached").notNull().default(false),
  cacheKey: text("cache_key"),
  modalCallId: text("modal_call_id"),
  idempotencyKey: text("idempotency_key"),
  estimate: jsonb("estimate"),
  /** Submitter's cap for this job; the job is stopped once billed + running cost passes it. */
  maxCostUsd: doublePrecision("max_cost_usd"),
  /** Last accepted worker event (status, meter, heartbeat, …): the sweep fails jobs that go quiet. */
  lastEventAt: timestamp("last_event_at", { withTimezone: true }),
  /** For layered submissions: the package as sent plus which layer set each field of `package`. */
  source: jsonb("source").$type<{ submitted: unknown; layers: string[]; provenance: Record<string, string> }>(),
  /** The project version this renders (submitted from a project), so its page can show its renders. */
  projectVersionId: text("project_version_id").references(() => projectVersions.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** Set once the job's R2 prefix has been deleted (by the customer, retention, or account deletion). */
  outputsDeletedAt: timestamp("outputs_deleted_at", { withTimezone: true }),
}, (t) => [
  index("jobs_org_created_idx").on(t.orgId, t.createdAt),
  uniqueIndex("jobs_org_idem_idx").on(t.orgId, t.idempotencyKey),
  index("jobs_cache_key_idx").on(t.cacheKey),
  index("jobs_project_version_idx").on(t.projectVersionId).where(sql`${t.projectVersionId} is not null`),
  index("jobs_outputs_expiry_idx").on(t.finishedAt).where(sql`${t.outputsDeletedAt} is null`),
]);

// Billing records, kept for invoicing and tax after account deletion (which anonymises the org and job rows
// instead of deleting them), so these foreign keys restrict rather than cascade.
export const usageEvents = pgTable("usage_events", {
  jobId: text("job_id").notNull().references(() => jobs.id, { onDelete: "restrict" }),
  chunk: text("chunk").notNull().$type<string>(), // frame-chunk index, or "orchestrate" | "encode" | "hyperframes"
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "restrict" }),
  hardware: text("hardware").notNull(),
  seconds: doublePrecision("seconds").notNull(),
  freeSeconds: doublePrecision("free_seconds").notNull().default(0),
  billedSeconds: doublePrecision("billed_seconds").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  reportedToStripe: boolean("reported_to_stripe").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.jobId, t.chunk] }), index("usage_org_created_idx").on(t.orgId, t.createdAt)]);

export const billing = pgTable("billing", {
  orgId: text("org_id").primaryKey().references(() => orgs.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").unique(),
  hasPaymentMethod: boolean("has_payment_method").notNull().default(false),
  freeSecondsRemaining: doublePrecision("free_seconds_remaining").notNull(),
  /** The metered subscription and its Stripe status (past_due / unpaid / canceled stop card-paid renders). */
  stripeSubscriptionId: text("stripe_subscription_id"),
  subscriptionStatus: text("subscription_status"),
  /** Jobs between submit and a terminal status; caps concurrency. Recounted by the sweep. */
  activeJobs: integer("active_jobs").notNull().default(0),
  /** Optional monthly spend cap in USD (null = none; prepaid credit already caps spend). */
  monthlyLimitUsd: doublePrecision("monthly_limit_usd"),
  /** Prepaid render credit in USD. Usage draws it down; it can dip slightly below 0 while a job is stopped. */
  creditUsd: doublePrecision("credit_usd").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});


/** Prepaid credit bought through Stripe Checkout. One row per session, so a replayed webhook can't credit twice. */
export const creditPurchases = pgTable("credit_purchases", {
  stripeSessionId: text("stripe_session_id").primaryKey(),
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "restrict" }),
  paymentIntentId: text("payment_intent_id").unique(),
  amountUsd: doublePrecision("amount_usd").notNull(),
  /** Total refunded so far (charge.refunded); the balance is reduced by each increase. */
  refundedUsd: doublePrecision("refunded_usd").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [index("credit_purchases_org_idx").on(t.orgId)]);
