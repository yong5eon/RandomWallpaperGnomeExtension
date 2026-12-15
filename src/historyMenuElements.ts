import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as HistoryModule from './history.js';
import * as Settings from './settings.js';
import * as Utils from './utils.js';

import {AFTimer as Timer} from './timer.js';
import {Logger} from './logger.js';

// https://gjs.guide/guides/gjs/asynchronous-programming.html#promisify-helper
Gio._promisify(Gio.File.prototype, 'copy_async', 'copy_finish');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

/**
 * Preview widget at the top of the panel menu.
 */
class PreviewWidget extends St.Bin {
    static [GObject.GTypeName] = 'PreviewWidget';

    static {
        GObject.registerClass(this);
    }

    private readonly previewWidth: number;
    private readonly previewHeight: number;

    /**
     * Create a PreviewWidget
     *
     * @param {number} width Width of the loaded preview image.
     */
    constructor(width: number) {
        let aspect;
        if (Main.layoutManager?.primaryMonitor?.height)
            aspect = Main.layoutManager.primaryMonitor.height / Main.layoutManager.primaryMonitor.width;
        else
            aspect = 2 / (1 + Math.sqrt(5)); // inverse of golden ratio: https://en.wikipedia.org/wiki/Golden_ratio

        const height = width * aspect;

        super({
            style_class: 'rwg-preview-image',
            x_expand: true,
            height,
        });

        this.previewWidth = width;
        this.previewHeight = height;
    }

    /**
     * Show the image from the provided path in the widget
     *
     * @param {string} path Path to the image to preview
     */
    preview(path: string | null): void {
        if (!path)
            return;

        try {
            const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_size(path, this.previewWidth, this.previewHeight);
            const height = pixbuf.get_height();
            const width = pixbuf.get_width();

            const image = new St.ImageContent({preferredHeight: height, preferredWidth: width});
            const pixelFormat = pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888;
            image.set_data(
                global?.stage.context.get_backend().get_cogl_context(),
                pixbuf.get_pixels(),
                pixelFormat,
                width,
                height,
                pixbuf.get_rowstride()
            );

            const imageActor = new St.Bin({
                height,
                width,
                y_align: Clutter.ActorAlign.CENTER,
                x_align: Clutter.ActorAlign.CENTER,
            });
            imageActor.set_content(image);

            this.set_child(imageActor);
        } catch (exception) {
            Logger.error(String(exception), this);
        }
    }
}

/**
 * Simple sub-menu separator item because the existing PopupSeparatorMenuItem from does not look right in a sub-menu.
 */
class HistoryElementSubmenuSeparator extends PopupMenu.PopupBaseMenuItem {
    static [GObject.GTypeName] = 'HistoryElementSubmenuSeparator';

    static {
        GObject.registerClass(this);
    }

