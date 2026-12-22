const REPOSITORY = "Zhangkuns/ZotFeishuflow";
const FILES = ["main.js", "styles.css", "manifest.json"] as const;
const STABLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const LIMITS = {
    "main.js": 24 << 20,
    "styles.css": 1 << 20,
    "manifest.json": 32 << 10,
};

type AssetName = (typeof FILES)[number];
export type UpdateAsset = {
    name: AssetName;
    digest: string;
    size: number;
    url: string;
};
export type UpdateRelease = { version: string; assets: UpdateAsset[] };
type Adapter = Pick<
    import("obsidian").DataAdapter,
    "exists" | "readBinary" | "writeBinary" | "rename" | "remove"
>;
type Request = (
    url: string,
) => Promise<{ status: number; arrayBuffer: ArrayBuffer }>;

export class PluginUpdateError extends Error {}

function versionParts(version: string): number[] {
    if (!STABLE_VERSION.test(version)) {
        throw new PluginUpdateError("Invalid stable release version.");
    }
    return version.split(".").map(Number);
}

function compareVersions(left: string, right: string): number {
    const a = versionParts(left);
    const b = versionParts(right);
    for (let index = 0; index < 3; index += 1) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) return difference;
    }
    return 0;
}

async function digest(bytes: ArrayBuffer): Promise<string> {
    if (!crypto?.subtle) {
        throw new PluginUpdateError(
            "File verification is unavailable in this Obsidian session.",
        );
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseObject(
    bytes: ArrayBuffer,
    label: string,
): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
        if (isRecord(value)) return value;
    } catch {
        // Report the failed step without exposing the remote response body.
    }
    throw new PluginUpdateError(`${label} contains invalid JSON.`);
}

export class PluginUpdater {
    private applying = false;

    constructor(
        private readonly request: Request,
        private readonly adapter: Adapter,
        private readonly directory: string,
    ) {}

    async check(currentVersion: string): Promise<UpdateRelease | undefined> {
        const bytes = await this.download(
            `https://api.github.com/repos/${REPOSITORY}/releases/latest`,
            "release metadata",
        );
        const release = parseObject(bytes, "Release metadata");
        if (
            typeof release.tag_name !== "string" ||
            release.draft !== false ||
            release.prerelease !== false
        ) {
            throw new PluginUpdateError(
                "GitHub did not return a published stable release.",
            );
        }
        const version = release.tag_name;
        if (compareVersions(version, currentVersion) <= 0) return undefined;
        const assets: unknown[] = Array.isArray(release.assets)
            ? release.assets
            : [];
        return {
            version,
            assets: FILES.map((name) => {
                const matches = assets.filter(
                    (asset): asset is Record<string, unknown> =>
                        isRecord(asset) && asset.name === name,
                );
                const url = `https://github.com/${REPOSITORY}/releases/download/${version}/${name}`;
                const asset = matches.length === 1 ? matches[0] : undefined;
                if (
                    !asset ||
                    asset.browser_download_url !== url ||
                    typeof asset.digest !== "string" ||
                    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
                    typeof asset.size !== "number" ||
                    !Number.isSafeInteger(asset.size) ||
                    asset.size <= 0 ||
                    asset.size > LIMITS[name]
                ) {
                    throw new PluginUpdateError(
                        `Release ${version} has no valid metadata for ${name}.`,
                    );
                }
                return {
                    name,
                    url,
                    digest: asset.digest.slice(7),
                    size: asset.size,
                };
            }),
        };
    }

    async install(
        release: UpdateRelease,
        currentVersion: string,
        isCompatible: (version: string) => boolean,
    ): Promise<boolean> {
        if (this.applying) {
            throw new PluginUpdateError("An update is already in progress.");
        }
        this.applying = true;
        try {
            return await this.replaceFiles(
                release,
                currentVersion,
                isCompatible,
            );
        } finally {
            this.applying = false;
        }
    }

