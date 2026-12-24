import assert from 'node:assert/strict';
import { BitgetProvider, aggregate } from '../src/bitget.ts';
const p = new BitgetProvider();
const step: Record<string, number> = { '1': 6e4, '60': 36e5, '120': 72e5, '240': 144e5, D: 864e5 };
const list = await p.listSymbols();
for (const t of ['BTCUSDT', 'BTCUSDT.P', 'ETHUSDT', 'ETHUSDT.P']) assert(list.some((s) => s.ticker === t), `${t} 不在列表`);
console.log('品种', list.length, '现货', list.filter((s) => !s.ticker.endsWith('.P')).length);
for (const t of ['BTCUSDT', 'BTCUSDT.P']) {
    console.log(t, JSON.stringify(await p.getSymbolInfo(t)));
    for (const [tf, ms] of Object.entries(step)) {
        const n = tf === '60' ? 2500 : 300;
        const b = await p.getBars(t, tf, { limit: n });
        assert.equal(b.length, n, `${t} ${tf} 数量 ${b.length}`);
        const gaps = b.slice(1).filter((x, i) => x.time - b[i]!.time !== ms).length;
        console.log(t, tf, b.length, '根，断档', gaps, '最新收盘', b.at(-1)!.close);
        assert.equal(gaps, 0);
    }
    const to = 1_700_000_000_000;
    const r = await p.getBars(t, '60', { from: to - 500 * 36e5, to });
    assert(r.length === 500 && r[0]!.time >= to - 500 * 36e5 && r.at(-1)!.time <= to, `区间 ${r.length}`);
}
const s = await p.getBars('BTCUSDT', '60', { limit: 1 }), f = await p.getBars('BTCUSDT.P', '60', { limit: 1 });
assert.notEqual(s[0]!.volume, f[0]!.volume);
assert.equal(aggregate([{ time: 0, open: 1, high: 2, low: 1, close: 2, volume: 1 }, { time: 36e5, open: 2, high: 5, low: 0, close: 3, volume: 2 }], 72e5)[0]!.volume, 3);
await Promise.all(['BTCUSDT', 'BTCUSDT.P'].map((t) => new Promise<void>((ok, no) => {
    const timer = setTimeout(() => no(new Error(`${t} 无实时推送`)), 20_000);
    let n = 0;
    const off = p.subscribe(t, '1', (b) => { if (++n === 3) { clearTimeout(timer); off(); console.log(t, '实时推送正常', b.close); ok(); } });
})));
console.log('全部通过');
process.exit(0);
