import { App, PluginSettingTab } from "obsidian";

import { CacheSection } from "settings/sections/cache-section";
import { CitationSection } from "settings/sections/citation-section";
import { CslSection } from "settings/sections/csl-section";
import { GeneralSection } from "settings/sections/general-section";
import { SyncSection } from "settings/sections/sync-section";
import { UpdateSection } from "settings/sections/update-section";
import { WebDavSection } from "settings/sections/webdav-section";
import { DEFAULT_SETTINGS } from "settings/types";

import type ZotFlow from "main";
import type { SettingDefinitionItem } from "obsidian";
import type { SettingKey } from "settings/types";

/** Obsidian 1.13 declarative settings tab. */
export class ZotFlowSettingTab extends PluginSettingTab {
    plugin: ZotFlow;

    private readonly syncSection: SyncSection;
    private readonly webDavSection: WebDavSection;
    private readonly updateSection: UpdateSection;
    private readonly cacheSection: CacheSection;

    constructor(app: App, plugin: ZotFlow) {
        super(app, plugin);
        this.plugin = plugin;
        this.icon = "zotero-icon";

        const requestUpdate = () => this.update();
        this.syncSection = new SyncSection(plugin, requestUpdate);
        this.webDavSection = new WebDavSection(plugin, requestUpdate);
        this.updateSection = new UpdateSection(plugin);
        this.cacheSection = new CacheSection(plugin, requestUpdate);
    }

    getSettingDefinitions(): SettingDefinitionItem<SettingKey>[] {
        return [
            {
                type: "page",
                name: "General",
                items: [
                    ...new GeneralSection(this.plugin).getDefinitions(),
                    this.updateSection.getDefinition(),
                ],
            },
            {
                type: "page",
                name: "Sync",
                items: this.syncSection.getDefinitions(),
            },
            {
                type: "page",
                name: "WebDAV",
                items: this.webDavSection.getDefinitions(),
            },
            {
                type: "page",
                name: "Cache",
                items: this.cacheSection.getDefinitions(),
            },
            {
                type: "page",
                name: "Citation",
                items: new CitationSection(this.plugin).getDefinitions(),
            },
            {
                type: "page",
                name: "CSL Render",
                items: new CslSection(this.plugin).getDefinitions(),
            },
        ];
    }

    getControlValue(key: string): unknown {
        if (!this.isSettingKey(key)) return undefined;
        return this.plugin.settings[key];
    }

    async setControlValue(key: string, value: unknown): Promise<void> {
        if (!this.isSettingKey(key)) {
            throw new Error(`Unknown ZotFlow setting: ${key}`);
        }

        Reflect.set(this.plugin.settings, key, value);
        await this.plugin.saveSettings();
    }

    refreshFromSettings(): void {
        this.syncSection.reset();
        this.webDavSection.refreshFromSettings();
        this.cacheSection.reset();
        this.update();
    }

    checkForUpdates(): Promise<void> {
        return this.updateSection.check();
    }

    private isSettingKey(key: string): key is SettingKey {
        return Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key);
    }
}