    /**
     * Create a new sub-menu separator item.
     */
    constructor() {
        super();

        this.sensitive = false;
        this.x_expand = true;

        const line = new St.BoxLayout({
            style_class: 'rwg-submenu-separator',
            height: 1,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this.actor.add_child(line);
    }
}

const nativeBrowserExecutables = new Set([
    'firefox',
    'firefox-esr',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'brave-browser',
    'brave-browser-stable',
]);

const flatpakBrowserCommands = new Map([
    ['org.mozilla.firefox', 'firefox'],
    ['com.google.Chrome', 'chrome'],
    ['org.chromium.Chromium', 'chromium'],
    ['com.brave.Browser', 'brave'],
]);

function getBrowserLaunchCommand(uri: string): string[] {
    const scheme = GLib.uri_parse_scheme(uri)?.toLowerCase();
    if (!scheme)
        throw new Error('Image link does not have a URI scheme.');

    const appInfo = Gio.AppInfo.get_default_for_uri_scheme(scheme);
    if (!appInfo)
        throw new Error(`No default application is registered for ${scheme}.`);

    const appId = appInfo.get_id();
    const commandLine = appInfo.get_commandline();
    if (!appId || !commandLine)
        throw new Error('The default browser launcher cannot be identified.');

    const [parsed, launcherArgs] = GLib.shell_parse_argv(commandLine);
    if (!parsed || !launcherArgs || launcherArgs.length === 0)
        throw new Error('The default browser launcher command is invalid.');

    const executable = GLib.path_get_basename(launcherArgs[0]);
    if (appId === 're.sonny.Junction.desktop') {
        if (executable !== 'flatpak')
            throw new Error('The Junction launcher is not a supported Flatpak launcher.');
        return getFlatpakBrowserLaunchCommand(appId, launcherArgs, uri);
    }

    if (executable === 'flatpak')
        return getFlatpakBrowserLaunchCommand(appId, launcherArgs, uri);

    if (!nativeBrowserExecutables.has(executable))
        throw new Error('The default browser launcher is not supported.');

    const command = [launcherArgs[0]];
    for (const argument of launcherArgs.slice(1)) {
        if (argument === '%u' || argument === '%U')
            continue;

        const unescapedArgument = argument.replaceAll('%%', '%');
        if (unescapedArgument.includes('%'))
            throw new Error('The default browser launcher contains an unsupported field code.');

        command.push(unescapedArgument);
    }

    command.push('--new-window', uri);
    return command;
}

function getFlatpakBrowserLaunchCommand(appId: string, launcherArgs: string[], uri: string): string[] {
    if (launcherArgs[1] !== 'run')
        throw new Error('The default browser does not use a supported Flatpak launcher.');

    const normalizedAppId = appId.endsWith('.desktop') ? appId.slice(0, -'.desktop'.length) : appId;
    const isJunction = appId === 're.sonny.Junction.desktop';
    const expectedCommand = isJunction ? 'junction' : flatpakBrowserCommands.get(normalizedAppId);
    if (!expectedCommand)
        throw new Error('The default Flatpak browser is not supported.');

    const appIdIndex = launcherArgs.indexOf(normalizedAppId, 2);
    if (appIdIndex === -1)
        throw new Error('The default Flatpak launcher application ID does not match.');

    const commandCount = validateFlatpakLauncherOptions(launcherArgs, appIdIndex, expectedCommand);
    if (isJunction && commandCount !== 1)
        throw new Error('The Junction Flatpak command cannot be identified.');

    const forwardedArgs = launcherArgs.slice(appIdIndex + 1);
    if (!isSupportedFlatpakForwardingArgs(forwardedArgs))
        throw new Error('The default Flatpak launcher contains unsupported arguments.');

    if (isJunction)
        return ['xdg-open', `x-junction://${uri}`];

    const command = launcherArgs.slice(0, appIdIndex + 1).filter(argument => argument !== '--file-forwarding');
    command.push('--new-window', uri);
    return command;
}

function validateFlatpakLauncherOptions(launcherArgs: string[], appIdIndex: number, expectedCommand: string): number {
    let fileForwardingCount = 0;
    let commandCount = 0;
    for (let index = 2; index < appIdIndex; index++) {
        const argument = launcherArgs[index];
        if (argument === '--file-forwarding') {
            fileForwardingCount++;
            if (fileForwardingCount > 1)
                throw new Error('The default Flatpak launcher has duplicate file forwarding options.');
            continue;
        }

        const optionName = argument.split('=', 1)[0];
        if (optionName !== '--branch' && optionName !== '--arch' && optionName !== '--command')
            throw new Error('The default Flatpak launcher contains an unsupported option.');

        let optionValue = argument.slice(optionName.length + 1);
        if (argument === optionName) {
            optionValue = launcherArgs[index + 1];
            index++;
        }
        if (!optionValue || optionValue.startsWith('--'))
            throw new Error('The default Flatpak launcher has an invalid option value.');
        if (optionName === '--command') {
            if (optionValue !== expectedCommand)
                throw new Error('The default Flatpak browser command does not match its application.');
            commandCount++;
        }
    }

    return commandCount;
}

function isSupportedFlatpakForwardingArgs(forwardedArgs: string[]): boolean {
    const supportedForwardingArgs = [
        [],
        ['%u'],
        ['%U'],
        ['@@u', '%u', '@@'],
        ['@@u', '%U', '@@'],
    ];

    let hasSupportedForwardingArgs = false;
    for (const expectedArgs of supportedForwardingArgs) {
        if (expectedArgs.length !== forwardedArgs.length)
            continue;

        let matches = true;
        for (let index = 0; index < expectedArgs.length; index++) {
            if (expectedArgs[index] !== forwardedArgs[index]) {
                matches = false;
                break;
            }
        }
        if (matches) {
            hasSupportedForwardingArgs = true;
            break;
        }
    }

    return hasSupportedForwardingArgs;
}

/**
 * Shell menu item holding information related to a HistoryEntry
 */
class HistoryElement extends PopupMenu.PopupSubMenuMenuItem {
    static [GObject.GTypeName] = 'HistoryElement';

    static {
        GObject.registerClass(this);
    }

    private _settings = new Settings.Settings();

    private _prefixLabel;
    private _container;
    private _dateLabel;
    private _timeLabel;
    private _displayedTimestamp: number;

    protected _setAsWallpaperItem;

    historyId: string;
    historyEntry: HistoryModule.HistoryEntry;

    /**
     * Create a new menu element for a HistoryEntry.
     *
     * @param {HistoryModule.HistoryEntry} historyEntry HistoryEntry this menu element serves
     * @param {number} index Place in history
     */
    constructor(historyEntry: HistoryModule.HistoryEntry, index: number) {
        super('', false);

        this.historyEntry = historyEntry;
        this.historyId = this.historyEntry.id; // extend the actor with the historyId

        const timestamp = this.historyEntry.timestamp;
        this._displayedTimestamp = timestamp;
        const date = new Date(timestamp);

        const timeString = date.toLocaleTimeString();
        const dateString = date.toLocaleDateString();

        const prefixText = `${String(index + 1)}.`;
        this._prefixLabel = new St.Label({
            text: prefixText,
            style_class: 'rwg-history-index',
        });

        this.actor.insert_child_above(this._prefixLabel, this.label);
        this.label.destroy();

        this._container = new St.BoxLayout({
            vertical: true,
        });

        this._dateLabel = new St.Label({
            text: dateString,
            style_class: 'rwg-history-date',
        });
        this._container.add_child(this._dateLabel);

        this._timeLabel = new St.Label({
            text: timeString,
            style_class: 'rwg-history-time',
        });
        this._container.add_child(this._timeLabel);

        this.actor.insert_child_above(this._container, this._prefixLabel);

        if (this.historyEntry.source !== null) {
            if (this.historyEntry.source.author !== null &&
                this.historyEntry.source.authorUrl !== null) {
                const authorItem = new PopupMenu.PopupMenuItem(`Image By: ${this.historyEntry.source.author}`);
                authorItem.connect('activate', () => {
                    if (this.historyEntry.source.authorUrl) {
                        Utils.execCheck(['xdg-open', this.historyEntry.source.authorUrl]).catch(error => {
                            Logger.error(error, this);
                        });
                    }
                });

                this.menu.addMenuItem(authorItem);
            }

            if (this.historyEntry.source.source !== null &&
                this.historyEntry.source.sourceUrl !== null) {
                const sourceItem = new PopupMenu.PopupMenuItem(`Image From: ${this.historyEntry.source.source}`);
                sourceItem.connect('activate', () => {
                    if (this.historyEntry.source.sourceUrl) {
                        Utils.execCheck(['xdg-open', this.historyEntry.source.sourceUrl]).catch(error => {
                            Logger.error(error, this);
                        });
                    }
                });

                this.menu.addMenuItem(sourceItem);
            }

            const imageUrlItem = new PopupMenu.PopupMenuItem(_('Open Image in Browser'));
            imageUrlItem.connect('activate', () => {
                if (this.historyEntry.source.imageLinkUrl) {
                    try {
                        const uri = this.historyEntry.source.imageLinkUrl;
                        const scheme = GLib.uri_parse_scheme(uri);
                        if (!scheme)
                            throw new Error('Image link does not have a URI scheme.');

                        const command = scheme.toLowerCase() === 'file' ?
                            ['xdg-open', uri] :
                            getBrowserLaunchCommand(uri);
                        Utils.execCheck(command).catch(error => {
                            Logger.error(error, this);
                        });
                    } catch (error) {
                        Logger.error(error, this);
                    }
                }
            });

            this.menu.addMenuItem(imageUrlItem);
        } else {
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem(_('Unknown Source')));
        }

        const openImageItem = new PopupMenu.PopupMenuItem(_('Open Image'));
        openImageItem.connect('activate', () => {
            Utils.execCheck(['xdg-open', this.historyEntry.path]).catch(error => {
                Logger.error(error, this);
            });
        });
        this.menu.addMenuItem(openImageItem);

        this.menu.addMenuItem(new HistoryElementSubmenuSeparator());

        this._setAsWallpaperItem = new PopupMenu.PopupMenuItem(_('Set As Wallpaper'));
        this._setAsWallpaperItem.connect('activate', () => {
            this.emit('activate', null); // Fixme: not sure what the second parameter should be. null seems to work fine for now.
        });

        this.menu.addMenuItem(this._setAsWallpaperItem);

        const copyToFavoritesLabelText = _('Save for Later');
        const copyToFavorites = new PopupMenu.PopupMenuItem(copyToFavoritesLabelText);
        copyToFavorites.connect('activate', () => {
            this._saveImage().catch(error => {
                Logger.error(error, this);
            });
        });
        // Disable copy option if the file was already saved.
        // @ts-expect-error type not defined correspondingly in gits/gjs
        this.menu.connect('open-state-changed', (_unused, open) => {
            if (open && this._checkAlreadySaved()) {
                copyToFavorites.sensitive = false;
                copyToFavorites.label.set_text(_('Already Saved!'));
            } else {
                copyToFavorites.sensitive = true;
                copyToFavorites.label.set_text(copyToFavoritesLabelText);
            }
        });
        this.menu.addMenuItem(copyToFavorites);

        this.menu.addMenuItem(new HistoryElementSubmenuSeparator());

        // Static URLs can't block images (yet?)
        if (this.historyEntry.adapter?.type !== Utils.SourceType.STATIC_URL) {
            const blockImage = new PopupMenu.PopupMenuItem(_('Add to Blocklist'));
            blockImage.connect('activate', () => {
                this._addToBlocklist();
            });
            this.menu.addMenuItem(blockImage);
        }

        // The private function _needsScrollbar defines whether a scrollbar is added to the sub-menu.
        // It is overwritten here since this forces the sub-menu to expand to its natural height.
        // Otherwise, with long histories, the scrollView is very narrow and scrolling in it isn't really possible.
        // The outer scrollView encapsulating all history entries should be the only scrollable element.
        // Source: https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/c76b18a04282e48f6196ad1f9f1ab6f08c492599/js/ui/popupMenu.js#L1028-1035
        //
        // FIXME: Need to find a proper solution to this problem since this approach might eventually break. Setting "max-height" in CSS
        // on the right element should work as well but didn't work for me for some reason.
        // @ts-expect-error private function overwritten
        this.menu._needsScrollbar = (): boolean => {
            return false;
        };
        // Disable scrolling in inner scrollView.
        // This causes the outer scrollView to be the only scrollable area.
        this.menu.actor.enableMouseScrolling = false;
    }

    updateEntry(entry: HistoryModule.HistoryEntry, index: number): void {
        this._prefixLabel.set_text(`${index + 1}.`);
        if (this._displayedTimestamp !== entry.timestamp) {
            const date = new Date(entry.timestamp);
            this._dateLabel.set_text(date.toLocaleDateString());
            this._timeLabel.set_text(date.toLocaleTimeString());
            this._displayedTimestamp = entry.timestamp;
        }
        this.historyEntry = entry;
    }

    private static readonly DEBOUNCE_DELAY: number = 150;
    private static readonly DEBOUNCE_ERROR_MSG: string = 'debounce';
    private static debounceID: number = -1;
    private static clearLastDebounceTimeout: (() => void) | undefined;
    private static lastDebounceTimeout: GLib.Source | undefined;
    /**
     * Debounce events based on incremented debounceID. I.e. Only the last promise created resolves when the timeout finishes.
     *
     * @returns {Promise<void>} The debounce promise
     */
    debounce(): Promise<void> {
        HistoryElement.debounceID++;
        // Warp ids and ignore issues when more events are queued than the ID period.
        HistoryElement.debounceID %= 65536;

        return new Promise((resolve, reject) => {
            const debounceID = HistoryElement.debounceID;

            HistoryElement.cleanupDebounce();

            // set up timeout
            HistoryElement.lastDebounceTimeout = setTimeout(() => {
                if (debounceID === HistoryElement.debounceID)
                    resolve();
                else
                    reject(new Error(HistoryElement.DEBOUNCE_ERROR_MSG));

                HistoryElement.lastDebounceTimeout = undefined;
                HistoryElement.clearLastDebounceTimeout = undefined;
            }, HistoryElement.DEBOUNCE_DELAY);

            // set up cleanup function
            HistoryElement.clearLastDebounceTimeout = (): void => {
                reject(new Error(HistoryElement.DEBOUNCE_ERROR_MSG));
            };
        });
    }

    /**
     * Remove and cleanup any running debounce timeout.
     */
    public static cleanupDebounce(): void {
        // clear last timeout if it exists
        if (HistoryElement.lastDebounceTimeout)
            clearTimeout(HistoryElement.lastDebounceTimeout);

        // call cleanup function of latest timeout
        if (HistoryElement.clearLastDebounceTimeout)
            HistoryElement.clearLastDebounceTimeout();

        HistoryElement.lastDebounceTimeout = undefined;
        HistoryElement.clearLastDebounceTimeout = undefined;
    }

    /**
     * Set callbacks to be called on the enter, leave, and select events.
     *
     * @param {(HistoryElement) => void} onEnter Function to call on menu element key-focus-in
     * @param {(HistoryElement) => void} onLeave Function to call on menu element key-focus-out
     * @param {(HistoryElement) => void} onSelect Function to call on menu element enter-event
     */
    public setCallbacks(
        onEnter: (_entry: HistoryModule.HistoryEntry) => void,
        onLeave: (_entry: HistoryModule.HistoryEntry) => void,
        onSelect: (_entry: HistoryModule.HistoryEntry) => void
    ): void {
        const debounceCatch = (err: Error): void => {
            if (err.message !== HistoryElement.DEBOUNCE_ERROR_MSG)
                Logger.error(err, this);
        };

        const connect_events = (element: Clutter.Actor): void => {
            element.connect('key-focus-in', () => void this.debounce().then(() => onEnter(this.historyEntry)).catch(debounceCatch));
            element.connect('key-focus-out', () => void this.debounce().then(() => onLeave(this.historyEntry)).catch(debounceCatch));
            element.connect('enter-event', () => void this.debounce().then(() => onEnter(this.historyEntry)).catch(debounceCatch));
            element.connect('leave-event', () => void this.debounce().then(() => onLeave(this.historyEntry)).catch(debounceCatch));
        };

        connect_events(this.actor);

        // the sub menu container only reacts to mouse events. Thus, we hook up the events to all menuItems.
        for (const menuItem of this.menu.box.get_children())
            connect_events(menuItem);

        // Add events to the sub-menu container to handle non-sensitive children correctly
        connect_events(this.menu.actor);
        // Also execute the leave callback when sub-menu is closed.
        // Note that this is a workaround for the enter event being triggered as the last event for some reason.
        // @ts-expect-error type not defined correspondingly in gits/gjs
        this.menu.connect('open-state-changed', (_unused, open) => void this.debounce().then(() => {
            if (!open)
                onLeave(this.historyEntry);
        }).catch(debounceCatch));

        this.connect('activate', () => {
            HistoryElement.cleanupDebounce();
            onSelect(this.historyEntry);
        });
    }

    /**
     * Add an image to the blocking list.
     *
     * Uses the filename for distinction.
     */
    private _addToBlocklist(): void {
        if (!this.historyEntry.adapter?.id || this.historyEntry.adapter.id === '-1' || !this.historyEntry.name) {
            Logger.error('Image entry is missing information', this);
            return;
        }

        const path = `${Settings.RWG_SETTINGS_SCHEMA_PATH}/sources/general/${this.historyEntry.adapter.id}/`;
        const generalSettings = new Settings.Settings(Settings.RWG_SETTINGS_SCHEMA_SOURCES_GENERAL, path);
        const blockedFilenames = generalSettings.getStrv('blocked-images');

        if (blockedFilenames.includes(this.historyEntry.name))
            return;

        blockedFilenames.push(this.historyEntry.name);
        generalSettings.setStrv('blocked-images', blockedFilenames);
    }

    /**
     * Save the image to the favorites folder.
     */
    private async _saveImage(): Promise<void> {
        if (!this.historyEntry.path || !this.historyEntry.name)
            throw new Error('Image entry is missing information');

        const sourceFile = Gio.File.new_for_path(this.historyEntry.path);
        const targetFolder = Gio.File.new_for_path(this._settings.getString('favorites-folder'));
        const targetFile = targetFolder.get_child(this.historyEntry.name);
        const targetInfoFile = targetFolder.get_child(`${this.historyEntry.name}.json`);

        try {
            if (!targetFolder.make_directory_with_parents(null))
                throw new Error('Could not create directories.');
        } catch (error) {
            if (error instanceof GLib.Error && error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.EXISTS)) // noop
                Logger.debug('Folder already exists.', this);
            else // escalate
                throw error;
        }

        if (!await sourceFile.copy_async(targetFile, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null))
            throw new Error('Failed copying image.');

        // https://gjs.guide/guides/gio/file-operations.html#writing-file-contents
        const [success, message]: [boolean, string | null] = targetInfoFile.replace_contents(
            new TextEncoder().encode(JSON.stringify(this.historyEntry.source, null, '\t')),
            null,
            false,
            Gio.FileCreateFlags.NONE,
            null);

        if (!success)
            throw new Error(`Failed writing file contents: ${message}`);
    }

