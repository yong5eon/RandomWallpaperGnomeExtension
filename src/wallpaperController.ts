import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as HistoryModule from './history.js';
import * as SettingsModule from './settings.js';
import * as Utils from './utils.js';
import * as Settings from './settings.js';

import {AFTimer as Timer} from './timer.js';
import {Logger} from './logger.js';
import {Mode, WallpaperApplyError} from './manager/wallpaperManager.js';
import {Notification} from './notifications.js';

// SourceAdapter
import {BaseAdapter} from './adapter/baseAdapter.js';
import {GenericJsonAdapter} from './adapter/genericJson.js';
import {LocalFolderAdapter} from './adapter/localFolder.js';
import {RedditAdapter} from './adapter/reddit.js';
import {UnsplashAdapter} from './adapter/unsplash.js';
import {UrlSourceAdapter} from './adapter/urlSource.js';
import {WallhavenAdapter, WallhavenSearchError} from './adapter/wallhaven.js';
import {WallhavenState} from './wallhavenState.js';

// https://gjs.guide/guides/gjs/asynchronous-programming.html#promisify-helper
Gio._promisify(Gio.File.prototype, 'move_async', 'move_finish');

interface RandomAdapterResult {
    adapter: BaseAdapter,
    id: string,
    type: number,
    imageCount: number
}

/**
 * The main wallpaper handler.
 */
class WallpaperController {
    private static _activeFetch: Promise<void> | null = null;
    private static _pendingHistoryClear: WallpaperController | null = null;
    wallpaperLocation: string;

    private _backendConnection = new SettingsModule.Settings(SettingsModule.RWG_SETTINGS_SCHEMA_BACKEND_CONNECTION);
    private _settings = new SettingsModule.Settings();
    private _timer = Timer.getTimer();
    private _historyController: HistoryModule.HistoryController;
    private _wallhavenState: WallhavenState;
    private _fetching = false;
    private _disposed = false;
    private _timingMonitor: number | null = null;
    private _wallpaperManager = Utils.getWallpaperManager();
    private _autoFetch = {active: false, duration: 30};
    private _previewId: string | undefined;
    /** functions will be called upon loading a new wallpaper */
    private _startLoadingHooks: (() => void)[] = [];
    /** functions will be called when loading a new wallpaper stopped. */
    private _stopLoadingHooks: (() => void)[] = [];
    private _observedValues: number[] = [];
    private _observedBackgroundValues: number[] = [];

    private savedBackgroundURI: string | null = null;

