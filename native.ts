/*
 * OpenCord - Node side of the plugin.
 *
 * This file runs in Vencord's Electron main process. It is the only part that
 * sees the OpenCode service credentials, read from the local service file.
 * No URL or secret is ever passed from the renderer.
 */

import type { IpcMainInvokeEvent } from "electron";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Registered background service written by `opencode service` / `opencode serve`. */
const SERVICE_FILE = join(homedir(), ".local", "state", "opencode", "service.json");

/** Tools are useless here: the agent only has to write one chat message. */
const DENY_ALL = [{ action: "*", resource: "*", effect: "deny" }];

interface Credentials {
    url: string;
    authorization: string;
}

let credentials: Credentials | null = null;
let credentialPromise: Promise<Credentials> | null = null;

async function loadCredentials(): Promise<Credentials> {
    const raw = await readFile(SERVICE_FILE, "utf8");
    const json = JSON.parse(raw) as { url?: unknown; password?: unknown };

    if (typeof json.url !== "string" || typeof json.password !== "string" || !json.url || !json.password) {
        throw new Error("OpenCode service introuvable : lance `opencode service status`.");
    }

    return {
        url: json.url.replace(/\/+$/, ""),
        authorization: "Basic " + Buffer.from(`opencode:${json.password}`).toString("base64")
    };
}

async function getCredentials(): Promise<Credentials> {
    if (credentials) return credentials;
    credentialPromise ??= loadCredentials().then(c => (credentials = c));
    try {
        return await credentialPromise;
    } catch (error) {
        credentialPromise = null;
        throw error;
    }
}

function friendlyError(message: string): string {
    if (/free usage limit reached/i.test(message)) {
        return "Quota gratuit du service OpenCode épuisé : connecte un compte/clé au service puis redémarre-le.";
    }
    return message;
}

/**
 * The desktop app owns the logged-in quota. Its sessions have no `permissions`
 * field, unlike sessions created through the HTTP service by plugins.
 */
async function findDesktopSession(): Promise<string | null> {
    const result = await call("GET", "/api/session?limit=50");
    const sessions = Array.isArray(result?.data) ? result.data : [];
    const candidates = sessions
        .filter((session: any) =>
            typeof session?.id === "string"
            && /^[A-Za-z0-9_-]{1,200}$/.test(session.id)
            && session.agent === "build"
            && !session.permissions
            && session.model?.providerID === "opencode")
        .sort((a: any, b: any) => (b?.time?.created ?? 0) - (a?.time?.created ?? 0));
    return candidates[0]?.id ?? null;
}

function assertSessionID(sessionID: string) {
    if (typeof sessionID !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(sessionID)) {
        throw new Error("Identifiant de session OpenCode invalide.");
    }
}

