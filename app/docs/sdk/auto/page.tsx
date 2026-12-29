import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";

export const metadata: Metadata = {
  title: "Browser Auto Capture | Logged",
  description:
    "Automatically capture uncaught browser errors and unhandled promise rejections with logger.auto().",
};

export default function AutoPage() {
  return (
    <div className="space-y-10">
      <section className="space-y-4">
        <Link
          href="/docs/sdk"
          className="inline-flex items-center gap-2 text-sm text-text-muted hover:text-text transition"
        >
          <ChevronLeft className="h-4 w-4" strokeWidth={4} />
          Back to SDK
        </Link>
        <h1 className="text-3xl font-black tracking-tight text-text sm:text-4xl">
          Browser Auto Capture
        </h1>
        <p className="text-base leading-7 text-text-secondary">
          Automatically capture uncaught browser errors and unhandled promise
          rejections with <code className="font-mono text-primary">logger.auto()</code>.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Setup</h2>
        <p className="text-sm leading-7 text-text-secondary">
          Auto capture listens for global browser error events. In browser
          applications, initialize Logged with a restricted browser ingestion
          credential from the project dashboard; its <span className="font-mono text-primary">lgbr_</span>
          prefix selects the v2 endpoint.
        </p>
        <Callout variant="info" title="Browser credential restrictions">
          Browser credentials are public identifiers, limited to configured
          origins, one environment, a request rate, and a daily event quota.
          Never put a server project API key in browser code or a
          <code className="font-mono text-primary"> NEXT_PUBLIC_*</code> variable.
        </Callout>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">What gets captured</h2>
        <ul className="list-disc space-y-2 pl-5 text-sm text-text-secondary">
          <li>
            <span className="font-semibold text-text">Uncaught errors</span> — errors
            thrown outside a try/catch block
          </li>
          <li>
            <span className="font-semibold text-text">Unhandled promise rejections</span>{" "}
            — rejected promises without a catch handler
          </li>
        </ul>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Example</h2>
        <CodeBlock
          language="typescript"
          code={`// Somewhere in your app initialization
logger.auto();

// Later, an uncaught error will be sent automatically
throw new Error("Something went wrong");`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Script tag</h2>
        <p className="text-sm leading-7 text-text-secondary">
          The browser bundle can initialize itself from script attributes. Use
          the restricted browser key and set its allowed origin in the
          dashboard.
        </p>
        <CodeBlock
          language="html"
          code={`<script
  src="https://cdn.jsdelivr.net/npm/@oheoco/logged/dist/logged.global.js"
  data-api-key="YOUR_BROWSER_INGESTION_KEY"
  data-api-version="v2"
  data-environment="production"
  data-console="false"
></script>`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Cleanup</h2>
        <CodeBlock
          language="typescript"
          code={`logger.stopAutoCapture();`}
        />
        <p className="text-sm leading-7 text-text-secondary">
          Call this when you no longer want Logged to listen for global errors,
          for example during tests or when tearing down a client-side
          application.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Next.js</h2>
        <Callout variant="info" title="Client only">
          Auto capture is a browser-only feature. Enable it inside a{" "}
          <code className="font-mono text-primary">useEffect</code> or a client
          component so it never runs during server rendering.
        </Callout>
        <p className="text-sm leading-7 text-text-secondary">
          The client-side v2 setup example is omitted until restricted browser
          credentials are available. Never put a server project API key in
          <code className="font-mono text-primary"> NEXT_PUBLIC_*</code>.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-2xl font-bold text-text">Continue learning</h2>
        <div className="grid gap-4 md:grid-cols-3">
          <Link href="/docs/sdk/capture" className="rounded-2xl border border-border bg-background p-4 transition hover:border-primary/30 hover:bg-background-secondary">
            <p className="text-sm font-semibold text-text">Capture Errors</p>
            <p className="mt-2 text-sm text-text-secondary">Send caught exceptions with extra context.</p>
            <div className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-primary">
              View guide
              <ChevronRight className="h-4 w-4" strokeWidth={4} />
            </div>
          </Link>
          <Link href="/docs/sdk/console" className="rounded-2xl border border-border bg-background p-4 transition hover:border-primary/30 hover:bg-background-secondary">
            <p className="text-sm font-semibold text-text">Console Capture</p>
            <p className="mt-2 text-sm text-text-secondary">Forward browser logs without losing DevTools output.</p>
            <div className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-primary">
              Read more
              <ChevronRight className="h-4 w-4" strokeWidth={4} />
            </div>
          </Link>
          <Link href="/docs/rest-api" className="rounded-2xl border border-border bg-background p-4 transition hover:border-primary/30 hover:bg-background-secondary">
            <p className="text-sm font-semibold text-text">REST API</p>
            <p className="mt-2 text-sm text-text-secondary">Send logs directly when you don’t want the SDK.</p>
            <div className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-primary">
              Explore API
              <ChevronRight className="h-4 w-4" strokeWidth={4} />
            </div>
          </Link>
        </div>
      </section>
    </div>
  );
}
