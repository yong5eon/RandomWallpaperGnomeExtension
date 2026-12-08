import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as SettingsModule from './../settings.js';
import * as Utils from './../utils.js';

import {BaseAdapter} from './../adapter/baseAdapter.js';
import {HistoryEntry} from './../history.js';
import {Logger} from './../logger.js';
import {WallhavenState} from './../wallhavenState.js';
import type {WallhavenCandidate, WallhavenSearchState} from './../wallhavenState.js';

interface QueryOptions {
    /**
     * Filter AI generated images.
     *
     * - 0 = Include them in search results
     * - 1 = Don't include them in search results
     */
    ai_art_filter: string,

    atleast: string,
    categories: string,
    colors: string,
    purity: string,
    q: string,
    ratios: string[],
    sorting: string,
}

interface WallhavenSearchResponse {
    data: WallhavenCandidate[];
    meta: {
        current_page: number;
        last_page: number;
        // 검색 조건이나 API 키 사용 여부에 따라 문자열로 반환되기도 한다.
        per_page: number | string;
        total: number;
        seed: string;
    };
}

/**
 * 일부 후보를 확보한 뒤 검색이 실패해도 다운로드할 수 있도록 원인을 보존한다.
 */
class WallhavenSearchError extends Error {
    readonly entries: HistoryEntry[];

    constructor(message: string, entries: HistoryEntry[], cause: unknown) {
        super(message, {cause});
        this.name = 'WallhavenSearchError';
        this.entries = entries;
    }
}

/**
 * Adapter for Wallhaven image sources.
 */
class WallhavenAdapter extends BaseAdapter {
    private _sourceId: string;
    private _options: QueryOptions = {
        ai_art_filter: '1',
        q: '',
        purity: '100', // SFW
        sorting: 'random',
        categories: '100', // General
        atleast: '1920x1080',
        ratios: ['16x9'],
        colors: '',
    };

    /**
     * Create a new wallhaven adapter.
     *
     * @param {string} id Unique ID
     * @param {string} name Custom name of this adapter
     * @param {WallhavenState} _state 컨트롤러가 소유하는 공통 선택 상태
     */
    constructor(id: string | null, name: string | null, private _state: WallhavenState) {
        super({
            id: id ?? '-1',
            schemaID: SettingsModule.RWG_SETTINGS_SCHEMA_SOURCES_WALLHAVEN,
            schemaPath: `${SettingsModule.RWG_SETTINGS_SCHEMA_PATH}/sources/wallhaven/${id}/`,
            name,
            defaultName: 'Wallhaven',
        });
        this._sourceId = id ?? '-1';
    }

