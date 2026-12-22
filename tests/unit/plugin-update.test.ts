import { describe, expect, it } from "vitest";

import {
    PluginUpdateError,
    PluginUpdater,
    type UpdateRelease,
} from "services/plugin-update";

const DIRECTORY = "vault/.obsidian/plugins/zotfeishuflow";
const ASSET_NAMES = ["main.js", "styles.css", "manifest.json"] as const;
type AssetName = (typeof ASSET_NAMES)[number];

function toArrayBuffer(text: string): ArrayBuffer {
    const encoded = new TextEncoder().encode(text);
    return encoded.buffer.slice(
        encoded.byteOffset,
        encoded.byteOffset + encoded.byteLength,
    );
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

class MemoryAdapter {
    readonly files = new Map<string, ArrayBuffer>();
    readonly calls: string[] = [];
    failOn:
        | ((
              operation: "read" | "write" | "rename" | "remove",
              path: string,
              target?: string,
          ) => boolean)
        | undefined;

    constructor(files: Record<string, string>) {
        for (const [path, text] of Object.entries(files)) {
            this.files.set(path, toArrayBuffer(text));
        }
    }

    async exists(path: string): Promise<boolean> {
        this.calls.push(`exists ${path}`);
        return this.files.has(path);
    }

    async readBinary(path: string): Promise<ArrayBuffer> {
        this.calls.push(`read ${path}`);
        if (this.failOn?.("read", path)) throw new Error(`read failed ${path}`);
        const value = this.files.get(path);
        if (!value) throw new Error(`missing ${path}`);
        return value.slice(0);
    }

    async writeBinary(path: string, bytes: ArrayBuffer): Promise<void> {
        this.calls.push(`write ${path}`);
        if (this.failOn?.("write", path)) {
            throw new Error(`write failed ${path}`);
        }
        this.files.set(path, bytes.slice(0));
    }

    async rename(from: string, to: string): Promise<void> {
        this.calls.push(`rename ${from} -> ${to}`);
        if (this.failOn?.("rename", from, to)) {
            throw new Error(`rename failed ${from}`);
        }
        const value = this.files.get(from);
        if (!value) throw new Error(`missing ${from}`);
        this.files.set(to, value);
        this.files.delete(from);
    }

    async remove(path: string): Promise<void> {
        this.calls.push(`remove ${path}`);
        if (this.failOn?.("remove", path)) {
            throw new Error(`remove failed ${path}`);
        }
        this.files.delete(path);
    }

    text(path: string): string | undefined {
        const value = this.files.get(path);
        return value ? new TextDecoder().decode(value) : undefined;
    }

    snapshot(): Record<string, string> {
        const entries: Record<string, string> = {};
        for (const path of [...this.files.keys()].sort()) {
            entries[path] = this.text(path) ?? "";
        }
        return entries;
    }

    extraPaths(): string[] {
        return [...this.files.keys()].filter(
            (path) =>
                path.endsWith(".new") ||
                path.endsWith(".old") ||
                path.includes(".zff-update-"),
        );
    }
}

type Fixture = {
    adapter: MemoryAdapter;
    release: UpdateRelease;
    releaseBytes: Record<AssetName, ArrayBuffer>;
    releaseText: Record<AssetName, string>;
    updater: PluginUpdater;
    requestUrl: (url: string) => Promise<{
        status: number;
        arrayBuffer: ArrayBuffer;
    }>;
    install: (isCompatible?: (version: string) => boolean) => Promise<boolean>;
};

type RequestOverride = (
    url: string,
    bytes: Record<AssetName, ArrayBuffer>,
) => { status: number; arrayBuffer: ArrayBuffer } | undefined;

function manifestText(version: string, overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
        id: "zotfeishuflow",
        name: "ZotFeishuflow",
        version,
        minAppVersion: "1.13.4",
        isDesktopOnly: false,
        ...overrides,
    });
}

