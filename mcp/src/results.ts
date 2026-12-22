import { LayerError } from "@rendahq/spec";
import { RendaApiError } from "./client.js";
import { ProjectError } from "./projects.js";

export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  [k: string]: unknown;
  content: Content[];
  isError?: boolean;
}

export function ok(data: unknown, next?: string, extra: Content[] = []): ToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text: next ? `${text}\n\nNext step: ${next}` : text }, ...extra] };
}

export function fail(message: string, next?: string): ToolResult {
  return { content: [{ type: "text", text: next ? `${message}\nNext step: ${next}` : message }], isError: true };
}

/** Wrap a handler so API errors come back as agent-readable tool errors. */
export function safe<A>(fn: (args: A, extra: any) => Promise<ToolResult>) {
  return async (args: A, extra: any): Promise<ToolResult> => {
    try {
      return await fn(args, extra);
    } catch (e) {
      if (e instanceof RendaApiError) return fail(e.toAgentText());
      if (e instanceof ProjectError) return fail(`${e.code}: ${e.message}`, e.hint);
      if (e instanceof LayerError) {
        return fail(`Layer error (${e.code}) in ${e.layer}${e.field ? ` at ${e.field}` : ""}: ${e.message}`,
          "Fix that field in that layer; renda_flatten_package shows how the layers combine.");
      }
      return fail(`Error: ${(e as Error).message}`);
    }
  };
}
