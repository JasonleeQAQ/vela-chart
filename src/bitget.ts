// Bitget 公共行情：BTCUSDT = 现货，BTCUSDT.P = U 本位永续。浏览器直连，不需要 API Key。
import type { DataProvider } from '@luxalgo/vela';

type Bar = { time: number; open: number; high: number; low: number; close: number; volume: number };
type Range = { from?: number; to?: number; limit?: number };
type Row = string[];

const REST = 'https://api.bitget.com/api/v2';
const WS = 'wss://ws.bitget.com/v2/ws/public';
const HOUR = 3_600_000;

// [现货 REST, 合约 REST, WS 频道]；日线以上统一用 UTC 开盘，和 TradingView 对齐。
const TF: Record<string, [string | null, string, string]> = {
    '1': ['1min', '1m', 'candle1m'], '3': ['3min', '3m', 'candle3m'], '5': ['5min', '5m', 'candle5m'],
    '15': ['15min', '15m', 'candle15m'], '30': ['30min', '30m', 'candle30m'], '60': ['1h', '1H', 'candle1H'],
    '120': [null, '2H', 'candle2H'], // 现货没有原生 2 小时，由 1 小时合成
    '240': ['4h', '4H', 'candle4H'], '360': ['6Hutc', '6Hutc', 'candle6Hutc'], '720': ['12Hutc', '12Hutc', 'candle12Hutc'],
    D: ['1Dutc', '1Dutc', 'candle1Dutc'], W: ['1Wutc', '1Wutc', 'candle1Wutc'], M: ['1Mutc', '1Mutc', 'candle1Mutc'],
};
const ALIAS: Record<string, string> = {
    '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '2h': '120', '4h': '240', '6h': '360', '12h': '720',
    '1H': '60', '2H': '120', '4H': '240', '1d': 'D', '1D': 'D', '1w': 'W', '1W': 'W', '1M': 'M',
};

export const parseTicker = (ticker: string) => {
    const t = ticker.trim().toUpperCase().replace(/^BITGET:/, '');
    return t.endsWith('.P') ? { id: t.slice(0, -2), perp: true } : { id: t, perp: false };
};
const barMs = (tf: string): number => ({ D: 24 * HOUR, W: 168 * HOUR, M: 744 * HOUR })[tf] ?? Number(tf) * 60_000;
const canon = (tf: string): string => {
    const k = ALIAS[tf] ?? tf;
    if (!TF[k]) throw new Error(`Bitget 不支持周期 ${tf}`);
    return k;
};
const toBar = (r: Row): Bar => ({ time: +r[0]!, open: +r[1]!, high: +r[2]!, low: +r[3]!, close: +r[4]!, volume: +r[5]! });

export function aggregate(bars: Bar[], ms: number): Bar[] {
    const out: Bar[] = [];
    for (const b of bars) {
        const time = Math.floor(b.time / ms) * ms;
        const cur = out.at(-1);
        if (cur?.time !== time) out.push({ ...b, time });
        else {
            cur.high = Math.max(cur.high, b.high);
            cur.low = Math.min(cur.low, b.low);
            cur.close = b.close;
            cur.volume += b.volume;
        }
    }
    return out;
}

async function api<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    const url = new URL(REST + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (res.status === 429 && attempt < 4) {
            await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
            continue;
        }
        const body = (await res.json().catch(() => null)) as { code?: string; msg?: string; data?: T } | null;
        if (!res.ok || body?.code !== '00000') throw new Error(`Bitget ${res.status} ${body?.code ?? ''} ${body?.msg ?? ''}`);
        return body.data as T;
    }
}

async function fetchBars(id: string, perp: boolean, granularity: string, ms: number, range: Range): Promise<Bar[]> {
    const want = range.limit ?? (range.from === undefined ? 500 : Infinity);
    const base = perp ? '/mix/market' : '/spot/market';
    const common = { symbol: id, granularity, productType: perp ? 'USDT-FUTURES' : undefined };
    const seen = new Map<number, Bar>();
    // 最新一段每页 1000 根；更早的历史接口每页最多 200 根。
    let recent = range.to === undefined || range.to + ms > Date.now();
    // 历史接口只返回 endTime 之前已收盘的 K 线，往后推一根才能包含 to 所在的那根。
    let end = recent ? range.to : range.to! + ms;
    while (seen.size < want) {
        const size = recent ? Math.min(want, 1000) : 200;
        const rows = await api<Row[]>(`${base}/${recent ? 'candles' : 'history-candles'}`, { ...common, limit: size, endTime: end });
        const before = seen.size;
        for (const r of rows ?? []) seen.set(+r[0]!, toBar(r));
        if (seen.size === before) break;
        const oldest = Math.min(...seen.keys());
        if (range.from !== undefined && oldest <= range.from) break;
        end = oldest;
        recent = false;
    }
    const bars = [...seen.values()]
        .filter((b) => (range.from === undefined || b.time >= range.from) && (range.to === undefined || b.time <= range.to))
        .sort((a, b) => a.time - b.time);
    return Number.isFinite(want) ? bars.slice(-want) : bars;
}

type SymbolRow = { symbol: string; baseCoin: string; quoteCoin: string; status?: string; symbolStatus?: string; symbolType?: string; pricePrecision?: string; pricePlace?: string; priceEndStep?: string };

export class BitgetProvider implements DataProvider {
    #cache = new Map<boolean, Promise<SymbolRow[]>>();

