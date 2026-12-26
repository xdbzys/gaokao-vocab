const { chromium } = require('playwright');
const path = require('path');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('file://' + path.resolve('gaokao-vocab-site/gaokao-vocab-site.html'), { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const pass=[], fail=[];
  const T=(n,c,e='')=> (c?pass:fail).push(n+(e?' | '+e:''));
  const items = await page.locator('#changelogList .changelog-item').count();
  T('官网渲染版本数 >= 60', items >= 60, '实际 ' + items);
  const lis = await page.locator('#changelogList .changelog-item li').count();
  T('官网渲染条目 >= 180', lis >= 180, '实际 ' + lis);
  const first = await page.locator('#changelogList .changelog-item').first().innerText().catch(()=> '');
  T('首条为 v2.97.0 区块前的 v2.96.0(内联最新)', first.includes('2.96') || first.includes('2.97'), first.slice(0,30));
  const body = await page.locator('#changelogList').innerText();
  T('官网无技术黑话', !body.includes('HK-SHAO') && !body.includes('ρ=') && !body.includes('versionCode'));
  T('官网无 JS 报错', errors.length===0, errors.slice(0,2).join(';'));
  console.log('\n=== 官网 PASS ('+pass.length+') ===');
  pass.forEach(x=>console.log('  ✓ '+x));
  if(fail.length){console.log('\n=== 官网 FAIL ('+fail.length+') ===');fail.forEach(x=>console.log('  ✗ '+x));}
  await browser.close();
  process.exit(fail.length?1:0);
})().catch(e=>{console.error(e);process.exit(2);});
