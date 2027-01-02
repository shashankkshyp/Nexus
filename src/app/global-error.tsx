"use client";

import * as Sentry from "@sentry/nextjs";
import { AlertTriangleIcon, RotateCwIcon } from "lucide-react";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";
import "./globals.css";

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset?: () => void;
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  const handleRetry = () => {
    if (typeof reset === "function") {
      reset();
      return;
    }

    window.location.reload();
  };

  return (
    <html lang="en" className="dark">
      <body className="bg-background text-foreground antialiased">
        <main className="flex min-h-screen items-center justify-center p-6">
          <section
            role="alert"
            aria-labelledby="global-error-title"
            className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-card-foreground shadow-sm"
          >
            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-md bg-destructive/10 p-2 text-destructive">
                <AlertTriangleIcon className="size-5" aria-hidden="true" />
              </div>
              <div className="space-y-2">
                <h1
                  id="global-error-title"
                  className="text-base font-semibold tracking-tight"
                >
                  Something went wrong
                </h1>
                <p className="text-sm text-muted-foreground">
                  Nexus failed to render this page due to an unexpected error.
                  Try again to recover your session.
                </p>
              </div>
            </div>

            <div className="mt-6 flex justify-end">
              <Button type="button" onClick={handleRetry}>
                <RotateCwIcon className="size-4" aria-hidden="true" />
                Try again
              </Button>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