    info() {
        return {
            name: 'bitget', displayName: 'Bitget', requiresApiKey: false,
            supportedTimeframes: Object.keys(TF),
            capabilities: { enumerate: true, stream: true, symbolInfo: true },
        };
    }

    #symbols(perp: boolean): Promise<SymbolRow[]> {
        let hit = this.#cache.get(perp);
        if (!hit) {
            hit = perp ? api<SymbolRow[]>('/mix/market/contracts', { productType: 'USDT-FUTURES' }) : api<SymbolRow[]>('/spot/public/symbols');
            this.#cache.set(perp, hit);
            hit.catch(() => this.#cache.delete(perp)); // 失败不缓存，下次重试
        }
        return hit;
    }

    async listSymbols() {
        const [perp, spot] = await Promise.all([this.#symbols(true).catch(() => []), this.#symbols(false).catch(() => [])]);
        return [
            ...spot.filter((s) => s.status === 'online').map((s) => ({ ticker: s.symbol, description: `${s.baseCoin} / ${s.quoteCoin} 现货`, type: 'crypto' })),
            ...perp.filter((s) => s.symbolStatus === 'normal' && s.symbolType === 'perpetual')
                .map((s) => ({ ticker: `${s.symbol}.P`, description: `${s.baseCoin} / ${s.quoteCoin} 永续合约`, type: 'futures' })),
        ];
    }

    async getSymbolInfo(ticker: string) {
        const { id, perp } = parseTicker(ticker);
        const s = (await this.#symbols(perp)).find((x) => x.symbol === id);
        if (!s) return undefined;
        const places = Number(perp ? s.pricePlace : s.pricePrecision);
        const step = perp ? Number(s.priceEndStep || 1) : 1;
        const shown = perp ? `${id}.P` : id;
        return {
            ticker: shown, tickerid: `BITGET:${shown}`, prefix: 'BITGET',
            description: `${s.baseCoin} / ${s.quoteCoin}${perp ? ' 永续合约' : ' 现货'}`,
            type: perp ? 'futures' : 'crypto', basecurrency: s.baseCoin, currency: s.quoteCoin,
            mintick: Number((step * 10 ** -places).toFixed(places)), pricescale: 10 ** places,
            timezone: 'Etc/UTC', session: '24x7',
        };
    }

    async getBars(ticker: string, timeframe: string, range: Range): Promise<Bar[]> {
        const { id, perp } = parseTicker(ticker);
        const [spot, mix] = TF[canon(timeframe)]!;
        const granularity = perp ? mix : spot;
        if (granularity) return fetchBars(id, perp, granularity, barMs(canon(timeframe)), range);
        const from = range.from === undefined ? undefined : Math.floor(range.from / (2 * HOUR)) * 2 * HOUR;
        const limit = range.limit === undefined ? undefined : range.limit * 2 + 2;
        const out = aggregate(await fetchBars(id, perp, '1h', HOUR, { ...range, from, limit }), 2 * HOUR);
        return range.limit === undefined ? out : out.slice(-range.limit);
    }

    subscribe(ticker: string, timeframe: string, onBar: (bar: Bar) => void): () => void {
        const { id, perp } = parseTicker(ticker);
        const tf = canon(timeframe);
        if (!perp && !TF[tf]![0]) return this.#poll(ticker, timeframe, onBar);
        const arg = { instType: perp ? 'USDT-FUTURES' : 'SPOT', channel: TF[tf]![2], instId: id };
        let closed = false;
        let ws: WebSocket;
        let ping: ReturnType<typeof setInterval>;
        let retry: ReturnType<typeof setTimeout>;
        let last = 0;
        let heard = 0;
        const open = () => {
            ws = new WebSocket(WS);
            const self = ws;
            heard = Date.now();
            self.onopen = () => self.send(JSON.stringify({ op: 'subscribe', args: [arg] }));
            clearInterval(ping);
            ping = setInterval(() => {
                if (Date.now() - heard > 60_000) self.close(); // 连接假死：主动断开重连
                else if (self.readyState === 1) self.send('ping');
            }, 25_000);
            self.onmessage = (e) => {
                heard = Date.now();
                if (closed || e.data === 'pong') return;
                const m = JSON.parse(String(e.data)) as { event?: string; msg?: string; data?: Row[] };
                if (m.event === 'error') return console.warn(`[bitget] 订阅失败 ${ticker}: ${m.msg}`);
                const bars = (m.data ?? []).map(toBar).sort((a, b) => a.time - b.time);
                // 首次快照只取最后一根；重连后的快照用来补齐断线期间的 K 线。
                for (const b of last ? bars.filter((x) => x.time >= last) : bars.slice(-1)) {
                    last = b.time;
                    onBar(b);
                }
            };
            self.onclose = () => {
                clearInterval(ping);
                if (!closed) retry = setTimeout(open, 2000);
            };
            self.onerror = () => self.close();
        };
        open();
        return () => {
            closed = true;
            clearInterval(ping);
            clearTimeout(retry);
            ws.close();
        };
    }

    #poll(ticker: string, timeframe: string, onBar: (bar: Bar) => void): () => void {
        let stopped = false;
        const tick = async () => {
            if (stopped) return;
            const bars = await this.getBars(ticker, timeframe, { limit: 2 }).catch(() => []);
            if (stopped) return;
            bars.forEach(onBar);
            setTimeout(tick, 3000);
        };
        void tick();
        return () => { stopped = true; };
    }
}