    /**
     * Checks if the file of this history entry was already saved.
     *
     * @returns {boolean} Whether the target file exists already.
     */
    private _checkAlreadySaved(): boolean {
        if (!this.historyEntry || !this.historyEntry.name)
            return false;

        const targetFolder = Gio.File.new_for_path(this._settings.getString('favorites-folder'));
        const targetFile = targetFolder.get_child(this.historyEntry.name);

        return targetFile.query_exists(null);
    }
}

/**
 * Element for the "New Wallpaper" button and the remaining time for the auto fetch
 * feature.
 * The remaining time will only be displayed if the af-feature is activated.
 */
class NewWallpaperElement extends PopupMenu.PopupBaseMenuItem {
    static [GObject.GTypeName] = 'NewWallpaperElement';

    static {
        GObject.registerClass(this);
    }

    private _timer = Timer.getTimer();
    private _remainingLabel;

    /**
     * Create a button for fetching new wallpaper
     */
    constructor() {
        super(undefined);

        const container = new St.BoxLayout({
            vertical: true,
        });

        const newWPLabel = new St.Label({
            text: _('New Wallpaper'),
            style_class: 'rwg-new-label',
        });
        container.add_child(newWPLabel);

        this._remainingLabel = new St.Label();
        container.add_child(this._remainingLabel);

        this.actor.add_child(container);
    }