async function fixture(options?: {
    releaseVersion?: string;
    installedManifest?: string;
    request?: RequestOverride;
}): Promise<Fixture> {
    const releaseVersion = options?.releaseVersion ?? "1.7.5";
    const text = {
        "main.js": "console.log('new main');",
        "styles.css": "body { color: red; }",
        "manifest.json": manifestText(releaseVersion),
    } satisfies Record<AssetName, string>;
    const bytes = {} as Record<AssetName, ArrayBuffer>;
    const assets = [];
    for (const name of ASSET_NAMES) {
        bytes[name] = toArrayBuffer(text[name]);
        const digest = `sha256:${await sha256(bytes[name])}`;
        assets.push({
            name,
            size: bytes[name].byteLength,
            digest,
            browser_download_url: `https://github.com/Zhangkuns/ZotFeishuflow/releases/download/${releaseVersion}/${name}`,
        });
    }
    const metadata = toArrayBuffer(
        JSON.stringify({
            tag_name: releaseVersion,
            draft: false,
            prerelease: false,
            assets,
        }),
    );
    const files: Record<string, string> = {
        [`${DIRECTORY}/manifest.json`]:
            options?.installedManifest ?? manifestText("1.7.4"),
        [`${DIRECTORY}/main.js`]: "console.log('old main');",
        [`${DIRECTORY}/styles.css`]: "body { color: blue; }",
    };
    const adapter = new MemoryAdapter(files);
    const requestUrl = async (url: string) => {
        if (
            url ===
            "https://api.github.com/repos/Zhangkuns/ZotFeishuflow/releases/latest"
        ) {
            return { status: 200, arrayBuffer: metadata };
        }
        for (const name of ASSET_NAMES) {
            if (
                url ===
                `https://github.com/Zhangkuns/ZotFeishuflow/releases/download/${releaseVersion}/${name}`
            ) {
                const overridden = options?.request?.(url, bytes);
                return (
                    overridden ?? { status: 200, arrayBuffer: bytes[name] }
                );
            }
        }
        return { status: 404, arrayBuffer: toArrayBuffer("") };
    };
    const updater = new PluginUpdater(requestUrl, adapter, DIRECTORY);
    const release = await updater.check("1.7.4");
    if (!release) throw new Error("fixture release was not newer");
    return {
        adapter,
        release,
        releaseBytes: bytes,
        releaseText: text,
        updater,
        requestUrl,
        install: (isCompatible = () => true) =>
            updater.install(release, "1.7.4", isCompatible),
    };
}