    private async replaceFiles(
        release: UpdateRelease,
        currentVersion: string,
        isCompatible: (version: string) => boolean,
    ): Promise<boolean> {
        const suffix = `.zff-update-${crypto.randomUUID()}`;
        const entries = release.assets.map((asset) => {
            const path = `${this.directory}/${asset.name}`;
            return {
                ...asset,
                path,
                stage: `${path}${suffix}.new`,
                backup: `${path}${suffix}.old`,
                moved: false,
                installed: false,
            };
        });
        let step = "reading the installed manifest";
        try {
            const local = parseObject(
                await this.adapter.readBinary(`${this.directory}/manifest.json`),
                "Installed manifest",
            );
            if (local.id !== "zotfeishuflow" || local.version !== currentVersion) {
                throw new PluginUpdateError(
                    "The installed plugin changed. Restart Obsidian and check again.",
                );
            }
            // Validate the manifest first. Replace it last so it advertises the new version only after the other files are present.
            for (const entry of [...entries].reverse()) {
                step = `staging ${entry.name}`;
                const bytes = await this.download(entry.url, entry.name);
                if (
                    bytes.byteLength !== entry.size ||
                    (await digest(bytes)) !== entry.digest
                ) {
                    throw new PluginUpdateError(
                        `Verification failed for downloaded ${entry.name}.`,
                    );
                }
                if (entry.name === "manifest.json") {
                    const next = parseObject(bytes, "Release manifest");
                    if (
                        next.id !== "zotfeishuflow" ||
                        next.version !== release.version ||
                        next.isDesktopOnly !== false ||
                        typeof next.minAppVersion !== "string" ||
                        !STABLE_VERSION.test(next.minAppVersion)
                    ) {
                        throw new PluginUpdateError(
                            "The release manifest does not match this plugin or release.",
                        );
                    }
                    if (!isCompatible(next.minAppVersion)) {
                        throw new PluginUpdateError(
                            `This release requires Obsidian ${next.minAppVersion} or newer.`,
                        );
                    }
                }
                await this.adapter.writeBinary(entry.stage, bytes);
                if (
                    (await digest(await this.adapter.readBinary(entry.stage))) !==
                    entry.digest
                ) {
                    throw new PluginUpdateError(
                        `Verification failed for staged ${entry.name}.`,
                    );
                }
            }
            for (const entry of entries) {
                step = `replacing ${entry.name}`;
                if (await this.adapter.exists(entry.path)) {
                    await this.adapter.rename(entry.path, entry.backup);
                    entry.moved = true;
                }
                await this.adapter.rename(entry.stage, entry.path);
                entry.installed = true;
                if (
                    (await digest(await this.adapter.readBinary(entry.path))) !==
                    entry.digest
                ) {
                    throw new PluginUpdateError(
                        `Verification failed for installed ${entry.name}.`,
                    );
                }
            }
        } catch (error) {
            const rollbackFailures: string[] = [];
            for (const entry of [...entries].reverse()) {
                try {
                    if (entry.installed) await this.adapter.remove(entry.path);
                    if (entry.moved) {
                        await this.adapter.rename(entry.backup, entry.path);
                    }
                } catch {
                    rollbackFailures.push(entry.name);
                }
            }
            await this.clean(entries.map((entry) => entry.stage));
            if (rollbackFailures.length) {
                throw new PluginUpdateError(
                    `Update failed while ${step}. Could not restore ${rollbackFailures.join(", ")}. Keep Obsidian open. Backup filenames contain ${suffix}.old.`,
                );
            }
            if (error instanceof PluginUpdateError) throw error;
            throw new PluginUpdateError(
                `Could not finish ${step}. Any replaced files were restored.`,
            );
        }
        return this.clean(entries.map((entry) => entry.backup));
    }

    private async clean(paths: string[]): Promise<boolean> {
        let cleaned = true;
        for (const path of paths) {
            try {
                if (await this.adapter.exists(path)) {
                    await this.adapter.remove(path);
                }
            } catch {
                cleaned = false;
            }
        }
        return cleaned;
    }

    private async download(url: string, name: string): Promise<ArrayBuffer> {
        let response: Awaited<ReturnType<Request>>;
        try {
            response = await this.request(url);
        } catch {
            throw new PluginUpdateError(
                `Could not download ${name}. Check Obsidian's connection to GitHub.`,
            );
        }
        if (response.status !== 200) {
            throw new PluginUpdateError(
                `Could not download ${name} (HTTP ${response.status}).`,
            );
        }
        return response.arrayBuffer;
    }
}
