/** Hand-written OpenAPI 3.1 for the public API. Keep in sync with app/api/v1/**. */
export function openapi(baseUrl: string) {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: object) => ({ content: { "application/json": { schema } } });
  const err = { description: "Error", ...json(ref("Error")) };
  const body = (schema: object) => ({ required: true, ...json(schema) });
  const ok = (schema: object, description = "OK") => ({ description, ...json(schema) });
  const authed = { security: [{ bearer: [] }] };
  const projectParams = [{ name: "project", in: "path", required: true, description: "Slug or id", schema: { type: "string" } }];
  const versionParams = [...projectParams, { name: "version", in: "path", required: true, description: "A number, head or published", schema: { type: "string" } }];

  return {
    openapi: "3.1.0",
    info: {
      title: "Renda API",
      version: "1.0.0",
      description: "Agent-first cloud rendering for 3D files and scenes. Every error includes a `hint` describing the next step.",
    },
    servers: [{ url: `${baseUrl}/api/v1` }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "API key: rnd_live_…" } },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message", "hint"],
              properties: { code: { type: "string" }, message: { type: "string" }, hint: { type: "string" }, issues: { type: "array", items: { type: "object" } } },
            },
          },
        },
        RendaPackage: { $ref: `${baseUrl}/api/v1/schema.json` },
        HyperframesPackage: {
          type: "object",
          required: ["project"],
          properties: {
            project: { type: "string", description: "asset://<sha256> of a zipped HyperFrames project, or https URL" },
            name: { type: "string" }, composition: { type: "string" },
            width: { type: "integer" }, height: { type: "integer" }, fps: { type: "number" },
            format: { enum: ["mp4", "webm", "mov", "gif"] }, quality: { enum: ["draft", "looks", "delivery"] },
            durationSec: { type: "number" }, variables: { type: "object" },
          },
        },
        JobRequest: {
          type: "object",
          required: ["package"],
          properties: {
            package: { oneOf: [ref("RendaPackage"), ref("HyperframesPackage")] },
            kind: { enum: ["scene", "hyperframes"], default: "scene" },
            priority: { enum: ["economy", "standard", "rush"], default: "standard" },
            idempotencyKey: { type: "string" },
            maxCostUsd: { type: "number", description: "Refuse the job if its estimate is above this (422 job_over_budget), and stop it if it runs past it." },
          },
        },
        Job: {
          type: "object",
          properties: {
            id: { type: "string" }, kind: { enum: ["scene", "hyperframes"] }, name: { type: ["string", "null"] },
            status: { enum: ["queued", "planning", "rendering", "encoding", "succeeded", "failed", "canceled"] },
            priority: { enum: ["economy", "standard", "rush"] }, progress: { type: "number", minimum: 0, maximum: 1 },
            engine: { type: "string" }, hardware: { enum: ["cpu", "gpu-l4", "gpu-l40s"] },
            createdAt: { type: "string", format: "date-time" }, startedAt: { type: "string", format: "date-time" }, finishedAt: { type: "string", format: "date-time" },
            billedSeconds: { type: "number" }, costUsd: { type: "number" }, cached: { type: "boolean" },
            warnings: { type: "array", items: { type: "string" } }, error: { type: "string" }, estimate: ref("Estimate"),
            outputs: { type: "array", items: { type: "object", properties: { name: { type: "string" }, url: { type: "string", format: "uri" }, contentType: { type: "string" }, bytes: { type: "integer" } } } },
            project: { type: "object", description: "The hosted project version it was rendered from, if any (only on GET /jobs/{id})", properties: { slug: { type: "string" }, name: { type: "string" }, version: { type: "integer" }, url: { type: "string" } } },
            live: {
              type: "object",
              description: "Only while the job is running: billed seconds so far plus running containers, at list price (what the job is drawing from prepaid credit). Interpolate with costUsd + ratePerSecond × (now − updatedAt).",
              properties: {
                seconds: { type: "object", properties: { cpu: { type: "number" }, "gpu-l4": { type: "number" }, "gpu-l40s": { type: "number" } } },
                costUsd: { type: "number" }, activeContainers: { type: "integer" }, ratePerSecond: { type: "number" },
                updatedAt: { type: "string", format: "date-time" },
              },
            },
          },
        },
        Project: {
          type: "object",
          properties: {
            id: { type: "string" }, slug: { type: "string" }, name: { type: "string" }, head: { type: "integer", description: "Latest version number; 0 before the first push" },
            url: { type: "string", description: "The project's page (sign-in needed)" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" },
            published: { type: ["object", "null"], properties: { version: { type: "integer" }, latest: { type: "boolean", description: "Follows new versions" }, url: { type: "string" } } },
          },
        },
        ProjectVersion: {
          type: "object",
          properties: {
            number: { type: "integer" }, message: { type: "string" }, entry: { type: ["string", "null"], description: "Path of the main scene file" },
            fileCount: { type: "integer" }, totalBytes: { type: "integer" }, createdAt: { type: "string", format: "date-time" },
            files: { type: "array", description: "Only when one version is requested", items: { type: "object", properties: { path: { type: "string" }, sha256: { type: "string" }, size: { type: "integer" }, contentType: { type: "string" }, url: { type: "string", description: "Presigned download URL" } } } },
            proxy: { type: ["object", "null"], description: "GLB stand-in for the scene file, only when one version is requested" },
          },
        },
        Estimate: {
          type: "object",
          properties: {
            engine: { type: "string" }, hardware: { type: "string" }, frames: { type: "integer" },
            estSeconds: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
            estWallSeconds: { type: "array", items: { type: "number" } },
            estCostUsd: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
            warnings: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    paths: {
      "/auth/trial": {
        post: { summary: "Anonymous claimable workspace: API key + claim link, no signup and no free render time (buy credit via /billing/checkout). Give claimUrl to the human.", responses: { 201: ok({ type: "object", properties: { apiKey: { type: "string" }, claimUrl: { type: "string" }, freeSecondsLeft: { type: "number" }, expiresAt: { type: "string", format: "date-time" }, limits: { type: "object" }, next: { type: "array", items: { type: "string" } }, terms: { type: "object", description: "Terms of Service / Privacy Policy links and version: tell the user", properties: { version: { type: "string" }, termsUrl: { type: "string" }, privacyUrl: { type: "string" }, notice: { type: "string" } } } } }, "Created"), 429: err } },
      },
      "/auth/magic/start": {
        post: { summary: "Email the user a 6-digit sign-in code (creates the account if new)", requestBody: body({ type: "object", required: ["email"], properties: { email: { type: "string", format: "email" } } }), responses: { 200: ok({ type: "object", properties: { ok: { type: "boolean" }, next: { type: "string" } } }), 400: err } },
      },
      "/auth/magic/verify": {
        post: { summary: "Exchange the emailed code for an API key", requestBody: body({ type: "object", required: ["email", "code"], properties: { email: { type: "string" }, code: { type: "string", pattern: "^\\d{6}$" }, keyName: { type: "string" } } }), responses: { 200: ok({ type: "object", properties: { apiKey: { type: "string" }, user: { type: "object" }, org: { type: "object" }, terms: { type: "object", description: "Terms of Service / Privacy Policy links and version: tell the user", properties: { version: { type: "string" }, termsUrl: { type: "string" }, privacyUrl: { type: "string" }, notice: { type: "string" } } } } }), 400: err } },
      },
      "/auth/device": {
        post: { summary: "Start device login (CLI)", responses: { 200: ok({ type: "object", properties: { deviceCode: { type: "string" }, userCode: { type: "string" }, verificationUri: { type: "string" }, verificationUriComplete: { type: "string" }, interval: { type: "integer" }, expiresIn: { type: "integer" } } }) } },
      },
      "/auth/device/token": {
        post: { summary: "Poll for the device login result", requestBody: body({ type: "object", required: ["deviceCode"], properties: { deviceCode: { type: "string" } } }), responses: { 200: ok({ type: "object", properties: { apiKey: { type: "string" } } }), 428: err, 400: err } },
      },
      "/me": {
        get: { ...authed, summary: "Current user, org, free balance, billing status", responses: { 200: ok({ type: "object" }), 401: err } },
        delete: { ...authed, summary: "Delete the whole account (only when the user asks). Revokes all keys, cancels running jobs, deletes outputs and uploads, cancels the subscription with a final invoice. Billing records are kept, anonymised.", requestBody: body({ type: "object", required: ["confirm"], properties: { confirm: { type: "string", description: "The org.id from GET /me" } } }), responses: { 200: ok({ type: "object", properties: { deleted: { type: "boolean" }, orgId: { type: "string" }, keysRevoked: { type: "integer" }, jobsCanceled: { type: "integer" }, subscriptionsCanceled: { type: "integer" }, storagePurged: { type: "boolean" } } }), 400: err, 401: err } },
      },
      "/uploads": {
        post: { ...authed, summary: "Register a content-addressed upload; PUT bytes to uploadUrl unless exists. exists is only true once *your account* has uploaded these bytes and they were hash-verified (first use in a job); another account having the same file doesn't count", description: "contentType must be a plain MIME type (no parameters). Bytes are checked against sha256 on first use; a mismatch fails the job with asset_mismatch.", requestBody: body({ type: "object", required: ["filename", "size", "sha256"], properties: { filename: { type: "string" }, size: { type: "integer" }, sha256: { type: "string" }, contentType: { type: "string" } } }), responses: { 200: ok({ type: "object", properties: { assetUri: { type: "string" }, exists: { type: "boolean" }, uploadUrl: { type: "string" }, uploadMethod: { const: "PUT" }, uploadHeaders: { type: "object" } } }), 401: err } },
      },
      "/uploads/{sha256}": {
        delete: { ...authed, summary: "Delete your upload of a file (asset://<sha256>). The stored bytes are deleted unless another account uploaded the same file. 409 while a running job uses it.", parameters: [{ name: "sha256", in: "path", required: true, schema: { type: "string", pattern: "^[0-9a-f]{64}$" } }], responses: { 200: ok({ type: "object", properties: { assetUri: { type: "string" }, deleted: { type: "boolean" }, storageDeleted: { type: "boolean" } } }), 404: err, 409: err } },
      },
      "/estimate": { post: { ...authed, summary: "Estimate hardware, time and cost (free)", requestBody: body({ type: "object", required: ["package"], properties: { package: { type: "object" }, kind: { enum: ["scene", "hyperframes"] }, priority: { enum: ["economy", "standard", "rush"] } } }), responses: { 200: ok(ref("Estimate")), 422: err } } },
      "/packages/flatten": { post: { ...authed, summary: "Resolve `extends` layers and package references (https:// or your asset:// uploads) into one flat package, with field → layer provenance", requestBody: body({ type: "object", required: ["package"], properties: { package: { type: "object" } } }), responses: { 200: ok({ type: "object", properties: { package: { type: "object" }, provenance: { type: "object", additionalProperties: { type: "string" } }, layers: { type: "array", items: { type: "string" } }, valid: { type: "boolean" }, issues: { type: "array" } } }), 422: err } } },
      "/jobs": {
        post: { ...authed, summary: "Submit a render job (layered packages are flattened first; see /packages/flatten)", parameters: [{ name: "Idempotency-Key", in: "header", schema: { type: "string" } }], requestBody: body(ref("JobRequest")), responses: { 201: ok(ref("Job"), "Created"), 402: err, 422: err, 503: err } },
        get: { ...authed, summary: "List jobs (newest first)", parameters: [{ name: "limit", in: "query", schema: { type: "integer", maximum: 200 } }, { name: "before", in: "query", schema: { type: "string", format: "date-time" } }, { name: "status", in: "query", schema: { type: "string" } }], responses: { 200: ok({ type: "object", properties: { jobs: { type: "array", items: ref("Job") } } }) } },
      },
      "/jobs/{id}": {
        get: { ...authed, summary: "Get a job (outputs carry presigned download URLs)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: ok(ref("Job")), 404: err } },
        delete: { ...authed, summary: "Delete a finished job's outputs from storage and clear them on the job (the job record and its billing stay). 409 while running.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: ok({ type: "object", properties: { id: { type: "string" }, outputsDeleted: { type: "boolean" }, objectsDeleted: { type: "integer" }, objectsKept: { type: "integer", description: "Files still listed by a cached copy of this job" } } }), 404: err, 409: err } },
      },
      "/jobs/{id}/cancel": { post: { ...authed, summary: "Cancel a job", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: ok(ref("Job")), 409: err } } },
      "/outputs": {
        get: {
          ...authed,
          summary: "All render outputs of your org, newest first (what the dashboard gallery shows). Cursor-paginated: pass nextCursor back until it is null. Depth/normal passes and kept video frames are hidden unless all=1.",
          parameters: [
            { name: "cursor", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 30 } },
            { name: "kind", in: "query", schema: { enum: ["image", "video", "model"] } },
            { name: "all", in: "query", schema: { enum: ["0", "1"] } },
          ],
          responses: {
            200: ok({
              type: "object",
              properties: {
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" }, jobId: { type: "string" }, jobName: { type: ["string", "null"] }, name: { type: "string" },
                      kind: { enum: ["image", "video", "model"] }, url: { type: "string", description: "Presigned download URL" },
                      thumbUrl: { type: ["string", "null"], description: "≤480px webp (video: poster)" }, contentType: { type: "string" },
                      width: { type: ["integer", "null"] }, height: { type: ["integer", "null"] }, bytes: { type: "integer" },
                      placeholder: { type: ["string", "null"], description: "Tiny blurred data: URI for progressive loading" },
                      pass: { type: ["string", "null"] }, engine: { type: ["string", "null"] }, hardware: { type: ["string", "null"] },
                      billedSeconds: { type: "number" }, costUsd: { type: "number" }, createdAt: { type: "string", format: "date-time" },
                    },
                  },
                },
                nextCursor: { type: ["string", "null"] },
              },
            }),
            400: err,
            401: err,
          },
        },
      },
      "/projects": {
        get: { ...authed, summary: "List hosted projects and the storage they use", responses: { 200: ok({ type: "object", properties: { projects: { type: "array", items: ref("Project") }, storage: { type: "object", properties: { usedBytes: { type: "integer" }, limitBytes: { type: "integer" } } } } }), 401: err } },
        post: { ...authed, summary: "Create a project: a folder of scene files with versions", requestBody: body({ type: "object", required: ["name"], properties: { name: { type: "string", maxLength: 100 }, slug: { type: "string", description: "Default: made from the name" } } }), responses: { 201: ok(ref("Project"), "Created"), 400: err, 409: err } },
      },
      "/projects/{project}": {
        parameters: projectParams,
        get: { ...authed, summary: "Get a project by slug or id", responses: { 200: ok(ref("Project")), 404: err } },
        patch: { ...authed, summary: "Rename a project (its links stay the same)", requestBody: body({ type: "object", required: ["name"], properties: { name: { type: "string", maxLength: 100 } } }), responses: { 200: ok(ref("Project")), 404: err } },
        delete: { ...authed, summary: "Delete a project with every version and its public page. Can't be undone; only when the user asks.", responses: { 200: ok({ type: "object" }), 404: err } },
      },
      "/projects/{project}/uploads": {
        parameters: projectParams,
        post: { ...authed, summary: "Register up to 200 files at once, like POST /uploads. PUT the bytes of those that come back with an uploadUrl.", requestBody: body({ type: "object", required: ["files"], properties: { files: { type: "array", maxItems: 200, items: { type: "object", required: ["filename", "size", "sha256"], properties: { filename: { type: "string" }, size: { type: "integer" }, sha256: { type: "string" }, contentType: { type: "string" } } } } } }), responses: { 200: ok({ type: "object", properties: { uploads: { type: "array", items: { type: "object", properties: { sha256: { type: "string" }, exists: { type: "boolean" }, uploadUrl: { type: "string" }, uploadHeaders: { type: "object" } } } } } }), 404: err } },
      },
      "/projects/{project}/versions": {
        parameters: projectParams,
        get: { ...authed, summary: "Version history, newest first", parameters: [{ name: "limit", in: "query", schema: { type: "integer", maximum: 200 } }, { name: "before", in: "query", description: "Only versions below this number", schema: { type: "integer" } }], responses: { 200: ok({ type: "object", properties: { head: { type: "integer" }, versions: { type: "array", items: ref("ProjectVersion") } } }), 404: err } },
        post: { ...authed, summary: "Commit the next version. files is the complete list, not a change set.", description: "New uploads are hashed first. A big push can answer 503 verifying: send the same request again to continue. 409 version_conflict means baseVersion isn't the latest any more.", requestBody: body({ type: "object", required: ["baseVersion", "files"], properties: { baseVersion: { type: "integer", description: "The version these files started from; 0 for the first" }, message: { type: "string" }, entry: { type: "string", description: "Main scene file; guessed if left out" }, files: { type: "array", items: { type: "object", required: ["path", "sha256"], properties: { path: { type: "string" }, sha256: { type: "string" } } } } } }), responses: { 201: ok(ref("ProjectVersion"), "Created"), 403: err, 409: err, 422: err, 503: err } },
      },
      "/projects/{project}/versions/{version}": {
        parameters: versionParams,
        get: { ...authed, summary: "One version with its files (download URLs), proxy and renders", responses: { 200: ok({ type: "object", properties: { project: ref("Project"), version: ref("ProjectVersion"), renders: { type: "array", items: { type: "object" } } } }), 404: err } },
      },
      "/projects/{project}/versions/{version}/render": {
        parameters: versionParams,
        post: { ...authed, summary: "Render a version's scene. package takes any Renda package fields; the scene file is filled in.", requestBody: body({ type: "object", properties: { package: { type: "object" }, entry: { type: "string" }, priority: { enum: ["economy", "standard", "rush"] }, maxCostUsd: { type: "number" }, idempotencyKey: { type: "string" } } }), responses: { 201: ok(ref("Job"), "Created"), 402: err, 422: err } },
      },
      "/projects/{project}/versions/{version}/proxy": {
        parameters: versionParams,
        post: { ...authed, summary: "Give a version a GLB proxy: {sha256} of an uploaded one, or {render: true} to have Blender make it (uses credit)", requestBody: body({ type: "object", properties: { sha256: { type: "string" }, render: { const: true }, entry: { type: "string" }, priority: { enum: ["economy", "standard", "rush"] }, maxCostUsd: { type: "number" } } }), responses: { 201: ok({ type: "object", properties: { proxy: { type: "object" }, job: ref("Job") } }, "Created"), 402: err, 422: err } },
      },
      "/projects/{project}/publish": {
        parameters: projectParams,
        post: { ...authed, summary: "Make a version public at a stable link. Anyone with the link can view and download its source files.", requestBody: body({ type: "object", properties: { version: { type: "integer", description: "Default: the latest now" }, latest: { type: "boolean", description: "Keep showing the newest version" } } }), responses: { 200: ok(ref("Project")), 404: err } },
        delete: { ...authed, summary: "Unpublish", responses: { 200: ok(ref("Project")), 404: err } },
      },
      "/public/projects/{slug}": {
        get: { summary: "A published project's public version, with download URLs. No key needed.", parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], responses: { 200: ok({ type: "object", properties: { project: { type: "object" }, version: ref("ProjectVersion"), renders: { type: "array", items: { type: "object" } } } }), 404: err } },
      },
      "/usage": { get: { ...authed, summary: "Usage and cost for a period (default: this month)", parameters: [{ name: "from", in: "query", schema: { type: "string", format: "date-time" } }, { name: "to", in: "query", schema: { type: "string", format: "date-time" } }], responses: { 200: ok({ type: "object" }) } } },
      "/billing/limit": {
        get: { ...authed, summary: "Monthly spending limit and spend so far this month (UTC)", responses: { 200: ok({ type: "object", properties: { monthlyLimitUsd: { type: "number" }, spentThisMonthUsd: { type: "number" } } }) } },
        put: { ...authed, summary: "Set the monthly spending limit (null = default). New jobs are refused, and running ones stopped, once it's reached.", requestBody: body({ type: "object", required: ["monthlyLimitUsd"], properties: { monthlyLimitUsd: { type: ["number", "null"] } } }), responses: { 200: ok({ type: "object", properties: { monthlyLimitUsd: { type: "number" }, spentThisMonthUsd: { type: "number" } } }), 400: err } },
      },
      "/billing/checkout": { post: { ...authed, summary: "Stripe Checkout link for the user to buy prepaid render credit ($5–$1000; body {amountUsd?}, default 25)", responses: { 200: ok({ type: "object", properties: { url: { type: "string" } } }) } } },
      "/billing/portal": { get: { ...authed, summary: "Stripe customer portal link", responses: { 200: ok({ type: "object", properties: { url: { type: "string" } } }) } } },
      "/pricing": { get: { summary: "Price table", responses: { 200: ok({ type: "object" }) } } },
      "/schema.json": { get: { summary: "Renda package JSON Schema", responses: { 200: ok({ type: "object" }) } } },
    },
  };
}
