// 服务器存储：每个键独立带版本号，冲突时停下来问用户，不静默覆盖。
type Entry = { value: unknown; rev: number };
type Hooks = { conflict(key: string, resolve: (useServer: boolean) => void): void; remote(key: string, value: unknown): void; status(problem: string | null): void; unauthorized(): void };

export class Store {
    #data = new Map<string, Entry>();
    #dirty = new Set<string>();
    #busy = new Set<string>();
    #blocked = new Set<string>();
    #timers = new Map<string, ReturnType<typeof setTimeout>>();
    #hooks: Hooks;
    constructor(hooks: Hooks) { this.#hooks = hooks; }

    async load(): Promise<boolean> {
        const res = await fetch('/api/all');
        if (res.status === 401) return false;
        if (!res.ok) throw new Error(`读取失败 ${res.status}`);
        this.#data = new Map(Object.entries((await res.json()) as Record<string, Entry>));
        return true;
    }
    get<T>(key: string): T | undefined { return this.#data.get(key)?.value as T | undefined; }
    get pending(): boolean { return this.#dirty.size > 0 || this.#busy.size > 0; }

    set(key: string, value: unknown): void {
        const cur = this.#data.get(key);
        if (cur && JSON.stringify(cur.value) === JSON.stringify(value)) return;
        this.#data.set(key, { value, rev: cur?.rev ?? 0 });
        this.#dirty.add(key);
        this.#schedule(key, 400);
    }
    #schedule(key: string, ms: number): void {
        clearTimeout(this.#timers.get(key));
        this.#timers.set(key, setTimeout(() => void this.#push(key), ms));
    }
    flush(): void { for (const k of this.#dirty) void this.#push(k, true); }
    async settle(): Promise<void> {
        this.flush();
        for (let i = 0; i < 100 && this.pending && !this.#blocked.size; i++) await new Promise((r) => setTimeout(r, 50));
    }

    async #push(key: string, leaving = false): Promise<void> {
        if (this.#busy.has(key) || this.#blocked.has(key) || !this.#dirty.has(key)) return;
        const { value, rev } = this.#data.get(key)!;
        const body = JSON.stringify({ value, rev });
        this.#dirty.delete(key);
        this.#busy.add(key);
        try {
            const res = await fetch(`/api/kv/${encodeURIComponent(key)}`, {
                method: 'PUT', body, headers: { 'content-type': 'application/json' },
                keepalive: leaving && new Blob([body]).size < 60_000, // 浏览器对 keepalive 请求有 64KB 上限
            });
            if (res.status === 401) { this.#dirty.add(key); return this.#hooks.unauthorized(); }
            const out = (await res.json()) as { rev: number; value?: unknown; retry?: boolean };
            if (res.ok) { this.#data.get(key)!.rev = out.rev; this.#hooks.status(null); }
            else if (res.status === 409 && !out.retry) this.#conflict(key, out as Entry, JSON.stringify(value));
            else throw new Error(String(res.status));
        } catch {
            this.#dirty.add(key);
            this.#hooks.status('暂时无法保存到服务器，正在重试，请先不要关闭页面');
            this.#schedule(key, 3000);
        } finally {
            this.#busy.delete(key);
            if (this.#dirty.has(key) && !this.#blocked.has(key)) this.#schedule(key, 3000);
        }
    }

    #conflict(key: string, server: Entry, sent: string): void {
        const mine = this.#data.get(key)!;
        // 上次其实已保存、只是响应丢了：直接沿用新版本号。
        if (JSON.stringify(server.value) === sent) { mine.rev = server.rev; return; }
        this.#blocked.add(key);
        this.#hooks.conflict(key, (useServer) => {
            this.#blocked.delete(key);
            if (useServer) {
                this.#dirty.delete(key);
                this.#data.set(key, server);
                this.#hooks.remote(key, server.value);
            } else {
                this.#data.get(key)!.rev = server.rev;
                this.#dirty.add(key);
                this.#schedule(key, 0);
            }
        });
    }

    /** 回到页面时拉取其他设备的改动；本机有未保存改动的键不动。 */
    async refresh(): Promise<void> {
        const res = await fetch('/api/all').catch(() => null);
        if (res?.status === 401) return this.#hooks.unauthorized();
        if (!res?.ok) return;
        for (const [key, e] of Object.entries((await res.json()) as Record<string, Entry>)) {
            if (this.#dirty.has(key) || this.#busy.has(key) || this.#blocked.has(key)) continue;
            if (e.rev <= (this.#data.get(key)?.rev ?? 0)) continue;
            this.#data.set(key, e);
            this.#hooks.remote(key, e.value);
        }
    }
}