    /**
     * Retrieves new URLs for images and crafts new HistoryEntries.
     *
     * @param {number} count Number of requested wallpaper
     * @returns {HistoryEntry[]} Array of crafted HistoryEntries
     * @throws {WallhavenSearchError} 확보한 후보와 검색 실패 원인
     */
    async requestRandomImage(count: number): Promise<HistoryEntry[]> {
        const wallpaperResult: HistoryEntry[] = [];

        this._readOptionsFromSettings();
        const optionsString = this._generateOptionsString(this._options);
        const apiKey = this._settings.getString('api-key');
        // 설정이 같으면 무작위로 고른 각 keyword의 페이지를 따로 이어간다.
        const configuration = JSON.stringify([
            {...this._options, q: this._settings.getString('keyword')},
            apiKey,
        ]);
        const search = this._state.getSearch(this._sourceId, configuration, optionsString);

        try {
            let requests = 0;
            let restartedReuse = false;
            while (wallpaperResult.length < count) {
                const exhausted = search.lastPage !== null && search.nextPage > search.lastPage;
                const candidates = exhausted ? this._state.orderForReuse(search.candidates) : [...search.candidates];
                let reused = 0;
                for (const candidate of candidates) {
                    if (wallpaperResult.length >= count)
                        break;
                    if (exhausted && search.reuseAttempts.has(candidate.id))
                        continue;

                    // 차단 목록은 캐시 생성 시점이 아니라 현재 소스 설정으로 평가한다.
                    if (this._isImageBlocked(Utils.fileName(candidate.path)) || !this._state.reserve(candidate.id, exhausted))
                        continue;

                    if (this._state.isUsed(candidate.id)) {
                        reused++;
                        search.reuseAttempts.add(candidate.id);
                    }
                    search.candidates.splice(search.candidates.indexOf(candidate), 1);
                    search.candidates.push(candidate);
                    const historyEntry = new HistoryEntry(null, this._sourceName, candidate.path);
                    historyEntry.source.sourceUrl = 'https://wallhaven.cc/';
                    historyEntry.source.imageLinkUrl = candidate.url;
                    wallpaperResult.push(historyEntry);
                }
                if (reused > 0)
                    Logger.info(`Wallhaven search exhausted: reusing ${reused} previously applied image(s), oldest first.`, this);

                if (wallpaperResult.length >= count)
                    return wallpaperResult;

                if (exhausted) {
                    // 다운로드에 실패한 오래된 후보만 계속 고르지 않고 다음 후보에도 기회를 준다.
                    if (!restartedReuse && search.reuseAttempts.size > 0) {
                        search.reuseAttempts.clear();
                        restartedReuse = true;
                        continue;
                    }
                    throw new Error('No eligible Wallhaven images remain after excluding current, blocked and reserved images.');
                }
                if (requests >= 3)
                    throw new Error('Wallhaven search page limit reached (3 pages per request).');

                requests++;
                // 다음 페이지는 앞선 응답의 seed와 커서에 의존한다.
                // eslint-disable-next-line no-await-in-loop
                await this._requestPage(search, optionsString, apiKey);
            }
        } catch (error) {
            throw new WallhavenSearchError(`Wallhaven search failed: ${String(error)}`, wallpaperResult, error);
        }

        return wallpaperResult;
    }

    private async _requestPage(search: WallhavenSearchState, options: string, apiKey: string): Promise<void> {
        // 여러 fallback adapter가 같은 검색을 공유할 때도 페이지 요청은 하나만 실행한다.
        if (search.pendingPage !== null) {
            await search.pendingPage;
            return;
        }

        search.pendingPage = this._loadPage(search, options, apiKey);
        try {
            await search.pendingPage;
        } finally {
            search.pendingPage = null;
        }
    }

    private async _loadPage(search: WallhavenSearchState, options: string, apiKey: string): Promise<void> {
        let url = `https://wallhaven.cc/api/v1/search?${options}page=${search.nextPage}`;
        if (search.seed !== null)
            url += `&seed=${encodeURIComponent(search.seed)}`;

        const message = this._bowl.newGetMessage(url);
        if (apiKey !== '')
            message.request_headers.append('X-API-Key', apiKey);

        this._state.claimSearchRequest();
        Logger.debug(`Requesting Wallhaven page ${search.nextPage}.`, this);
        const bytes = await this._bowl.send_and_receive(message);
        if (message.status_code === 429)
            this._state.deferRequests(message.response_headers.get_one('Retry-After'));
        if (message.status_code !== 200)
            throw new Error(`Wallhaven search HTTP ${message.status_code}.`);

        const response: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (!this._isWallhavenResponse(response) || response.meta.current_page !== search.nextPage)
            throw new Error('Invalid Wallhaven search response or pagination.');
        // 검증에 성공한 페이지만 커밋한다. 실패한 페이지와 후보는 다음 호출에서 재사용한다.
        // 응답 seed가 달라져도 페이지 요청에는 최초 seed를 유지한다.
        search.seed ??= response.meta.seed;
        search.lastPage = response.meta.last_page;
        search.nextPage++;
        const knownIds = new Set(search.candidates.map(candidate => candidate.id));
        for (const candidate of response.data) {
            if (!knownIds.has(candidate.id)) {
                search.candidates.push(candidate);
                knownIds.add(candidate.id);
            }
        }
    }

