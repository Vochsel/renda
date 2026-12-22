import { SANDBOX_CSP, SANDBOX_HTML } from "@/lib/viewer/sandbox";

/** The page a code scene runs in. Its isolation comes from the headers here, not from how it's embedded. */
export function GET() {
  return new Response(SANDBOX_HTML, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": SANDBOX_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "public, max-age=300",
    },
  });
}
