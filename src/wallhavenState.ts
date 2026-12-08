import {HistoryEntry} from './history.js';
import {Settings} from './settings.js';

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
    reuseAttempts: Set<string>;
    pendingPage: Promise<void> | null;
}

/**
 * URL의 호스트와 경로를 확인하여 기존 이력에서도 Wallhaven ID를 복원한다.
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
    private _used: Set<string>;
    private _reserved = new Set<string>();
    private _current = new Set<string>();
    private _sources = new Map<string, {
        configuration: string;
        queries: Map<string, WallhavenSearchState>;
    }>();
    private _requestTimes: number[] = [];
    private _retryAfter = 0;
    private _dirty = false;

    constructor(private _settings: Settings, history: HistoryEntry[]) {
        const savedIds = this._settings.getStrv('wallhaven-used-ids');
        if (savedIds.some(id => !/^[a-z0-9]{6}$/.test(id)))
            throw new Error('Invalid stored Wallhaven ID.');

        this._used = new Set(savedIds);
        this.recordApplied(history);
    }

    getSearch(source: string, configuration: string, query: string): WallhavenSearchState {
        let sourceState = this._sources.get(source);
        if (!sourceState || sourceState.configuration !== configuration) {
            sourceState = {configuration, queries: new Map()};
            this._sources.set(source, sourceState);
        }

        let search = sourceState.queries.get(query);
        if (!search) {
            search = {seed: null, nextPage: 1, lastPage: null, candidates: [], reuseAttempts: new Set(), pendingPage: null};
            sourceState.queries.set(query, search);
        }
        return search;
    }

    isUsed(id: string): boolean {
        return this._used.has(id);
    }

    setCurrentImages(uris: string[]): void {
        this._current.clear();
        for (const uri of uris) {
            const match = /(?:^|\/|_)wallhaven-([a-z0-9]{6})\.(?:jpg|jpeg|png|webp)(?:[?#].*)?$/.exec(uri);
            if (match)
                this._current.add(match[1]);
        }
    }

    orderForReuse(candidates: WallhavenCandidate[]): WallhavenCandidate[] {
        const order = new Map([...this._used].map((id, index) => [id, index]));
        return [...candidates].sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1));
    }

    reserve(id: string, allowUsed = false): boolean {
        if ((!allowUsed && this._used.has(id)) || this._reserved.has(id) || this._current.has(id))
            return false;

        this._reserved.add(id);
        return true;
    }

    releaseReservations(): void {
        this._reserved.clear();
    }

    recordApplied(entries: HistoryEntry[]): void {
        const previous = [...this._used];
        // 이력 재읽기의 최신순 배열도 마지막 적용 순서를 뒤집지 않아야 한다.
        for (const entry of [...entries].sort((a, b) => a.timestamp - b.timestamp)) {
            const id = getWallhavenId(entry);
            if (id) {
                this._used.delete(id);
                this._used.add(id);
            }
        }
        const ids = [...this._used];
        this._dirty ||= previous.length !== ids.length || previous.some((id, index) => id !== ids[index]);

        // 저장 실패 후에도 이번 실행에서는 이미 적용한 ID를 다시 선택하지 않는다.
        if (this._dirty) {
            this._settings.setStrv('wallhaven-used-ids', ids);
            this._dirty = false;
        }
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