    /**
     * Checks the AF-setting and shows/hides the remaining minutes section.
     */
    show(): void {
        if (this._timer.isEnabled()) {
            const remainingMinutes = this._timer.remainingMinutes();
            const minutes = remainingMinutes % 60;
            const hours = Math.floor(remainingMinutes / 60);

            const hoursText = ngettext('%d hour', '%d hours', hours).format(hours);
            const minText = ngettext('%d minute', '%d minutes', minutes).format(minutes);

            if (hours >= 1)
                this._remainingLabel.text = `... ${hoursText} ${_('and')} ${minText} ${_('remaining')}.`;
            else
                this._remainingLabel.text = `... ${minText} ${_('remaining')}.`;


            this._remainingLabel.show();
        } else {
            this._remainingLabel.hide();
        }
    }
}

/**
 * The status element in the Gnome Shell top panel bar.
 */
class StatusElement {
    icon;

    /**
     * Create a new menu status element.
     */
    constructor() {
        this.icon = new St.Icon({
            icon_name: 'preferences-desktop-wallpaper-symbolic',
            style_class: 'system-status-icon',
        });
    }

    /**
     * Pulsate the icon opacity as a loading animation.
     */
    startLoading(): void {
        // FIXME: Don't know where this is defined
        // @ts-expect-error Don't know where this is defined
        this.icon.ease({
            opacity: 20,
            duration: 1337,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            autoReverse: true,
            repeatCount: -1,
        });
    }

