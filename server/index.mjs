// 单进程：静态网页 + 登录 + 画线/布局/脚本存储（MySQL）。
import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import mysql from 'mysql2/promise';

const need = (k) => process.env[k] || (console.error(`缺少环境变量 ${k}`), process.exit(1));
const PASSWORD = need('APP_PASSWORD');
const SECRET = need('SESSION_SECRET');
const DIST = process.env.DIST_DIR || new URL('../dist', import.meta.url).pathname;
const PORT = Number(process.env.PORT || 8080);
const MAX_BODY = 8 * 1024 * 1024;
const SESSION_MS = 30 * 864e5;
const KEY_RE = /^(workspace|scripts|draw:[A-Z0-9_.:-]{1,80})$/;

const db = mysql.createPool({
    host: need('DB_HOST'), user: need('DB_USER'), password: need('DB_PASSWORD'), database: need('DB_NAME'),
    connectionLimit: 4, charset: 'utf8mb4',
    // 固定 MySQL 自签 CA：连接加密，且只信任这一台数据库。
    ssl: { ca: Buffer.from(need('DB_CA_B64'), 'base64').toString(), rejectUnauthorized: true },
});
await db.query(`CREATE TABLE IF NOT EXISTS kv (
    k VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, v LONGTEXT NOT NULL, rev INT UNSIGNED NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) DEFAULT CHARSET=utf8mb4`);
await db.query(`CREATE TABLE IF NOT EXISTS kv_history (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, k VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    v LONGTEXT NOT NULL, rev INT UNSIGNED NOT NULL, saved_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, KEY (k, id)) DEFAULT CHARSET=utf8mb4`);

const digest = (s) => createHash('sha256').update(s).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const sign = (exp) => createHmac('sha256', SECRET).update(`${exp}:${PASSWORD}`).digest('base64url');
const authed = (req) => {
    const [exp, mac] = (/(?:^|;\s*)vela_session=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '').split('.');
    return Boolean(mac) && Number(exp) > Date.now() && same(mac, sign(exp));
};
const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
};
async function readJson(req, max) {
    const parts = [];
    let size = 0;
    for await (const c of req) {
        if ((size += c.length) > max) throw Object.assign(new Error('内容过大'), { status: 413 });
        parts.push(c);
    }
    try { return JSON.parse(Buffer.concat(parts).toString()); } catch { throw Object.assign(new Error('格式错误'), { status: 400 }); }
}

// 按访客 IP 限流（反代写入 X-Real-IP），避免别人试错把所有人锁在外面。
const fails = new Map();
async function login(req, res) {
    const now = Date.now();
    const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
    for (const [k, f] of fails) if (now - f.at > 10 * 60_000) fails.delete(k);
    if ((fails.get(ip)?.n ?? 0) >= 20) return send(res, 429, { error: '尝试次数过多，请 10 分钟后再试' });
    const { password } = (await readJson(req, 4096)) ?? {};
    if (typeof password !== 'string' || !same(password, PASSWORD)) {
        fails.set(ip, { n: (fails.get(ip)?.n ?? 0) + 1, at: now });
        return send(res, 401, { error: '密码错误' });
    }
    const exp = String(now + SESSION_MS);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    send(res, 200, { ok: true }, { 'set-cookie': `vela_session=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}` });
}

// 版本号不一致时返回 409 和服务器上的最新内容，绝不静默覆盖。
async function save(key, value, rev) {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [[cur]] = await conn.query('SELECT v, rev FROM kv WHERE k = ? FOR UPDATE', [key]);
        if ((cur?.rev ?? 0) !== rev) {
            await conn.rollback();
            return { status: 409, body: { value: cur ? JSON.parse(cur.v) : null, rev: cur?.rev ?? 0 } };
        }
        const text = JSON.stringify(value);
        if (cur) {
            // 每 10 分钟最多留一份旧版本，每个键保留最近 30 份，用于误删恢复。
            const [[h]] = await conn.query('SELECT 1 AS hit FROM kv_history WHERE k = ? AND saved_at > NOW() - INTERVAL 10 MINUTE LIMIT 1', [key]);
            if (!h) {
                await conn.query('INSERT INTO kv_history (k, v, rev) VALUES (?, ?, ?)', [key, cur.v, cur.rev]);
                const [[old]] = await conn.query('SELECT id FROM kv_history WHERE k = ? ORDER BY id DESC LIMIT 1 OFFSET 30', [key]);
                if (old) await conn.query('DELETE FROM kv_history WHERE k = ? AND id <= ?', [key, old.id]);
            }
            await conn.query('UPDATE kv SET v = ?, rev = rev + 1 WHERE k = ?', [text, key]);
        } else await conn.query('INSERT INTO kv (k, v, rev) VALUES (?, ?, 1)', [key, text]);
        await conn.commit();
        return { status: 200, body: { rev: rev + 1 } };
    } catch (e) {
        await conn.rollback().catch(() => {});
        if (e.code === 'ER_DUP_ENTRY' || e.code === 'ER_LOCK_DEADLOCK') return { status: 409, body: { retry: true } };
        throw e;
    } finally { conn.release(); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png' };
async function serve(path, res) {
    const file = normalize(join(DIST, path === '/' ? 'index.html' : path));
    if (!file.startsWith(normalize(DIST) + sep)) return send(res, 404, { error: 'not found' });
    const body = await readFile(file).catch(() => null);
    if (!body) return send(res, 404, { error: 'not found' });
    res.writeHead(200, {
        'content-type': MIME[extname(file)] || 'application/octet-stream',
        'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'no-referrer',
    });
    res.end(body);
}

const server = createServer(async (req, res) => {
    try {
        const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        if (path === '/api/health') return await db.query('SELECT 1'), send(res, 200, { status: 'ok' });
        if (path === '/api/login' && req.method === 'POST') return await login(req, res);
        if (!path.startsWith('/api/')) return req.method === 'GET' ? await serve(path, res) : send(res, 405, { error: 'method' });
        if (!authed(req)) return send(res, 401, { error: '未登录' });
        if (path === '/api/all' && req.method === 'GET') {
            const [rows] = await db.query('SELECT k, v, rev FROM kv');
            return send(res, 200, Object.fromEntries(rows.map((r) => [r.k, { value: JSON.parse(r.v), rev: r.rev }])));
        }
        const key = path.startsWith('/api/kv/') ? path.slice(8) : '';
        if (KEY_RE.test(key) && req.method === 'PUT') {
            const { value, rev } = (await readJson(req, MAX_BODY)) ?? {};
            if (value === undefined || !Number.isInteger(rev) || rev < 0) return send(res, 400, { error: '参数错误' });
            const out = await save(key, value, rev);
            return send(res, out.status, out.body);
        }
        send(res, 404, { error: 'not found' });
    } catch (e) {
        if (!e.status) console.error(new Date().toISOString(), req.method, req.url, e.message);
        if (!res.headersSent) send(res, e.status || (e instanceof URIError ? 400 : 500), { error: e.status ? e.message : '服务器错误' });
        else res.destroy();
    }
});
server.listen(PORT, '0.0.0.0', () => console.log(`vela-chart 已启动 :${PORT}`));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => process.exit(0)); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); });