    /**
     * Create a new controller.
     *
     * Should only exists once to avoid weird shenanigans because the extension background
     * and preferences page existing in two different contexts.
     */
    constructor() {
        let xdg_cache_home = GLib.getenv('XDG_CACHE_HOME');
        if (!xdg_cache_home) {
            const home = GLib.getenv('HOME');

            if (home)
                xdg_cache_home = `${home}/.cache`;
            else
                xdg_cache_home = '/tmp';
        }

        const extensionObject = Extension.lookupByURL(import.meta.url);
        if (!extensionObject) {
            Logger.error('Own extension object not found!', this);
            throw new Error('Own extension object not found!');
        }

        this.wallpaperLocation = `${xdg_cache_home}/${extensionObject.metadata['uuid']}/wallpapers/`;
        const mode = 0o0755;
        GLib.mkdir_with_parents(this.wallpaperLocation, mode);

        this._historyController = new HistoryModule.HistoryController(this.wallpaperLocation);
        this._wallhavenState = new WallhavenState(this._settings);

        // Bring values to defined state
        this._backendConnection.setBoolean('clear-history', false);
        this._backendConnection.setBoolean('open-folder', false);
        this._backendConnection.setBoolean('pause-timer', false);
        this._backendConnection.setBoolean('request-new-wallpaper', false);
        this._backendConnection.setBoolean('backend-connection-available', true);

        // Track value changes
        this._observedBackgroundValues.push(this._backendConnection.observe('clear-history', () => this._clearHistory()));
        this._observedBackgroundValues.push(this._backendConnection.observe('open-folder', () => this._openFolder()));
        this._observedBackgroundValues.push(this._backendConnection.observe('pause-timer', () => this._pauseTimer()));
        this._observedBackgroundValues.push(this._backendConnection.observe('request-new-wallpaper', () => this._requestNewWallpaper().catch(error => {
            Logger.error(error, this);
        })));

        this._observedValues.push(this._settings.observe('history-length', () => this._updateHistory()));
        this._observedValues.push(this._settings.observe('auto-fetch', () => this._updateAutoFetching()));
        this._observedValues.push(this._settings.observe('minutes', () => this._updateAutoFetching()));
        this._observedValues.push(this._settings.observe('hours', () => this._updateAutoFetching()));

        /**
         * When the user installs a manager we won't notice that it's available.
         * The preference window however checks on startup for availability and will allow this setting
         * to change. Let's listen for that change and update our manager accordingly.
         */
        this._observedValues.push(this._settings.observe('multiple-displays', () => this._updateWallpaperManager()));

        this._updateHistory();

        // Fetching and merging wallpaper can be quite heavy on load so try doing this only when idle
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            // This may start the timer which might load a new wallpaper on interval surpassed
            this._updateAutoFetching();

            // load a new wallpaper on startup, but don't when the timer already fetched one because of a surpassed timer interval
            if (this._settings.getBoolean('fetch-on-startup') && (!this._timer.isEnabled() || this._timer.minutesElapsed() > 1)) {
                this.fetchNewWallpaper().catch(error => {
                    Logger.error(error, this);
                });
            }

            return GLib.SOURCE_REMOVE;
        });

        // Initialize favorites folder
        // TODO: There's probably a better place for this
        const favoritesFolderSetting = this._settings.getString('favorites-folder');
        let favoritesFolder: Gio.File;
        if (favoritesFolderSetting === '') {
            const directoryPictures = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES);

            if (directoryPictures === null) {
                // Pictures not set up
                const directoryDownloads = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);

                if (directoryDownloads === null) {
                    const xdg_data_home = GLib.get_user_data_dir();
                    favoritesFolder = Gio.File.new_for_path(xdg_data_home);
                } else {
                    favoritesFolder = Gio.File.new_for_path(directoryDownloads);
                }
            } else {
                favoritesFolder = Gio.File.new_for_path(directoryPictures);
            }

            favoritesFolder = favoritesFolder.get_child(extensionObject.metadata['uuid']);

            const favoritesFolderPath = favoritesFolder.get_path();
            if (favoritesFolderPath)
                this._settings.setString('favorites-folder', favoritesFolderPath);
        }
    }

    /**
     * Clean up extension remnants.
     */
    cleanup(): void {
        this._disposed = true;
        if (this._timingMonitor !== null) {
            GLib.source_remove(this._timingMonitor);
            this._timingMonitor = null;
        }
        this._backendConnection.setBoolean('backend-connection-available', false);

        for (const observedValue of this._observedValues)
            this._settings.disconnect(observedValue);
        this._observedValues = [];

        for (const observedValue of this._observedBackgroundValues)
            this._backendConnection.disconnect(observedValue);
        this._observedBackgroundValues = [];
    }

    /**
     * Empty the history. (Background settings observer edition)
     */
    private _clearHistory(): void {
        if (this._backendConnection.getBoolean('clear-history')) {
            this.update();
            this.deleteHistory();
            this._backendConnection.setBoolean('clear-history', false);
        }
    }

    /**
     * Open the internal wallpaper cache folder. (Background settings observer edition)
     */
    private _openFolder(): void {
        if (this._backendConnection.getBoolean('open-folder')) {
            const uri = GLib.filename_to_uri(this.wallpaperLocation, '');
            Gio.AppInfo.launch_default_for_uri(uri, Gio.AppLaunchContext.new());
            this._backendConnection.setBoolean('open-folder', false);
        }
    }

    /**
     * Pause or resume the timer. (Background settings observer edition)
     */
    private _pauseTimer(): void {
        if (this._backendConnection.getBoolean('pause-timer'))
            this._timer.pause();
        else
            this._timer.continue();
    }

    /**
     * Get a fresh wallpaper. (Background settings observer edition)
     */
    private async _requestNewWallpaper(): Promise<void> {
        if (this._backendConnection.getBoolean('request-new-wallpaper')) {
            this.update();
            try {
                await this.fetchNewWallpaper();
            } finally {
                this.update();
                this._backendConnection.setBoolean('request-new-wallpaper', false);
            }
        }
    }

    /**
     * Update the history.
     *
     * Loads from settings.
     */
    private _updateHistory(): void {
        this._historyController.load();
    }

    /**
     * Update settings related to the auto fetching.
     */
    private _updateAutoFetching(): void {
        let duration = 0;
        duration += this._settings.getInt('minutes');
        duration += this._settings.getInt('hours') * 60;
        this._autoFetch.duration = duration;
        this._autoFetch.active = this._settings.getBoolean('auto-fetch');

        if (this._autoFetch.active) {
            this._timer.registerCallback(() => {
                return this.fetchNewWallpaper();
            });
            this._timer.setMinutes(this._autoFetch.duration);
            this._timer.start().catch(error => {
                Logger.error(error, this);
            });
        } else {
            this._timer.stop();
        }
    }

    /**
     * Update the wallpaper manager on settings change.
     */
    private _updateWallpaperManager(): void {
        this._wallpaperManager = Utils.getWallpaperManager();
    }

    /**
     * Get an array of random adapter needed to fill the display $count.
     *
     * A single adapter can be assigned for multiple images so you may get less than $count adapter back.
     *
     * Returns a default WallhavenAdapter in case of failure.
     *
     * @param {number} count The amount of wallpaper requested
     * @returns {RandomAdapterResult[]} Array of info objects how many images are needed for each adapter
     */
    private _getRandomAdapter(count: number): RandomAdapterResult[] {
        const sourceIDs = this._getRandomSource(count);
        const randomAdapterResult: RandomAdapterResult[] = [];

        if (sourceIDs.length < 1 || sourceIDs[0] === '-1') {
            randomAdapterResult.push({
                adapter: new WallhavenAdapter(null, null, this._wallhavenState),
                id: '-1',
                type: Utils.SourceType.WALLHAVEN,
                imageCount: count,
            });
            return randomAdapterResult;
        }

        /**
         * Check if we've chosen the same source before.
         *
         * @param {RandomAdapterResult[]} array Array of already chosen adapter
         * @param {number} type Type of the source
         * @param {string} id Source ID
         * @returns {RandomAdapterResult | null} Found adapter or null
         */
        function _arrayIncludes(array: RandomAdapterResult[], type: number, id: string): RandomAdapterResult | null {
            for (const element of array) {
                if (element.type === type && element.id === id)
                    return element;
            }
            return null;
        }

        for (let index = 0; index < sourceIDs.length; index++) {
            const sourceID = sourceIDs[index];
            const path = `${SettingsModule.RWG_SETTINGS_SCHEMA_PATH}/sources/general/${sourceID}/`;
            const settingsGeneral = new SettingsModule.Settings(SettingsModule.RWG_SETTINGS_SCHEMA_SOURCES_GENERAL, path);

            let imageSourceAdapter: BaseAdapter;
            const sourceName = settingsGeneral.getString('name');
            let sourceType = settingsGeneral.getInt('type');
            let resultId = sourceID;

            const availableAdapter = _arrayIncludes(randomAdapterResult, sourceType, sourceID);
            if (availableAdapter) {
                availableAdapter.imageCount++;
                continue;
            }

            try {
                switch (sourceType) {
                case Utils.SourceType.UNSPLASH:
                    imageSourceAdapter = new UnsplashAdapter(sourceID, sourceName);
                    break;
                case Utils.SourceType.WALLHAVEN:
                    imageSourceAdapter = new WallhavenAdapter(sourceID, sourceName, this._wallhavenState);
                    break;
                case Utils.SourceType.REDDIT:
                    imageSourceAdapter = new RedditAdapter(sourceID, sourceName);
                    break;
                case Utils.SourceType.GENERIC_JSON:
                    imageSourceAdapter = new GenericJsonAdapter(sourceID, sourceName);
                    break;
                case Utils.SourceType.LOCAL_FOLDER:
                    imageSourceAdapter = new LocalFolderAdapter(sourceID, sourceName);
                    break;
                case Utils.SourceType.STATIC_URL:
                    imageSourceAdapter = new UrlSourceAdapter(sourceID, sourceName);
                    break;
                default:
                    imageSourceAdapter = new WallhavenAdapter(null, null, this._wallhavenState);
                    sourceType = Utils.SourceType.WALLHAVEN;
                    resultId = '-1';
                    break;
                }
            } catch (error) {
                Logger.warn(`Fetching with default settings due to error (err: ${String(error)}).`, this);
                imageSourceAdapter = new WallhavenAdapter(null, null, this._wallhavenState);
                sourceType = Utils.SourceType.WALLHAVEN;
                resultId = '-1';
            }

            const fallbackAdapter = _arrayIncludes(randomAdapterResult, sourceType, resultId);
            if (fallbackAdapter) {
                fallbackAdapter.imageCount++;
                continue;
            }
            imageSourceAdapter.setSelectionState(this._wallhavenState);
            randomAdapterResult.push({
                adapter: imageSourceAdapter,
                id: resultId,
                type: sourceType,
                imageCount: 1,
            });
        }

        return randomAdapterResult;
    }

    /**
     * Gets randomly $count amount of enabled sources.
     *
     * The same source can appear multiple times in the resulting array.
     *
     * @param {number} count Amount of requested source IDs
     * @returns {string[]} Array of source IDs or ['-1'] in case of failure
     */
    private _getRandomSource(count: number): string[] {
        const sourceResult: string[] = [];
        const sources: string[] = this._settings.getStrv('sources');

        if (sources === null || sources.length < 1)
            return ['-1'];

        const enabledSources = sources.filter(element => {
            const path = `${SettingsModule.RWG_SETTINGS_SCHEMA_PATH}/sources/general/${element}/`;
            const settingsGeneral = new SettingsModule.Settings(SettingsModule.RWG_SETTINGS_SCHEMA_SOURCES_GENERAL, path);
            return settingsGeneral.getBoolean('enabled');
        });

        if (enabledSources === null || enabledSources.length < 1)
            return ['-1'];

        for (let index = 0; index < count; index++) {
            const chosenSource = enabledSources[Utils.getRandomNumber(enabledSources.length)];
            sourceResult.push(chosenSource);
        }

        return sourceResult;
    }

    /**
     * Run a configured post command.
     */
    private _runPostCommands(): void {
        const backgroundSettings = new SettingsModule.Settings('org.gnome.desktop.background');
        const commandString = this._settings.getString('general-post-command');

        // Read the current wallpaper uri from settings because it could be a merged wallpaper
        // Remove prefix "file://" to get the real path
        const currentWallpaperPath = backgroundSettings.getString('picture-uri').replace(/^file:\/\//, '');

        // TODO: this ignores the lock-screen
        const generalPostCommandArray = this._getCommandArray(commandString, currentWallpaperPath);
        if (generalPostCommandArray !== null) {
            // Do not await this call, let it be one shot
            Utils.execCheck(generalPostCommandArray).catch(error => {
                Logger.error(error, this);
            });
        }
    }

    /**
     * Fill an array with images from the history until $count.
     *
     * @param {string[]} wallpaperArray Array of wallpaper paths
     * @param {number | undefined} requestCount Amount of wallpaper paths $wallpaperArray should contain, defaults to the value reported by _getCurrentDisplayCount()
     * @returns {string[]} Array of wallpaper paths matching the length of $count
     */
    private _fillDisplaysFromHistory(wallpaperArray: string[], requestCount?: number): string[] {
        const count = requestCount ?? this._getCurrentDisplayCount();
        const newWallpaperArray: string[] = [...wallpaperArray];

        // Abuse history to fill missing images
        for (let index = newWallpaperArray.length; index < count; index++) {
            let historyElement: HistoryModule.HistoryEntry;
            do
                historyElement = this._historyController.getRandom();
            while (this._historyController.history.length > count && historyElement?.path && newWallpaperArray.includes(historyElement.path));
            // try to ensure different wallpaper for all displays if possible

            if (historyElement?.path)
                newWallpaperArray.push(historyElement.path);
        }

        // Trim array if we have too many images, possibly by having a too long input array
        return newWallpaperArray.slice(0, count);
    }

    /**
     * Set an existing history entry as wallpaper.
     *
     * @param {HistoryModule.HistoryEntry} historyEntry The history entry to set as wallpaper.
     */
    async setWallpaper(historyEntry: HistoryModule.HistoryEntry): Promise<void> {
        const changeType = this._settings.getInt('change-type') as Mode;
        const usedWallpaperPaths = this._fillDisplaysFromHistory([historyEntry.path]);

        // ignore changeType === Mode.BACKGROUND_AND_LOCKSCREEN_INDEPENDENT because that doesn't make sense
        // when requesting a specific history entry
        if (changeType > Mode.BACKGROUND_AND_LOCKSCREEN)
            await this._wallpaperManager.setWallpaper(usedWallpaperPaths, Mode.BACKGROUND_AND_LOCKSCREEN);
        else
            await this._wallpaperManager.setWallpaper(usedWallpaperPaths, changeType);

        // Saved the new background when it was changed (i.e., when the mode isn't lock-screen only) and
        // when it is required for resetting to the correct state.
        if (this.savedBackgroundURI && changeType !== Mode.LOCKSCREEN)
            this.rememberCurrentWallpaper();

        this._runPostCommands();
        usedWallpaperPaths.reverse().forEach(path => {
            const id = this._historyController.getEntryByPath(path)?.id;
            if (id)
                this._historyController.promoteToActive(id);
        });
    }

    private _recordApplied(entries: HistoryModule.HistoryEntry[]): void {
        if (entries.length === 0)
            return;

        const failures: unknown[] = [];
        try {
            this._wallhavenState.recordApplied(entries);
        } catch (error) {
            failures.push(error);
        }
        try {
            this._historyController.insert([...entries].reverse());
        } catch (error) {
            failures.push(error);
        }
        if (failures.length > 0)
            throw new AggregateError(failures, 'Wallpaper was applied, but saving its history failed.');
    }

    /**
     * Fetch fresh wallpaper.
     */
    async fetchNewWallpaper(): Promise<void> {
        if (this._disposed)
            throw new Error('Wallpaper request cancelled because the extension is disabled.');
        // 타이머·메뉴·설정 요청이 겹쳐도 진행 중인 선택/적용을 중복 실행하지 않는다.
        if (this._fetching)
            return;
        this._fetching = true;
        while (WallpaperController._activeFetch) {
            // eslint-disable-next-line no-await-in-loop -- 다른 대기 요청이 먼저 시작할 수 있다.
            await WallpaperController._activeFetch;
            if (this._disposed) {
                this._fetching = false;
                throw new Error('Wallpaper request cancelled because the extension is disabled.');
            }
        }
        let finishFetch!: () => void;
        WallpaperController._activeFetch = new Promise(resolve => {
            finishFetch = resolve;
        });

        const started = GLib.get_monotonic_time();
        const monitorIntervalMs = 100;
        const delayThresholdMs = 150;
        let nextMonitorTime = started + monitorIntervalMs * 1000;
        const monitorDelay = (): void => {
            const now = GLib.get_monotonic_time();
            const delayMs = (now - nextMonitorTime) / 1000;
            if (delayMs >= delayThresholdMs)
                Logger.info(`Timing Shell event loop delay: ${delayMs} ms`, this);
            nextMonitorTime = now + monitorIntervalMs * 1000;
        };
        let monitor: number | null = null;
        let outcome = 'failed';
        let completedOutcome = 'failed';
        let fetchFailure: unknown;
        let fetchFailed = false;

        try {
            monitor = GLib.timeout_add(GLib.PRIORITY_DEFAULT, monitorIntervalMs, () => {
                monitorDelay();
                return GLib.SOURCE_CONTINUE;
            });
            this._timingMonitor = monitor;
            Logger.info('Timing wallpaper change started', this);
            this._startLoadingHooks.forEach(element => element());
            this._wallhavenState.refreshUsed();
            const failures: unknown[] = [];
            const changeType = this._settings.getInt('change-type') as Mode;
            let monitorCount = this._getCurrentDisplayCount();

            // Request double the amount of displays if we need background and lock screen
            if (changeType === Mode.BACKGROUND_AND_LOCKSCREEN_INDEPENDENT)
                monitorCount *= 2;

            const imageAdapters = this._getRandomAdapter(monitorCount);

            const searchStarted = GLib.get_monotonic_time();
            const randomImagePromises = imageAdapters.map(element => {
                return Promise.resolve().then(() => element.adapter.requestRandomImage(element.imageCount));
            });
            const newWallpapers = await Promise.allSettled(randomImagePromises);
            Logger.info(`Timing image selection: ${(GLib.get_monotonic_time() - searchStarted) / 1000} ms`, this);

            const fetchStarted = GLib.get_monotonic_time();
            const selectedPaths = new Set<string>();
            const fetchPromises = newWallpapers.flatMap((object, index) => {
                const fetchPromiseArray: Promise<HistoryModule.HistoryEntry>[] = [];
                let array: HistoryModule.HistoryEntry[] = [];

                if (object.status === 'rejected') {
                    const reason: unknown = object.reason;
                    if (reason instanceof WallhavenSearchError)
                        array = reason.entries;
                    else if (Array.isArray(reason) && reason.length > 0 && reason[0] instanceof HistoryModule.HistoryEntry)
                        array = reason as HistoryModule.HistoryEntry[];

                    const failure = reason instanceof Error ? reason : new Error('Unable to request all images from a source.');
                    failures.push(failure);
                    Logger.error(failure, this);
                }

                // fulfilled promises
                if ('value' in object)
                    array = object.value;

                for (const element of array) {
                    element.adapter = {
                        id: imageAdapters[index].id,
                        type: imageAdapters[index].type,
                    };

                    const originalId = element.id;
                    let suffix = 1;
                    while (selectedPaths.has(element.path)) {
                        element.id = `${suffix++}_${originalId}`;
                        element.path = `${this.wallpaperLocation}/${element.id}`;
                    }
                    selectedPaths.add(element.path);
                    Logger.debug(`Requesting image: ${element.source.imageDownloadUrl}`, this);
                    fetchPromiseArray.push(imageAdapters[index].adapter.fetchFile(element));
                }

                return fetchPromiseArray;
            });

            if (fetchPromises.length < 1)
                throw new AggregateError(failures, 'Unable to request new images.');

            // wait for all fetching images
            Logger.info(`Requesteing ${fetchPromises.length} new images.`, this);
            const newImageEntriesPromiseResults = await Promise.allSettled(fetchPromises);
            Logger.info(`Timing image fetching: ${(GLib.get_monotonic_time() - fetchStarted) / 1000} ms`, this);
            for (const result of newImageEntriesPromiseResults) {
                if (result.status === 'rejected') {
                    failures.push(result.reason);
                    Logger.error(result.reason, this);
                }
            }

            const newImageEntries = newImageEntriesPromiseResults.map(element => {
                if (element.status !== 'fulfilled' && !('value' in element))
                    return null;

                return element.value;
            }).filter(element => {
                return element instanceof HistoryModule.HistoryEntry;
            }) as HistoryModule.HistoryEntry[];

            Logger.debug(`Fetched ${newImageEntries.length} new images.`, this);
            const newWallpaperPaths = newImageEntries.map(element => {
                return element.path;
            });

            if (newWallpaperPaths.length < 1)
                throw new AggregateError(failures, 'Unable to fetch new images.');

            if (newWallpaperPaths.length < monitorCount)
                Logger.warn('Unable to fill all displays with new images.', this);

            const usedWallpaperPaths = this._fillDisplaysFromHistory(newWallpaperPaths, monitorCount);
            const appliedImageEntries = newImageEntries.filter(entry => usedWallpaperPaths.includes(entry.path));

            const applyStarted = GLib.get_monotonic_time();
            try {
                try {
                    await this._wallpaperManager.setWallpaper(usedWallpaperPaths, changeType);
                } finally {
                    Logger.info(`Timing wallpaper apply: ${(GLib.get_monotonic_time() - applyStarted) / 1000} ms`, this);
                }
            } catch (error) {
                if (error instanceof WallpaperApplyError) {
                    const successfullyAppliedEntries = appliedImageEntries.filter(entry =>
                        error.appliedPaths.includes(entry.path));
                    try {
                        this._recordApplied(successfullyAppliedEntries);
                    } catch (recordError) {
                        throw new AggregateError([error, recordError], 'Wallpaper was partially applied but recording failed.', {cause: recordError});
                    }
                }
                throw error;
            }
            const historyStarted = GLib.get_monotonic_time();
            // 다운로드뿐 아니라 요청한 배경/잠금화면 적용이 모두 성공한 뒤 기록한다.
            this._recordApplied(appliedImageEntries);

            // Saved the new background when it was changed (i.e., when the mode isn't lock-screen only) and
            // when it is required for resetting to the correct state.
            if (this.savedBackgroundURI && changeType !== Mode.LOCKSCREEN)
                this.rememberCurrentWallpaper();

            usedWallpaperPaths.reverse().forEach(path => {
                const id = this._historyController.getEntryByPath(path)?.id;
                if (id)
                    this._historyController.promoteToActive(id);
            });
            Logger.info(`Timing history update: ${(GLib.get_monotonic_time() - historyStarted) / 1000} ms`, this);

            this._runPostCommands();

            if (this._settings.getBoolean('show-notifications'))
                Notification.newWallpaper([...appliedImageEntries].reverse());
            completedOutcome = failures.length > 0 ? 'partial' : 'success';
            if (failures.length > 0)
                throw new AggregateError(failures, 'Some new wallpapers could not be fetched; missing displays were filled from history where available.');
        } catch (error) {
            fetchFailure = error;
            fetchFailed = true;
            Logger.error(error, this);
            if (this._settings.getBoolean('show-notifications'))
                Notification.fetchWallpaperFailed(error);
        } finally {
            // 실패한 후보는 검색 캐시에 남겨 다음 요청에서 다시 시도할 수 있다.
            try {
                this._wallhavenState.releaseReservations();
                this._fetching = false;
                outcome = completedOutcome;
                try {
                    const pendingClear = WallpaperController._pendingHistoryClear;
                    if (pendingClear) {
                        WallpaperController._pendingHistoryClear = null;
                        pendingClear._clearHistoryNow();
                    }
                } catch (error) {
                    Logger.error(error, this);
                    if (this._settings.getBoolean('show-notifications'))
                        Notification.fetchWallpaperFailed(error);
                    fetchFailure = fetchFailed
                        ? new AggregateError([fetchFailure, error], 'Wallpaper fetch and deferred history clearing failed.', {cause: error})
                        : error;
                    fetchFailed = true;
                } finally {
                    this._stopLoadingHooks.forEach(element => element());
                }
            } finally {
                try {
                    if (monitor !== null && this._timingMonitor === monitor) {
                        GLib.source_remove(monitor);
                        this._timingMonitor = null;
                        monitorDelay();
                    }
                    Logger.info(`Timing wallpaper change total (${outcome}): ${(GLib.get_monotonic_time() - started) / 1000} ms`, this);
                } finally {
                    WallpaperController._activeFetch = null;
                    finishFetch();
                }
            }
        }
        if (fetchFailed)
            throw fetchFailure;
    }

    // TODO: Change to original historyElement if more variable get exposed
    /**
     * Get a command array from a string.
     *
     * Fills variables if found:
     * - %wallpaper_path%
     *
     * @param {string} commandString String to parse an array from
     * @param {string} historyElementPath Wallpaper path to fill into the variable
     * @returns {string[] | null} Command array or null
     */
    private _getCommandArray(commandString: string, historyElementPath: string): string[] | null {
        let string = commandString;
        if (string === '')
            return null;

        // Replace variables
        const variables = new Map<string, string>();
        variables.set('%wallpaper_path%', historyElementPath);

        variables.forEach((value, key) => {
            string = string.replaceAll(key, value);
        });

        try {
            // https://gjs-docs.gnome.org/glib20/glib.shell_parse_argv
            // Parses a command line into an argument vector, in much the same way
            // the shell would, but without many of the expansions the shell would
            // perform (variable expansion, globs, operators, filename expansion,
            // etc. are not supported).
            return GLib.shell_parse_argv(string)[1];
        } catch (e) {
            Logger.warn(String(e), this);
        }

        return null;
    }

    /**
     * Get the current number of displays.
     *
     * This also takes the user setting and wallpaper manager availability into account
     * and lies accordingly by reporting only 1 display.
     *
     * @returns {number} Amount of currently activated displays or 1
     */
    private _getCurrentDisplayCount(): number {
        if (!this._settings.getBoolean('multiple-displays'))
            return 1;

        if (!this._wallpaperManager.canHandleMultipleImages)
            return 1;

        return Utils.getMonitorCount();
    }

    /**
     * Preview an image in the history.
     *
     * @param {string} historyId Unique ID
     */
    previewWallpaper(historyId: string): void {
        // only store the background if it wasn't stored yet
        if (!this.savedBackgroundURI) {
            // Saved the current background so we can revert to it when the reset function is called
            this.rememberCurrentWallpaper();
        }

        if (!this._settings.getBoolean('disable-hover-preview')) {
            this._previewId = historyId;

            // Do not fill other displays here.
            // Merging images can take a long time and hurt the quick preview purpose.
            // Therefor only an array with a single wallpaper path here:
            const newWallpaperPaths = [this.wallpaperLocation + this._previewId];

            this._wallpaperManager.setWallpaper(newWallpaperPaths).catch(error => {
                Logger.error(error, this);
            });
        }
    }

    /**
     * Reset the wallpaper to the last known URI.
     */
    resetPreview(): void {
        if (!this._settings.getBoolean('disable-hover-preview') && this.savedBackgroundURI) {
            Logger.debug(`Resetting desktop preview to: ${this.savedBackgroundURI}`, this);

            this._wallpaperManager.setWallpaper([GLib.filename_from_uri(this.savedBackgroundURI)[0]]).catch(error => {
                Logger.error(error, this);
            });
        }

        this.savedBackgroundURI = null;
    }

    /**
     * Store the current wallpaper that will be used to reset the preview.
     */
    private rememberCurrentWallpaper(): void {
        // Update saved background with newly set background image
        // so we don't revert to an older state when closing the menu
        const backgroundSettings = new Settings.Settings('org.gnome.desktop.background');
        this.savedBackgroundURI = backgroundSettings.getString('picture-uri');

        Logger.debug(`Saved current background for reset: ${this.savedBackgroundURI}`, this);
    }

    /**
     * Get the HistoryController.
     *
     * @returns {HistoryModule.HistoryController} The history controller
     */
    getHistoryController(): HistoryModule.HistoryController {
        return this._historyController;
    }

    /**
     * Empty the history.
     */
    deleteHistory(): void {
        if (WallpaperController._activeFetch) {
            WallpaperController._pendingHistoryClear = this;
            return;
        }
        this._clearHistoryNow();
    }

    private _clearHistoryNow(): void {
        this._historyController.clear();
        this._wallhavenState.clear();
    }

    /**
     * Update the history.
     */
    update(): void {
        this._updateHistory();
    }

    /**
     * Register a function which gets called on wallpaper fetching.
     *
     * Can take multiple hooks.
     *
     * @param {() => void} fn Function to call
     */
    registerStartLoadingHook(fn: () => void): void {
        if (typeof fn === 'function')
            this._startLoadingHooks.push(fn);
    }

    /**
     * Register a function which gets called when done wallpaper fetching.
     *
     * Can take multiple hooks.
     *
     * @param {() => void} fn Function to call
     */
    registerStopLoadingHook(fn: () => void): void {
        if (typeof fn === 'function')
            this._stopLoadingHooks.push(fn);
    }
}

export {WallpaperController};
