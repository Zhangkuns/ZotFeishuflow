import { TFile } from "obsidian";
import type { Vault } from "obsidian";

export interface VaultBinding {
    libraryID: number;
    attachmentKey: string;
    sha256: string;
}

export function isManagedSnapshot(path: string): boolean {
    return path.startsWith("Zotero/") && /\.html$/i.test(path);
}

export function parseVaultBinding(text: string): VaultBinding | undefined {
    try {
        const value = JSON.parse(text) as Partial<VaultBinding> | null;
        if (
            !value ||
            typeof value.libraryID !== "number" ||
            !Number.isSafeInteger(value.libraryID) ||
            value.libraryID <= 0 ||
            typeof value.attachmentKey !== "string" ||
            !/^[A-Z0-9]{8}$/.test(value.attachmentKey) ||
            typeof value.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(value.sha256)
        )
            return;
        return {
            libraryID: value.libraryID,
            attachmentKey: value.attachmentKey,
            sha256: value.sha256,
        };
    } catch {
        return;
    }
}

export async function readVaultBinding(vault: Vault, path: string) {
    if (!isManagedSnapshot(path)) return;
    const file = vault.getAbstractFileByPath(`${path}.zotfeishuflow.json`);
    if (file instanceof TFile) return parseVaultBinding(await vault.read(file));
    return undefined;
}

export async function readBoundSnapshot(
    vault: Vault,
    path: string,
    binding: VaultBinding,
) {
    const file = vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error("Vault snapshot is missing");
    const buffer = await vault.readBinary(file);
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
    if (sha256 !== binding.sha256)
        throw new Error("Vault snapshot differs from its Zotero binding");
    return buffer;
}
