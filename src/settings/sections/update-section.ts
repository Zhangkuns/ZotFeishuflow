import {
    Modal,
    Notice,
    normalizePath,
    requestUrl,
    requireApiVersion,
} from "obsidian";

import {
    PluginUpdateError,
    PluginUpdater,
} from "services/plugin-update";

import type ZotFlow from "main";
import type { SettingDefinitionItem } from "obsidian";
import type { SettingKey } from "settings/types";

/** Manual GitHub Release updater for independently distributed builds. */
export class UpdateSection {
    private busy = false;
    private installed = false;

    constructor(private readonly plugin: ZotFlow) {}

    getDefinition(): SettingDefinitionItem<SettingKey> {
        return {
            name: "Plugin updates",
            desc: `Running version ${this.plugin.manifest.version}. Check and download updates from Zhangkuns/ZotFeishuflow on GitHub.`,
            render: (setting) => {
                setting.addButton((button) =>
                    button
                        .setButtonText("Check for updates")
                        .onClick(() => this.check()),
                );
            },
        };
    }

    private async check(): Promise<void> {
        if (this.busy) return;
        if (this.installed) {
            new Notice("Restart Obsidian to load the installed update.");
            return;
        }
        this.busy = true;
        try {
            const { app, manifest } = this.plugin;
            const updater = new PluginUpdater(
                (url) => requestUrl({ url, throw: false }),
                app.vault.adapter,
                normalizePath(
                    manifest.dir ??
                        `${app.vault.configDir}/plugins/zotfeishuflow`,
                ),
            );
            const release = await updater.check(manifest.version);
            if (!release) {
                new Notice("ZotFeishuflow is up to date.");
                return;
            }
            const confirmed = await new Promise<boolean>((resolve) => {
                const modal = new Modal(app);
                modal.setTitle(`Update ZotFeishuflow to ${release.version}`);
                modal.contentEl.createEl("p", {
                    text: "Download and verify the release files from GitHub. Restart Obsidian after installation.",
                });
                modal.contentEl
                    .createEl("button", { text: "Install update", cls: "mod-cta" })
                    .addEventListener(
                        "click",
                        () => {
                            resolve(true);
                            modal.close();
                        },
                        { once: true },
                    );
                modal.onClose = () => resolve(false);
                modal.open();
            });
            if (!confirmed) return;
            new Notice("Downloading and verifying the ZotFeishuflow update…");
            const cleaned = await updater.install(
                release,
                manifest.version,
                requireApiVersion,
            );
            this.installed = true;
            new Notice(
                cleaned
                    ? `ZotFeishuflow ${release.version} installed. Restart Obsidian to load it.`
                    : `ZotFeishuflow ${release.version} installed. Restart Obsidian to load it. Some backup files could not be removed.`,
                12000,
            );
        } catch (error) {
            new Notice(
                error instanceof PluginUpdateError
                    ? error.message
                    : "Could not check or install the ZotFeishuflow update.",
                12000,
            );
        } finally {
            this.busy = false;
        }
    }
}
