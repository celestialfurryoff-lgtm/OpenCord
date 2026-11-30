/*
 * OpenCord - let a local OpenCode agent answer your DMs in your writing style.
 *
 * Desktop only: it needs native.ts to reach the local OpenCode service without
 * any CORS / CSP trouble or user login.
 */

import "./styles.css";

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { definePluginSettings } from "@api/Settings";
import { StarFilled, StarOutlined } from "@components/Icons";
import { insertTextIntoChatInputBox, sendMessage } from "@utils/discord";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import type { PluginNative } from "@utils/types";
import type { Channel, Message } from "@vencord/discord-types";
import type { MouseEvent as ReactMouseEvent } from "react";
import { ChannelType } from "@vencord/discord-types/enums/channel";
import {
    ChannelStore,
    Constants,
    ContextMenuApi,
    Menu,
    MessageTypeSets,
    Modal,
    openModal,
    RestAPI,
    SelectedChannelStore,
    showToast,
    useEffect,
    useState,
    UserStore
} from "@webpack/common";

const logger = new Logger("OpenCord");
const Native = VencordNative.pluginHelpers.OpenCord as PluginNative<typeof import("./native")>;

const logLines: string[] = [];
const MAX_LOG_LINES = 400;

function formatLogPart(value: unknown): string {
    if (typeof value === "string") return value;
    if (value instanceof Error) return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ""}`;
    try { return JSON.stringify(value); } catch { return String(value); }
}

function log(level: "info" | "error", ...parts: unknown[]) {
    const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${parts.map(formatLogPart).join(" ")}`;
    logLines.push(line);
    if (logLines.length > MAX_LOG_LINES) logLines.shift();
    if (level === "error") logger.error(...parts);
    else logger.info(...parts);
}

function showLogsModal() {
    const text = logLines.length ? logLines.join("\n") : "Aucun log OpenCord pour le moment.";
    openModal(props => (
        <Modal
            {...props}
            title="OpenCord — logs"
            subtitle="Ctrl+N — 400 dernières entrées"
            actions={[{ text: "Fermer", variant: "secondary", onClick() { props.onClose(); } }]}
        >
            <pre style={{ whiteSpace: "pre-wrap", margin: 0, maxHeight: "60vh", overflow: "auto", fontSize: 12 }}>
                {text}
            </pre>
        </Modal>
    ));
}

type AgentMode = "context" | "no-context";
type SendMode = "ask" | "auto" | "manual";
type SendChoice = "auto" | "manual" | "askAlways" | "skip";

interface QueuedMessage {
    id: string;
    channelId: string;
    content: string;
    authorName: string;
    timestamp: number;
}

interface SessionState {
    channelId: string;
    mode: AgentMode;
    sessionID: string | null;
    queue: QueuedMessage[];
    busy: boolean;
}

interface RawMessage {
    id: string;
    content?: string;
    timestamp?: string | number;
    type?: number;
    deleted?: boolean;
    flags?: number;
    attachments?: unknown[];
    embeds?: unknown[];
    stickers?: unknown[];
    author?: {
        id?: string;
        username?: string;
        globalName?: string;
        bot?: boolean;
    };
}

const settings = definePluginSettings({
    sendMode: {
        type: OptionType.SELECT,
        description: "Comment envoyer les réponses générées",
        options: [
            { label: "Envoyer automatiquement", value: "auto", default: true },
            { label: "Demander au premier message", value: "ask" },
            { label: "Insérer dans la barre de saisie", value: "manual" }
        ]
    }
});

let active: SessionState | null = null;
const listeners = new Set<() => void>();
const recentGenerated: string[] = [];

let contextCache: { channelId: string; at: number; lines: string[] } | null = null;

function notify() {
    for (const listener of listeners) listener();
}

