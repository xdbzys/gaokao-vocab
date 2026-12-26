const { chromium } = require('playwright');
const path = require('path');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/CORS|ERR_FAILED|Failed to load resource|Access to fetch/i.test(m.text())) errors.push('console.error: ' + m.text()); });

  // 注入原生桥接桩，使 isNativeApp=true（版本更新中心才显示）
  await page.addInitScript(() => {
    window.NativeFS = { readText: () => null, writeText: () => {}, exists: () => false };
    window.NativeVersion = { versionCode: () => 329, versionName: () => '2.97.0' };
    window.NativeClipboard = { copy: () => {} };
  });

  const file = 'file://' + path.resolve('dist/index.html');
  await page.goto(file, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);

  const pass = [], fail = [];
  const T = (name, cond, extra='') => (cond ? pass : fail).push(name + (extra ? ' | ' + extra : ''));

  // 1) 应用挂载
  const rootChildren = await page.locator('#root').locator('> *').count();
  T('App 挂载', rootChildren > 0, 'root 子元素 ' + rootChildren);

  // 2) 进入「我的」页
  const meTab = page.getByRole('button', { name: /我的/ });
  const meCount = await meTab.count();
  T('我的 tab 存在', meCount > 0, 'count=' + meCount);
  if (meCount > 0) { await meTab.first().click(); await page.waitForTimeout(600); }

  // 3) 版本更新中心 / 更新日志按钮
  const logBtn = page.getByRole('button', { name: /更新日志/ });
  const logCount = await logBtn.count();
  T('更新日志按钮可见', logCount > 0, 'count=' + logCount);
  if (logCount > 0) {
    await logBtn.first().click();
    await page.waitForTimeout(600);
    // 4) 弹窗出现
    const card = page.locator('.fullLogCard');
    T('更新日志弹窗出现', await card.count() > 0);
    // 5) 渲染版本条目（内联最近24版）
    const rels = await page.locator('.fullLogRel').count();
    T('渲染版本块 >= 20', rels >= 20, '实际 ' + rels);
    // 6) 渲染条目
    const items = await page.locator('.fullLogItem').count();
    T('渲染条目 >= 60', items >= 60, '实际 ' + items);
    // 7) 含版本号文本
    const txt = await card.innerText().catch(()=> '');
    T('弹窗含 v2.96.0', txt.includes('v2.96.0'));
    T('弹窗含用户向文案', txt.includes('关联词') || txt.includes('词库') || txt.includes('语音'));
    // 8) 不含技术黑话
    T('弹窗无 ρ/HK-SHAO 技术黑话', !txt.includes('HK-SHAO') && !txt.includes('ρ=') && !txt.includes('versionCode'));
    // 9) 关闭
    const closeBtn = page.locator('.fullLogCard .tipOk');
    if (await closeBtn.count() > 0) { await closeBtn.click(); await page.waitForTimeout(300); }
    T('弹窗可关闭', await page.locator('.fullLogCard').count() === 0);
  }

  T('无 JS 报错', errors.length === 0, errors.slice(0,3).join(' ; '));

  console.log('\n=== PASS (' + pass.length + ') ===');
  pass.forEach(x => console.log('  ✓ ' + x));
  if (fail.length) { console.log('\n=== FAIL (' + fail.length + ') ==='); fail.forEach(x => console.log('  ✗ ' + x)); }
  await browser.close();
  process.exit(fail.length ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(2); });
