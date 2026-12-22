CREATE TABLE "project_files" (
	"version_id" text NOT NULL,
	"path" text NOT NULL,
	"org_id" text NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"content_type" text NOT NULL,
	CONSTRAINT "project_files_version_id_path_pk" PRIMARY KEY("version_id","path")
);
--> statement-breakpoint
CREATE TABLE "project_proxies" (
	"version_id" text NOT NULL,
	"path" text NOT NULL,
	"org_id" text NOT NULL,
	"source" text NOT NULL,
	"sha256" text,
	"size" bigint,
	"job_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_proxies_version_id_path_pk" PRIMARY KEY("version_id","path")
);
--> statement-breakpoint
CREATE TABLE "project_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"message" text NOT NULL,
	"entry" text,
	"file_count" integer NOT NULL,
	"total_bytes" bigint NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"head" integer DEFAULT 0 NOT NULL,
	"public_slug" text,
	"published_version" integer,
	"publish_latest" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_public_slug_unique" UNIQUE("public_slug")
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "project_version_id" text;--> statement-breakpoint
ALTER TABLE "project_files" ADD CONSTRAINT "project_files_version_id_project_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."project_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_proxies" ADD CONSTRAINT "project_proxies_version_id_project_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."project_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "project_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_files_asset_idx" ON "project_files" USING btree ("org_id","sha256");--> statement-breakpoint
CREATE INDEX "project_proxies_asset_idx" ON "project_proxies" USING btree ("org_id","sha256");--> statement-breakpoint
CREATE INDEX "project_proxies_job_idx" ON "project_proxies" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_versions_number_idx" ON "project_versions" USING btree ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_org_slug_idx" ON "projects" USING btree ("org_id","slug");--> statement-breakpoint
CREATE INDEX "projects_org_updated_idx" ON "projects" USING btree ("org_id","updated_at");--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_project_version_id_project_versions_id_fk" FOREIGN KEY ("project_version_id") REFERENCES "public"."project_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_project_version_idx" ON "jobs" USING btree ("project_version_id") WHERE "jobs"."project_version_id" is not null;