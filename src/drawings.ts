// 画线归品种所有：BTCUSDT（现货）和 BTCUSDT.P（合约）各存一份，互不影响。
import type { Vela } from '@luxalgo/vela';
import type { Store } from './store.ts';

type Doc = { version: number; drawings: { id: string }[]; [k: string]: unknown };
export const symbolKey = (symbol: string): string => `draw:BITGET:${symbol.replace(/^[^:]*:/, '').toUpperCase()}`;

export class DrawingBook {
    #owner = new Map<Vela, string | null>(); // 图表当前装载的是哪个品种的画线
    #muted = false;
    #store: Store;
    constructor(store: Store) { this.#store = store; }

    #key(chart: Vela): string { return symbolKey(chart.market.symbol ?? ''); }
    #load(chart: Vela, doc: unknown): void {
        const before = this.#muted;
        this.#muted = true;
        try { chart.drawings.fromJSON(doc ?? null); } finally { this.#muted = before; }
    }
    #show(chart: Vela): void {
        const key = this.#key(chart);
        if (this.#owner.get(chart) === key) return;
        this.#load(chart, this.#store.get(key));
        this.#owner.set(chart, key);
    }
    #changed(chart: Vela): void {
        if (this.#muted) return;
        const key = this.#key(chart);
        let doc = chart.drawings.toJSON() as unknown as Doc;
        if (this.#owner.get(chart) !== key) {
            // 切换途中、旧画线还没装回时就画了新线：合并，不能用半空的图覆盖已存内容。
            const saved = this.#store.get<Doc>(key);
            const ids = new Set(doc.drawings.map((d) => d.id));
            if (saved) doc = { ...saved, drawings: [...saved.drawings.filter((d) => !ids.has(d.id)), ...doc.drawings] };
            this.#load(chart, doc);
            this.#owner.set(chart, key);
        }
        this.#store.set(key, doc);
        this.apply(key, doc, chart);
    }
    /** 把某品种的画线放到所有正在显示它的图表上。 */
    apply(key: string, doc: unknown, except?: Vela): void {
        for (const [chart, owner] of this.#owner) if (chart !== except && owner === key) this.#load(chart, doc);
    }
    attach(chart: Vela): void {
        if (this.#owner.has(chart)) return;
        this.#owner.set(chart, null);
        const changed = () => this.#changed(chart);
        chart.on('drawing:replaced', ({ cause }) => {
            if (cause === 'symbol') this.#owner.set(chart, null); // 图已被清空，等待装入新品种
            else changed();
        });
        chart.on('drawing:created', changed);
        chart.on('drawing:edited', changed);
        chart.on('drawing:removed', changed);
        chart.on('drawing:history', changed);
        chart.on('drawing:groups', changed);
        chart.on('load:start', () => this.#show(chart));
        chart.on('market:changed', () => this.#show(chart));
        this.#show(chart);
    }
    keep(live: Set<Vela>): void { for (const c of this.#owner.keys()) if (!live.has(c)) this.#owner.delete(c); }
}
