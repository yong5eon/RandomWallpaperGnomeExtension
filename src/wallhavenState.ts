import {HistoryEntry} from './history.js';
import {Settings} from './settings.js';
import {SourceType} from './utils.js';

interface WallhavenCandidate {
    id: string;
    path: string;
    url: string;
}

interface WallhavenSearchState {
    seed: string | null;
    nextPage: number;
    lastPage: number | null;
    candidates: WallhavenCandidate[];
    pendingPage: Promise<void> | null;
}

/**
 * 새로 적용된 Wallhaven 후보의 API ID를 확인한다.
 */
function getWallhavenId(entry: HistoryEntry): string | null {
    const link = entry.source?.imageLinkUrl;
    if (typeof link === 'string') {
        const match = /^https:\/\/wallhaven\.cc\/w\/([a-z0-9]{6})(?:[?#].*)?$/.exec(link);
        if (match)
            return match[1];
    }

    const download = entry.source?.imageDownloadUrl;
    if (typeof download === 'string') {
        const match = /^https:\/\/w\.wallhaven\.cc\/full\/[a-z0-9]{2}\/wallhaven-([a-z0-9]{6})\.(?:jpg|jpeg|png|webp)(?:[?#].*)?$/.exec(download);
        if (match)
            return match[1];
    }

    return null;
}

/**
 * 요청마다 생성되는 adapter 대신 컨트롤러 수명 동안 선택 상태를 소유한다.
 * 사용 기록만 영구 저장하며 검색 커서와 임시 예약은 실행 중에만 유지한다.
 */
class WallhavenState {
    private _used = new Map<string, Set<string>>();
    private _reserved = new Set<string>();
    private _sources = new Map<string, {
        configuration: string;
        queries: Map<string, WallhavenSearchState>;
    }>();
    private _requestTimes: number[] = [];
    private _retryAfter = 0;
    private _pending = new Set<string>();

    constructor(private _settings: Settings) {
        this.refreshUsed();
    }

    refreshUsed(): void {
        const used = new Map<string, Set<string>>();
        for (const encoded of [...this._settings.getStrv('source-used-images'), ...this._pending]) {
            const pair: unknown = JSON.parse(encoded);
            if (!Array.isArray(pair) || pair.length !== 2 ||
                typeof pair[0] !== 'string' || typeof pair[1] !== 'string')
                throw new Error('Invalid stored source image.');
            const images = used.get(pair[0]) ?? new Set<string>();
            images.add(pair[1]);
            used.set(pair[0], images);
        }
        this._used = used;
    }

    getSearch(source: string, configuration: string, query: string): WallhavenSearchState {
        let sourceState = this._sources.get(source);
        if (!sourceState || sourceState.configuration !== configuration) {
            sourceState = {configuration, queries: new Map()};
            this._sources.set(source, sourceState);
        }

        let search = sourceState.queries.get(query);
        if (!search) {
            search = {seed: null, nextPage: 1, lastPage: null, candidates: [], pendingPage: null};
            sourceState.queries.set(query, search);
        }
        return search;
    }

    reserve(source: string, id: string): boolean {
        if (this._used.get(source)?.has(id) || this._reserved.has(id))
            return false;

        this._reserved.add(id);
        return true;
    }

    releaseReservations(): void {
        this._reserved.clear();
    }

    recordApplied(entries: HistoryEntry[]): void {
        this.refreshUsed();
        for (const entry of entries) {
            const source = entry.adapter?.id;
            const id = entry.adapter?.type === SourceType.WALLHAVEN
                ? getWallhavenId(entry)
                : entry.source.imageDownloadUrl;
            if (source === null || source === undefined || !id)
                throw new Error('Applied image has no source or image identifier.');
            const images = this._used.get(source) ?? new Set<string>();
            if (!images.has(id)) {
                images.add(id);
                this._used.set(source, images);
                this._pending.add(JSON.stringify([source, id]));
            }
        }

        // 저장 실패 후에도 이번 실행에서는 이미 적용한 ID를 다시 선택하지 않는다.
        if (this._pending.size > 0) {
            const records = [...this._used].flatMap(([source, images]) =>
                [...images].map(id => JSON.stringify([source, id])));
            this._settings.setStrv('source-used-images', records);
            this._pending.clear();
        }
    }

    clear(): void {
        this._settings.setStrv('source-used-images', []);
        this._used.clear();
        this._reserved.clear();
        this._sources.clear();
        this._pending.clear();
    }

    claimSearchRequest(): void {
        const now = Date.now();
        this._requestTimes = this._requestTimes.filter(time => now - time < 60_000);
        if (now < this._retryAfter || this._requestTimes.length >= 45)
            throw new Error('Wallhaven API rate limit reached. Try again later.');

        this._requestTimes.push(now);
    }

    deferRequests(retryAfter: string | null): void {
        const seconds = retryAfter === null ? NaN : Number(retryAfter);
        const until = Number.isFinite(seconds)
            ? Date.now() + seconds * 1000
            : Date.parse(retryAfter ?? '');
        this._retryAfter = Math.max(this._retryAfter, Date.now() + 60_000, Number.isFinite(until) ? until : 0);
    }
}

export {WallhavenState};
export type {WallhavenCandidate, WallhavenSearchState};