    /**
     * Fetches an image according to a given HistoryEntry.
     *
     * This implementation requests the image in HistoryEntry.source.imageDownloadUrl
     * using Soup and saves it to HistoryEntry.path while setting the X-API-Key header.
     *
     * @param {HistoryEntry} historyEntry The historyEntry to fetch
     * @returns {Promise<HistoryEntry>} unaltered HistoryEntry
     */
    async fetchFile(historyEntry: HistoryEntry): Promise<HistoryEntry> {
        // craft new message from details
        const request = this._bowl.newGetMessage(historyEntry.source.imageDownloadUrl);

        const apiKey = this._settings.getString('api-key');
        if (apiKey !== '')
            request.request_headers.append('X-API-Key', apiKey);

        // start the download
        const downloadStarted = GLib.get_monotonic_time();
        const timingLabel = `Wallhaven ${downloadStarted}`;
        let response_data_bytes: Uint8Array;
        try {
            response_data_bytes = await this._bowl.send_and_receive(request);
        } finally {
            Logger.info(`Timing ${timingLabel} network wait: ${(GLib.get_monotonic_time() - downloadStarted) / 1000} ms`, this);
        }
        if (request.status_code !== 200)
            throw new Error(`Wallhaven download HTTP ${request.status_code}.`);
        if (response_data_bytes.length === 0)
            throw new Error('Empty Wallhaven image response.');

        const file = Gio.file_new_for_path(historyEntry.path);
        const writeStarted = GLib.get_monotonic_time();
        try {
            const fstream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
            try {
                try {
                    fstream.write_all(response_data_bytes, null);
                } finally {
                    fstream.close(null);
                }
            } catch (error) {
                try {
                    file.delete(null);
                } catch (deleteError) {
                    throw new AggregateError(
                        [error, deleteError],
                        'Failed to download and clean up the Wallhaven image.',
                        {cause: deleteError}
                    );
                }
                throw error;
            }
        } finally {
            Logger.info(`Timing ${timingLabel} file write: ${(GLib.get_monotonic_time() - writeStarted) / 1000} ms`, this);
        }

        // HTTP 200인 HTML/손상 파일도 배경 적용 성공으로 오인하지 않는다.
        const validationStarted = GLib.get_monotonic_time();
        try {
            GdkPixbuf.Pixbuf.new_from_file(historyEntry.path);
        } catch (error) {
            file.delete(null);
            throw new Error('Downloaded Wallhaven file is not a valid image.', {cause: error});
        } finally {
            Logger.info(`Timing ${timingLabel} image validation: ${(GLib.get_monotonic_time() - validationStarted) / 1000} ms`, this);
        }

        return historyEntry;
    }

    /**
     * Create an option string based on user settings.
     *
     * Does not refresh settings itself.
     *
     * @param {QueryOptions} options Options to check
     * @returns {string} Options string
     */
    private _generateOptionsString<T extends QueryOptions>(options: T): string {
        let optionsString = '';

        for (const key in options) {
            if (Object.prototype.hasOwnProperty.call(options, key)) {
                if (Array.isArray(options[key]))
                    optionsString += `${key}=${encodeURIComponent((options[key] as Array<string>).join())}&`;
                else if (typeof options[key] === 'string' && options[key] !== '')
                    optionsString += `${key}=${encodeURIComponent(options[key] as string)}&`;
            }
        }

        return optionsString;
    }