describe("PluginUpdater.check", () => {
    it("returns verified asset metadata for a newer stable release", async () => {
        const h = await fixture();
        expect(h.release.version).toBe("1.7.5");
        expect(h.release.assets.map((asset) => asset.name)).toEqual([
            "main.js",
            "styles.css",
            "manifest.json",
        ]);
        for (const asset of h.release.assets) {
            expect(asset.digest).toMatch(/^[a-f0-9]{64}$/);
            expect(asset.size).toBe(h.releaseBytes[asset.name].byteLength);
            expect(asset.url).toBe(
                `https://github.com/Zhangkuns/ZotFeishuflow/releases/download/1.7.5/${asset.name}`,
            );
        }
    });

    it("reports no update for the same or an older installed version", async () => {
        const h = await fixture();
        await expect(h.updater.check("1.7.5")).resolves.toBeUndefined();
        await expect(h.updater.check("1.7.6")).resolves.toBeUndefined();
        await expect(h.updater.check("1.7.4")).resolves.toBeDefined();
    });

    it("rejects draft, prerelease, invalid tag, and invalid installed versions", async () => {
        for (const [key, value] of [
            ["draft", true],
            ["prerelease", true],
            ["tag_name", "v1.7.5"],
        ] as const) {
            const bytes = toArrayBuffer(
                JSON.stringify({
                    tag_name: "1.7.5",
                    draft: false,
                    prerelease: false,
                    [key]: value,
                }),
            );
            const updater = new PluginUpdater(
                async () => ({ status: 200, arrayBuffer: bytes }),
                new MemoryAdapter({}),
                DIRECTORY,
            );
            await expect(updater.check("1.7.4")).rejects.toBeInstanceOf(
                PluginUpdateError,
            );
        }
        const h = await fixture();
        await expect(h.updater.check("dev")).rejects.toThrow(
            "Invalid stable release version.",
        );
    });

    it("rejects missing, duplicate, mismatched, or malformed assets", async () => {
        const buildBytes = async (
            mutate: (assets: Record<string, unknown>[]) => void,
        ) => {
            const out: Record<string, unknown>[] = [];
            for (const name of ASSET_NAMES) {
                const bytes = toArrayBuffer(`new ${name}`);
                out.push({
                    name,
                    size: bytes.byteLength,
                    digest: `sha256:${await sha256(bytes)}`,
                    browser_download_url: `https://github.com/Zhangkuns/ZotFeishuflow/releases/download/1.7.5/${name}`,
                });
            }
            mutate(out);
            return toArrayBuffer(
                JSON.stringify({
                    tag_name: "1.7.5",
                    draft: false,
                    prerelease: false,
                    assets: out,
                }),
            );
        };
        const cases: ((assets: Record<string, unknown>[]) => void)[] = [
            (assets) => {
                assets.pop();
            },
            (assets) => {
                const first = assets[0];
                if (first) assets.push({ ...first });
            },
            (assets) => {
                const first = assets[0];
                if (first) first.digest = "sha1:abc";
            },
            (assets) => {
                const first = assets[0];
                if (first) first.size = 0;
            },
            (assets) => {
                const first = assets[0];
                if (first) first.size = (24 << 20) + 1;
            },
            (assets) => {
                const first = assets[0];
                if (first) first.browser_download_url = "https://example.com/x";
            },
        ];
        for (const mutate of cases) {
            const bytes = await buildBytes(mutate);
            const updater = new PluginUpdater(
                async () => ({ status: 200, arrayBuffer: bytes }),
                new MemoryAdapter({}),
                DIRECTORY,
            );
            await expect(updater.check("1.7.4")).rejects.toBeInstanceOf(
                PluginUpdateError,
            );
        }
    });

    it("reports HTTP and network failures while checking", async () => {
        const http = new PluginUpdater(
            async () => ({ status: 500, arrayBuffer: toArrayBuffer("") }),
            new MemoryAdapter({}),
            DIRECTORY,
        );
        await expect(http.check("1.7.4")).rejects.toThrow("(HTTP 500)");
        const offline = new PluginUpdater(
            async () => {
                throw new Error("offline");
            },
            new MemoryAdapter({}),
            DIRECTORY,
        );
        await expect(offline.check("1.7.4")).rejects.toThrow(
            "Could not download release metadata.",
        );
    });
});

