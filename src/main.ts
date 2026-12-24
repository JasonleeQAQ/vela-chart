import type { Vela } from '@luxalgo/vela';
import { registerLocale, registerWidgetAction } from '@luxalgo/vela/plugin';
import zh from '@luxalgo/vela/locales/zh-Hans';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { PineWorkerEngine } from '@luxalgo/vela-pinets';
import { BitgetProvider } from './bitget.ts';
import { DrawingBook } from './drawings.ts';
import { Store } from './store.ts';

type Script = { name: string; script: string };
type State = ReturnType<VelaWorkspace['getState']>;
const app = document.querySelector<HTMLElement>('#app')!;
const notice = document.querySelector<HTMLElement>('#notice')!;
registerLocale(zh);

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
    const n = document.createElement(tag);
    Object.assign(n, props);
    n.append(...kids);
    return n;
};

let ws: VelaWorkspace | null = null;
const conflicts: { key: string; resolve: (useServer: boolean) => void }[] = [];
let problem: string | null = null;
function drawNotice(): void {
    const c = conflicts[0];
    notice.hidden = !c && !problem;
    if (!c) return notice.replaceChildren(problem ?? '');
    const what = c.key === 'workspace' ? '图表布局' : c.key === 'scripts' ? 'Pine 脚本库' : `${c.key.replace('draw:BITGET:', '')} 的画线`;
    const pick = (useServer: boolean) => () => { conflicts.shift(); drawNotice(); c.resolve(useServer); };
    notice.replaceChildren(`另一台设备或标签页改过${what}，要保留哪一份？`,
        el('button', { textContent: '用对方的', onclick: pick(true) }), el('button', { textContent: '保留我的', onclick: pick(false) }));
}

const store = new Store({
    conflict: (key, resolve) => { conflicts.push({ key, resolve }); drawNotice(); },
    status: (p) => { problem = p; drawNotice(); },
    unauthorized: () => { problem = '登录已过期，请在新标签页重新登录后回到这里'; drawNotice(); },
    remote: (key, value) => {
        if (key.startsWith('draw:')) book.apply(key, value);
        else mount();
    },
});
const book = new DrawingBook(store);
const scripts = (): Script[] => store.get<Script[]>('scripts') ?? [];

/** 布局里不存画线，画线只以“按品种”的那份为准。 */
const snapshot = (w: VelaWorkspace): State => {
    const s = w.getState();
    return { ...s, charts: s.charts.map(({ drawings: _, ...c }) => c) } as State;
};
const saveLayout = (): void => { if (ws) store.set('workspace', snapshot(ws)); };

function mount(state: State | undefined = store.get<State>('workspace')): void {
    const old = ws;
    ws = null;
    old?.destroy();
    app.replaceChildren();
    const w = new VelaWorkspace(app, {
        layout: '1', symbol: 'bitget:BTCUSDT.P', timeframe: '60', live: true, theme: 'dark', locale: 'zh-Hans',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        timeframes: ['1', '5', '15', '30', '60', '120', '240', 'D', 'W', 'M'],
        providers: { bitget: () => new BitgetProvider() },
        engines: { pine: () => new PineWorkerEngine() },
        indicators: scripts().map((s) => ({ ...s, language: 'pine', enabled: false, category: '我的 Pine 脚本' })),
        drawings: { clearOnSymbolChange: true },
        persist: 'workspace',
        storage: { get: () => (state ? JSON.stringify(state) : null), set: () => {} },
    });
    ws = w;
    const attachAll = () => {
        const live = new Set<Vela>(w.cells().map((c) => c.chart));
        book.keep(live);
        live.forEach((c) => book.attach(c));
    };
    attachAll();
    w.on('cell:created', attachAll);
    w.on('state:changed', () => {
        if (ws !== w) return;
        // 同品种画线由 DrawingBook 统一同步；Vela 自带的联动会复制出重复的线。
        if (w.sync.state().drawings) w.sync.set('drawings', false);
        saveLayout();
    });
    Object.assign(window, { __vela: { ws: w, store } });
}

