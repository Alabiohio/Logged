import type { Metadata } from "next";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";

export const metadata: Metadata = {
  title: "REST API | Logged",
  description:
    "Send logs directly to Logged using the REST API without the SDK.",
};

export default function RestApiPage() {
  return (
    <div className="space-y-10">
      <section className="space-y-4">
        <h1 className="text-3xl font-black tracking-tight text-text sm:text-4xl">
          REST API
        </h1>
        <p className="text-base leading-7 text-text-secondary">
          Send logs directly to Logged using the REST API. This is useful when
          you cannot use the SDK or need to debug ingestion outside your
          application.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">V2 universal endpoint (preview)</h2>
        <p className="text-sm leading-7 text-text-secondary">
          V2 is the language-neutral REST contract. It accepts a single event or
          an <code className="font-mono text-primary">events</code> batch, supports
          partial batch rejection and request idempotency, and is currently preview-only.
          Existing integrations should continue using the unchanged v1 endpoint.
        </p>
        <CodeBlock
          language="bash"
          code={`curl -i -X POST https://logged.oheo.site/api/v2/logs \\
  -H "Authorization: Bearer YOUR_SERVER_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: payment-attempt-123" \\
  -d '{
    "eventId": "evt_payment_123",
    "level": "error",
    "message": "Payment provider timed out",
    "environment": "production",
    "source": "server",
    "metadata": { "requestId": "req_123" },
    "tags": { "service": "checkout" }
  }'`}
        />
        <p className="text-sm leading-7 text-text-secondary">
          V2 allows up to 100 events and 256 KiB per request. It returns 202
          when at least one event is valid, 400 when all events are invalid,
          409 when an idempotency key is reused with a different body, and 503
          when durable acceptance is unavailable. See the v2 contract and schemas
          in the repository before integrating against this preview.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Endpoint</h2>
        <CodeBlock
          language="http"
          code={`POST /api/v1/logs
Accept: application/json
Content-Type: application/json`}
        />
        <p className="text-sm leading-7 text-text-secondary">
          Preflight requests are handled automatically. Browser clients must use
          a restricted browser credential on v2; server project API keys are
          for trusted server environments only.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Authentication</h2>
        <p className="text-sm leading-7 text-text-secondary">
          Include your project API key in the Authorization header as a Bearer
          token.
        </p>
        <CodeBlock
          language="http"
          code={`Authorization: Bearer YOUR_SERVER_API_KEY`}
        />
        <Callout variant="warning" title="Keep your key secret">
          Do not expose your API key in client-side code that runs in users&apos;
          browsers. Use a backend proxy if you need to ingest logs from a
          public client.
        </Callout>
        <Callout variant="info" title="Browser ingestion on v2">
          Create a restricted browser credential in the project dashboard and
          allowlist the exact site origin. Its <code className="font-mono text-primary">lgbr_</code>
          key is scoped to one environment, accepted only by
          <code className="font-mono text-primary"> POST /api/v2/logs</code>,
          and subject to independent rate and daily event limits. Never use a
          server API key in browser code.
        </Callout>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Request body</h2>
        <p className="text-sm leading-7 text-text-secondary">
          Send a JSON object with at least a level and message.
        </p>
        <CodeBlock
          language="json"
          code={`{
  "level": "error",
  "message": "Database timeout",
  "metadata": {
    "query": "users"
  },
  "environment": "production",
  "source": "server",
  "url": "https://example.com/api/users",
  "pathname": "/api/users",
  "stack": "Error: Database timeout\\n  at ...",
  "timestamp": "2026-08-28T16:00:00.000Z"
}`}
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border">
                <th className="pb-3 pr-4 font-semibold text-text">Field</th>
                <th className="pb-3 pr-4 font-semibold text-text">Required</th>
                <th className="pb-3 font-semibold text-text">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">level</td>
                <td className="py-3 pr-4 text-text-secondary">Yes</td>
                <td className="py-3 text-text-secondary">
                  Log severity. Must be one of: log, debug, info, success, warn, error.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">message</td>
                <td className="py-3 pr-4 text-text-secondary">Yes</td>
                <td className="py-3 text-text-secondary">
                  Human-readable log message.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">metadata</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">
                  Arbitrary key-value pairs for additional debugging context.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">environment</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">
                  Application environment. Must be one of: development, staging, production.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">source</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">
                  Log source. Must be one of: server, client, edge.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">url</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">Full URL where the log originated.</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">pathname</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">
                  URL pathname where the log originated.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">stack</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">
                  Stack trace or error stack text.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">timestamp</td>
                <td className="py-3 pr-4 text-text-secondary">No</td>
                <td className="py-3 text-text-secondary">
                  ISO-8601 timestamp. Defaults to server time if omitted.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Batch ingestion</h2>
        <p className="text-sm leading-7 text-text-secondary">
          Send up to 100 logs in a single request by wrapping them in a{" "}
          <code className="font-mono text-primary">logs</code> array.
        </p>
        <CodeBlock
          language="json"
          code={`{
  "logs": [
    {
      "level": "info",
      "message": "Job started",
      "environment": "production"
    },
    {
      "level": "error",
      "message": "Job failed",
      "environment": "production"
    }
  ]
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Success response</h2>
        <CodeBlock
          language="json"
          code={`{
  "success": true,
  "id": "log_123"
}`}
        />
        <p className="text-sm leading-7 text-text-secondary">
          For batch requests, the response includes an accepted count and
          rejected count.
        </p>
        <CodeBlock
          language="json"
          code={`{
  "success": true,
  "accepted": 2,
  "rejected": 0
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Errors</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border">
                <th className="pb-3 pr-4 font-semibold text-text">Status</th>
                <th className="pb-3 font-semibold text-text">Meaning</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">413</td>
                <td className="py-3 text-text-secondary">
                  Request body exceeds 100 KB limit.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">400</td>
                <td className="py-3 text-text-secondary">
                  Invalid request body or log fields.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">401</td>
                <td className="py-3 text-text-secondary">
                  Invalid or missing API key.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">429</td>
                <td className="py-3 text-text-secondary">
                  Too many requests. Check <code className="font-mono text-primary">Retry-After</code> and rate-limit headers.
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">500</td>
                <td className="py-3 text-text-secondary">
                  Server error. Retry with backoff.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Rate limit headers</h2>
        <p className="text-sm leading-7 text-text-secondary">
          Successful responses include rate-limit metadata. When rate-limited, the
          response also includes a <code className="font-mono text-primary">Retry-After</code> header.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border">
                <th className="pb-3 pr-4 font-semibold text-text">Header</th>
                <th className="pb-3 font-semibold text-text">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">X-RateLimit-Limit</td>
                <td className="py-3 text-text-secondary">Maximum requests allowed per minute.</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">X-RateLimit-Remaining</td>
                <td className="py-3 text-text-secondary">Requests remaining in the current window.</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">X-RateLimit-Reset</td>
                <td className="py-3 text-text-secondary">Unix timestamp when the rate limit window resets.</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-mono text-primary text-xs">Retry-After</td>
                <td className="py-3 text-text-secondary">Seconds to wait before retrying. Only present on 429 responses.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">cURL example</h2>
        <CodeBlock
          language="bash"
          code={`curl -X POST https://logged.oheo.site/api/v1/logs \\
  -H "Authorization: Bearer YOUR_SERVER_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "level": "error",
    "message": "Database timeout",
    "environment": "production"
  }'`}
        />
        <p className="text-sm leading-7 text-text-secondary">
          The public Logged v1 ingestion endpoint is <code className="font-mono text-primary">https://logged.oheo.site/api/v1/logs</code>.
          The SDK defaults to v1 for compatibility and supports a configurable
          <code className="font-mono text-primary"> baseUrl</code> and opt-in
          <code className="font-mono text-primary"> apiVersion: "v2"</code>.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Continue learning</h2>
        <div className="grid gap-4 md:grid-cols-3">
          <Link href="/docs/quick-start" className="rounded-2xl border border-border bg-background p-4 transition hover:border-primary/30 hover:bg-background-secondary">
            <p className="text-sm font-semibold text-text">Quick Start</p>
            <p className="mt-2 text-sm text-text-secondary">Send your first log in minutes.</p>
            <div className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-primary">
              Read more
              <ChevronRight className="h-4 w-4" strokeWidth={4} />
            </div>
          </Link>
          <Link href="/docs/sdk" className="rounded-2xl border border-border bg-background p-4 transition hover:border-primary/30 hover:bg-background-secondary">
            <p className="text-sm font-semibold text-text">SDK</p>
            <p className="mt-2 text-sm text-text-secondary">Capture errors and console output automatically.</p>
            <div className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-primary">
              Explore
              <ChevronRight className="h-4 w-4" strokeWidth={4} />
            </div>
          </Link>
          <Link href="/docs/examples" className="rounded-2xl border border-border bg-background p-4 transition hover:border-primary/30 hover:bg-background-secondary">
            <p className="text-sm font-semibold text-text">Examples</p>
            <p className="mt-2 text-sm text-text-secondary">See Next.js, React, and plain JS patterns.</p>
            <div className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-primary">
              Browse examples
              <ChevronRight className="h-4 w-4" strokeWidth={4} />
            </div>
          </Link>
        </div>
      </section>
    </div>
  );
}
