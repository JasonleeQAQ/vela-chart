"""用法：BASE=http://127.0.0.1:18095 APP_PASSWORD=... python3 test/e2e.py（只能对测试库运行，会写入数据）"""
import os, json, sys
from playwright.sync_api import sync_playwright
BASE, PW = os.environ['BASE'], os.environ['APP_PASSWORD']
SHOT = os.environ.get('SHOT', '/tmp')
def ok(name, cond, extra=''):
    print(('PASS ' if cond else 'FAIL ') + name, extra, flush=True)
    if not cond: sys.exit(1)
def login(ctx):
    p = ctx.new_page(); p.errs = []
    p.on('pageerror', lambda e: p.errs.append(str(e)))
    p.on('console', lambda m: p.errs.append(m.text) if m.type == 'error' and '401' not in m.text and '409' not in m.text else None)
    p.goto(BASE); p.wait_for_selector('.login input, .vela-workspace')
    if p.query_selector('.login input'):
        p.fill('.login input', PW); p.click('.login button')
    ready(p); return p
def ready(p):
    p.wait_for_function('window.__vela && __vela.ws.cells().every(c=>c.chart)', timeout=30000)
    p.evaluate('Promise.all(__vela.ws.cells().map(c=>c.chart.ready()))'); p.wait_for_timeout(500)
def go(p, sym, i=0):
    p.evaluate('([s,i])=>__vela.ws.cells()[i].chart.setMarket({symbol:s})', ['bitget:'+sym, i]); p.wait_for_timeout(1500)
def draw(p, price, i=0):
    p.evaluate('([v,i])=>{const c=__vela.ws.cells()[i].chart;c.drawings.add("hline",{anchors:[{time:Date.now()-36e5,price:v}]})}', [price, i])
def lines(p, i=0):
    return p.evaluate('i=>__vela.ws.cells()[i].chart.drawings.toJSON().drawings.map(d=>d.anchors[0].price).sort((a,b)=>a-b)', i)
def settle(p): p.evaluate('__vela.store.settle()')
with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.environ.get('CHROME'), args=['--no-sandbox', '--use-gl=swiftshader'])
    A = b.new_context(viewport={'width': 1400, 'height': 850}); p = login(A)
    ok('默认打开 BTC 合约', 'BTCUSDT.P' in p.evaluate('__vela.ws.chart.market.symbol'))
    draw(p, 50001); go(p, 'BTCUSDT'); ok('现货看不到合约的线', lines(p) == [], lines(p))
    draw(p, 40001); draw(p, 40002); go(p, 'ETHUSDT.P'); ok('ETH 合约为空', lines(p) == []); draw(p, 3001)
    go(p, 'BTCUSDT.P'); ok('切回合约恢复', lines(p) == [50001], lines(p))
    go(p, 'BTCUSDT'); ok('切回现货恢复', lines(p) == [40001, 40002], lines(p))
    p.evaluate('__vela.ws.chart.setMarket({timeframe:"240"})'); p.wait_for_timeout(1500)
    ok('换周期画线不丢', lines(p) == [40001, 40002])
    for s in ['BTCUSDT.P', 'ETHUSDT.P', 'BTCUSDT', 'BTCUSDT.P', 'ETHUSDT.P', 'BTCUSDT.P']:
        p.evaluate('s=>{__vela.ws.chart.setMarket({symbol:s})}', 'bitget:'+s); p.wait_for_timeout(60)
    p.wait_for_timeout(2500); ok('快速连切不串线', lines(p) == [50001], lines(p))
    p.evaluate('()=>{const c=__vela.ws.chart;c.setMarket({symbol:"bitget:BTCUSDT"});c.drawings.add("hline",{anchors:[{time:Date.now()-36e5,price:40003}]})}')
    p.wait_for_timeout(2500); ok('切换途中画线会合并', lines(p) == [40001, 40002, 40003], lines(p))
    settle(p); p.reload(); ready(p); ok('刷新后恢复', lines(p) == [40001, 40002, 40003], lines(p))
    ok('刷新后周期保留', p.evaluate('__vela.ws.chart.market.timeframe') == '240')
    B = b.new_context(viewport={'width': 1200, 'height': 800}); q = login(B)
    ok('换设备能看到', lines(q) == [40001, 40002, 40003]); go(q, 'BTCUSDT.P'); ok('换设备合约也在', lines(q) == [50001])
    q.close(); go(p, 'BTCUSDT.P')
    # 冲突：C 改过之后，旧页面 p 再改
    C = b.new_context(); r = login(C); go(r, 'BTCUSDT.P'); draw(r, 50002); settle(r)
    draw(p, 50003); p.wait_for_selector('#notice:not([hidden]) button', timeout=8000)
    ok('冲突有提示', 'BTCUSDT.P 的画线' in p.inner_text('#notice'), p.inner_text('#notice')[:40])
    while p.is_visible('#notice button'): p.click('#notice button >> nth=0'); p.wait_for_timeout(600)
    ok('选对方的后内容正确', lines(p) == [50001, 50002], lines(p)); r.close()
    # 多图
    p.evaluate('__vela.ws.setLayout("2h")'); p.wait_for_timeout(1500); go(p, 'BTCUSDT.P', 0); go(p, 'BTCUSDT', 1)
    ok('分屏现货合约互不影响', lines(p, 0) == [50001, 50002] and lines(p, 1) == [40001, 40002, 40003], [lines(p, 0), lines(p, 1)])
    go(p, 'BTCUSDT.P', 1); draw(p, 50004, 0); p.wait_for_timeout(300); ok('同品种两图同步', lines(p, 1) == [50001, 50002, 50004], lines(p, 1))
    p.keyboard.press('Escape'); settle(p)
    # Pine
    def pine(name, src):
        p.click('text=Pine 编辑器'); p.fill('dialog.pine input', name); p.fill('dialog.pine textarea', src); p.click('text=保存并添加到图表')
    pine('坏脚本', '//@version=6\nindicator("x")\nplot(ta.nope(close))')
    p.wait_for_function('document.querySelector("dialog.pine output").value.startsWith("运行失败")', timeout=20000); ok('错误脚本有报错', True, p.eval_on_selector('dialog.pine output', 'e=>e.value')[:80])
    p.click('dialog.pine >> text=关闭')
    pine('测试策略', '//@version=6\nstrategy("S", overlay=true)\nf=ta.ema(close,9)\ns=ta.ema(close,21)\nd=request.security(syminfo.tickerid,"D",close)\nif ta.crossover(f,s)\n    strategy.entry("L",strategy.long)\nif ta.crossunder(f,s)\n    strategy.close("L")\nplot(f)\nplot(d)')
    p.wait_for_selector('dialog.pine', state='detached', timeout=30000); ready(p); p.wait_for_timeout(2500)
    names = 'JSON.stringify(__vela.ws.getState().charts.map(c=>c.indicators.manifest))'
    ok('策略脚本已挂载', '测试策略' in p.evaluate(names), p.evaluate(names))
    settle(p); p.wait_for_timeout(800); p.reload(); ready(p); p.wait_for_timeout(2500)
    ok('刷新后脚本仍在', '测试策略' in p.evaluate(names)); ok('刷新后分屏画线仍在', lines(p, 0) == [50001, 50002, 50004], lines(p, 0))
    p.screenshot(path=SHOT + '/vela.png'); errs = [e for e in p.errs if 'ta.nope' not in e]; ok('页面无报错', not errs, errs[:5]); b.close()
print('全部通过')
