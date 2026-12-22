import { workerBridge } from "bridge";
import { services } from "services/services";
import { errorMessage as describeError } from "utils/error";

import type ZotFlow from "main";
import type { SettingDefinitionItem } from "obsidian";
import type { SettingKey } from "settings/types";

interface WebDavDraft {
    url: string;
    user: string;
    password: string;
}

/** Declarative WebDAV settings with verify-before-save credentials. */
export class WebDavSection {
    private draft: WebDavDraft;
    private draftEdited = false;
    private verifying = false;

    constructor(
        private readonly plugin: ZotFlow,
        private readonly requestUpdate: () => void,
    ) {
        this.draft = this.createDraft();
    }

    getDefinitions(): SettingDefinitionItem<SettingKey>[] {
        const visible = () => this.plugin.settings.useWebDav;
        return [
            {
                type: "group",
                heading: "WebDAV Configuration",
                items: [
                    {
                        name: "Enable WebDAV Sync",
                        desc: "Sync attachment files via a WebDAV server instead of Zotero Storage.",
                        render: (setting) => {
                            setting.addToggle((toggle) =>
                                toggle
                                    .setValue(this.plugin.settings.useWebDav)
                                    .onChange(async (value) => {
                                        this.plugin.settings.useWebDav = value;
                                        if (!value) {
                                            this.plugin.settings.webDavUrl = "";
                                            this.plugin.settings.webDavUser =
                                                "";
                                            this.plugin.settings.webdavpassword =
                                                "";
                                            this.reset();
                                        }
                                        await this.plugin.saveSettings();
                                        this.requestUpdate();
                                    }),
                            );
                        },
                    },
                    {
                        name: "Server URL",
                        desc: "e.g., https://webdav.service.com/zotero/",
                        visible,
                        render: (setting) => {
                            setting.addText((text) => {
                                text.setPlaceholder("https://...")
                                    .setValue(this.draft.url)
                                    .setDisabled(this.isVerified());
                                text.inputEl.addEventListener("input", () => {
                                    this.draft.url = text.inputEl.value.trim();
                                    this.draftEdited = true;
                                });
                                text.inputEl.setCssStyles({ width: "100%" });
                            });
                        },
                    },
                    {
                        name: "Username",
                        visible,
                        render: (setting) => {
                            setting.addText((text) => {
                                text.setPlaceholder("username")
                                    .setValue(this.draft.user)
                                    .setDisabled(this.isVerified());
                                text.inputEl.addEventListener("input", () => {
                                    this.draft.user = text.inputEl.value.trim();
                                    this.draftEdited = true;
                                });
                            });
                        },
                    },
                    {
                        name: "Password",
                        visible,
                        render: (setting) => {
                            setting.addText((text) => {
                                text.setPlaceholder("password")
                                    .setValue(this.draft.password)
                                    .setDisabled(this.isVerified());
                                text.inputEl.addEventListener("input", () => {
                                    this.draft.password = text.inputEl.value;
                                    this.draftEdited = true;
                                });
                                text.inputEl.type = "password";
                            });

                            setting.addButton((button) => {
                                if (this.isVerified()) {
                                    button
                                        .setButtonText("Disconnect")
                                        .setIcon("unlink")
                                        .setDestructive()
                                        .onClick(async () => {
                                            this.plugin.settings.webDavUrl = "";
                                            this.plugin.settings.webDavUser =
                                                "";
                                            this.plugin.settings.webdavpassword =
                                                "";
                                            await this.plugin.saveSettings();
                                            this.reset();
                                            services.notificationService.notify(
                                                "info",
                                                "WebDAV disconnected.",
                                            );
                                            this.requestUpdate();
                                        });
                                    return;
                                }

                                button
                                    .setButtonText("Verify & Connect")
                                    .setDisabled(this.verifying)
                                    .setCta()
                                    .onClick(async () => {
                                        await this.verifyAndConnect(button);
                                    });
                            });
                        },
                    },
                ],
            },
        ];
    }

    refreshFromSettings(): void {
        // Vault sync can reload settings while the mobile keyboard is open.
        if (!this.draftEdited || this.isVerified()) this.reset();
    }

    private reset(): void {
        this.draft = this.createDraft();
        this.draftEdited = false;
    }

    private createDraft(): WebDavDraft {
        return {
            url: this.plugin.settings.webDavUrl ?? "",
            user: this.plugin.settings.webDavUser ?? "",
            password: this.plugin.settings.webdavpassword ?? "",
        };
    }

    private isVerified(): boolean {
        const { webDavUrl, webDavUser, webdavpassword } = this.plugin.settings;
        return !!(webDavUrl && webDavUser && webdavpassword);
    }

    private async verifyAndConnect(button: {
        setButtonText(text: string): unknown;
        setDisabled(disabled: boolean): unknown;
    }): Promise<void> {
        if (this.verifying) return;
        const draft = this.draft;
        const { url, user, password } = draft;
        if (!url || !user || !password) {
            services.notificationService.notify(
                "warning",
                "Please fill in all fields.",
            );
            return;
        }

        this.verifying = true;
        button.setButtonText("Verifying...");
        button.setDisabled(true);

        try {
            await workerBridge.webdav.verify(url, user, password);
            if (
                draft !== this.draft ||
                url !== draft.url ||
                user !== draft.user ||
                password !== draft.password ||
                !this.plugin.settings.useWebDav
            ) {
                return;
            }
            this.plugin.settings.webDavUrl = url;
            this.plugin.settings.webDavUser = user;
            this.plugin.settings.webdavpassword = password;
            await this.plugin.saveSettings();
            this.reset();
            services.notificationService.notify("success", "WebDAV Connected!");
        } catch (error) {
            services.logService.error(
                "WebDAV verification failed",
                "Settings",
                error,
            );
            services.notificationService.notify(
                "error",
                `Connection failed: ${describeError(error)}`,
            );
        } finally {
            this.verifying = false;
            this.requestUpdate();
        }
    }
}