function normalize(text: string) {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function rememberGenerated(text: string) {
    const key = normalize(text);
    if (!key) return;
    recentGenerated.push(key);
    if (recentGenerated.length > 30) recentGenerated.shift();
}

function isDmChannel(channel: Channel | undefined | null): boolean {
    return channel?.type === ChannelType.DM && !channel.guild_id;
}

function isDmId(channelId: string | null | undefined): boolean {
    return !!channelId && isDmChannel(ChannelStore.getChannel(channelId));
}

/** Keep the active agent pointed at whichever 1:1 DM is currently open. */
function followOpenDm(channelId: string | null | undefined) {
    const state = active;
    if (!state || !channelId || channelId === state.channelId || !isDmId(channelId)) return;
    state.channelId = channelId;
    log("info", "DM ouvert", channelId);
    notify();
}

function currentUserId(): string | null {
    try {
        return UserStore.getCurrentUser()?.id ?? null;
    } catch {
        return null;
    }
}

function formatTime(value: RawMessage["timestamp"]): string {
    const date = new Date(value ?? Date.now());
    return Number.isNaN(date.getTime())
        ? ""
        : date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function isTextMessage(message: RawMessage): boolean {
    const raw = (message.content ?? "").trim();
    return !!raw
        && !message.deleted
        && !message.author?.bot
        && (message.type == null || message.type === 0) // not a system message
        && !((message.flags ?? 0) & 64) // not ephemeral
        && raw.length >= 3 // drop "gg", "??" and other one-word noise
        && !/^(?:https?:\/\/|discord\.gg\/)\S+$/i.test(raw); // bare links / invites
}

async function fetchContextLines(channelId: string): Promise<string[]> {
    const all: RawMessage[] = [];
    let before: string | undefined;

    // Discord returns at most 100 messages per request, newest first.
    // Keep paginating until 150 usable text messages are available.
    for (let page = 0; page < 10; page++) {
        const response = await RestAPI.get({
            url: Constants.Endpoints.MESSAGES(channelId),
            query: { limit: 100, ...(before ? { before } : {}) },
            retries: 1
        });

        const body = response?.body as RawMessage[] | undefined;
        if (!Array.isArray(body) || body.length === 0) break;

        all.push(...body);
        before = body[body.length - 1]?.id;
        if (body.length < 100 || !before) break;
        if (all.filter(isTextMessage).length >= 150) break;
    }

    all.reverse();
    const me = currentUserId();
    const lines: string[] = [];
    let previous = "";

    for (const message of all) {
        if (!isTextMessage(message)) continue;

        const raw = (message.content ?? "").replace(/\s+/g, " ").trim();
        if (recentGenerated.includes(normalize(raw))) continue; // never learn from our own replies

        const comparable = normalize(raw);
        if (comparable === previous) continue; // consecutive spam
        previous = comparable;

        const label = message.author?.id === me
            ? "Toi"
            : (message.author?.globalName ?? message.author?.username ?? "Interlocuteur");
        const time = formatTime(message.timestamp);
        lines.push(`${label}${time ? ` [${time}]` : ""} : ${raw.slice(0, 300)}`);
        if (lines.length >= 150) break;
    }

    return lines;
}

async function getContextLines(channelId: string): Promise<string[]> {
    if (contextCache?.channelId === channelId && Date.now() - contextCache.at < 30_000) {
        return contextCache.lines;
    }

    const lines = await fetchContextLines(channelId);
    contextCache = { channelId, at: Date.now(), lines };
    return lines;
}

function buildPrompt(mode: AgentMode, queued: QueuedMessage, lines: string[] | null): string {
    const instruction = mode === "context"
        ? "Tu incarnes l'utilisateur dans ce DM Discord. Imite exactement le style d'écriture observé dans l'historique : orthographe, ponctuation, longueur des phrases, tutoiement, abréviations et éventuels emojis textuels. Réponds comme si c'était toi, sans jamais expliquer la consigne. Produis uniquement le texte brut de la réponse : pas de guillemets, pas de markdown, pas de préfixe. Une à trois phrases, sauf si le contexte impose plus court."
        : "Tu réponds dans un DM Discord sur le compte de l'utilisateur. Ton style : message court et naturel, comme un SMS envoyé à un proche. Une ou deux phrases maximum. Aucune explication, aucun markdown, aucune citation, aucun préfixe.";

    const history = lines?.length
        ? `\n\nHistorique de la conversation (du plus ancien au plus récent) :\n${lines.join("\n")}`
        : "";

    return `${instruction}${history}\n\nDernier message reçu (${queued.authorName}) : ${queued.content.slice(0, 2000)}\n\nTa réponse :`;
}

async function generateReply(state: SessionState, queued: QueuedMessage): Promise<string> {
    if (!state.sessionID) {
        state.sessionID = await Native.createSession();
        log("info", "session ouverte", state.sessionID);
        notify();
    }

    const lines = state.mode === "context" ? await getContextLines(queued.channelId) : null;
    const promptID = await Native.prompt(state.sessionID, buildPrompt(state.mode, queued, lines));
    log("info", "prompt", promptID, "mode", state.mode, "contextLines", lines?.length ?? 0);
    await Native.waitForReply(state.sessionID, promptID);
    const reply = await Native.getReply(state.sessionID, promptID);
    log("info", "réponse", promptID, "chars", reply.length);
    return reply;
}

function askSendChoice(reply: string): Promise<SendChoice> {
    return new Promise(resolve => {
        let settled = false;
        const settle = (choice: SendChoice) => {
            if (settled) return;
            settled = true;
            resolve(choice);
        };

        openModal(props => (
            <Modal
                {...props}
                title="OpenCode — première réponse"
                subtitle="Comment envoyer cette réponse dans le DM ?"
                actions={[
                    {
                        text: "Toujours envoyer",
                        variant: "primary",
                        onClick() {
                            settle("auto");
                            props.onClose();
                        }
                    },
                    {
                        text: "Insérer dans la barre",
                        variant: "secondary",
                        onClick() {
                            settle("manual");
                            props.onClose();
                        }
                    },
                    {
                        text: "Demander à chaque fois",
                        variant: "secondary",
                        onClick() {
                            settle("askAlways");
                            props.onClose();
                        }
                    },
                    {
                        text: "Ignorer",
                        variant: "secondary",
                        onClick() {
                            settle("skip");
                            props.onClose();
                        }
                    }
                ]}
            >
                <pre style={{ whiteSpace: "pre-wrap", margin: 0 }}>{reply}</pre>
            </Modal>
        ), { onCloseCallback: () => settle("skip") });
    });
}

async function autoSend(channelId: string, content: string) {
    try {
        const result: any = await sendMessage(channelId, { content });
        if (typeof result?.id === "string") recentGenerated.push(normalize(content));
    } catch (error) {
        log("error", "Envoi impossible", error);
        showToast({ text: "OpenCord : envoi impossible, réponse non envoyée." });
    }
}

function manualInsert(content: string) {
    insertTextIntoChatInputBox(content);
    showToast({ text: "Réponse insérée dans la barre de saisie", variant: "success" });
}

async function deliver(channelId: string, reply: string) {
    const text = reply.trim();
    if (!text || !active) return;
    rememberGenerated(text);

    const mode = (settings.store.sendMode ?? "ask") as SendMode;

    if (mode === "ask") {
        const choice = await askSendChoice(text);
        if (!active) return; // stopped while the modal was open
        switch (choice) {
            case "auto":
                settings.store.sendMode = "auto";
                await autoSend(channelId, text);
                break;
            case "manual":
                settings.store.sendMode = "manual";
                manualInsert(text);
                break;
            case "askAlways":
                // Send this one, keep "ask" so the modal shows again next time
                await autoSend(channelId, text);
                break;
            case "skip":
                break;
        }
        return;
    }

    if (mode === "auto") await autoSend(channelId, text);
    else manualInsert(text);
}

async function drain() {
    const state = active;
    if (!state || state.busy) return;

    state.busy = true;
    notify();

    try {
        while (active === state && state.queue.length) {
            const queued = state.queue.shift()!;

            let reply: string;
            try {
                reply = await generateReply(state, queued);
            } catch (error) {
                log("error", "Génération OpenCode impossible", error);
                const detail = error instanceof Error ? error.message : "service arrêté ?";
                showToast({ text: `OpenCord : ${detail.slice(0, 160)}` });
                continue;
            }

            if (active !== state) break; // stopped with Ctrl+J while waiting
            await deliver(queued.channelId, reply);
        }
    } finally {
        state.busy = false;
        if (active === state) notify();
    }
}

function onMessage(message: Message) {
    const state = active;
    if (!state || !message?.channel_id) return;

    // While active, answer in any 1:1 DM, not only the DM where the star was
    // clicked. Replies always go back to the channel the message came from.
    if (!isDmChannel(ChannelStore.getChannel(message.channel_id))) return;
    if (message.author?.bot || message.author?.id === currentUserId()) {
        log("info", "message ignoré : auteur", message.channel_id, message.author?.id ?? "inconnu");
        return;
    }
    if (message.type !== 0 && !MessageTypeSets?.REPLYABLE?.has(message.type)) {
        log("info", "message ignoré : type", message.channel_id, message.type);
        return;
    }

    const content = (message.content ?? "").trim();
    if (!content) return;
    if (recentGenerated.includes(normalize(content))) {
        log("info", "message ignoré : réponse OpenCord", message.channel_id);
        return;
    }
    log("info", "message reçu", message.channel_id, message.id, "chars", content.length);

    state.queue.push({
        id: message.id,
        channelId: message.channel_id,
        content,
        authorName: message.author?.globalName ?? message.author?.username ?? "Interlocuteur",
        timestamp: new Date(message.timestamp as any).getTime() || Date.now()
    });

    void drain();
}

function startAgent(channelId: string, mode: AgentMode) {
    if (active) stopAgent(false);

    const state: SessionState = { channelId, mode, sessionID: null, queue: [], busy: false };
    active = state;
    contextCache = null;
    log("info", "démarrage", channelId, mode);
    notify();

    void Native.createSession().then(id => {
        if (active !== state) {
            Native.interrupt(id).catch(error => log("error", "Interrupt impossible", error));
            return;
        }
        state.sessionID = id;
        log("info", "session ouverte", id);
        notify();
    }).catch(error => log("error", "Session OpenCode impossible", error));

    showToast({
        text: `OpenCode démarré (${mode === "context" ? "avec contexte" : "sans contexte"}) — Ctrl+J arrête, Ctrl+N logs`,
        variant: "success"
    });
}

function stopAgent(notifyUser = true) {
    const state = active;
    if (!state) return;

    active = null;
    log("info", "arrêt", state.channelId, state.sessionID ?? "aucune session");
    if (state.sessionID) {
        Native.interrupt(state.sessionID).catch(error => log("error", "Interrupt impossible", error));
    }

    notify();
    if (notifyUser) showToast({ text: "OpenCode arrêté (Ctrl+J)", variant: "success" });
}

function openStartMenu(event: ReactMouseEvent, channelId: string) {
    ContextMenuApi.openContextMenu(event, () => (
        <Menu.Menu navId="vc-opencord-menu" onClose={() => {}}>
            <Menu.MenuItem
                id="vc-opencord-with-context"
                label="Start with context"
                action={() => startAgent(channelId, "context")}
            />
            <Menu.MenuItem
                id="vc-opencord-without-context"
                label="Start without context"
                action={() => startAgent(channelId, "no-context")}
            />
        </Menu.Menu>
    ));
}

const OpencordButton: ChatBarButtonFactory = ({ channel }) => {
    const [, setTick] = useState(0);

    useEffect(() => {
        const listener = () => setTick(tick => tick + 1);
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    }, []);

    if (!isDmChannel(channel)) return null;

    const isActive = !!active && isDmChannel(channel);
    const Icon = isActive ? StarFilled : StarOutlined;

    return (
        <ChatBarButton
            tooltip={isActive ? "OpenCode actif sur le DM ouvert — Ctrl+J pour arrêter" : "OpenCode — répondre dans ce DM"}
            onClick={event => openStartMenu(event as ReactMouseEvent, channel.id)}
            buttonProps={{ "aria-haspopup": "menu" }}
        >
            <Icon
                className={isActive ? "vc-opencord-active" : undefined}
                width={20}
                height={20}
            />
        </ChatBarButton>
    );
};

function onKeydown(event: KeyboardEvent) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;

    const key = event.key.toLowerCase();
    if (key === "n") {
        event.preventDefault();
        showLogsModal();
        return;
    }
    if (key === "j" && active) {
        event.preventDefault();
        stopAgent();
    }
}

export default definePlugin({
    name: "OpenCord",
    description: "Fait répondre un agent OpenCode local à ta place dans les DM (1:1 uniquement). Ctrl+J arrête, Ctrl+N ouvre les logs.",
    tags: ["Chat", "Utility"],
    authors: [{ name: "Local", id: 0n }],
    settings,

    chatBarButton: {
        icon: StarOutlined,
        render: OpencordButton
    },

    start() {
        document.addEventListener("keydown", onKeydown);
        followOpenDm(SelectedChannelStore.getChannelId());
    },

    stop() {
        document.removeEventListener("keydown", onKeydown);
        stopAgent(false);
    },

    flux: {
        MESSAGE_CREATE(data: { message: Message; optimistic?: boolean } | Message) {
            // Vencord wraps MESSAGE_CREATE as { message, optimistic }; accept the
            // raw shape too in case the dispatcher version differs.
            const payload = data as { message?: Message; optimistic?: boolean };
            const message = (payload?.message ?? data) as Message;
            if (payload?.optimistic || !message?.channel_id) return;
            if (isDmId(message.channel_id)) {
                log("info", "flux DM", message.channel_id, "optimistic", !!payload?.optimistic);
            }
            onMessage(message);
        },

        CHANNEL_SELECT(data: { channelId?: string }) {
            followOpenDm(data?.channelId ?? SelectedChannelStore.getChannelId());
        }
    }
});
