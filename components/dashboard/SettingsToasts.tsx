"use client";

import { useEffect, type Dispatch, type SetStateAction } from "react";
import { AlertCircle, CheckCircle2, X } from "lucide-react";

interface SettingsToastsProps {
  error: string | null;
  success?: string | null;
  setError: Dispatch<SetStateAction<string | null>>;
  setSuccess?: Dispatch<SetStateAction<string | null>>;
}

export function SettingsToasts({
  error,
  success,
  setError,
  setSuccess,
}: SettingsToastsProps) {
  useEffect(() => {
    if (!error) return;

    const timeout = window.setTimeout(() => setError(null), 8000);
    return () => window.clearTimeout(timeout);
  }, [error, setError]);

  useEffect(() => {
    if (!success || !setSuccess) return;

    const timeout = window.setTimeout(() => setSuccess(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [success, setSuccess]);

  if (!error && !success) return null;

  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[100] flex flex-col items-end gap-3 sm:inset-x-auto sm:right-6 sm:bottom-6 sm:w-full sm:max-w-md">
      {error && (
        <div
          role="alert"
          className="pointer-events-auto flex w-full items-start gap-3 rounded-2xl border border-error/20 bg-background px-4 py-3 text-sm text-error shadow-xl"
        >
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="Dismiss error notification"
            className="shrink-0 rounded-lg p-1 text-error/70 transition hover:bg-error/10 hover:text-error"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {success && setSuccess && (
        <div
          role="status"
          className="pointer-events-auto flex w-full items-start gap-3 rounded-2xl border border-success/20 bg-background px-4 py-3 text-sm text-success shadow-xl"
        >
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" />
          <span className="min-w-0 flex-1">{success}</span>
          <button
            type="button"
            onClick={() => setSuccess(null)}
            aria-label="Dismiss success notification"
            className="shrink-0 rounded-lg p-1 text-success/70 transition hover:bg-success/10 hover:text-success"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
