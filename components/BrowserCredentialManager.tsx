"use client";

import { useEffect, useState } from "react";

type Environment = "development" | "staging" | "production";

type BrowserCredential = {
    id: string;
    name: string;
    environment: Environment;
    keyPrefix: string;
    allowedOrigins: string[];
    rateLimitPerMinute: number;
    dailyEventLimit: number;
    dailyEventCount: number;
    createdAt: string;
    lastUsedAt: string | null;
    revokedAt: string | null;
};

type OneTimeKey = { credentialName: string; browserKey: string };

const initialForm = {
    name: "",
    environment: "production" as Environment,
    allowedOrigins: "",
    rateLimitPerMinute: 60,
    dailyEventLimit: 10000,
};

function parseOrigins(value: string) {
    return value.split(/[\n,]/).map((origin) => origin.trim()).filter(Boolean);
}

export function BrowserCredentialManager({ projectId }: { projectId: string }) {
    const [credentials, setCredentials] = useState<BrowserCredential[]>([]);
    const [form, setForm] = useState(initialForm);
    const [editId, setEditId] = useState<string | null>(null);
    const [editForm, setEditForm] = useState(initialForm);
    const [oneTimeKey, setOneTimeKey] = useState<OneTimeKey | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const endpoint = `/api/projects/${projectId}/browser-credentials`;

    useEffect(() => {
        let cancelled = false;
        async function load() {
            try {
                const response = await fetch(endpoint);
                const data = await response.json();
                if (!response.ok) throw new Error(data.error ?? "Could not load browser credentials.");
                if (!cancelled) setCredentials(data.credentials);
            } catch (loadError) {
                if (!cancelled) {
                    setError(loadError instanceof Error ? loadError.message : "Could not load browser credentials.");
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        }
        void load();
        return () => {
            cancelled = true;
        };
    }, [endpoint]);

    async function sendRequest(url: string, method: string, body?: Record<string, unknown>) {
        const response = await fetch(url, {
            method,
            headers: body ? { "Content-Type": "application/json" } : undefined,
            body: body ? JSON.stringify(body) : undefined,
        });
        if (response.status === 204) return null;
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? "Browser credential request failed.");
        return data;
    }

    async function createCredential(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
            const data = await sendRequest(endpoint, "POST", {
                ...form,
                allowedOrigins: parseOrigins(form.allowedOrigins),
            });
            setCredentials((current) => [data.credential, ...current]);
            setOneTimeKey({ credentialName: data.credential.name, browserKey: data.browserKey });
            setForm(initialForm);
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : "Could not create browser credential.");
        } finally {
            setBusy(false);
        }
    }

    function beginEdit(credential: BrowserCredential) {
        setEditId(credential.id);
        setEditForm({
            name: credential.name,
            environment: credential.environment,
            allowedOrigins: credential.allowedOrigins.join("\n"),
            rateLimitPerMinute: credential.rateLimitPerMinute,
            dailyEventLimit: credential.dailyEventLimit,
        });
    }

    async function saveRestrictions(credentialId: string) {
        setBusy(true);
        setError(null);
        try {
            const data = await sendRequest(`${endpoint}/${credentialId}`, "PATCH", {
                ...editForm,
                allowedOrigins: parseOrigins(editForm.allowedOrigins),
            });
            setCredentials((current) => current.map((credential) => (
                credential.id === credentialId ? data.credential : credential
            )));
            setEditId(null);
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : "Could not update restrictions.");
        } finally {
            setBusy(false);
        }
    }

    async function rotateCredential(credential: BrowserCredential) {
        if (!window.confirm(`Rotate the browser credential "${credential.name}"? The current key will stop working immediately.`)) {
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const data = await sendRequest(`${endpoint}/${credential.id}/rotate`, "POST");
            setCredentials((current) => current.map((item) => item.id === credential.id ? data.credential : item));
            setOneTimeKey({ credentialName: data.credential.name, browserKey: data.browserKey });
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : "Could not rotate browser credential.");
        } finally {
            setBusy(false);
        }
    }

    async function revokeCredential(credential: BrowserCredential) {
        if (!window.confirm(`Revoke the browser credential "${credential.name}"? This cannot be undone.`)) {
            return;
        }
        setBusy(true);
        setError(null);
        try {
            await sendRequest(`${endpoint}/${credential.id}`, "DELETE");
            setCredentials((current) => current.map((item) => (
                item.id === credential.id ? { ...item, revokedAt: new Date().toISOString() } : item
            )));
            if (oneTimeKey?.credentialName === credential.name) setOneTimeKey(null);
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : "Could not revoke browser credential.");
        } finally {
            setBusy(false);
        }
    }

    function renderRestrictions(
        values: typeof initialForm,
        update: (next: typeof initialForm) => void,
        includeEnvironment: boolean,
    ) {
        return (
            <div className="grid gap-3 md:grid-cols-2">
                <label className="space-y-1 text-sm font-medium text-text">
                    Name
                    <input
                        required
                        maxLength={80}
                        value={values.name}
                        onChange={(event) => update({ ...values, name: event.target.value })}
                        className="w-full rounded-xl border border-border bg-background px-3 py-2"
                    />
                </label>
                {includeEnvironment && (
                    <label className="space-y-1 text-sm font-medium text-text">
                        Environment
                        <select
                            value={values.environment}
                            onChange={(event) => update({ ...values, environment: event.target.value as Environment })}
                            className="w-full rounded-xl border border-border bg-background px-3 py-2"
                        >
                            <option value="development">Development</option>
                            <option value="staging">Staging</option>
                            <option value="production">Production</option>
                        </select>
                    </label>
                )}
                <label className="space-y-1 text-sm font-medium text-text md:col-span-2">
                    Allowed browser origins
                    <textarea
                        required
                        rows={3}
                        placeholder={"https://example.com\nhttp://localhost:3000"}
                        value={values.allowedOrigins}
                        onChange={(event) => update({ ...values, allowedOrigins: event.target.value })}
                        className="w-full rounded-xl border border-border bg-background px-3 py-2 font-mono text-sm"
                    />
                </label>
                <label className="space-y-1 text-sm font-medium text-text">
                    Requests per minute (max 600)
                    <input
                        required
                        type="number"
                        min={1}
                        max={600}
                        value={values.rateLimitPerMinute}
                        onChange={(event) => update({ ...values, rateLimitPerMinute: Number(event.target.value) })}
                        className="w-full rounded-xl border border-border bg-background px-3 py-2"
                    />
                </label>
                <label className="space-y-1 text-sm font-medium text-text">
                    Events per 24 hours (max 1,000,000)
                    <input
                        required
                        type="number"
                        min={1}
                        max={1000000}
                        value={values.dailyEventLimit}
                        onChange={(event) => update({ ...values, dailyEventLimit: Number(event.target.value) })}
                        className="w-full rounded-xl border border-border bg-background px-3 py-2"
                    />
                </label>
            </div>
        );
    }

    return (
        <section className="space-y-4 rounded-3xl border border-border bg-glass p-6">
            <div>
                <h2 className="text-lg font-bold text-text">Browser ingestion credentials</h2>
                <p className="mt-1 text-sm text-text-secondary">
                    Public, ingestion-only v2 keys. Origins are exact matches; do not use server API keys in browser code.
                </p>
            </div>

            {error && (
                <p role="alert" className="rounded-xl border border-error/30 bg-error/5 px-4 py-3 text-sm text-error">
                    {error}
                </p>
            )}

            {oneTimeKey && (
                <div className="space-y-2 rounded-2xl border border-primary/30 bg-primary/5 p-4">
                    <p className="text-sm font-semibold text-text">
                        Copy the new key for “{oneTimeKey.credentialName}” now. It will not be shown again.
                    </p>
                    <code className="block break-all rounded-xl bg-background p-3 font-mono text-sm text-text">
                        {oneTimeKey.browserKey}
                    </code>
                    <button
                        type="button"
                        onClick={() => setOneTimeKey(null)}
                        className="text-sm font-semibold text-primary hover:underline"
                    >
                        Dismiss
                    </button>
                </div>
            )}

            <form onSubmit={createCredential} className="space-y-4 rounded-2xl border border-border bg-background p-4">
                <h3 className="font-semibold text-text">Create credential</h3>
                {renderRestrictions(form, setForm, true)}
                <button
                    type="submit"
                    disabled={busy}
                    className="rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                    Create browser credential
                </button>
            </form>

            <div className="space-y-3">
                {loading ? (
                    <p className="text-sm text-text-secondary">Loading browser credentials…</p>
                ) : credentials.length === 0 ? (
                    <p className="text-sm text-text-secondary">No browser credentials have been created.</p>
                ) : credentials.map((credential) => (
                    <article key={credential.id} className="space-y-3 rounded-2xl border border-border bg-background p-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div>
                                <h3 className="font-semibold text-text">{credential.name}</h3>
                                <p className="font-mono text-xs text-text-muted">
                                    {credential.keyPrefix}… · {credential.environment}
                                    {credential.revokedAt ? " · revoked" : ""}
                                </p>
                            </div>
                            {!credential.revokedAt && editId !== credential.id && (
                                <div className="flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => beginEdit(credential)}
                                        className="rounded-lg border border-border px-3 py-1.5 text-sm text-text"
                                    >
                                        Restrict
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void rotateCredential(credential)}
                                        className="rounded-lg border border-border px-3 py-1.5 text-sm text-text"
                                    >
                                        Rotate
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void revokeCredential(credential)}
                                        className="rounded-lg border border-error/30 px-3 py-1.5 text-sm text-error"
                                    >
                                        Revoke
                                    </button>
                                </div>
                            )}
                        </div>

                        {editId === credential.id && (
                            <div className="space-y-3 border-t border-border pt-3">
                                {renderRestrictions(editForm, setEditForm, false)}
                                <div className="flex gap-2">
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void saveRestrictions(credential.id)}
                                        className="rounded-lg bg-primary px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                                    >
                                        Save restrictions
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setEditId(null)}
                                        className="rounded-lg border border-border px-3 py-1.5 text-sm text-text"
                                    >
                                        Cancel
                                    </button>
                                </div>
                            </div>
                        )}

                        <div className="space-y-1 text-sm text-text-secondary">
                            <p>Origins: {credential.allowedOrigins.join(", ")}</p>
                            <p>
                                Limits: {credential.rateLimitPerMinute} requests/minute ·{" "}
                                {credential.dailyEventCount} / {credential.dailyEventLimit} events per 24 hours
                            </p>
                            <p>
                                Last used: {credential.lastUsedAt ? new Date(credential.lastUsedAt).toLocaleString() : "Never"}
                            </p>
                        </div>
                    </article>
                ))}
            </div>
        </section>
    );
}
