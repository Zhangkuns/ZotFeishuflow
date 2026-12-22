const EDIT_DELAY = 3_000;
const BUSY_DELAY = 3_000;
const IDLE_INTERVAL = 60 * 60_000;
const RESUME_INTERVAL = 15 * 60_000;
const STREAM_ENDPOINT = "wss://stream.zotero.org";

type LibraryTopic = "user" | "group";

interface AutoSyncOptions {
    available: () => boolean;
    busy: () => boolean;
    start: (libraryID?: number) => Promise<string>;
    needsPull: (
        libraryID: number,
        type: LibraryTopic,
        version: number,
    ) => Promise<boolean>;
    reportError: (error: unknown) => void;
}

/** Dispatch local edits and Zotero stream notifications through the manual sync path. */
export class AutoSync {
    private key = "";
    private timer?: ReturnType<typeof setTimeout>;
    private streamTimer?: ReturnType<typeof setTimeout>;
    private socket?: WebSocket;
    private reconnectDelay = 15_000;
    private subscribed = false;
    private dispatching = false;
    private generation = 0;
    private inactiveSince?: number;
    private catchUpAt = Infinity;
    private edits = new Map<number, number>();
    private updates = new Map<
        number,
        { type: LibraryTopic; version: number }
    >();

    constructor(private readonly options: AutoSyncOptions) {}

    configure(key: string): void {
        if (this.key === key) return;
        this.dispose();
        this.key = key;
        if (!key) return;
        this.catchUpAt = Date.now();
        this.availabilityChanged();
    }

    annotationEdited(libraryID: number): void {
        if (!this.key) return;
        this.edits.set(libraryID, Date.now() + EDIT_DELAY);
        this.schedule();
    }

    availabilityChanged(): void {
        if (!this.key) return;
        if (this.options.available()) {
            if (
                this.inactiveSince !== undefined &&
                Date.now() - this.inactiveSince >= RESUME_INTERVAL
            ) {
                this.catchUpAt = Date.now();
            }
            this.inactiveSince = undefined;
            this.connectStream();
        } else {
            this.inactiveSince ??= Date.now();
            this.closeStream();
        }
        this.schedule();
    }

    networkChanged(): void {
        if (this.key) this.catchUpAt = Date.now();
        this.availabilityChanged();
    }

    dispose(): void {
        this.generation++;
        this.key = "";
        clearTimeout(this.timer);
        this.closeStream();
        this.reconnectDelay = 15_000;
        this.inactiveSince = undefined;
        this.catchUpAt = Infinity;
        this.edits.clear();
        this.updates.clear();
    }

    private schedule(): void {
        clearTimeout(this.timer);
        if (!this.key || this.dispatching || !this.options.available()) return;
        let next = this.updates.size ? Date.now() : this.catchUpAt;
        for (const due of this.edits.values()) next = Math.min(next, due);
        const delay = Math.max(0, next - Date.now());
        this.timer = setTimeout(
            () => {
                void this.dispatch().catch(this.options.reportError);
            },
            this.options.busy() ? Math.max(delay, BUSY_DELAY) : delay,
        );
    }

    private async dispatch(): Promise<void> {
        if (!this.key || !this.options.available()) return;
        if (this.options.busy()) {
            this.schedule();
            return;
        }
        this.dispatching = true;
        const generation = this.generation;
        const now = Date.now();
        try {
            if (this.catchUpAt <= now) {
                this.catchUpAt = now + IDLE_INTERVAL;
                for (const [id, due] of this.edits) {
                    if (due <= now) this.edits.delete(id);
                }
                this.updates.clear();
                await this.options.start();
                return;
            }
            for (const [id, due] of this.edits) {
                if (due <= now) {
                    this.edits.delete(id);
                    this.updates.delete(id);
                    await this.options.start(id);
                    return;
                }
            }
            const next = this.updates.entries().next();
            if (next.done) return;
            const [id, update] = next.value;
            this.updates.delete(id);
            if (
                (await this.options.needsPull(
                    id,
                    update.type,
                    update.version,
                )) &&
                generation === this.generation
            ) {
                if (!this.options.available() || this.options.busy()) {
                    if (!this.updates.has(id)) this.updates.set(id, update);
                } else {
                    await this.options.start(id);
                }
            }
        } finally {
            this.dispatching = false;
            this.schedule();
        }
    }

    private connectStream(): void {
        if (this.socket || this.streamTimer !== undefined) return;
        let socket: WebSocket;
        try {
            socket = new WebSocket(STREAM_ENDPOINT);
        } catch (error) {
            this.options.reportError(error);
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;
        this.streamTimer = setTimeout(() => socket.close(), 30_000);
        socket.onclose = () => {
            if (this.socket !== socket) return;
            this.closeStream();
            this.scheduleReconnect();
        };
        socket.onmessage = ({ data }) => {
            if (this.socket !== socket || typeof data !== "string") return;
            let message: {
                event?: string;
                topic?: string;
                version?: number;
                subscriptions?: { apiKey?: string }[];
            };
            try {
                const parsed: unknown = JSON.parse(data);
                if (!parsed || typeof parsed !== "object") return;
                message = parsed;
            } catch {
                return;
            }
            if (message.event === "connected") {
                socket.send(
                    JSON.stringify({
                        event: "createSubscriptions",
                        subscriptions: [{ apiKey: this.key }],
                    }),
                );
            } else if (
                !this.subscribed &&
                message.event === "subscriptionsCreated"
            ) {
                if (
                    !Array.isArray(message.subscriptions) ||
                    !message.subscriptions.some((s) => s?.apiKey === this.key)
                )
                    return;
                clearTimeout(this.streamTimer);
                this.streamTimer = undefined;
                this.subscribed = true;
                this.reconnectDelay = 15_000;
                // Reconcile changes made while no subscription was active.
                this.catchUpAt = Date.now();
                this.schedule();
            } else if (this.subscribed && message.event === "topicUpdated") {
                const match =
                    typeof message.topic === "string" &&
                    /^\/(users|groups)\/(\d+)$/.exec(message.topic);
                if (
                    !match ||
                    typeof message.version !== "number" ||
                    !Number.isSafeInteger(message.version)
                )
                    return;
                const id = Number(match[2]);
                const previous = this.updates.get(id);
                if (!previous || message.version > previous.version) {
                    this.updates.set(id, {
                        type: match[1] === "users" ? "user" : "group",
                        version: message.version,
                    });
                    this.schedule();
                }
            }
        };
    }

    private scheduleReconnect(): void {
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(delay * 2, RESUME_INTERVAL);
        this.streamTimer = setTimeout(() => {
            this.streamTimer = undefined;
            if (this.key && this.options.available()) this.connectStream();
        }, delay);
    }

    private closeStream(): void {
        clearTimeout(this.streamTimer);
        this.streamTimer = undefined;
        const socket = this.socket;
        this.socket = undefined;
        this.subscribed = false;
        if (socket) socket.close();
    }
}
