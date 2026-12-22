import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutoSync } from "ui/auto-sync";

class FakeSocket {
    static current: FakeSocket;
    onmessage?: (message: { data: string }) => void;
    onclose?: () => void;
    send = vi.fn();
    close = vi.fn();

    constructor() {
        FakeSocket.current = this;
    }

    receive(message: object) {
        this.onmessage?.({ data: JSON.stringify(message) });
    }
}

function setup() {
    let available = true;
    let busy = false;
    const start = vi.fn(async (_libraryID?: number) => "task");
    const needsPull = vi.fn(
        async (_id: number, _type: "user" | "group", version: number) =>
            version > 4,
    );
    const controller = new AutoSync({
        start,
        needsPull,
        available: () => available,
        busy: () => busy,
        reportError: (error) => {
            throw error;
        },
    });
    controller.configure("fixture-key");
    return {
        controller,
        start,
        needsPull,
        setAvailable: (value: boolean) => {
            available = value;
            controller.availabilityChanged();
        },
        setBusy: (value: boolean) => {
            busy = value;
        },
    };
}

describe("automatic sync", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal("WebSocket", FakeSocket);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("coalesces consecutive annotation edits and scopes sync to their library", async () => {
        const { controller, start } = setup();
        await vi.advanceTimersByTimeAsync(0);
        expect(start.mock.calls).toEqual([[]]);
        controller.annotationEdited(42);
        await vi.advanceTimersByTimeAsync(2500);
        controller.annotationEdited(42);
        await vi.advanceTimersByTimeAsync(2999);
        expect(start).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(start.mock.calls).toEqual([[], [42]]);
    });

    it("uses the Zotero stream subscription and skips versions already synced", async () => {
        const { start, needsPull } = setup();
        FakeSocket.current.receive({ event: "connected" });
        expect(FakeSocket.current.send).toHaveBeenCalledWith(
            JSON.stringify({
                event: "createSubscriptions",
                subscriptions: [{ apiKey: "fixture-key" }],
            }),
        );
        FakeSocket.current.receive({
            event: "subscriptionsCreated",
            subscriptions: [{ apiKey: "fixture-key" }],
        });
        await vi.advanceTimersByTimeAsync(0);
        FakeSocket.current.receive({
            event: "topicUpdated",
            topic: "/groups/42",
            version: 4,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(needsPull).toHaveBeenCalledWith(42, "group", 4);
        expect(start.mock.calls).toEqual([[]]);
        FakeSocket.current.receive({
            event: "topicUpdated",
            topic: "/groups/42",
            version: 5,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(start.mock.calls).toEqual([[], [42]]);
    });

    it("waits for the foreground and an existing sync, and cancels queued work when disabled", async () => {
        const { controller, start, setAvailable, setBusy } = setup();
        await vi.advanceTimersByTimeAsync(0);
        controller.annotationEdited(42);
        setAvailable(false);
        await vi.advanceTimersByTimeAsync(4000);
        expect(start).toHaveBeenCalledTimes(1);
        setBusy(true);
        setAvailable(true);
        await vi.advanceTimersByTimeAsync(3000);
        expect(start).toHaveBeenCalledTimes(1);
        setBusy(false);
        await vi.advanceTimersByTimeAsync(3000);
        expect(start.mock.calls).toEqual([[], [42]]);
        controller.annotationEdited(42);
        controller.configure("");
        await vi.advanceTimersByTimeAsync(3600_000);
        expect(start).toHaveBeenCalledTimes(2);
    });
});