const TEMPLATE = `//@version=6\nindicator("我的指标", overlay=true)\nplot(ta.ema(close, 20), "EMA 20", color.orange)\n`;
function openPine(): void {
    let editing: string | null = null;
    const list = el('ul');
    const name = el('input', { placeholder: '脚本名称', required: true, maxLength: 80 });
    const code = el('textarea', { spellcheck: false, value: TEMPLATE });
    const out = el('output');
    const dlg = el('dialog', { className: 'pine' });
    const draw = () => list.replaceChildren(
        el('li', {}, el('button', { type: 'button', textContent: '＋ 新建脚本', onclick: () => { editing = null; name.value = ''; code.value = TEMPLATE; out.value = ''; } })),
        ...scripts().map((s) => el('li', {}, el('button', { type: 'button', textContent: s.name, onclick: () => { editing = s.name; name.value = s.name; code.value = s.script; out.value = ''; } }))));
    const run = async () => {
        const title = name.value.trim();
        if (!title || !ws) return void (out.value = '请先填写脚本名称');
        if (title !== editing && scripts().some((s) => s.name === title)) return void (out.value = '已有同名脚本，请换个名称');
        out.value = '正在编译…';
        const res = await ws.chart.runIndicator(code.value, { language: 'pine' });
        if (!res.ok) return void (out.value = `运行失败：${res.error?.message ?? '未知错误'}`);
        res.handle?.remove();
        // 写入脚本库并按名称挂到当前图表，参数和显示状态随布局保存。
        const state = snapshot(ws);
        const nameOf = (e: string | { name: string }) => (typeof e === 'string' ? e : e.name);
        for (const c of state.charts) {
            const ind = (c.indicators ??= { manifest: [], natives: [] } as never) as { manifest: (string | { name: string })[] };
            if (editing) ind.manifest = ind.manifest.map((e) => (nameOf(e) !== editing ? e : typeof e === 'string' ? title : { ...e, name: title }));
            if (c.id === state.activeCellId && !ind.manifest.some((e) => nameOf(e) === title)) ind.manifest.push(title);
        }
        const next = { name: title, script: code.value };
        store.set('scripts', editing ? scripts().map((s) => (s.name === editing ? next : s)) : [...scripts(), next]);
        store.set('workspace', state);
        dlg.close();
        mount(state);
    };
    const del = () => {
        if (!editing || !confirm(`删除脚本“${editing}”？`)) return;
        store.set('scripts', scripts().filter((s) => s.name !== editing));
        dlg.close();
        mount(ws ? snapshot(ws) : undefined);
        saveLayout();
    };
    code.addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); code.setRangeText('    ', code.selectionStart, code.selectionEnd, 'end'); } });
    dlg.append(el('form', { onsubmit: (e) => { e.preventDefault(); void run(); } }, list, name, code, out, el('div', { className: 'row' },
        el('button', { textContent: '保存并添加到图表' }), el('button', { type: 'button', textContent: '删除脚本', onclick: del }), el('button', { type: 'button', textContent: '关闭', onclick: () => dlg.close() }))));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    draw();
    dlg.showModal();
}
registerWidgetAction({ id: 'pine.editor', target: 'topbar', label: 'Pine 编辑器', align: 'left', mobile: 'menu', run: openPine });

function showLogin(): void {
    const pw = el('input', { type: 'password', placeholder: '访问密码', autocomplete: 'current-password', required: true });
    const msg = el('div');
    app.replaceChildren(el('form', {
        className: 'login',
        onsubmit: async (e) => {
            e.preventDefault();
            const res = await fetch('/api/login', { method: 'POST', body: JSON.stringify({ password: pw.value }) }).catch(() => null);
            if (res?.ok) return void start();
            msg.textContent = res ? ((await res.json()) as { error: string }).error : '网络错误';
        },
    }, el('strong', { textContent: 'Vela 看盘' }), pw, el('button', { textContent: '登录' }), msg,
        el('a', { href: 'https://github.com/JasonleeQAQ/vela-chart', textContent: '源代码（AGPL-3.0）', style: 'color:#7d8597' } as never)));
    pw.focus();
}
async function start(): Promise<void> {
    try { if (await store.load()) mount(); else showLogin(); }
    catch (e) { app.replaceChildren(el('div', { className: 'login' }, `无法连接服务器：${(e as Error).message}`, el('button', { textContent: '重试', onclick: () => void start() }))); }
}
addEventListener('pagehide', () => { saveLayout(); store.flush(); });
addEventListener('beforeunload', (e) => { if (store.pending) { store.flush(); e.preventDefault(); } });
document.addEventListener('visibilitychange', () => {
    if (!ws) return;
    if (document.visibilityState === 'hidden') { saveLayout(); store.flush(); } else void store.refresh();
});
void start();