    /**
     * Stop pulsating the icon opacity.
     */
    stopLoading(): void {
        this.icon.remove_all_transitions();
        this.icon.opacity = 255;
    }
}

/**
 * The history section holding multiple history elements.
 */
class HistorySection extends PopupMenu.PopupMenuSection {
    private _entries = new Map<string, HistoryElement>();
    private _updateSource: number | null = null;
    private _onEnter: (_entry: HistoryModule.HistoryEntry) => void = () => {};
    private _onLeave: (_entry: HistoryModule.HistoryEntry) => void = () => {};
    private _onSelect: (_entry: HistoryModule.HistoryEntry) => void = () => {};
    /**
     * Create a new history section.
     */
    constructor() {
        super();

        // TODO: remove the error suppression by reworking the menu
        // @ts-expect-error the actor is readonly but to fix this the panel menu needs to be reworked
        this.actor = new St.ScrollView({
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });

        this.actor.add_child(this.box);
    }

    /**
     * 기존 항목을 재사용하고 큰 목록은 여러 메인 루프 차례에 나눠 반영한다.
     *
     * @param {HistoryModule.HistoryEntry[]} history History list to rebuild from.
     * @param {(HistoryElement) => void} onEnter Function to call on menu element key-focus-in
     * @param {(HistoryElement) => void} onLeave Function to call on menu element key-focus-out
     * @param {(HistoryElement) => void} onSelect Function to call on menu element enter-event
     */
    updateList(
        history: HistoryModule.HistoryEntry[],
        onEnter: (_actor: HistoryModule.HistoryEntry) => void,
        onLeave: (_actor: HistoryModule.HistoryEntry) => void,
        onSelect: (_actor: HistoryModule.HistoryEntry) => void
    ): void {
        this.cancelUpdate();
        HistoryElement.cleanupDebounce();
        this._onEnter = onEnter;
        this._onLeave = onLeave;
        this._onSelect = onSelect;
        const wanted = new Set(history.map(entry => entry.id));
        for (const [id, item] of this._entries) {
            if (!wanted.has(id)) {
                item.destroy();
                this._entries.delete(id);
            }
        }
        if (this._entries.size === 0)
            this.removeAll();

        const started = GLib.get_monotonic_time();
        let index = 0;
        let created = 0;
        let workMs = 0;
        let maxBatchMs = 0;
        // 초기 이력이 많아도 한 프레임에 모든 메뉴를 생성하지 않는다.
        this._updateSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const batchStarted = GLib.get_monotonic_time();
            try {
                let processed = 0;
                while (index < history.length && processed < 4) {
                    const entry = history[index];
                    let item = this._entries.get(entry.id);
                    if (!item) {
                        item = new HistoryElement(entry, index);
                        item.setCallbacks(
                            value => this._onEnter(value),
                            value => this._onLeave(value),
                            value => this._onSelect(value)
                        );
                        this._entries.set(entry.id, item);
                        this.addMenuItem(item, index);
                        created++;
                    } else {
                        item.updateEntry(entry, index);
                        this.moveMenuItem(item, index);
                    }
                    index++;
                    processed++;
                    if (GLib.get_monotonic_time() - batchStarted >= 4000)
                        break;
                }
            } catch (error) {
                this._updateSource = null;
                Logger.error(error, this);
                return GLib.SOURCE_REMOVE;
            }
            const batchMs = (GLib.get_monotonic_time() - batchStarted) / 1000;
            workMs += batchMs;
            maxBatchMs = Math.max(maxBatchMs, batchMs);
            if (index < history.length)
                return GLib.SOURCE_CONTINUE;

            this._updateSource = null;
            Logger.info(`Timing history menu (${history.length} entries, ${created} created): ${workMs} ms work, ${maxBatchMs} ms max batch, ${(GLib.get_monotonic_time() - started) / 1000} ms elapsed`, this);
            return GLib.SOURCE_REMOVE;
        });
    }

    cancelUpdate(): void {
        if (this._updateSource !== null) {
            GLib.source_remove(this._updateSource);
            this._updateSource = null;
        }
    }

    /**
     * Clear and remove all history elements.
     */
    clear(): void {
        // ensure UI debounce timeouts are cleaned up
        HistoryElement.cleanupDebounce();
        this.cancelUpdate();
        this._entries.clear();
        this.removeAll();

        const noHistory = new PopupMenu.PopupMenuItem(_('No Wallpaper History'));
        noHistory.sensitive = false;
        this.addMenuItem(noHistory);
    }
}

export {
    StatusElement,
    NewWallpaperElement,
    HistorySection,
    HistoryElement,
    PreviewWidget
};
