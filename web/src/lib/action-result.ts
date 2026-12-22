import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";
import { ApiError } from "./errors";
import { zodIssues } from "./http";

/** Server actions return errors as values, so the client can show the API's code, message and hint. */
export type ActionError = { code: string; message: string; hint?: string; issues?: { path: string; message: string }[] };
export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: ActionError };

export async function toActionResult<T>(label: string, fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    unstable_rethrow(e); // sign-in redirects (expired session) must reach Next, not become an error value
    if (e instanceof ApiError) return { ok: false, error: e.toBody().error as ActionError };
    if (e instanceof ZodError) return { ok: false, error: { code: "invalid_request", message: "Invalid input.", issues: zodIssues(e) } };
    console.error(label, e);
    return { ok: false, error: { code: "internal", message: "Something went wrong. Try again." } };
  }
}