async function call(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000): Promise<any> {
    const { url, authorization } = await getCredentials();

    const response = await fetch(url + path, {
        method,
        headers: {
            authorization,
            ...(body === undefined ? {} : { "content-type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (response.status === 204) return null;

    const text = await response.text();
    let payload: any = null;
    if (text) {
        try {
            payload = JSON.parse(text);
        } catch {
            payload = { raw: text };
        }
    }

    if (!response.ok) {
        const message = payload?.error?.message ?? payload?.message ?? payload?.raw ?? response.statusText;
        throw new Error(`OpenCode ${response.status} : ${friendlyError(message)}`);
    }

    return payload;
}

export async function createSession(_event: IpcMainInvokeEvent): Promise<string> {
    // Prefer the session owned by the desktop app: generation then uses the
    // app's quota instead of the public/free service credential.
    try {
        const desktop = await findDesktopSession();
        if (desktop) return desktop;
    } catch {
        // No desktop session visible: fall back to a plugin-owned session.
    }

    // discord-reply.md is optional. OpenCode accepts an unknown agent name when
    // creating a session but fails later on prompt, so check the agent list first.
    let agent: string | undefined;
    try {
        const result = await call("GET", "/api/agent");
        const agents = Array.isArray(result?.data) ? result.data : [];
        if (agents.some((a: any) => a?.id === "discord-reply")) agent = "discord-reply";
    } catch {
        // No agent listing: use the default agent below.
    }

    const created = await call("POST", "/api/session", {
        ...(agent ? { agent } : {}),
        permissions: DENY_ALL
    });
    const id = created?.data?.id;
    if (typeof id !== "string") throw new Error("OpenCode n'a pas renvoyé d'identifiant de session.");
    return id;
}

export async function prompt(_event: IpcMainInvokeEvent, sessionID: string, text: string): Promise<string> {
    assertSessionID(sessionID);
    if (typeof text !== "string" || !text.trim()) throw new Error("Prompt vide.");
    const result = await call("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text: text.slice(0, 100_000) });
    const id = result?.data?.id;
    if (typeof id !== "string") throw new Error("OpenCode n'a pas renvoyé d'identifiant de prompt.");
    return id;
}

export async function wait(_event: IpcMainInvokeEvent, sessionID: string): Promise<void> {
    assertSessionID(sessionID);
    await call("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, 180_000);
}

/**
 * Poll for a reply newer than our prompt. This works for both service-owned
 * sessions and sessions owned by the desktop app, whose generation happens in
 * the app process rather than in the service.
 */
export async function waitForReply(
    _event: IpcMainInvokeEvent,
    sessionID: string,
    afterID: string,
    timeoutMs = 180_000
): Promise<void> {
    assertSessionID(sessionID);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        const result = await call("GET", `/api/session/${encodeURIComponent(sessionID)}/message`);
        const messages = Array.isArray(result?.data) ? result.data : [];
        const promptIndex = messages.findIndex((message: any) => message?.id === afterID);
        const candidates = promptIndex >= 0 ? messages.slice(0, promptIndex) : messages;

        for (const message of candidates) {
            if (message?.error) {
                const detail = String(message.error.message ?? message.error.type ?? "Erreur OpenCode");
                throw new Error(friendlyError(detail));
            }
            if (message?.type !== "assistant") continue;

            const text = (Array.isArray(message.content) ? message.content : [])
                .filter((part: any) => part?.type === "text")
                .map((part: any) => String(part.text ?? ""))
                .join("\n")
                .trim();
            if (text) return;
        }

        await new Promise(resolve => setTimeout(resolve, 1000));
    }

    throw new Error("OpenCode n'a pas répondu à temps.");
}

export async function getReply(_event: IpcMainInvokeEvent, sessionID: string, afterID?: string): Promise<string> {
    assertSessionID(sessionID);
    const result = await call("GET", `/api/session/${encodeURIComponent(sessionID)}/message`);
    const messages = Array.isArray(result?.data) ? result.data : [];

    // Messages are returned newest first. Only look after our own prompt so a
    // failed generation can never reuse an older reply from the same session.
    const promptIndex = afterID ? messages.findIndex((m: any) => m?.id === afterID) : -1;
    const candidates = promptIndex >= 0 ? messages.slice(0, promptIndex) : messages;

    let errorMessage = "";
    for (const message of candidates) {
        if (message?.error) {
            errorMessage = String(message.error.message ?? message.error.type ?? "Erreur OpenCode");
        }
        if (message?.type !== "assistant" || message?.error) continue;

        const content = Array.isArray(message.content) ? message.content : [];
        const text = content
            .filter((part: any) => part?.type === "text")
            .map((part: any) => String(part.text ?? ""))
            .join("\n")
            .trim();

        if (text) return text;
    }

    if (errorMessage) throw new Error(friendlyError(errorMessage));
    return "";
}

export async function interrupt(_event: IpcMainInvokeEvent, sessionID: string): Promise<void> {
    assertSessionID(sessionID);
    await call("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt?resume=false`);
}