    /**
     * Check if the response is expected to be a response by Wallhaven.
     *
     * Primarily in use for typescript typing.
     *
     * @param {unknown} object Unknown object to narrow down
     * @returns {boolean} Wallhaven 검색 응답 계약의 충족 여부
     */
    private _isWallhavenResponse(object: unknown): object is WallhavenSearchResponse {
        if (typeof object !== 'object' || object === null ||
            !('data' in object) || !Array.isArray(object.data) ||
            !('meta' in object) || typeof object.meta !== 'object' || object.meta === null)
            return false;

        const meta = object.meta;
        if (!('current_page' in meta) || typeof meta.current_page !== 'number' || !Number.isSafeInteger(meta.current_page) || meta.current_page < 1 ||
            !('last_page' in meta) || typeof meta.last_page !== 'number' || !Number.isSafeInteger(meta.last_page) || meta.last_page < 0 ||
            !('per_page' in meta) || !this._isPositiveInteger(meta.per_page) || object.data.length > Number(meta.per_page) ||
            !('total' in meta) || typeof meta.total !== 'number' || !Number.isSafeInteger(meta.total) || meta.total < 0 ||
            !('seed' in meta) || typeof meta.seed !== 'string' || !/^[a-zA-Z0-9]{6}$/.test(meta.seed))
            return false;
        if (meta.total > 0 && (meta.last_page < meta.current_page || object.data.length === 0))
            return false;
        if (meta.total === 0 && object.data.length !== 0)
            return false;

        return object.data.every((candidate: unknown) => {
            if (typeof candidate !== 'object' || candidate === null ||
                !('id' in candidate) || typeof candidate.id !== 'string' || !/^[a-z0-9]{6}$/.test(candidate.id) ||
                !('path' in candidate) || typeof candidate.path !== 'string' ||
                !('url' in candidate) || typeof candidate.url !== 'string')
                return false;

            return candidate.url === `https://wallhaven.cc/w/${candidate.id}` &&
                new RegExp(`^https://w\\.wallhaven\\.cc/full/${candidate.id.slice(0, 2)}/wallhaven-${candidate.id}\\.(jpg|jpeg|png|webp)$`).test(candidate.path);
        });
    }

    /**
     * 숫자 또는 숫자 문자열이 양의 정수인지 확인한다.
     *
     * @param {unknown} value 확인할 값
     * @returns {boolean} 양의 정수 여부
     */
    private _isPositiveInteger(value: unknown): boolean {
        if (typeof value === 'string' && !/^[0-9]+$/.test(value))
            return false;
        if (typeof value !== 'string' && typeof value !== 'number')
            return false;

        const number = Number(value);
        return Number.isSafeInteger(number) && number > 0;
    }

    /**
     * Freshly read the user settings options.
     */
    private _readOptionsFromSettings(): void {
        const keywords = this._settings.getString('keyword').split(',');
        if (keywords.length > 0) {
            const randomKeyword = keywords[Utils.getRandomNumber(keywords.length)];
            this._options.q = randomKeyword.trim();
        }

        this._options.atleast = this._settings.getString('minimal-resolution');

        const primaryMonitor = Main.layoutManager?.primaryMonitor;
        if (!this._options.atleast && primaryMonitor)
            this._options.atleast = `${primaryMonitor.width}x${primaryMonitor.height}`;

        this._options.ratios = this._settings.getString('aspect-ratios').split(',');
        this._options.ratios = this._options.ratios.map(elem => {
            return elem.trim();
        });

        const categories = [];
        categories.push(Number(this._settings.getBoolean('category-general')));
        categories.push(Number(this._settings.getBoolean('category-anime')));
        categories.push(Number(this._settings.getBoolean('category-people')));
        this._options.categories = categories.join('');

        const purity = [];
        purity.push(Number(this._settings.getBoolean('allow-sfw')));
        purity.push(Number(this._settings.getBoolean('allow-sketchy')));
        purity.push(Number(this._settings.getBoolean('allow-nsfw')));
        this._options.purity = purity.join('');

        this._options.ai_art_filter = this._settings.getBoolean('ai-art') ? '0' : '1';

        this._options.colors = this._settings.getString('color');
    }
}

export {WallhavenAdapter, WallhavenSearchError};