describe("PluginUpdater.install", () => {
    it("stages, verifies, and replaces all three files, then removes backups", async () => {
        const h = await fixture();
        await expect(h.install()).resolves.toBe(true);
        for (const name of ASSET_NAMES) {
            expect(h.adapter.files.get(`${DIRECTORY}/${name}`)).toEqual(
                h.releaseBytes[name],
            );
        }
        expect(h.adapter.extraPaths()).toEqual([]);
        expect(
            h.adapter.calls.some((call) => call.startsWith("rename ")),
        ).toBe(true);
    });

    it("refuses to run if the installed manifest does not match the running version", async () => {
        const h = await fixture({
            installedManifest: manifestText("1.7.3"),
        });
        await expect(h.install()).rejects.toThrow(
            "The installed plugin changed.",
        );
        expect(h.adapter.text(`${DIRECTORY}/main.js`)).toContain("old main");
        expect(h.adapter.extraPaths()).toEqual([]);
    });

    it("rejects a release manifest that requires a newer Obsidian", async () => {
        const h = await fixture();
        await expect(h.install(() => false)).rejects.toThrow(
            "requires Obsidian 1.13.4 or newer",
        );
        expect(h.adapter.text(`${DIRECTORY}/main.js`)).toContain("old main");
        expect(h.adapter.extraPaths()).toEqual([]);
    });

    it("rejects a release manifest with the wrong id, version, or desktop flag", async () => {
        for (const overrides of [
            { id: "zotflow" },
            { version: "9.9.9" },
            { isDesktopOnly: true },
            { minAppVersion: "dev" },
        ]) {
            const h = await fixture({
                request: (url, bytes) => {
                    if (url.endsWith("/manifest.json")) {
                        return {
                            status: 200,
                            arrayBuffer: toArrayBuffer(
                                manifestText("1.7.5", overrides),
                            ),
                        };
                    }
                    for (const name of ASSET_NAMES) {
                        if (url.endsWith(`/${name}`)) {
                            return { status: 200, arrayBuffer: bytes[name] };
                        }
                    }
                    return undefined;
                },
            });
            const manifestAsset = h.release.assets.find(
                (asset) => asset.name === "manifest.json",
            );
            if (!manifestAsset) throw new Error("missing manifest fixture");
            const bytes = toArrayBuffer(manifestText("1.7.5", overrides));
            manifestAsset.digest = await sha256(bytes);
            manifestAsset.size = bytes.byteLength;
            await expect(h.install()).rejects.toThrow(
                "does not match this plugin",
            );
            expect(h.adapter.text(`${DIRECTORY}/main.js`)).toContain("old main");
        }
    });

    it("rejects a corrupted download before touching installed files", async () => {
        const h = await fixture({
            request: (url, bytes) => {
                if (url.endsWith("/main.js")) {
                    return {
                        status: 200,
                        arrayBuffer: toArrayBuffer("tampered main.js"),
                    };
                }
                for (const name of ASSET_NAMES) {
                    if (url.endsWith(`/${name}`)) {
                        return { status: 200, arrayBuffer: bytes[name] };
                    }
                }
                return undefined;
            },
        });
        const before = h.adapter.snapshot();
        await expect(h.install()).rejects.toThrow(
            "Verification failed for downloaded main.js.",
        );
        expect(h.adapter.snapshot()).toEqual(before);
        expect(h.adapter.extraPaths()).toEqual([]);
    });

    it("rolls back every replaced file when a later rename fails", async () => {
        const h = await fixture();
        h.adapter.failOn = (operation, from, to) =>
            operation === "rename" &&
            from.endsWith(".new") &&
            to === `${DIRECTORY}/manifest.json`;
        const original = h.adapter.snapshot();
        await expect(h.install()).rejects.toThrow(
            "Could not finish replacing manifest.json. Any replaced files were restored.",
        );
        expect(h.adapter.snapshot()).toEqual(original);
        expect(h.adapter.extraPaths()).toEqual([]);
    });

    it("reports files that could not be restored when rollback fails", async () => {
        const h = await fixture();
        h.adapter.failOn = (operation, from, to) => {
            if (operation !== "rename") return false;
            if (from.endsWith(".new") && to === `${DIRECTORY}/manifest.json`) {
                return true;
            }
            return (
                from.endsWith(".old") && to === `${DIRECTORY}/styles.css`
            );
        };
        await expect(h.install()).rejects.toThrow(
            "Could not restore styles.css.",
        );
        expect(h.adapter.text(`${DIRECTORY}/main.js`)).toContain("old main");
        expect(
            [...h.adapter.files.keys()].some((path) => path.endsWith(".old")),
        ).toBe(true);
    });

    it("returns false when installed backups cannot be cleaned up", async () => {
        const h = await fixture();
        h.adapter.failOn = (operation, path) =>
            operation === "remove" && path.endsWith(".old");
        await expect(h.install()).resolves.toBe(false);
        for (const name of ASSET_NAMES) {
            expect(h.adapter.files.get(`${DIRECTORY}/${name}`)).toEqual(
                h.releaseBytes[name],
            );
        }
    });

    it("refuses overlapping installs", async () => {
        const h = await fixture();
        const first = h.install();
        await expect(h.install()).rejects.toThrow(
            "An update is already in progress.",
        );
        await expect(first).resolves.toBe(true);
    });
});
