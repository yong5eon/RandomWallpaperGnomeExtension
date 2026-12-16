import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';

import * as SettingsModule from './../settings.js';

import {HistoryEntry} from './../history.js';
import {Logger} from './../logger.js';
import {SoupBowl} from './../soupBowl.js';
import type {WallhavenState} from './../wallhavenState.js';

/**
 * Abstract base adapter for subsequent classes to implement.
 */
abstract class BaseAdapter {
    protected _bowl = new SoupBowl();

    protected _generalSettings: SettingsModule.Settings;
    protected _settings: SettingsModule.Settings;
    protected _sourceName: string;
    private _selectionState: WallhavenState | null = null;
    private _selectionSourceId: string;

    /**
     * Create a new base adapter.
     *
     * Exposes settings and utilities for subsequent classes.
     * Previously saved settings will be used if the ID matches.
     *
     * @param {object} params Parameter object with settings
     * @param {string} params.defaultName Default adapter name
     * @param {string} params.id Unique ID
     * @param {string | null} params.name Custom name, falls back to the default name on null
     * @param {string} params.schemaID ID of the adapter specific schema ID
     * @param {string} params.schemaPath Path to the adapter specific settings schema
     */
    constructor(params: {
        defaultName: string;
        id: string;
        name: string | null;
        schemaID: string;
        schemaPath: string;
    }) {
        const path = `${SettingsModule.RWG_SETTINGS_SCHEMA_PATH}/sources/general/${params.id}/`;

        this._settings = new SettingsModule.Settings(params.schemaID, params.schemaPath);
        this._sourceName = params.name ?? params.defaultName;
        this._selectionSourceId = params.id;

        this._generalSettings = new SettingsModule.Settings(
            SettingsModule.RWG_SETTINGS_SCHEMA_SOURCES_GENERAL,
            path
        );
    }

    /**
     * Retrieves new URLs for images and crafts new HistoryEntries.
     *
     * @param {number} count Number of requested wallpaper
     * @returns {HistoryEntry[]} Array of crafted HistoryEntries
     * @throws {HistoryEntry[]} Array of crafted historyEntries, can be empty
     */
    abstract requestRandomImage (_count: number): Promise<HistoryEntry[]>;

    setSelectionState(state: WallhavenState): void {
        this._selectionState = state;
    }

    protected _reserveImage(url: string): boolean {
        if (!this._selectionState)
            throw new Error('Image selection state is not configured.');
        return this._selectionState.reserve(this._selectionSourceId, url);
    }

    /**
     * Fetches an image according to a given HistoryEntry.
     *
     * This default implementation requests the image in HistoryEntry.source.imageDownloadUrl
     * using Soup and saves it to HistoryEntry.path
     *
     * @param {HistoryEntry} historyEntry The historyEntry to fetch
     * @returns {Promise<HistoryEntry>} unaltered HistoryEntry
     */
    async fetchFile(historyEntry: HistoryEntry): Promise<HistoryEntry> {
        const request = this._bowl.newGetMessage(historyEntry.source.imageDownloadUrl);
        const response_data_bytes = await this._bowl.send_and_receive(request);
        if (request.status_code !== 200)
            throw new Error(`Image download HTTP ${request.status_code}.`);
        if (!response_data_bytes || response_data_bytes.length === 0)
            throw new Error('Empty image response.');

        const file = Gio.file_new_for_path(historyEntry.path);
        const fstream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        try {
            try {
                fstream.write_all(response_data_bytes, null);
            } finally {
                fstream.close(null);
            }
            GdkPixbuf.Pixbuf.new_from_file(historyEntry.path);
        } catch (error) {
            try {
                file.delete(null);
            } catch (deleteError) {
                throw new AggregateError([error, deleteError], 'Failed to download and clean up the image.', {cause: deleteError});
            }
            throw new Error('Failed to save a valid image.', {cause: error});
        }

        return historyEntry;
    }

    /**
     * Check if an array already contains a matching HistoryEntry.
     *
     * @param {HistoryEntry[]} array Array to search in
     * @param {string} uri URI to search for
     * @returns {boolean} Whether the array contains an item with $uri
     */
    protected _includesWallpaper(array: HistoryEntry[], uri: string): boolean {
        for (const element of array) {
            if (element.source.imageDownloadUrl === uri)
                return true;
        }

        return false;
    }

    /**
     * Check if this image is in the list of blocked images.
     *
     * @param {string} filename Name of the image
     * @returns {boolean} Whether the image is blocked
     */
    protected _isImageBlocked(filename: string): boolean {
        const blockedFilenames = this._generalSettings.getStrv('blocked-images');

        if (blockedFilenames.includes(filename)) {
            Logger.info(`Image is blocked: ${filename}`, this);
            return true;
        }

        return false;
    }
}

export {BaseAdapter};
