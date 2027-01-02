import React, { useMemo, useState, useCallback, useEffect, useLayoutEffect, useRef, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor, Filesystem, Directory, Encoding } from './vendor/native-bridge';
import './styles.css';
import { adjToAdverbRules, comparativeRules, pastTenseRules, irregularVerbs, presentParticipleRules, nounPluralRules, posJudgeRules, wordFormationRules, trickyWordForms } from './vendor/wordTransformations';
import { CORE_MEANINGS } from './coreMeanings';
import { CORE_POS_TABLE, FAM_POS_TABLE } from './data/answer-pos';

import { SFX_CORRECT, SFX_WRONG } from './sfx';

/* v2.79.0：jszip（96KB）只在导入 pptx/docx 时用到，改为用时再 import，
   首屏不再为它付费。调用点在 extractPptxText / extractDocxText 里。 */

/* ============================
   v2.79.0 首屏瘦身：大体积数据改为「按需加载」
   ---------------------------------------------------------------
   旧版把 8 个词书的种子数据（约 900KB 源码）、wordEnrichment（666KB）、
   gaokaoMasterVocab（490KB）全部内联在单个 HTML 里，网页版产物 3.37MB /
   gzip 1MB，github.io 上光下载+解析就要 40s，用户看到的是白屏。
   现在分成三类：
     ① 每次都要的词库数据 → 独立 chunk，启动后后台并行下载（ensureBookData）
     ② 只有详情页/闪卡才用的 wordEnrichment → 首屏渲染完再拉（loadEnrichment）
     ③ 高考总汇词库的 6500 词 → 同样后台拉，到货后再挂进词库列表
   主包只留 React + 业务代码 + 核心释义，首屏 gzip ≈ 200KB。
   注意：App 的单文件产物（dist/index.html）走 build_html276.js，
   esbuild 会把所有 chunk 内联回单文件，App 行为与体积结构不受影响。
   ============================ */

/* ============================
   低版本 / 多设备兼容加固（Android 10 / MP5 / 翻译扫描笔等老 WebView）
   - localStorage 兜底：受限 WebView / 隐私模式禁用时自动降级为内存存储，避免白屏崩溃
   - 该加固在业务代码前执行，覆盖全文件所有 localStorage 读写
   - 设备能力探测结果挂到 window.__devCaps，供 UI 做友好提示（不影响功能）
   ============================ */
(function () {
  try {
    var ls = window.localStorage;
    if (ls && ls.getItem && ls.setItem) {
      var _g = ls.getItem.bind(ls), _s = ls.setItem.bind(ls), _r = ls.removeItem.bind(ls), _c = ls.clear.bind(ls);
      ls.getItem = function (k) { try { return _g(k); } catch (e) { return null; } };
      ls.setItem = function (k, v) { try { return _s(k, v); } catch (e) {} };
      ls.removeItem = function (k) { try { return _r(k); } catch (e) {} };
      ls.clear = function () { try { return _c(); } catch (e) {} };
    }
  } catch (e) {
    // localStorage 完全不可用：用内存对象兜底，保证应用仍可运行（仅不持久化）
    var _mem = {};
    var _store = {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(_mem, k) ? _mem[k] : null; },
      setItem: function (k, v) { _mem[k] = String(v); },
      removeItem: function (k) { delete _mem[k]; },
      clear: function () { _mem = {}; },
      key: function (i) { return Object.keys(_mem)[i] || null; }
    };
    Object.defineProperty(_store, 'length', { get: function () { return Object.keys(_mem).length; } });
    try { Object.defineProperty(window, 'localStorage', { value: _store, configurable: true }); } catch (e2) {}
  }
  try {
    window.__devCaps = {
      tts: ('speechSynthesis' in window) && typeof SpeechSynthesisUtterance !== 'undefined',
      wakeLock: ('wakeLock' in navigator) && !!(navigator.wakeLock && navigator.wakeLock.request),
      mediaSession: 'mediaSession' in navigator,
      localStorage: (function () { try { window.localStorage.setItem('__cap_test__', '1'); window.localStorage.removeItem('__cap_test__'); return true; } catch (e) { return false; } })()
    };
  } catch (e) {}
})();

/* ============================
   CDN 动态加载（避免 pdfjs/tesseract 的 import.meta 语法导致 SyntaxError）
   pdfjs-dist@6.x 和 tesseract.js@7.x 使用 import.meta，在 viteSingleFile
   打包到非 ES module 的 <script> 标签时会报 SyntaxError，导致整个 JS 不执行（蓝屏）。
   改为运行时从 CDN 动态加载，仅在用户使用 PDF/图片导入功能时加载。
   ============================ */
function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector('script[src="' + src + '"]')) { resolve(); return; }
    var s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = function() { reject(new Error('加载失败: ' + src)); };
    document.head.appendChild(s);
  });
}

var _pdfjsLib = null;
async function getPdfjs() {
  if (_pdfjsLib) return _pdfjsLib;
  await loadScript('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js');
  _pdfjsLib = window.pdfjsLib || window['pdfjs-dist'];
  if (_pdfjsLib && _pdfjsLib.GlobalWorkerOptions) {
    _pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }
  return _pdfjsLib;
}

var _tesseractCreateWorker = null;
async function getTesseractCreateWorker() {
  if (_tesseractCreateWorker) return _tesseractCreateWorker;
  await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.0.5/dist/tesseract.min.js');
  _tesseractCreateWorker = window.Tesseract ? window.Tesseract.createWorker : null;
  return _tesseractCreateWorker;
}

/* ============================
   APP 版本常量
   ============================ */
const APP_VERSION = '4.0.1';

// v3.1.0 内置更新日志改为按需加载（离线兜底），见挂载时的动态 import
let BUILTIN_CHANGELOG = [];
const CHANGELOG_TOTAL = 79;
// v2.91.0：页面基线版本号对齐线上清单（此前长期停留在 318，导致网页版
// 永远把远端判成「有新版本」）。真正装机版本仍以 NativeVersion 为准。
// v3.4.1 根因修复：此前 CI 每版只把 Bump 后的版本号写进构建产物（APK/清单），
// 从未提交回源码，导致本文件长期停在 328（v2.96），与线上清单 versionCode 永久脱节。
// 现与 APP_VERSION 严格对齐到同一版本；CI 新增「源码/清单版本一致性」门禁，
// 此后任何发版都必须三处（本文件 APP_VERSION_CODE、build.gradle、app-update.json）同步，
// 否则流水线直接失败，杜绝再次脱节。
const APP_VERSION_CODE = 396;
// v2.43.0 更新渠道修复：Gitee raw 大文件经常被 WAF/302 签名拦截导致"无法更新"
// 改为 GitHub Releases 直链优先（CI 每次构建自动上传），Gitee 与 Pages 作后备
// v2.72.1 下载主源修正：实测 jsDelivr 的 @master APK 会滞后（缓存最长 12 小时，
// 曾实测返回旧包 4,376,178 字节，而仓库内为 4,381,067 字节），用户会先白下 4MB 旧包；
// Gitee raw 实测 3 秒返回当前包（4,381,067 字节，与 Release 一致），故置于首位。
const APK_DOWNLOAD_SOURCES = [
  { name: 'Gitee 镜像（国内最快、随构建更新）', url: 'https://gitee.com/xdbzys/app/raw/master/gaokao-vocab.apk' },
  { name: 'jsDelivr CDN', url: 'https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/gaokao-vocab.apk' },
  { name: 'GitHub Releases', url: 'https://github.com/xdbzys/gaokao-vocab/releases/latest/download/app-release.apk' },
];
// 内置更新服务器地址
const GITEE_OWNER = 'xdbzys';
const GITEE_REPO = 'app';
const GITEE_BRANCH = 'master';
// 优先使用 Gitee raw 直链获取 JSON
const UPDATE_SERVER_RAW = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/raw/master/app-update.json`;
// 备用：Gitee API 方式
const UPDATE_SERVER_API = `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}/contents/app-update.json?ref=${GITEE_BRANCH}`;
// 添加时间戳防止 CDN 缓存
const UPDATE_SERVER_URL_CACHE = () => `${UPDATE_SERVER_RAW}?_t=${Date.now()}`;
// 正确检测原生APP：
// - 纯 WebView 容器：window.NativeFS 存在即为原生
// - Capacitor 容器（已弃用）：用 isNativePlatform 区分
// - Cordova 容器：window.cordova
const isNativeApp = !!(window.NativeFS)
  || (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform ? Capacitor.isNativePlatform() : false)
  || !!(window.cordova);

/* v2.76.0 第二套网页版（/app/ 子路径）：
   需求是「新网页版跟 App 一样，没有特殊的内容」，同时旧的网页版（根路径）保留不消失。
   两套页面共用同一份构建产物，用访问路径区分能力集合，避免维护两套源码：
   - 根路径 /            → 旧网页版：只保留浏览器可用的部分（历史行为不变）
   - /app/ 子路径        → 新网页版：与 App 一致，展示全部功能入口并给出网页端实现
   - file:// 或 assets   → 原生 App：isNativeApp 为真，与以前完全一致
   判定写成纯函数，便于单测（见 _isFullWebPath）。 */
function _isFullWebPath(pathname) {
  var p = String(pathname || '');
  return /(^|\/)app(\/(index\.html)?)?\/?$/.test(p);
}
const isFullWeb = !isNativeApp && (function () {
  try { return _isFullWebPath(window.location.pathname); } catch (e) { return false; }
})();
// 用 file:// 直接打开本地 HTML 时，fetch 相对路径会被 CORS 挡下；统一在这里判一次，
// 用 window.location（而不是裸 location）以兼容 jsdom 单测环境。
const isFileProtocol = (function () {
  try { return window.location.protocol === 'file:'; } catch (e) { return false; }
})();
// 「功能完整版」= 原生 App 或新网页版；原生专属能力（装 APK、系统通知）仍只用 isNativeApp 判定
const isFullApp = isNativeApp || isFullWeb;
/* v3.5.2：「李群雁专属版」= 根路径网页版（非原生 App、非 /app/ 普通网页版）。
   换头像 + 爱心进度条只在此版本提供；原生 App 与 /app/ 普通网页版退回 v3.5.0 行为
   （默认头像不可换、圆形进度条）。 */
const isExclusiveWeb = !isNativeApp && !isFullWeb;

/* 词性标记表（v2.76.0）：内置词库大量释义形如「a. 能干的, 能够的」「n. 能力；[经] 才能」，
   旧白名单漏了 a. 等标记，界面与朗读里就留下无意义的字母 "a"。
   这里集中一份词表，显示清洗、朗读清洗、选项抽取共用；边界锚定到空白或标点，
   不误伤 U.S.A. / e.g. 这类含点缩写。常量必须在词库初始化之前声明（builtInBooks 在模块加载期就会用到）。 */
/* v2.76.0 应用内提示（替代 alert）：
   旧实现用 window.alert，WebView 会给它套一个原生标题「网址为"file:///"的网页显示：」，
   既难看又暴露实现细节，长文本还会被截断（用户截图里的 MP3 保存提示就是这样）。
   这里改成 React 渲染的卡片：标题 + 等宽换行正文 + 关闭按钮，全部走应用主题样式。
   调用方不需要关心是否已挂载：未挂载时退化为控制台输出，不会阻塞流程。 */
let _appTipSink = null;
let _appTipTimer = null;
/* autoCloseMs > 0 时自动消失（用于「音量键开关」这类轻提示，避免挡住背诵页的按钮） */
function appTip(message, title, autoCloseMs) {
  var text = String(message == null ? '' : message);
  try {
    if (_appTipSink) { _appTipSink(text, title || '提示', autoCloseMs || 0); return; }
  } catch (e) {}
  try { console.log('[tip] ' + text); } catch (e) {}
}

/* v2.95.0：应用内确认 / 输入弹窗，替代 window.confirm / window.prompt。
   WebView 对 file:// 页面的原生 JS 弹窗会套「网址为"file://"的网页显示：」标题、
   系统绿色按钮与 favicon 裂图，与 App 风格完全不搭（用户反馈截图2）。
   模块级 sink 由 App 组件注入，渲染复用 .tipMask/.tipCard 主题。 */
let _inAppDialogSink = null;
// v2.96.0：语义化版本比较，仅当远端严格大于本地才提示更新，避免字符串比较把旧版本误报成新版本
function isNewerVersion(remote, local) {
  const parse = v => String(v || '').split('.').map(x => { const n = parseInt(x, 10); return isNaN(n) ? 0 : n; });
  const a = parse(remote), b = parse(local), L = Math.max(a.length, b.length);
  for (let i = 0; i < L; i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}
/* v3.9.0：更新清单可用性判定（纯函数，便于单测）。
   仅当 apkSize > 0 且 apkSha256 为 64 位十六进制时允许应用内下载；
   否则降级为打开下载页并提示「安装包尚未就绪」，避免下载到损坏/半成品包。 */
function isUsableApkManifest(info) {
  var d = info || {};
  var size = Number(d.apkSize);
  var sha = String(d.apkSha256 || '').trim();
  return isFinite(size) && size > 0 && /^[a-fA-F0-9]{64}$/.test(sha);
}
/* v3.9.0：更新失败结构化分类（纯函数），按阶段与原始错误信息给出差异化文案 */
function classifyUpdateFailure(stage, message) {
  var m = String(message || '');
  var s = String(stage || '');
  if (s === 'network' || /network|abort|timeout|fetch|Failed to fetch|连接失败|网络|HTTP 5\d\d/i.test(m)) {
    return { code: 'network', title: '网络不可达', hint: '请检查网络后重试；离线时仍可继续使用已下载的单词。' };
  }
  if (s === 'manifest' || /清单|manifest|versionCode|JSON|Unexpected token|bad manifest|数据格式/i.test(m)) {
    return { code: 'manifest', title: '清单校验失败', hint: '已尝试备用清单源；仍失败请前往官网下载。' };
  }
  if (s === 'verify' || /sha256|校验|hash|digest|签名不一致/i.test(m)) {
    return { code: 'verify', title: '校验失败', hint: '安装包校验未通过，已删除损坏文件并切换备用源重试。' };
  }
  if (s === 'permission' || /permission|权限|未知来源|REQUEST_INSTALL/i.test(m)) {
    return { code: 'permission', title: '无安装权限', hint: '请在系统设置中允许「安装未知应用」后重试。' };
  }
  if (s === 'download' || /下载失败|download fail|HTTP 4\d\d/i.test(m)) {
    return { code: 'download', title: '下载失败', hint: '已自动切换备用地址重试；请检查剩余存储空间。' };
  }
  if (s === 'install' || /install|安装|未生效/i.test(m)) {
    return { code: 'install', title: '安装失败', hint: '可能是取消了系统安装或被安全策略拦截，可清除缓存后重试。' };
  }
  return { code: 'unknown', title: '更新未完成', hint: '请重试，或前往官网下载安装包。' };
}
const WEB_APPLIED_VERSION_CODE_KEY = 'WEB_APPLIED_VERSION_CODE';

/* v3.9.0：新手引导与页面提示拆为按需 chunk（不占首屏 gzip 预算） */
const ByyOnboarding = lazy(function () {
  return import('./byy-guide').then(function (m) { return { default: m.ByyOnboarding }; });
});
const ByyTip = lazy(function () {
  return import('./byy-guide').then(function (m) { return { default: m.ByyTip }; });
});
const BYY_WRONG_EMPTY = { title: '还没有错词', hint: '答错和模糊的词会自动收进来，这里只刷错题。', btn: '去背诵' };
function ByyEmptyState({ title, hint, actionText, onAction }) {
  return (
    <div className="byyEmptyState">
      <div className="byyEmptyIcon" aria-hidden="true">○</div>
      <div className="byyEmptyTitle">{title}</div>
      {hint ? <div className="byyEmptyHint">{hint}</div> : null}
      {actionText && onAction ? <button type="button" className="byyEmptyBtn" onClick={onAction}>{actionText}</button> : null}
    </div>
  );
}
function confirmInApp(opts) {
  var o = opts || {};
  return new Promise(function (resolve) {
    var payload = {
      kind: 'confirm', title: o.title || '请确认',
      body: String(o.body == null ? '' : o.body),
      okText: o.okText || '确定', cancelText: o.cancelText || '取消',
      danger: !!o.danger, resolve: resolve
    };
    var done = false;
    try { if (_inAppDialogSink) { _inAppDialogSink(payload); done = true; } } catch (e) {}
    if (!done) resolve(false); /* 无渲染容器时保守拒绝，绝不误删数据 */
  });
}
function promptInApp(opts) {
  var o = opts || {};
  return new Promise(function (resolve) {
    var payload = {
      kind: 'prompt', title: o.title || '请输入',
      body: String(o.body == null ? '' : o.body),
      defaultValue: String(o.defaultValue == null ? '' : o.defaultValue),
      placeholder: o.placeholder || '',
      okText: o.okText || '确定', cancelText: o.cancelText || '取消',
      danger: false, resolve: resolve
    };
    var done = false;
    try { if (_inAppDialogSink) { _inAppDialogSink(payload); done = true; } } catch (e) {}
    if (!done) resolve(null);
  });
}

const POS_TAG_WORDS = 'vt|vi|v|n|adj|adv|ad|prep|pron|conj|interj|det|art|num|int|aux|modal|abbr|pl|sing|a';
const POS_TAG_RE = new RegExp('(^|[\\s，,；;、。！？：:（(“\"【】])(' + POS_TAG_WORDS + ')\\.\\s*', 'gi');

/* v2.78.0：释义里的三类历史脏数据（来自一部老词典），必须在入库时清掉。
   ① DOS 命令说明：「DOS内部命令:复制文件」  ② 缩略语展开：「计算机辅助教育」「BASIC语言」
   ③ 语法注释：「be 的现在分词」「bite 的过去式和过去分词」
   同样必须在词库初始化（builtInBooks）之前声明，否则 makeItem 取到 undefined。 */
const MEANING_JUNK_RE = /(DOS\s*(内部|外部)命令|计算机(辅助|工艺|生产|印刷|教学|排版|翻译|测试)?|BASIC语言|Internet网|局域网|载波检测|二进制数位|机内测试)/;
const MEANING_GRAMMAR_RE = /^[（(]?\s*[A-Za-z\u4e00-\u9fa5]{0,10}的(过去式|过去分词|现在分词|复数|第三人称单数|比较级|最高级)/;
// 同一部老词典还会把 DOS 时代的工具说明塞进释义末尾（"查看内存实用程序""串行线接口协议"）。
// 判定：以「程序 / 系统 / 协议」结尾的义项一律视为工具描述，只保留下面这几个真正常用的词。
const MEANING_TOOL_TAIL_RE = /(程序|系统|协议)$/;
const MEANING_TECH_RE = /(索引|机构|模块|接口|组件|程序|系统|协议|算法|编码|存储器|处理器|数据库)/;
const MEANING_TOOL_KEEP = { '程序': 1, '系统': 1, '编程序': 1, '应用程序': 1, '驱动程序': 1, '达成协议': 1, '生态系统': 1 };

// v2.67.0：本机「安装包」真实版本（PackageManager 读取）。
// 页面会被云端热更新抬高版本号，但原生功能只随 APK 更新 —— 两者不一致时
// 界面看起来是新的、功能却还是旧的。返回 0 表示该安装包早于 v2.67.0（无此桥接）。
function nativePkgVersionCode() {
  if (!isNativeApp) return -1;
  try {
    if (window.NativeVersion && typeof window.NativeVersion.versionCode === 'function') {
      const c = window.NativeVersion.versionCode();
      if (typeof c === 'number' && c > 0) return c;
    }
  } catch (e) {}
  return 0;
}
function nativePkgVersionName() {
  if (!isNativeApp) return '';
  try {
    if (window.NativeVersion && typeof window.NativeVersion.versionName === 'function') {
      return String(window.NativeVersion.versionName() || '');
    }
  } catch (e) {}
  return '';
}

/* ============================
   一、内置词库数据
   ============================ */





















/* ============================
   二、词根词缀数据
   ============================ */



// 情景记忆单词中文翻译补充（词库中可能缺失的词）
const sceneWordCn = {
  // 环境保护
  environment: '环境', pollution: '污染', sustainable: '可持续的', climate: '气候', carbon: '碳',
  renewable: '可再生的', ecosystem: '生态系统', conservation: '保护', emission: '排放', biodiversity: '生物多样性',
  // 人工智能与科技
  artificial: '人工的', intelligence: '智能', algorithm: '算法', automation: '自动化', innovation: '创新',
  digital: '数字的', robot: '机器人', data: '数据', virtual: '虚拟的', network: '网络',
  // 教育成长
  education: '教育', knowledge: '知识', curriculum: '课程', academic: '学术的', graduate: '毕业',
  scholarship: '奖学金', discipline: '纪律', potential: '潜力', inspire: '激励', achieve: '实现',
  // 传统文化
  traditional: '传统的', culture: '文化', heritage: '遗产', civilization: '文明', ancestor: '祖先',
  festival: '节日', custom: '习俗', ceremony: '仪式', ancient: '古老的', preserve: '保护',
  // 健康生活
  health: '健康', nutrition: '营养', exercise: '锻炼', mental: '心理的', balanced: '均衡的',
  diet: '饮食', psychological: '心理的', physical: '身体的', wellness: '健康', habit: '习惯',
  // 社会热点
  globalization: '全球化', diversity: '多样性', equality: '平等', poverty: '贫困', volunteer: '志愿者',
  community: '社区', justice: '正义', opportunity: '机会', challenge: '挑战', responsibility: '责任',
  // 海洋微塑料
  microplastic: '微塑料', ocean: '海洋', contaminate: '污染', filter: '过滤', solution: '解决方案',
  research: '研究', particle: '颗粒', tap: '自来水', reduce: '减少', chemical: '化学的',
  // 绿色出行
  bicycle: '自行车', commute: '通勤', emission: '排放', sustainable: '可持续的', infrastructure: '基础设施',
  convenient: '方便的', rental: '租赁', guide: '导游', explore: '探索', carbon: '碳',
  // 食物浪费
  waste: '浪费', consume: '消费', portion: '份量', leftover: '剩菜', ingredient: '原料',
  scrape: '刮掉', discard: '丢弃', nutrition: '营养', resource: '资源', awareness: '意识',
  // 中医文化
  traditional: '传统的', acupuncture: '针灸', veterinary: '兽医的', combine: '结合', treatment: '治疗',
  needle: '针', therapy: '疗法', effective: '有效的', recovery: '康复', cultural: '文化的',
  // 纸质阅读
  print: '印刷', digital: '数字的', screen: '屏幕', comprehension: '理解力', retain: '保留',
  focus: '专注', device: '设备', audiobook: '有声书', absorb: '吸收', preference: '偏好',
  // 城市花园
  urban: '城市的', garden: '花园', sprout: '发芽', seed: '种子', cultivate: '种植',
  harvest: '收获', organic: '有机的', community: '社区', volunteer: '志愿者', transform: '改变',
  // 志愿服务
  volunteer: '志愿者', hospital: '医院', tutor: '辅导', patient: '病人', dedicate: '奉献',
  compassion: '同情心', disadvantaged: '弱势的', inspire: '激励', resilience: '韧性', commitment: '承诺',
  // 热带雨林
  rainforest: '雨林', tropical: '热带的', species: '物种', medicine: '药物', deforest: '砍伐森林',
  biodiversity: '生物多样性', habitat: '栖息地', indigenous: '原住民的', conserve: '保护', irreplaceable: '不可替代的',
  // 老年人健康
  elderly: '老年人', aging: '衰老', physical: '身体的', mental: '心理的', companionship: '陪伴',
  isolated: '孤独的', program: '项目', engage: '参与', wellbeing: '福祉', dignity: '尊严',
  // 科学探索
  experiment: '实验', hypothesis: '假说', evidence: '证据', innovative: '创新的', breakthrough: '突破',
  discover: '发现', methodology: '方法论', analyze: '分析', conclusion: '结论', persist: '坚持'
};


/* v3.5.0 情景记忆：把整段英文/中文按句对齐切分，做到「中文直接显示在原文旁边」。
   难点：英文缩写(Dr./Mr./e.g. 等)的句点不能切；中文引号在句号后会被单独切成一句。 */
var SCENE_EN_ABBREV = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Fig|approx)\.$/i;
function splitSceneEn(text) {
  var parts = String(text || '').split(/(\s+)/);
  var sents = [], cur = '';
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i];
    cur += p;
    if (/[.!?]["'）)]?\s*$/.test(p)) {
      var probe = cur.trim();
      var next = (parts[i + 1] || '').trim();
      if (SCENE_EN_ABBREV.test(probe)) continue;                 // 缩写结尾不切
      if (next && /^[a-z]/.test(next) && !/^[a-z]+\.$/.test(probe)) continue; // 句号后接小写，多半为缩写
      sents.push(probe); cur = '';
    }
  }
  if (cur.trim()) sents.push(cur.trim());
  return sents;
}
function splitSceneZh(text) {
  var arr = String(text || '').split(/(?<=[。！？；])/).map(function (x) { return x.trim(); }).filter(Boolean);
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var x = arr[i];
    // 纯引号/括号碎片合并回上一句（如「……武器。"」被切成两句）
    if (/^["'”’）)]+$/.test(x) && out.length) out[out.length - 1] += x;
    else out.push(x);
  }
  return out;
}

// 自定义拼写纠错（localStorage 扩展）
function loadCustomSpelling() {
  try { return JSON.parse(localStorage.getItem('customSpelling') || '[]'); }
  catch { return []; }
}
function saveCustomSpelling(list) {
  localStorage.setItem('customSpelling', JSON.stringify(list));
}


/* ============================
   音标生成函数（基于简单规则）
   ============================ */

function generatePhonetic(term) {
  if (!term || typeof term !== 'string') return '/ə/';
  const w = term.toLowerCase().trim();
  if (!/[a-z]/.test(w)) return '/ə/';
  // 如果包含空格（短语），对每个单词分别生成
  if (w.includes(' ')) {
    return w.split(/\s+/).map(t => generatePhonetic(t)).join(' ');
  }
  const len = w.length;
  let phonemes = [];
  let stressed = false; // 是否已标记重音

  // 辅助：判断字母后是否跟着辅音（闭音节）到词尾
  function isClosedSyllable(idx) {
    for (let i = idx + 1; i < len; i++) {
      if (w[i] === 'e' && i === len - 1) return false; // magic e
      if ('aeiou'.includes(w[i])) return false;
    }
    return true;
  }

  // 辅助：判断是否在词尾
  function isWordEnd(idx) { return idx === len - 1; }

  // 辅助：判断后面是否有元音
  function hasVowelAfter(idx) {
    for (let i = idx + 1; i < len; i++) {
      if ('aeiou'.includes(w[i])) return true;
    }
    return false;
  }

  // 辅助：判断后面是否有辅音+元音（不是词尾e）
  function hasConsThenVowel(idx) {
    for (let i = idx + 1; i < len; i++) {
      if ('aeiou'.includes(w[i])) return true;
      if (w[i] !== 'e' || i !== len - 1) return false;
    }
    return false;
  }

  let i = 0;
  while (i < len) {
    const ch = w[i];

    // 特殊组合处理（优先）
    if (i + 3 < len && w.slice(i, i + 4) === 'tion') {
      phonemes.push('ʃən');
      i += 4; continue;
    }
    if (i + 3 < len && w.slice(i, i + 4) === 'sion') {
      phonemes.push('ʒən');
      i += 4; continue;
    }
    if (i + 3 < len && w.slice(i, i + 4) === 'ture') {
      phonemes.push('tʃər');
      i += 4; continue;
    }

    // 结尾 -ed
    if (ch === 'e' && w[i + 1] === 'd' && i + 1 === len - 1) {
      // 结尾 -ed: t/d 后面 → /ɪd/
      if (i > 0 && (w[i - 1] === 't' || w[i - 1] === 'd')) {
        phonemes.push('ɪd');
      } else if (i > 0 && 'ptkfsʃθ'.includes(w[i - 1])) {
        phonemes.push('t');
      } else {
        phonemes.push('d');
      }
      i += 2; continue;
    }

    // 结尾 -s / -es
    if ((ch === 's' || ch === 'e') && i === len - 1) {
      if (ch === 's' && i > 0) {
        const prev = w[i - 1];
        if ('szʃʒtʃdʒx'.includes(prev)) {
          phonemes.push('ɪz');
        } else if ('ptkfθ'.includes(prev)) {
          phonemes.push('s');
        } else {
          phonemes.push('z');
        }
        i += 1; continue;
      }
      // e at word end (silent)
      if (ch === 'e') { i += 1; continue; }
    }

    // 结尾 -es (如 passes, boxes, matches)
    if (ch === 'e' && w[i + 1] === 's' && i + 1 === len - 1) {
      const prev = i > 0 ? w[i - 1] : '';
      if ('szʃʒtʃdʒx'.includes(prev) || 'szʃʒtʃdʒx'.includes(ch)) {
        phonemes.push('ɪz');
      } else {
        phonemes.push('z');
      }
      i += 2; continue;
    }

    // 多字母组合
    if (ch === 't' && w[i + 1] === 'h') {
      if (!stressed) { phonemes.push('ˈ'); stressed = true; }
      phonemes.push('θ');
      i += 2; continue;
    }
    if (ch === 's' && w[i + 1] === 'h') {
      if (!stressed) { phonemes.push('ˈ'); stressed = true; }
      phonemes.push('ʃ');
      i += 2; continue;
    }
    if (ch === 'c' && w[i + 1] === 'h') {
      if (!stressed) { phonemes.push('ˈ'); stressed = true; }
      phonemes.push('tʃ');
      i += 2; continue;
    }
    if (ch === 'c' && w[i + 1] === 'k') {
      phonemes.push('k');
      i += 2; continue;
    }
    if (ch === 'n' && w[i + 1] === 'g') {
      phonemes.push('ŋ');
      i += 2; continue;
    }
    if (ch === 'w' && w[i + 1] === 'h') {
      phonemes.push('w');
      i += 2; continue;
    }
    if (ch === 'p' && w[i + 1] === 'h') {
      phonemes.push('f');
      i += 2; continue;
    }

    // 双写辅音（只读一次）
    if (i + 1 < len && w[i + 1] === ch && !'aeiou'.includes(ch)) {
      i += 1; // skip duplicate
    }

    // 元音处理
    if ('aeiou'.includes(ch)) {
      // 非重读音节的判断（简化：如果前面已经有元音了，可能是非重读）
      const isUnstressed = stressed && i > 2;

      if (ch === 'a') {
        // ar 组合
        if (w[i + 1] === 'r') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          if (w[i + 2] === 'e') { phonemes.push('eər'); i += 3; }
          else { phonemes.push('ɑːr'); i += 2; }
          continue;
        }
        // ay/ai
        if (w[i + 1] === 'y' || (w[i + 1] === 'i' && !isWordEnd(i + 1))) {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('eɪ');
          i += 2; continue;
        }
        // aw
        if (w[i + 1] === 'w') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('ɔː');
          i += 2; continue;
        }
        // air
        if (w[i + 1] === 'i' && w[i + 2] === 'r') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('eər');
          i += 3; continue;
        }
        // au
        if (w[i + 1] === 'u') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('ɔː');
          i += 2; continue;
        }
        // all
        if (w[i + 1] === 'l' && w[i + 2] === 'l') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('ɔːl');
          i += 3; continue;
        }
        // alk
        if (w[i + 1] === 'l' && w[i + 2] === 'k') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('ɔːk');
          i += 3; continue;
        }
        if (!stressed) {
          phonemes.push('ˈ'); stressed = true;
        }
        if (isWordEnd(i) || (w[i + 1] === 'e' && isWordEnd(i + 1))) {
          // 开音节
          phonemes.push('eɪ');
        } else if (isUnstressed) {
          phonemes.push('ə');
        } else {
          phonemes.push('æ');
        }
        i += 1; continue;
      }

      if (ch === 'e') {
        // er
        if (w[i + 1] === 'r') {
          if (!stressed && !isUnstressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push(isUnstressed ? 'ər' : 'ɜːr');
          i += 2; continue;
        }
        // ea
        if (w[i + 1] === 'a') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('iː');
          i += 2; continue;
        }
        // ee
        if (w[i + 1] === 'e') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('iː');
          i += 2; continue;
        }
        // ei/ey
        if (w[i + 1] === 'i' || w[i + 1] === 'y') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('eɪ');
          i += 2; continue;
        }
        // ew
        if (w[i + 1] === 'w') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('juː');
          i += 2; continue;
        }
        // e at end of word: silent (already handled above)
        if (isWordEnd(i)) { i += 1; continue; }
        // e in closed syllable
        if (!stressed) { phonemes.push('ˈ'); stressed = true; }
        phonemes.push(isUnstressed ? 'ə' : 'e');
        i += 1; continue;
      }

      if (ch === 'i') {
        // ir
        if (w[i + 1] === 'r') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('ɜːr');
          i += 2; continue;
        }
        // ig/igh
        if (w[i + 1] === 'g' && w[i + 2] === 'h') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('aɪ');
          i += 3; continue;
        }
        // ie
        if (w[i + 1] === 'e') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('aɪ');
          i += 2; continue;
        }
        // igh
        if (w[i + 1] === 'g' && w[i + 2] === 'h') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('aɪ');
          i += 3; continue;
        }
        if (!stressed) { phonemes.push('ˈ'); stressed = true; }
        if (isWordEnd(i) || (w[i + 1] === 'e' && isWordEnd(i + 1)) || w[i + 1] === 'y') {
          // 开音节或 i+e
          phonemes.push('aɪ');
        } else if (isUnstressed) {
          phonemes.push('ə');
        } else {
          phonemes.push('ɪ');
        }
        i += 1; continue;
      }

      if (ch === 'o') {
        // or
        if (w[i + 1] === 'r') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push(isUnstressed ? 'ər' : 'ɔːr');
          i += 2; continue;
        }
        // oo
        if (w[i + 1] === 'o') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('uː');
          i += 2; continue;
        }
        // oa
        if (w[i + 1] === 'a') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('oʊ');
          i += 2; continue;
        }
        // oi/oy
        if (w[i + 1] === 'i' || w[i + 1] === 'y') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('ɔɪ');
          i += 2; continue;
        }
        // ou
        if (w[i + 1] === 'u') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          // ould → /ʊd/
          if (w[i + 2] === 'l' && w[i + 3] === 'd') {
            phonemes.push('ʊd');
            i += 4; continue;
          }
          // ous
          if (w[i + 2] === 's' && isWordEnd(i + 2)) {
            phonemes.push('uːs');
            i += 3; continue;
          }
          phonemes.push('aʊ');
          i += 2; continue;
        }
        // ow
        if (w[i + 1] === 'w') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('oʊ');
          i += 2; continue;
        }
        // old/olt
        if ((w[i + 1] === 'l' && (w[i + 2] === 'd' || w[i + 2] === 't'))) {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push('oʊld');
          i += 3; continue;
        }
        // o at end + silent e
        if (!stressed) { phonemes.push('ˈ'); stressed = true; }
        if (isWordEnd(i) || (w[i + 1] === 'e' && isWordEnd(i + 1))) {
          phonemes.push('oʊ');
        } else if (isUnstressed) {
          phonemes.push('ə');
        } else {
          phonemes.push('ɒ');
        }
        i += 1; continue;
      }

      if (ch === 'u') {
        // ur
        if (w[i + 1] === 'r') {
          if (!stressed) { phonemes.push('ˈ'); stressed = true; }
          phonemes.push(isUnstressed ? 'ər' : 'ɜːr');
          i += 2; continue;
        }
        if (!stressed) { phonemes.push('ˈ'); stressed = true; }
        if (isUnstressed) {
          phonemes.push('ə');
        } else if (isWordEnd(i) || (w[i + 1] === 'e' && isWordEnd(i + 1))) {
          phonemes.push('juː');
        } else {
          phonemes.push('ʌ');
        }
        i += 1; continue;
      }

      if (ch === 'y') {
        // y at beginning = /j/
        if (i === 0) {
          phonemes.push('j');
          i += 1; continue;
        }
        // y at end or before consonant
        if (!stressed) { phonemes.push('ˈ'); stressed = true; }
        if (isWordEnd(i) || !hasVowelAfter(i)) {
          phonemes.push('aɪ');
        } else {
          phonemes.push('ɪ');
        }
        i += 1; continue;
      }

      // fallback
      if (!stressed) { phonemes.push('ˈ'); stressed = true; }
      phonemes.push('ə');
      i += 1; continue;
    }

    // 辅音
    const consonantMap = { b: 'b', c: 'k', d: 'd', f: 'f', g: 'ɡ', h: 'h', j: 'dʒ', k: 'k', l: 'l', m: 'm', n: 'n', p: 'p', q: 'kw', r: 'r', s: 's', t: 't', v: 'v', w: 'w', x: 'ks', z: 'z' };
    // c before e/i/y → /s/
    if (ch === 'c' && (w[i + 1] === 'e' || w[i + 1] === 'i' || w[i + 1] === 'y')) {
      phonemes.push('s');
    } else if (ch === 'g' && (w[i + 1] === 'e' || w[i + 1] === 'i' || w[i + 1] === 'y')) {
      phonemes.push('dʒ');
    } else {
      phonemes.push(consonantMap[ch] || ch);
    }
    i += 1;
  }

  const result = phonemes.join('');
  return '/' + (result || 'ə') + '/';
}

/* ============================
   三、内置词库结构
   ============================ */

/* v2.78.0 核心释义：背诵选项、卡片主释义统一用这一份
   来源优先级：① 人工校对的精选词表（src/coreMeanings.js，3852 词）
              ② 从完整释义里取第一个义项
   为什么要单独一份：完整释义常常是「放弃, 抛弃, 遗弃, 使屈从, 沉溺, 放纵」，
   选项里四条都这么长，既看不出重点，也容易和干扰项撞车。 */
function splitTopLevel(text, seps) {
  var out = [], buf = '', depth = 0;
  for (var i = 0; i < text.length; i++) {
    var ch = text[i];
    if (ch === '（' || ch === '(') depth++;
    else if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && seps.indexOf(ch) >= 0) { out.push(buf); buf = ''; continue; }
    buf += ch;
  }
  out.push(buf);
  return out;
}

function sanitizeCore(text) {
  var t = String(text || '');
  // 括号里带英文/数字的整段注释（"美分（100cent=1dollar）"）先去掉
  t = t.replace(/[（(][^）)]*[A-Za-z0-9][^）)]*[）)]/g, '');
  t = t.replace(/【[^】]*】/g, '').replace(/…+/g, '');
  t = t.replace(POS_TAG_RE, '$1');   // 「更坏的，ad.更坏」这种词性残留
  // 只在括号外按逗号/分号切义项：「（涂有番茄酱、乳酪等的）意大利馅饼」不能从中间切开
  var parts = splitTopLevel(t, '，,；;、').map(function (x) {
    return x.replace(/^[\s,，、.．]+|[\s,，、.．]+$/g, '').trim();
  }).filter(function (x) {
    if (!x) return false;
    var o = (x.match(/[（(]/g) || []).length;
    var c = (x.match(/[）)]/g) || []).length;
    return o === c;
  });
  t = parts.slice(0, 2).join('，');
  if (t.length > 18) {
    var first = t.split('，')[0];
    t = first.length <= 18 ? first : first.slice(0, 18);
  }
  return t.replace(/^[，,、]+|[，,、]+$/g, '').trim();
}

// 每词只算一次：同一个词在不同词库里 meaning 可能不同，核心释义必须一致
var _coreCache = {};
function coreOf(term, meaning) {
  var key = String(term == null ? '' : term).toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(_coreCache, key)) return _coreCache[key];
  var c = key ? CORE_MEANINGS[key] : '';
  var out = c
    ? sanitizeCore(String(c))
    : sanitizeCore(stripPosPrefix(getShortMeaning(cleanMeaning(meaning))));
  if (!out) out = sanitizeCore(cleanMeaning(meaning));
  _coreCache[key] = out;
  return out;
}

/* v2.81.3：词性归一（修复「词性未标注 / 词性被音标污染」的历史数据）。
   内置词库里混了三类脏值，全部在这里收口，保证显示标签、词性筛选、困难模式干扰项
   拿到的是同一份干净词性：
   ① '待标注'（normalizePos 的兜底值被误写进数据源）——界面会直接显示"待标注"三字；
   ② 'v/' 这类残缺词性（末尾斜杠、缺句点）——补全为 'v.'；
   ③ 3500 词库把音标塞进 pos 字段，形如 'v. /ә'bændәn/'——词性标签连带显示一坨音标，
      这里剥掉「空格 + /…/」音标段（要求前导空格，避免误伤 'n./v.' 这类多词性写法）。
   对 '待标注'/空值，尝试从释义开头的词性前缀还原（如 'num.十亿' → 'num.'）。 */
function normalizeItemPos(raw, meaning) {
  let p = String(raw == null ? '' : raw).trim();
  if (p === '短语') return '短语';
  p = p.replace(/\s+\/[^/]*\/\s*$/, '').trim();              // ③ 剥离 " /音标/"
  p = p.replace(/\/+\s*$/, '').trim();                        // ② 去掉残缺尾斜杠
  if (p && !p.endsWith('.') && /^[A-Za-z]+$/.test(p)) p += '.'; // ② 单词性补全句点 v -> v.
  if (!p || p === '待标注') {                                 // ① 占位/空 → 从释义前缀还原
    const m = String(meaning || '').match(/^\s*(?:\(s\))?\s*(n\.|vt\.|vi\.|v\.|adj\.|adv\.|ad\.|a\.|prep\.|pron\.|conj\.|interj\.|art\.|num\.|aux\.|modal\.|abbr\.)/i);
    p = m ? m[1].toLowerCase().replace(/^ad\.$/, 'adv.').replace(/^a\.$/, 'adj.') : '';
  }
  return p.trim();
}

/* ================================================================
   v2.85.0：联网数据补全（免密钥、开箱即用）
   用途：给「内置真题考频表未收录的词」——尤其是用户后续自行导入的生词——
        补上考频等级与关联词，并把结果缓存到 localStorage，离线可用。
   数据源（均免密钥、无需任何配置，支持 CORS，已在浏览器实测）：
     · Datamuse API  https://api.datamuse.com
         sp=<word>&md=f   → Google Books Ngram 通用英语语料「每百万词出现次数」
         rel_syn / rel_ant / ml → 同义词 / 反义词 / 语义关联词
     · Free Dictionary API  https://api.dictionaryapi.dev
         音标 / 词性 / 英文释义（用户导入时缺词性、音标的兜底补充）
   原则：内置真题语料实测数据优先，联网结果只补缺；等级按通用语料词频推算，
        界面明确标注「联网参考」，绝不把联网词频伪装成高考真题考查次数。
   失败静默降级：无网络 / 超时 / 接口异常都不影响任何原有功能。
   ================================================================ */
const NET_CACHE_KEY = 'gaokao_net_enrich_v1';
const NET_ENRICH_META = {
  freqSource: 'Datamuse API（Google Books Ngram 通用英语语料，每百万词出现次数）',
  relatedSource: 'Datamuse API（rel_syn 同义 / rel_ant 反义 / ml 语义关联）',
  dictSource: 'Free Dictionary API（音标、词性、英文释义）',
  notice: '联网数据来自公开通用英语语料库，只用于给内置真题表未收录的词（含自行导入单词）安排背诵优先级与关联词；不是高考真题考查次数，不代表官方命题频率。'
};

function loadNetCache() {
  try { return JSON.parse(localStorage.getItem(NET_CACHE_KEY) || '{}') || {}; }
  catch (e) { return {}; }
}
function saveNetCache(cache) {
  try { localStorage.setItem(NET_CACHE_KEY, JSON.stringify(cache)); } catch (e) {}
}
function getNetEnrich(word) {
  const c = loadNetCache();
  return c[String(word == null ? '' : word).trim().toLowerCase()] || null;
}
function netCacheSize() {
  try { return Object.keys(loadNetCache()).length; } catch (e) { return 0; }
}
function clearNetCache() {
  try { localStorage.removeItem(NET_CACHE_KEY); } catch (e) {}
}

/* 通用语料每百万词频 → 四档等级，口径与 data/exam-freq.js 的高/中/低频一致 */
function netFreqLevel(f) {
  if (!f || f <= 0) return 1;
  if (f >= 60) return 3;   // 高频
  if (f >= 12) return 2;   // 中频
  return 1;                // 低频
}

function netFetchJson(url, ms) {
  var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  var opt = ctl ? { signal: ctl.signal } : undefined;
  var timer = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e) {} }, ms || 8000);
  return fetch(url, opt).then(function (r) {
    if (!r.ok) return null;
    return r.json();
  }).then(function (j) { clearTimeout(timer); return j; })
    .catch(function () { clearTimeout(timer); return null; });
}

/* 通用重试：偶发网络抖动 / 连接重置时再试一次 */
function netFetchRetry(url, ms) {
  return netFetchJson(url, ms).then(function (j) {
    if (j) return j;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(netFetchJson(url, ms)); }, 300);
    });
  });
}
/* 词频请求：实测 Datamuse 对部分词在 sp=<w>&md=f&max=1 组合下会连接重置，
   去掉 max=1 后稳定返回；取回数组里再按精确拼写匹配，避免拿到形近词的词频。 */
function netFetchFreq(word, ms) {
  var url = 'https://api.datamuse.com/words?sp=' + encodeURIComponent(word) + '&md=f';
  return netFetchRetry(url, ms);
}

function netWords(arr, self) {
  if (!Array.isArray(arr)) return [];
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var w = String((arr[i] && arr[i].word) || '').toLowerCase().trim();
    if (!/^[a-z][a-z\-]{1,30}$/.test(w) || w === self) continue;
    if (out.indexOf(w) < 0) out.push(w);
  }
  return out;
}

/* 联网补全一个词；成功写入缓存并返回数据，失败返回 null */
function fetchNetEnrich(word) {
  var w = String(word == null ? '' : word).trim().toLowerCase();
  if (!w || !/^[a-z][a-z\- ]{1,40}$/.test(w)) return Promise.resolve(null);
  var enc = encodeURIComponent(w);
  var base = 'https://api.datamuse.com/words?';
  return Promise.all([
    netFetchFreq(w, 8000),
    netFetchJson(base + 'rel_syn=' + enc + '&max=8', 8000),
    netFetchJson(base + 'rel_ant=' + enc + '&max=6', 8000),
    netFetchRetry(base + 'ml=' + enc + '&max=10', 8000),
    netFetchJson('https://api.dictionaryapi.dev/api/v2/entries/en/' + enc, 8000)
  ]).then(function (res) {
    var sp = res[0], syn = res[1], ant = res[2], ml = res[3], dict = res[4];
    var freq = 0;
    if (Array.isArray(sp)) {
      var hit = null;
      for (var i = 0; i < sp.length; i++) {
        if (String((sp[i] && sp[i].word) || '').toLowerCase() === w) { hit = sp[i]; break; }
      }
      if (!hit) hit = sp[0];
      var tags = (hit && hit.tags) || [];
      for (var j = 0; j < tags.length; j++) {
        if (String(tags[j]).indexOf('f:') === 0) { freq = parseFloat(String(tags[j]).slice(2)) || 0; break; }
      }
    }
    var synonyms = netWords(syn, w).slice(0, 8);
    var antonyms = netWords(ant, w).slice(0, 6);
    var related = netWords(ml, w).filter(function (x) { return synonyms.indexOf(x) < 0; }).slice(0, 10);
    var phonetic = '', pos = '', def = '';
    if (Array.isArray(dict) && dict[0]) {
      var e = dict[0];
      phonetic = e.phonetic || '';
      if (!phonetic && Array.isArray(e.phonetics)) {
        for (var k = 0; k < e.phonetics.length; k++) {
          if (e.phonetics[k] && e.phonetics[k].text) { phonetic = e.phonetics[k].text; break; }
        }
      }
      var ms = e.meanings || [];
      var posList = [];
      for (var p = 0; p < ms.length && posList.length < 3; p++) {
        if (ms[p] && ms[p].partOfSpeech && posList.indexOf(ms[p].partOfSpeech) < 0) posList.push(ms[p].partOfSpeech);
      }
      pos = posList.join(', ');
      for (var q = 0; q < ms.length && !def; q++) {
        var ds = (ms[q] && ms[q].definitions) || [];
        if (ds[0] && ds[0].definition) def = String(ds[0].definition);
      }
    }
    if (!(freq > 0 || synonyms.length || antonyms.length || related.length || phonetic)) return null;
    // freqOk=false 表示「本次没取到词频」（网络原因），不是「该词词频为 0」；
    // 等级保守按低频，界面如实说明，并在下次补全时重试，绝不把请求失败当真实数据。
    var freqOk = freq > 0;
    var data = {
      freq: freq, freqOk: freqOk, partial: !freqOk,
      level: freqOk ? netFreqLevel(freq) : 1,
      synonyms: synonyms, antonyms: antonyms, related: related,
      phonetic: phonetic, pos: pos, def: def,
      ts: Date.now(), src: 'datamuse+dictionaryapi'
    };
    var c = loadNetCache();
    c[w] = data;
    saveNetCache(c);
    return data;
  }).catch(function () { return null; });
}

/* v2.86.0：联网关联词不再写入同源词族缓存。
   词族（同源派生）与语义关联（近义/反义/相关）是两类不同关系，
   分开存放才能保证关联词检索结果准确、来源可追溯。 */
function mergeNetIntoFamilyCache() { /* 保留调用兼容：数据改由 getNetEnrich 独立读取 */ }


/* 批量补全：只补内置真题表未命中的词，跳过已缓存，串行避免瞬时请求过多 */
function batchNetEnrich(items, onProgress, opts) {
  var o = opts || {};
  var limit = o.limit || 60;
  var cache = loadNetCache();
  var list = [];
  for (var i = 0; i < items.length; i++) {
    var w = String((items[i] && items[i].term) || '').trim().toLowerCase();
    if (!w || !/^[a-z][a-z\- ]{1,40}$/.test(w)) continue;
    if (cache[w] && !cache[w].partial) continue;   // 词频未取到的词下次重试
    if (EXAM_FREQ && EXAM_FREQ.map && EXAM_FREQ.map[w]) continue;  // 内置真题数据优先
    if (list.indexOf(w) < 0) list.push(w);
    if (list.length >= limit) break;
  }
  var done = 0, ok = 0, idx = 0;
  function step() {
    if (idx >= list.length) return Promise.resolve({ total: list.length, done: done, ok: ok });
    var w = list[idx++];
    return fetchNetEnrich(w).then(function (d) {
      done++;
      if (d) { ok++; }   // v2.86.0：不再并入词族缓存，联网词单独分类展示
      if (onProgress) { try { onProgress(done, list.length, w); } catch (e) {} }
      return step();
    });
  }
  return step();
}

/* ================================================================
   v2.83.0：高考考频（真题语料实测次数 + 高/中/低频分级）
   数据在独立分片 data/exam-freq.js，App 挂载后异步载入；
   未就绪时不显示徽标、不参与排序，失败也不影响原有功能。
   ================================================================ */
let EXAM_FREQ = null;
// v3.1.0 熟词生义索引：与考频一样按需异步载入，不进首屏包
let FAMILIAR_MAP = {};
// v3.2.0 义项级真题考频证据库（源自真实高考真题挖空点，按需载入，不进首屏包）
let SENSE_FREQ = {};
let SENSE_FREQ_META = null;
const EXAM_LEVEL_LABEL = ['基础', '低频', '中频', '高频'];
function getExamFreq(term) {
  if (!EXAM_FREQ || !term) return null;
  const key = String(term).trim().toLowerCase();
  const hit = EXAM_FREQ.map[key];
  if (hit) {
    return {
      level: hit[0], count: hit[1],
      recent: EXAM_FREQ.recent[key] || 0,
      basis: hit[1] > 0 ? 'corpus' : 'fallback',
    };
  }
  // 内置真题表未收录（含用户自行导入的生词）→ 用联网补全的通用语料词频给等级。
  // v2.86.0：词频本次没取到（网络原因）时绝不冒充「低频」，标 pending 且下次重试。
  const net = getNetEnrich(key);
  if (net) {
    if (net.freqOk === false) {
      return { level: 0, count: 0, recent: 0, basis: 'pending', netFreq: 0, netFreqOk: false };
    }
    return { level: net.level || 1, count: 0, recent: 0, basis: 'net', netFreq: net.freq || 0, netFreqOk: true };
  }
  return { level: 1, count: 0, recent: 0, basis: 'fallback' };
}
function examLevelOf(term) { const f = getExamFreq(term); return f ? f.level : 1; }
function examCountOf(term) { const f = getExamFreq(term); return f ? f.count : 0; }

/* ===== v3.1.0 义项级考频标注 / 高考义项精简 =====
   数据口径（诚实声明）：官方与内置语料只提供「单词级」真题次数（word|等级|次数），
   没有「某个中文义项考了几次」的逐义项计数。因此这里不编造义项考次，而是用两份
   真实存在的高考数据给义项分级：
     ① CORE_MEANINGS：由高考3500 / 真题核心高频 / 牛津3000 词库提炼的核心释义 → 「高频核心义」
     ② FAMILIAR_MAP：内置的「熟词生义(172个)」词库 → 该词的高考生义 → 「熟词生义」
   其余义项标为「一般义项」。词级真题次数由 ExamFreqTag 单独显示，不与义项混淆。 */
function splitSenses(text) {
  return String(text || '')
    .replace(/[;；]/g, '；')
    .split('；')
    .map(x => x.trim())
    .filter(Boolean);
}
function normSense(s) {
  return String(s || '')
    .replace(/^[a-zA-Z]+\.\s*/, '')       // 去词性前缀 n. v. adj.
    .replace(/[（(][^）)]*[）)]/g, '')      // 去括号注释
    .replace(/[\s,，、.．]/g, '')
    .trim();
}
// 把义项组拆成中文词片段（逗号/顿号分隔），逐片段比对，避免整组拼接后匹配失败
function senseTokens(s) {
  return String(s || '')
    .replace(/^[a-zA-Z]+\.\s*/, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .split(/[，,、\s]+/)
    .map(function (x) { return x.trim(); })
    .filter(function (x) { return /[\u4e00-\u9fa5]/.test(x) && x.length >= 2; });
}
// 归一化单个义项片段：去词性/括号/标点/句尾"的"，用于精确比对
function normSenseFrag(s) {
  return String(s || '')
    .replace(/^[a-zA-Z]+\.\s*/, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s,，、.．;；]/g, '')
    .replace(/的$/, '')
    .trim();
}
// v3.6.2 修复：片段级"完全相等"比对，替代原先的双向子串模糊匹配。
// 旧规则下"重的"(核心义)会被"严重的"(生义片段)包含而误命中，导致核心义被标成熟词生义。
function tokensOverlap(aTerms, bTerms) {
  var as = aTerms.map(normSenseFrag).filter(Boolean);
  var bs = bTerms.map(normSenseFrag).filter(Boolean);
  return as.some(function (a) { return bs.some(function (b) { return a === b; }); });
}
// 判断某个义项是否为该词的高频核心义（与核心释义串逐片段比对）
function isCoreSense(term, sense) {
  var core = CORE_MEANINGS[String(term || '').toLowerCase().trim()] || '';
  if (!core) return false;
  var a = senseTokens(core), b = senseTokens(sense);
  return a.length > 0 && b.length > 0 && tokensOverlap(a, b);
}
// 判断某个义项是否为该词的高考熟词生义
function isFamiliarSense(term, sense) {
  var fam = FAMILIAR_MAP[String(term || '').toLowerCase().trim()] || '';
  if (!fam) return false;
  var a = senseTokens(fam), b = senseTokens(sense);
  return a.length > 0 && b.length > 0 && tokensOverlap(a, b);
}
// 义项类别：'core' 高频核心义 / 'familiar' 熟词生义 / 'normal' 一般义项
// v3.6.2 修复：核心义必须优先于熟词生义判定。原逻辑先判 familiar，
// 而熟词生义串里普遍混入了该词的核心常用义（如 address 的"地址"、
// absorb 的"吸收"），导致高频核心义被错标成"熟词生义"。
// 语义上：一个义项若同时命中核心义与生义串，它就是"熟义"而非"生义"，应归 core。
function senseClass(term, sense) {
  if (isCoreSense(term, sense)) return 'core';
  if (isFamiliarSense(term, sense)) return 'familiar';
  return 'normal';
}

/* ===== v3.2.0 义项级真题考频证据（有依据、可追溯） =====
   数据来自真实高考真题阅读挖空点：每条记录 = {s:义项, c:真题考查次数, e:[[年份,卷别,题号,真题原句],...]}。
   一个词的义项串里的某条义项，与证据库里的义项做词片段级匹配：
   命中即返回该义项的真实考次与全部出处；未命中返回 null（表示此真题样本未直接考到该义项，不编造）。 */
function senseExamEvidence(term, sense) {
  var arr = SENSE_FREQ[String(term || '').toLowerCase().trim()];
  if (!arr || !arr.length) return null;
  var toks = senseTokens(sense);
  if (!toks.length) return null;
  var best = null, bestScore = 0;
  for (var i = 0; i < arr.length; i++) {
    var rec = arr[i];
    var recToks = senseTokens(rec.s);
    if (!recToks.length) continue;
    var ov = 0;
    for (var a = 0; a < toks.length; a++) for (var b = 0; b < recToks.length; b++) {
      if (toks[a] === recToks[b] || (toks[a].length >= 2 && recToks[b].indexOf(toks[a]) >= 0) || (recToks[b].length >= 2 && toks[a].indexOf(recToks[b]) >= 0)) ov++;
    }
    if (ov > bestScore) { bestScore = ov; best = rec; }
  }
  return best; // 返回 {s,c,e}，由调用方决定是否展示
}
// 某词是否有义项级真题证据（用于界面上切换标注口径）
function hasSenseEvidence(term) { return !!(SENSE_FREQ[String(term || '').toLowerCase().trim()] || []).length; }
// v3.6.2：取熟词生义串里"剔除核心常用义之后"的真·生义片段。
// 生义串首片段常是核心义（address→"地址"、absorb→"吸收"），直接取[0]会考到熟义。
function familiarSenseTokens(term) {
  var fam = FAMILIAR_MAP[String(term || '').toLowerCase().trim()] || '';
  var all = senseTokens(fam);
  if (!all.length) return [];
  var core = CORE_MEANINGS[String(term || '').toLowerCase().trim()] || '';
  var ctoks = senseTokens(core).map(normSenseFrag).filter(Boolean);
  var real = all.filter(function (t) { return ctoks.indexOf(normSenseFrag(t)) < 0; });
  return real.length ? real : all; // 全部都是核心义时退回原串，避免空答案
}
// 出题用的中文答案（简短）：高频义=核心释义；熟词生义=真·生义首片段；随机=从义项里稳定取一个
function pickSenseForQuiz(term, meaning, scope, salt) {
  if (scope === 'familiar') {
    var ft = familiarSenseTokens(term);
    if (ft.length) return sanitizeCore(ft[0]);
    return coreOf(term, meaning);
  }
  if (scope === 'random') {
    var senses = splitSenses(meaning);
    var toks = [];
    senses.forEach(function (x) { toks = toks.concat(senseTokens(x)); });
    if (!toks.length) return coreOf(term, meaning);
    var key = String(salt || '') + '|' + String(term || '');
    var h = 0; for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
    return sanitizeCore(toks[Math.abs(h) % toks.length]);
  }
  return coreOf(term, meaning); // highfreq 默认：核心高频义
}

/* v3.6.4 修复「题干词性 vs 答案义项词性不匹配」。
   题干词性此前显示 item.pos（词条整体词性，常是 "n. v." 这种合并值），
   而答案却是 pickSenseForQuiz 挑出的单个义项（如熟词生义「预订」是 v.），
   于是出现「题干标 n.、答案却是动词义」的错配。
   posOfSense 拿最终答案文本回到完整义项串里定位它落在哪条义项，取那条义项自带的词性前缀；
   primaryPos 在定位不到时回退到词条主词性的第一个词性。两者保证题干词性与答案义项一致。 */
function posOfSense(meaningFull, answer) {
  // 宽松分词：保留单字中文片段。senseTokens 会丢弃长度<2 的片段，
  // 导致「熊」「书」这类单字义项定位不到词性而误回退到主词性。
  var loose = function (t) {
    return String(t || '')
      .replace(/^[a-zA-Z]+\.\s*/, '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .split(/[，,、\s；;]+/)
      .map(function (x) { return normSenseFrag(x); })
      .filter(Boolean);
  };
  var aToks = loose(answer);
  if (!aToks.length) return '';
  var senses = splitSenses(meaningFull);
  var bestPos = '', bestScore = 0;
  for (var i = 0; i < senses.length; i++) {
    var m = senses[i].match(/^\s*([a-zA-Z]+\.)\s*/);
    if (!m) continue;
    var sToks = loose(senses[i]);
    var score = 0;
    for (var a = 0; a < aToks.length; a++) {
      for (var s = 0; s < sToks.length; s++) {
        if (aToks[a] === sToks[s]) score += 3;                          // 片段完全相等
        else if (aToks[a].length >= 2 && sToks[s].indexOf(aToks[a]) >= 0) score += 2;
        else if (sToks[s].length >= 2 && aToks[a].indexOf(sToks[s]) >= 0) score += 1;
      }
    }
    // 取重叠得分最高的义项词性；同分时靠前的义项优先（词库义项按常用度排序）
    if (score > bestScore) { bestScore = score; bestPos = m[1].toLowerCase().replace(/^a\.$/, 'adj.').replace(/^ad\.$/, 'adv.'); }
  }
  return bestPos;
}
function primaryPos(pos) {
  var m = String(pos || '').match(/^\s*([a-zA-Z]+\.)/);
  return m ? m[1].toLowerCase().replace(/^a\.$/, 'adj.').replace(/^ad\.$/, 'adv.') : '';
}
/* v3.6.9 修复「中文考频导致词性丢失」的最终兜底：
   用户导入词 / 生僻词常常 pos 字段为空，且不在 CORE_POS_TABLE / FAM_POS_TABLE 里，
   此前 quizPos 三步全落空就返回空串 → 词性彻底消失。这里从完整释义串里扫描
   任意位置的词性标记（如「v. 放弃」「n. 苹果；v. 拍照」取靠前那个），保证只要有
   任何词性线索就不会丢失；真正的最后一道防线回退题干整体词性。 */
function posFromMeaning(meaningFull) {
  var m = String(meaningFull || '').match(/(?:^|[\s，,；;、（(])(vt|vi|v|n|adj|adv|a|ad|prep|pron|conj|num|art|interj|aux|abbr)\s*\./i);
  if (!m) return '';
  var p = String(m[1]).toLowerCase();
  if (p === 'a') p = 'adj.';
  else if (p === 'ad') p = 'adv.';
  else p = p + '.';
  return p;
}

/* v3.7.4：让"中文释义显示处"带上该中文对应的词性。
   此前 cleanMeaning/sanitizeCore 把词性前缀剥掉，词库列表/错词本/搜索/复习/
   听读/详情等约20处中文释义都是纯中文，用户看不到词性。这里统一取词性并拼接。
   词性口径与答题页 quizPos 完全一致（同源优先：核心义→CORE_POS_TABLE、
   生义→FAM_POS_TABLE，再从释义扫描，最后回退词条整体 pos），保证同一词在各处
   显示的词性一致，不出现"题干 n. / 列表无词性 / 详情 v."的割裂。 */
function cnPos(term, itemPos, meaningFull, scope) {
  var key = String(term || '').toLowerCase().trim();
  var pos = '';
  if (scope === 'familiar') pos = FAM_POS_TABLE[key] || '';
  else pos = CORE_POS_TABLE[key] || '';   // highfreq 及默认口径
  var full = String(meaningFull || itemPos || '');
  if (!pos) pos = posFromMeaning(full);
  if (!pos) pos = primaryPos(itemPos);
  return pos;
}
/* 返回"词性 + 中文"的显示串。pos 为空时原样返回中文，绝不显示"待标注"等占位。 */
function cnWithPos(term, cnText, itemPos, meaningFull, scope) {
  var body = String(cnText || '');
  if (!body) return '';
  var pos = cnPos(term, itemPos, meaningFull, scope);
  return pos ? (pos + ' ' + body) : body;
}
// 高考义项精简：仅保留可判定为「核心义 / 熟词生义」的义项。
// 若该词根本没有核心/生义数据（如用户导入词），则保留原义项，绝不臆断删除。
function trimToExamSenses(term, meaning) {
  var senses = splitSenses(meaning);
  if (senses.length <= 1) return meaning;
  var hasSignal = !!(CORE_MEANINGS[String(term || '').toLowerCase().trim()] || FAMILIAR_MAP[String(term || '').toLowerCase().trim()]);
  if (!hasSignal) return meaning;
  var kept = senses.filter(function (x) { return senseClass(term, x) !== 'normal'; });
  return kept.length ? kept.join('；') : meaning;
}
/* 词卡 / 词库列表 / 详情页共用：等级徽标 + 真题出现次数（未覆盖显示「—」） */
function ExamFreqTag({ term, compact }) {
  if (!EXAM_FREQ || !term) return null;
  const f = getExamFreq(term);
  if (!f) return null;
  const netMode = f.basis === 'net' || f.basis === 'pending';
  const tip = f.basis === 'pending'
    ? '该词未被内置真题语料收录；联网词频本次未获取到（网络原因），暂不标注等级，下次补全会自动重试。不编造任何考查次数。'
    : (netMode
      ? ('该词未被内置真题语料收录；等级由联网获取的通用英语语料词频（' +
         (f.netFreq > 0 ? f.netFreq.toFixed(2) + ' 次/每百万词' : '不足 0.01') +
         '）推算，非高考真题考查次数。数据已缓存本地，离线可用。')
    : (f.basis === 'corpus'
      ? '等级与次数来自 130+ 份历年高考全国卷及各省模拟卷语料（约 50 万词次）逐词统计，含模拟卷、非官方考查次数'
        : '该词未被语料收录，等级按《课标》词汇范围与通用语料库词频标注，次数不作估算'));
  return (
    <span className={'examFreqTag examFreqLv' + f.level + (netMode ? ' examFreqNet' : '') + (f.basis === 'pending' ? ' examFreqPending' : '') + (compact ? ' examFreqCompact' : '')} title={tip}>
      {f.basis === 'pending' ? '待补全' : EXAM_LEVEL_LABEL[f.level]}<span className="examFreqSep"> · </span>
      {netMode ? '联网参考' : (f.count > 0 ? '真题 ' + f.count + ' 次' : '次数 —')}
      {!compact && f.recent > 0 && <span className="examFreqRecent"> · 近五年 {f.recent} 次</span>}
    </span>
  );
}

function makeItem(row, type, index, source) {
  const [term, rawPos, meaning, frequency, corePoints, allPoints, examples] = row;
  const pos = normalizeItemPos(rawPos, meaning);
  const core = coreOf(term, meaning);
  // v2.78.0：含 DOS 命令 / 缩略语展开 / 语法注释的释义，清洗后仍是断句残片，
  // 直接用核心释义替换，避免详情页还在显示「计算机辅助教育」这类内容
  const dirty = MEANING_JUNK_RE.test(String(meaning || '')) || /的(过去式|过去分词|现在分词|复数)/.test(String(meaning || ''));
  return {
    id: `${type}-${index}-${term}`,
    type, term, pos,
    // v2.76.0：入库即清洗词性标记（"a. 能干的" → "能干的"），
    // 显示 / 搜索 / 朗读三处共用同一份文本，避免同一条释义在不同页面表现不一致
    meaning: trimToExamSenses(term, (dirty && core) ? core : cleanMeaning(meaning)),
    // v3.1.0：保留完整义项串，供「显示全部义项」时查看（高考义项为默认精简视图）
    meaningFull: cleanMeaning(meaning),
    // v2.78.0：核心释义（高频、1~2 个义项），背诵页选项与卡片主释义使用
    core: core,
    // v2.43.0 修复闪退：4元素精简词条（总汇词库）解构后 corePoints 等为 undefined，
    // 详情页 .map() 直接崩溃；此处统一兜底为空数组
    frequency: frequency || '拓展',
    corePoints: Array.isArray(corePoints) ? corePoints : [],
    allPoints: Array.isArray(allPoints) ? allPoints : [],
    examples: Array.isArray(examples) ? examples : [],
    phonetic: generatePhonetic(term),
    notes: '',
    source: source || '内置高考词库'
  };
}

function makeAllItems(seedArr, type, source) {
  return seedArr.map((row, i) => makeItem(row, type.includes('phrase') || type.includes('词组') || type.includes('易混') || type.includes('同义') || type.includes('反义') || type.includes('逻辑') || type.includes('结论') || type.includes('熟词') || type.includes('生义') || type.includes('褒贬') || type.includes('易错') || type.includes('超纲') || type.includes('必考') || type.includes('真题') || type.includes('主题') ? 'phrase' : type, i, source));
}

/* ---- v2.90.0 初中扩展词库 -----------------------------------------------
   词单模块（data/seeds-junior.js）只存单词，不重复存词条数据。这里按 term
   复用本 App 现有内置词库（3500 / 985 / 真题 / 小词库 / 总汇）的中文释义、
   词性、考点与例句，拼成 makeItem 需要的 7 元素行，交给同一套 makeAllItems
   处理。因此新词库天然具备：考频徽标、关联词检索、词性标注、例句语境、
   发音、进度统计、按考频顺序导出——与其余内置词库完全同一规格。 */
function loadJuniorData() {
  return Promise.all([
    import('./data/seeds-junior'),
    import('./data/seeds-3500'),
    import('./data/seeds-985'),
    import('./data/seeds-exam'),
    import('./data/seeds-small'),
    import('./vendor/gaokaoMasterVocab'),
  ]);
}

function buildJuniorSeed(words, category, mods) {
  const lookup = {};
  // 按 term 合并各内置词库：先命中的提供释义/词性，后续只补齐空缺的考点与例句
  mods.slice(1).forEach(function (mod) {
    Object.keys(mod).forEach(function (key) {
      const arr = mod[key];
      if (!Array.isArray(arr)) return;
      arr.forEach(function (row) {
        if (!Array.isArray(row) || typeof row[0] !== 'string') return;
        const term = row[0].toLowerCase();
        const cur = lookup[term];
        if (!cur) { lookup[term] = row.slice(); return; }
        [4, 5, 6].forEach(function (i) {
          if (!(Array.isArray(cur[i]) && cur[i].length) && Array.isArray(row[i]) && row[i].length) cur[i] = row[i];
        });
      });
    });
  });
  const extra = (mods[0] && mods[0].JUNIOR_EXTRA) || {};
  return words.map(function (term) {
    const row = lookup[term];
    // JUNIOR_EXTRA 既兜底完全查不到的词，也补齐命中词条里缺的词性/释义
    const ex = extra[term] || [];
    const fallback = ex[1] || CORE_MEANINGS[term] || term;
    if (row) {
      return [term, row[1] || ex[0] || '', row[2] || fallback, category,
        Array.isArray(row[4]) ? row[4] : [],
        Array.isArray(row[5]) ? row[5] : [],
        Array.isArray(row[6]) ? row[6] : []];
    }
    return [term, ex[0] || '', fallback, category, [], [], []];
  });
}



// v2.43.0 人工校对词族补充表：算法无法覆盖的真实词族（含词性+中文）
// 不在词库内的关联词会以「单词 词性 中文」形式展示
// （如 picture → depict v. 描绘，彻底解决“图片关联词全是假关联”的问题）
const WORD_FAMILY_SUPPLEMENT_RAW = {
  picture: [['picturesque', 'adj.', '如画的；别致的'], ['depict', 'v.', '描绘；描述'], ['depiction', 'n.', '描写；描绘']],
  see: [['sight', 'n.', '视力；景象'], ['eyesight', 'n.', '视力'], ['insight', 'n.', '洞察力；见识']],
  speak: [['speech', 'n.', '演讲；言语'], ['speechless', 'adj.', '说不出话的']],
  think: [['thought', 'n.', '想法；思想'], ['thoughtful', 'adj.', '深思的；体贴的'], ['thank', 'v.', '感谢']],
  two: [['twice', 'adv.', '两次；两倍'], ['twelve', 'num.', '十二'], ['twenty', 'num.', '二十'], ['between', 'prep.', '在……之间']],
  five: [['fifteen', 'num.', '十五'], ['fifty', 'num.', '五十']],
  die: [['dead', 'adj.', '死的'], ['death', 'n.', '死亡'], ['deadly', 'adj.', '致命的'], ['deadline', 'n.', '截止期限']],
  food: [['feed', 'v.', '喂养；饲养'], ['feedback', 'n.', '反馈']],
  blood: [['bleed', 'v.', '流血'], ['bloody', 'adj.', '血腥的']],
  sell: [['sale', 'n.', '出售；廉价销售'], ['salesman', 'n.', '售货员']],
  lose: [['loss', 'n.', '损失'], ['lost', 'adj.', '迷失的；丢失的']],
  long: [['length', 'n.', '长度'], ['lengthen', 'v.', '加长；延长']],
  broad: [['breadth', 'n.', '宽度'], ['broaden', 'v.', '拓宽']],
  heal: [['health', 'n.', '健康'], ['healthy', 'adj.', '健康的']],
  poor: [['poverty', 'n.', '贫穷；缺乏']],
  rich: [['enrich', 'v.', '使丰富；充实']],
  pride: [['proud', 'adj.', '自豪的'], ['proudly', 'adv.', '自豪地']],
  shame: [['ashamed', 'adj.', '羞愧的'], ['shameful', 'adj.', '可耻的']],
  honor: [['honest', 'adj.', '诚实的'], ['honesty', 'n.', '诚实']],
  joy: [['enjoy', 'v.', '享受；欣赏'], ['enjoyable', 'adj.', '令人愉快的'], ['joyful', 'adj.', '欢喜的']],
  like: [['dislike', 'v.', '不喜欢'], ['unlike', 'prep.', '不像'], ['alike', 'adj.', '相似的']],
  love: [['beloved', 'adj.', '心爱的']],
  sleep: [['asleep', 'adj.', '睡着的'], ['sleepy', 'adj.', '困倦的'], ['sleepless', 'adj.', '失眠的']],
  wake: [['awake', 'adj.', '醒着的'], ['waken', 'v.', '唤醒']],
  stand: [['understand', 'v.', '理解'], ['outstanding', 'adj.', '杰出的'], ['standpoint', 'n.', '立场；观点'], ['withstand', 'v.', '经受；承受']],
  sit: [['seat', 'n./v.', '座位；使坐下']],
  fly: [['flight', 'n.', '航班；飞行']],
  ride: [['road', 'n.', '道路']],
  take: [['mistake', 'n./v.', '错误；误解'], ['overtake', 'v.', '超过；超车'], ['undertake', 'v.', '承担；从事']],
  get: [['forget', 'v.', '忘记'], ['forgetful', 'adj.', '健忘的']],
  put: [['input', 'n./v.', '输入'], ['output', 'n.', '输出']],
  set: [['sunset', 'n.', '日落'], ['outset', 'n.', '开始'], ['upset', 'adj./v.', '心烦的；打翻']],
  do: [['undo', 'v.', '撤销；解开']],
  look: [['outlook', 'n.', '前景；观点'], ['overlook', 'v.', '忽视；俯视'], ['onlooker', 'n.', '旁观者']],
  door: [['indoor', 'adj.', '室内的'], ['outdoor', 'adj.', '户外的'], ['outdoors', 'adv.', '在户外']],
  sheep: [['shepherd', 'n.', '牧羊人']],
  city: [['citizen', 'n.', '市民'], ['citizenship', 'n.', '公民身份']],
  school: [['scholar', 'n.', '学者'], ['scholarship', 'n.', '奖学金；学问']],
  moon: [['month', 'n.', '月份'], ['Monday', 'n.', '星期一']],
  sun: [['Sunday', 'n.', '星期日']],
  head: [['ahead', 'adv.', '在前面'], ['forehead', 'n.', '前额'], ['overhead', 'adv.', '在头顶上'], ['headline', 'n.', '标题']],
  hand: [['handsome', 'adj.', '英俊的'], ['handful', 'n.', '一把；少数']],
  eye: [['eyebrow', 'n.', '眉毛'], ['eyewitness', 'n.', '目击者']],
  arm: [['armchair', 'n.', '扶手椅']],
  way: [['subway', 'n.', '地铁'], ['railway', 'n.', '铁路'], ['highway', 'n.', '公路']],
  work: [['network', 'n.', '网络']],
  house: [['household', 'n.', '家庭；一家人']],
  man: [['chairman', 'n.', '主席'], ['manly', 'adj.', '有男子气概的']],
  self: [['myself', 'pron.', '我自己'], ['yourself', 'pron.', '你自己'], ['himself', 'pron.', '他自己'], ['herself', 'pron.', '她自己'], ['itself', 'pron.', '它自己'], ['ourselves', 'pron.', '我们自己'], ['themselves', 'pron.', '他们自己']],
  old: [['elder', 'n.', '长者'], ['elderly', 'adj.', '年长的']],
  new: [['renew', 'v.', '更新；续借']],
  high: [['height', 'n.', '高度']],
  young: [['youth', 'n.', '青年；青春'], ['youthful', 'adj.', '年轻的']],
  far: [['farther', 'adj./adv.', '更远的'], ['farthest', 'adj./adv.', '最远的']],
  hungry: [['hunger', 'n.', '饥饿']],
  sorry: [['sorrow', 'n.', '悲伤']],
  safe: [['save', 'v.', '拯救；节省']],
  day: [['daily', 'adj./adv.', '每日的'], ['midday', 'n.', '正午']],
  night: [['midnight', 'n.', '午夜'], ['tonight', 'adv.', '今晚'], ['nightmare', 'n.', '噩梦']],
  light: [['enlighten', 'v.', '启发；开导']],
  right: [['copyright', 'n.', '版权']],
  name: [['nickname', 'n.', '昵称；绰号']],
};
// 双向索引：depict → picture 也能找到
const WORD_FAMILY_SUPPLEMENT = {};
for (const [head, list] of Object.entries(WORD_FAMILY_SUPPLEMENT_RAW)) {
  const h = head.toLowerCase();
  for (const [t, p, m] of list) {
    const k = t.toLowerCase();
    if (!WORD_FAMILY_SUPPLEMENT[h]) WORD_FAMILY_SUPPLEMENT[h] = [];
    WORD_FAMILY_SUPPLEMENT[h].push({ term: t, pos: p, meaning: cleanMeaning(m) });
    if (!WORD_FAMILY_SUPPLEMENT[k]) WORD_FAMILY_SUPPLEMENT[k] = [];
    WORD_FAMILY_SUPPLEMENT[k].push({ term: head, pos: '', meaning: '', headOf: h });
  }
}

// 获取词族补充（供 findWordFamily 使用）
function getSupplementFamily(word) {
  return WORD_FAMILY_SUPPLEMENT[word.toLowerCase().trim()] || [];
}


/* v2.43.0 词族补充词并入高考总汇词库：depict/picturesque 等拓展词可搜索、可背诵。
   v2.79.0：源数据（gaokaoMasterVocab）改为动态 import，原模块级 IIFE 改成
   「数据到货后执行」的初始化函数，逻辑逐行保持不变。 */
let MASTER_SUPPLEMENT_TERMS = [];
let MASTER_VOCAB_ALL = [];
/* masterVocabLookup 只做「本地镜像」：调用方（补全释义、搜索联想）读的一直是这个对象，
   数据模块加载完再把内容灌进来，调用方代码一行都不用改。 */
const masterVocabLookup = {};
let _masterVocabReady = false;

/**
 * 把高考总汇词库的数据模块装进运行时的镜像对象。
 * 幂等：重复调用只有第一次生效。
 * @param {{masterVocabSeed: Array, masterVocabLookup: Object}} mod 动态 import 得到的模块
 */
function initMasterVocab(mod) {
  if (_masterVocabReady) return;
  _masterVocabReady = true;
  const seed = (mod && Array.isArray(mod.masterVocabSeed)) ? mod.masterVocabSeed : [];
  const lookup = (mod && mod.masterVocabLookup) ? mod.masterVocabLookup : {};
  const seen = new Set(seed.map(e => String(e[0]).toLowerCase()));
  const out = [];
  for (const [head, list] of Object.entries(WORD_FAMILY_SUPPLEMENT_RAW)) {
    for (const [t, pp, mm] of list) {
      const k = String(t).toLowerCase();
      if (!seen.has(k)) { seen.add(k); out.push([t, pp, mm, '词族拓展']); }
    }
  }
  for (const [t, pp, mm] of out) {
    const k = String(t).toLowerCase();
    if (!lookup[k]) lookup[k] = { pos: pp, meaning: cleanMeaning(mm) };
  }
  Object.keys(lookup).forEach(function (k) { masterVocabLookup[k] = lookup[k]; });
  MASTER_SUPPLEMENT_TERMS = out;
  MASTER_VOCAB_ALL = seed.concat(out);
}

/* ---- wordEnrichment（词根词缀/例句拓展，666KB）改为懒加载 ---- */
let _enrichMod = null;
let _enrichLoading = false;

/* v3.6.3：高考考点搜索索引 —— 从 wordEnrichment 提取「考点 + 搭配 + to do/doing + 介词用法」，
   构建 关键词→词条 的倒排索引，让词库搜索能命中考点文本（如搜「动名词」「后接doing」「介词」）。
   数据已在懒加载的 wordEnrichment 内，不新增网络请求、不增加包体。 */
let POINT_INDEX = null;          // { word: '考点串' }
let POINT_INVERTED = null;       // { 片段token: Set(word) }
let POINT_READY = false;

/** 把一个考点评串切成可检索的中文/英文 token（用于倒排索引与高亮片段） */
function _pointTokens(text) {
  var s = String(text || '').toLowerCase();
  var toks = [];
  // 中文两字及以上片段
  var zh = s.match(/[\u4e00-\u9fff]{2,6}/g) || [];
  // 英文短语 / to do / doing 等
  var en = s.match(/[a-z]+(?:\s+(?:to\s+do|doing|sth|sb))?/g) || [];
  for (var i = 0; i < zh.length; i++) toks.push(zh[i]);
  for (var j = 0; j < en.length; j++) if (en[j].length >= 2) toks.push(en[j]);
  return toks;
}

/** 从 wordEnrichment 数据构建考点搜索索引（加载完成后调用一次） */
function buildPointIndex() {
  if (POINT_READY) return;
  try {
    var raw = (_enrichMod && _enrichMod.default) || null;
    if (!raw) return;
    var idx = {}, inv = {};
    Object.keys(raw).forEach(function (w) {
      var d = raw[w] || {};
      var pts = (d.examPoints || []).filter(Boolean).map(String);
      var cols = (d.collocations || []).filter(Boolean).map(String);
      // v3.7.2：词性变换纳入考点索引，搜「过去式 / 现在分词 / 名词形式」等可命中
      var forms = Object.keys(d.wordForms || {}).map(function (k) { return k + ' ' + String(d.wordForms[k] || ''); }).filter(Boolean);
      var all = Array.from(new Set(pts.concat(cols, forms)));
      if (!all.length) return;
      var text = all.join('；');
      idx[w.toLowerCase()] = text;
      var toks = _pointTokens(text);
      for (var i = 0; i < toks.length; i++) {
        var t = toks[i];
        if (!inv[t]) inv[t] = [];
        if (inv[t].indexOf(w.toLowerCase()) < 0) inv[t].push(w.toLowerCase());
      }
    });
    POINT_INDEX = idx;
    POINT_INVERTED = inv;
    POINT_READY = true;
  } catch (e) {
    console.warn('[考点索引] 构建失败（不影响其他功能）', e);
  }
}

/**
 * 搜索高考考点：返回考点文本里命中 q 的词条集合。
 * @param {string} q 小写查询词
 * @returns {Set<string>|null} 命中的单词集合（小写），索引未就绪返回 null
 */
function searchPointWords(q) {
  if (!POINT_READY || !q) return null;
  var hits = new Set();
  // 直接文本匹配（覆盖短语/长片段）
  try {
    Object.keys(POINT_INDEX).forEach(function (w) {
      if (POINT_INDEX[w].toLowerCase().indexOf(q) >= 0) hits.add(w);
    });
  } catch (e) {}
  return hits;
}

/**
 * 取某词的考点命中片段（用于在搜索结果里展示命中的考点）。
 */
function getPointSnippet(term, q, maxLen) {
  if (!POINT_READY) return '';
  var text = POINT_INDEX[String(term || '').toLowerCase()];
  if (!text) return '';
  var ql = String(q || '').toLowerCase();
  var pos = text.toLowerCase().indexOf(ql);
  if (pos < 0) return '';
  var start = Math.max(0, pos - 8);
  var frag = text.slice(start, start + (maxLen || 42));
  return (start > 0 ? '…' : '') + frag + (start + (maxLen || 42) < text.length ? '…' : '');
}

/**
 * 取某个词的拓展信息（词根、词缀、联想）。
 * 数据模块没就绪时返回 null —— 调用方本来就用 `enrichment && ...` 做守卫，
 * 所以首屏几百毫秒内详情页只是少了这一块，不会报错；到货后会触发一次重渲染。
 * @param {string} term 单词
 * @returns {object|null}
 */
function getWordEnrichment(term) {
  if (!_enrichMod || typeof _enrichMod.getWordEnrichment !== 'function') return null;
  try { return _enrichMod.getWordEnrichment(term); } catch (e) { return null; }
}

/** 后台加载 wordEnrichment 数据模块（不阻塞首屏）。 */
function loadEnrichment() {
  if (_enrichMod || _enrichLoading) return;
  _enrichLoading = true;
  import('./vendor/wordEnrichment').then(function (mod) {
    _enrichMod = mod;
    buildPointIndex();   // v3.6.3：构建考点搜索索引
    _enrichLoading = false;
    _emitBookData();   // 让详情页 / 闪卡重新渲染，把词根词缀补上
  }).catch(function (e) {
    _enrichLoading = false;
    console.error('[enrichment] 拓展词库加载失败（不影响背诵）', e);
  });
}

/* ---- 工具页纯数据（词根词缀 / 场景 / 易混词 / 数词日期 / 拼写 / 同反义对比，110KB）懒加载 ---- */
let sceneData = [];
let affixData = { prefixes: [], suffixes: [], roots: [] };
let confusingWordsData = [];
let numberDateData = { months: [], weekdays: [], seasons: [], dateWords: [], numbers: [], extraNumbers: [] };
let spellingData = [];
let seedSynonyms = [];
let seedAntonyms = [];
// v3.6.0：作文素材（节日/日期/衔接/句型）与高考短语（按介词、按动词分组，含考频）
let essayData = { festivals: [], dateExpressions: [], connectors: [], sentences: [] };
let gaokaoPhraseData = { byPreposition: [], byVerb: [] };
let _toolDataReady = false;
let _toolDataLoading = false;

/**
 * 后台加载工具页数据。加载前用「空结构」占位（不是 undefined），
 * 所以各工具页在数据到货前只是列表为空，不会抛错；到货后触发一次重渲染。
 */
function loadToolData() {
  if (_toolDataReady || _toolDataLoading) return;
  _toolDataLoading = true;
  import('./data/tool-data').then(function (mod) {
    sceneData = mod.sceneData || [];
    affixData = mod.affixData || affixData;
    confusingWordsData = mod.confusingWordsData || [];
    numberDateData = mod.numberDateData || numberDateData;
    spellingData = mod.spellingData || [];
    seedSynonyms = mod.seedSynonyms || [];
    seedAntonyms = mod.seedAntonyms || [];
    essayData = mod.essayData || essayData;
    gaokaoPhraseData = mod.gaokaoPhraseData || gaokaoPhraseData;
    _toolDataReady = true;
    _toolDataLoading = false;
    _emitBookData();
  }).catch(function (e) {
    _toolDataLoading = false;
    console.error('[tool-data] 工具页数据加载失败', e);
  });
}

/* ---- 默认头像（base64 JPEG，20KB）也挪出首屏；加载到之前用内置 SVG 占位 ---- */
let DEFAULT_AVATAR = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><circle cx="48" cy="48" r="48" fill="#dbeafe"/><circle cx="48" cy="38" r="16" fill="#93c5fd"/><path d="M16 90c4-18 16-27 32-27s28 9 32 27z" fill="#93c5fd"/></svg>'
);
let _avatarLoading = false;
let _avatarReady = false;

/**
 * v3.5.1：头像更换逻辑（compressAvatarImage / applyAvatar）已拆到
 * src/avatar-helper.js 懒加载，点击头像时才加载，避免占用首屏体积预算。
 */

/** 后台加载内置头像图片（我的页用），到货后重渲染替换占位图。 */
function loadDefaultAvatar() {
  if (_avatarReady || _avatarLoading) return;
  _avatarLoading = true;
  import('./avatarData').then(function (mod) {
    if (mod && mod.DEFAULT_AVATAR) DEFAULT_AVATAR = mod.DEFAULT_AVATAR;
    _avatarReady = true;
    _avatarLoading = false;
    _emitBookData();
  }).catch(function (e) {
    _avatarLoading = false;
    console.error('[avatar] 内置头像加载失败', e);
  });
}


/* 内置词库清单（v2.79.0）
   ---------------------------------------------------------------
   词条数据不再在模块加载期就算好，而是「登记 + 按需下载」：
     · BOOK_DEFS        —— 声明式清单：id / 名称 / 类型 / 来源 / 总词数 / 数据加载器
     · builtInBooks     —— 立刻可用的书对象（items 先为空数组），界面渲染不依赖数据
     · ensureBookData() —— 拉数据 + makeAllItems + 原地替换 items + 通知界面重渲染
   items 采用「原地替换」而不是新建书对象，是为了让 loadBooks()/删除词库/已掌握词库
   等已有逻辑（它们持有同一批对象引用）完全不用改。
   total 用来在数据到达前就显示正确词数（`已掌握 0/3599` 而不是 `0/0`）。 */
const BOOK_DEFS = [
  {
    id: 'gaokao-3500',
    name: '高考3500词',
    type: 'word',
    source: '高考3500词',
    total: 3599,
    load: () => import('./data/seeds-3500'),
    pick: (m) => m.seedWords3500,
  },
  {
    // v2.43.0 高考总汇词库：高考3500 + 人教版高中全模块 + CET4/6 拓展（去重）+ 词族拓展词
    // 收录高考考察点全部单词，可用于背诵与全库搜索
    // v2.79.0：名称里的词数由数据决定，数据到货后按真实长度回写（见 after）
    id: 'gaokao-master',
    name: '高考总汇词库',
    type: 'word',
    source: '高考总汇词库',
    total: 6503,
    load: () => import('./vendor/gaokaoMasterVocab'),
    pick: (m) => { initMasterVocab(m); return MASTER_VOCAB_ALL; },
    // v3.3.0：词库名不再内嵌数量（数量由列表按 items.length 实时显示，避免与真实数量对不上）
  },
  {
    // 688高频词：从高频词文档解析，按高考出现频次排序
    id: 'gaokao-688',
    name: '688高频词',
    type: 'word',
    source: '688高频词',
    total: 687,
    load: () => import('./data/seeds-688'),
    pick: (m) => m.seedWords688,
  },
  {
    id: 'gaokao-985',
    name: '985阅读理解核心词汇',
    type: 'word',
    source: '',
    total: 977,
    load: () => import('./data/seeds-985'),
    pick: (m) => m.seedWords985,
  },
  {
    id: 'gaokao-105',
    name: '105必考核心词(2021-2025)',
    type: 'word',
    source: '',
    total: 93,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedWords105,
  },
  {
    id: 'gaokao-exam',
    name: '近五年真题高频词',
    type: 'word',
    source: '',
    total: 508,
    load: () => import('./data/seeds-exam'),
    pick: (m) => m.seedWordsExam,
  },
  {
    id: 'gaokao-positive',
    name: '褒义词',
    type: 'word',
    source: '',
    total: 89,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedWordsPositive,
  },
  {
    id: 'gaokao-negative',
    name: '贬义词',
    type: 'word',
    source: '',
    total: 80,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedWordsNegative,
  },
  {
    id: 'gaokao-super',
    name: '超纲高频词',
    type: 'word',
    source: '',
    total: 98,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedWordsSuper,
  },
  {
    id: 'gaokao-conclusion',
    name: '逻辑结论词',
    type: 'phrase',
    source: '',
    total: 13,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedConclusion,
  },
  {
    id: 'gaokao-topic',
    name: '高考高频主题词',
    type: 'phrase',
    source: '',
    total: 31,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedTopic,
  },
  {
    id: 'gaokao-familiar-new',
    name: '熟词生义',
    type: 'phrase',
    source: '',
    total: 172,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedFamiliarNew,
  },
  {
    id: 'gaokao-dual-sentiment',
    name: '褒贬双性词',
    type: 'phrase',
    source: '',
    total: 17,
    load: () => import('./data/seeds-small'),
    pick: (m) => m.seedDualSentiment,
  },
];
/* ---- v2.91.0 初中「可选扩展词库」------------------------------------------
   从 BOOK_DEFS 摘出：默认完全不加载、不占词库列表、不参与启动并行数据加载，
   由用户在「我的」页主动点「下载」后才构建并加入 books（状态记在本机）。
   这样既满足「按需要选择是否下载」，也消除了 v2.90.0 启动时一次性构造
   2308 词条（两本各跑一次全库合并循环）导致的低端机 WebView ANR / OOM 闪退。 */
/* ===== v3.4.0 词库默认集与按需下载集 =====
   默认只保留 3500 / 高考总汇 / 688 / 985 四本；其余内置词库改为在「我的」页按需下载。
   下载词库仍复用 ensureBookData（数据随应用内置，无需联网），下载状态记在本机。 */
const CORE_BOOK_IDS = ['gaokao-3500', 'gaokao-master', 'gaokao-688', 'gaokao-985'];
const OPTIONAL_EXTRA_BOOK_DEFS = BOOK_DEFS.filter(function (d) { return CORE_BOOK_IDS.indexOf(d.id) < 0; });
const OPTIONAL_EXTRA_BOOK_IDS = OPTIONAL_EXTRA_BOOK_DEFS.map(function (d) { return d.id; });
const OPTIONAL_EXTRA_STORAGE_KEY = 'gaokao_optional_books_downloaded';
const BOOK_NAME_OVERRIDE_KEY = 'gaokao_book_name_overrides';

function getDownloadedOptionalIds() {
  try {
    var arr = JSON.parse(localStorage.getItem(OPTIONAL_EXTRA_STORAGE_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function setDownloadedOptionalIds(ids) {
  try { localStorage.setItem(OPTIONAL_EXTRA_STORAGE_KEY, JSON.stringify(ids)); } catch (e) {}
}
function getBookNameOverrides() {
  try {
    var o = JSON.parse(localStorage.getItem(BOOK_NAME_OVERRIDE_KEY) || '{}');
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  } catch (e) { return {}; }
}
// 原地应用词库名覆盖，保持与 _bookById 的引用共享（items 更新依赖此引用）
function applyNameOverride(book) {
  var ov = getBookNameOverrides();
  if (book && ov[book.id]) book.name = ov[book.id];
  return book;
}

const JUNIOR_BOOK_IDS = ['junior-core', 'junior-reading'];
const JUNIOR_STORAGE_KEY = 'gaokao_junior_downloaded';
const OPTIONAL_BOOK_DEFS = [
  {
    id: 'junior-core',
    name: '初中必考词',
    type: 'word',
    source: '初中必考词',
    total: 1902,
    pick: (mods) => buildJuniorSeed(mods[0].JUNIOR_CORE_WORDS, '初中必考', mods),
  },
  {
    id: 'junior-reading',
    name: '初中阅读词汇',
    type: 'word',
    source: '初中阅读词汇',
    total: 406,
    pick: (mods) => buildJuniorSeed(mods[0].JUNIOR_READING_WORDS, '初中阅读', mods),
  },
];

// 构建结果缓存在内存里：一次会话只构建一次；失败清空以便重试。
let _juniorBooksPromise = null;
function buildJuniorBooks() {
  if (_juniorBooksPromise) return _juniorBooksPromise;
  _juniorBooksPromise = loadJuniorData().then(function (mods) {
    // v2.92.0：分帧构造，每本之间让出主线程，杜绝一次同步生成 2308 词条造成 ANR
    return new Promise(function (resolve, reject) {
      var out = [];
      function step(i) {
        if (i >= OPTIONAL_BOOK_DEFS.length) return resolve(out);
        try {
          const def = OPTIONAL_BOOK_DEFS[i];
          const seed = def.pick(mods);
          const items = makeAllItems(seed, def.type, def.source);
          out.push({
            id: def.id,
            name: def.name,
            type: def.type,
            source: def.source,
            total: items.length,
            editable: false,
            items: items,
          });
        } catch (err) { return reject(err); }
        setTimeout(function () { step(i + 1); }, 0);
      }
      step(0);
    });
  }).catch(function (e) {
    _juniorBooksPromise = null;
    throw e;
  });
  return _juniorBooksPromise;
}

const BOOK_DEF_BY_ID = {};
const _bookById = {};

// v3.4.0：为全部词库建立对象与映射（保证 ensureBookData 可按需加载可选词库），
// 但 builtInBooks 默认只含核心 4 本；可选词库由用户在「我的」页下载后才加入列表。
const _allDefBooks = BOOK_DEFS.map(function (def) {
  const book = { id: def.id, name: def.name, editable: false, items: [], total: def.total };
  BOOK_DEF_BY_ID[def.id] = def;
  _bookById[def.id] = book;
  return book;
});
const builtInBooks = _allDefBooks.filter(function (b) { return CORE_BOOK_IDS.indexOf(b.id) >= 0; });
// 已掌握词库始终排在最后（内容由 progress 动态计算，见 App 里的 useEffect）
builtInBooks.push({ id: 'mastered-words', name: '已掌握词库', editable: false, items: [], total: 0 });

/* ---- 词库数据加载状态（供 UI 显示「加载中」/「加载失败」与排查用） ---- */
const BOOK_DATA_STATE = {};          // id -> 'loading' | 'ready' | 'error'
const BOOK_DATA_ERRORS = {};         // id -> 面向用户的简短失败原因（成功后清除）
const _bookLoadPromises = {};
const _bookDataSubs = new Set();

/**
 * 把动态 import 的底层异常压成一句人能看懂的短原因。
 * 控制台仍保留完整异常，页面只展示这一句，避免把 URL / 堆栈糊到用户脸上。
 * @param {unknown} e 异常对象
 * @returns {string} 简短中文原因
 */
function briefBookDataError(e) {
  const msg = String((e && (e.message || e)) || '');
  if (/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(msg)) {
    return '词库分片下载失败，请检查网络后重试';
  }
  if (/Failed to fetch|NetworkError|net::ERR|网络/i.test(msg)) {
    return '网络请求失败，请检查网络后重试';
  }
  if (/timeout|timed out|超时/i.test(msg)) {
    return '下载超时，请重试';
  }
  return '词库数据读取失败，请重试';
}

/**
 * 订阅「词库数据有更新」：每拉到一个词库的数据就会回调一次。
 * @param {Function} cb 回调
 * @returns {Function} 取消订阅
 */
function onBookData(cb) {
  if (typeof cb !== 'function') return function () {};
  _bookDataSubs.add(cb);
  return function () { _bookDataSubs.delete(cb); };
}

function _emitBookData() {
  _bookDataSubs.forEach(function (cb) {
    try { cb(); } catch (e) { console.error('[book-data] 订阅回调异常', e); }
  });
}

/* 浏览器会把「动态 import 失败」记在 module map 里：同一个 URL 再次 import
   会直接复用失败结果，连请求都不发。所以重试必须换一个 URL 才能真的重新下载。
   build-web.js 会在产物里把分片引用包一层 window.__bookChunkUrl()；
   递增 nonce 后 URL 带上 ?r=N。
   单文件产物没有分片（import() 已被静态化），这个函数不会被调用。 */
let _bookChunkNonce = 0;
/**
 * 给分片 URL 附加当前重试代号，绕开浏览器对失败模块的缓存。
 * @param {string} url 原始分片相对路径
 * @returns {string} 可能带 ?r=N 的 URL
 */
function bookChunkUrl(url) {
  return _bookChunkNonce > 0
    ? url + (url.indexOf('?') >= 0 ? '&' : '?') + 'r=' + _bookChunkNonce
    : url;
}
try { window.__bookChunkUrl = bookChunkUrl; } catch (e) {}

/**
 * 确保某个内置词库的数据已就位（幂等，重复调用只下载一次）。
 * @param {string} id 词库 id
 * @returns {Promise<object|null>} 就绪后的书对象，失败返回 null
 */
function ensureBookData(id) {
  if (_bookLoadPromises[id]) return _bookLoadPromises[id];
  const def = BOOK_DEF_BY_ID[id];
  const book = _bookById[id];
  if (!def || !book) return Promise.resolve(null);
  BOOK_DATA_STATE[id] = 'loading';
  delete BOOK_DATA_ERRORS[id];
  _emitBookData();
  _bookLoadPromises[id] = def.load().then(function (mod) {
    const seed = def.pick(mod) || [];
    book.items = makeAllItems(seed, def.type, def.source);
    if (typeof def.after === 'function') {
      try { def.after(mod, book); } catch (e) { console.error('[book-data] after 钩子异常: ' + id, e); }
    }
    BOOK_DATA_STATE[id] = 'ready';
    delete BOOK_DATA_ERRORS[id];
    /* 词数对不上说明「改了 data/seeds-*.js 但没同步 BOOK_DEFS.total」，
       界面上的 (词数) 会显示旧数字，这里留一条明确的告警方便排查。 */
    if (book.total > 0 && (book.items || []).length !== book.total) {
      console.warn('[book-data] 词数与 BOOK_DEFS.total 不一致: ' + id + ' items=' + (book.items || []).length + ' total=' + book.total);
    }
    _emitBookData();
    return book;
  }).catch(function (e) {
    BOOK_DATA_STATE[id] = 'error';
    BOOK_DATA_ERRORS[id] = briefBookDataError(e);
    console.error('[book-data] 词库数据加载失败: ' + id, e);
    _emitBookData();
    return null;
  });
  return _bookLoadPromises[id];
}

/**
 * 重试所有加载失败的内置词库。
 * 失败的 Promise 会被 _bookLoadPromises 缓存，不清掉的话再调 ensureBookData
 * 只会立刻拿到同一个失败结果，所以这里先删缓存 + 清 error 标记，再重新拉取。
 * 一次把所有失败词库都重试，避免用户切一本要点一次、也避免提示重复叠加。
 * @returns {string[]} 本次发起重试的词库 id 列表
 */
function retryBookData() {
  const ids = Object.keys(BOOK_DATA_STATE).filter(function (id) {
    return BOOK_DATA_STATE[id] === 'error';
  });
  if (ids.length === 0) return ids;
  // 换一批 URL：否则浏览器直接复用上次失败的 module map 结果，重试等于没点
  _bookChunkNonce += 1;
  ids.forEach(function (id) {
    delete _bookLoadPromises[id];
    delete BOOK_DATA_ERRORS[id];
    delete BOOK_DATA_STATE[id];
  });
  // 先通知界面「回到加载中」，再发起请求；否则用户点了重试还看着旧的错误文案
  _emitBookData();
  ids.forEach(function (id) { ensureBookData(id); });
  return ids;
}

/**
 * 首屏渲染完成后启动的后台数据加载。
 * 顺序：默认词库（背诵/听读页立即可用）→ 其余词库并行 → 词根词缀拓展。
 */
function loadBookDataInBackground() {
  // 暴露加载状态，便于线上排查「某个词库没出来」（不影响业务逻辑）
  try {
    window.__bookDataState = BOOK_DATA_STATE;
    window.__bookDataErrors = BOOK_DATA_ERRORS;
    window.__retryBookData = retryBookData;
  } catch (e) {}
  // 默认词库最优先：背诵页 / 听读页一进去就要有词
  ensureBookData('gaokao-3500').then(function () {
    /* 其余词库等默认词库就绪后再并行拉：
       小水管（2G/弱 4G）上并发 6 个大 chunk 会互相抢带宽，把「背诵页出第一题」
       拖慢好几秒；串行化这一步之后，首屏词库能独享带宽。 */
    // v3.4.0：默认只加载核心词库；可选词库仅加载用户已下载的，避免启动时拉全部数据
    CORE_BOOK_IDS.forEach(function (id) { if (id !== 'gaokao-3500') ensureBookData(id); });
    getDownloadedOptionalIds().forEach(function (id) { ensureBookData(id); });
    setTimeout(loadEnrichment, 1200);
    setTimeout(loadToolData, 1600);
  });
  // 头像只有 21KB，且只在「我的」页用，先挂着下载即可
  try { loadDefaultAvatar(); } catch (e) {}
}

/* ============================
   四、背诵模式配置
   ============================ */

const choiceModes = [
  { id: 'en-to-cn', name: '英文选中文' },
  { id: 'cn-to-en', name: '中文选英文' },
  { id: 'sentence', name: '例句语境' },
  { id: 'passage', name: '真题文章' },
  { id: 'flashcard', name: '闪卡模式' }
];


/* ============================
   六、进度追踪和设置
   ============================ */

const PROGRESS_KEY = 'gaokao_progress';

/* ============================================================
   v2.84.0 真题文章联答：数据与判分
   ------------------------------------------------------------
   文章数据在独立分片 data/exam-passages.js，全部来自历年高考英语
   真题阅读原文（逐字保留、不改写、不编造），App 挂载后按需加载。
   ============================================================ */
let EXAM_PASSAGES = [];
let EXAM_DISTRACTORS = [];
let EXAM_PASSAGES_META = null;

/* 归一化作答：去空白/标点/词性前缀/「的、地、得」尾字 */
function paNorm(v) {
  return String(v == null ? '' : v)
    .toLowerCase()
    .replace(/[\s\u3000，,。.；;！!？?、:：'"“”‘’()（）\[\]【】]/g, '')
    .replace(/^(?:n|vt|vi|v|adj|adv|ad|a|prep|pron|conj|interj|art|num|aux|modal|abbr)\./, '')
    .replace(/[的地得]$/, '')
    .trim();
}
/* 极简英文词形还原，容忍复数 / 时态 / 副词等变化 */
function paStem(w) {
  if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.length > 5) return w.replace(/(ing|ed|es|s|ly)$/, '');
  return w;
}
/* 编辑距离（只需判断 ≤1 的拼写容错） */
function paLev(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 99;
  let i = 0, j = 0, diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    diff++;
    if (diff > 1) return 99;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return diff + (a.length - i) + (b.length - j);
}
/* 中文字符 bigram Dice 相似度，用于「大概意思符合」的宽松判断 */
function paBigrams(t) {
  const out = [];
  if (t.length === 1) return [t];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}
function paDice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = paBigrams(a), B = paBigrams(b), cnt = new Map();
  for (const x of A) cnt.set(x, (cnt.get(x) || 0) + 1);
  let hit = 0;
  for (const y of B) { const c = cnt.get(y) || 0; if (c > 0) { hit++; cnt.set(y, c - 1); } }
  return 2 * hit / (A.length + B.length);
}
/* 填空判分：只判断「意思是否大致相符」，不要求逐字一致。
   英文输入：目标词 / 词形变化 / 拼写差 1 字符都算对；
   中文输入：与核心释义或任一词库义项相同、互相包含、或 bigram 相似度 ≥0.34 即算对。*/
function paBlankCorrect(input, b) {
  const q = paNorm(input);
  if (!q) return false;
  const word = String(b[0] || ''), core = String(b[1] || ''), senses = b[2] || [];
  if (/^[a-z\-]+$/.test(q)) {
    if (q === word || paStem(q) === paStem(word)) return true;
    if (word.length >= 5 && paLev(q, word) <= 1) return true;
    return false;
  }
  const targets = [core].concat(senses).map(paNorm).filter(x => x.length >= 2);
  for (const t of targets) {
    if (q === t) return true;
    const short = Math.min(q.length, t.length), long = Math.max(q.length, t.length);
    if (short >= 2 && (t.indexOf(q) >= 0 || q.indexOf(t) >= 0) && long <= short * 2 + 2) return true;
    if (paDice(q, t) >= 0.34) return true;
  }
  return false;
}
/* 选项方式：从真实词库单词池中，按目标词哈希稳定挑 3 个长度接近的干扰词 */
function paChoiceSet(word, pool) {
  let h = 0;
  for (let i = 0; i < word.length; i++) h = (h * 31 + word.charCodeAt(i)) >>> 0;
  const cands = pool.filter(w => w !== word && Math.abs(w.length - word.length) <= 3 && w.charAt(0) !== word.charAt(0));
  const picked = [];
  for (let i = 0; i < cands.length && picked.length < 3; i++) {
    const w = cands[(h + i * 7919) % cands.length];
    if (w && picked.indexOf(w) < 0) picked.push(w);
  }
  for (let i = 0; i < pool.length && picked.length < 3; i++) {
    const w = pool[i];
    if (w !== word && picked.indexOf(w) < 0) picked.push(w);
  }
  const all = picked.slice(0, 3);
  all.splice(h % (all.length + 1), 0, word);
  return all;
}

/* 真题文章联答卡：一篇文章多个空一起作答，支持「选项 / 填空」两种回答方式。
   key={passageIdx} 由父组件传入，换一篇时自动重置局部作答状态。 */
function PassagePractice(props) {
  const passage = props.passage, meta = props.meta, way = props.way;
  const pool = props.pool, idx = props.idx, total = props.total;
  const [answers, setAnswers] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const blanks = passage.b;
  const n = blanks.length;
  const sets = useMemo(() => blanks.map(b => paChoiceSet(b[0], pool)), [passage, pool]);

  function setAns(i, v) { setAnswers(a => { const o = Object.assign({}, a); o[i] = v; return o; }); }
  function reset() { setAnswers({}); setSubmitted(false); }

  const judge = [];
  for (let i = 0; i < n; i++) {
    judge.push(way === 'choice' ? answers[i] === blanks[i][0] : paBlankCorrect(answers[i], blanks[i]));
  }
  const score = judge.filter(Boolean).length;
  const filled = Object.keys(answers).filter(k => String(answers[k]).trim().length > 0).length;

  function submit() {
    if (submitted) return;
    setSubmitted(true);
    if (props.onFinish) props.onFinish(score, n);
  }

  return (
    <div className="card passageCard">
      <div className="cardMeta">
        <span className="passageBadge">高考真题 · {passage.y} {passage.r}{passage.l ? ' ' + passage.l + ' 篇' : ''}</span>
        <span className="passageCount">第 {idx % total + 1}/{total} 篇</span>
      </div>

      <div className="passageArticle">
        {passage.t.split(String.fromCharCode(0xE000)).map((seg, i) => (
          <React.Fragment key={i}>
            <span>{seg}</span>
            {i < n && <span className={'passageBlankMark' + (submitted ? (judge[i] ? ' ok' : ' bad') : '')}>&nbsp;[{i + 1}]&nbsp;</span>}
          </React.Fragment>
        ))}
      </div>
      <p className="passageScrollHint">↑ 文章较长，可上下滑动阅读全文</p>

      <div className="passageWayRow">
        <div className="passageWayBtns">
          <button className={way === 'choice' ? 'active' : ''} onClick={() => { props.onWayChange('choice'); reset(); }}>选项</button>
          <button className={way === 'blank' ? 'active' : ''} onClick={() => { props.onWayChange('blank'); reset(); }}>填空</button>
        </div>
        <span className="muted">共 {n} 空 · 一起作答</span>
      </div>
      <p className="passageTip">{way === 'choice'
        ? '根据上下文，从四个英文单词中选出该空应填的词。'
        : '不给任何选项：写出这个词的意思即可（中文或英文都行），大概意思相符就判正确，不要求逐字一致。'}</p>

      <div className="passageBlanks">
        {blanks.map((b, i) => (
          <div className="passageBlankRow" key={i}>
            <span className="passageBlankNo">{i + 1}</span>
            {way === 'choice' ? (
              <div className="passageOpts">
                {sets[i].map(w => (
                  <button key={w}
                    className={'passageOpt' + (answers[i] === w ? ' picked' : '') + (submitted ? (w === b[0] ? ' right' : (answers[i] === w ? ' wrong' : '')) : '')}
                    disabled={submitted}
                    onClick={() => setAns(i, w)}>{w}</button>
                ))}
              </div>
            ) : (
              <input className={'passageInput' + (submitted ? (judge[i] ? ' right' : ' wrong') : '')}
                value={answers[i] || ''} disabled={submitted}
                placeholder="写出意思（中文或英文）"
                onChange={e => setAns(i, e.target.value)} />
            )}
            {submitted && <span className={'passageJudge' + (judge[i] ? ' ok' : ' bad')}>{judge[i] ? '✓' : '✗'}</span>}
          </div>
        ))}
      </div>

      {!submitted ? (
        <button className="primary passageSubmit" onClick={submit} disabled={filled === 0}>提交答案（{filled}/{n}）</button>
      ) : (
        <div className="passageResult">
          <div className="passageScore">答对 {score}/{n} · {score === n ? '全对' : score >= Math.ceil(n / 2) ? '不错，继续' : '再练一篇'}</div>
          {blanks.map((b, i) => (
            <div className={'passageResultRow' + (judge[i] ? ' ok' : ' bad')} key={i}>
              <b>{i + 1}. {b[0]}</b>
              <span>{b[1]}{b[2] && b[2].length > 1 ? '（' + b[2].slice(0, 4).join(' / ') + '）' : ''}</span>
              {way === 'blank' && <em>你写：{String(answers[i] || '（空）')}</em>}
            </div>
          ))}
          <div className="passageActions">
            <button className="smallBtn" onClick={reset}>再做一次</button>
            <button className="primary" onClick={props.onNext}>换一篇真题 →</button>
          </div>
        </div>
      )}

      <p className="passageSource">{meta ? meta.notice : '文章取自历年高考英语真题原文，逐字保留，未改写、未编造。'}</p>
    </div>
  );
}

const SETTINGS_KEY = 'gaokao_settings';
const MODE_KEY = 'gaokao_practice_mode';
const STUDYLOG_KEY = 'gaokao_study_log';
const STUDY_WORDS_KEY = 'gaokao_study_words_log';
const WRONG_KEY = 'gaokao_wrong_words';

function loadProgress() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
    // 兼容旧数据：旧格式 key 如 "word-0-abandon" 或 "phrase-5-take-off"
    // 注意：不能简单地用 includes('-') 判断，因为合法 term 也可能含连字符（如 pass-by）
    // 旧格式特征：以 "word-" 或 "phrase-" 开头，后跟数字，再跟连字符和 term
    const oldKeyPattern = /^(word|phrase)-\d+-/;
    const hasOldKeys = Object.keys(raw).some(k => oldKeyPattern.test(k));
    // 检查是否有非小写 key 或含空格的 key（旧数据大小写敏感/空格迁移）
    const needsMigration = Object.keys(raw).some(k =>
      k !== k.toLowerCase().trim() || oldKeyPattern.test(k)
    );
    if (needsMigration) {
      const converted = {};
      Object.entries(raw).forEach(([k, v]) => {
        let key = k;
        const oldMatch = k.match(oldKeyPattern);
        if (oldMatch) {
          // 旧格式 key 如 "word-0-abandon"，提取 term（去掉前缀 "word-0-" 部分）
          key = k.slice(oldMatch[0].length);
        }
        // 统一转为小写并去空格，确保大小写/空格不敏感匹配
        key = key.toLowerCase().trim();
        // 如果转换后 key 已存在（如旧数据中 "word-0-pass-by" 和 "pass-by" 同时存在），保留 mastered 状态
        if (converted[key] !== 'mastered' && v === 'mastered') {
          converted[key] = v;
        } else if (!(key in converted)) {
          converted[key] = v;
        }
      });
      // 保存转换后的数据
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(converted));
      return converted;
    }
    return raw;
  } catch { return {}; }
}

function saveProgress(progress) {
  localStorage.setItem(PROGRESS_KEY, JSON.stringify(progress));
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    // v2.50.0 独立存储背诵模式，防止设置对象变化时模式丢失
    const savedMode = localStorage.getItem(MODE_KEY);
    if (savedMode && !saved.mode) saved.mode = savedMode;
    const merged = {
      dailyGoal: 50,
      // v3.8.0：每日背单词提醒（仅原生 App 生效，网页端设置但无原生桥接）
      remindEnabled: false,
      remindHour: 20,
      remindMinute: 0,
      speakRate: 0.78,
      mode: 'en-to-cn',
      difficulty: 'easy',
      detailMode: 'brief',
      shuffleMode: false,
      autoJump: false,
      autoJumpDelay: 1500,
      showAnnouncement: true,
      autoMaster: false,
      volumeKeyNav: false,
      // v2.80.0：护眼模式（暖色低蓝光单开关）
      eyeCare: false,
      // v3.9.0：全局字号缩放与深色模式（持久化在 gaokao_settings）
      fontScale: 1,
      darkMode: false,
      // v2.80.0：艾宾浩斯记忆法（按遗忘曲线安排复习）
      ebbinghaus: false,
      // v2.80.0：答题音效
      soundEnabled: false,
      soundCorrect: 'c1',
      soundWrong: 'w1',
      // v2.82.0：答题后是否显示该单词全部考点（默认关，只给其他选项单词的中文对照）
      answerFullPoints: false,
      // v2.83.0：优先背诵高考高频词（默认关，保持词库原顺序）
      freqFirst: false,
      // v3.1.0：背诵中文义项范围 highfreq 高考频中文 / familiar 熟词生义 / random 随机
      meaningScope: 'highfreq',
      // v2.84.0：真题文章联答的默认回答方式（choice=四选一英文词 / blank=宽松语义填空）
      passageWay: 'choice',
      // v2.85.0：导入生词后自动联网补全关联词与考频（免密钥，可关闭）
      netEnrich: true,
      // v2.55.9: 自动发音开关归一。
      // v2.44.0 已把"背诵新词自动发音"与"跳转自动发音"合并为一个开关，
      // 但老版本保存的设置里没有 autoSpeak 字段，旧默认 false 会导致：
      // 开关显示为"开"（读的是 navAutoSpeak），实际 autoSpeak=false，自动发音永不触发。
      // 迁移规则：saved 无 autoSpeak 字段时从 navAutoSpeak 派生，两者归一为同一值。
      navAutoSpeak: true,
      ...saved
    };
    if (!('autoSpeak' in saved) || typeof saved.autoSpeak !== 'boolean') {
      merged.autoSpeak = merged.navAutoSpeak !== false;
    }
    merged.navAutoSpeak = merged.autoSpeak !== false;
    return merged;
  } catch {
    const savedMode = localStorage.getItem(MODE_KEY);
    return { dailyGoal: 50, remindEnabled: false, remindHour: 20, remindMinute: 0, speakRate: 0.78, mode: savedMode || 'en-to-cn', difficulty: 'easy', detailMode: 'brief', shuffleMode: false, autoJump: false, autoJumpDelay: 1500, showAnnouncement: true, autoSpeak: true, autoMaster: false, navAutoSpeak: true, volumeKeyNav: false, eyeCare: false, fontScale: 1, darkMode: false, ebbinghaus: false, soundEnabled: false, soundCorrect: 'c1', soundWrong: 'w1', answerFullPoints: false, freqFirst: false, meaningScope: 'highfreq', passageWay: 'choice', netEnrich: true };
  }
}

function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  // v2.50.0 独立存储背诵模式，确保永不丢失
  if (settings.mode) localStorage.setItem(MODE_KEY, settings.mode);
}

function loadBooks() {
  // v3.4.0：应用用户重命名（内置/可选词库名覆盖持久化在 BOOK_NAME_OVERRIDE_KEY）
  var ov = getBookNameOverrides();
  builtInBooks.forEach(function (b) { if (ov[b.id]) b.name = ov[b.id]; });
  try {
    const saved = JSON.parse(localStorage.getItem('customBooks') || '[]');
    return [...builtInBooks, ...saved];
  } catch {
    return [...builtInBooks];
  }
}

function saveCustomBooks(books) {
  localStorage.setItem('customBooks', JSON.stringify(books.filter(b => b.editable)));
}

/* ============================
   v2.80.0：艾宾浩斯记忆法
   ---------------------------------------------------------------
   开启后，每词记录「下次复习时间」，按遗忘曲线间隔递推：
   20分钟 → 1小时 → 9小时 → 1天 → 2天 → 6天 → 15天 → 35天。
   答对：进入下一间隔；答错：回到第 1 间隔（20 分钟后重排）。
   背诵页会把「已到期（含新词）」的词优先排到前面。
   数据存 localStorage，老用户无此字段时自然视为新词。
   ============================ */
const EB_INTERVALS = [
  20 * 60 * 1000,        // 20 分钟
  60 * 60 * 1000,        // 1 小时
  9 * 60 * 60 * 1000,    // 9 小时
  24 * 60 * 60 * 1000,   // 1 天
  2 * 24 * 60 * 60 * 1000,  // 2 天
  6 * 24 * 60 * 60 * 1000,  // 6 天
  15 * 24 * 60 * 60 * 1000, // 15 天
  35 * 24 * 60 * 60 * 1000  // 35 天
];
const EB_KEY = 'gaokao_review_schedule';
function loadReviewSchedule() {
  try { return JSON.parse(localStorage.getItem(EB_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function saveReviewSchedule(s) {
  try { localStorage.setItem(EB_KEY, JSON.stringify(s)); } catch (e) {}
}
const _reviewSchedule = loadReviewSchedule();
// v3.9.2：背诵三档自评复用同一张复习调度表（认识 / 模糊 / 不认识）
// level 缺省时保持旧选择题行为（correct=true 升一级，false 重置）。
function recordEbbinghaus(term, correct, level) {
  const k = termKey(term);
  const cur = _reviewSchedule[k] || { l: 0, d: 0 };
  let l;
  if (level === 'known' || (level == null && correct)) {
    l = Math.min((cur.l || 0) + 1, EB_INTERVALS.length - 1);
  } else if (level === 'vague') {
    l = Math.min(Math.max(cur.l || 0, 0), 1);
  } else {
    l = 0;
  }
  cur.l = l;
  cur.d = Date.now() + EB_INTERVALS[l];
  cur.level = level || (correct ? 'known' : 'unknown');
  _reviewSchedule[k] = cur;
  saveReviewSchedule(_reviewSchedule);
  return cur.d;
}
function formatReviewDelay(ts) {
  const ms = Math.max(0, (ts || 0) - Date.now());
  if (ms < 60 * 60 * 1000) return Math.max(1, Math.ceil(ms / (60 * 1000))) + ' 分钟后';
  if (ms < 24 * 60 * 60 * 1000) return Math.max(1, Math.round(ms / (60 * 60 * 1000))) + ' 小时后';
  return Math.max(1, Math.round(ms / (24 * 60 * 60 * 1000))) + ' 天后';
}
// 排序键：到期时间越早（含新词 d=0）越靠前
function ebSortKey(item) {
  const e = _reviewSchedule[termKey(item.term)];
  return e ? e.d : 0;
}

/* ============================
   v2.80.0：答题音效（真实 MP3，base64 内嵌，离线可用）
   ================================================================ */
function playAnswerSfx(isCorrect, correctId, wrongId) {
  const list = isCorrect ? SFX_CORRECT : SFX_WRONG;
  const id = isCorrect ? correctId : wrongId;
  const item = list.find(s => s.id === id) || list[0];
  if (!item || !item.data) return;
  try {
    const a = new Audio(item.data);
    a.volume = 1;
    const p = a.play();
    if (p && typeof p.catch === 'function') p.catch(function () {});
  } catch (e) {}
}

function loadStudyLog() {
  try { return JSON.parse(localStorage.getItem(STUDYLOG_KEY) || '{}'); } catch { return {}; }
}

function saveStudyLog(log) {
  localStorage.setItem(STUDYLOG_KEY, JSON.stringify(log));
}

function loadStudyWordsLog() {
  try { return JSON.parse(localStorage.getItem(STUDY_WORDS_KEY) || '{}'); } catch { return {}; }
}

function saveStudyWordsLog(log) {
  localStorage.setItem(STUDY_WORDS_KEY, JSON.stringify(log));
}


function loadWrongWords() {
  try { return JSON.parse(localStorage.getItem(WRONG_KEY) || '[]'); } catch { return []; }
}

function saveWrongWords(words) {
  localStorage.setItem(WRONG_KEY, JSON.stringify(words));
}

function getToday() {
  return new Date().toISOString().slice(0, 10);
}

function getStreakDays(log) {
  let streak = 0;
  const d = new Date();
  // 从今天开始往前数连续打卡天数
  while (true) {
    const key = d.toISOString().slice(0, 10);
    if (log[key] && log[key] > 0) {
      streak++;
      d.setDate(d.getDate() - 1);
    } else {
      break;
    }
  }
  return streak;
}

function getStudyDays(log) {
  return Object.keys(log).filter(k => log[k] > 0).length;
}

/* ============================
   七、文本解析工具
   ============================ */

const POS_WORDS = ['modal v', 'phrasal v', 'vt', 'vi', 'n', 'v', 'a', 'ad', 'adj', 'adv', 'prep', 'conj', 'pron', 'num', 'art', 'interj', 'aux', 'pl', 'abbr'];
const POS_ALIASES = { a: 'adj', ad: 'adv' };
const POS_REGEX_SOURCE = '(?:modal\\s*v|phrasal\\s*v|vt|vi|adj|adv|prep|conj|pron|num|art|interj|aux|abbr|pl|ad|a|n|v)';
const POS_REGEX = new RegExp(`(?:^|[\\s,，;；|/])((?:${POS_REGEX_SOURCE})(?:\\s*[/&、]\\s*(?:${POS_REGEX_SOURCE}))*)`, 'i');
const POS_GLOBAL_REGEX = new RegExp(`(?:^|[\\s,，;；|/])(${POS_REGEX_SOURCE})`, 'gi');
const LABEL_REGEX = /(考点|重点|核心|用法|搭配|短语|例句|易错|辨析|派生|同义|反义|词组|固定搭配|语法)\s*[:：]?/g;

/* 词性分类标签 */
const POS_CATEGORIES = [
  { id: '全部', label: '全部' },
  { id: 'n.', label: '名词' },
  { id: 'vt.', label: '动词' },
  { id: 'vi.', label: '动词' },
  { id: 'v.', label: '动词' },
  { id: 'adj.', label: '形容词' },
  { id: 'adv.', label: '副词' },
  { id: 'prep.', label: '介词' },
  { id: 'conj.', label: '连词' },
  { id: 'pron.', label: '代词' },
  { id: '其他', label: '其他' },
];

/* 根据词性pos文本匹配分类 */
function getPosCategory(pos) {
  if (!pos) return '其他';
  const p = pos.toLowerCase();
  if (p.startsWith('n.') || p.startsWith('n/')) return 'n.';
  if (p.startsWith('vt.') || p.startsWith('vi.') || p.startsWith('v.') || p.startsWith('v/')) return 'vt.';
  if (p.startsWith('adj.') || p.startsWith('adj/')) return 'adj.';
  if (p.startsWith('adv.') || p.startsWith('adv/')) return 'adv.';
  if (p.startsWith('prep.') || p.startsWith('prep/')) return 'prep.';
  if (p.startsWith('conj.') || p.startsWith('conj/')) return 'conj.';
  if (p.startsWith('pron.') || p.startsWith('pron/')) return 'pron.';
  return '其他';
}

/* 获取筛选后的词性分类（合并同类） */
function getPosFilterList() {
  return [
    { id: '全部', label: '全部' },
    { id: 'n.', label: '名词' },
    { id: 'vt.', label: '动词' },
    { id: 'adj.', label: '形容词' },
    { id: 'adv.', label: '副词' },
    { id: 'prep.', label: '介词' },
    { id: 'conj.', label: '连词' },
    { id: 'pron.', label: '代词' },
    { id: '其他', label: '其他' },
  ];
}

function normalizePos(posText, isPhrase) {
  if (isPhrase) return '短语';
  // v2.81.3：没词性时不再写死「待标注」占位（用户导入 / 内置解析词库会走到这里，
  // 那个字面值会被词性标签直接显示出来）。改为空值 → 界面不渲染词性标签。
  if (!posText) return '';
  return posText.toLowerCase().replace(/，/g, '/').replace(/、/g, '/').replace(/&/g, '/').replace(/\s+/g, ' ')
    .split('/').map(p => p.trim().replace(/\.+$/, '')).filter(Boolean)
    .map(p => { const a = POS_ALIASES[p] || p; return (POS_WORDS.includes(p) || POS_WORDS.includes(a)) ? `${a.endsWith('.') ? a : a + '.'}` : p.endsWith('.') ? p : `${p}.`; })
    .filter((v, i, arr) => arr.indexOf(v) === i).join('/') || '';
}

function collectPosText(text) {
  return [...text.matchAll(POS_GLOBAL_REGEX)].map(m => m[1]).filter(Boolean).join('/');
}

function cleanOcrText(text) {
  return (text || '').replace(/\r/g, '\n')
    .replace(/["""]/g, '"').replace(/['']/g, "'")
    .replace(/[—–]/g, '-').replace(/：/g, ':').replace(/；/g, ';')
    .replace(/，/g, ',').replace(/。/g, '.').replace(/[|｜]/g, ' ')
    .replace(/\u00a0/g, ' ').replace(/[\u200b-\u200f]/g, '')
    .replace(/\n{2,}/g, '\n').trim();
}

// 提取词干（去掉常见词性后缀），用于词族关联
/* v2.95.0：词干还原是纯函数，但内置检索里同一个词会被重复计算上千次
   （findWordFamily 与 findConfusingWords 都对全库每个 other 调 getStem）。
   加一层带上限的记忆化缓存，语义完全不变、消除绝大部分重复运算。 */
const _stemCache = new Map();
const _STEM_CACHE_MAX = 40000;
function getStem(word) {
  if (!word || word.length < 3) return word;
  const _ck = word.toLowerCase();
  const _hit = _stemCache.get(_ck);
  if (_hit !== undefined) return _hit;
  // 注意：不包含 'y' 作为独立后缀，因为 rely→rel 会误匹配 relax
  // 不包含 'ation'/'ition'，因为 'tion' 已能处理，避免 creation→cre 过度剥离
  // y→i 的还原在剥离其他后缀时处理（如 happiness→happi→happy）
  // 'sis' 用于 analysis→analy, 'yze'/'yse' 用于 analyze→anal
  // 新增: 'th'(growth/warmth/width), 'dom'(freedom/wisdom), 'ance/ence'(distance/existence),
  // 'ant/ent'(distant/student), 'ure'(mixture/failure), 'age'(storage/marriage),
  // 'ship'(friendship/relationship), 'hood'(childhood/neighborhood)
  const suffixes = ['fully', 'ation', 'ition', 'tion', 'sion', 'ment', 'ness', 'ity', 'ance', 'ence', 'ant', 'ent', 'ure', 'age', 'ship', 'hood', 'dom', 'th', 'ly', 'ful', 'less', 'ous', 'ive', 'able', 'ible', 'al', 'ic', 'er', 'or', 'ist', 'ize', 'ise', 'en', 'ed', 'ing', 'sis', 'yze', 'yse'];
  let result = word.toLowerCase();
  let prev = '';
  let rounds = 0;
  // 最多剥离3轮后缀（如 typically → typic → typ）
  while (prev !== result && rounds < 3) {
    prev = result;
    for (const s of suffixes) {
      if (result.endsWith(s) && result.length > s.length + 2) {
        let stem = result.slice(0, -s.length);
        // 处理双写辅音：如 stopped → stop
        if (/([bcdfghjklmnpqrstvwxz])\1$/.test(stem)) stem = stem.slice(0, -1);
        // 处理 y → i：如 happiness → happy (stem=happi, 还原为 happy)
        if (stem.endsWith('i') && !/^[aeiou]/.test(result)) {
          const withY = stem.slice(0, -1) + 'y';
          if (withY.length >= 2) { result = withY; break; }
        }
        // 处理 e 还原：如 beautiful → beauty (beauti → beauty)
        if (stem.endsWith('i') && result.endsWith('ful')) {
          const withY = stem.slice(0, -1) + 'y';
          if (withY.length >= 2) { result = withY; break; }
        }
        result = stem;
        break;
      }
    }
    rounds++;
  }
  if (_stemCache.size >= _STEM_CACHE_MAX) _stemCache.clear();
  _stemCache.set(_ck, result);
  return result;
}

// 辅音交替对：同一词根在不同词性中常见的辅音变化
const CONSONANT_ALT_PAIRS = new Set(['cs', 'fv', 'sz', 'bp', 'dt']);

// 检查两个词干是否仅因辅音交替而不同（如 advise/advice, believe/belief, describe/description）
function isConsonantAltMatch(a, b) {
  if (!a || !b || a.length < 6 || b.length < 6 || a.length !== b.length || a === b) return false;
  const prefix = commonPrefixLen(a, b);
  if (prefix < 5) return false;
  let diffs = 0;
  for (let i = prefix; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const pair = [a[i], b[i]].sort().join('');
    if (CONSONANT_ALT_PAIRS.has(pair)) diffs++;
    else return false;
  }
  return diffs === 1;
}

// 判断字符是否为元音（含y，用于派生词匹配）
function isVowelLike(ch) {
  return 'aeiouy'.includes(ch);
}

// 检查两个词干是否仅因元音变化或元音+辅音交替而不同
// 如 choose/choice (oo→oi + s↔c), strong/strength (o→e)
function isDerivationMatch(a, b) {
  if (!a || !b || a.length < 5 || b.length < 5 || a.length !== b.length || a === b) return false;
  const prefix = commonPrefixLen(a, b);
  if (prefix < 5) return false;
  let vowelDiffs = 0;
  let consonantAltDiffs = 0;
  for (let i = prefix; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const aVowel = isVowelLike(a[i]);
    const bVowel = isVowelLike(b[i]);
    if (aVowel && bVowel) {
      vowelDiffs++;
    } else {
      const pair = [a[i], b[i]].sort().join('');
      if (CONSONANT_ALT_PAIRS.has(pair)) consonantAltDiffs++;
      else return false;
    }
  }
  return (vowelDiffs + consonantAltDiffs) <= 2 && vowelDiffs <= 1;
}

// 检查两个词干是否仅因减少一个元音而不同
// 如 deep/dep (ee→e), study/stud (y脱落)
function isVowelReductionMatch(a, b) {
  if (!a || !b) return false;
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  if (longer.length !== shorter.length + 1) return false;
  if (shorter.length < 3) return false;
  const prefix = commonPrefixLen(longer, shorter);
  if (prefix < 3) return false;
  // 多出的字符必须是元音
  if (!isVowelLike(longer[prefix])) return false;
  // 其余部分必须完全匹配
  for (let i = prefix; i < shorter.length; i++) {
    if (longer[i + 1] !== shorter[i]) return false;
  }
  return true;
}

// 假同源词黑名单：拼写相似但词源完全无关的词对
// 这些词对不应被算法匹配为词族（同源词）
// 数据来源：Etymonline 在线词源词典交叉验证
// 涵盖：minority/mine, advance/adventure, career/care, star/start 等常见误匹配
const FALSE_ETYMOLOGY_PAIRS = {
  accuse: ['accustomed'],
  accustomed: ['accuse'],
  advance: ['adventure', 'advise'],
  advantage: ['adventure', 'advise'],
  advantageous: ['adventure', 'advise'],
  adventure: ['advance', 'advantage', 'advantageous', 'advise'],
  advise: ['advance', 'adventure', 'advantage', 'advantageous'],
  alone: ['along'],
  along: ['alone'],
  appeal: ['apple', 'apply', 'applicant', 'application', 'appliance'],
  apple: ['apply', 'applicant', 'application', 'appliance', 'applied'],
  appliance: ['apple'],
  applicant: ['apple'],
  application: ['apple'],
  apply: ['apple'],
  are: ['area'],
  area: ['are'],
  attention: ['attic'],
  attentive: ['attic'],
  attic: ['attention', 'attentive'],
  attire: ['tire'],
  authentic: ['author', 'authority'],
  author: ['authentic'],
  authority: ['authentic'],
  award: ['aware'],
  aware: ['award'],
  ball: ['ballet'],
  ballet: ['ball'],
  bar: ['bare', 'barely'],
  bare: ['bar'],
  barely: ['bar'],
  bear: ['beard'],
  beard: ['bear'],
  bell: ['belly'],
  belly: ['bell'],
  bill: ['billion', 'billionaire'],
  billion: ['bill'],
  billionaire: ['bill'],
  both: ['bother'],
  bother: ['both'],
  bread: ['breath', 'breathless', 'breathe'],
  break: ['breath', 'breathless', 'breathe', 'breed', 'breeding'],
  breast: ['breath', 'breathless', 'breathe', 'breed', 'breeding'],
  breath: ['bread', 'breast', 'breed', 'breeding', 'break'],
  breathe: ['bread', 'breast', 'break'],
  breathless: ['bread', 'breast', 'break'],
  breed: ['breath', 'breathless', 'breathe', 'bread', 'breast'],
  breeding: ['breath', 'breathless', 'breathe', 'bread', 'breast'],
  career: ['care', 'careful', 'careless', 'caring'],
  combine: ['component'],
  comical: ['comment'],
  comment: ['comical'],
  component: ['combine'],
  condition: ['content', 'contentment'],
  conduct: ['contact'],
  conductor: ['contact'],
  conference: ['conventional'],
  contact: ['conduct'],
  content: ['condition'],
  contentment: ['condition'],
  conventional: ['conference'],
  count: ['country', 'county'],
  country: ['count'],
  countryside: ['count'],
  county: ['count'],
  decade: ['decide', 'decision'],
  decent: ['decide', 'decision', 'decoration'],
  decide: ['decade', 'decent', 'decoration'],
  decision: ['decade', 'decent', 'decoration'],
  decoration: ['decent', 'decide', 'decision'],
  empathic: ['emperor'],
  emperor: ['empathic'],
  entire: ['entrance'],
  entrance: ['entire'],
  expert: ['export'],
  export: ['expert'],
  family: ['famous'],
  famous: ['family'],
  female: ['male'],
  former: ['formal', 'format', 'formation'],
  garage: ['garment'],
  garment: ['garage'],
  gradual: ['grateful', 'gratitude'],
  gradually: ['grateful', 'gratitude'],
  graduation: ['grateful', 'gratitude'],
  grateful: ['gradual', 'gradually', 'graduation'],
  gratitude: ['gradual', 'gradually', 'graduation'],
  greatly: ['greeting', 'greet'],
  greet: ['greatly', 'great'],
  greeting: ['greatly'],
  illness: ['illusion'],
  illusion: ['illness'],
  insist: ['insure', 'insurance'],
  insurance: ['insist'],
  insure: ['insist'],
  island: ['isle'],
  isle: ['island'],
  male: ['female'],
  mine: ['minority', 'minor', 'mineral'],
  mineral: ['minority', 'minor', 'mine', 'minister'],
  minister: ['mineral'],
  minor: ['mine', 'mineral'],
  minority: ['mine', 'mineral'],
  muscle: ['mollusk', 'mollusc'],
  off: ['offence', 'officer', 'offer'],
  offence: ['officer', 'offer', 'off'],
  offer: ['offence', 'officer', 'off'],
  officer: ['offence', 'offer', 'off'],
  patent: ['patience', 'patient'],
  patience: ['patent'],
  patient: ['patent'],
  positive: ['postage', 'poster'],
  postage: ['positive'],
  poster: ['positive'],
  praise: ['prayer'],
  prayer: ['praise'],
  precise: ['presence', 'present', 'presentation'],
  prefer: ['prevent'],
  preference: ['prevent'],
  presence: ['precise'],
  present: ['precise'],
  presentation: ['precise'],
  prevent: ['prefer', 'preference'],
  probable: ['proper', 'properly'],
  probably: ['proper', 'properly'],
  product: ['protect'],
  production: ['protect', 'protection'],
  productive: ['protect', 'protection'],
  profit: ['provide', 'provided', 'providing'],
  proper: ['probable', 'probably'],
  properly: ['probable', 'probably'],
  protect: ['product', 'production', 'productive'],
  protection: ['product', 'production', 'productive'],
  provide: ['profit'],
  provided: ['profit'],
  providing: ['profit'],
  relation: ['reliable'],
  relationship: ['reliable'],
  reliable: ['relation', 'relationship'],
  restore: ['store'],
  reveal: ['revise', 'revision'],
  revise: ['reveal'],
  revision: ['reveal'],
  section: ['secure'],
  secure: ['section'],
  senior: ['sense', 'sensation'],
  silence: ['silhouette'],
  silhouette: ['silence'],
  similar: ['simplify', 'simple'],
  simplify: ['similar'],
  star: ['start', 'stare', 'starve', 'starvation'],
  stare: ['star', 'start', 'starve', 'starvation'],
  start: ['star', 'stare', 'starve', 'starvation'],
  starvation: ['star', 'start', 'stare'],
  starve: ['star', 'start', 'stare'],
  store: ['restore'],
  strange: ['strong', 'strength', 'strengthen', 'strongly'],
  stranger: ['strong', 'strength', 'strengthen', 'strongly'],
  strength: ['strange', 'stranger'],
  strengthen: ['strange', 'stranger'],
  strong: ['strange', 'stranger'],
  strongly: ['strange', 'stranger'],
  tire: ['attire'],
};

// 检查两个词是否在假同源词黑名单中
function isFalseEtymology(word1, word2) {
  const w1 = word1.toLowerCase().trim();
  const w2 = word2.toLowerCase().trim();
  const blocked = FALSE_ETYMOLOGY_PAIRS[w1];
  return blocked ? blocked.includes(w2) : false;
}

// v2.43.0 全面审计补充：对全词库1341组关联对逐一人工复核，
// 以下词对拼写相近但词源/词义无关，一律屏蔽（自动双向对称，杜绝方向遗漏）
const EXTRA_FALSE_PAIRS = [
  ['accessible', 'accuse'],
  ['act', 'actual'], ['active', 'actual'], ['actor', 'actual'],
  ['bride', 'bridge'], ['bus', 'business'], ['bus', 'busy'],
  ['candidate', 'candle'], ['cancel', 'cancer'],
  ['candy', 'canteen'], ['car', 'care'], ['car', 'career'], ['car', 'careful'], ['car', 'careless'],
  ['case', 'casual'], ['chaos', 'chase'],
  ['classic', 'clause'], ['classical', 'clause'],
  ['combination', 'component'], ['come', 'comment'],
  ['compete', 'computer'], ['competence', 'computer'], ['competition', 'computer'],
  ['conductor', 'contact'],
  ['conference', 'confuse'], ['conference', 'confident'], ['confident', 'confuse'],
  ['consist', 'consume'], ['consistent', 'consume'],
  ['contain', 'continent'], ['container', 'continent'],
  ['cope', 'copy'], ['cut', 'cute'],
  ['data', 'date'], ['debate', 'debt'],
  ['distance', 'distinction'], ['dive', 'division'], ['diverse', 'divorce'],
  ['explode', 'explorer'],
  ['far', 'fare'], ['fifteen', 'fifty'], ['float', 'flood'], ['food', 'foot'],
  ['grade', 'grateful'], ['grape', 'graph'], ['great', 'greet'], ['great', 'greeting'], ['green', 'grey'],
  ['hat', 'hate'], ['head', 'heat'], ['head', 'heating'],
  ['her', 'here'], ['her', 'hero'], ['here', 'hero'], ['hole', 'holy'], ['hug', 'huge'],
  ['intention', 'into'],
  ['june', 'junior'], ['ladder', 'lady'], ['lamb', 'lamp'], ['leaf', 'leave'],
  ['man', 'many'], ['manage', 'many'], ['manner', 'many'],
  ['mend', 'mental'], ['mention', 'menu'], ['mine', 'minister'],
  ['month', 'monument'], ['moral', 'more'],
  ['not', 'note'], ['plane', 'plant'], ['planet', 'plant'],
  ['polite', 'politics'], ['positive', 'post'], ['praise', 'pray'],
  ['precise', 'pressure'], ['produce', 'protection'], ['promise', 'promote'],
  ['prove', 'provided'], ['prove', 'providing'],
  ['queen', 'queue'], ['quiet', 'quit'], ['quiet', 'quite'],
  ['rat', 'rate'], ['relation', 'rely'], ['relationship', 'rely'],
  ['restore', 'restriction'], ['reveal', 'revenue'], ['rid', 'ride'],
  ['scare', 'scarf'], ['send', 'sentence'],
  ['share', 'shark'], ['share', 'sharp'], ['share', 'sharpen'],
  ['shoot', 'shout'], ['shore', 'short'], ['shore', 'shortly'], ['shore', 'shorts'], ['shot', 'shout'],
  ['sit', 'situation'], ['soccer', 'social'], ['soccer', 'socialist'],
  ['stair', 'star'], ['stair', 'stare'], ['station', 'stay'], ['steep', 'step'],
  ['store', 'storm'], ['store', 'story'], ['strict', 'structure'],
  ['sweat', 'sweet'], ['sweater', 'sweet'],
  ['tap', 'tape'], ['tax', 'taxi'],
  ['peace', 'peasant'],
  ['the', 'they'], ['their', 'there'],
  ['thread', 'threat'], ['thread', 'threaten'], ['thread', 'throat'],
  ['threat', 'throat'], ['threaten', 'throat'],
  ['tin', 'tiny'], ['ton', 'tone'], ['under', 'undo'], ['version', 'very'],
  ['wag', 'wage'], ['wander', 'want'], ['win', 'wine'], ['wind', 'winter'], ['wine', 'winner'],
  // 前缀规则误报（长得像前缀但词源无关）
  ['free', 'freeze'], ['sand', 'sandwich'], ['word', 'world'],
  ['war', 'warm'], ['war', 'ward'], ['war', 'warn'],
  ['pain', 'paint'], ['bull', 'bullet'], ['rest', 'restaurant'], ['iron', 'irony'], ['sand', 'sandal'],
  // v2.44.0 新增：算法收紧后仍可能误匹配的词对
  ['district', 'distract'], ['district', 'distracted'], ['district', 'distraction'],
  ['distract', 'district'], ['distracted', 'district'], ['distraction', 'district'],
  ['indeed', 'index'], ['indeed', 'indication'], ['indeed', 'indoor'], ['indeed', 'indoors'],
  ['index', 'indeed'], ['indication', 'indeed'], ['indoor', 'indeed'], ['indoors', 'indeed'],
  ['shore', 'shortage'], ['shore', 'shorten'], ['shore', 'shortly'],
  ['shortage', 'shore'], ['shorten', 'shore'],
  ['star', 'stare'], ['stare', 'star'],
  ['tone', 'atone'], ['atone', 'tone'],
  ['race', 'races'], ['races', 'race'],
  ['rest', 'restaurant'], ['restaurant', 'rest'],
  ['mine', 'miner'], ['miner', 'mine'],
  ['fine', 'finer'], ['finer', 'fine'],
  ['line', 'linear'], ['linear', 'line'],
  ['care', 'career'], ['career', 'care'],
  ['share', 'sharp'], ['share', 'sharpen'], ['share', 'shark'],
  ['sharp', 'share'], ['sharpen', 'share'], ['shark', 'share'],
  ['more', 'morning'], ['morning', 'more'],
  ['form', 'former'], ['former', 'form'],
  ['part', 'party'], ['party', 'part'],
  ['art', 'article'], ['article', 'art'],
  ['band', 'bandage'], ['bandage', 'band'],
  ['port', 'porter'], ['porter', 'port'],
  ['sort', 'sortie'], ['sortie', 'sort'],
  ['force', 'forceful'], ['forceful', 'force'],
  ['charge', 'charger'], ['charger', 'charge'],
  ['stage', 'stagger'], ['stagger', 'stage'],
  ['rage', 'ragged'], ['ragged', 'rage'],
  ['cage', 'caged'], ['caged', 'cage'],
  ['page', 'pager'], ['pager', 'page'],
  ['age', 'agency'], ['agency', 'age'],
  ['ice', 'icon'], ['icon', 'ice'],
  ['rice', 'price'], ['price', 'rice'],
  ['mice', 'mild'], ['mild', 'mice'],
  ['nice', 'niche'], ['niche', 'nice'],
  ['vice', 'device'], ['device', 'vice'],
  ['face', 'surface'], ['surface', 'face'],
  ['lace', 'palace'], ['palace', 'lace'],
];
for (const [a, b] of EXTRA_FALSE_PAIRS) {
  if (!FALSE_ETYMOLOGY_PAIRS[a]) FALSE_ETYMOLOGY_PAIRS[a] = [];
  if (!FALSE_ETYMOLOGY_PAIRS[a].includes(b)) FALSE_ETYMOLOGY_PAIRS[a].push(b);
  if (!FALSE_ETYMOLOGY_PAIRS[b]) FALSE_ETYMOLOGY_PAIRS[b] = [];
  if (!FALSE_ETYMOLOGY_PAIRS[b].includes(a)) FALSE_ETYMOLOGY_PAIRS[b].push(a);
}
// v2.43.0 基础黑名单对称化：历史表有30组只写了单方向，
// isFalseEtymology 只查 w1→w2 方向，漏配方向会导致假关联漏网
{
  const allKeys = Object.keys(FALSE_ETYMOLOGY_PAIRS);
  for (const a of allKeys) {
    for (const b of [...FALSE_ETYMOLOGY_PAIRS[a]]) {
      if (!FALSE_ETYMOLOGY_PAIRS[b]) FALSE_ETYMOLOGY_PAIRS[b] = [];
      if (!FALSE_ETYMOLOGY_PAIRS[b].includes(a)) FALSE_ETYMOLOGY_PAIRS[b].push(a);
    }
  }
}

// 隐藏同源词映射：词源相同但拼写差异大，算法难以自动检测的词对
// 数据来源：Etymonline 在线词源词典交叉验证
// 涵盖：muscle/mouse, salary/salt, hospital/hotel 等隐藏同源词
const HIDDEN_COGNATES = {
  account: ['count', 'computer', 'counter'],
  accurate: ['curious', 'cure'],
  anniversary: ['annual', 'perennial'],
  annual: ['perennial', 'anniversary'],
  asterisk: ['disaster', 'asteroid'],
  asteroid: ['disaster', 'asterisk', 'astronomy'],
  astronomy: ['disaster', 'asteroid', 'star'],
  aware: ['ware', 'warn', 'wary'],
  betray: ['tradition', 'treason'],
  candid: ['candle', 'candidate'],
  candidate: ['candid', 'candle'],
  candle: ['candid', 'candidate'],
  catch: ['chase'],
  chase: ['catch'],
  chef: ['chief'],
  chief: ['chef'],
  company: ['pantry'],
  computer: ['count', 'account', 'counter'],
  costume: ['custom'],
  count: ['account', 'computer', 'counter'],
  counter: ['count', 'account', 'computer'],
  courage: ['encourage', 'courageous', 'discourage'],
  courageous: ['courage', 'encourage', 'discourage'],
  cure: ['curious', 'accurate'],
  curious: ['cure', 'accurate'],
  custom: ['costume'],
  dainty: ['dignity'],
  dignity: ['dainty'],
  disaster: ['asteroid', 'asterisk', 'astronomy', 'star'],
  discourage: ['courage', 'encourage', 'courageous'],
  encourage: ['courage', 'courageous', 'discourage'],
  ensure: ['sure', 'secure', 'insure', 'insurance'],
  fancy: ['fantasy'],
  fantasy: ['fancy'],
  flour: ['flower'],
  flower: ['flour'],
  glamour: ['grammar'],
  grammar: ['glamour'],
  guarantee: ['guard', 'ward', 'warranty', 'reward'],
  guard: ['ward', 'warranty', 'guarantee', 'reward'],
  history: ['story'],
  hospital: ['hotel', 'host', 'hostess', 'hostile'],
  host: ['hospital', 'hotel', 'hostess', 'hostile'],
  hostess: ['hospital', 'hotel', 'host', 'hostile'],
  hostile: ['hospital', 'hotel', 'host', 'hostess'],
  hotel: ['hospital', 'host', 'hostess', 'hostile'],
  human: ['humble', 'humbleness'],
  humble: ['human'],
  humbleness: ['human'],
  inch: ['ounce'],
  insurance: ['sure', 'secure', 'insure', 'ensure'],
  insure: ['sure', 'secure', 'ensure', 'insurance'],
  major: ['mayor'],
  maneuver: ['manure'],
  manure: ['maneuver'],
  mayor: ['major'],
  merchant: ['mercy'],
  mercy: ['merchant'],
  mouse: ['muscle'],
  muscle: ['mouse'],
  naive: ['native'],
  native: ['naive', 'nature'],
  nature: ['native'],
  naval: ['navigate', 'nausea'],
  navigate: ['nausea', 'naval'],
  ounce: ['inch'],
  pantry: ['company'],
  passion: ['passive', 'patience', 'patient'],
  passive: ['passion', 'patience', 'patient'],
  patience: ['passion', 'passive', 'patient'],
  patient: ['passion', 'passive', 'patience'],
  perennial: ['annual', 'anniversary'],
  phenomenon: ['fantasy', 'fancy'],
  reward: ['guard', 'ward', 'warranty', 'guarantee'],
  salad: ['salary', 'salt', 'sauce', 'sausage'],
  salary: ['salt', 'salty', 'salad', 'sauce', 'sausage'],
  salt: ['salary', 'salad', 'sauce', 'sausage'],
  salty: ['salary'],
  sarcasm: ['sarcophagus'],
  sauce: ['salary', 'salt', 'salad', 'sausage'],
  sausage: ['salary', 'salt', 'salad', 'sauce'],
  secure: ['sure', 'insure', 'ensure', 'insurance'],
  security: ['sure', 'secure'],
  seminar: ['semen', 'seed'],
  shirt: ['skirt'],
  skirt: ['shirt'],
  species: ['spice'],
  spice: ['species'],
  star: ['astronomy', 'disaster', 'asteroid'],
  story: ['history'],
  sure: ['secure', 'insure', 'ensure', 'insurance', 'security'],
  tradition: ['treason', 'betray'],
  treason: ['tradition', 'betray'],
  valid: ['valedictorian', 'valor'],
  valor: ['valid'],
  ward: ['guard', 'warranty', 'guarantee', 'reward'],
  ware: ['aware', 'warn', 'wary'],
  warn: ['aware', 'ware'],
  warranty: ['guard', 'ward', 'reward', 'guarantee'],
  wary: ['aware', 'ware'],
  // 补充：被前缀长度比例过滤掉的真实同源词
  type: ['typewriter', 'typist', 'typical'],
  typewriter: ['type'],
  typist: ['type', 'typical'],
  typical: ['type', 'typist'],
  art: ['article', 'artist', 'artistic'],
  article: ['art', 'artist', 'artistic'],
  artist: ['art', 'article', 'artistic'],
  artistic: ['art', 'article', 'artist'],
  part: ['particle', 'partial', 'partly', 'partner'],
  particle: ['part', 'partial'],
  partial: ['part', 'particle'],
  port: ['portion', 'portfolio', 'portable'],
  portion: ['port', 'portable'],
  portable: ['port', 'portion'],
  rest: ['restaurant', 'restful', 'restless'],
  act: ['action', 'active', 'activity', 'actor', 'react'],
  scene: ['scenery', 'scenic'],
  scenery: ['scene', 'scenic'],
  scenic: ['scene', 'scenery'],
};

// 获取隐藏同源词列表
function getHiddenCognates(word) {
  const w = word.toLowerCase().trim();
  return HIDDEN_COGNATES[w] || [];
}

// 查找词族：与给定单词同一词根的不同形式
// 核心原则：只有真正的词根变形才算关联，单纯长得像不算
// v2.44.0 添加结果缓存，避免低端设备重复计算
const _wordFamilyCache = new Map();
// v2.96.0：词库内容指纹。缓存 key 只含 term+length 时，切换成"长度相同但内容不同"的词库会命中旧缓存，
// 显示上一个词库才有的同源词/易混词。指纹随 books 变化更新，并据此让全部缓存失效。
let _vocabFingerprint = '';
function setVocabFingerprint(fp) {
  if (fp === _vocabFingerprint) return;
  _vocabFingerprint = fp;
  _wordFamilyCache.clear();
  _confusingCache.clear();
  _stemCache.clear();
}
function findWordFamily(term, items) {
  const cacheKey = term.toLowerCase().trim() + '|' + items.length + '|' + _vocabFingerprint;
  if (_wordFamilyCache.has(cacheKey)) return _wordFamilyCache.get(cacheKey);
  const seen = new Set([term]);
  const related = [];
  const relatedStrength = [];
  // v2.86.0：记录每条关联的匹配强度（3=词干完全相同 / 2=前缀或去尾E / 1=音变派生），
  // 用于排序，保证最可靠的同源派生词不会被大量弱匹配挤出 15 个展示名额。
  const pushRelated = (item, strength) => { related.push(item); relatedStrength.push(strength); };
  const termStem = getStem(term);
  const termLower = term.toLowerCase();
  // 去尾E后的词干（用于匹配 type → typist, nature → natural 等）
  const termNoE = (termLower.endsWith('e') && termLower.length >= 4) ? termLower.slice(0, -1) : null;

  for (const item of items) {
    if (termKey(item.term) === termKey(term) || seen.has(termKey(item.term))) continue;
    const itemLower = item.term.toLowerCase();
    const otherStem = getStem(item.term);
    const otherNoE = (itemLower.endsWith('e') && itemLower.length >= 4) ? itemLower.slice(0, -1) : null;

    // === 匹配规则（从严到宽）===

    // 规则1：直接前缀匹配（至少4字符，且短词≥长词50%，避免 rest→restaurant 等拼写巧合误匹配）
    // 如 success → successful, care → careful；排除 rest→restaurant、port→portion 等假同源
    const _prefixShorter = termLower.length <= itemLower.length ? termLower : itemLower;
    const _prefixLonger = termLower.length <= itemLower.length ? itemLower : termLower;
    const prefixMatch =
      ((termLower.length >= 4 && itemLower.startsWith(termLower)) ||
       (itemLower.length >= 4 && termLower.startsWith(itemLower))) &&
      _prefixShorter.length / _prefixLonger.length >= 0.5;

    // 规则2：词干完全匹配（最可靠）
    // 如 successful 和 successfully 都还原为 success
    // 如 typist 和 typical 都还原为 type (via E-drop + suffix strip)
    const stemExactMatch =
      otherStem === termLower || otherStem === termStem ||
      termStem === itemLower || termStem === otherStem;

    // 规则3：词干前缀匹配（至少5字符重叠，且短词干≥长词干60%）
    // v2.44.0 收紧：4字符→5字符，避免 indeed→index, shore→short 等误匹配
    // 如 create(词干create,6) → creative(词干creat,5)：满足，5/6=83%>60%
    const shorter = termStem.length <= otherStem.length ? termStem : otherStem;
    const longer = termStem.length <= otherStem.length ? otherStem : termStem;
    const stemPrefixMatch =
      shorter.length >= 5 && longer.startsWith(shorter) &&
      shorter.length / longer.length >= 0.6;

    // 规则4：去尾E匹配（去E后至少5字符）
    // v2.44.0 收紧：4字符→5字符，避免 shore→shor(4) 误匹配 short/shortage/shorten
    // 如 nature → natural：去E得 "natur"(5)，匹配词干 "natur"
    // 如 create → creative：去E得 "creat"(5)，匹配词干 "creat"
    const eDropMatch =
      (termNoE && termNoE.length >= 5 &&
       (otherStem === termNoE ||
        (otherStem.length >= 5 && (otherStem.startsWith(termNoE) || termNoE.startsWith(otherStem)) &&
         Math.min(termNoE.length, otherStem.length) / Math.max(termNoE.length, otherStem.length) >= 0.6))) ||
      (otherNoE && otherNoE.length >= 5 &&
       (termStem === otherNoE ||
        (termStem.length >= 5 && (termStem.startsWith(otherNoE) || otherNoE.startsWith(termStem)) &&
         Math.min(termStem.length, otherNoE.length) / Math.max(termStem.length, otherNoE.length) >= 0.6)));

    // type → typist 特殊处理：type去E得"typ"(3字符)，typist去后缀得"typ"(3字符)
    // 这两个3字符词干相等，是真实词根关系
    const shortStemEqual =
      termNoE && otherStem === termNoE && termNoE.length >= 3 ||
      otherNoE && termStem === otherNoE && otherNoE.length >= 3;

    // 规则5：辅音交替匹配（同一词根的辅音变化）
    // 如 advise/advice (s↔c), believe/belief (v↔f), describe/description (b↔p), extend/extent (d↔t)
    const consonantAltMatch =
      isConsonantAltMatch(termStem, otherStem) ||
      (termNoE && isConsonantAltMatch(termNoE, otherStem)) ||
      (otherNoE && isConsonantAltMatch(termStem, otherNoE)) ||
      (termNoE && otherNoE && isConsonantAltMatch(termNoE, otherNoE));

    // 规则6：元音变化+辅音交替混合匹配
    // 如 choose/choice (oo→oi + s↔c), strong/strength (o→e), marry/marriage (y→i)
    const derivationMatch =
      isDerivationMatch(termStem, otherStem) ||
      (termNoE && isDerivationMatch(termNoE, otherStem)) ||
      (otherNoE && isDerivationMatch(termStem, otherNoE)) ||
      (termNoE && otherNoE && isDerivationMatch(termNoE, otherNoE));

    // 规则7：元音增减匹配（同一词根的元音脱落或增加）
    // 如 deep/dep(th), study/stud(ent), party/part
    const vowelReductionMatch =
      isVowelReductionMatch(termStem, otherStem) ||
      (termNoE && isVowelReductionMatch(termNoE, otherStem)) ||
      (otherNoE && isVowelReductionMatch(termStem, otherNoE)) ||
      (termNoE && otherNoE && isVowelReductionMatch(termNoE, otherNoE));

    const isRelated = (prefixMatch || stemExactMatch || stemPrefixMatch || eDropMatch || shortStemEqual || consonantAltMatch || derivationMatch || vowelReductionMatch)
      && !isFalseEtymology(term, item.term);

    if (isRelated) {
      // 词干完全相同最可靠；前缀 / 去尾E 次之；辅音交替、元音变化等派生关系再次之
      const strength = (stemExactMatch || shortStemEqual) ? 3
        : (prefixMatch || stemPrefixMatch || eDropMatch) ? 2 : 1;
      pushRelated(item, strength);
      seen.add(item.term);
    }
  }

  // 补充：从隐藏同源词映射中查找（算法难以自动检测的同源词）
  const hiddenCognates = getHiddenCognates(term);
  for (const cognate of hiddenCognates) {
    if (seen.has(cognate)) continue;
    const item = items.find(i => i.term.toLowerCase() === cognate.toLowerCase());
    if (item) {
      pushRelated(item, 3);   // 人工校对确认的同源词，最高可信
      seen.add(item.term);
    }
  }

  // 补充：人工校对词族表（v2.43.0）。词库里有则用真实条目；
  // 没有则生成带词性+中文的拓展条目，保证「不在词库内的关联词」也能显示词性和中文释义
  const supplements = getSupplementFamily(term);
  for (const sup of supplements) {
    const key = sup.term.toLowerCase();
    if (key === term.toLowerCase() || seen.has(key)) continue;
    const real = items.find(i => i.term.toLowerCase() === key);
    if (real) {
      pushRelated(real, 3);   // 人工校对表 + 词库真实条目
      seen.add(real.term);
      continue;
    }
    if (!sup.meaning) continue; // 反向映射条目无释义且词库无此词时跳过
    pushRelated({
      id: `supp-${key}`,
      type: 'word',
      term: sup.term,
      pos: sup.pos || (masterVocabLookup[key] ? masterVocabLookup[key].pos : ''),
      meaning: sup.meaning,
      frequency: '拓展',
      corePoints: [],
      allPoints: [],
      examples: [],
      phonetic: '',
      notes: '',
      source: '高考总汇词库',
    }, 2);   // 拓展条目（不在词库内），可信度次之
    seen.add(key);
  }

  // v2.86.0：先按匹配强度降序，再按词性分组、字母序；显式下标保序，
  // 兼容老 WebView 的 Array.sort 不稳定实现。
  const posOrder = { 'n.': 1, 'v.': 2, 'adj.': 3, 'adv.': 4 };
  const ranked = related.map((item, i) => ({ item, s: relatedStrength[i], i }));
  ranked.sort((a, b) => {
    if (b.s !== a.s) return b.s - a.s;
    const oa = posOrder[a.item.pos] || 99;
    const ob = posOrder[b.item.pos] || 99;
    if (oa !== ob) return oa - ob;
    if (a.i !== b.i) return a.i - b.i;
    return a.item.term.localeCompare(b.item.term);
  });

  const _result = ranked.slice(0, 15).map(x => x.item); // 最多显示15个同源词
  _wordFamilyCache.set(cacheKey, _result);
  return _result;
}

/* ============================
   同源词族缓存：内置词根算法的标注结果（无需联网）
   ============================ */

const WORD_FAMILY_CACHE_KEY = 'gaokao_word_family_cache';   // 内置算法同源词族缓存

// 加载内置算法标注的同源词族缓存
function loadWordFamilyCache() {
  try { return JSON.parse(localStorage.getItem(WORD_FAMILY_CACHE_KEY) || '{}'); }
  catch { return {}; }
}

// 保存内置算法标注的同源词族缓存
function saveWordFamilyCache(cache) {
  try { localStorage.setItem(WORD_FAMILY_CACHE_KEY, JSON.stringify(cache)); }
  catch {}
}

// 获取某个单词的内置算法缓存关联词（仅同源词族）。
// v2.86.0：联网得到的同义词 / 语义关联词不再并入此处——它们是「语义相关」，
// 不是「同源派生」，混进词族会让关联词检索失真。联网词由 getNetEnrich 单独分类展示。
function getCachedFamily(word) {
  const cache = loadWordFamilyCache();
  return cache[word.toLowerCase()] || [];
}

// === 易混词缓存（内置算法标注） ===
const CONFUSING_CACHE_KEY = 'gaokao_confusing_cache';

function loadConfusingCache() {
  try { return JSON.parse(localStorage.getItem(CONFUSING_CACHE_KEY) || '{}'); }
  catch { return {}; }
}

function saveConfusingCache(cache) {
  try { localStorage.setItem(CONFUSING_CACHE_KEY, JSON.stringify(cache)); }
  catch {}
}

function getCachedConfusing(word) {
  const cache = loadConfusingCache();
  return cache[word.toLowerCase()] || [];
}

/* v2.86.0：原「AI 大模型检查词族 / 免费词典 API 补充」已删除。
   前者要求用户自填 API Key，后者取回数据后从未被使用、只会多发一次无效请求。
   同源词族完全由内置词根算法 findWordFamily 判定；
   近义 / 反义 / 语义关联由免密钥联网数据 NET_* 提供，并单独分类展示。 */

// 内置算法批量标注：为导入 / 手动检查的词建立「同源词族」与「易混词」缓存。
// v2.86.0：全程使用内置词根算法 + 静态词表，不需要任何配置或联网请求。
// newItems: 新导入的单词列表；allItems: 词库中所有单词
// onProgress: 进度回调 (current, total, word, found)
/* v2.95.0：让出主线程的显式 yield。旧实现虽声明 async 但函数体零 await/yield，
   对 N≈6503 × M≈15175 词做 O(N×M) 双层同步遍历（含每对 Levenshtein DP 矩阵），
   主线程冻结数十秒 → 点击「用内置算法检索当前词库」直接 ANR（实测 8s 不返回）。 */
function yieldToBrowser() {
  return new Promise(function (resolve) {
    try {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(resolve, { timeout: 50 });
      } else {
        setTimeout(resolve, 0);
      }
    } catch (e) { setTimeout(resolve, 0); }
  });
}

/* options: { shouldAbort: ()=>bool, timeBudgetMs: number, maxItems: number } */
async function autoTagWordFamily(newItems, allItems, onProgress, options) {
  const opts = options || {};
  const shouldAbort = typeof opts.shouldAbort === 'function' ? opts.shouldAbort : null;
  const timeBudgetMs = opts.timeBudgetMs || 12;   // 单个时间片预算（≈ 一帧内），与设备速度无关
  const maxItems = opts.maxItems || 8000;
  const cache = loadWordFamilyCache();
  const confusingCache = loadConfusingCache();
  let totalChecked = 0;
  let totalFound = 0;
  let totalConfusing = 0;
  let aborted = false;
  const truncated = newItems.length > maxItems;
  const total = Math.min(newItems.length, maxItems);
  let sliceStart = (typeof performance !== 'undefined' ? performance.now() : Date.now());

  /* v2.95.0 时间片驱动：累计处理耗时超过预算就让出主线程。
     固定「每 N 词一让出」在低端机仍会产生 ~1s 的 LongTask；按时间预算切分
     可保证任何设备、任何词库规模下单个任务都不超过约一帧，界面持续可响应。 */
  for (let i = 0; i < total; i++) {
    if (shouldAbort && shouldAbort()) { aborted = true; break; }
    const item = newItems[i];
    const word = item.term.toLowerCase().trim();
    if (!word || word.length < 2) { totalChecked++; continue; }
    if (cache[word]) { totalChecked++; continue; }   // 已检查过的词直接跳过（天然断点续跑）

    // 同源词族：内置词根算法（含人工校对表、隐藏同源词、假同源过滤）
    const family = findWordFamily(item.term, allItems).map(i => i.term.toLowerCase());
    cache[word] = family;
    if (family.length) totalFound++;

    // 易混词：内置编辑距离算法 + 静态易混词表（已排除同源词族成员）
    const confusing = findConfusingWords(item.term, allItems).map(i => i.term.toLowerCase());
    confusingCache[word] = confusing;
    if (confusing.length) totalConfusing++;

    totalChecked++;

    // 达到时间预算或到达末尾：上报一次进度并让出主线程
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (now - sliceStart >= timeBudgetMs || i === total - 1) {
      if (onProgress) onProgress(i + 1, total, word, 0);
      await yieldToBrowser();
      sliceStart = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    }
  }

  /* 只在结尾写一次盘；配额异常不再静默吞掉 */
  try {
    saveWordFamilyCache(cache);
    saveConfusingCache(confusingCache);
  } catch (e) {
    if (onProgress) onProgress(totalChecked, total, '缓存写入失败：' + (e && e.message), -1);
  }
  return { totalChecked, totalFound, totalConfusing, cache, aborted, truncated };
}


// 编辑距离（Levenshtein distance）
function levenshteinDistance(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

// 共同前缀长度
function commonPrefixLen(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

// 查找易混词：返回与给定单词拼写相似但含义不同的词
// v2.44.0 添加结果缓存，避免低端设备重复计算
const _confusingCache = new Map();
function findConfusingWords(term, items) {
  const cacheKey = term.toLowerCase().trim() + '|' + items.length + '|' + _vocabFingerprint;
  if (_confusingCache.has(cacheKey)) return _confusingCache.get(cacheKey);
  const key = term.toLowerCase().trim();
  const keyStem = getStem(key);
  const result = [];
  const seen = new Set();
  // 0. 排除词族成员（词族归"关联词族"显示，不归"易混词"）
  const familyTerms = new Set(findWordFamily(term, items).map(i => i.term.toLowerCase()));
  // 1. 从静态易混词数据中查找
  const entry = confusingWordsData.find(e => e.word === key);
  if (entry) {
    entry.confuses.forEach(w => {
      const item = items.find(i => i.term.toLowerCase() === w.toLowerCase());
      if (item && !seen.has(item.term.toLowerCase())) {
        result.push(item);
        seen.add(item.term.toLowerCase());
      }
    });
  }
  // 2. 从内置算法标注缓存中查找（补充静态数据未覆盖的）
  const aiConfusing = getCachedConfusing(key);
  aiConfusing.forEach(w => {
    const item = items.find(i => i.term.toLowerCase() === w.toLowerCase());
    if (item && !seen.has(item.term.toLowerCase())) {
      result.push(item);
      seen.add(item.term.toLowerCase());
    }
  });
  // 3. 自动检测拼写相似的词（词库中存在的）
  if (key.length >= 3) {
    const scored = [];
    for (const item of items) {
      const other = item.term.toLowerCase().trim();
      if (other === key || seen.has(other) || other.length < 3) continue;
      // v2.95.0：下方命中条件两个分支都要求「长度差 <= 2」，长度差 > 3 的词
      // 不可能命中，提前跳过可避免为绝大多数词分配 (m+1)×(n+1) 的 DP 矩阵。
      // 语义与修复前完全一致，仅剪掉无效计算。
      if (Math.abs(key.length - other.length) > 3) continue;
      // 排除词族成员
      if (familyTerms.has(other)) continue;
      // v2.86.0：词干相同属于同源派生（create / creation 等），
      // 不是「拼写相似但含义不同」的易混词，避免内置算法给出错误辨析。
      if (getStem(other) === keyStem) continue;
      const dist = levenshteinDistance(key, other);
      const prefix = commonPrefixLen(key, other);
      const lenDiff = Math.abs(key.length - other.length);
      // 相似条件：编辑距离≤2且长度差≤2，或共同前缀≥3且编辑距离≤3
      if ((dist <= 2 && lenDiff <= 2) || (prefix >= 3 && dist <= 3 && lenDiff <= 2)) {
        scored.push({ item, dist, prefix });
      }
    }
    // 按编辑距离升序排列，取前12个
    scored.sort((a, b) => a.dist - b.dist || b.prefix - a.prefix);
    for (const { item } of scored.slice(0, 12)) {
      if (!seen.has(item.term.toLowerCase())) {
        result.push(item);
        seen.add(item.term.toLowerCase());
      }
    }
  }
  const _result = result.slice(0, 15);
  _confusingCache.set(cacheKey, _result);
  return _result;
}
function getConfusingNote(term) {
  const key = term.toLowerCase().trim();
  const entry = confusingWordsData.find(e => e.word === key);
  return entry ? entry.note : '';
}

// 判断某个易混词是否由内置算法标注（写进缓存，用于界面区分静态词表与算法结果）
function isTaggedConfusingWord(term, confusingTerm) {
  const tagged = getCachedConfusing(term.toLowerCase().trim());
  return tagged.includes(confusingTerm.toLowerCase().trim());
}

// 支持多种编号格式：1. / 1) / (1) / [1] / ① / 1、/ 第1 / 1.
function stripNumberPrefix(line) {
  return line.replace(/^[\s\d.)、\-\*•·]+/, '').trim();
}

function isEntryStart(line) {
  // 支持英文单词开头、带编号开头、带括号开头
  const safe = stripNumberPrefix(line);
  return /^[A-Za-z][A-Za-z''\-]*(?:\s+[A-Za-z][A-Za-z''\-]*){0,6}(\s|[.\/,:;]|$)/.test(safe)
    || /^\[[A-Za-z][A-Za-z''\-]*\]/.test(safe);
}

// v2.63.0：粘连文本智能断行 —— 「abandon放弃banana香蕉」这类整段粘贴的文本
// 在「中文字符紧跟英文字母」的边界切开；每行出现 ≥2 处边界才启用，避免误切正常释义
function splitSquashedRow(line) {
  try {
    const bounds = line.match(/[\u4e00-\u9fa5][A-Za-z]/g) || [];
    if (!bounds.length) return [line];
    const parts = line.split(/(?<=[\u4e00-\u9fa5])(?=[A-Za-z])/).map(p => p.trim()).filter(Boolean);
    if (parts.length < 2) return [line];
    // 只有当每个分段都像完整词条（既含英文又含中文）时才确认切分；
    // 否则视为正常释义/例句（如 "abandon v.放弃abandon doing" 的英文尾段），保持原行
    const hasCjk = q => /[\u4e00-\u9fa5]/.test(q);
    const hasEn = q => /[A-Za-z]/.test(q);
    if (!parts.every(q => hasEn(q) && hasCjk(q))) return [line];
    return parts;
  } catch (e) { return [line]; }
}

function splitImportRecords(text) {
  const cleaned = cleanOcrText(text);
  const rows = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
  const records = [];
  rows.forEach(line => {
    // v2.63.0：先做粘连断行，再按原逻辑合并续行
    splitSquashedRow(line).forEach(piece => {
      const safe = stripNumberPrefix(piece);
      if (!safe) return;
      if (isEntryStart(safe) || !records.length) records.push(safe);
      else records[records.length - 1] = `${records[records.length - 1]} ${safe}`;
    });
  });
  return records;
}

function extractMeaning(text) {
  const w = text.replace(/^(中文|释义|意思|含义)\s*[:：]?\s*/i, '').trim();
  const fi = w.search(LABEL_REGEX);
  const head = fi >= 0 ? w.slice(0, fi) : w;
  // 更宽松的中文匹配：至少包含一个中文字符的词组
  const chunks = head.match(/[\u4e00-\u9fa5][\u4e00-\u9fa5、,，;；\s（）()《》""\-—\/\.a-zA-Z]*/g) || [];
  const meaning = chunks.join('；').replace(/\s+/g, '').replace(/^[;；,，\s]+|[;；,，\s]+$/g, '');
  return meaning || '请补充中文意思';
}

function extractPoints(text, meaning) {
  const points = [];
  const src = String(text || '');
  const mean = String(meaning || '');
  const matches = [...src.matchAll(LABEL_REGEX)];
  matches.forEach((match, i) => {
    const s = match.index + match[0].length;
    const e = matches[i + 1]?.index ?? src.length;
    const v = src.slice(s, e).trim().replace(/[;,，；]+$/g, '');
    if (v) points.push(`${match[1]}：${v}`);
  });
  const key = mean.replace(/；/g, '');
  const mi = key ? src.indexOf(key) : -1;
  const tail = mi >= 0 ? src.slice(mi + mean.length) : src;
  tail.split(/[;；]/).map(p => p.trim()).filter(p => p && (!key || p.indexOf(key) < 0) && p.length > 3 && /[A-Za-z\u4e00-\u9fa5]/.test(p)).forEach(p => { if (points.indexOf(p) < 0) points.push(p); });
  return points;
}

/* 从释义中去除词性标记前缀，只保留中文释义部分（用于选项显示）
   v2.76.0 修复：旧版词性白名单漏了 a. / num. / aux. / modal. / abbr. 等，
   导致「a. 能干的, 能够的」这类释义把 a. 原样留在界面上并被 TTS 念成字母 "a"。
   现改为统一词表 + 边界锚定（前一个字符必须是空白或中英文标点），
   避免误伤 U.S.A.、e.g. 这类含点的缩写。 */
function stripPosPrefix(text) {
  if (!text) return '';
  return String(text)
    .replace(POS_TAG_RE, '$1')
    .replace(/^[,，；;\s.]+|[,，；;\s.]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* 释义规范化（v2.76.0）：在内置词库入库前统一清洗，界面显示 / 搜索 / 朗读共用同一份文本。
   规则（确定性纯函数，无网络、无随机）：
   1) 全角分号统一为 ；，按 ； 切成义项组
   2) 每组去掉词性标记（a. adj. n. vt. …）与领域标签（[经] [医] [计] …）
   3) 丢掉清洗后为空的组；与前面完全相同的组去重（如「删除；[计] 删除」→「删除」）
   4) 全部丢失时回退为原文本，保证不出现空释义 */
/* v2.78.0：释义里的三类历史脏数据（来自一部老词典），必须在入库时清掉
   ① DOS 命令说明：「DOS内部命令:复制文件」「DOS外部命令:格式化磁盘」
   ② 缩略语展开：「计算机辅助教育」「BASIC语言」「美国北卡罗来纳州Internet网」
   ③ 语法注释：「be 的现在分词」「bite 的过去式和过去分词」
   这些内容与高考无关，出现在选项里会让人以为释义错了。规则常量见文件顶部。 */
function cleanMeaning(text) {
  var raw = String(text || '').trim();
  if (!raw) return '';
  var groups = raw.replace(/[;；]/g, '；').split('；');
  var out = [];
  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    if (MEANING_GRAMMAR_RE.test(g.trim())) continue;      // 纯语法注释组直接丢
    var junkAt = g.search(MEANING_JUNK_RE);
    if (junkAt >= 0) g = g.slice(0, junkAt);              // 脏内容之后的一律截断
    // 组内嵌在末尾的语法注释（"存在, 性质, 生物, be的现在分词"）按子句剔除
    g = g.replace(/[,，、\s]*[A-Za-z\u4e00-\u9fa5]{0,12}的(过去式|过去分词|现在分词|复数|第三人称单数|比较级|最高级)[^,，；;]*/g, '');
    // 同一组里混着的工具说明（"远程, 远程访问实用程序"）只去掉那一段，保留正常义项
    var segs = g.split(/[,，、]/);
    var kept = [];
    var techCount = 0;
    for (var si = 0; si < segs.length; si++) {
      var seg = segs[si].trim();
      if (!seg) continue;
      if (seg.length >= 3 && MEANING_TOOL_TAIL_RE.test(seg) && !MEANING_TOOL_KEEP[seg]) continue;
      if (MEANING_TECH_RE.test(seg)) techCount++;
      kept.push(seg);
    }
    // 整组都是缩略语展开（"医学文摘索引, 存取隔离机构, 高级信息管理程序…"）→ 整组丢弃
    if (segs.length >= 3 && techCount >= 2 && techCount * 2 >= segs.length) continue;
    g = kept.join(', ');
    g = g
      .replace(/【[^】]{1,8}】/g, ' ')
      .replace(/\[[^\]]{1,8}\]/g, ' ')
      .replace(/[（(][^）)]*(的复数形式|的过去式|的过去分词|的现在分词|缩写)[^）)]*[）)]/g, '')
      .replace(POS_TAG_RE, '$1')
      .replace(/^[\s,，、.．\-—/\\]+|[\s,，、.．\-—/\\]+$/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!g) continue;
    if (/^[.\-—…]+$/.test(g)) continue;
    if (out.indexOf(g) >= 0) continue;
    out.push(g);
  }
  return out.length ? out.join('；') : stripPosPrefix(raw);
}

// 提取词性标记前缀（如 "n." "vt." "adj." 等）
function extractPosPrefix(text) {
  if (!text) return '';
  const m = String(text).match(/^(n\.|vt\.|vi\.|v\.|a\.|adj\.|adv\.|prep\.|pron\.|conj\.|interj\.|det\.|art\.|num\.|aux\.|modal\.|abbr\.)/);
  return m ? m[1] : '';
}

// 获取简短释义（用于背诵页选项），保留词性标记
function getShortMeaning(text) {
  if (!text) return '';
  // 按中文分号/逗号分割，取第一个义项（保留词性标记）
  const segments = String(text).split(/[，；;]/);
  const firstSeg = segments[0] ? segments[0].trim() : '';
  // 如果第一个义项很长，去除词性标记只保留中文
  if (firstSeg.length > 14) {
    const stripped = stripPosPrefix(firstSeg);
    if (stripped && stripped.length >= 2) return stripped;
  }
  // 否则保留词性标记（如 "n.塑料"）
  if (firstSeg && firstSeg.length >= 2) return firstSeg;
  // 回退：返回去除词性的完整释义
  return stripPosPrefix(text);
}

// 判断两个释义是否共享中文实义字符（用于检测近义词）
function meaningsShareChars(meaning1, meaning2) {
  const m1 = stripPosPrefix(meaning1);
  const m2 = stripPosPrefix(meaning2);
  if (!m1 || !m2 || m1.length < 2 || m2.length < 2) return false;
  // 常见虚词/功能字，不算近义
  const ignoreChars = new Set('的了吗呢吧在是有了和与及或人事物地得');
  const chars1 = new Set();
  for (const c of m1) {
    if (/[\u4e00-\u9fa5]/.test(c) && !ignoreChars.has(c)) chars1.add(c);
  }
  if (chars1.size === 0) return false;
  for (const c of m2) {
    if (/[\u4e00-\u9fa5]/.test(c) && !ignoreChars.has(c) && chars1.has(c)) return true;
  }
  return false;
}

/* v2.78.0 选项去重：判断两条中文释义是不是「同一个意思」
   旧版只用「完全相同」排除，结果困难模式里同时出现「放弃」与「放弃，遗弃」，
   用户看到两个几乎一样的选项，怎么选都像错的。这里用三条确定性规则：
   ① 去掉标点后相同 → 视为同一个
   ② 包含关系（短的被长的完全包含）→ 视为同一个
   ③ 汉字重合度 ≥ 0.6，或 4 字以内编辑距离 ≤ 1 → 视为同一个 */
function meaningKey(s) {
  return String(s == null ? '' : s).replace(/[\s，,。；;、：:（）()【】\[\]…·.．!！?？~～-]/g, '');
}

function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function meaningsTooClose(a, b) {
  const A = meaningKey(a), B = meaningKey(b);
  if (!A || !B) return true;
  if (A === B) return true;
  if (A.indexOf(B) >= 0 || B.indexOf(A) >= 0) return true;
  const sa = new Set(Array.from(A)), sb = new Set(Array.from(B));
  let inter = 0;
  sa.forEach((c) => { if (sb.has(c)) inter++; });
  const union = sa.size + sb.size - inter;
  if (union > 0 && inter / union >= 0.6) return true;
  if (A.length <= 4 && B.length <= 4 && editDistance(A, B) <= 1) return true;
  return false;
}

function extractExamples(text) {
  const m = text.match(/(?:例句|example)\s*[:：]\s*(.+)$/i);
  if (!m) return [];
  return m[1].split(/(?<=[.!?。！？])\s+/).map(i => i.trim()).filter(i => i.length > 6);
}

function parseOneRecord(line, index, defaultType) {
  const frequency = /(高频|中频|低频)/.exec(line)?.[1] || '自定义';

  // 尝试匹配词性。注意：词性永远跟在英文单词之后（abandon v. 放弃），
  // POS_REGEX 的行首锚点会把 "abandon/ability" 首字母 a 误判成形容词 a.，
  // 导致 term 被截空、整条丢弃。因此行首匹配一律不算词性。
  const posMatchRaw = line.match(POS_REGEX);
  const posMatch = posMatchRaw && posMatchRaw.index > 0 ? posMatchRaw : null;
  let term = '', pos = '', rest = line;

  if (posMatch) {
    // 有词性标注：term 在词性之前
    term = line.slice(0, posMatch.index).replace(/^[\d.)、\s\-\\*•·]+/, '').trim();
    pos = collectPosText(line.slice(posMatch.index)) || posMatch[1];
    rest = line.slice(posMatch.index + posMatch[0].length).trim();
  } else {
    // 无词性标注：尝试多种格式
    // 格式1: 纯英文单词开头
    const tm = line.match(/^[\d.)、\s\-\\*•·]*([A-Za-z][A-Za-z''\-]*(?:\s+[A-Za-z][A-Za-z''\-]*){0,6})/);
    if (tm) {
      term = tm[1].trim();
      rest = line.slice(line.indexOf(term) + term.length).trim();
    } else {
      // 格式2: 第一个空格分隔的词
      const parts = line.split(/\s+/);
      term = parts[0] || `未命名-${index + 1}`;
      rest = parts.slice(1).join(' ');
    }
  }

  // 清理 term：保留字母、数字、撇号、连字符和空格
  term = term.replace(/[^A-Za-z0-9''\-\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const isPhrase = term.includes(' ') || defaultType === 'phrase';

  // 如果 rest 为空，尝试从原始行重新提取
  if (!rest && line.includes(term)) {
    rest = line.slice(line.indexOf(term) + term.length).trim();
  }

  const meaning = extractMeaning(rest);
  const points = extractPoints(rest, meaning);
  const examples = extractExamples(rest);

  return {
    id: `custom-${Date.now()}-${index}-${term}`,
    type: isPhrase ? 'phrase' : 'word',
    term,
    pos: normalizePos(pos, isPhrase),
    meaning,
    frequency,
    corePoints: points.slice(0, 2),
    allPoints: points.length ? points : ['已自动导入，建议补充完整用法'],
    examples,
    phonetic: generatePhonetic(term),
    notes: '',
    source: '自定义导入'
  };
}

// v2.63.0：常见表头 / 页眉噪音行（无中文释义时直接跳过）
const IMPORT_NOISE_TERMS = /^(word|words|vocab|vocabulary|list|unit|units|page|pages|day|date|name|answers?|key|exercise|test)$/i;

function parseImportedText(text, defaultType = 'word') {
  const parsed = splitImportRecords(text).map((line, i) => parseOneRecord(line, i, defaultType)).filter(item => {
    if (!item || !item.term) return false;
    const t = String(item.term).trim();
    if (!/[A-Za-z]/.test(t) || /^[A-Z]$/i.test(t) || t.length <= 1) return false;
    if (IMPORT_NOISE_TERMS.test(t) && (!item.meaning || item.meaning === '请补充中文意思')) return false;
    return true;
  });
  // v2.63.0：本地去重合并 —— 同一单词多次出现时合并释义与考点，不再产生重复词条
  const merged = [];
  const seen = {};
  let dupCount = 0;
  parsed.forEach(it => {
    const k = it.term.toLowerCase();
    if (!seen[k]) { seen[k] = it; merged.push(it); return; }
    dupCount++;
    const prev = seen[k];
    const m = it.meaning;
    if (m && m !== '请补充中文意思' && (!prev.meaning || prev.meaning === '请补充中文意思')) prev.meaning = m;
    else if (m && m !== '请补充中文意思' && prev.meaning.indexOf(m) === -1) prev.meaning += '；' + m;
    (it.allPoints || []).forEach(p => {
      if (p && p !== '已自动导入，建议补充完整用法' && prev.allPoints.indexOf(p) === -1) prev.allPoints.push(p);
    });
  });
  parseImportedText.lastDupCount = dupCount;
  return merged;
}

/* ============================
   八、导入解析（内置算法，无需任何配置）
   ------------------------------------------------------------
   v2.86.0：彻底移除「AI 大模型识别」。TXT / PDF / DOCX / PPTX / 图片 OCR
   全部走本地解析；词表结构化与关联词检索改由内置算法 + 免密钥公开数据完成，
   用户不需要配置任何服务商或模型。
   ============================ */

/* v3.6.1：老 WebView 无 File.text()/arrayBuffer()，统一用 FileReader 读取。
   mode: text | buffer | url；enc 仅 text 有效。 */
function readFileFR(file, mode, enc) {
  return new Promise(function (resolve, reject) {
    if (!file) return resolve(mode === 'buffer' ? null : '');
    try {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error || new Error('文件读取失败')); };
      if (mode === 'buffer') r.readAsArrayBuffer(file);
      else if (mode === 'url') r.readAsDataURL(file);
      else r.readAsText(file, enc || 'UTF-8');
    } catch (e) { reject(e); }
  });
}
async function readTextSmart(file) {
  var t = await readFileFR(file, 'text', 'UTF-8');
  if (t && /\uFFFD/.test(t)) {
    try { var g = await readFileFR(file, 'text', 'GBK'); if (g && !/\uFFFD/.test(g)) return g; } catch (e) {}
  }
  return t;
}

async function readFileText(file) {
  if (!file) return '';
  const ext = String(file.name || '').split('.').pop().toLowerCase();
  try {
    if (ext === 'txt' || ext === 'csv') return await readTextSmart(file);
    if (ext === 'pptx') return await extractPptxText(file);
    if (ext === 'pdf') return await extractPdfText(file);
    if (ext === 'docx') return await extractDocxText(file);
    if (ext === 'doc') throw new Error('不支持旧版 .doc 格式，请用 Word 另存为 .docx 或将内容复制为文本后粘贴导入');
    if (['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'].includes(ext)) return await extractImageText(file);
    return await readTextSmart(file);
  } catch (e) {
    throw new Error(`解析失败：${e.message}，可改用粘贴`);
  }
}

/* jszip 懒加载（v2.79.0）：只有导入 pptx / docx 才需要，首屏不必下载 96KB */
let _jszipMod = null;
/**
 * 按需加载 jszip（只在解压 pptx/docx 时调用）。
 * @returns {Promise<any>} JSZip 构造函数
 */
function loadJSZip() {
  if (_jszipMod) return Promise.resolve(_jszipMod);
  return import('jszip').then(function (mod) {
    _jszipMod = (mod && mod.default) ? mod.default : mod;
    return _jszipMod;
  });
}

async function extractPptxText(file) {
  try {
    const JSZip = await loadJSZip();
    const zip = await JSZip.loadAsync(await readFileFR(file, 'buffer'));
    const slides = Object.keys(zip.files).filter(n => n.startsWith('ppt/slides/slide') && n.endsWith('.xml'));
    const chunks = [];
    for (const name of slides) {
      const xml = await zip.files[name].async('text');
      chunks.push([...xml.matchAll(/<a:t>(.*?)<\/a:t>/g)].map(m => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')).join(' '));
    }
    return cleanOcrText(chunks.join('\n'));
  } catch (e) { throw new Error('PPTX 解析失败: ' + e.message); }
}

async function extractPdfText(file) {
  try {
    const pdfjs = await getPdfjs();
    if (!pdfjs) throw new Error('PDF 解析库加载失败，请检查网络');
    const doc = await pdfjs.getDocument({ data: await readFileFR(file, 'buffer') }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const rows = new Map();
      content.items.forEach(item => { const y = Math.round(item.transform[5] / 4) * 4; const r = rows.get(y) || []; r.push({ x: item.transform[4], text: item.str }); rows.set(y, r); });
      pages.push([...rows.entries()].sort((a, b) => b[0] - a[0]).map(([, r]) => r.sort((a, b) => a.x - b.x).map(p => p.text).join(' ').trim()).filter(Boolean).join('\n'));
    }
    return cleanOcrText(pages.join('\n'));
  } catch (e) { throw new Error('PDF 解析失败: ' + e.message); }
}

async function extractDocxText(file) {
  try {
    const JSZip = await loadJSZip();
    const zip = await JSZip.loadAsync(await readFileFR(file, 'buffer'));
    const xml = await zip.files['word/document.xml']?.async('text');
    if (!xml) throw new Error('DOCX 文件结构异常');
    return cleanOcrText(xml.replace(/<\/w:p>/g, '\n').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
  } catch (e) { throw new Error('DOCX 解析失败: ' + e.message); }
}

async function extractImageText(file) {
  var worker = null;
  try {
    setImportStatus('正在识别图片文字，可能需要十几秒...');
    const createWorker = await getTesseractCreateWorker();
    if (!createWorker) throw new Error('OCR 库加载失败，请检查网络');
    // v5 签名失败回退 v2
    try {
      worker = await createWorker('eng+chi_sim', 1, {
        workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/worker.min.js',
        corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5',
        langPath: 'https://cdn.jsdelivr.net/npm/tessdata@4.0.0/',
      });
    } catch (e1) {
      worker = await createWorker();
      await worker.loadLanguage('eng+chi_sim');
      await worker.initialize('eng+chi_sim');
    }
    if (worker.setParameters) {
      try { await worker.setParameters({ tessedit_pageseg_mode: '4', preserve_interword_spaces: '1' }); } catch (e2) {}
    }
    // 用 dataURL 识别，兼容老 WebView 对 File 对象的处理差异
    const dataUrl = await readFileFR(file, 'url');
    const result = await worker.recognize(dataUrl);
    const text = result && result.data && result.data.text ? result.data.text : '';
    return cleanOcrText(text);
  } catch (e) {
    throw new Error('图片识别失败: ' + (e && e.message ? e.message : e) + '，请改用粘贴或 TXT');
  } finally {
    if (worker && worker.terminate) { try { await worker.terminate(); } catch (e3) {} }
  }
}

/* ============================
   九、发音功能
   ============================ */

// 从"英文 中文"混合字符串中提取英文部分用于发音
function extractEnglish(text) {
  if (!text) return '';
  const m = String(text).match(/^([a-zA-Z][a-zA-Z\s''\-\.]*?)(?:\s+[\u4e00-\u9fff]|$)/);
  return m ? m[1].trim() : String(text).trim();
}

const _audioCache = {};
const _audioCacheKeys = []; // 插入顺序（LRU 淘汰用）
const _AUDIO_CACHE_MAX = 60; // 低内存设备（翻译笔）防内存溢出上限
let _lastAudio = null; // 当前在播的网络发音（切换单词时暂停，避免重叠）
let _voicesWarmed = false;
function _warmupVoices() {
  if (_voicesWarmed || !('speechSynthesis' in window)) return;
  try {
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0; u.rate = 1;
    window.speechSynthesis.speak(u);
    _voicesWarmed = true;
  } catch {}
}
// v2.55.9: 超出上限时淘汰最旧的缓存 Audio 并释放资源
function _evictAudioCacheIfNeeded() {
  while (_audioCacheKeys.length > _AUDIO_CACHE_MAX) {
    const key = _audioCacheKeys.shift();
    const old = _audioCache[key];
    delete _audioCache[key];
    if (old) {
      try { if (_lastAudio === old) _lastAudio = null; old.pause(); } catch (e) {}
      try { old.src = ''; } catch (e) {}
    }
  }
}
/* ---- v2.60.0 发音引擎：中文真人音 + 多源回退 ---- */

// 中文朗读文本清洗：去掉词性前缀/括号/特殊符号，并限制长度
// 实测：TTS 接口对超长文本会返回空音频（120 字节），需截断
function _zhSpeechText(text) {
  var t = _meaningForSpeech(text);
  t = t.replace(/[（(][^）)(]*[）)]/g, ' ')
       .replace(/[<>《》「」【】\[\]{}]/g, ' ')
       .replace(/[·、]/g, '，')
       .replace(/\s+/g, ' ')
       .trim();
  if (t.length > 40) {
    var cut = t.slice(0, 40);
    var p = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf(','));
    t = (p > 12 ? cut.slice(0, p) : cut).trim();
  }
  return t;
}

/* v2.65.0 听读专用中文精简：只读高考高频核心释义（前 1~2 个），大幅缩短整库音频时长。
   规则（确定性纯函数）：
   1) 丢弃 [计] [医] [经] 等领域标签释义组（词典噪音，与高考无关）
   2) 取第一个义项组（词典按词频排序，第一个即最高频释义）
   3) 逗号分隔的多个释义只取前 2 个
   4) 去词性前缀 / 括号补充说明，总长限 16 字 */
function _zhAlbumText(text) {
  var t = String(text || '');
  // 去掉领域标签释义组：如 "；[经] 能力, 才能" 整段移除
  t = t.replace(/[；;]\s*\[[^\]]{1,6}\][^；;]*/g, '');
  // 段首就是领域标签的（如 "[医] 失神"）
  t = t.replace(/\[[^\]]{1,6}\][^；;]*/g, '');
  // 取第一义项组
  var seg = (t.split(/[；;\n]/)[0] || t);
  // 去词性前缀（可能多个，如 "prep. adv." / "n. & vt."）
  seg = seg.replace(/^((vt|vi|n|v|a|adj|adv|prep|conj|pron|art|num|int|aux|modal|abbr)\.\s*(&\s*(vt|vi|n|v|a|adj|adv|prep|conj|pron|art|num|int|aux|modal|abbr)\.\s*)?)+/i, '');
  // 去括号补充说明
  seg = seg.replace(/[（(][^）)]*[）)]/g, ' ');
  // 逗号分义，取前 2 个（高频优先）
  var parts = seg.split(/[，,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
  // 去掉截断残句（"的/了/在..." 单字虚词）与省略号
  parts = parts.filter(function (s) { return s.length > 0 && !/^[的了吗呢吧在…\.]+$/.test(s); });
  var out = parts.slice(0, 2).join('，').replace(/\s+/g, ' ').trim();
  if (out.length > 16) out = out.slice(0, 16).replace(/[，,\s]+$/, '');
  return out;
}

// 中文发音候选源（按可靠性排序）
// 实测结论（v2.60.0）：
//  - 百度翻译 gettts：支持整句、标点、长文本，作主源
//  - 有道 dictvoice le=zh：仅 2~6 字短词可靠，含空格/标点的释义会返回 120 字节空音频
//  - 旧实现用 dictvoice?type=2 读中文 → 只返回约 0.1 秒静音，这是“听不到中文”的根因
// v2.75.0 高清中文语音包状态文案（原生回传 zhpack:ready:N / zhpack:downloading:i/n / zhpack:failed）
function zhPackText(s) {
  var v = String(s || '');
  if (v.indexOf('ready:') === 0) return '已就绪 · ' + v.slice(6) + ' 条离线语音';
  if (v.indexOf('downloading:') === 0) return '下载中（约 16MB，仅首次）';
  if (v === 'queued') return '已排队 · 开始播放后自动下载';
  if (v === 'failed') return '下载失败 · 中文继续从云端获取，可稍后重试';
  var c = 0;
  try { if (window.NativeVoice && typeof window.NativeVoice.count === 'function') c = window.NativeVoice.count() | 0; } catch (e) { c = 0; }
  return c > 0 ? ('已就绪 · ' + c + ' 条离线语音') : '未开启 · 中文从云端获取（更省空间）';
}

// 文件大小友好显示（KB / MB）
function fmtFileSize(bytes) {
  var n = Number(bytes) || 0;
  if (n <= 0) return '0 MB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}

// v2.77.0 中文朗读链路重排：云端优先 → 有道高清短词 → 本地包兜底
// 背景（实测）：英文有道真人音是 48kHz/64kbps，听着清亮；中文旧的离线包只有 16kbps，
// 频带被压得很窄，这就是「中文明显不如英文好听」的物理原因。云端配音是 64kbps，
// 先云端、把 15.7MB 的离线包降级成「可选兜底」，既好听又不占空间。
function _zhOnlineUrls(t, rate) {
  // 语速映射：百度 spd 1~9，5 为常速。旧实现 rate*3 让 1.0x 只到 3（比正常明显慢），
  // 慢速 16kHz 合成音会更闷，这里改成 rate*5，1.0x 正好常速。
  var spd = Math.max(1, Math.min(9, Math.round((rate || 1) * 5)));
  return ['https://fanyi.baidu.com/gettts?lan=zh&text=' + encodeURIComponent(t) + '&spd=' + spd + '&source=web'];
}

function zhAudioUrls(text, rate) {
  var t = String(text || '').trim();
  if (!t) return [];
  var urls = [];
  var localPath = '';
  try {
    if (window.NativeVoice && typeof window.NativeVoice.localZh === 'function') {
      localPath = window.NativeVoice.localZh(t) || '';
    }
  } catch (e) { localPath = ''; }
  var offline = false;
  try { offline = (typeof navigator !== 'undefined' && navigator.onLine === false); } catch (e) { offline = false; }

  // 断网：本地包优先，保证一定有声音
  if (offline && localPath) urls.push(localPath);
  // 短词走有道 24kHz 高清音色（只覆盖词典词条，未命中会 500，链式播放自动落到下一源）
  if (t.length <= 6 && !/[\s，,、；;]/.test(t)) {
    urls.push('https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(t) + '&le=zh');
  }
  // 云端整句配音（主源）
  urls = urls.concat(_zhOnlineUrls(t, rate));
  // 在线但云端失败时，本地包垫底（不再作为首选）
  if (!offline && localPath) urls.push(localPath);
  return urls;
}

// 把释义拆成 1~3 个义项，逐段朗读：段间有自然停顿，比一口气念完更像词条
function _zhSegments(text, max) {
  var t = String(text || '').trim();
  if (!t) return [];
  var parts = t.split(/[；;]/).map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
  if (!parts.length) parts = [t];
  var out = [];
  for (var i = 0; i < parts.length && out.length < (max || 3); i++) out.push(parts[i]);
  return out;
}

// 逐段串行朗读（每段先试本地/云端链，段间停 180ms）
function speakZhSegmentsAsync(text, rate, useNative) {
  var segs = _zhSegments(text, 3);
  if (!segs.length) return Promise.resolve();
  var i = 0;
  function step() {
    if (i >= segs.length) return Promise.resolve();
    var seg = segs[i++];
    return speakChainAsync(zhAudioUrls(seg, rate), seg, 'zh-CN', rate || 1, useNative)
      .then(function () {
        if (i >= segs.length) return null;
        return new Promise(function (r) { setTimeout(r, 180); });
      })
      .then(function () { return step(); });
  }
  return step();
}

// ===== v2.62.0：剪贴板 / 文件保存 / ZIP 打包 / MP3 下载 工具 =====

// 复制文本到剪贴板：原生桥接 → 浏览器 API → execCommand 三级回退
// file:// 协议不是安全上下文，navigator.clipboard 在旧 WebView 常不可用，因此必须做回退
function copyTextToClipboard(text) {
  try {
    if (window.NativeClipboard && typeof window.NativeClipboard.copy === 'function') {
      if (window.NativeClipboard.copy(text)) return true;
    }
  } catch (e) {}
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  try {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
    return !!ok;
  } catch (e) { return false; }
}

// 触发浏览器 / 系统下载
function saveBlobAs(blob, filename) {
  try {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 3000);
    return true;
  } catch (e) { return false; }
}

// 文本存成文件：原生优先写入 Documents，失败回退浏览器下载
async function saveTextFile(text, fileName) {
  // v2.63.0：原生桥接优先，直接写入「下载/背群英」
  // （WebView 里 <a download> 对 blob 链接无效，旧版点「下载 txt」没有任何反应）
  try {
    if (window.NativeFile && window.NativeFile.saveText) {
      var _np = window.NativeFile.saveText(text, fileName);
      if (_np) return _np;
    }
  } catch (e) {}
  try {
    if (typeof isNativeApp !== 'undefined' && isNativeApp && typeof Filesystem !== 'undefined' && Filesystem) {
      var dirName = '背群英导出';
      try { await Filesystem.mkdir({ path: dirName, directory: Directory.Documents }); } catch (e) {}
      await Filesystem.writeFile({
        path: dirName + '/' + fileName,
        data: text,
        directory: Directory.Documents,
        encoding: Encoding.UTF8
      });
      return 'Documents/' + dirName + '/' + fileName;
    }
  } catch (e) {}
  try {
    saveBlobAs(new Blob([text], { type: 'text/plain;charset=utf-8' }), fileName);
  } catch (e) {}
  return '';
}

// CRC32（ZIP 必需）
var _crcTable = (function () {
  var t = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  var c = 0xFFFFFFFF;
  for (var i = 0; i < buf.length; i++) c = _crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// 纯 JS ZIP 打包（store 模式：MP3 本身已压缩，不再二次压缩，速度最快）
function zipStore(files) {
  var chunks = [], central = [], offset = 0;
  var enc = (typeof TextEncoder !== 'undefined') ? new TextEncoder() : null;
  function strBytes(str) {
    if (enc) return enc.encode(str);
    var a = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) a.push(c);
      else if (c < 0x800) a.push(0xC0 | (c >> 6), 0x80 | (c & 63));
      else a.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(a);
  }
  function u16(v) { return [v & 255, (v >> 8) & 255]; }
  function u32(v) { return [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255]; }
  for (var i = 0; i < files.length; i++) {
    var name = strBytes(files[i].name);
    var data = files[i].data;
    var crc = crc32(data);
    var lh = new Uint8Array([].concat(
      [80, 75, 3, 4], u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0)));
    chunks.push(lh, name, data);
    var ch = new Uint8Array([].concat(
      [80, 75, 1, 2], u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset)));
    central.push(ch, name);
    offset += lh.length + name.length + data.length;
  }
  var centralSize = 0;
  for (var j = 0; j < central.length; j++) centralSize += central[j].length;
  var end = new Uint8Array([].concat(
    [80, 75, 5, 6], u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralSize), u32(offset), u16(0)));
  return new Blob(chunks.concat(central, [end]), { type: 'application/zip' });
}

// 下载单个 MP3：原生保存到「下载/背群英」，网页触发下载
function downloadMp3File(url, filename) {
  if (!url) return Promise.resolve(false);
  try {
    if (window.NativePlayer && window.NativePlayer.downloadMp3) {
      window.NativePlayer.downloadMp3(url, filename);
      return Promise.resolve(true);
    }
  } catch (e) {}
  return fetch(url).then(function (r) { return r.blob(); }).then(function (b) {
    if (!b || b.size < 256) return false;
    return saveBlobAs(b, filename);
  }).catch(function () { return false; });
}

// 批量下载 MP3 并打包：原生用 Java 层打包（快、省内存），网页端用 JS zip
// onProgress(done, total, path)；done < 0 表示结束，path 为保存路径（网页端为空）
function downloadMp3Zip(tasks, zipName, onProgress) {
  if (!tasks || !tasks.length) { if (onProgress) onProgress(-1, 0, ''); return; }
  try {
    if (window.NativeMp3 && window.NativeMp3.downloadZip) {
      window.__mp3Progress = function (d, t) { if (onProgress) onProgress(d, t, ''); };
      window.__mp3ZipDone = function (p) { if (onProgress) onProgress(-1, tasks.length, p || ''); };
      window.NativeMp3.downloadZip(JSON.stringify(tasks), zipName);
      return;
    }
  } catch (e) {}
  (async function () {
    var files = [];
    for (var i = 0; i < tasks.length; i++) {
      try {
        var r = await fetch(tasks[i].url);
        var b = await r.blob();
        if (b && b.size > 256) {
          var ab = await b.arrayBuffer();
          files.push({ name: tasks[i].name, data: new Uint8Array(ab) });
        }
      } catch (e) {}
      if (onProgress) onProgress(i + 1, tasks.length, '');
    }
    try {
      var zip = zipStore(files);
      saveBlobAs(zip, zipName);
    } catch (e) {}
    if (onProgress) onProgress(-1, tasks.length, '');
  })();
}

// 毫秒转 mm:ss
function fmtDuration(ms) {
  var t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  var m = Math.floor(t / 60);
  var sec = t % 60;
  return m + ':' + (sec < 10 ? '0' + sec : sec);
}

// v2.62.0：热更新不再打断用户。听读播放 / 答题中返回 true → 原生把新版本留到下次启动生效
try {
  window.__shouldDeferUpdate = function () {
    try { return !!(window.__listenBusy && window.__listenBusy()); } catch (e) { return false; }
  };
  window.__onUpdateReady = function () {
    try { if (window.__onUpdateReadyCb) window.__onUpdateReadyCb(); } catch (e) {}
  };
} catch (e) {}

// 英文发音候选源：有道美音 → 有道英音 → 百度英文 → 系统 TTS
/* v2.76.0：把「听读队列 + 下载参数」折算成待下载任务列表（确定性纯函数，无副作用）。
   入参：
     queue      当前听读队列（[{term, meaning}]）
     opts.start 起始序号（1 基，越界自动夹到 1..n）
     opts.count 自定义条数（优先于预设档位）
     opts.preset 预设档位（20/50/100/300，0 表示全部）
     opts.rate  导出语速（null 时取 listenRate）
     opts.scope both | en | zh
   出参：{ tasks:[{url,name}], start, end, rate }
   规则：end 不超过队列长度；命名 = 三位序号 + 词 + _英/_中，便于按播放顺序排序。 */
function buildMp3Tasks(queue, opts) {
  var q = queue || [];
  var n = q.length;
  var o = opts || {};
  var rate = Number(o.rate || o.listenRate || 1);
  if (!(rate > 0.3)) rate = 1;
  if (!n) return { tasks: [], start: 0, end: 0, rate: rate };
  var start = parseInt(o.start, 10);
  if (!(start > 0)) start = 1;
  if (start > n) start = n;
  var count = parseInt(o.count, 10);
  if (!(count > 0)) count = Number(o.preset) > 0 ? Number(o.preset) : (n - start + 1);
  var end = Math.min(n, start - 1 + count);
  if (end < start) end = start;
  var scope = o.scope === 'en' ? 'en' : (o.scope === 'zh' ? 'zh' : 'both');
  var tasks = [];
  for (var i = start - 1; i < end; i++) {
    var item = q[i] || {};
    var num = ('000' + (i + 1)).slice(-3);
    var term = String(item.term || '');
    var base = num + '_' + (term.replace(/[^0-9a-zA-Z\-]/g, '_') || 'word');
    if (scope !== 'zh') {
      var enUrl = (enAudioUrls(term, rate) || [])[0];
      if (enUrl) tasks.push({ url: enUrl, name: base + '_英.mp3' });
    }
    if (scope !== 'en') {
      var zh = _zhAlbumText(item.meaning) || _zhSpeechText(item.meaning);
      if (zh) {
        var zhUrl = (zhAudioUrls(zh, rate) || [])[0];
        if (zhUrl) tasks.push({ url: zhUrl, name: base + '_中.mp3' });
      }
    }
  }
  return { tasks: tasks, start: start, end: end, rate: rate };
}

function enAudioUrls(text, rate) {
  var t = String(text || '').trim();
  if (!t) return [];
  // v2.76.0：语速参数只对能变速的源生效（百度 gettts 的 spd 为 1~9，3 ≈ 1.0x）
  var spd = Math.max(1, Math.min(9, Math.round((Number(rate) || 1) * 3)));
  return [
    'https://dict.youdao.com/dictvoice?type=2&audio=' + encodeURIComponent(t),
    'https://dict.youdao.com/dictvoice?type=1&audio=' + encodeURIComponent(t),
    'https://fanyi.baidu.com/gettts?lan=en&text=' + encodeURIComponent(t) + '&spd=' + spd + '&source=web'
  ];
}

// ===== v2.61.0：暂停 / 继续闸门 =====
// 目标：像音乐 App 一样，通知栏、锁屏、耳机线控、App 内按钮都能真正「暂停」再「继续」，
// 而不是一点暂停就把整条播放链取消（旧行为会导致继续时从头重读当前词）
var _listenPausedFlag = false;
var _listenResumeWaiters = [];
// v2.72.0：Android WebView 的 speechSynthesis.pause() 是空操作（声音不会停），
// 暂停时必须用 cancel() 立即打断；被打断的当前词在恢复后整词重播
var _listenTtsCutByPause = false;
function listenIsPaused() { return _listenPausedFlag; }
function listenSetPaused(v) {
  _listenPausedFlag = !!v;
  if (!_listenPausedFlag) {
    var ws = _listenResumeWaiters.slice();
    _listenResumeWaiters.length = 0;
    for (var i = 0; i < ws.length; i++) { try { ws[i](); } catch (e) {} }
  }
}
// 暂停中挂起，恢复后立即继续
function listenPauseGate() {
  if (!_listenPausedFlag) return Promise.resolve();
  return new Promise(function (res) { _listenResumeWaiters.push(res); });
}

// ===== v2.61.0：中文发音源偏好 =====
// system = 设备系统语音引擎（国产机多为讯飞/百度离线引擎，自然度好、零延迟）
// net    = 网络语音（通用兜底，任何设备都能出声，但音色偏机械）
function _listenZhSourcePref() {
  try {
    var s = JSON.parse(localStorage.getItem(LISTEN_CFG_KEY) || '{}') || {};
    return (s.zhSource === 'net' || s.zhSource === 'system') ? s.zhSource : 'auto';
  } catch (e) { return 'system'; }
}

// 系统是否存在可用中文语音（无中文引擎时 speak() 不报错但无声，必须探测）
var _zhVoiceCache = null;
var _zhVoiceChecked = false;
function getZhTtsVoice() {
  try {
    if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return null;
    if (_zhVoiceCache) return _zhVoiceCache;
    var vs = [];
    try { vs = window.speechSynthesis.getVoices() || []; } catch (e) { vs = []; }
    for (var i = 0; i < vs.length; i++) {
      var l = String(vs[i].lang || '').toLowerCase();
      if (l.indexOf('zh') === 0 || l.indexOf('cmn') === 0) { _zhVoiceCache = vs[i]; return _zhVoiceCache; }
    }
  } catch (e) {}
  return null;
}
// 语音列表可能异步就绪，变化后刷新缓存
try {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    if (window.speechSynthesis.addEventListener) {
      window.speechSynthesis.addEventListener('voiceschanged', function () { _zhVoiceCache = null; });
    }
    window.speechSynthesis.onvoiceschanged = function () { _zhVoiceCache = null; };
  }
} catch (e) {}

// 系统播放器：原生 MediaPlayer 前台服务，退出应用/锁屏/息屏后仍可播放
var _nativeAudioSeq = 0;
var _nativeAudioCbs = {};
function nativeAudioAvailable() {
  try { return !!(window.NativePlayer && typeof window.NativePlayer.playUrl === 'function'); } catch (e) { return false; }
}
try {
  window.__nativeAudioEvent = function (id, type) {
    try {
      if (!id) {
        if (window.__nativeMediaAction) window.__nativeMediaAction(type);
        return;
      }
      var cb = _nativeAudioCbs[id];
      if (cb) cb(type);
    } catch (e) {}
  };
} catch (e) {}

function nativePlayUrlAsync(url, rate) {
  return new Promise(function (resolve) {
    var id = String(++_nativeAudioSeq);
    var settled = false;
    var started = false;
    var timer = null;
    function clearT() { if (timer) { clearTimeout(timer); timer = null; } }
    function armTimer(ms) {
      clearT();
      timer = setTimeout(function () {
        // 暂停中不断续期，避免恢复后立刻跳到下一个词
        if (listenIsPaused()) { armTimer(ms); return; }
        finish(started);
      }, ms);
    }
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearT();
      delete _nativeAudioCbs[id];
      // 暂停中先挂起，恢复后再收尾
      listenPauseGate().then(function () { resolve(!!ok); });
    }
    _nativeAudioCbs[id] = function (type) {
      if (type === 'start') { started = true; armTimer(60000); return; }
      if (type === 'error') { finish(false); return; }
      finish(true);
    };
    try {
      window.NativePlayer.playUrl(url, id, rate || 1);
    } catch (e) { finish(false); return; }
    // 15 秒仍未真正起播 → 判定该源失败（加载失败 / 空音频）
    armTimer(15000);
  });
}

function nativePlayFileAsync(path, rate) {
  return new Promise(function (resolve) {
    var id = String(++_nativeAudioSeq);
    var settled = false;
    var started = false;
    var timer = null;
    function clearT() { if (timer) { clearTimeout(timer); timer = null; } }
    function armTimer(ms) {
      clearT();
      timer = setTimeout(function () {
        if (listenIsPaused()) { armTimer(ms); return; }
        finish(started);
      }, ms);
    }
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearT();
      delete _nativeAudioCbs[id];
      listenPauseGate().then(function () { resolve(!!ok); });
    }
    _nativeAudioCbs[id] = function (type) {
      if (type === 'start') { started = true; armTimer(60000); return; }
      if (type === 'error') { finish(false); return; }
      finish(true);
    };
    try {
      if (window.NativePlayer && typeof window.NativePlayer.playFile === 'function') {
        window.NativePlayer.playFile(path, id, rate || 1);
      } else {
        finish(false); return;
      }
    } catch (e) { finish(false); return; }
    armTimer(15000);
  });
}

function speak(text, rate) {
  if (!text) return;
  var normalized = String(text).trim();
  if (!normalized) return;
  var r = rate || 0.78;
  var isEnglish = /^[a-zA-Z\s''.,!?-]+$/.test(normalized);
  try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (e) {}
  if (_lastAudio) { try { _lastAudio.pause(); } catch (e) {} _lastAudio = null; }
  try { if (window.NativePlayer && window.NativePlayer.stop) window.NativePlayer.stop(); } catch (e) {}
  // 背诵页单次发音走应用内音频（不启动系统播放器，避免每次点小喇叭都弹通知栏）
  if (isEnglish) {
    speakChainAsync(enAudioUrls(normalized), normalized, 'en-US', r, false);
  } else {
    var zh = _zhAlbumText(normalized) || _zhSpeechText(normalized);
    speakZhSegmentsAsync(zh, r, false);
  }
}


/* ============================
   听读模式（音乐播放器式背单词）
   调研结论（百词斩/墨墨/不背单词/Vocafy 等主流做法）：
   - 英文默认 2 遍、中文 1 遍，英→中顺序（先回忆再给答案）
   - 同语言重复间隔 ~0.6s，词间间隔默认 2s（可调 0.5~9s）
   ============================ */
const LISTEN_CFG_KEY = 'gaokao_listen_settings';
const LISTEN_BOOKS_KEY = 'gaokao_listen_books';
const LISTEN_FILTER_KEY = 'gaokao_listen_filter';

function _clampNum(v, min, max, dflt) {
  var n = Number(v);
  if (!isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}
function _clampInt(v, min, max, dflt) {
  var n = Math.round(Number(v));
  if (!isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

function loadListenCfg() {
  try {
    var s = JSON.parse(localStorage.getItem(LISTEN_CFG_KEY) || '{}') || {};
    return {
      enRepeat: _clampInt(s.enRepeat, 1, 5, 2),
      zhRepeat: _clampInt(s.zhRepeat, 0, 3, 1),
      order: (s.order === 'zh-en' || s.order === 'en') ? s.order : 'en-zh',
      innerGap: _clampNum(s.innerGap, 0, 3, 0.6),
      wordGap: _clampNum(s.wordGap, 0, 10, 2),
      rate: _clampNum(s.rate, 0.5, 2, 1),
      loop: (s.loop === 'one' || s.loop === 'off') ? s.loop : 'list',
      shuffle: !!s.shuffle,
      systemPlayer: s.systemPlayer !== false,
      zhSource: (s.zhSource === 'net' || s.zhSource === 'system') ? s.zhSource : 'auto',
      zhVoice: _clampInt(s.zhVoice, 0, 4, 0)
    };
  } catch (e) {
    return { enRepeat: 2, zhRepeat: 1, order: 'en-zh', innerGap: 0.6, wordGap: 2, rate: 1, loop: 'list', shuffle: false, systemPlayer: true, zhSource: 'auto', zhVoice: 0 };
  }
}

// 释义转朗读文本：去掉词性前缀（避免把 "v." 读成字母），分号转逗号
function _meaningForSpeech(meaning) {
  // v2.76.0：旧实现只剥段首词性，段中「…；a. 往国外的」里的 a. 会被念成字母 "a"。
  // 改为全量剥离（POS_TAG_RE 做过边界锚定），并把残留的孤立字母标记一并清掉。
  return String(meaning || '')
    .replace(/\[[^\]]{1,8}\]/g, ' ')  // [计] [医] 等领域标签念出来是噪音，全部剥掉
    .replace(POS_TAG_RE, '$1')
    .replace(/[;；]/g, '，')
    .replace(/[·、]/g, '，')
    .replace(/[<>《》「」【】]/g, ' ')
    .replace(/(^|[，,\s])([a-z]{1,3})\.(?=[，,\s]|$)/gi, '$1') // 兜底：残余的 xx. 词性残片
    .replace(/\s{2,}/g, ' ')
    .replace(/^[，,\s]+|[，,\s]+$/g, '')
    .trim();
}

// 听读专用音频缓存（与背诵页 speak() 的缓存隔离，避免事件回调互相干扰）
const _listenAudioCache = {};
const _listenAudioKeys = [];
let _listenAudio = null;
let _listenTtsDone = null;
let _listenWakeLock = null;

// v2.60.0：按 URL 缓存音频（与背诵页缓存隔离）；失败过的 URL 记录后不再重试
const _urlAudioCache = {};
const _urlAudioKeys = [];
const _failedAudioUrls = {};
const _URL_AUDIO_CACHE_MAX = 40;

function _getUrlAudio(url) {
  var a = _urlAudioCache[url];
  if (!a) {
    a = new Audio();
    a.preload = 'auto';
    a.src = url;
    _urlAudioCache[url] = a;
    _urlAudioKeys.push(url);
    while (_urlAudioKeys.length > _URL_AUDIO_CACHE_MAX) {
      var k = _urlAudioKeys.shift();
      var old = _urlAudioCache[k];
      delete _urlAudioCache[k];
      if (old) {
        try { old.pause(); } catch (e) {}
        try { old.src = ''; } catch (e) {}
      }
    }
  }
  return a;
}

// 单个 URL 播放：Promise<boolean>，true = 正常播完，false = 需要换下一个源
function playUrlAsync(url, rate) {
  return new Promise(function (resolve) {
    var audio;
    try { audio = _getUrlAudio(url); } catch (e) { resolve(false); return; }
    var settled = false;
    var started = false;
    var timer = null;
    _listenAudio = audio;
    function finish(ok) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { audio.onended = null; audio.onerror = null; audio.onplaying = null; } catch (e) {}
      if (_listenAudio === audio) _listenAudio = null;
      // 收尾时确保停住，避免暂停恢复后与下一个词的声音重叠
      try { audio.pause(); } catch (e) {}
      listenPauseGate().then(function () { resolve(!!ok); });
    }
    audio.onplaying = function () { started = true; };
    audio.onended = function () {
      var dur = 0;
      try { dur = audio.duration; } catch (e) {}
      // 空音频（如 0.1 秒静音 / 120 字节无效文件）判定失败，继续换源
      finish(dur > 0.2);
    };
    audio.onerror = function () { finish(false); };
    try { audio.currentTime = 0; } catch (e) {}
    try { audio.playbackRate = Math.max(0.5, Math.min(2.5, rate || 1)); } catch (e) {}
    try {
      var p = audio.play();
      if (p && p.catch) p.catch(function () { finish(false); });
    } catch (e) { finish(false); return; }
    // 看门狗：6 秒仍无进度 → 换源；已在播放 → 按估算时长做超长保护
    timer = setTimeout(function () {
      var ct = 0, dur = 0;
      try { ct = audio.currentTime; dur = audio.duration; } catch (e) {}
      if (!(started || ct > 0.05)) { finish(false); return; }
      var r = Math.max(0.5, Math.min(2.5, rate || 1));
      var rest = ((dur || 5) - ct) * 1000 / r;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { finish(true); }, Math.max(5000, rest) + 8000);
    }, 6000);
  });
}

// 依次尝试各发音来源：系统播放器 / 应用内音频 → 网络真人音 → 系统 TTS
function speakChainAsync(urls, ttsText, ttsLang, rate, useNative) {
  return new Promise(function (resolve) {
    var list = urls || [];
    var i = 0;
    var ttsTried = false;
    function tryTts() {
      if (ttsTried) { resolve(); return; }
      ttsTried = true;
      speakTtsAsync(ttsText, ttsLang, rate, useNative).then(function (ok) {
        if (ok) { resolve(); return; }
        // 系统语音不可用（无引擎/被静默）：若还有没试过的网络源，回头再试
        if (i < list.length) next(); else resolve();
      });
    }
    function next() {
      if (i >= list.length) { tryTts(); return; }
      var url = list[i++];
      var failedAt = _failedAudioUrls[url];
      if (failedAt && (Date.now() - failedAt) < 60000) { next(); return; }
      // v2.75.0 内置高清语音包返回的是本地绝对路径：原生解码播放，零网络、音质无损
      if (url.charAt(0) === '/') {
        var lp = (useNative && nativeAudioAvailable())
          ? nativePlayFileAsync(url, rate)
          : playUrlAsync('file://' + url, rate);
        lp.then(function (ok) { if (ok) { resolve(); return; } next(); });
        return;
      }
      var p = (useNative && nativeAudioAvailable()) ? nativePlayUrlAsync(url, rate) : playUrlAsync(url, rate);
      p.then(function (ok) {
        if (ok) { resolve(); return; }
        _failedAudioUrls[url] = Date.now();
        next();
      });
    }
    next();
  });
}


// 停止一切听读声音（含进行中的 Promise 收尾）
function stopListenAudio() {
  if (_listenAudio) {
    var a = _listenAudio;
    _listenAudio = null;
    try { a.pause(); } catch (e) {}
    try { if (a.__done) a.__done(); } catch (e) {}
  }
  if (_listenTtsDone) {
    var d = _listenTtsDone;
    _listenTtsDone = null;
    try { d(); } catch (e) {}
  }
  try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (e) {}
  try { if (window.NativePlayer && window.NativePlayer.stop) window.NativePlayer.stop(); } catch (e) {}
}

// v2.60.0：是否启用原生系统播放器（后台 / 锁屏 / 息屏继续播放）
function listenSystemPlayerOn() {
  try {
    return !!(window.NativePlayer && typeof window.NativePlayer.playUrl === 'function');
  } catch (e) { return false; }
}

// 原生层：后台播放 + 常亮（网页版走 Wake Lock）
function setListenNativePlaying(on) {
  try {
    if (window.NativeAudio && window.NativeAudio.setBackgroundPlayback) window.NativeAudio.setBackgroundPlayback(!!on);
    if (window.NativeAudio && window.NativeAudio.setKeepScreenOn) window.NativeAudio.setKeepScreenOn(!!on);
    // 停止播放时一并停掉系统播放器，撤掉通知栏卡片（避免播完仍残留常驻通知）
    if (!on && window.NativePlayer && window.NativePlayer.stop) window.NativePlayer.stop();
  } catch (e) {}
  try {
    if (on) {
      if (!_listenWakeLock && navigator.wakeLock && navigator.wakeLock.request) {
        try {
          navigator.wakeLock.request('screen').then(function (w) {
            _listenWakeLock = w;
            try { w.addEventListener('release', function () { _listenWakeLock = null; }); } catch (e) {}
          }).catch(function () {});
        } catch (e) {}
      }
    } else if (_listenWakeLock) {
      try { _listenWakeLock.release(); } catch (e) {}
      _listenWakeLock = null;
    }
  } catch (e) {}
}

// 可中断等待（暂停/切词时立即返回，不必等满间隔）
function listenSleep(ms, token, tokenRef) {
  return new Promise(function (resolve) {
    var elapsed = 0;
    var step = 100;
    function tick() {
      if (token !== tokenRef.current || elapsed >= ms) { resolve(); return; }
      // 暂停中不累计间隔，恢复后接着等剩余时间
      if (listenIsPaused()) { setTimeout(tick, step); return; }
      elapsed += step;
      setTimeout(tick, step);
    }
    if (ms <= 0) { resolve(); return; }
    setTimeout(tick, Math.min(step, ms));
  });
}

/* v3.9.0：听读语音引擎抽象（离线优先，预留神经 TTS 适配插槽）
   引擎需实现 { id, available(), speak(text, prosody) -> Promise<boolean> }；
   按注册优先级尝试，全部不可用才回退系统 speechSynthesis。
   离线神经 TTS（Sherpa-ONNX + Kokoro / Piper）须内置模型或离线包导入，禁止在线合成。 */
const BYY_TTS_ENGINES = [];
function byyRegisterTtsEngine(engine) {
  if (engine && typeof engine.speak === 'function' && BYY_TTS_ENGINES.indexOf(engine) < 0) {
    BYY_TTS_ENGINES.unshift(engine);
  }
}
function byyTtsProsody(rate, text) {
  var base = Math.max(0.5, Math.min(2, Number(rate) || 1));
  var micro = (Math.random() - 0.5) * 0.04; // ±2% 轻微抖动，降低机械感
  return {
    rate: Math.round(Math.max(0.9, Math.min(1.1, base * (1 + micro))) * 1000) / 1000,
    pitch: Math.round((0.8 + Math.random() * 0.4) * 100) / 100, // 0.8–1.2 语调微调
    pauseMs: 90 + Math.round(Math.random() * 50) + (String(text || '').length > 24 ? 40 : 0)
  };
}
function byySplitProsodyText(text) {
  var s = String(text || '').trim();
  if (!s) return [];
  if (s.length <= 18) return [s];
  var out = [], buf = '';
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    buf += ch;
    if (/[，,；;。.!！?？]/.test(ch) && buf.length >= 4) { out.push(buf.trim()); buf = ''; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.length ? out : [s];
}

// 系统语音朗读：返回 Promise<boolean>（true = 确实发声了）
// v3.9.0：优先已注册离线引擎 → 系统 TTS 分句韵律（语速 0.9–1.1 / 语调 0.8–1.2 /
// 段间自然停顿 / ±2% 抖动）；保留 1.8s onstart 探活与超时兜底，无声即回退网络语音。
function speakTtsAsync(text, lang, rate, companion) {
  return new Promise(function (resolve) {
    if (!text || !('speechSynthesis' in window)) { resolve(false); return; }
    var prosody = byyTtsProsody(rate, text);
    var settled = false, started = false, cancelled = false;
    var timers = [];
    var schedule = function (fn, ms) { timers.push(setTimeout(fn, ms)); };
    var clearAll = function () { timers.forEach(clearTimeout); timers = []; };
    var done = function (ok) {
      if (settled) return;
      settled = true; cancelled = true; clearAll();
      try { if (companion && window.NativePlayer && window.NativePlayer.ttsState) window.NativePlayer.ttsState(false, 0); } catch (e2) {}
      if (_listenTtsDone === done) _listenTtsDone = null;
      listenPauseGate().then(function () { resolve(ok !== false); });
    };
    _listenTtsDone = done;
    for (var ei = 0; ei < BYY_TTS_ENGINES.length; ei++) {
      var eng = BYY_TTS_ENGINES[ei];
      try {
        if (eng.available && eng.available() && typeof eng.speak === 'function') {
          ((function (e) {
            Promise.resolve(e.speak(text, prosody)).then(function (ok) { done(ok !== false); })
              .catch(function () { done(false); });
          })(eng));
          return;
        }
      } catch (e3) {}
    }
    var segs = byySplitProsodyText(text);
    var idx = 0;
    try {
      if (companion && window.NativePlayer && window.NativePlayer.ttsState) {
        var estMs = Math.max(1500, Math.min(30000, (lang === 'zh-CN'
          ? 1200 + text.length * 300 / prosody.rate
          : 1500 + text.length * 140 / prosody.rate)));
        window.NativePlayer.ttsState(true, Math.round(estMs));
      }
    } catch (e2) {}
    var speakNext = function () {
      if (cancelled || settled) return;
      if (idx >= segs.length) { done(started); return; }
      var seg = segs[idx++];
      try {
        window.speechSynthesis.cancel();
        var u = new SpeechSynthesisUtterance(seg);
        u.lang = lang;
        var v = (lang === 'zh-CN') ? getZhTtsVoice() : null;
        if (v) { try { u.voice = v; } catch (e) {} }
        u.rate = prosody.rate;
        u.pitch = prosody.pitch;
        u.onstart = function () { started = true; };
        u.onend = function () {
          if (cancelled || settled) return;
          if (idx < segs.length) schedule(speakNext, prosody.pauseMs);
          else done(started);
        };
        u.onerror = function () { done(false); };
        window.speechSynthesis.speak(u);
      } catch (e) { done(false); return; }
      if (idx === 1) {
        schedule(function () {
          if (!settled && !started) {
            try { window.speechSynthesis.cancel(); } catch (e) {}
            done(false);
          }
        }, 1800);
      }
    };
    speakNext();
    var ms = lang === 'zh-CN'
      ? 1200 + text.length * 300 / prosody.rate
      : 1500 + text.length * 140 / prosody.rate;
    schedule(function () { done(started); }, Math.max(1500, Math.min(30000, ms)) + segs.length * prosody.pauseMs);
  });
}

// 英文朗读：有道真人音 → 百度英文 → 系统 TTS（优先走原生系统播放器以便后台播放）
function speakEnAsync(text, rate) {
  var t = String(text || '').trim();
  if (!t) return Promise.resolve();
  return speakChainAsync(enAudioUrls(t), t, 'en-US', rate || 1, listenSystemPlayerOn());
}

// 中文朗读（v2.61.0 自然度优先）
// 顺序：设备系统中文语音（讯飞/百度/Google 离线引擎，明显比网页机械音自然、零延迟）
//   → 网络整句语音 → 网络短词语音 → 系统语音兜底
// 旧实现用有道英文接口（type=2）读中文，只返回约 0.1 秒静音，是"中文完全听不到"的根因
function speakZhAsync(text, rate) {
  var t = _zhAlbumText(text) || _zhSpeechText(text);
  if (!t) return Promise.resolve();
  // v2.77.0 按义项分段朗读，段间留自然停顿
  var chain = function () { return speakZhSegmentsAsync(t, rate || 1, listenSystemPlayerOn()); };
  if (_listenZhSourcePref() === 'net') return chain();
  if (!getZhTtsVoice()) return chain();
  // v2.63.0：听读模式中文系统语音 → TTS 伴侣模式，媒体卡片保持可控
  return speakTtsAsync(t, 'zh-CN', rate || 1, true).then(function (ok) {
    if (ok) return;
    return chain();
  });
}


// 按设置生成朗读步骤（英文遍数、中文遍数、顺序）
function buildListenSteps(cfg, enText, zhText) {
  var en = [], zh = [], i;
  for (i = 0; i < cfg.enRepeat; i++) en.push('en');
  if (cfg.zhRepeat > 0 && zhText) for (i = 0; i < cfg.zhRepeat; i++) zh.push('zh');
  if (cfg.order === 'zh-en') return zh.concat(en);
  if (cfg.order === 'en') return en;
  return en.concat(zh);
}

// 播放一个词条：逐遍朗读 + 遍间歇
async function playListenItemAsync(item, cfg, token, tokenRef) {
  var enText = String(item.term || '').trim();
  if (!enText) return;
  var zhText = item.meaning || '';
  try {
    if (window.NativePlayer && window.NativePlayer.setMeta) {
      window.NativePlayer.setMeta(enText, (_zhAlbumText(zhText) || _zhSpeechText(zhText)) || '高考词汇', '背群英 · 听读');
      if (typeof window.NativePlayer.updateMetadata === 'function') {
        window.NativePlayer.updateMetadata(enText, (_zhAlbumText(zhText) || _zhSpeechText(zhText)) || '高考词汇');
      }
    } else if (window.NativePlayer && window.NativePlayer.setTitle) {
      window.NativePlayer.setTitle(enText + ' · ' + (_zhSpeechText(zhText) || ''));
    }
  } catch (e) {}
  var steps = buildListenSteps(cfg, enText, zhText);
  for (var i = 0; i < steps.length; i++) {
    if (token !== tokenRef.current) return;
    if (steps[i] === 'en') {
      await speakEnAsync(enText, cfg.rate);
    } else {
      // 修复 BUG4：中文不再只依赖系统 TTS（无中文引擎时整句静默），
      // 改为优先有道真人发音，失败/无音再回退系统 TTS
      await speakZhAsync(zhText, cfg.rate * 0.95);
    }
    if (token !== tokenRef.current) return;
    if (i < steps.length - 1) {
      await listenSleep(cfg.innerGap * 1000, token, tokenRef);
    }
  }
}

function shuffle(arr) { return [...arr].sort(() => Math.random() - 0.5); }

// 基于种子的稳定洗牌，相同种子产生相同顺序，避免进度更新时顺序跳变
function seededShuffle(arr, seed) {
  const a = [...arr];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 16807 + 0) % 2147483647;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 标准化 term key（小写+去空格），确保不同词库中大小写/空格变体被视为同一单词
function termKey(term) { return (term || '').toLowerCase().trim(); }

/* ============================
   十、彩色标注工具
   ============================ */

function freqColor(freq) {
  if (freq === '高频' || freq === '985') return '#e11d48';
  if (freq === '必考' || freq === '真题') return '#ea580c';
  if (freq === '话题') return '#7c3aed';
  if (freq === '易错' || freq === '生义' || freq === '易混') return '#2563eb';
  if (freq === '褒贬') return '#0891b2';
  if (freq === '超纲') return '#a16207';
  if (freq === '逻辑' || freq === '主题') return '#4f46e5';
  return '#6b7280';
}

/* 词性颜色 */
function posColor(pos) {
  if (!pos) return '#6b7280';
  const p = pos.toLowerCase();
  if (p.startsWith('n.')) return '#2563eb';
  if (p.startsWith('vt.') || p.startsWith('vi.') || p.startsWith('v.')) return '#16a34a';
  if (p.startsWith('adj.')) return '#7c3aed';
  if (p.startsWith('adv.')) return '#ea580c';
  if (p.startsWith('prep.')) return '#0891b2';
  if (p.startsWith('conj.')) return '#a16207';
  if (p.startsWith('pron.')) return '#e11d48';
  return '#6b7280';
}

/* 单词状态颜色：错词红色，已掌握蓝色，默认不改变 */
function wordStatusColor(item, progress, wrongWords) {
  if (wrongWords.some(w => termKey(w.term) === termKey(item.term))) return '#ef4444';
  if (progress[termKey(item.term)] === 'mastered') return '#2563eb';
  return null; // 返回 null 表示使用默认颜色
}

/* ============================
   十一、主App组件
   ============================ */

/* v2.74.0：全应用统一图标集
   旧界面大量使用 emoji（🔊 📚 🎯 …）当图标：不同手机字体不同、颜色不受控、
   大小基线对不齐，整体看起来像「贴表情包」。这里换成同一套 24×24 线性图标，
   统一描边宽度、圆角端点、currentColor 跟随文字色。 */
const ICON_PATHS = {
  speaker: <><path d="M4 9.8v4.4h3.2L12 18.2V5.8L7.2 9.8H4Z" /><path d="M15 9.6a3.4 3.4 0 0 1 0 4.8" /><path d="M17.6 7.4a7 7 0 0 1 0 9.2" /></>,
  headphones: <><path d="M4 15v-3a8 8 0 0 1 16 0v3" /><rect x="2.6" y="13.6" width="4" height="6.4" rx="2" /><rect x="17.4" y="13.6" width="4" height="6.4" rx="2" /></>,
  download: <><path d="M12 4v11" /><path d="m7.6 11.2 4.4 4.4 4.4-4.4" /><path d="M5 20h14" /></>,
  upload: <><path d="M12 20V9" /><path d="m7.6 12.8 4.4-4.4 4.4 4.4" /><path d="M5 4h14" /></>,
  refresh: <><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 4.2V8.4h-4.2" /></>,
  target: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.4" /></>,
  note: <><path d="M6 3.5h8.5L19 8v12.5H6V3.5Z" /><path d="M14 3.5V8h5" /><path d="M9 12.2h6M9 15.8h4" /></>,
  link: <><path d="m9.6 14.4 4.8-4.8" /><path d="M8.4 11.6 6.6 13.4a3.6 3.6 0 0 0 5.1 5.1l1.8-1.8" /><path d="M15.6 12.4l1.8-1.8a3.6 3.6 0 0 0-5.1-5.1L10.5 7.3" /></>,
  leaf: <><path d="M20 4c0 9-5 13-11 13a5 5 0 0 1 0-10c4 0 6-3 11-3Z" /><path d="M4 20c2.2-4 5.2-6.2 9-7" /></>,
  pin: <><path d="M12 21v-6.4" /><path d="M8 3.5h8l-1.5 6 3.5 2.9v1.9H6v-1.9L9.5 9.5 8 3.5Z" /></>,
  bolt: <><path d="M13 3 5.5 14H11l-1 7 8-11h-5.5l.5-7Z" /></>,
  warn: <><path d="M12 4 3 20h18L12 4Z" /><path d="M12 10v3.6" /><circle cx="12" cy="16.8" r=".95" fill="currentColor" stroke="none" /></>,
  book: <><path d="M12 6.4C10.4 5 8.2 4.3 5.6 4.3H4.2v13.4h1.4c2.6 0 4.8.7 6.4 2.1 1.6-1.4 3.8-2.1 6.4-2.1h1.4V4.3h-1.4c-2.6 0-4.8.7-6.4 2.1Z" /><path d="M12 6.4v13.4" /></>,
  list: <><path d="M9 6.2h11M9 12h11M9 17.8h11" /><circle cx="4.6" cy="6.2" r="1.3" fill="currentColor" stroke="none" /><circle cx="4.6" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="4.6" cy="17.8" r="1.3" fill="currentColor" stroke="none" /></>,
  phone: <><rect x="7" y="2.6" width="10" height="18.8" rx="2.6" /><path d="M10.8 18.4h2.4" /></>,
  chat: <><path d="M4 6.6A2.6 2.6 0 0 1 6.6 4h10.8A2.6 2.6 0 0 1 20 6.6v6.8a2.6 2.6 0 0 1-2.6 2.6H9.4L4 20V6.6Z" /></>,
  shield: <><path d="M12 3 5 6.2V12c0 4.2 3 7.2 7 9 4-1.8 7-4.8 7-9V6.2L12 3Z" /><path d="m9.2 12.1 2 2 3.6-3.8" /></>,
  globe: <><circle cx="12" cy="12" r="8.6" /><path d="M3.4 12h17.2" /><path d="M12 3.4c2.5 2.5 3.6 5.4 3.6 8.6S14.5 18.1 12 20.6C9.5 18.1 8.4 15.2 8.4 12S9.5 5.9 12 3.4Z" /></>,
  rocket: <><path d="M14.2 4.2c3 1 5.6 3.8 5.6 8.6l-3.6 2.8-5.4-5.4 3.4-6Z" /><path d="M9.6 11.2 5.6 15l3.4 3.4 3.8-4" /><path d="M6.2 18.2c-1 1-1.2 3.2-1.2 3.2s2.2-.2 3.2-1.2" /></>,
  grad: <><path d="M3 9.6 12 5l9 4.6-9 4.6L3 9.6Z" /><path d="M7.2 11.6V17c0 1.4 2.2 2.6 4.8 2.6s4.8-1.2 4.8-2.6v-5.4" /></>,
  fire: <><path d="M12 3.4c2.6 2.9 4.4 5.4 4.4 8.2a4.4 4.4 0 1 1-8.8 0c0-1.3.5-2.5 1.4-3.6.2 1.1.8 1.9 1.7 2.3-.4-2.4.4-4.6 1.3-6.9Z" /></>,
  quote: <><path d="M4.5 5.5h5.5v5.2H6.6c0 2.2 1 3.4 3 4.3" /><path d="M14 5.5h5.5v5.2h-3.4c0 2.2 1 3.4 3 4.3" /></>,
  bulb: <><path d="M9.4 18.2h5.2" /><path d="M10.4 21h3.2" /><path d="M12 3a5.9 5.9 0 0 0-3.5 10.7c.6.5.9 1.2.9 2h5.2c0-.8.3-1.5.9-2A5.9 5.9 0 0 0 12 3Z" /></>,
  check: <><path d="m5.2 12.4 4.6 4.6L18.8 8" /></>,
  chevronLeft: <><path d="m14.4 6.2-5.8 5.8 5.8 5.8" /></>,
  chevronRight: <><path d="m9.6 6.2 5.8 5.8-5.8 5.8" /></>,
  chevronDown: <><path d="m6.2 9.6 5.8 5.8 5.8-5.8" /></>,
  play: <><path d="M8.4 5.4 18.4 12 8.4 18.6V5.4Z" /></>,
  pause: <><rect x="7" y="5" width="3.6" height="14" rx="1.3" /><rect x="13.4" y="5" width="3.6" height="14" rx="1.3" /></>,
  sparkle: <><path d="M12 3.4 13.8 9l5.6 1.8-5.6 1.8L12 18.4l-1.8-5.8L4.6 10.8 10.2 9 12 3.4Z" /><path d="M18.6 15.6l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2Z" /></>,
  trash: <><path d="M5 7.2h14" /><path d="M9.4 7.2V5.2h5.2v2" /><path d="M6.8 7.2 8 20h8l1.2-12.8" /></>,
  close: <><path d="m6.4 6.4 11.2 11.2M17.6 6.4 6.4 17.6" /></>,
  sliders: <><path d="M4 7.4h8.6M18 7.4h2M4 16.6h3.4M12.6 16.6H20" /><circle cx="15.2" cy="7.4" r="2.2" /><circle cx="10" cy="16.6" r="2.2" /></>,
  clock: <><circle cx="12" cy="12" r="8.6" /><path d="M12 7v5.4l3.4 2" /></>,
  info: <><circle cx="12" cy="12" r="8.6" /><path d="M12 11v5.6" /><circle cx="12" cy="7.9" r=".95" fill="currentColor" stroke="none" /></>,
  folder: <><path d="M3.4 6.8A1.9 1.9 0 0 1 5.3 4.9h3.8l2 2.4h7.6a1.9 1.9 0 0 1 1.9 1.9v7.9a1.9 1.9 0 0 1-1.9 1.9H5.3a1.9 1.9 0 0 1-1.9-1.9V6.8Z" /></>,
  scissors: <><circle cx="6.4" cy="6.4" r="2.3" /><circle cx="6.4" cy="17.6" r="2.3" /><path d="M8.4 7.9 19 17.6M8.4 16.1 19 6.4" /></>,
  music: <><path d="M9 17.4V6l10-2v11.4" /><circle cx="6.6" cy="17.8" r="2.4" /><circle cx="16.6" cy="15.8" r="2.4" /></>,
  shuffle: <><path d="M4 7h3.4l8 10H19" /><path d="m16.6 14 2.6 3-2.6 3" /><path d="M4 17h3.4l2.2-2.8" /><path d="m16.6 4 2.6 3-2.6 3" /></>,
  bell: <><path d="M8.4 17V11a3.6 3.6 0 0 1 7.2 0v6" /><path d="M5.2 17h13.6" /><path d="M10.4 20h3.2" /></>,
  bellOff: <><path d="M8.4 17V11a3.6 3.6 0 0 1 5.4-3.1" /><path d="M5.2 17h13.6" /><path d="M10.4 20h3.2" /><path d="m4 4 16 16" /></>,
  search: <><circle cx="11" cy="11" r="6.6" /><path d="m15.8 15.8 4.4 4.4" /></>,
  folder: <><path d="M3.4 6.6A1.8 1.8 0 0 1 5.2 4.8h4l1.8 2.4h7.8a1.8 1.8 0 0 1 1.8 1.8v9.2a1.8 1.8 0 0 1-1.8 1.8H5.2a1.8 1.8 0 0 1-1.8-1.8V6.6Z" /></>,
  info: <><circle cx="12" cy="12" r="8.6" /><path d="M12 11v5.4" /><circle cx="12" cy="7.8" r=".95" fill="currentColor" stroke="none" /></>,
  prev: <><path d="M18 5.6 8.6 12 18 18.4V5.6Z" /><path d="M5.6 5.6v12.8" /></>,
  next: <><path d="M6 5.6 15.4 12 6 18.4V5.6Z" /><path d="M18.4 5.6v12.8" /></>,
  clipboard: <><rect x="6" y="4.6" width="12" height="16" rx="2.2" /><path d="M9.4 4.6V3.3h5.2v1.3" /><path d="M9 10h6M9 14h4" /></>,
  file: <><path d="M6.6 3.4h6.9L18 8v12.6H6.6V3.4Z" /><path d="M13.2 3.4V8h4.8" /><path d="M9.2 12.6h5M9.2 16h3.4" /></>,
  image: <><rect x="3.6" y="5" width="16.8" height="14" rx="2.4" /><circle cx="8.5" cy="9.7" r="1.5" /><path d="m4.8 17 4.6-4.4 3.3 3.1 2.8-2.5 3.9 3.8" /></>
};

function Icon({ name, size, className, style }) {
  const p = ICON_PATHS[name];
  if (!p) return null;
  const s = size ? { width: size, height: size } : null;
  return (
    <svg viewBox="0 0 24 24" className={'ic' + (className ? ' ' + className : '')}
      style={s ? { ...(style || {}), ...s } : style}
      fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {p}
    </svg>
  );
}

const LearnIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
    <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
  </svg>
);

const WrongIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
  </svg>
);

const LibraryIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="8" y1="6" x2="21" y2="6" />
    <line x1="8" y1="12" x2="21" y2="12" />
    <line x1="8" y1="18" x2="21" y2="18" />
    <line x1="3" y1="6" x2="3.01" y2="6" />
    <line x1="3" y1="12" x2="3.01" y2="12" />
    <line x1="3" y1="18" x2="3.01" y2="18" />
  </svg>
);

const ExtendIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="7" height="7" />
    <rect x="14" y="3" width="7" height="7" />
    <rect x="14" y="14" width="7" height="7" />
    <rect x="3" y="14" width="7" height="7" />
  </svg>
);

const ImportIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

const MeIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
    <circle cx="12" cy="7" r="4" />
  </svg>
);

const ListenIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
    <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
  </svg>
);

const TABS = [
  { id: 'learn', label: '背诵', icon: LearnIcon },
  { id: 'listen', label: '听读', icon: ListenIcon },
  { id: 'library', label: '词库', icon: LibraryIcon },
  { id: 'wrong', label: '错词本', icon: WrongIcon },
  { id: 'extend', label: '扩展', icon: ExtendIcon },
  { id: 'import', label: '导入', icon: ImportIcon },
  { id: 'me', label: '我的', icon: MeIcon },
];

// v2.69.0 轮盘取值网格（模块级常量，避免每次渲染重建导致滚轮跳动）
const WHEEL_RATE = (function () { const a = []; for (let v = 0.5; v <= 2.001; v += 0.05) a.push(Math.round(v * 100) / 100); return a; })();
const WHEEL_EN_REPEAT = [1, 2, 3, 4, 5];
const WHEEL_ZH_REPEAT = [0, 1, 2, 3];
const WHEEL_WORD_GAP = (function () { const a = []; for (let v = 0; v <= 10.001; v += 0.5) a.push(Math.round(v * 10) / 10); return a; })();
const WHEEL_INNER_GAP = (function () { const a = []; for (let v = 0; v <= 3.001; v += 0.1) a.push(Math.round(v * 10) / 10); return a; })();
const WHEEL_SPEAK_RATE = (function () { const a = []; for (let v = 0.5; v <= 1.501; v += 0.02) a.push(Math.round(v * 100) / 100); return a; })();

/* ============================
   v2.70.0 轮盘选择器（WheelPicker）—— 横向版
   左右滑动 + 自动吸附，用于听读参数等连续数值的自定义调节。
   纯 React + touch 实现，无第三方依赖，旧 WebView 兼容。
   ============================ */
function WheelPicker(props) {
  const ITEM_W = 64;
  const values = props.values || [];
  const value = props.value;
  const onChange = props.onChange || function () {};
  const fmt = props.format || function (v) { return String(v); };
  const idx = Math.max(0, values.indexOf(value));
  const [off, setOff] = React.useState(idx * ITEM_W);
  const [dragging, setDragging] = React.useState(false);
  const drag = React.useRef(null);
  // 容器实测宽度 → 选中项应停留的水平中心
  const boxRef = React.useRef(null);
  const [bw, setBw] = React.useState(0);
  React.useEffect(function () {
    try { setBw(boxRef.current ? boxRef.current.offsetWidth : 0); } catch (_) { setBw(0); }
    function onRz() { try { setBw(boxRef.current ? boxRef.current.offsetWidth : 0); } catch (_) {} }
    window.addEventListener('resize', onRz);
    return function () { window.removeEventListener('resize', onRz); };
  }, []);
  const center = bw > 0 ? (bw - ITEM_W) / 2 : 0;

  // 外部值变化（如重置）时同步滚轮位置
  React.useEffect(function () {
    const i = values.indexOf(value);
    if (i >= 0) setOff(i * ITEM_W);
  }, [value, values]);

  function snapTo(px) {
    const max = (values.length - 1) * ITEM_W;
    let t = Math.round(px / ITEM_W) * ITEM_W;
    t = Math.max(0, Math.min(max, t));
    setOff(t);
    const ni = Math.round(t / ITEM_W);
    const nv = values[ni];
    if (nv !== undefined && nv !== value) onChange(nv);
  }

  function onStart(x) {
    drag.current = { x0: x, off0: off, moved: false };
    setDragging(true);
  }
  function onMove(x) {
    if (!drag.current) return;
    const d = drag.current;
    if (Math.abs(x - d.x0) > 4) d.moved = true;
    const min = -ITEM_W, max = (values.length - 1) * ITEM_W + ITEM_W;
    setOff(Math.max(min, Math.min(max, d.off0 + (d.x0 - x))));
  }
  function onEnd() {
    if (!drag.current) return;
    const cur = drag.current;
    drag.current = null;
    setDragging(false);
    if (cur.moved) snapTo(off);
  }

  return (
    <div
      ref={boxRef}
      className={'wheelPicker' + (props.compact ? ' compact' : '')}
      style={{ width: (typeof props.width === 'number') ? (props.width + 'px') : (props.width || '100%'), visibility: bw > 0 ? 'visible' : 'hidden' }}
      onTouchStart={function (e) { onStart(e.touches[0].clientX); }}
      onTouchMove={function (e) { e.preventDefault(); onMove(e.touches[0].clientX); }}
      onTouchEnd={onEnd}
      onTouchCancel={onEnd}
      onMouseDown={function (e) { onStart(e.clientX); }}
      onMouseMove={function (e) { if (drag.current) onMove(e.clientX); }}
      onMouseUp={onEnd}
      onMouseLeave={onEnd}
    >
      <div className="wheelHighlight" />
      <div
        className="wheelStrip"
        style={{
          transform: 'translateX(' + (center - off) + 'px)',
          transition: dragging ? 'none' : 'transform 0.22s ease-out',
        }}
      >
        {values.map(function (v, i) {
          const dist = Math.abs(off / ITEM_W - i);
          const op = Math.max(0.18, 1 - dist * 0.34);
          const sc = Math.max(0.82, 1 - dist * 0.07);
          return (
            <div
              key={String(v)}
              className={'wheelItem' + (v === value ? ' on' : '')}
              style={{ width: ITEM_W, opacity: op, transform: 'scale(' + sc + ')' }}
              onClick={function () { if (!drag.current || !drag.current.moved) { setOff(i * ITEM_W); if (v !== value) onChange(v); } }}
            >
              {fmt(v)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// v2.70.0 应用内下拉选择器：替代系统 <select> 弹窗（系统弹窗在部分机型上字体巨大、
// 图标遮挡，无法定制样式）。点击展开应用内浮层列表，点遮罩收起，旧 WebView 兼容。
function InlineSelect(props) {
  const [open, setOpen] = React.useState(false);
  const options = props.options || [];
  const value = props.value;
  const onChange = props.onChange || function () {};
  let cur = null;
  for (let i = 0; i < options.length; i++) { if (options[i].value === value) { cur = options[i]; break; } }
  return (
    <span className={'inlineSelect' + (props.block ? ' block' : '')} style={props.style}>
      <button type="button" className="inlineSelectBtn" onClick={function () { setOpen(!open); }}>
        <span className="inlineSelectVal">{cur ? cur.label : (props.placeholder || '请选择')}</span>
        <span className="inlineSelectCaret"><Icon name="chevronDown" className={open ? 'caretUp' : ''} /></span>
      </button>
      {open && (
        <React.Fragment>
          {/* v2.77.0 修复「点空白处关不掉」：
              下拉被包在 <label> 里，点遮罩后 label 的默认行为会把这次点击再转发给
              内部按钮，等于又触发一次 toggle —— 看起来就是关不上。
              必须在遮罩这一层 preventDefault，掐掉 label 的转发。 */}
          <div className="inlineSelectMask" onClick={function (e) {
            if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }
            setOpen(false);
          }} />
          <div className="inlineSelectMenu" role="listbox">
            {options.map(function (o) {
              return (
                <button
                  type="button"
                  key={String(o.value)}
                  className={'inlineSelectItem' + (o.value === value ? ' on' : '')}
                  onClick={function (e) {
                    // 同上：选项按钮也在 <label> 内，不掐掉 label 的转发会被再次 toggle 回来
                    if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }
                    setOpen(false);
                    if (o.value !== value) onChange(o.value);
                  }}
                >
                  <span className="inlineSelectLabel">{o.label}</span>
                  <span className="inlineSelectTick"><span className={'pickDot' + (o.value === value ? ' on' : '')} /></span>
                </button>
              );
            })}
          </div>
        </React.Fragment>
      )}
    </span>
  );
}

// v2.87.0：按钮开关行 —— 替代「只有开/关两种状态」的 InlineSelect 下拉。
// 左文案（标签 + 可选说明）、右按钮开关，整行点按即可切换，更紧凑直观。
function ToggleSwitch(props) {
  const on = !!props.value;
  return (
    <div className={'toggleRow' + (props.indent ? ' indent' : '')}>
      <div className="toggleRowText">
        <div className="toggleRowLabel">{props.label}</div>
        {props.desc ? <div className="toggleRowDesc">{props.desc}</div> : null}
      </div>
      <button
        type="button"
        className={'ovSwitch' + (on ? ' on' : '')}
        role="switch"
        aria-checked={on}
        aria-label={props.label}
        onClick={function () { props.onChange(!on); }}
      />
    </div>
  );
}

// v2.77.0 释义分段显示：多义项之间拉出可见间距
// 旧实现把「放弃，抛弃；放任，无拘束」整串直接铺开，两个义项首尾相接、
// 视觉上连成一句，读起来像漏了标点。这里按 '；' 拆成独立片段，
// 片段之间用 10px 间距，换行时也能自然断开。
function Meanings(props) {
  var text = String(props.text || '');
  /* v3.7.4：长释义显示处（听读/复习/详情）也带词性徽标，词性同源 cnPos。 */
  var leadPos = '';
  if (props.term) leadPos = cnPos(props.term, props.pos, props.full || props.text, props.scope);
  var posNode = leadPos ? <span className="cnPosInline" style={{ color: posColor(leadPos) }}>{leadPos} </span> : null;
  if (text.indexOf('；') < 0) return <span className={props.className || ''}>{posNode}{text}</span>;
  var parts = text.split('；').filter(function (s) { return String(s).trim(); });
  return (
    <span className={'mnList' + (props.className ? ' ' + props.className : '')}>
      {posNode}
      {parts.map(function (p, i) {
        return (
          <span className="mnItem" key={i}>
            {String(p).trim()}{i < parts.length - 1 ? '；' : ''}
          </span>
        );
      })}
    </span>
  );
}

/* v3.7.4：中文短释义统一显示组件——词性徽标 + 中文。
   用于词库列表、错词本、搜索结果、复习分组等所有"中文释义"位置。 */
function CnText(props) {
  var item = props.item || {};
  var cn = props.text || getShortMeaning(item.meaning || item.meaningFull || '');
  var pos = props.pos || cnPos(item.term || props.term, item.pos, item.meaningFull || item.meaning, props.scope);
  return (
    <span className={'cnText' + (props.className ? ' ' + props.className : '')}>
      {pos ? <span className="cnPosInline" style={{ color: posColor(pos) }}>{pos} </span> : null}
      <span>{cn}</span>
    </span>
  );
}

/* v3.1.0 义项考频标注：逐义项显示高考考查类别徽标 + 词级真题次数。
   口径诚实：类别来自核心释义/熟词生义两份真实高考数据；无逐义项考次数据故不编造次数，
   词级真题次数单独以真实数字展示。 */
function MeaningFreqList(props) {
  var term = props.term || '';
  var text = props.text || '';
  var senses = splitSenses(text);
  if (!senses.length) return <span className={props.className || ''}>{text}</span>;
  // v3.6.0：简介化——义项只保留「高频核心义 / 熟词生义 / 一般义项」标签，
  // 不再展示考频的具体次数、真题出处（年份·卷别·题号·原句）与数据来源说明。
  var label = { core: '高频核心义', familiar: '熟词生义', normal: '一般义项' };
  return (
    <span className={'mfList' + (props.className ? ' ' + props.className : '')}>
      {senses.map(function (sense, i) {
        var cls = senseClass(term, sense);
        /* v3.7.4：每条中文义项带自己的词性——先从完整释义按该义项文本定位词性，
           取不到再用同源 cnPos 兜底，确保"该中文是什么词性"在详情页逐条可见。 */
        var sPos = posOfSense(text, sense) || cnPos(term, props.pos, text, props.scope);
        return (
          <span className={'mfItem mf-' + cls} key={i}>
            <span className="mfTop">
              {sPos ? <span className="cnPosInline" style={{ color: posColor(sPos) }}>{sPos} </span> : null}
              <span className="mfText">{sense}</span>
              <span className={'mfTag mfTag-' + cls}>{label[cls]}</span>
            </span>
          </span>
        );
      })}
    </span>
  );
}
// v2.69.0 全局错误边界：任何渲染异常不再白屏，给出错误摘要与一键重载
class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { err: null };
  }
  static getDerivedStateFromError(e) {
    try { window.__lastFatalError = (e && (e.message || String(e))) || 'unknown'; } catch (_) {}
    return { err: e };
  }
  render() {
    if (this.state.err) {
      const msg = (this.state.err && (this.state.err.message || String(this.state.err))) || '未知错误';
      return (
        <div style={{ padding: '48px 24px', textAlign: 'center', fontFamily: 'sans-serif' }}>
          <div style={{ fontSize: 40, marginBottom: 12 }}><Icon name="warn" size={40} /></div>
          <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>界面出现异常</h2>
          <p style={{ fontSize: 13, color: '#6b7280', wordBreak: 'break-all', margin: '0 0 20px' }}>{msg}</p>
          <button className="primary" style={{ padding: '10px 32px' }} onClick={function () { try { localStorage.setItem('gaokao_last_error', msg); } catch (_) {} location.reload(); }}>重载应用</button>
          <div style={{ marginTop: 14 }}>
            <button style={{ padding: '8px 20px', fontSize: 13 }} onClick={function () {
              try {
                localStorage.removeItem(LISTEN_CFG_KEY);
                localStorage.removeItem('gaokao_settings');
                localStorage.setItem('gaokao_last_error', 'cleared: ' + msg);
              } catch (_) {}
              location.reload();
            }}>重置听读与设置后重载</button>
            {' '}
            <button style={{ padding: '8px 20px', fontSize: 13 }} onClick={function () {
              try {
                localStorage.setItem('gaokao_boot_guard_v1', JSON.stringify(
                  { pending: 0, crashes: 0, forced: 1, ts: Date.now(), lastError: msg }));
              } catch (_) {}
              location.reload();
            }}>安全模式重启（跳过后台加载）</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function App() {
  const [books, setBooks] = useState(loadBooks);
  /* v2.79.0：内置词库数据是分片异步到达的（首屏不下载词库）。
     到一片就做两件事：
       ① setBooks(prev => prev.slice()) 顶一下数组引用 —— 让 learnItems / 词库计数
          这些依赖 books 的 useMemo 重算；
       ② bookDataVersion +1 —— 给"只依赖 progress"的 useEffect（已掌握词库重建）
          一个额外的重算理由，否则老用户带着进度进来会看到空的已掌握词库。 */
  const [bookDataVersion, setBookDataVersion] = useState(0);
  // v2.83.0：高考考频数据独立分片，挂载后异步加载；到货后触发一次重渲染让徽标与排序生效
  const [examFreqReady, setExamFreqReady] = useState(false);
  useEffect(() => {
    let alive = true;
    // v3.6.3：加载考点/搭配/to do-doing 数据，构建搜索索引并让详情页考点可用（幂等）
    loadEnrichment();
    import('./data/familiar-map').then(function (fm) { FAMILIAR_MAP = fm.FAMILIAR_MAP || {}; }).catch(function () {});
    import('./data/sense-freq').then(function (sf) {
      SENSE_FREQ = sf.SENSE_FREQ || {};
      SENSE_FREQ_META = sf.SENSE_FREQ_META || null;
    }).catch(function () {});
    import('./data/builtin-changelog').then(function (cm) {
      BUILTIN_CHANGELOG = cm.BUILTIN_CHANGELOG || [];
      setFullLogData(function (prev) { return (prev && prev.length) ? prev : BUILTIN_CHANGELOG; });
    }).catch(function () {});
    import('./data/exam-freq').then(function (m) {
      if (!alive) return;
      EXAM_FREQ = { map: m.EXAM_FREQ_MAP, recent: m.EXAM_RECENT_MAP, meta: m.EXAM_FREQ_META };
      setExamFreqReady(true);
    }).catch(function () {});
    return function () { alive = false; };
  }, []);
  // v2.84.0：真题文章数据独立分片，挂载后异步加载；到货后触发重渲染
  const [passagesReady, setPassagesReady] = useState(false);
  const [passageIdx, setPassageIdx] = useState(0);
  useEffect(() => {
    let alive = true;
    import('./data/exam-passages').then(function (m) {
      if (!alive) return;
      EXAM_PASSAGES = m.EXAM_PASSAGES || [];
      EXAM_DISTRACTORS = m.EXAM_DISTRACTORS || [];
      EXAM_PASSAGES_META = m.EXAM_PASSAGES_META || null;
      setPassagesReady(true);
    }).catch(function () {});
    return function () { alive = false; };
  }, []);
  useEffect(() => onBookData(() => {
    setBookDataVersion(function (v) { return v + 1; });
    setBooks(prev => prev.slice());
  }), []);
  // 背诵页词库选择（独立）
  const [studyBookIds, setStudyBookIds] = useState(() => {
    try {
      const saved = localStorage.getItem('gaokao_study_books');
      return saved ? saved.split(',') : ['gaokao-3500'];
    }
    catch { return ['gaokao-3500']; }
  });
  // 词库页词库选择（独立）
  const [libraryBookIds, setLibraryBookIds] = useState(() => {
    try {
      const saved = localStorage.getItem('gaokao_library_books');
      return saved ? saved.split(',') : ['gaokao-3500'];
    }
    catch { return ['gaokao-3500']; }
  });
  // v2.62.0：记住上次所在页面，热更新 / 刷新后自动回到原页面，不再"无故跳回首页"
  const [section, setSection] = useState(() => {
    try {
      const v = localStorage.getItem('gaokao_section');
      return (v && TABS.some(t => t.id === v)) ? v : 'learn';
    } catch (e) { return 'learn'; }
  });
  useEffect(() => {
    try { localStorage.setItem('gaokao_section', section); } catch (e) {}
  }, [section]);
  // v3.8.2：底部导航滑动胶囊（按当前标签宽度伸缩）+ 点击反馈
  const [tabPulse, setTabPulse] = useState('');
  const tabPulseTimer = useRef(null);
  const tabbarRef = useRef(null);
  const tabBtnRefs = useRef({});
  const [tabIndicator, setTabIndicator] = useState({ x: 0, w: 0, ready: false });
  useEffect(() => () => { if (tabPulseTimer.current) clearTimeout(tabPulseTimer.current); }, []);
  // 供原生判断"是否正忙"：听读播放中时热更新延后到下次启动，避免播放被打断
  useEffect(() => {
    try { window.__listenBusy = function () { return !!listenPlayingRef.current; }; } catch (e) {}
  }, []);
  // v2.76.0 应用内提示卡片（替代 alert，避免 WebView 的「网址为 file://」原生标题）
  const [tipMsg, setTipMsg] = useState(null);
  useEffect(() => {
    _appTipSink = function (text, title, ms) {
      setTipMsg({ text: text, title: title });
      if (_appTipTimer) { clearTimeout(_appTipTimer); _appTipTimer = null; }
      if (ms > 0) { _appTipTimer = setTimeout(function () { setTipMsg(null); }, ms); }
    };
    return function () { _appTipSink = null; };
  }, []);

  // v4.0.1：启动时检查崩溃日志 —— 上次闪退的原因直接展示给用户（可见、可回传），
  // 同一次崩溃只提示一次（按日志尾部签名去重），不再让闪退原因石沉大海。
  useEffect(() => {
    try {
      if (!(window.NativePlayer && typeof window.NativePlayer.readCrashLog === 'function')) return;
      var log = '';
      try { log = window.NativePlayer.readCrashLog() || ''; } catch (e1) { return; }
      if (!log || log.length < 8) return;
      var sig = '';
      try { sig = String(log.length) + '|' + String(log.slice(-160)); } catch (e2) { return; }
      var seen = '';
      try { seen = localStorage.getItem('bkq_crash_sig') || ''; } catch (e3) {}
      if (seen === sig) return;
      try { localStorage.setItem('bkq_crash_sig', sig); } catch (e4) {}
      var head = '';
      try { head = log.split('\n').slice(0, 3).join(' / ').slice(0, 140); } catch (e5) { head = '详见崩溃日志'; }
      setTimeout(function () {
        try { appTip('上次应用异常：' + head, '崩溃诊断', 9000); } catch (e6) {}
      }, 1200);
    } catch (e) {}
  }, []);

  // v2.95.0：应用内确认 / 输入弹窗（替代原生 confirm/prompt）
  const [inAppDialog, setInAppDialog] = useState(null);
  const [inAppDialogValue, setInAppDialogValue] = useState('');
  useEffect(() => {
    _inAppDialogSink = function (payload) {
      setInAppDialogValue(payload.kind === 'prompt' ? (payload.defaultValue || '') : '');
      setInAppDialog(payload);
    };
    return function () { _inAppDialogSink = null; };
  }, []);

  const [showBookPicker, setShowBookPicker] = useState(false);
  const [showBookPicker2, setShowBookPicker2] = useState(false);

  // ===== 听读模式（音乐播放器式）状态 =====
  const [listenBookIds, setListenBookIds] = useState(() => {
    try { const s = localStorage.getItem(LISTEN_BOOKS_KEY); return s ? s.split(',') : ['gaokao-3500']; }
    catch { return ['gaokao-3500']; }
  });
  // v2.62.0：真实播放进度（系统播放器模式下有准确时长，可拖动）
  const [listenPos, setListenPos] = useState(0);
  const [listenDur, setListenDur] = useState(0);
  // v2.65.0：整库音频合成进度提示（"合成中 x/y"，完成后清空）
  const [listenBuildInfo, setListenBuildInfo] = useState('');
  // v2.74.0：系统播放状态诊断（通知被关 / 实际使用的中文语音引擎）
  const [mediaBlocked, setMediaBlocked] = useState('');
  const [mediaDiag, setMediaDiag] = useState(null);
  const [seekDragging, setSeekDragging] = useState(false);
  const [seekDraft, setSeekDraft] = useState(0);
  const sleepTimerRef = useRef(null);
  const sleepDeadlineRef = useRef(0);
  const sleepTickRef = useRef(null);
  const [sleepTimer, setSleepTimer] = useState(0);
  const [sleepRemainSec, setSleepRemainSec] = useState(0);
  const seekDraftRef = useRef(0);
  const seekDraggingRef = useRef(false);
  const notifAskedRef = useRef(false);
  const refreshMediaDiagRef = useRef(null);
  const [ttsEngine, setTtsEngine] = useState('');
  // v2.75.0 高清中文语音包状态（原生回传 zhpack:xxx）
  const [zhPack, setZhPack] = useState('');
  // v2.77.0 离线语音改为可选：默认关闭，中文走云端；这里保存开关与占用
  const [zhOffline, setZhOffline] = useState(false);
  const [zhBytes, setZhBytes] = useState(0);
  const [zhCount, setZhCount] = useState(0);
  // v2.62.0：MP3 下载面板
  const [mp3Count, setMp3Count] = useState(50);
  const [mp3WithZh, setMp3WithZh] = useState(true);
  /* v2.76.0 MP3 下载自定义参数：起始序号 / 条数 / 语速 / 文件名 / 保存目录
     旧版只给「20/50/100/300/全部」五档，用户无法只导出第 200~260 词，也无法命名与选目录。 */
  const [mp3Start, setMp3Start] = useState(1);
  const [mp3CustomCount, setMp3CustomCount] = useState('');
  const [mp3Rate, setMp3Rate] = useState(null);          // null = 跟随听读语速
  const [mp3Name, setMp3Name] = useState('');
  const [mp3Dir, setMp3Dir] = useState('');              // 自定义保存目录显示名（空 = 默认）
  const [mp3SaveScope, setMp3SaveScope] = useState('both'); // both | en | zh
  const [mp3Busy, setMp3Busy] = useState(false);
  const [mp3State, setMp3State] = useState(null);

  /* v2.77.0 离线语音：默认关闭，中文朗读走云端；只有用户主动开启才下载离线包。
     这样既避免 16MB 语音包常驻，又能在断网时兜底。 */
  const refreshZhOffline = function () {
    try {
      var nv = window.NativeVoice;
      if (!nv) return;
      if (nv.offlineEnabled) { try { setZhOffline(!!nv.offlineEnabled()); } catch (e) {} }
      if (nv.offlineBytes) { try { setZhBytes(Number(nv.offlineBytes()) || 0); } catch (e) {} }
      if (nv.count) { try { setZhCount(Number(nv.count()) || 0); } catch (e) {} }
    } catch (e) {}
  };
  React.useEffect(function () {
    if (section !== 'me') return;
    refreshZhOffline();
  }, [section, zhPack]);

  function toggleZhOffline() {
    try {
      var nv = window.NativeVoice;
      if (!nv || !nv.setOffline) { appTip('离线语音需要安装版才能使用。', '离线语音'); return; }
      var next = !zhOffline;
      nv.setOffline(next);
      setZhOffline(next);
      if (next) {
        var started = nv.requestOffline ? nv.requestOffline() : false;
        setZhPack(started ? 'downloading:1/3' : 'queued');
        if (!started) appTip('已开启。开始播放后会自动下载离线包（约 16MB，仅首次）。', '离线语音');
      } else {
        setZhPack('');
        setZhBytes(0);
        setZhCount(0);
        appTip('已关闭，离线语音已删除，空间已释放。中文改为从云端获取。', '离线语音');
      }
      refreshZhOffline();
    } catch (e) {}
  }

  function downloadZhOffline() {
    try {
      var nv = window.NativeVoice;
      if (!nv) return;
      if (!zhOffline && nv.setOffline) { nv.setOffline(true); setZhOffline(true); }
      var started = nv.requestOffline ? nv.requestOffline() : false;
      setZhPack(started ? 'downloading:1/3' : 'queued');
      appTip(started ? '已开始下载，进度显示在这里。' : '已排队，开始播放时会自动下载。', '离线语音');
      refreshZhOffline();
    } catch (e) {}
  }

  function clearZhOfflineFiles() {
    try {
      var nv = window.NativeVoice;
      if (nv && nv.setOffline) nv.setOffline(false);
      if (nv && nv.clearOffline) nv.clearOffline();
      setZhOffline(false);
      setZhPack('');
      setZhBytes(0);
      setZhCount(0);
      appTip('离线语音已删除，空间已释放。', '离线语音');
      refreshZhOffline();
    } catch (e) {}
  }
  // v2.62.0：词库导出（txt，供百词斩等 App 导入）
  const [showExport, setShowExport] = useState(false);
  const [exportScope, setExportScope] = useState('book');
  // v2.72.0：分隔方式可选空格 / Tab / 逗号 / 分号 / 自定义 / 仅单词
  const [exportSep, setExportSep] = useState('space');
  const [exportSepCustom, setExportSepCustom] = useState(' | ');
  // v2.86.0：导出顺序（默认按考频，与「优先背诵高频词」同一套口径）
  const [exportOrder, setExportOrder] = useState('freq');
  const [exportMsg, setExportMsg] = useState('');
  // all=全部 hide=隐藏已掌握 only=仅已掌握
  const [listenFilter, setListenFilter] = useState(() => {
    try {
      const v = localStorage.getItem(LISTEN_FILTER_KEY);
      return (v === 'all' || v === 'only') ? v : 'hide';
    } catch { return 'hide'; }
  });
  const [listenCfg, setListenCfg] = useState(loadListenCfg);
  const [listenIndex, setListenIndex] = useState(0);
  const [listenPlaying, setListenPlaying] = useState(false);
  // v2.61.0：真正的「暂停」状态（与 listenPlaying 独立，暂停时仍视为一次播放会话）
  const [listenPaused, setListenPaused] = useState(false);
  /* v2.76.0 听读面板改为互斥单值状态：
     旧实现是 4 个独立布尔，点「参数」再点「列表」会两张面板同时展开、列表被挤到参数下面，
     用户看到的是「列表在参数下面」而不是替换。现在同一时刻只允许一个面板展开，
     点另一个按钮自动关闭前一个，再点同一按钮关闭自己（同时作为退出入口）。 */
  const [listenPanel, setListenPanel] = useState(null); // 'cfg' | 'speed' | 'pl' | 'mp3' | 'books' | 'timer' | null
  const listenShowCfg = listenPanel === 'cfg';
  const listenShowSpeed = listenPanel === 'speed';
  const listenShowPL = listenPanel === 'pl';
  const listenShowMp3 = listenPanel === 'mp3';
  const listenShowBooks = listenPanel === 'books';
  const listenShowTimer = listenPanel === 'timer';
  function toggleListenPanel(name) { setListenPanel(function (p) { return p === name ? null : name; }); }
  const listenTokenRef = useRef(0);          // 播放代次：自增即取消旧循环
  const listenCfgRef = useRef(listenCfg);
  const listenQueueRef = useRef([]);         // 当前播放队列快照（播放中不随进度变化跳动）
  const listenIndexRef = useRef(0);
  const listenPlayingRef = useRef(false);
  const listenPlRef = useRef(null);      // v2.66.0：词列表容器
  const listenPlCurRef = useRef(null);   // v2.66.0：列表中的当前词节点（用于居中滚动）
  const listenPausedRef = useRef(false);
  const listenSeedRef = useRef(Date.now());
  // 词性筛选（替代原来的type筛选）
  const [posFilter, setPosFilter] = useState('全部');
  const [typeFilter, setTypeFilter] = useState('全部');
  const [hideMastered, setHideMastered] = useState(() => {
    try { return localStorage.getItem('gaokao_hide_mastered') !== 'false'; }
    catch { return true; }
  });
  // 用户隐藏的词库 ID 列表
  const [hiddenBookIds, setHiddenBookIds] = useState(() => {
    try { return JSON.parse(localStorage.getItem('gaokao_hidden_books') || '[]'); }
    catch { return []; }
  });
  const [practiceMode, setPracticeMode] = useState(() => loadSettings().mode || 'en-to-cn');
  const [detailMode, setDetailMode] = useState('brief');
  const [index, setIndex] = useState(0);
  const [showBack, setShowBack] = useState(false);
  const [selected, setSelected] = useState('');
  const [autoJumping, setAutoJumping] = useState(false);
  const [cloudStatus, setCloudStatus] = useState('');
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateFailure, setUpdateFailure] = useState(null); // v3.9.0：结构化更新失败原因
  // v2.68.0 百词斩同步导出（v2.70.0 并入词库导出面板）：按 500 词/批复制为「英文逗号分隔单词串」
  const [bcBatch, setBcBatch] = useState(0);
  // v2.67.0：本机安装包的真实版本（决定是否真的需要装新 APK）
  const [pkgVer, setPkgVer] = useState(() => ({ code: nativePkgVersionCode(), name: nativePkgVersionName() }));
  const refreshPkgVer = () => setPkgVer({ code: nativePkgVersionCode(), name: nativePkgVersionName() });
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [showBrowserFallback, setShowBrowserFallback] = useState(false);
  // 静默自动更新相关状态
  const [downloadedApkUrl, setDownloadedApkUrl] = useState(null);
  const [showInstallPrompt, setShowInstallPrompt] = useState(false);
  const [apkDownloadProgress, setApkDownloadProgress] = useState(0);
  const [inAppDownloading, setInAppDownloading] = useState(false);
  const [inAppDownloadError, setInAppDownloadError] = useState('');
  const [updateChangelog, setUpdateChangelog] = useState('');
  const [updateVersion, setUpdateVersion] = useState('');
  const [showAnnouncementModal, setShowAnnouncementModal] = useState(false);
  const [showFullLog, setShowFullLog] = useState(false);
  const [fullLogData, setFullLogData] = useState([]);
  const [announcementData, setAnnouncementData] = useState(null);
  const [dismissedVersion, setDismissedVersion] = useState(() => {
    try { return localStorage.getItem('gaokao_dismissed_version') || ''; }
    catch { return ''; }
  });
  const updateCheckDone = useRef(false);
  /* v2.91.0 初中可选扩展词库：本机记住是否下载，默认不加载、不占启动 */
  const [juniorDownloaded, setJuniorDownloaded] = useState(function () {
    try { return localStorage.getItem(JUNIOR_STORAGE_KEY) === '1'; } catch (e) { return false; }
  });
  const [juniorBusy, setJuniorBusy] = useState(false);
  // 网页版「新版本就绪」标记（只提示，绝不自动刷新）
  const [webUpdateReady, setWebUpdateReady] = useState(function () {
    try { return localStorage.getItem('gaokao_web_update_ready') || ''; } catch (e) { return ''; }
  });

  function installJuniorBooks() {
    if (juniorBusy) return;
    setJuniorBusy(true);
    buildJuniorBooks().then(function (jb) {
      try { localStorage.setItem(JUNIOR_STORAGE_KEY, '1'); } catch (e) {}
      setJuniorDownloaded(true);
      setBooks(function (prev) {
        return prev.filter(function (b) { return JUNIOR_BOOK_IDS.indexOf(b.id) < 0; }).concat(jb);
      });
      appTip('初中扩展词库已下载：' + jb.map(function (b) { return b.name; }).join('、')
        + '。现在可在词库选择 / 背诵 / 听读 / 导出中选用。', '下载完成');
      setJuniorBusy(false);
    }).catch(function (e) {
      appTip('下载失败：' + (e && e.message ? e.message : '词库数据加载失败') + '，请稍后重试。', '下载失败');
      setJuniorBusy(false);
    });
  }

  function removeJuniorBooks() {
    try { localStorage.removeItem(JUNIOR_STORAGE_KEY); } catch (e) {}
    setJuniorDownloaded(false);
    setBooks(function (prev) { return prev.filter(function (b) { return JUNIOR_BOOK_IDS.indexOf(b.id) < 0; }); });
    setStudyBookIds(function (prev) {
      const n = prev.filter(function (id) { return JUNIOR_BOOK_IDS.indexOf(id) < 0; });
      const r = n.length ? n : ['gaokao-3500'];
      try { localStorage.setItem('gaokao_study_books', r.join(',')); } catch (e) {}
      return r;
    });
    setLibraryBookIds(function (prev) {
      const n = prev.filter(function (id) { return JUNIOR_BOOK_IDS.indexOf(id) < 0; });
      const r = n.length ? n : ['gaokao-3500'];
      try { localStorage.setItem('gaokao_library_books', r.join(',')); } catch (e) {}
      return r;
    });
    appTip('已移除初中扩展词库，可随时在「我的」页重新下载。', '已移除');
  }

  // v2.92.0：已下载过也不在启动期全量重建。安全模式直接跳过；正常模式等首屏稳定后
  // 放进浏览器空闲期，且 buildJuniorBooks 内部两本词库分两帧构造，避免同一帧内
  // 生成 2308 个完整词条把主线程打满（这正是 v2.90 低端机 ANR/OOM 的形态）。
  useEffect(function () {
    if (!juniorDownloaded || window.__safeMode) return;
    var cancelled = false;
    var timer = setTimeout(function () {
      var run = function () {
        buildJuniorBooks().then(function (jb) {
          if (cancelled) return;
          setBooks(function (prev) {
            if (prev.some(function (b) { return b.id === 'junior-core'; })) return prev;
            return prev.concat(jb);
          });
        }).catch(function (e) { console.error('[junior] 启动恢复失败', e); });
      };
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(run, { timeout: 8000 });
      } else {
        setTimeout(run, 1200);
      }
    }, 3500);
    return function () { cancelled = true; clearTimeout(timer); };
  }, []);

  /* ===== v3.4.0 可选词库（3500/总汇/688/985 之外的内置词库）按需下载 ===== */
  const [downloadedOptionalIds, setDownloadedOptionalIds] = useState(getDownloadedOptionalIds);
  const [optionalBusyId, setOptionalBusyId] = useState('');

  function downloadOptionalBook(id) {
    if (optionalBusyId) return;
    setOptionalBusyId(id);
    ensureBookData(id).then(function (book) {
      if (!book) { appTip('下载失败：词库数据加载出错，请稍后重试', '下载失败'); setOptionalBusyId(''); return; }
      var ids = getDownloadedOptionalIds();
      if (ids.indexOf(id) < 0) ids.push(id);
      setDownloadedOptionalIds(ids);
      setDownloadedOptionalIdsRaw(ids);
      applyNameOverride(book);
      setBooks(function (prev) { return prev.some(function (b) { return b.id === id; }) ? prev : prev.concat(book); });
      appTip('已下载「' + book.name + '」，现在可在词库选择 / 背诵 / 听读 / 导出中选用。', '下载完成');
      setOptionalBusyId('');
    }).catch(function () {
      appTip('下载失败：词库数据加载出错，请稍后重试', '下载失败');
      setOptionalBusyId('');
    });
  }
  function setDownloadedOptionalIdsRaw(ids) { try { localStorage.setItem(OPTIONAL_EXTRA_STORAGE_KEY, JSON.stringify(ids)); } catch (e) {} }

  function removeOptionalBook(id) {
    var ids = getDownloadedOptionalIds().filter(function (x) { return x !== id; });
    setDownloadedOptionalIds(ids);
    setDownloadedOptionalIdsRaw(ids);
    setBooks(function (prev) { return prev.filter(function (b) { return b.id !== id; }); });
    var fallback = function (prev) {
      var n = prev.filter(function (x) { return x !== id; });
      return n.length ? n : ['gaokao-3500'];
    };
    setStudyBookIds(function (prev) { var r = fallback(prev); try { localStorage.setItem('gaokao_study_books', r.join(',')); } catch (e) {} return r; });
    setLibraryBookIds(function (prev) { var r = fallback(prev); try { localStorage.setItem('gaokao_library_books', r.join(',')); } catch (e) {} return r; });
    appTip('已移除「' + (_bookById[id] ? _bookById[id].name : id) + '」，可随时在「我的」页重新下载。', '已移除');
  }

  // 已下载词库在启动后空闲期恢复（复用已加载数据，不重复构造）
  useEffect(function () {
    var ids = getDownloadedOptionalIds();
    if (!ids.length || window.__safeMode) return;
    var cancelled = false;
    var timer = setTimeout(function () {
      var run = function () {
        ids.forEach(function (id) {
          ensureBookData(id).then(function (book) {
            if (cancelled || !book) return;
            applyNameOverride(book);
            setBooks(function (prev) { return prev.some(function (b) { return b.id === id; }) ? prev : prev.concat(book); });
          }).catch(function () {});
        });
      };
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 8000 });
      else setTimeout(run, 1200);
    }, 3800);
    return function () { cancelled = true; clearTimeout(timer); };
  }, []);

  // v2.73.0：更新动作互斥锁（原生侧另有原子锁，这里先挡一层，避免连点并发下载写坏临时文件）
  const apkUpdateLockRef = useRef(false);
  const shuffleSeedRef = useRef(Date.now()); // 洗牌种子：仅词库变化时更新，进度变化时保持稳定
  const extendScrollRef = useRef(0); // 拓展页滚动位置记忆
  const prevSectionRef = useRef('learn'); // 记录上一个页面，用于滚动位置恢复
  const [search, setSearch] = useState('');
  // v2.70.0 搜索防抖：输入即时回显，检索按防抖值计算，避免每敲一键全树重渲染导致卡顿
  const [searchDebounced, setSearchDebounced] = useState('');
  React.useEffect(function () {
    const t = setTimeout(function () { setSearchDebounced(search); }, 250);
    return function () { clearTimeout(t); };
  }, [search]);
  const [libraryLimit, setLibraryLimit] = useState(60); // 词库页懒加载条数
  const [importText, setImportText] = useState('');
  const [importStatus, setImportStatus] = useState('');
  // v3.3.0 按考频汇编新词库：可选具体词库 + 用户自定义命名
  const [freqThreshold, setFreqThreshold] = useState('100');
  const [freqScope, setFreqScope] = useState('all'); // all | study | custom 全部/背诵/自选具体词库
  const [freqSelectedIds, setFreqSelectedIds] = useState([]); // 自选词库 id 列表
  const [freqBookName, setFreqBookName] = useState('');        // 用户自定义新词库名
  const [freqTrim, setFreqTrim] = useState(true);     // 汇编时是否剔除高考不考义项
  const [freqCompileMsg, setFreqCompileMsg] = useState('');
  const [lastFile, setLastFile] = useState(null);
  const [importTargetBookId, setImportTargetBookId] = useState(null); // 导入目标词库
  /* v3.6.1 三步导入：①给出数据 ②内置算法解析预览（缺中文按内置词库补全）③确认命名创建 */
  const [importStep, setImportStep] = useState('input'); // input | preview | confirm
  const [importParsed, setImportParsed] = useState([]);   // 解析预览结果
  const [importFilled, setImportFilled] = useState(0);    // 由内置词库补全中文的条数
  const [importName, setImportName] = useState('');       // 用户命名的新词库名
  const [progress, setProgress] = useState(loadProgress);
  // progress 的 ref，用于在事件处理函数中同步访问最新值
  const progressRef = useRef(progress);
  useEffect(() => { progressRef.current = progress; }, [progress]);
  const [settings, setSettings] = useState(loadSettings);
  const [studyLog, setStudyLog] = useState(loadStudyLog);
  const [studyWordsLog, setStudyWordsLog] = useState(loadStudyWordsLog);
  const [wrongWords, setWrongWords] = useState(loadWrongWords);
  // 扩展页面的子tab
  const [extendTab, setExtendTab] = useState('affix');
  // 温习功能
  const [showReview, setShowReview] = useState(false);
  // v2.93.0：「设置」改为独立的二级界面 —— 点入口整屏切换过去，不再在「我的」页内联展开。
  // 刻意不复用 section：历史上曾用 section='settings' 导致跳转空白页（见更新入口处修复注释），
  // 而 TABS 初始化校验只认 7 个 tab。这里用独立布尔状态，且不做持久化，
  // 保证每次回到「我的」页都是干净的简介，而不是莫名停在设置页。
  const [settingsPageOpen, setSettingsPageOpen] = useState(false);
  // v3.8.2：底部导航胶囊按当前标签字数伸缩；放在 settingsPageOpen 声明之后，避免打包后 TDZ
  useLayoutEffect(() => {
    function measureTabIndicator() {
      const btn = tabBtnRefs.current[section];
      if (!btn || !btn.offsetWidth) return;
      const label = btn.querySelector('.tabLabel');
      const labelW = label ? label.offsetWidth : 20;
      const w = Math.round(Math.max(42, Math.min(btn.offsetWidth - 2, labelW * 1.1 + 24)));
      const x = Math.round(btn.offsetLeft + (btn.offsetWidth - w) / 2);
      setTabIndicator({ x: x, w: w, ready: true });
    }
    measureTabIndicator();
    window.addEventListener('resize', measureTabIndicator);
    return function () { window.removeEventListener('resize', measureTabIndicator); };
  }, [section, settingsPageOpen]);
  const [reviewDate, setReviewDate] = useState(getToday());
  const [reviewMode, setReviewMode] = useState('list'); // 'list' or 'practice'
  const [reviewIndex, setReviewIndex] = useState(0);
  const [reviewShowBack, setReviewShowBack] = useState(false);
  const [reviewSelected, setReviewSelected] = useState('');
  const [affixTab, setAffixTab] = useState('prefix');
  const [showAffixWords, setShowAffixWords] = useState({});
  const [compareTab, setCompareTab] = useState('synonym');
  const [compareIndex, setCompareIndex] = useState(0);
  const [numberDateSubTab, setNumberDateSubTab] = useState('months');
  // v3.6.0：作文素材子tab 与高考短语子tab（按介词 / 按动词分组）
  const [essaySubTab, setEssaySubTab] = useState('festivals');
  const [phraseGroupBy, setPhraseGroupBy] = useState('preposition');
  const [transformTab, setTransformTab] = useState('wordFormation');
  const [scenePage, setScenePage] = useState(0);
  // v3.5.0：情景记忆「显示/隐藏中文」开关（默认显示，本机记忆）
  const [sceneShowCn, setSceneShowCn] = useState(function () {
    try { return localStorage.getItem('scene_show_cn') !== '0'; } catch (e) { return true; }
  });
  // 词库详情
  const [detailItem, setDetailItem] = useState(null);
  // 详情弹窗导航历史栈（点击关联词跳转后，关闭返回上一个而非全部关闭）
  const [detailHistory, setDetailHistory] = useState([]);
  // 打开详情弹窗（如果当前已有详情，则将当前详情压入历史栈）
  function openDetailItem(item) {
    if (detailItem) {
      const prevItem = detailItem;
      setDetailHistory(h => [...h, prevItem]);
    }
    setDetailItem(item);
  }
  // 关闭详情弹窗（如果有历史记录则返回上一个，否则完全关闭）
  function closeDetailItem() {
    if (detailHistory.length > 0) {
      const prev = detailHistory[detailHistory.length - 1];
      setDetailHistory(h => h.slice(0, -1));
      setDetailItem(prev);
    } else {
      setDetailItem(null);
    }
  }
  // 正确率统计
  const [sessionCorrect, setSessionCorrect] = useState(0);
  const [sessionTotal, setSessionTotal] = useState(0);
  // 联网关联词检查状态
  const [familyCheckStatus, setFamilyCheckStatus] = useState('');
  const [familyChecking, setFamilyChecking] = useState(false);
  // v2.95.0：内置检索可中断标志（检索中再次点按钮即取消）
  const familyCheckAbortRef = useRef(false);
  // v2.85.0：免密钥联网补全（关联词 + 考频）状态
  const [netEnrichStatus, setNetEnrichStatus] = useState('');
  const [netEnriching, setNetEnriching] = useState(false);
  const [netCacheCount, setNetCacheCount] = useState(() => netCacheSize());
  // 反馈弹窗（仅APP使用，网页版不渲染）
  const [showFeedback, setShowFeedback] = useState(false);
  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackType, setFeedbackType] = useState('suggest');
  const [feedbackStatus, setFeedbackStatus] = useState('');

  // 自定义头像
  const [avatarUrl, setAvatarUrl] = useState(() => {
    try { return localStorage.getItem('gaokao_avatar') || ''; }
    catch { return ''; }
  });
  // 首次使用日期
  const [firstUseDate] = useState(() => {
    try { return localStorage.getItem('gaokao_first_use') || getToday(); }
    catch { return getToday(); }
  });
  // 确保首次使用日期被记录
  useMemo(() => {
    try { if (!localStorage.getItem('gaokao_first_use')) localStorage.setItem('gaokao_first_use', getToday()); } catch {}
  }, []);

  /* v2.76.0 返回键：原生把返回键交给本函数，返回 'handled' 表示「已处理，别退出」。
     顺序按可视层级从高到低：提示卡 → 弹窗 → 听读面板 → 子页面 → 主页面。
     旧版本没有任何处理，SPA 单页 canGoBack() 恒为 false，于是按一下返回就直接退出应用。 */
  useEffect(() => {
    window.__appBack = function () {
      try {
        if (settingsPageOpen) { setSettingsPageOpen(false); return 'handled'; }
        if (tipMsg) { setTipMsg(null); return 'handled'; }
        if (showFeedback) { setShowFeedback(false); return 'handled'; }
        if (showExport) { setShowExport(false); return 'handled'; }
        if (showInstallPrompt) { setShowInstallPrompt(false); return 'handled'; }
        if (showBrowserFallback) { setShowBrowserFallback(false); return 'handled'; }
        if (showAnnouncementModal) { setShowAnnouncementModal(false); return 'handled'; }
        if (updateInfo) { setUpdateInfo(null); return 'handled'; }
        if (detailItem) { closeDetailItem(); return 'handled'; }
        if (showBookPicker) { setShowBookPicker(false); return 'handled'; }
        if (showBookPicker2) { setShowBookPicker2(false); return 'handled'; }
        if (showReview) { setShowReview(false); return 'handled'; }
        if (listenPanel) { setListenPanel(null); return 'handled'; }
        if (section !== 'learn') { setSection('learn'); return 'handled'; }
      } catch (e) {}
      return '';
    };
    return function () { window.__appBack = null; };
  }, [tipMsg, showFeedback, showExport, showInstallPrompt, showBrowserFallback,
      showAnnouncementModal, updateInfo, detailItem, showBookPicker, showBookPicker2,
      showReview, listenPanel, section, settingsPageOpen]);

  // v2.76.0 自定义保存目录：原生选择完成后回传显示名
  useEffect(() => {
    try {
      if (window.NativeSaver && typeof window.NativeSaver.label === 'function') {
        var lb = String(window.NativeSaver.label() || '');
        if (lb) setMp3Dir(lb);
      }
    } catch (e) {}
    window.__saveDirChanged = function (label) { try { setMp3Dir(String(label || '')); } catch (e) {} };
    return function () { window.__saveDirChanged = null; };
  }, []);

  // 启动时清理过期的温习记录（保留最近90天）
  useEffect(() => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    setStudyWordsLog(prev => {
      const next = {};
      let changed = false;
      Object.entries(prev).forEach(([date, words]) => {
        if (date >= cutoffStr) next[date] = words;
        else changed = true;
      });
      if (changed) saveStudyWordsLog(next);
      return changed ? next : prev;
    });
  }, []);

  // 启动时自动清理已删除词库的引用（如旧的 synonym/antonym 词库）
  useEffect(() => {
    const validIds = books.map(b => b.id);
    const removed = ['gaokao-synonym', 'gaokao-antonym'];
    let needClean = false;
    // 清理背诵页
    const newStudy = studyBookIds.filter(id => validIds.includes(id) || id === 'wrong-words' || !removed.includes(id));
    if (newStudy.length !== studyBookIds.length) { setStudyBookIds(newStudy); try { localStorage.setItem('gaokao_study_books', newStudy.join(',')); } catch {} needClean = true; }
    // 清理词库页
    const newLibrary = libraryBookIds.filter(id => validIds.includes(id) || !removed.includes(id));
    if (newLibrary.length !== libraryBookIds.length) { setLibraryBookIds(newLibrary); try { localStorage.setItem('gaokao_library_books', newLibrary.join(',')); } catch {} needClean = true; }
  }, []); // 仅启动时执行一次

  // APP启动时自动检查更新（仅原生APP且仅首次）
  useEffect(() => {
    // v2.92.0：安全模式不做任何启动期网络请求，先把界面稳住
    if (isNativeApp && !updateCheckDone.current && !window.__safeMode) {
      updateCheckDone.current = true;
      // 延迟2秒检查，避免影响启动性能
      const timer = setTimeout(() => {
        checkCloudUpdate(true); // silent = true
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, []);

  // v2.91.0：网页版不再 document.open/write 整页重写、也不自动 reload。
  // 原实现会在启动 1.5s 后用线上 HTML 覆盖整个文档，销毁 React 根节点、
  // 清空界面状态，表现即「无辜刷新界面 / 白屏 / 像闪退」。现改为只记录
  // 「新版本就绪」标记，由用户在「我的」页主动点刷新，绝不自动改动 DOM。
  useEffect(() => {
    if (!isNativeApp && !isFileProtocol && !updateCheckDone.current) {
      updateCheckDone.current = true;
      const timer = setTimeout(async () => {
        try {
          const resp = await fetch('app-update.json?v=' + Date.now());
          if (!resp.ok) return;
          const data = await resp.json();
          // v3.4.1：版本字符串与数值双判定，任一表明远端更新即提示。
          // 历史只比字符串，遇到「只 bump versionCode、未改 versionName」的发版会漏检。
          const remoteCode = Number(data.versionCode || 0);
          const remoteName = String(data.version || '');
          // v3.9.0：网页版以本地记录「已应用网页版本码」为基线，不使用 APK 版本码。
          // 本页成功加载即写入当前版本码；热更生效后基线抬升，不再反复提示有新版本。
          let appliedCode = 0;
          try { appliedCode = Number(localStorage.getItem(WEB_APPLIED_VERSION_CODE_KEY) || 0) || 0; } catch (e) {}
          try { localStorage.setItem(WEB_APPLIED_VERSION_CODE_KEY, String(APP_VERSION_CODE)); } catch (e) {}
          const webBaselineCode = appliedCode > 0 ? Math.min(appliedCode, APP_VERSION_CODE) : APP_VERSION_CODE;
          const isNewer = isNewerVersion(remoteName, APP_VERSION)
            || (remoteCode > 0 && remoteCode > webBaselineCode);
          if (isNewer) {
            // 始终存版本名字符串，保证下方 isNewerVersion(webUpdateReady, APP_VERSION) 渲染判断口径一致。
            // 若远端恰好只 bump 了 code、versionName 未变，则构造显示名避免「有更新但不显示」。
            const readyName = remoteName && isNewerVersion(remoteName, APP_VERSION)
              ? remoteName
              : APP_VERSION + '.' + remoteCode;
            try { localStorage.setItem('gaokao_web_update_ready', readyName); } catch (e) {}
            setWebUpdateReady(readyName);
            console.log('[Web Update] 发现新版本 ' + (remoteName || remoteCode) + '（仅提示，不自动刷新）');
          } else {
            try { localStorage.removeItem('gaokao_web_update_ready'); } catch (e) {}
            setWebUpdateReady('');
          }
        } catch (e) { /* 静默：网页版拿不到清单也不影响使用 */ }
      }, 1500);
      return () => clearTimeout(timer);
    }
  }, []);

  // 监听原生ApkUpdater插件的下载进度事件
  useEffect(() => {
    if (!isNativeApp) return;
    let pluginRef = null;
    try {
      if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.ApkUpdater) {
        pluginRef = window.Capacitor.Plugins.ApkUpdater;
        pluginRef.addListener('apkDownloadProgress', (data) => {
          if (data.progress !== undefined) {
            setApkDownloadProgress(data.progress);
            if (data.progress >= 100) {
              setInAppDownloading(false);
            }
          }
        });
      }
    } catch (e) {
      console.warn('[ApkUpdater] Event listener setup failed:', e);
    }
    return () => {
      if (pluginRef && pluginRef.removeAllListeners) {
        try { pluginRef.removeAllListeners('apkDownloadProgress'); } catch {}
      }
    };
  }, []);

  // 已掌握词库：根据 progress 动态更新，按 term 去重
  // 注意：仅在 masteredItems 实际变化时才 setBooks，避免标记掌握后触发 books 变化导致 learnItems 重算
  useEffect(() => {
    const seen = new Set();
    const masteredItems = [];
    const addIfNew = (item) => {
      const key = termKey(item.term);
      if (!seen.has(key)) {
        seen.add(key);
        masteredItems.push(item);
      }
    };
    builtInBooks.forEach(b => {
      if (b.id === 'mastered-words') return;
      b.items.forEach(item => {
        if (progress[termKey(item.term)] === 'mastered') addIfNew(item);
      });
    });
    // 同时检查自定义词库中的已掌握单词
    books.forEach(b => {
      if (b.id === 'mastered-words' || builtInBooks.some(bb => bb.id === b.id)) return;
      b.items.forEach(item => {
        if (progress[termKey(item.term)] === 'mastered') addIfNew(item);
      });
    });
    setBooks(prev => {
      const masteredBook = prev.find(b => b.id === 'mastered-words');
      // 比较新旧 items 的 term 集合，仅在变化时更新
      const oldTerms = (masteredBook?.items || []).map(i => termKey(i.term)).sort().join(',');
      const newTerms = masteredItems.map(i => termKey(i.term)).sort().join(',');
      if (oldTerms === newTerms) return prev; // 无变化，不触发重渲染
      return prev.map(b => b.id === 'mastered-words' ? { ...b, items: masteredItems } : b);
    });
  }, [progress, bookDataVersion]);

  // 背诵页词库（始终用 studyBookIds，不受 section 切换影响）
  const learnActiveBook = useMemo(() => {
    if (studyBookIds.includes('wrong-words')) {
      return {
        id: 'wrong-words',
        name: '错词本',
        items: wrongWords,
        editable: false
      };
    }
    const selected = books.filter(b => studyBookIds.includes(b.id) && !hiddenBookIds.includes(b.id));
    if (selected.length === 0) return books[0] || { id: 'empty', name: '空', items: [], editable: false };
    const seen = new Set();
    const uniqueItems = [];
    selected.forEach(b => {
      b.items.forEach(item => {
        const key = termKey(item.term);
        if (!seen.has(key)) {
          seen.add(key);
          uniqueItems.push(item);
        }
      });
    });
    return {
      id: studyBookIds.join(','),
      name: selected.length === 1 ? selected[0].name : `${selected.length}个词库`,
      items: uniqueItems,
      editable: false
    };
  }, [books, studyBookIds, wrongWords, hiddenBookIds]);

  // 仅在切换词库时更新洗牌种子，避免标记掌握后 books 变化导致重新洗牌
  useEffect(() => {
    shuffleSeedRef.current = Date.now();
  }, [studyBookIds]);

  // 词库页词库（始终用 libraryBookIds，不受 section 切换影响）
  const libraryActiveBook = useMemo(() => {
    if (libraryBookIds.includes('wrong-words')) {
      return {
        id: 'wrong-words',
        name: '错词本',
        items: wrongWords,
        editable: false
      };
    }
    const selected = books.filter(b => libraryBookIds.includes(b.id) && !hiddenBookIds.includes(b.id));
    if (selected.length === 0) return books[0] || { id: 'empty', name: '空', items: [], editable: false };
    const seen = new Set();
    const uniqueItems = [];
    selected.forEach(b => {
      b.items.forEach(item => {
        const key = termKey(item.term);
        if (!seen.has(key)) {
          seen.add(key);
          uniqueItems.push(item);
        }
      });
    });
    return {
      id: libraryBookIds.join(','),
      name: selected.length === 1 ? selected[0].name : `${selected.length}个词库`,
      items: uniqueItems,
      editable: false
    };
  }, [books, libraryBookIds, wrongWords, hiddenBookIds]);

  // 当前页面对应的词库（仅用于 UI 显示标题等，不影响背诵页的词汇列表）
  const currentBookIds = section === 'learn' ? studyBookIds : libraryBookIds;
  const activeBook = section === 'learn' ? learnActiveBook : libraryActiveBook;

  /* ===== 听读模式：词库 / 播放队列 / 播放引擎 ===== */
  const listenActiveBook = useMemo(() => {
    if (listenBookIds.includes('wrong-words')) {
      return { id: 'wrong-words', name: '错词本', items: wrongWords, editable: false };
    }
    const selectedBooks = books.filter(b => listenBookIds.includes(b.id) && !hiddenBookIds.includes(b.id));
    if (selectedBooks.length === 0) return { id: 'empty', name: '未选择词库', items: [], editable: false };
    const seen = new Set();
    const uniqueItems = [];
    selectedBooks.forEach(b => {
      b.items.forEach(item => {
        const key = termKey(item.term);
        if (!seen.has(key)) { seen.add(key); uniqueItems.push(item); }
      });
    });
    return {
      id: listenBookIds.join(','),
      name: selectedBooks.length === 1 ? selectedBooks[0].name : `${selectedBooks.length}个词库`,
      items: uniqueItems,
      editable: false
    };
  }, [books, listenBookIds, wrongWords, hiddenBookIds]);

  // 听读队列：受"全部 / 隐藏已掌握 / 仅已掌握"筛选与随机影响
  const listenQueue = useMemo(() => {
    let items = listenActiveBook.items.slice();
    if (listenFilter === 'hide') {
      items = items.filter(item => progress[termKey(item.term)] !== 'mastered');
    } else if (listenFilter === 'only') {
      items = items.filter(item => progress[termKey(item.term)] === 'mastered');
    }
    if (listenCfg.shuffle) items = seededShuffle(items, listenSeedRef.current);
    return items;
  }, [listenActiveBook, listenFilter, progress, listenCfg.shuffle]);

  // 播放中优先使用队列快照，避免进度变化导致列表/索引跳动
  const listenDisplayQueue = listenPlaying && listenQueueRef.current.length ? listenQueueRef.current : listenQueue;
  const listenCurrent = listenDisplayQueue[listenIndex] || null;

  // 听读统计（当前词库维度）
  const listenStats = useMemo(() => {
    const total = (listenActiveBook.items || []).length;
    let mastered = 0;
    listenActiveBook.items.forEach(item => {
      if (progress[termKey(item.term)] === 'mastered') mastered += 1;
    });
    return { total, mastered, remaining: total - mastered };
  }, [listenActiveBook, progress]);

  useEffect(() => { listenCfgRef.current = listenCfg; }, [listenCfg]);
  useEffect(() => { listenPlayingRef.current = listenPlaying; }, [listenPlaying]);
  useEffect(() => { listenSeedRef.current = Date.now(); }, [listenBookIds, listenFilter, listenCfg.shuffle]);
  // 未播放时同步队列快照；播放中保持快照不变
  useEffect(() => {
    if (!listenPlaying) listenQueueRef.current = listenQueue;
  }, [listenQueue, listenPlaying]);
  useEffect(() => {
    if (listenQueue.length && listenIndexRef.current >= listenQueue.length) {
      listenIndexRef.current = 0;
      setListenIndex(0);
    }
  }, [listenQueue.length]);

  // v2.66.0：改动下列参数会影响整库音频的内容，必须重新下发到原生重新生成
  var _REBUILD_KEYS = { enRepeat: 1, zhRepeat: 1, order: 1, innerGap: 1, wordGap: 1, zhSource: 1, zhVoice: 1, shuffle: 1 };

  /** 重新把当前队列整库下发给原生（参数改动后的实时生效） */
  const restartNativeAlbum = function () {
    if (!listenPlayingRef.current) return;
    if (!listenSystemPlayerOn() || !window.NativePlayer) return;
    if (typeof window.NativePlayer.playAlbumFile !== 'function') return;
    try {
      var q = listenQueueRef.current || [];
      if (!q.length) return;
      var aCfg = listenCfgRef.current;
      var aName = (typeof listenActiveBook !== 'undefined' && listenActiveBook && listenActiveBook.name) ? listenActiveBook.name : '背群英 · 听读词库';
      var keepIdx = listenIndexRef.current || 0;
      window.__lastAlbumJson = buildAlbumJson(q, aCfg, aName, keepIdx);
      window.NativePlayer.playAlbumFile(window.__lastAlbumJson);
    } catch (e) {}
  };

  const updateListenCfg = function (patch) {
    setListenCfg(function (prev) {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(LISTEN_CFG_KEY, JSON.stringify(next)); } catch (e) {}
      listenCfgRef.current = next;
      return next;
    });
    // v2.66.0：涉及音频内容的参数 → 播放中立即重新下发；语速走 NativePlayer.setRate 实时变速，无需重建
    try {
      var need = false;
      for (var k in patch) { if (_REBUILD_KEYS[k]) need = true; }
      if (need && listenPlayingRef.current && listenSystemPlayerOn()) {
        setTimeout(restartNativeAlbum, 80);
      }
    } catch (e) {}
  };

  // v2.66.0：词列表自动跟随当前词并居中滚动 —— 修复「播放推进了但列表不动 / 整列乱跳」
  useEffect(() => {
    if (!listenShowPL) return;
    const timer = setTimeout(() => {
      try {
        const el = listenPlCurRef.current;
        const box = listenPlRef.current;
        if (!el || !box) return;
        // 优先按容器内的偏移居中滚动（不会带着整页一起滚）
        const target = el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2;
        if (typeof target === 'number' && isFinite(target) && box.scrollTo) {
          box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
        } else if (el.scrollIntoView) {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      } catch (e) {}
    }, 80);
    return () => clearTimeout(timer);
  }, [listenIndex, listenShowPL]);

  // v3.9.2：「认识 / 模糊 / 不认识」属于背诵自评，已从听读页移除；
  // 听读与学习闭环的联动通过词库来源（新词 / 待复习 / 错词本）、掌握筛选与播放进度实现。

  const changeListenFilter = function (v) {
    if (listenPlayingRef.current) stopListenPlayback();
    setListenFilter(v);
    try { localStorage.setItem(LISTEN_FILTER_KEY, v); } catch (e) {}
  };

  const toggleListenBook = function (id) {
    if (listenPlayingRef.current) stopListenPlayback();
    setListenBookIds(function (prev) {
      let next;
      if (id === 'wrong-words') {
        next = prev.includes('wrong-words') ? prev.filter(x => x !== 'wrong-words') : ['wrong-words'];
      } else {
        const base = prev.filter(x => x !== 'wrong-words');
        next = base.includes(id) ? base.filter(x => x !== id) : base.concat(id);
        if (next.length === 0) next = [id]; // 至少保留一个词库
      }
      try { localStorage.setItem(LISTEN_BOOKS_KEY, next.join(',')); } catch (e) {}
      return next;
    });
  };

  const stopListenPlayback = function () {
    listenTokenRef.current += 1;
    listenPausedRef.current = false;
    listenSetPaused(false);
    setListenPaused(false);
    stopListenAudio();
    // v4.0.1：清掉原生接管看门狗，避免停止后误触发回退重入
    try { if (window.__listenNativeWatchdog) { clearTimeout(window.__listenNativeWatchdog); window.__listenNativeWatchdog = null; } } catch (e0) {}
    try { window.__listenNativeBypassUntil = 0; } catch (e1) {}
    listenPlayingRef.current = false;
    setListenPlaying(false);
    setListenNativePlaying(false);
    // v2.62.0：停止后清掉进度条，避免残留上一次的播放时长
    try { setListenPos(0); setListenDur(0); } catch (e) {}
  };

  // v2.72.0：暂停必须「立即无声」——WebView 的 speechSynthesis.pause() 在安卓上是
  // 空操作（声音继续播），改为 cancel() 硬停，并在恢复后重播被切断的当前词
  const pauseListen = function (skipNative) {
    if (!listenPlayingRef.current || listenPausedRef.current) return;
    listenPausedRef.current = true;
    listenSetPaused(true);
    setListenPaused(true);
    if (!skipNative) { try { if (window.NativePlayer && window.NativePlayer.pause) window.NativePlayer.pause(); } catch (e) {} }
    try { if (_listenAudio && _listenAudio.pause) _listenAudio.pause(); } catch (e) {}
    try {
      if ('speechSynthesis' in window) {
        if (window.speechSynthesis.speaking || window.speechSynthesis.pending) _listenTtsCutByPause = true;
        window.speechSynthesis.cancel();
      }
    } catch (e) {}
    try { if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
  };

  const resumeListen = function (skipNative) {
    if (!listenPlayingRef.current || !listenPausedRef.current) return;
    listenPausedRef.current = false;
    listenSetPaused(false);
    setListenPaused(false);
    if (!skipNative) { try { if (window.NativePlayer && window.NativePlayer.resume) window.NativePlayer.resume(); } catch (e) {} }
    try {
      if (_listenAudio && _listenAudio.play) {
        var p = _listenAudio.play();
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
    try { if ('speechSynthesis' in window && window.speechSynthesis.resume) window.speechSynthesis.resume(); } catch (e) {}
    try { if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
  };

  // v2.65.0：构建「整库专辑」JSON，交给原生合成单一音频文件后连续播放。
  // 与 PlayerService.startAlbumFile 的契约：{ album, rate, loop, words:[{ word, meaning, enUrl, zhText }] }
  // zhText 用 _zhAlbumText 精简为高考高频释义（前 1~2 个），缩短整库时长
  function buildAlbumJson(queue, cfg, albumName, startIdx) {
    var rate = (cfg && cfg.rate) ? cfg.rate : 1;
    var words = [];
    for (var i = 0; i < queue.length; i++) {
      var it = queue[i] || {};
      var term = it.term || '';
      var meaning = it.meaning || '';
      var enUrls = enAudioUrls(term);
      var zh = (_zhAlbumText(meaning) || _zhSpeechText(meaning) || '').trim();
      words.push({
        word: term,
        meaning: meaning,
        enUrl: (enUrls && enUrls.length) ? enUrls[0] : '',
        zhText: zh
      });
    }
    // v2.66.0：把影响整库音频的全部参数一起下发（之前只传 rate/loop，其余参数改了完全没反应）
    var order = (cfg && (cfg.order === 'zh-en' || cfg.order === 'en')) ? cfg.order : 'en-zh';
    return JSON.stringify({
      album: albumName || '背群英 · 听读词库',
      rate: rate,
      loop: (cfg && cfg.loop === 'off') ? 'off' : 'list',
      enRepeat: Math.max(1, Math.min(5, (cfg && cfg.enRepeat) || 1)),
      zhRepeat: Math.max(0, Math.min(3, (cfg && cfg.zhRepeat === 0) ? 0 : ((cfg && cfg.zhRepeat) || 1))),
      order: order,
      innerGapMs: Math.round((cfg && cfg.innerGap != null ? cfg.innerGap : 0.6) * 1000),
      wordGapMs: Math.round((cfg && cfg.wordGap != null ? cfg.wordGap : 2) * 1000),
      zhSource: (cfg && (cfg.zhSource === 'net' || cfg.zhSource === 'system')) ? cfg.zhSource : 'auto',
      zhVoice: (cfg && cfg.zhVoice != null) ? cfg.zhVoice : 0,
      index: Math.max(0, Math.min(words.length - 1, startIdx || 0)),
      words: words
    });
  }

  // v4.0.1：原生接管看门狗 —— 6 秒内没有任何原生事件（progress / album_index / resumed），
  // 判定原生播放内核失败（老机型 Media3 兼容问题 / 内核初始化失败 / ROM 拦截），
  // 自动停掉原生会话并回退到应用内逐词播放，保证「听读永远能听」，同时错误在界面可见。
  const armNativeWatchdog = function (q, st, tk) {
    try {
      if (window.__listenNativeWatchdog) { clearTimeout(window.__listenNativeWatchdog); window.__listenNativeWatchdog = null; }
      window.__listenNativeAckAt = Date.now();
      window.__listenNativeWatchdog = setTimeout(function () {
        window.__listenNativeWatchdog = null;
        try {
          if (tk !== listenTokenRef.current) return;              // 已切歌 / 已停止
          if (Date.now() - (window.__listenNativeAckAt || 0) < 4500) return; // 有心跳 → 原生正常
          if (!listenPlayingRef.current) return;                  // 已暂停 / 已停止
          window.__listenNativeBypassUntil = Date.now() + 60000;  // 本会话内绕过原生内核
          try { if (window.NativePlayer && window.NativePlayer.stop) window.NativePlayer.stop(); } catch (e2) {}
          try { appTip('系统播放通道未响应，已切换到应用内播放', '听读提示', 5000); } catch (e3) {}
          setTimeout(function () { try { startListenAt(q, st); } catch (e4) {} }, 150);
        } catch (e) {}
      }, 6000);
    } catch (e) {}
  };

  const startListenAt = async function (queue, startIdx) {
    if (!queue || !queue.length) return;
    const token = listenTokenRef.current + 1;
    listenTokenRef.current = token;
    listenQueueRef.current = queue;
    let i = startIdx;
    if (i >= queue.length) i = 0;
    if (i < 0) i = 0;
    listenIndexRef.current = i;
    setListenIndex(i);
    listenPausedRef.current = false;
    listenSetPaused(false);
    setListenPaused(false);
    listenPlayingRef.current = true;
    setListenPlaying(true);
    setListenNativePlaying(true);
    // v3.9.3：系统媒体卡片依赖通知权限（Android 13+），起播手势内按需申请，最自然
    askNotifPermissionIfNeeded();
    // v4.0.1：原生内核曾被判定失败 → 60 秒内绕过，直接走应用内播放
    var nativeBypassed = false;
    try { nativeBypassed = Date.now() < (window.__listenNativeBypassUntil || 0); } catch (e0) {}
    // v2.65.0：APK 环境下把整库交给原生合成「单一音频文件」后连续播放——
    // 选择词库 → 整库英音 + 中文高频释义 → 一个 WAV 文件 → 像一首完整音乐一样
    // 在锁屏 / 控制中心 / 耳机线控 / 蓝牙 / 车机完整可控、可拖动进度，无需逐词切换。
    if (!nativeBypassed && listenSystemPlayerOn() && window.NativePlayer && typeof window.NativePlayer.playAlbumFile === 'function') {
      try {
        var aCfg = listenCfgRef.current;
        var aName = (typeof listenActiveBook !== 'undefined' && listenActiveBook && listenActiveBook.name) ? listenActiveBook.name : '背群英 · 听读词库';
        var albumJson = buildAlbumJson(queue, aCfg, aName, i);
        window.__lastAlbumJson = albumJson; // 合成失败时供回退 playAlbum 使用
        window.NativePlayer.playAlbumFile(albumJson);
        armNativeWatchdog(queue, startIdx, token); // v4.0.1：原生无响应时自动回退
        // 原生接管后续整库播放；JS 不再进入逐词循环（避免与原生双路发声）
        return;
      } catch (e) {
        // 构建 / 下发失败则回退到下方逐词播放
      }
    }
    // 回退 1：v2.64.0 逐词专辑模式（旧 APK 热更新后无 playAlbumFile 桥接时）
    if (!nativeBypassed && listenSystemPlayerOn() && window.NativePlayer && typeof window.NativePlayer.playAlbum === 'function') {
      try {
        var aCfg2 = listenCfgRef.current;
        var aName2 = (typeof listenActiveBook !== 'undefined' && listenActiveBook && listenActiveBook.name) ? listenActiveBook.name : '背群英 · 听读词库';
        window.__lastAlbumJson = buildAlbumJson(queue, aCfg2, aName2, i);
        window.NativePlayer.playAlbum(window.__lastAlbumJson);
        armNativeWatchdog(queue, startIdx, token); // v4.0.1：原生无响应时自动回退
        return;
      } catch (e) {}
    }
    try {
      while (token === listenTokenRef.current) {
        const cfg = listenCfgRef.current;
        if (i >= queue.length) {
          if (cfg.loop === 'list') i = 0; else break;
        }
        listenIndexRef.current = i;
        setListenIndex(i);
        await playListenItemAsync(queue[i], cfg, token, listenTokenRef);
        if (token !== listenTokenRef.current) return;
        // v2.72.0：暂停时语音被 cancel() 切断 → 恢复后重播当前词（不推进）
        if (_listenTtsCutByPause) { _listenTtsCutByPause = false; continue; }
        if (cfg.loop !== 'one') i += 1;
        if (cfg.loop === 'off' && i >= queue.length) break;
        await listenSleep(cfg.wordGap * 1000, token, listenTokenRef);
      }
    } finally {
      if (token === listenTokenRef.current) {
        listenPlayingRef.current = false;
        setListenPlaying(false);
        setListenNativePlaying(false);
      }
    }
  };

  const toggleListenPlay = function () {
    if (listenPlayingRef.current) {
      if (listenPausedRef.current) resumeListen(); else pauseListen();
      return;
    }
    const q = (listenQueueRef.current && listenQueueRef.current.length) ? listenQueueRef.current : listenQueue;
    if (!q.length) return;
    let idx = listenIndexRef.current;
    if (idx >= q.length) idx = 0;
    startListenAt(q, idx);
  };

  const listenNext = function () {
    const q = (listenQueueRef.current && listenQueueRef.current.length) ? listenQueueRef.current : listenQueue;
    if (!q.length) return;
    const wasPlaying = listenPlayingRef.current;
    let idx = listenIndexRef.current + 1;
    if (idx >= q.length) idx = (listenCfgRef.current.loop === 'list') ? 0 : q.length - 1;
    // v2.64.0：专辑模式下直接让原生命中跳到该词，无需重启播放（放在 stopListenAudio 之前，避免误停专辑）
    if (wasPlaying && listenSystemPlayerOn() && window.NativePlayer && typeof window.NativePlayer.seekAlbum === 'function') {
      listenIndexRef.current = idx; setListenIndex(idx);
      try { window.NativePlayer.seekAlbum(idx); } catch (e) {}
      return;
    }
    listenTokenRef.current += 1;
    stopListenAudio();
    listenIndexRef.current = idx;
    setListenIndex(idx);
    setListenPlaying(false);
    listenPlayingRef.current = false;
    if (wasPlaying) startListenAt(q, idx);
  };

  const listenPrev = function () {
    const q = (listenQueueRef.current && listenQueueRef.current.length) ? listenQueueRef.current : listenQueue;
    if (!q.length) return;
    const wasPlaying = listenPlayingRef.current;
    let idx = listenIndexRef.current - 1;
    if (idx < 0) idx = (listenCfgRef.current.loop === 'list') ? q.length - 1 : 0;
    if (wasPlaying && listenSystemPlayerOn() && window.NativePlayer && typeof window.NativePlayer.seekAlbum === 'function') {
      listenIndexRef.current = idx; setListenIndex(idx);
      try { window.NativePlayer.seekAlbum(idx); } catch (e) {}
      return;
    }
    listenTokenRef.current += 1;
    stopListenAudio();
    listenIndexRef.current = idx;
    setListenIndex(idx);
    setListenPlaying(false);
    listenPlayingRef.current = false;
    if (wasPlaying) startListenAt(q, idx);
  };

  const jumpListenTo = function (idx) {
    const q = (listenQueueRef.current && listenQueueRef.current.length) ? listenQueueRef.current : listenQueue;
    if (!q.length || idx < 0 || idx >= q.length) return;
    const wasPlaying = listenPlayingRef.current;
    // v2.64.0：专辑模式下直接让原生命中跳到该词，无需重启播放
    if (wasPlaying && listenSystemPlayerOn() && window.NativePlayer && typeof window.NativePlayer.seekAlbum === 'function') {
      listenIndexRef.current = idx; setListenIndex(idx);
      try { window.NativePlayer.seekAlbum(idx); } catch (e) {}
      return;
    }
    listenTokenRef.current += 1;
    stopListenAudio();
    listenIndexRef.current = idx;
    setListenIndex(idx);
    setListenPlaying(false);
    listenPlayingRef.current = false;
    if (wasPlaying) startListenAt(q, idx);
  };

  // 进入背诵页时暂停听读，避免两路发音叠加
  useEffect(() => {
    if (section === 'learn' && listenPlayingRef.current) stopListenPlayback();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);
  // v3.9.3：进入听读页 / 回到前台时刷新系统通知与媒体卡片状态
  useEffect(() => {
    if (section === 'listen') { try { refreshMediaDiag(); } catch (e) {} }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  // 离开应用/卸载时停止播放并释放常亮
  useEffect(() => {
    return function () {
      listenTokenRef.current += 1;
      stopListenAudio();
      setListenNativePlaying(false);
    };
  }, []);

  // v3.9.3：读取原生通知/媒体会话诊断。Android 13+ 没有通知权限时系统不会显示媒体卡片，
  // 起播时主动询问权限，页面内同时给出可点击的修复入口。
  const refreshMediaDiag = function () {
    try {
      if (window.NativePlayer && typeof window.NativePlayer.mediaDiag === 'function') {
        const raw = window.NativePlayer.mediaDiag();
        const d = (typeof raw === 'string') ? JSON.parse(raw || '{}') : raw;
        if (d && typeof d === 'object') {
          setMediaDiag(d);
          const reason = d.ok ? '' : (d.perm === false ? '未授予通知权限' : (d.notif === false ? '系统把本应用的通知关掉了' : (d.channel === false ? '「听读播放」通知渠道被关闭' : '系统控制面板不可用')));
          setMediaBlocked(reason);
        }
      }
    } catch (e) {}
  };
  refreshMediaDiagRef.current = refreshMediaDiag;

  const askNotifPermissionIfNeeded = function () {
    try {
      if (!window.NativePlayer) return;
      refreshMediaDiag();
      if (window.NativePlayer.notificationEnabled && !window.NativePlayer.notificationEnabled()) {
        if (!notifAskedRef.current && window.NativePlayer.requestNotificationPermission) {
          notifAskedRef.current = true;
          window.NativePlayer.requestNotificationPermission();
        }
      }
    } catch (e) {}
  };

  // v3.9.4：定时关闭交给前台服务持有（WebView 锁屏冻结时 JS setTimeout 会停摆），
  // JS 只负责倒计时展示与网页版降级；原生到期通过 sleep_timer_fired 回传。
  const clearSleepUI = function () {
    if (sleepTimerRef.current) { clearTimeout(sleepTimerRef.current); sleepTimerRef.current = null; }
    if (sleepTickRef.current) { clearInterval(sleepTickRef.current); sleepTickRef.current = null; }
    sleepDeadlineRef.current = 0;
    setSleepTimer(0);
    setSleepRemainSec(0);
  };
  const startSleepUI = function (mins, deadline) {
    clearSleepUI();
    if (mins <= 0) return;
    sleepDeadlineRef.current = deadline || (Date.now() + mins * 60000);
    setSleepTimer(mins);
    setSleepRemainSec(Math.max(1, Math.ceil((sleepDeadlineRef.current - Date.now()) / 1000)));
    // 仅网页版（无原生播放器）依赖 JS 定时器兜底
    if (!listenSystemPlayerOn()) {
      sleepTimerRef.current = setTimeout(function () {
        try { if (listenPlayingRef.current && !listenPausedRef.current) pauseListen(); } catch (e) {}
        clearSleepUI();
        try { appTip('定时时间到，听读已暂停', '定时关闭'); } catch (e) {}
      }, Math.max(100, sleepDeadlineRef.current - Date.now()));
    }
    sleepTickRef.current = setInterval(function () {
      if (!sleepDeadlineRef.current) return;
      const rest = Math.ceil((sleepDeadlineRef.current - Date.now()) / 1000);
      if (rest <= 0) { clearSleepUI(); return; }
      setSleepRemainSec(rest);
    }, 1000);
  };
  const toggleSleepTimer = function (mins) {
    try {
      if (window.NativePlayer && typeof window.NativePlayer.setSleepTimer === 'function') {
        window.NativePlayer.setSleepTimer(mins || 0);
      }
    } catch (e) {}
    if (mins > 0) startSleepUI(mins); else clearSleepUI();
  };
  useEffect(() => function () {
    if (sleepTimerRef.current) clearTimeout(sleepTimerRef.current);
    if (sleepTickRef.current) clearInterval(sleepTickRef.current);
  }, []);

  // v3.9.1：从原生拉取真实播放状态（切后台 / 锁屏恢复时对齐 UI，避免状态漂移）
  const syncNativePlaybackState = function () {
    try {
      refreshMediaDiag();
      if (window.NativePlayer && typeof window.NativePlayer.notifyPlaybackState === 'function') {
        window.NativePlayer.notifyPlaybackState();
      }
      if (window.NativePlayer && typeof window.NativePlayer.getPlaybackState === 'function') {
        const raw = window.NativePlayer.getPlaybackState();
        if (raw && window.onNativePlaybackState) window.onNativePlaybackState(raw);
      }
      // v3.9.4：回前台时以原生剩余秒数校准定时关闭（WebView 冻结期间 JS 计时停摆）
      if (window.NativePlayer && typeof window.NativePlayer.sleepTimerRemaining === 'function') {
        const rem = window.NativePlayer.sleepTimerRemaining() || 0;
        if (rem > 0 && !sleepDeadlineRef.current) startSleepUI(Math.ceil(rem / 60), Date.now() + rem * 1000);
        else if (rem <= 0 && sleepDeadlineRef.current) clearSleepUI();
      }
    } catch (e) {}
  };

  // 修复 BUG1：切到后台 / 关闭标签页 / 页面隐藏时停止听读，
  // 解决“退出应用后仍在播放、无法停止”的问题
  useEffect(() => {
    const onHide = function () {
      if (document.visibilityState === 'hidden' || document.hidden) {
        // v2.60.0：启用系统播放器后交由原生前台服务继续播放（退出 / 锁屏 / 息屏不中断）；
        // 未启用（网页版或旧安装包）时保持旧行为，避免退出后无法停止
        const bg = listenCfgRef.current.systemPlayer !== false && listenSystemPlayerOn();
        if (listenPlayingRef.current && !bg) stopListenPlayback();
      } else {
        syncNativePlaybackState();
      }
    };
    const onPageHide = function () {
      const bg = listenCfgRef.current.systemPlayer !== false && listenSystemPlayerOn();
      if (listenPlayingRef.current && !bg) stopListenPlayback();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return function () {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, []);

  // 修复 BUG3：播放中实时应用倍速，使参数调整立即生效（不必等到下一词）
  useEffect(() => {
    if (listenPlaying && _listenAudio) {
      try { _listenAudio.playbackRate = Math.max(0.5, Math.min(2, listenCfg.rate)); } catch (e) {}
    }
    try { if (window.NativePlayer && window.NativePlayer.setRate) window.NativePlayer.setRate(listenCfg.rate); } catch (e) {}
  }, [listenCfg.rate, listenPlaying]);

  // 锁屏/通知栏媒体信息（现代浏览器渐进增强，旧 WebView 自动忽略）
  useEffect(() => {
    // v2.74.0 关键修复：原生事件回调必须【无条件】注册。
    // 旧代码把所有逻辑放在「有当前词 + 浏览器支持 mediaSession」的早退之后，
    // 一旦 WebView 不支持 mediaSession（部分国产 ROM）或还没开始播放，
    // window.__nativeMediaAction 就不存在 —— 原生回传的 album_index / paused /
    // resumed / album_end 全部被丢弃，表现就是「播到哪都只显示第一个词」、
    // 「通知栏按暂停，App 界面没反应」、「播完不复位」。
    // v3.9.1：统一原生播放状态回调协议。原生是播放状态事实源，
    // 蓝牙 / 锁屏 / 通知栏操作后由原生推送，或切后台恢复时由 JS 主动拉取。
    try {
      window.onNativePlaybackState = function (raw) {
        try {
          var st = (typeof raw === 'string') ? JSON.parse(raw) : raw;
          if (!st || typeof st !== 'object') return;
          if (typeof st.index === 'number' && st.index >= 0) {
            listenIndexRef.current = st.index;
            try { setListenIndex(st.index); } catch (e) {}
          }
          if (!document.hidden) {
            if (typeof st.position === 'number') {
              try { setListenPos(st.position); } catch (e) {}
            }
            if (typeof st.duration === 'number' && st.duration > 0) {
              try { setListenDur(st.duration); } catch (e) {}
            }
          }
          var isStopped = st.state === 'stopped' || st.code === 5;
          var isPaused = !!st.paused || st.state === 'paused' || isStopped;
          if (isStopped) {
            listenPlayingRef.current = false;
            listenPausedRef.current = false;
            try { setListenPlaying(false); setListenNativePlaying(false); setListenPaused(false); setListenPos(0); setListenDur(0); } catch (e) {}
            try { listenSetPaused(false); } catch (e) {}
          } else if (isPaused) {
            // v3.9.3：即使 JS 侧因 WebView 冻结/重载丢了「正在播放」状态，
            // 只要原生队列里还有内容，也要还原为「已暂停」，否则回前台后按播放键会重复起播。
            listenPlayingRef.current = true;
            listenPausedRef.current = true;
            try { setListenPlaying(true); setListenNativePlaying(true); setListenPaused(true); } catch (e) {}
            try { listenSetPaused(true); } catch (e) {}
          } else if (st.state === 'playing') {
            listenPlayingRef.current = true;
            listenPausedRef.current = false;
            try { setListenPlaying(true); setListenNativePlaying(true); setListenPaused(false); } catch (e) {}
            try { listenSetPaused(false); } catch (e) {}
          }
          if ('mediaSession' in navigator) {
            try { navigator.mediaSession.playbackState = isStopped || isPaused ? 'paused' : 'playing'; } catch (e) {}
          }
        } catch (e) {}
      };
    } catch (e) {}
    if ('mediaSession' in navigator) try {  /* v3.0.1：耳机控制 handler 无条件注册，不再依赖 listenCurrent */
      // v3.9.4：metadata 单独判空。旧代码直接读 listenCurrent.term，空队列时抛错会
      // 跳过后面所有 setActionHandler 注册，导致网页版系统播控按钮失效。
      if (window.MediaMetadata && listenCurrent) {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: listenCurrent.term || '背群英 · 听读',
          artist: listenCurrent.meaning || '',
          album: '背群英 · 听读模式'
        });
      }
      navigator.mediaSession.playbackState = listenPausedRef.current ? 'paused' : (listenPlaying ? 'playing' : 'paused');
      // 耳机线控 / 锁屏按钮：播放、暂停、上一首、下一首
      if (navigator.mediaSession.setActionHandler) {
        navigator.mediaSession.setActionHandler('play', function () {
          if (listenPausedRef.current) resumeListen();
          else if (!listenPlayingRef.current) toggleListenPlay();
        });
        navigator.mediaSession.setActionHandler('pause', function () { if (listenPlayingRef.current) pauseListen(); });
        navigator.mediaSession.setActionHandler('stop', function () { stopListenPlayback(); });
        navigator.mediaSession.setActionHandler('nexttrack', function () { listenNext(); });
        navigator.mediaSession.setActionHandler('previoustrack', function () { listenPrev(); });
        // v2.98.0：系统媒体卡片 / 车机 / 蓝牙拖动进度条真正生效
        function _mediaCurPos() {
          try {
            if (window.NativePlayer && typeof window.NativePlayer.getPosition === 'function') {
              var p = window.NativePlayer.getPosition();
              if (typeof p === 'number' && p > 0) return p;
            }
          } catch (e) {}
          return listenPos;
        }
        try {
          navigator.mediaSession.setActionHandler('seekto', function (details) {
            if (details && typeof details.seekTime === 'number') seekListen(Math.max(0, Math.round(details.seekTime * 1000)));
          });
        } catch (e) {}
        try {
          navigator.mediaSession.setActionHandler('seekbackward', function (details) {
            var d = (details && details.seekOffset) ? details.seekOffset : 10;
            seekListen(Math.max(0, _mediaCurPos() - Math.round(d * 1000)));
          });
          navigator.mediaSession.setActionHandler('seekforward', function (details) {
            var d = (details && details.seekOffset) ? details.seekOffset : 10;
            seekListen(_mediaCurPos() + Math.round(d * 1000));
          });
        } catch (e) {}
      }
    } catch (e) {}
    // v2.61.0：原生通知栏 / 锁屏 / 耳机线控按钮回调入口（v3.9.1 统一为 onNativeMediaAction）
    try {
      window.onNativeMediaAction = function (action, payload) {
        // v4.0.1：原生听读链路错误 → 界面可见（此前静默失败让用户以为「点了没反应」）
        if (typeof action === 'string' && action.indexOf('listen_error:') === 0) {
          const msg = action.slice('listen_error:'.length) || '未知原因';
          try { appTip('系统播放通道异常（' + msg + '），即将切换到应用内播放', '听读提示', 6000); } catch (e) {}
          try { window.__listenNativeFailed = true; } catch (e2) {}
          return;
        }
        // v3.9.1：原生统一播放状态快照（含 index / position / duration / paused）
        if (typeof action === 'string' && action.indexOf('playback_state:') === 0) {
          if (window.onNativePlaybackState) window.onNativePlaybackState(action.slice('playback_state:'.length));
          return;
        }
        // v3.9.1：停止按钮 / 原生完整释放后的复位
        if (action === 'stopped') {
          listenPlayingRef.current = false;
          listenPausedRef.current = false;
          try {
            setListenPlaying(false); setListenNativePlaying(false); setListenPaused(false);
            setListenPos(0); setListenDur(0); setListenBuildInfo('');
          } catch (e) {}
          return;
        }
        // v2.64.0：原生长期整库播放，回传当前词序号 / 播放结束，JS 同步界面
        if (typeof action === 'string' && action.indexOf('album_index:') === 0) {
          const n = parseInt(action.slice('album_index:'.length), 10);
          if (!isNaN(n)) { listenIndexRef.current = n; try { setListenIndex(n); } catch (e) {} }
          return;
        }
        // v2.66.0：整库音频在后台生成（播放照常进行，不阻塞出声）
        // v2.74.0：通知/媒体卡片被系统挡住时给出可执行原因（vivo 常见：通知被关、渠道被禁）
        if (typeof action === 'string' && action.indexOf('media_blocked:') === 0) {
          try { setMediaBlocked(action.slice('media_blocked:'.length)); } catch (e) {}
          return;
        }
        // v3.9.3：原生通知/媒体会话完整诊断（含已恢复正常的 ok 状态，用于自动消除警告条）
        if (typeof action === 'string' && action.indexOf('media_diag:') === 0) {
          try {
            var dg = JSON.parse(action.slice('media_diag:'.length));
            if (dg && typeof dg === 'object') {
              setMediaDiag(dg);
              if (dg.ok) setMediaBlocked('');
              else setMediaBlocked(dg.reason || (!dg.perm ? '未授予通知权限' : (!dg.notif ? '系统把本应用的通知关掉了' : '通知渠道被关闭')));
            }
          } catch (e) {}
          return;
        }
        // v3.9.4：系统控制中心 / 车机改倍速时，同步前端倍速显示（不再反向下发指令）
        if (typeof action === 'string' && action.indexOf('rate:') === 0) {
          const rr = parseFloat(action.slice('rate:'.length));
          if (isFinite(rr) && rr >= 0.5 && rr <= 2.5) {
            try {
              const next = { ...listenCfgRef.current, rate: Math.round(rr * 100) / 100 };
              listenCfgRef.current = next;
              setListenCfg(next);
              localStorage.setItem(LISTEN_CFG_KEY, JSON.stringify(next));
            } catch (e) {}
          }
          return;
        }
        // v3.9.4：原生定时关闭到期 / 状态回传（后台冻结时 JS 定时器已停摆）
        if (action === 'sleep_timer_fired') {
          clearSleepUI();
          try { appTip('定时时间到，听读已暂停', '定时关闭'); } catch (e) {}
          return;
        }
        if (typeof action === 'string' && action.indexOf('sleep_timer:') === 0) {
          const mm = parseInt(action.slice('sleep_timer:'.length), 10);
          if (!isNaN(mm)) {
            if (mm > 0 && !sleepDeadlineRef.current) startSleepUI(mm, Date.now() + mm * 60000);
            else if (mm <= 0 && sleepDeadlineRef.current) clearSleepUI();
          }
          return;
        }
        if (typeof action === 'string' && action.indexOf('tts_engine:') === 0) {
          try { setTtsEngine(action.slice('tts_engine:'.length)); } catch (e) {}
          return;
        }
        // v2.75.0：高清中文语音包下载 / 解压进度
        if (typeof action === 'string' && action.indexOf('zhpack:') === 0) {
          try { setZhPack(action.slice('zhpack:'.length)); } catch (e) {}
          return;
        }
        if (action === 'album_build_start') {
          try { setListenBuildInfo('正在后台生成本词库的完整音频（当前播放不受影响），下次播放可精确拖动进度'); } catch (e) {}
          return;
        }
        if (typeof action === 'string' && action.indexOf('album_build:') === 0) {
          const t = action.slice('album_build:'.length);
          try { setListenBuildInfo('后台生成整库音频 ' + t + '（播放照常进行）'); } catch (e) {}
          return;
        }
        if (action === 'album_file_ready') {
          try { setListenBuildInfo(''); } catch (e) {}
          return;
        }
        // v2.70.0 中文发音源统计：让用户知道本次实际用的是神经语音还是回退音
        if (typeof action === 'string' && action.indexOf('album_zh_stats:') === 0) {
          const parts = action.slice('album_zh_stats:'.length).split('/');
          const edgeN = parseInt(parts[0], 10) || 0;
          const fbN = parseInt(parts[1], 10) || 0;
          if (edgeN > 0 || fbN > 0) {
            const msg = fbN === 0
              ? ('本次整库中文发音 ' + edgeN + ' 词全部使用微软 Edge 神经语音（番茄小说级音质）')
              : ('中文发音：Edge 神经语音 ' + edgeN + ' 词，' + fbN + ' 词因接口临时不可用回退网络配音');
            try { setListenBuildInfo(msg); } catch (e) {}
          }
          return;
        }
        // v2.70.0 整库音频已自动同步到手机音乐库
        if (typeof action === 'string' && action.indexOf('album_music_synced:') === 0) {
          const p = action.slice('album_music_synced:'.length);
          try { setListenBuildInfo('整库音频已同步到手机「' + p + '」，音乐 App / 车机可直接播放'); } catch (e) {}
          return;
        }
        if (action === 'album_build_fail') {
          // 合成失败：回退到逐词专辑模式（原生连续播放，锁屏同样可控）
          try { setListenBuildInfo(''); } catch (e) {}
          try {
            if (window.NativePlayer && typeof window.NativePlayer.playAlbum === 'function' && window.__lastAlbumJson) {
              window.NativePlayer.playAlbum(window.__lastAlbumJson);
              return;
            }
          } catch (e) {}
          try { setListenPlaying(false); setListenNativePlaying(false); } catch (e) {}
          return;
        }
        if (action === 'album_end') {
          listenPlayingRef.current = false;
          try { setListenBuildInfo(''); } catch (e) {}
          try { setListenPlaying(false); setListenNativePlaying(false); setListenPos(0); setListenDur(0); } catch (e) {}
          return;
        }
        // 原生层已自行切换播放状态时，JS 只同步状态、不再反向下发指令
        if (action === 'nexttrack') listenNext();
        else if (action === 'previoustrack') listenPrev();
        else if (action === 'paused') pauseListen(true);
        else if (action === 'resumed') resumeListen(true);
        else if (action === 'pause') pauseListen();
        else if (action === 'play' || action === 'resume') {
          if (listenPausedRef.current) resumeListen();
          else if (!listenPlayingRef.current) toggleListenPlay();
        }
        else if (action === 'playpause') {
          if (!listenPlayingRef.current) toggleListenPlay();
          else if (listenPausedRef.current) resumeListen();
          else pauseListen();
        }
        else if (action === 'stop') stopListenPlayback();
      };
      // 兼容旧原生包与既有 __nativeAudioEvent 转发链路
      window.__nativeMediaAction = function (action, payload) {
        try { window.__listenNativeAckAt = Date.now(); } catch (e2) {}
        if (window.onNativeMediaAction) window.onNativeMediaAction(action, payload);
      };
      // v3.9.3：通知权限申请/系统设置返回后的回调
      window.__nativeNotifPerm = function (granted) {
        try {
          notifAskedRef.current = true;
          if (!granted) setMediaBlocked('未授予通知权限');
          if (refreshMediaDiagRef.current) refreshMediaDiagRef.current();
        } catch (e) {}
      };
    } catch (e) {}
  }, [listenCurrent, listenPlaying, listenPaused]);

  // v2.62.0：接收原生真实播放进度（本地 MP3 文件播放，时长精确），同步 App 进度条与系统媒体卡片
  useEffect(() => {
    try {
      window.__nativeProgress = function (pos, dur) {
        try {
          // v4.0.1：原生播放心跳（看门狗依据：收到进度即代表原生内核正常工作）
          window.__listenNativeAckAt = Date.now();
          // v3.9.3：后台时跳过 UI 状态更新，避免每 500ms 触发整页 React 重渲染拖慢低端机
          if (document.hidden) return;
          setListenPos(pos);
          if (dur > 0) setListenDur(dur);
          if (dur > 0 && 'mediaSession' in navigator && navigator.mediaSession.setPositionState) {
            navigator.mediaSession.setPositionState({
              duration: dur / 1000,
              position: Math.min(pos, dur) / 1000,
              playbackRate: listenCfg.rate || 1
            });
          }
        } catch (e) {}
      };
    } catch (e) {}
    return function () { try { window.__nativeProgress = null; } catch (e) {} };
  }, [listenCfg.rate]);

  // v2.62.0：拖动进度（系统播放器模式）
  const seekListen = function (ms) {
    try { setListenPos(ms); } catch (e) {}
    try {
      if (window.NativePlayer && window.NativePlayer.seek) window.NativePlayer.seek(Math.max(0, Math.round(ms)));
    } catch (e) {}
    try {
      if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && listenDur > 0) {
        navigator.mediaSession.setPositionState({ duration: listenDur / 1000, position: ms / 1000, playbackRate: listenCfg.rate || 1 });
      }
    } catch (e) {}
  };
  // v3.9.3：拖动进度条时只预览秒数，松手才真正 seek，避免连续跳转造成卡顿
  const beginSeek = function (v) {
    seekDraggingRef.current = true;
    seekDraftRef.current = v;
    setSeekDragging(true);
    setSeekDraft(v);
  };
  const onSeekChange = function (v) {
    seekDraftRef.current = v;
    setSeekDraft(v);
    if (!seekDraggingRef.current) seekListen(v);
  };
  const commitSeek = function () {
    if (!seekDraggingRef.current) return;
    seekDraggingRef.current = false;
    setSeekDragging(false);
    seekListen(Math.max(0, Math.round(seekDraftRef.current)));
  };

  // v2.62.0：下载当前单词 MP3
  const downloadCurrentMp3 = function () {
    if (!listenCurrent) return;
    var term = String(listenCurrent.term || 'word');
    var url = (enAudioUrls(term) || [])[0];
    if (!url) return;
    downloadMp3File(url, term.replace(/[^0-9a-zA-Z\-]/g, '_') + '.mp3');
    setMp3State({ done: 0, total: 1, msg: '已开始下载「' + term + '」' });
  };

  const mp3BuildTasks = function () {
    return buildMp3Tasks(listenDisplayQueue, {
      start: mp3Start,
      count: mp3CustomCount,
      preset: mp3Count,
      rate: mp3Rate,
      listenRate: listenCfg.rate,
      scope: mp3SaveScope
    });
  };

  // 选择 / 查看自定义保存目录（原生走 SAF 目录选择器，网页提示浏览器下载设置）
  const mp3PickDir = function () {
    try {
      if (window.NativeSaver && typeof window.NativeSaver.pickDir === 'function') {
        window.NativeSaver.pickDir();
        return;
      }
    } catch (e) {}
    appTip('网页版由浏览器决定保存位置：可在浏览器「设置 → 下载内容」里修改默认目录。', '保存目录');
  };

  const doDownloadMp3 = function () {
    if (mp3Busy) return;
    var built = mp3BuildTasks();
    var tasks = built.tasks;
    if (!tasks.length) { appTip('当前没有可下载的单词'); return; }
    var zipName = String(mp3Name || '').trim() || '背群英听读MP3';
    zipName = zipName.replace(/[\\/:*?"<>|]/g, '_') + '_' + (built.end - built.start + 1) + '词.zip';
    setMp3Busy(true);
    setMp3State({ done: 0, total: tasks.length, msg: '准备中' });
    downloadMp3Zip(tasks, zipName, function (done, total, path) {
      if (done < 0) {
        setMp3Busy(false);
        setMp3State({ done: total, total: total, msg: path ? ('已保存：' + path) : '已打包下载', path: path || '', zipName: zipName });
        try {
          if (path) {
            appTip('压缩包已保存：\n' + path + '\n\n来源：第 ' + built.start + '~' + built.end + ' 词（共 ' + total + ' 个音频）\n'
              + '语速 ' + built.rate.toFixed(2) + 'x · ' + (mp3SaveScope === 'en' ? '仅英文' : mp3SaveScope === 'zh' ? '仅中文' : '英+中')
              + '\n\n解压后可拷进 MP3 播放器 / 点读笔离线听。', 'MP3 已保存');
          } else {
            appTip('压缩包已生成，请在浏览器下载列表中查看。', 'MP3 已生成');
          }
        } catch (e) {}
        return;
      }
      setMp3State({ done: done, total: total, msg: '下载中 ' + done + '/' + total });
    });
  };

  // v2.62.0：按导出范围取词条源（去重后），导出 txt 与百词斩分批共用
  const exportSrcList = function () {
    var src = [];
    if (exportScope === 'wrong') {
      src = (wrongWords || []).map(function (w) {
        return { term: w.term || w.word || '', meaning: w.meaning || '' };
      });
    } else if (exportScope === 'filtered') {
      src = (filteredItems || []).map(function (it) {
        return { term: it.term || '', meaning: it.meaning || '' };
      });
    } else if (exportScope === 'all') {
      (books || []).forEach(function (b) {
        if (hiddenBookIds.includes(b.id)) return;
        (b.items || []).forEach(function (it) {
          src.push({ term: it.term || '', meaning: it.meaning || '' });
        });
      });
    } else if (exportScope === 'mastered' || exportScope === 'unmastered') {
      var pool = [];
      (books || []).forEach(function (b) {
        if (hiddenBookIds.includes(b.id)) return;
        (b.items || []).forEach(function (it) { pool.push(it); });
      });
      src = pool.filter(function (it) {
        var st = progress[termKey(it.term)];
        return exportScope === 'mastered' ? st === 'mastered' : st !== 'mastered';
      }).map(function (it) { return { term: it.term || '', meaning: it.meaning || '' }; });
    } else {
      src = ((activeBook && activeBook.items) || []).map(function (it) {
        return { term: it.term || '', meaning: it.meaning || '' };
      });
    }
    var seen = {};
    var out = [];
    src.forEach(function (w) {
      var t = String(w.term || '').trim();
      var m = String(w.meaning || '').replace(/\s+/g, ' ').trim();
      if (!t) return;
      var k = t.toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      out.push({ term: t, meaning: m });
    });
    // v2.86.0：默认按高考考频顺序导出 —— 高频 → 中频 → 低频 → 基础/待补全，
    // 同档再按真题出现次数、联网词频降序，最后用显式下标保序（兼容老 WebView）。
    // 复制、下载 txt、百词斩分批共用本函数，因此全部遵循同一顺序。
    if (exportOrder === 'freq' && EXAM_FREQ) {
      out = out.map(function (w, i) {
        var f = getExamFreq(w.term);
        return { w: w, i: i, lv: f ? f.level : 0, cnt: f ? f.count : 0, nf: (f && f.netFreq) ? f.netFreq : 0 };
      }).sort(function (a, b) {
        var d = b.lv - a.lv;
        if (d !== 0) return d;
        d = b.cnt - a.cnt;
        if (d !== 0) return d;
        d = b.nf - a.nf;
        if (d !== 0) return d;
        return a.i - b.i;
      }).map(function (x) { return x.w; });
    }
    return out;
  };

  // v2.72.0：分隔符解析为真实字符（自定义可输入任意内容，\t / \n 会被转义）
  const resolveExportSep = function () {
    if (exportSep === 'tab') return '\t';
    if (exportSep === 'comma') return ', ';
    if (exportSep === 'semi') return '; ';
    if (exportSep === 'custom') {
      var c = String(exportSepCustom || '');
      c = c.replace(/\\t/g, '\t').replace(/\\n/g, '\n');
      return c;
    }
    return ' ';
  };

  const buildExportText = function () {
    var onlyWord = exportSep === 'word';
    var sep = resolveExportSep();
    return exportSrcList().map(function (w) {
      return (onlyWord || !w.meaning) ? w.term : (w.term + sep + w.meaning);
    }).join('\n');
  };

  // 前 2 行的可读预览：切换分隔方式后立刻能看到效果（Tab 显示为 ⇥，避免与空格混淆）
  const exportPreview = function () {
    var lines = buildExportText().split('\n').slice(0, 2);
    return lines.map(function (l) {
      return String(l).replace(/\t/g, '⇥').replace(/ /g, '·');
    }).join('\n');
  };

  const doCopyExport = function () {
    var text = buildExportText();
    if (!text) { setExportMsg('没有可导出的单词'); return; }
    var ok = copyTextToClipboard(text);
    var n = text.split('\n').length;
    var sepName = exportSep === 'word' ? '仅单词' : (exportSep === 'tab' ? 'Tab' : (exportSep === 'comma' ? '逗号' : (exportSep === 'semi' ? '分号' : (exportSep === 'custom' ? '自定义' : '空格'))));
    setExportMsg(ok
      ? ('已复制 ' + n + ' 个单词（' + sepName + '分隔）。\n格式预览：\n' + exportPreview())
      : ('复制失败，请改用「下载 txt」'));
  };

  const doDownloadExport = function () {
    var text = buildExportText();
    if (!text) { setExportMsg('没有可导出的单词'); return; }
    var name = '背群英词库_' + exportScope + '_' + (exportOrder === 'freq' ? '按考频' : '原顺序') + '_' + new Date().toISOString().slice(0, 10) + '.txt';
    saveTextFile(text, name).then(function (p) {
      setExportMsg(p ? ('已保存到 ' + p) : ('已下载 ' + name));
    });
  };

  // v2.70.0 百词斩分批复制（并入导出面板）：英文逗号分隔、每批 ≤500 词
  const BC_BATCH_SIZE = 500;
  const getBcBatchText = function (batch) {
    var terms = exportSrcList().map(function (w) { return w.term; });
    var totalBatches = Math.max(1, Math.ceil(terms.length / BC_BATCH_SIZE));
    var b = Math.min(batch, totalBatches - 1);
    return {
      total: terms.length,
      totalBatches: totalBatches,
      batch: b,
      text: terms.slice(b * BC_BATCH_SIZE, b * BC_BATCH_SIZE + BC_BATCH_SIZE).join(', '),
    };
  };
  const doCopyBcBatch = function () {
    var info = getBcBatchText(bcBatch);
    if (!info.text) { setExportMsg('没有可导出的单词'); return; }
    var ok = copyTextToClipboard(info.text);
    setExportMsg(ok
      ? ('已复制百词斩第 ' + (info.batch + 1) + '/' + info.totalBatches + ' 批（' + info.text.split(', ').length + ' 词）。打开百词斩 → 词本 → 添加单词 → 长按粘贴 → 提交即可。')
      : '复制失败，请改用「复制到剪贴板」逐批导出');
    if (ok) setBcBatch(info.batch);
  };

  // 全部词汇合并（词根词缀、对比、易错词基于全量词汇）
  // 词库映射 ref：供详情页和背诵页显示单词所属词库
  // 注意：ref 必须在 allWords 之前声明，否则 useMemo 中访问 wordBookMapRef 会触发 TDZ 错误
  const wordBookMapRef = useRef({});
  // v2.56.0 跨词库考点整合：termKey → { core, all }（该单词在所有词库的考点并集，去重）
  const wordPointsMapRef = useRef({});
  const allWords = useMemo(() => {
    // v2.44.0 构建 wordBookMap：记录每个单词出现在哪些词库
    const map = {};
    const pointsMap = {};
    const items = [];
    for (const b of books) {
      for (const item of b.items) {
        const key = item.term.toLowerCase();
        if (!map[key]) map[key] = [];
        if (!map[key].includes(b.name)) map[key].push(b.name);
        // 保留 sourceBooks 属性（已有则保留）
        if (!item.sourceBooks) item.sourceBooks = [...map[key]];
        else if (!item.sourceBooks.includes(b.name)) item.sourceBooks.push(b.name);
        // v2.56.0 收集该单词在所有词库的考点（corePoints/allPoints 并集，精确去重）
        const pk = termKey(item.term);
        let pm = pointsMap[pk];
        if (!pm) pm = pointsMap[pk] = { core: [], all: [] };
        if (Array.isArray(item.corePoints)) {
          for (const p of item.corePoints) { if (p && pm.core.indexOf(p) === -1) pm.core.push(p); }
        }
        if (Array.isArray(item.allPoints)) {
          for (const p of item.allPoints) { if (p && pm.all.indexOf(p) === -1) pm.all.push(p); }
        }
        items.push(item);
      }
    }
    wordBookMapRef.current = map;
    wordPointsMapRef.current = pointsMap;
    // v2.96.0：词库内容变化时刷新指纹 → 让词族/易混词/词干缓存整体失效，杜绝跨词库串数据
    setVocabFingerprint(books.map(b => b.id + ':' + (b.items || []).length).join('|'));
    return items;
  }, [books]);

  // v2.56.0 跨词库考点整合：同一单词在多个词库的考点合并展示。
  // 当前词条自身考点在前，其他词库的考点按词库顺序追加（去重）。
  // 注意：仅整合考点展示，各词库的单词条目本身保留、不合并。
  function getMergedPoints(item) {
    const ownCore = Array.isArray(item.corePoints) ? item.corePoints : [];
    const ownAll = Array.isArray(item.allPoints) ? item.allPoints : [];
    const pm = wordPointsMapRef.current[termKey(item.term)];
    if (!pm) return { corePoints: ownCore, allPoints: ownAll };
    const corePoints = ownCore.slice();
    for (const p of pm.core) { if (corePoints.indexOf(p) === -1) corePoints.push(p); }
    const allPoints = ownAll.slice();
    for (const p of pm.all) { if (allPoints.indexOf(p) === -1) allPoints.push(p); }
    return { corePoints, allPoints };
  }

  // 统一处理：点击单词 → 词库存在则跳转详情+发音，不存在则只发音
  function speakOrNavigate(word) {
    const w = String(word || '').trim();
    if (!w) return;
    const found = allWords.find(item => item.term.toLowerCase() === w.toLowerCase());
    if (found) {
      openDetailItem(found);
      if (settings.navAutoSpeak !== false) speak(w, settings.speakRate);
    } else {
      speak(w, settings.speakRate);
    }
  }

  // 在词库中查找单词（用于显示中文释义）
  function findWordInBank(word) {
    const w = String(word || '').trim().toLowerCase();
    return allWords.find(item => item.term.toLowerCase() === w);
  }

  // v2.50.0 判断单词是否只存在于高考总汇词库（用于详情区黄底标记）
  function isMasterOnlyWord(word) {
    const w = String(word || '').trim().toLowerCase();
    if (!w) return false;
    const bookList = wordBookMapRef.current[w];
    if (!bookList || bookList.length === 0) return false;
    // 只属于一个词库，且该词库是高考总汇词库
    if (bookList.length !== 1) return false;
    return bookList[0].startsWith('高考总汇词库');
  }

  // v3.6.1：判断关联词是否存在于高考总汇词库（用于关联词来源标注，对齐「内置」标注）
  function isInTotalBook(word) {
    const w = String(word || '').trim().toLowerCase();
    if (!w) return false;
    const list = wordBookMapRef.current[w];
    if (!list || !list.length) return false;
    return list.some(function (n) { return /^高考总汇词库/.test(String(n)); });
  }

  // v2.43.0 词库外单词的词性+中文：优先当前词库，其次高考总汇词库
  // 用于关联词/派生词/同反义词不在词库内时显示「词性 中文」
  function extraWordInfo(word) {
    const w = String(word || '').trim();
    if (!w) return null;
    const bank = findWordInBank(w);
    if (bank) return getShortMeaning(bank.meaning);
    const m = masterVocabLookup[w.toLowerCase()];
    if (m && m.meaning) {
      const mm = getShortMeaning(m.meaning) || m.meaning;
      return (m.pos ? `${m.pos.replace(/\.$/, '')} ` : '') + mm;
    }
    return null;
  }

  // v2.81.2：例句语境模式——全局例句索引。所有词库在后台并行加载
  // （loadBookDataInBackground 会把每本词库的 items 灌进来），数据到货后 books 引用变化会重算本 map。
  // 优先级：高考真题词库的「英文|||中文」双语例句优先，其余词库的例句作兜底。
  const sentenceMap = useMemo(() => {
    const map = {}; // termLower -> { en, zh, isExam }
    for (const b of books) {
      if (!b || !b.items || !b.items.length) continue;
      const isExam = b.id === 'gaokao-exam' || /真题/.test(b.name || '');
      for (const it of b.items) {
        if (!it || !Array.isArray(it.examples)) continue;
        for (const ex of it.examples) {
          const parts = String(ex).split('|||');
          if (parts.length < 2) continue;
          const en = parts[0].trim();
          const zh = parts.slice(1).join('|||').trim();
          if (!en || !/[a-zA-Z]/.test(en)) continue;
          const k = String(it.term).toLowerCase();
          if (!k) continue;
          const existing = map[k];
          // 优先保留真题例句；非真题只有在尚无记录时才写入
          if (!existing || (isExam && !existing.isExam)) {
            map[k] = { en, zh, isExam };
          }
        }
      }
    }
    return map;
  }, [books]);

  // 背诵页词汇列表（不受 section 切换影响，始终基于 studyBookIds）
  const learnItems = useMemo(() => {
    let items = learnActiveBook.items.filter(item => {
      const posOk = posFilter === '全部' || getPosCategory(item.pos) === posFilter;
      const typeOk = typeFilter === '全部' || item.type === typeFilter;
      const masteredOk = !hideMastered || progress[termKey(item.term)] !== 'mastered';
      return posOk && typeOk && masteredOk;
    });
    if (settings.shuffleMode) items = seededShuffle(items, shuffleSeedRef.current);
    // v2.80.0：艾宾浩斯开启时，到期（含新词）的词优先排到前面
    if (settings.ebbinghaus) {
      items = items.slice().sort((a, b) => ebSortKey(a) - ebSortKey(b));
    }
    // v2.83.0：优先背诵高频词 —— 按考频等级分桶降序（高频 → 中频 → 低频 → 基础）。
    // 用显式下标保序，不依赖 Array.sort 稳定性（兼容老 WebView）：
    //  · 开启艾宾浩斯 / 乱序时，桶内保留到期顺序或乱序结果，不破坏复习节奏；
    //  · 否则桶内再按真题出现次数降序，真正「频率高的先背」。
    if (settings.freqFirst && examFreqReady) {
      const preserve = settings.ebbinghaus || settings.shuffleMode;
      items = items.map((it, i) => ({ it, i })).sort((a, b) => {
        const d = examLevelOf(b.it.term) - examLevelOf(a.it.term);
        if (d !== 0) return d;
        if (preserve) return a.i - b.i;
        return examCountOf(b.it.term) - examCountOf(a.it.term);
      }).map(x => x.it);
    }
    // v2.81.2：例句语境模式下，只保留「有双语例句（优先真题）」的单词，
    // 避免没有例句的词退化成普通英文选中文，失去语境练习的意义
    if (practiceMode === 'sentence') {
      items = items.filter(it => sentenceMap[String(it.term).toLowerCase()]);
    }
    return items;
  }, [learnActiveBook, posFilter, typeFilter, hideMastered, settings.shuffleMode, settings.ebbinghaus, settings.freqFirst, examFreqReady, progress, practiceMode, sentenceMap]);

  // v2.79.0：所选背诵词库的分片状态。「加载中」与「加载失败」是两条互斥路径，
  // 只盯 items.length === 0 会让分片请求失败时永远停在「词库加载中…」。
  // bookDataVersion 由 onBookData() 递增，是这个 useMemo 能感知状态变化的依赖。
  const bookDataLoad = useMemo(() => {
    if (studyBookIds.includes('wrong-words')) return { status: 'ready', reason: '', failedCount: 0 };
    const sel = books.filter(b => studyBookIds.includes(b.id) && !hiddenBookIds.includes(b.id));
    const failed = sel.filter(function (b) {
      return b.total > 0 && (BOOK_DATA_STATE[b.id] === 'error' || !!BOOK_DATA_ERRORS[b.id]);
    });
    // 多本词书同时失败也只汇总成一条提示，不叠加多条
    if (failed.length > 0) {
      return {
        status: 'error',
        reason: BOOK_DATA_ERRORS[failed[0].id] || '词库数据加载失败，请重试',
        failedCount: failed.length,
      };
    }
    const pending = sel.some(function (b) {
      return b.total > 0 && (BOOK_DATA_STATE[b.id] !== 'ready' || !b.items || b.items.length === 0);
    });
    return { status: pending ? 'loading' : 'ready', reason: '', failedCount: 0 };
  }, [books, studyBookIds, hiddenBookIds, bookDataVersion]);

  // 点「重试」：清掉失败标记重新拉分片，界面立刻回到「加载中」
  function handleRetryBookData() {
    const ids = retryBookData();
    if (ids.length > 0) setBookDataVersion(function (v) { return v + 1; });
  }

  // 词库页词汇列表（用于词库浏览，受搜索影响；v2.70.0 用防抖后的搜索词计算）
  const filteredItems = useMemo(() => {
    const q = searchDebounced.trim().toLowerCase();
    // v3.6.3：考点搜索索引命中集（搜「动名词」「后接doing」「介词」等考点/搭配/to do-doing）
    const pointHits = q ? searchPointWords(q) : null;
    let items = libraryActiveBook.items.filter(item => {
      const posOk = posFilter === '全部' || getPosCategory(item.pos) === posFilter;
      const typeOk = typeFilter === '全部' || item.type === typeFilter;
      const baseOk = `${item.term}${item.meaning}${item.pos}`.toLowerCase().includes(q);
      const pointOk = !!(pointHits && pointHits.has(String(item.term || '').toLowerCase()));
      const searchOk = !q || baseOk || pointOk;
      return posOk && typeOk && searchOk;
    });
    // 有搜索词时按相关度排序：最接近的放最前面
    if (q) {
      // 转义正则特殊字符
      const escQ = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 单词边界正则：匹配出现在词首（开头/空格后/连字符后）的搜索词
      const boundaryRe = new RegExp(`(^|\\s|-)${escQ}`, 'i');
      items = items.map(item => {
        const term = (item.term || '').toLowerCase();
        const meaning = (item.meaning || '').toLowerCase();
        let score = 0;

        // === 英文词条匹配（优先级最高）===
        if (term === q) {
          score = 1000; // 完全匹配：搜 abandon → abandon
        } else if (term.startsWith(q)) {
          score = 900;  // 前缀匹配：搜 act → action, active
        } else if (term.includes(q)) {
          // 区分单词边界包含 vs 中间包含
          if (boundaryRe.test(term)) {
            score = 850; // 单词边界包含：搜 care → take care of
          } else {
            score = 800; // 普通包含：搜 act → character
          }
        } else if (pointHits && pointHits.has(term)) {
          // v3.6.3：考点里含英文 to do / doing 等（搜 doing → suggest/worth/allow）
          score = 620;
        }

        // === 中文释义匹配 ===
        if (score === 0) {
          // 去除词性前缀(vt./vi./n./v./adj.等)，按分号和逗号拆分义项
          const defs = meaning
            .split(/[;；]/)
            .map(p => p.replace(/^(vt\.|vi\.|n\.|v\.|a\.|adj\.|adv\.|prep\.|conj\.|pron\.|art\.|num\.|int\.|aux\.|modal\.|abbr\.|\[.*?\])\s*/gi, '').trim())
            .flatMap(p => p.split(/[,，、]/).map(d => d.trim()))
            .filter(Boolean);

          if (defs.some(d => d === q)) {
            score = 750; // 义项完全匹配：搜 放弃 → 放弃
          } else if (defs.some(d => d.startsWith(q))) {
            score = 580; // 义项前缀匹配：搜 放 → 放弃
          } else if (meaning.includes(q)) {
            score = 500; // 释义包含（含词性前缀等）
          } else if (pointHits && pointHits.has(term)) {
            score = 420; // v3.6.3：考点/搭配命中：搜「动名词」「后接doing」「介词」
          } else {
            score = 100; // 仅词性/音标等匹配
          }
        }

        // 额外加分：term 越短越优先（更精确匹配）
        if (term === q || term.startsWith(q) || term.includes(q)) {
          score += Math.max(0, 50 - term.length);
        }

        return { item, score };
      }).sort((a, b) => b.score - a.score).map(x => x.item);
    }
    return items;
  }, [libraryActiveBook, posFilter, typeFilter, searchDebounced]);

  // 背诵页当前单词：使用 learnItems 而非 filteredItems
  const current = learnItems[index % Math.max(learnItems.length, 1)];

  // 锁定当前显示的单词，防止 toggleProgress 改变 filteredItems 导致 UI 判断错误
  const lockedCurrent = useRef(null);
  // 临时回退显示的单词（即使被过滤也能回退看到）
  const [forceShowItem, setForceShowItem] = useState(null);
  // 显示用的当前单词：答题后或闪卡展示释义后使用锁定的单词，防止 toggleProgress 改变 current 导致显示不匹配
  const displayCurrent = forceShowItem || ((selected || showBack) && lockedCurrent.current) || current;
  // v3.1.0 背诵中文义项范围：highfreq 高考频中文 / familiar 熟词生义 / random 随机。
  // 统一入口，题目、选项、判分三处共用同一答案，保证一致。
  const meaningScopeNow = settings.meaningScope || 'highfreq';
  const quizAnswer = (item) => pickSenseForQuiz(item && item.term, item && item.meaning, meaningScopeNow, learnActiveBook && learnActiveBook.id);
  // v3.6.4：题干词性跟随答案义项，而非词条整体 pos（避免「题干 n. / 答案 v.」错配）。
  // 优先查与答案同源的词性表（核心义→CORE_POS_TABLE、生义→FAM_POS_TABLE），
  // random 与缺表时用 posOfSense 在完整义项串里按评分定位，最后回退主词性。
  const quizPos = (item) => {
    if (!item) return '';
    const key = String(item.term || '').toLowerCase().trim();
    let pos = '';
    if (meaningScopeNow === 'familiar') pos = FAM_POS_TABLE[key] || '';
    else if (meaningScopeNow === 'highfreq') pos = CORE_POS_TABLE[key] || '';
    const full = item.meaningFull || item.meaning || '';
    if (!pos) pos = posOfSense(full, quizAnswer(item));
    // v3.6.9：以上都落空时，从完整释义串任意位置提取词性，避免导入词/生僻词词性丢失
    if (!pos) pos = posFromMeaning(full);
    return pos || primaryPos(item.pos);
  };

  // 问题1：4个选项（1正确+3干扰项）—— 根据难度模式选择干扰项策略
  // v2.56.0 修复：答题前后选项刷新（困难模式"选项词汇"与答题选项不一致）。
  // 原因：答题会触发 progress/wrongWords 变化 → 已掌握词库自动重建(books 引用变化)、
  //       learnItems 重算(current 引用变化)，原 deps [books, displayCurrent, current,...]
  //       任何一项变化都会重新 shuffle，生成一套全新的干扰项。
  // 方案：以"显示单词 + 模式 + 难度 + 词库组合"为缓存键（optionsKey），
  //       同一单词在答题期间（含答题后展示选项词汇）绝不重新生成选项。
  const optionsKey = (displayCurrent ? termKey(displayCurrent.term) : '') + '|' + practiceMode + '|' + (settings.difficulty || 'easy') + '|' + learnActiveBook.id + '|' + meaningScopeNow;
  const options = useMemo(() => {
    const item = displayCurrent || current;
    if (!item) return [];
    if (practiceMode === 'flashcard') return [];
    // 从普通词库中抽取干扰项，排除易混/同义/反义/褒贬分类词库
    const normalBooks = books.filter(b =>
      !b.id.includes('synonym') && !b.id.includes('antonym') &&
      !b.id.includes('confused') && !b.id.includes('dual-sentiment') &&
      !b.id.includes('positive') && !b.id.includes('negative')
    );
    const normalWords = normalBooks.flatMap(b => b.items);
    const difficulty = settings.difficulty || 'easy';
    const itemPosCat = getPosCategory(item.pos);

    if (practiceMode === 'cn-to-en') {
      // 中文选英文：用 term 做选项（不存在同义重复的问题）
      const correctTerm = item.term;
      const seenTerms = new Set([correctTerm.toLowerCase()]);
      const pushTerm = (w, out) => {
        if (out.length >= 3) return;
        const t = String(w.term || '').toLowerCase();
        if (!t || t === correctTerm.toLowerCase() || seenTerms.has(t)) return;
        seenTerms.add(t); out.push(w.term);
      };
      let wrong = [];
      if (difficulty === 'hard') {
        const cand = [...findConfusingWords(correctTerm, normalWords), ...findWordFamily(correctTerm, normalWords)]
          .filter(w => w.id !== item.id && w.term);
        for (const w of cand) pushTerm(w, wrong);
        if (wrong.length < 3) for (const w of shuffle(normalWords.filter(w => w.id !== item.id && getPosCategory(w.pos) === itemPosCat))) pushTerm(w, wrong);
      } else {
        const confusingSet = new Set(findConfusingWords(correctTerm, normalWords).map(w => w.term.toLowerCase()));
        const familySet = new Set(findWordFamily(correctTerm, normalWords).map(w => w.term.toLowerCase()));
        const pool = normalWords.filter(w => w.id !== item.id && w.term && !confusingSet.has(w.term.toLowerCase()) && !familySet.has(w.term.toLowerCase()));
        for (const w of shuffle(pool.filter(w => getPosCategory(w.pos) !== itemPosCat))) pushTerm(w, wrong);
        for (const w of shuffle(pool)) pushTerm(w, wrong);
      }
      for (const w of shuffle(normalWords.filter(w => w.id !== item.id))) pushTerm(w, wrong);
      return shuffle([correctTerm, ...wrong]);
    }

    // 英文选中文：选项一律用「核心释义」（短、高频），而不是整条词典释义
    const correctCore = quizAnswer(item);
    const seenCores = [correctCore];
    const picked = [];
    const tryAdd = (w) => {
      if (picked.length >= 3) return;
      if (!w || w.id === item.id) return;
      const c = coreOf(w.term, w.meaning);
      if (!c || c.length < 1) return;
      if (seenCores.some(x => meaningsTooClose(x, c))) return;
      seenCores.push(c);
      picked.push(c);
    };

    // 基础池：有释义、含中文、与正确项不撞
    const basePool = normalWords.filter(w => {
      if (!w.meaning || w.id === item.id || w.term === item.term) return false;
      const c = coreOf(w.term, w.meaning);
      return c && /[\u4e00-\u9fa5]/.test(c) && !meaningsTooClose(correctCore, c);
    });

    if (difficulty === 'hard') {
      // 困难模式：优先同词性、且与正确项共享部分汉字的词（形近义不同），
      // 但必须通过 meaningsTooClose 去重 —— 旧版就是缺这一步，
      // 才出现「放弃」和「放弃，遗弃」同时上屏、两个选项都算对的情况。
      const samePos = basePool.filter(w => getPosCategory(w.pos) === itemPosCat);
      const near = samePos.filter(w => meaningsShareChars(item.meaning, w.meaning));
      for (const w of shuffle(near)) tryAdd(w);
      for (const w of shuffle(samePos)) tryAdd(w);
      for (const w of shuffle(basePool)) tryAdd(w);
    } else {
      // 简单模式：优先不同词性、释义差别大的词
      const far = basePool.filter(w => !meaningsShareChars(item.meaning, w.meaning));
      for (const w of shuffle(far.filter(w => getPosCategory(w.pos) !== itemPosCat))) tryAdd(w);
      for (const w of shuffle(far)) tryAdd(w);
      for (const w of shuffle(basePool)) tryAdd(w);
    }
    // 极端情况（词库很小）仍凑不满 3 个：放宽到「只要字面不同」。
    // 宁可给两条相似的，也不能出现两条一模一样的。
    if (picked.length < 3) {
      for (const w of shuffle(normalWords)) {
        if (picked.length >= 3) break;
        const c = coreOf(w.term, w.meaning);
        if (!c || w.id === item.id) continue;
        if (seenCores.some(x => meaningKey(x) === meaningKey(c))) continue;
        seenCores.push(c);
        picked.push(c);
      }
    }
    return shuffle([correctCore, ...picked]);
  }, [optionsKey]); // v2.56.0: 仅当显示单词/模式/难度/词库变化时重新生成，防止答题后选项刷新

  // 选项 → 单词条目映射（困难模式答题后展示选项词汇，点击跳转该词考点）
  const optionItemMap = useMemo(() => {
    const item = displayCurrent || current;
    if (!item || practiceMode === 'flashcard') return new Map();
    // 从全部词库建索引（普通词库 + 特殊词库都可能有对应词）
    const termIdx = new Map();
    const meaningIdx = new Map();
    books.forEach(b => b.items.forEach(w => {
      if (w.term && !termIdx.has(w.term.toLowerCase())) termIdx.set(w.term.toLowerCase(), w);
      // v3.6.0：选项既可能来自 quizAnswer(w)（依赖义项范围），也可能来自 coreOf(w)（干扰项池），
      // 两种 key 都建索引，否则答题后「其他选项」映射不到条目 → 不显示英文单词、点不动考点。
      const keys = [quizAnswer(w), coreOf(w.term, w.meaning)];
      keys.forEach(function (ck) { if (ck && !meaningIdx.has(ck)) meaningIdx.set(ck, w); });
    }));
    const map = new Map();
    options.forEach(opt => {
      if (practiceMode === 'cn-to-en') {
        if (opt === item.term) { map.set(opt, item); return; }
        const w = termIdx.get(opt.toLowerCase());
        if (w) map.set(opt, w);
      } else {
        if (opt === quizAnswer(item)) { map.set(opt, item); return; }
        const w = meaningIdx.get(opt);
        if (w) map.set(opt, w);
      }
    });
    return map;
  }, [options, books, displayCurrent, current, practiceMode]);

  // 进度统计（按当前词库）
  const progressStats = useMemo(() => {
    const bookItems = activeBook.items;
    const total = bookItems.length;
    const mastered = bookItems.filter(i => progress[termKey(i.term)] === 'mastered').length;
    return { total, mastered, remaining: total - mastered };
  }, [activeBook, progress]);

  // 今日学习统计
  const todayKey = getToday();
  const todayCount = studyLog[todayKey] || 0;
  const streakDays = getStreakDays(studyLog);
  const totalStudyDays = getStudyDays(studyLog);

  /* v3.8.0：把今日进度/目标/连续天数同步给原生，供通知提醒与桌面小组件读取。
     小组件运行在独立进程，读不到 WebView 的 localStorage，必须由桥接同步一份。
     仅在原生 App（window.NativeStudy 存在）时执行；网页端静默跳过。 */
  useEffect(function () {
    try {
      if (isNativeApp && window.NativeStudy && typeof window.NativeStudy.syncStudy === 'function') {
        window.NativeStudy.syncStudy(todayCount, Math.max(1, settings.dailyGoal | 0), streakDays, todayKey);
      }
    } catch (e) {}
  }, [todayCount, streakDays, settings.dailyGoal, todayKey]);

  /* v3.8.0：初始化提醒开关/时间——以原生保存值为准（原生闹钟在 App 被杀后仍保留），
     首次安装或原生无值时回落前端设置并下发一次，保证两端一致。 */
  useEffect(function () {
    if (!isNativeApp || !window.NativeStudy) return;
    try {
      if (typeof window.NativeStudy.reminderEnabled === 'function') {
        const en = !!window.NativeStudy.reminderEnabled();
        const hr = typeof window.NativeStudy.reminderHour === 'function' ? window.NativeStudy.reminderHour() : settings.remindHour;
        const mi = typeof window.NativeStudy.reminderMinute === 'function' ? window.NativeStudy.reminderMinute() : settings.remindMinute;
        if (en !== !!settings.remindEnabled || hr !== settings.remindHour || mi !== settings.remindMinute) {
          setSettings(function (s) { return { ...s, remindEnabled: en, remindHour: hr, remindMinute: mi }; });
        }
      }
    } catch (e) {}
    // 只在首次挂载时读一次原生值，避免与用户操作互相覆盖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateBooks(next) { setBooks(next); saveCustomBooks(next); }

  function switchStudyBook(id) {
    // 错词本与普通词库互斥：选中错词本时只保留错词本，选中普通词库时移除错词本
    if (id === 'wrong-words') {
      if (studyBookIds.includes('wrong-words')) {
        setStudyBookIds(['gaokao-3500']);
        try { localStorage.setItem('gaokao_study_books', 'gaokao-3500'); } catch {}
      } else {
        setStudyBookIds(['wrong-words']);
        try { localStorage.setItem('gaokao_study_books', 'wrong-words'); } catch {}
      }
    } else {
      if (studyBookIds.includes(id)) {
        const next = studyBookIds.filter(x => x !== id && x !== 'wrong-words');
        if (next.length === 0) next.push('gaokao-3500');
        setStudyBookIds(next);
        try { localStorage.setItem('gaokao_study_books', next.join(',')); } catch {}
      } else {
        const next = [...studyBookIds.filter(x => x !== 'wrong-words'), id];
        setStudyBookIds(next);
        try { localStorage.setItem('gaokao_study_books', next.join(',')); } catch {}
      }
    }
    setTypeFilter('全部');
    setIndex(0);
    setSessionCorrect(0);
    setSessionTotal(0);
  }
  function selectAllStudyBooks() {
    // 切换全选/全不选：已全选则重置为核心词库，否则全选
    const visibleIds = books.filter(b => !b.id.includes('confused') && !b.id.includes('dual-sentiment') && !hiddenBookIds.includes(b.id)).map(b => b.id);
    const selectableIds = wrongWords.length > 0 ? [...visibleIds, 'wrong-words'] : visibleIds;
    const isAllSelected = selectableIds.length > 0 && selectableIds.every(id => studyBookIds.includes(id));
    if (isAllSelected) {
      setStudyBookIds(['gaokao-3500']);
      try { localStorage.setItem('gaokao_study_books', 'gaokao-3500'); } catch {}
    } else {
      const allIds = books.map(b => b.id);
      setStudyBookIds(allIds);
      try { localStorage.setItem('gaokao_study_books', allIds.join(',')); } catch {}
    }
    setTypeFilter('全部'); setIndex(0); setSessionCorrect(0); setSessionTotal(0);
  }
  function switchLibraryBook(id) {
    if (libraryBookIds.includes(id)) {
      const next = libraryBookIds.filter(x => x !== id);
      if (next.length === 0) next.push('gaokao-3500');
      setLibraryBookIds(next);
      try { localStorage.setItem('gaokao_library_books', next.join(',')); } catch {}
    } else {
      const next = [...libraryBookIds, id];
      setLibraryBookIds(next);
      try { localStorage.setItem('gaokao_library_books', next.join(',')); } catch {}
    }
    setTypeFilter('全部');
    setIndex(0);
  }
  function selectAllLibraryBooks() {
    // 切换全选/全不选：已全选则重置为核心词库，否则全选
    const selectableIds = books.filter(b => !hiddenBookIds.includes(b.id)).map(b => b.id);
    const isAllSelected = selectableIds.length > 0 && selectableIds.every(id => libraryBookIds.includes(id));
    if (isAllSelected) {
      setLibraryBookIds(['gaokao-3500']);
      try { localStorage.setItem('gaokao_library_books', 'gaokao-3500'); } catch {}
    } else {
      const allIds = books.map(b => b.id);
      setLibraryBookIds(allIds);
      try { localStorage.setItem('gaokao_library_books', allIds.join(',')); } catch {}
    }
    setTypeFilter('全部'); setIndex(0);
  }

  function toggleProgress(item) {
    const key = termKey(item.term);
    const next = { ...progressRef.current };
    if (next[key] === 'mastered') delete next[key];
    else next[key] = 'mastered';
    progressRef.current = next;
    saveProgress(next); // 同步保存，防止 app 快速关闭时丢失
    setProgress(next);
  }

  // 仅标记为已掌握（不切换），用于自动标记掌握功能
  function markAsMastered(item) {
    const key = termKey(item.term);
    if (progressRef.current[key] === 'mastered') return; // 已掌握则不重复设置
    const next = { ...progressRef.current, [key]: 'mastered' };
    progressRef.current = next;
    saveProgress(next); // 同步保存
    setProgress(next);
  }

  // v3.9.2：背诵页三档自评（认识 / 模糊 / 不认识）→ 掌握度、错词本、艾宾浩斯复习调度、今日统计
  // 仅用于背诵；听读页不提供掌握度判定，避免把「磨耳朵输入」与「主动回忆输出」混为一谈。
  const reciteRatedRef = useRef('');
  function rateReciteMastery(level) {
    const c = displayCurrent;
    if (!c || !c.term) return;
    const key = termKey(c.term);
    const mark = index + ':' + key + ':' + level;
    if (reciteRatedRef.current === mark) return;
    reciteRatedRef.current = mark;
    const right = practiceMode === 'cn-to-en' ? c.term : quizAnswer(c);
    const isCorrect = !!selected && selected === right;
    const next = { ...progressRef.current };
    if (level === 'known') {
      // 选择题答错时即使自评「认识」也不直接移除错词，只提升复习等级，防止误点漏词
      if (isCorrect || practiceMode === 'flashcard' || !selected) next[key] = 'mastered';
      else delete next[key];
      if (isCorrect) {
        const old = (wrongWords || []).find(w => termKey(w.term) === key);
        if (old) removeWrongWord(old.id);
      }
    } else {
      delete next[key];
      addWrongWord(c);
    }
    progressRef.current = next;
    saveProgress(next);
    setProgress(next);
    const due = recordEbbinghaus(c.term, isCorrect, level);
    recordStudy(c);
    const label = level === 'known' ? '认识' : (level === 'vague' ? '模糊' : '不认识');
    appTip('已标记「' + label + '」· 下次复习：' + formatReviewDelay(due), '背诵自评');
  }

  // 自动保存进度到 localStorage
  useEffect(() => {
    saveProgress(progress);
  }, [progress]);

  // APP进入后台或关闭时立即保存进度，防止数据丢失
  useEffect(() => {
    const handler = () => { saveProgress(progressRef.current); };
    // v2.96.0：具名函数成对注册/移除，修复 visibilitychange 无法清理的泄漏
    const onVis = () => { if (document.visibilityState === 'hidden') handler(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', handler);
    window.addEventListener('beforeunload', handler);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', handler);
      window.removeEventListener('beforeunload', handler);
    };
  }, []);

  // 音量键翻页功能：背诵页音量上/下翻页，闪卡模式先翻中文再翻页
  const volKeyNavRef = useRef(null);
  volKeyNavRef.current = (direction) => {
    if (section !== 'learn') return;
    if (learnItems.length === 0) return;
    if (practiceMode === 'flashcard' && !showBack) {
      // 闪卡模式未翻面时，音量键先显示中文释义
      if (!lockedCurrent.current) lockedCurrent.current = current;
      setShowBack(true);
      recordStudy(displayCurrent);
    } else {
      // 已翻面或非闪卡模式，音量键翻页
      if (direction === 'up') prevCard();
      else nextCard();
    }
  };

  useEffect(() => {
    window.__volumeKeyNav = (dir) => { volKeyNavRef.current && volKeyNavRef.current(dir); };
    return () => { delete window.__volumeKeyNav; };
  }, []);

  // 通知原生层音量键开关状态
  useEffect(() => {
    if (isNativeApp && window.VolumeKeyNative) {
      window.VolumeKeyNative.setVolumeKeyNavEnabled(!!settings.volumeKeyNav);
    }
  }, [settings.volumeKeyNav]);

  // v2.80.0：护眼模式（暖色低蓝光）——切换 body 上的 eye-care 类，由 CSS 覆盖主题色
  useEffect(() => {
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('eye-care', !!settings.eyeCare);
    }
  }, [settings.eyeCare]);

  // v3.9.0：字号缩放与深色模式同步到 CSS 设计令牌（值持久化在 gaokao_settings）
  useEffect(function () {
    var scale = Math.max(0.9, Math.min(1.15, Number(settings.fontScale) || 1));
    try { document.documentElement.style.setProperty('--byy-font-scale', String(scale)); } catch (e) {}
    try {
      if (settings.darkMode) document.documentElement.setAttribute('data-theme', 'dark');
      else document.documentElement.removeAttribute('data-theme');
    } catch (e) {}
  }, [settings.fontScale, settings.darkMode]);

  // 问题5：重置某词库进度
  async function resetBookProgress(bookId) {
    const book = books.find(b => b.id === bookId);
    if (!book) return;
    if (!await confirmInApp({ title: '重置背诵进度', body: `确定重置「${book.name}」的背诵进度吗？`, danger: true })) return;
    const next = { ...progressRef.current };
    book.items.forEach(item => { delete next[termKey(item.term)]; });
    progressRef.current = next;
    saveProgress(next); // 同步保存
    setProgress(next);
  }

  // 清理不存在的词库引用：从 studyBookIds/libraryBookIds 中移除已删除的词库 id
  function cleanDeletedBookRefs() {
    /* v2.79.0 关键保护：词库数据是异步分片加载的，数据没到位时 builtInBooks 的
       items 全是空数组，若照旧执行"清理不属于任何词库的进度"，会把老用户
       积累的全部掌握记录一次性删干净。所以数据没齐时直接跳过清理。 */
    const dataIncomplete = builtInBooks.some(function (b) { return b.total > 0 && (!b.items || b.items.length === 0); });
    if (dataIncomplete) return { study: 0, library: 0, skipped: true };
    const allBookIds = books.map(b => b.id);
    const beforeStudy = studyBookIds.length;
    const beforeLibrary = libraryBookIds.length;
    // v2.91.0：初中可选词库即便尚未异步恢复进 books，也先放行，避免启动瞬间被误清
    const newStudyIds = studyBookIds.filter(id => allBookIds.includes(id) || id === 'wrong-words' || JUNIOR_BOOK_IDS.includes(id));
    const newLibraryIds = libraryBookIds.filter(id => allBookIds.includes(id) || JUNIOR_BOOK_IDS.includes(id));
    if (newStudyIds.length !== beforeStudy) {
      setStudyBookIds(newStudyIds);
      localStorage.setItem('gaokao_study_books', newStudyIds.join(','));
    }
    if (newLibraryIds.length !== beforeLibrary) {
      setLibraryBookIds(newLibraryIds);
      localStorage.setItem('gaokao_library_books', newLibraryIds.join(','));
    }
    // 清理 progress 中不属于任何词库的残留数据
    const allTerms = new Set();
    books.forEach(b => b.items.forEach(item => allTerms.add(termKey(item.term))));
    const cleanedProgress = {};
    Object.entries(progressRef.current).forEach(([term, val]) => {
      if (allTerms.has(termKey(term))) cleanedProgress[term] = val;
    });
    progressRef.current = cleanedProgress;
    saveProgress(cleanedProgress);
    setProgress(cleanedProgress);
    // 清理错词本中不属于任何词库的残留数据
    setWrongWords(prev => {
      const next = prev.filter(w => allTerms.has(termKey(w.term)));
      if (next.length !== prev.length) saveWrongWords(next);
      return next;
    });
    return { study: beforeStudy - newStudyIds.length, library: beforeLibrary - newLibraryIds.length };
  }

  // v2.69.0：启动时自动清理不存在的词库引用与残留进度（不再依赖手动按钮）
  // v2.79.0：词库数据异步到达，数据就绪后再补跑一次（bookDataVersion 变化时）
  React.useEffect(function () {
    try { cleanDeletedBookRefs(); } catch (e) {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookDataVersion]);

  // 记录今日学习（同时记录具体学了哪些单词）
  function recordStudy(item) {
    const today = getToday();
    setStudyLog(prev => {
      const next = { ...prev, [today]: (prev[today] || 0) + 1 };
      saveStudyLog(next);
      return next;
    });
    // 记录具体学的单词（用于温习功能）
    if (item && item.term) {
      setStudyWordsLog(prev => {
        const dayWords = prev[today] || [];
        // 去重：同一天同一个单词只记录一次
        if (dayWords.some(w => termKey(w.term) === termKey(item.term))) return prev;
        const next = { ...prev, [today]: [...dayWords, { term: item.term, meaning: item.meaning, pos: item.pos, phonetic: item.phonetic, examples: item.examples, corePoints: item.corePoints, allPoints: item.allPoints, source: item.source, frequency: item.frequency }] };
        saveStudyWordsLog(next);
        return next;
      });
    }
  }

  // 使用 ref 确保异步回调中总是调用最新的 nextCard/prevCard
  const nextCardRef = useRef(() => {});
  const prevCardRef = useRef(() => {});
  // v2.96.0：自动跳转定时器 + 令牌。防止延迟窗内连续答题/手动翻页叠加多个定时器导致乱跳。
  const autoJumpTimerRef = useRef(null);
  const autoJumpTokenRef = useRef(0);
  // 记录最近一次回答的单词，用于"上一个"按钮优先回退
  const lastAnsweredRef = useRef(null);
  // 最近答错的单词（term），短时间内不重复出现
  const recentWrongRef = useRef([]);
  const RECENT_WRONG_WINDOW = 20; // 最近20个单词内不重复出现答错的词
  // 最近看到过的单词（term），点击"下一个"/"跳过"后不重复出现
  const recentSeenRef = useRef([]);

  // Bug修复1：切换页面后回来时保持当前单词不变
  const savedLearnTermRef = useRef('');
  // Bug修复2：检测当前单词因 learnItems 重算而意外变化时，重置 showBack/selected
  const prevTermRef = useRef('');

  // 切换词库时清空已看记录
  useEffect(() => {
    recentSeenRef.current = [];
    recentWrongRef.current = [];
  }, [learnActiveBook.id]);

  // Bug修复2：当 current.term 因 learnItems 重算（如标记掌握后）而变化，
  // 但 showBack/selected 仍为 true 时，重置为新单词的初始状态
  // 注意：如果 lockedCurrent 仍有值，说明是 progress 变化导致 learnItems 重算，
  // 而非用户主动切换单词（nextCard/prevCard 会清空 lockedCurrent），此时不应重置
  useEffect(() => {
    const currentTerm = current?.term || '';
    if (prevTermRef.current && prevTermRef.current !== currentTerm) {
      if (!lockedCurrent.current && (showBack || selected)) {
        setShowBack(false);
        setSelected('');
        setForceShowItem(null);
      }
    }
    prevTermRef.current = currentTerm;
  }, [current?.term]);

  // Bug修复1：离开背诵页时保存当前单词，回来时恢复
  useEffect(() => {
    if (section === 'learn' && current?.term) {
      savedLearnTermRef.current = current.term;
    }
  }, [current?.term, section]);

  // 回到背诵页时，如果当前单词不是之前保存的，尝试恢复
  useEffect(() => {
    if (section === 'learn' && savedLearnTermRef.current && learnItems.length > 0) {
      const currentTerm = learnItems[index % Math.max(learnItems.length, 1)]?.term;
      if (currentTerm !== savedLearnTermRef.current) {
        const idx = learnItems.findIndex(it => it.term === savedLearnTermRef.current);
        if (idx !== -1) {
          setIndex(idx);
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  // 自动发音：当当前单词变化时自动朗读（仅在背诵页、未答题时）
  const lastSpokenTermRef = useRef('');
  useEffect(() => {
    if (section !== 'learn') return;
    if (!settings.autoSpeak) return;
    if (!current || !current.term) return;
    if (selected || showBack) return; // 答题中或翻面中不朗读
    const termKey = current.term.toLowerCase();
    if (lastSpokenTermRef.current === termKey) return; // 同一个词不重复朗读
    lastSpokenTermRef.current = termKey;
    speak(current.term, settings.speakRate);
  }, [current, selected, showBack, settings.autoSpeak, section]);

  // 同步 practiceMode 与 settings.mode（设置页修改模式后生效）
  useEffect(() => {
    setPracticeMode(settings.mode || 'en-to-cn');
  }, [settings.mode]);

  // 筛选条件变化时重置词库页显示条数
  useEffect(() => {
    setLibraryLimit(60);
  }, [search, posFilter, typeFilter, libraryActiveBook.id]);

  // 拓展页滚动位置记忆：离开时保存，回来时恢复
  useEffect(() => {
    const prevSection = prevSectionRef.current;
    // 离开拓展页时保存滚动位置
    if (prevSection === 'extend' && section !== 'extend') {
      extendScrollRef.current = window.scrollY;
    }
    // 回到拓展页时恢复滚动位置
    if (prevSection !== 'extend' && section === 'extend') {
      requestAnimationFrame(() => {
        window.scrollTo(0, extendScrollRef.current);
      });
    }
    // 打开温习页时，自动选择最近有学习记录的日期
    if (showReview) {
      const dates = Object.keys(studyWordsLog).filter(d => studyWordsLog[d] && studyWordsLog[d].length > 0).sort().reverse();
      if (dates.length > 0 && !studyWordsLog[reviewDate]) {
        setReviewDate(dates[0]);
        setReviewIndex(0); setReviewShowBack(false); setReviewSelected('');
      }
    }
    prevSectionRef.current = section;
  }, [section, showReview]);

  function nextCard() {
    // v2.96.0：手动/自动翻页都让旧的自动跳转定时器失效，避免叠加乱跳
    if (autoJumpTimerRef.current) { clearTimeout(autoJumpTimerRef.current); autoJumpTimerRef.current = null; }
    autoJumpTokenRef.current++;
    setAutoJumping(false);
    // 把当前单词加入"已看"记录
    if (learnItems.length > 0) {
      const currentItem = learnItems[index % learnItems.length];
      if (currentItem && currentItem.term) {
        const rs = recentSeenRef.current;
        if (!rs.includes(currentItem.term)) rs.push(currentItem.term);
        // 动态窗口：最多保留词库60%且不超过50个
        const maxSeen = Math.min(50, Math.max(3, Math.floor(learnItems.length * 0.6)));
        while (rs.length > maxSeen) rs.shift();
      }
    }

    let nextIdx = (index + 1) % Math.max(learnItems.length, 1);
    // 跳过最近已看和答错的单词，除非所有单词都被跳过了
    if (learnItems.length > 3) {
      const rs = recentSeenRef.current;
      const rw = recentWrongRef.current;
      let tried = 0;
      while (tried < learnItems.length) {
        const item = learnItems[nextIdx];
        // 检查是否所有单词都在"已看"或"答错"列表中
        const allSeenOrWrong = learnItems.every(it => rs.includes(it.term) || rw.includes(it.term));
        if (allSeenOrWrong) break; // 词库内没有新单词了，允许重复
        if (!rs.includes(item.term) && !rw.includes(item.term)) break;
        nextIdx = (nextIdx + 1) % learnItems.length;
        tried++;
      }
    }
    setIndex(nextIdx);
    setShowBack(false); setSelected('');
    lockedCurrent.current = null;
    setForceShowItem(null);
  }

  function prevCard() {
    // 如果存在最近一次回答的单词，优先跳转回该单词（只生效一次）
    if (lastAnsweredRef.current) {
      const { item } = lastAnsweredRef.current;
      // 先尝试在 learnItems 中找到
      const targetIdx = learnItems.findIndex(it => it.term === item.term);
      if (targetIdx !== -1 && targetIdx !== index) {
        setIndex(targetIdx);
        setShowBack(false); setSelected('');
        lockedCurrent.current = null;
        setForceShowItem(null);
        lastAnsweredRef.current = null;
        return;
      }
      // 如果在 learnItems 中找不到（被隐藏已掌握等过滤掉了），
      // 强制临时显示该单词
      setIndex(0); // index 暂时不重要，用 forceShowItem 覆盖显示
      setShowBack(false); setSelected('');
      lockedCurrent.current = null;
      setForceShowItem(item);
      lastAnsweredRef.current = null;
      return;
    }
    setForceShowItem(null);
    setIndex(i => (i - 1 + learnItems.length) % Math.max(learnItems.length, 1));
    setShowBack(false); setSelected('');
    lockedCurrent.current = null;
  }

  nextCardRef.current = nextCard;
  prevCardRef.current = prevCard;

  // 错词本操作
  function addWrongWord(item) {
    const sourceBook = activeBook.name || '未知词库';
    setWrongWords(prev => {
      const existingIdx = prev.findIndex(w => termKey(w.term) === termKey(item.term));
      if (existingIdx !== -1) {
        // 已存在：追加来源词库（去重）
        const existing = prev[existingIdx];
        const sources = existing.sourceBooks || [];
        if (!sources.includes(sourceBook)) {
          const updated = { ...existing, sourceBooks: [...sources, sourceBook] };
          const next = [...prev];
          next[existingIdx] = updated;
          saveWrongWords(next);
          return next;
        }
        return prev;
      }
      // 新错词：记录来源词库
      const next = [...prev, { ...item, wrongAt: Date.now(), sourceBooks: [sourceBook] }];
      saveWrongWords(next);
      return next;
    });
  }

  function removeWrongWord(itemId) {
    setWrongWords(prev => {
      const next = prev.filter(w => w.id !== itemId);
      saveWrongWords(next);
      return next;
    });
  }

  async function clearWrongWords() {
    if (!await confirmInApp({ title: '清空错词本', body: '确定清空错词本吗？', danger: true })) return;
    setWrongWords([]);
    saveWrongWords([]);
  }

  // 数据备份：导出所有 localStorage 数据为 JSON 文件
  async function exportData() {
    // v2.48.0: 导出全部 localStorage，不再使用硬编码列表，避免遗漏数据
    const data = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k);
      if (v !== null) data[k] = v;
    }
    // 写入备份版本标记，恢复时可识别来源版本并做兼容处理
    data._backup_version = APP_VERSION;
    data._backup_app = 'gaokao-vocab';
    const totalKeys = Object.keys(data).length;
    const jsonStr = JSON.stringify(data, null, 2);
    const fileName = `gaokao-backup-${new Date().toISOString().slice(0,10)}.json`;
    const dirName = '高考词汇备份';

    // APP端：保存到 Documents/高考词汇备份/ 目录，方便查找
    if (isNativeApp) {
      // v2.76.0：用户选过自定义保存目录时优先写那里（目录由「听读 → MP3 → 保存目录」设置）
      try {
        if (window.NativeSaver && window.NativeSaver.hasDir && window.NativeSaver.hasDir()) {
          var sp = window.NativeSaver.saveText ? String(window.NativeSaver.saveText(jsonStr, fileName) || '') : '';
          if (sp) {
            appTip('数据已备份（共 ' + totalKeys + ' 项）！\n\n保存位置：' + sp + '\n\n该文件可用来在换设备或重装后恢复全部学习数据。', '备份完成');
            return;
          }
        }
      } catch (e) {}
      try {
        // 先确保目录存在（已存在则忽略错误）
        try { await Filesystem.mkdir({ path: dirName, directory: Directory.Documents }); } catch {}
        const result = await Filesystem.writeFile({
          path: `${dirName}/${fileName}`,
          data: jsonStr,
          directory: Directory.Documents,
          encoding: Encoding.UTF8
        });
        const uri = result.uri || '';
        const msg = `数据已备份（共 ${totalKeys} 项）！\n\n保存位置：Documents/${dirName}/${fileName}\n${uri ? '\n完整路径：' + uri : ''}\n\n打开手机"文件管理器" → "Documents" → "高考词汇备份" 即可找到。`;
        appTip(msg);
        return;
      } catch (e) {
        // Filesystem 失败时回退到浏览器下载
        console.warn('[Backup] Filesystem failed:', e);
        const blob = new Blob([jsonStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = fileName; a.click();
        URL.revokeObjectURL(url);
        appTip(`数据已备份（文件名：${fileName}）\n\n保存到下载目录。如需指定位置，请授予存储权限后重试。\n失败原因：${e.message}`);
        return;
      }
    }
    // 网页端：浏览器下载
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fileName; a.click();
    URL.revokeObjectURL(url);
    appTip(`数据已备份（共 ${totalKeys} 项）！文件名为 ${fileName}\n\n保存位置：浏览器"下载"文件夹\n请将此文件保存到安全位置，换设备或更新时可恢复。`);
  }

  // v2.51.0 统一数据恢复函数：恢复所有 localStorage 键，并统计实际数据条数
  function restoreAllData(data) {
    let count = 0;
    let totalItems = 0;
    let breakdown = [];
    let skipped = [];
    const labels = {
      'gaokao_progress': '学习进度', 'gaokao_wrong_words': '错词本', 'gaokao_study_log': '每日学习记录',
      'gaokao_settings': '应用设置', 'gaokao_study_books': '学习词库', 'gaokao_library_books': '词库选择',
      'gaokao_hide_mastered': '隐藏已掌握', 'gaokao_first_use': '首次使用日期',
      'gaokao_practice_mode': '背诵模式', 'gaokao_hidden_books': '隐藏词库', 'gaokao_study_words_log': '学习单词记录',
      'gaokao_downloaded': '下载缓存', 'gaokao_avatar': '头像', 'customBooks': '自定义词库',
      'customSpelling': '自定义拼写', 'aiImportConfig': '旧版AI配置（已废弃）', 'gaokao_mastered_words': '已掌握单词',
    };
    // 不恢复的键：版本标记、公告等应由当前版本控制，避免旧备份覆盖新版本状态
    const SKIP_KEYS = new Set(['gaokao_dismissed_version', '_backup_version', '_backup_app']);
    Object.entries(data).forEach(([k, v]) => {
      if (SKIP_KEYS.has(k)) { skipped.push(k); return; }
      const val = typeof v === 'string' ? v : JSON.stringify(v);
      // 校验设置类数据必须是合法 JSON 对象，否则跳过避免新版本崩溃
      if (k === 'gaokao_settings') {
        try {
          const p = JSON.parse(val);
          if (!p || typeof p !== 'object') { skipped.push(k); return; }
        } catch { skipped.push(k); return; }
      }
      try {
        localStorage.setItem(k, val);
      } catch (e) {
        skipped.push(k + '(存储失败)');
        return;
      }
      count++;
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed) && parsed.length > 0) {
          totalItems += parsed.length;
          breakdown.push(`  • ${labels[k] || k}：${parsed.length} 条`);
        } else if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          const n = Object.keys(parsed).length;
          totalItems += n;
          breakdown.push(`  • ${labels[k] || k}：${n} 条`);
        }
      } catch { /* 非JSON值，跳过统计 */ }
    });
    return { count, totalItems, breakdown, skipped };
  }

  // 数据恢复：从 JSON 文件导入所有数据
  async function importData() {
    const dirName = '高考词汇备份';
    // APP端：扫描多个可能的备份目录
    if (isNativeApp) {
      const allFound = []; // { name, path, directory, label }

      // 搜索路径列表：兼容新旧版本的多个可能备份位置
      const searchPaths = [
        { path: dirName, directory: Directory.Documents, label: `Documents/${dirName}` },
        { path: '背群英备份', directory: Directory.Documents, label: 'Documents/背群英备份' },
        { path: '', directory: Directory.Documents, label: 'Documents' },
        { path: '', directory: Directory.Downloads, label: 'Downloads' },
      ];

      for (const sp of searchPaths) {
        try {
          const result = await Filesystem.readdir({ path: sp.path, directory: sp.directory });
          const jsonFiles = (result.files || [])
            .filter(f => f.name.endsWith('.json') && (
              f.name.includes('gaokao') ||
              f.name.includes('backup') ||
              f.name.includes('备份') ||
              f.name.includes('背群英')
            ))
            .map(f => ({
              name: f.name,
              path: sp.path ? `${sp.path}/${f.name}` : f.name,
              directory: sp.directory,
              label: sp.label
            }));
          allFound.push(...jsonFiles);
        } catch (e) {
          // 目录不存在则跳过
        }
      }

      // 去重
      const seen = new Set();
      const uniqueFiles = allFound.filter(f => {
        const key = `${f.directory}/${f.path}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).sort((a, b) => b.name.localeCompare(a.name));

      if (uniqueFiles.length > 0) {
        const list = uniqueFiles.map((f, i) => `${i + 1}. ${f.name}  (${f.label})`).join('\n');
        const choice = await promptInApp({ title: '选择备份文件',
          body: `找到以下备份文件（共 ${uniqueFiles.length} 个）：\n\n${list}\n\n请输入序号选择要恢复的文件：\n  • 输入数字序号 → 从对应文件恢复\n  • 输入 0 → 手动选择其他文件\n  • 留空 → 取消`,
          placeholder: '输入序号，留空取消' });
        if (choice === null || choice.trim() === '') return;
        const choiceStr = choice.trim();

        // 输入 0 表示手动选择
        if (choiceStr === '0') {
          // 继续往下走，用文件选择器
        } else {
          const idx = parseInt(choiceStr) - 1;
          if (isNaN(idx) || idx < 0 || idx >= uniqueFiles.length) { appTip('序号无效'); return; }
          try {
            const fileContent = await Filesystem.readFile({
              path: uniqueFiles[idx].path,
              directory: uniqueFiles[idx].directory,
              encoding: Encoding.UTF8
            });
            const data = JSON.parse(fileContent.data);
            if (!data || typeof data !== 'object') throw new Error('文件格式错误');
            const result = restoreAllData(data);
            const skipMsg = result.skipped.length > 0 ? `\n\n已跳过 ${result.skipped.length} 项（版本标记/无效数据）：${result.skipped.join('、')}` : '';
            appTip(`✅ 成功从 ${uniqueFiles[idx].name} 恢复 ${result.count} 个存储项，共 ${result.totalItems} 条数据！\n\n数据明细：\n${result.breakdown.join('\n')}${skipMsg}\n\n页面即将刷新。`);
            window.location.reload();
            return;
          } catch (err) {
            appTip('读取文件失败：' + err.message + '\n\n将切换到手动选择模式。');
            // 失败则回退到手动选择
          }
        }
      } else {
        const goManual = await confirmInApp({ title: '未找到备份文件',
          body: '未自动找到备份文件。\n\n' +
          '可能的原因：\n' +
          '1. 备份文件在其他文件夹中\n' +
          '2. 旧版本备份位置不同\n' +
          '3. 文件被移动或删除\n\n' +
          '是否手动选择备份文件？' });
        if (!goManual) return;
      }
    }
    // 网页端 / 手动选择模式：让用户选择文件
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = ev => {
        try {
          const data = JSON.parse(ev.target.result);
          if (!data || typeof data !== 'object') throw new Error('文件格式错误');
          const result = restoreAllData(data);
          const skipMsg = result.skipped.length > 0 ? `\n\n已跳过 ${result.skipped.length} 项（版本标记/无效数据）：${result.skipped.join('、')}` : '';
          appTip(`✅ 成功从「${file.name}」恢复 ${result.count} 个存储项，共 ${result.totalItems} 条数据！\n\n数据明细：\n${result.breakdown.join('\n')}${skipMsg}\n\n页面即将刷新。`);
          window.location.reload();
        } catch (err) {
          appTip('恢复失败：' + err.message + '\n\n请确认选择的是背群英备份文件（.json 格式）。');
        }
      };
      reader.readAsText(file);
    };
    input.click();
  }

  function handleSelect(option) {
    if (!lockedCurrent.current) lockedCurrent.current = current;
    const c = lockedCurrent.current;
    setSelected(option);
    setSessionTotal(t => t + 1);
    // 记录最近一次回答的单词（用于"上一个"回退）
    lastAnsweredRef.current = { item: c, index };
    const right = practiceMode === 'cn-to-en' ? c.term : quizAnswer(c);
    const isCorrect = option === right;
    // v2.80.0：答题音效（正确/错误分开，可在设置里开关与切换）
    if (settings.soundEnabled) playAnswerSfx(isCorrect, settings.soundCorrect, settings.soundWrong);
    // v2.80.0：艾宾浩斯记忆法（记录本次作答，更新下次复习时间）
    if (settings.ebbinghaus) recordEbbinghaus(c.term, isCorrect);
    // 错词本模式下，答对不自动掌握也不自动跳转（优先级最高）
    const isWrongWordBook = currentBookIds.includes('wrong-words');
    if (isCorrect) {
      setSessionCorrect(co => co + 1);
      recordStudy(c);
      // 自动标记已掌握（仅非错词本模式，且开关开启且当前未标记）
      if (!isWrongWordBook && settings.autoMaster && progress[termKey(c.term)] !== 'mastered') {
        markAsMastered(c);
      }
      if (!isWrongWordBook && settings.autoJump) {
        setAutoJumping(true);
        // v2.96.0：先清掉可能残留的旧定时器，再发放新令牌
        if (autoJumpTimerRef.current) { clearTimeout(autoJumpTimerRef.current); autoJumpTimerRef.current = null; }
        const myToken = ++autoJumpTokenRef.current;
        autoJumpTimerRef.current = setTimeout(() => {
          autoJumpTimerRef.current = null;
          if (myToken !== autoJumpTokenRef.current) return;  // 已被更新的答题/手动翻页作废
          nextCardRef.current();  // 使用 ref 确保调用最新版本
          setAutoJumping(false);
        }, settings.autoJumpDelay || 1500);
      }
    } else {
      // 答错：加入错词本（错词本模式下不重复添加）
      if (!isWrongWordBook) addWrongWord(c);
      // 记录到最近答错列表，短时间内不重复出现
      const rw = recentWrongRef.current;
      rw.push(c.term);
      if (rw.length > RECENT_WRONG_WINDOW) rw.shift();
    }
  }

  async function createBook() {
    const name = await promptInApp({ title: '新建词库', body: '请输入词库名称', defaultValue: '我的高考词库', placeholder: '词库名称' });
    if (!name) return;
    const nb = { id: `book-${Date.now()}`, name, editable: true, items: [] };
    updateBooks([...books, nb]); switchLibraryBook(nb.id); setSection('library');
  }

  // v3.4.0 词库重命名：内置 / 可选下载 / 自定义词库均可改名。
  // 自定义词库名存 customBooks；内置与可选词库名存 BOOK_NAME_OVERRIDE_KEY（重启后 loadBooks 应用）。
  async function renameBookById(id) {
    var target = books.find(function (b) { return b.id === id; });
    if (!target) return;
    const name = await promptInApp({ title: '重命名词库', body: '给词库起一个新名字', defaultValue: target.name, placeholder: '新名称' });
    var finalName = String(name || '').trim();
    if (!finalName || finalName === target.name) return;
    if (target.editable) {
      updateBooks(books.map(function (b) { return b.id === id ? Object.assign({}, b, { name: finalName }) : b; }));
    } else {
      // 原地改运行时对象，保持与 _bookById / builtInBooks 的引用一致
      if (_bookById[id]) _bookById[id].name = finalName;
      var ov = getBookNameOverrides(); ov[id] = finalName;
      try { localStorage.setItem(BOOK_NAME_OVERRIDE_KEY, JSON.stringify(ov)); } catch (e) {}
      setBooks(books.slice());
    }
    appTip('词库已重命名为「' + finalName + '」', '重命名成功');
  }
  async function renameBook() { if (activeBook) return renameBookById(activeBook.id); }

  async function deleteBook() {
    if (!activeBook.editable) return appTip('内置词库不能删除');
    if (!await confirmInApp({ title: '删除词库', body: `确定删除词库「${activeBook.name}」？`, danger: true })) return;
    const next = books.filter(b => b.id !== activeBook.id);
    updateBooks(next);
    setStudyBookIds(['gaokao-3500']); try { localStorage.setItem('gaokao_study_books', 'gaokao-3500'); } catch {}
    setLibraryBookIds(['gaokao-3500']); try { localStorage.setItem('gaokao_library_books', 'gaokao-3500'); } catch {}
  }

  async function deleteItem(itemId) {
    if (!activeBook.editable) return;
    if (!await confirmInApp({ title: '删除词条', body: '确定删除？', danger: true })) return;
    updateBooks(books.map(b => b.id === activeBook.id ? { ...b, items: b.items.filter(i => i.id !== itemId) } : b));
    setIndex(0);
  }

  // v3.1.0 按考频汇编新词库：扫描全部词库（内置 + 用户导入），按自定义真题次数阈值筛选，
  // 生成一本新词库。阈值无档位限制，纯数字输入；次数为真实语料统计，未收录词（联网参考/0次）不纳入。
  function compileFreqBook() {
    if (!examFreqReady) { setFreqCompileMsg('考频数据尚未加载完成，请稍候再试'); return; }
    var th = parseInt(freqThreshold, 10);
    if (!isFinite(th) || th < 0) { setFreqCompileMsg('请输入 ≥0 的整数次数阈值'); return; }

    // v3.3.0 自选具体词库：scope=custom 时只用用户勾选的词库；否则全部/背诵词库
    var srcBooks;
    if (freqScope === 'custom') {
      srcBooks = books.filter(function (b) { return freqSelectedIds.indexOf(b.id) >= 0; });
      if (!srcBooks.length) { setFreqCompileMsg('请先在下方勾选至少一个要汇编的词库'); return; }
    } else if (freqScope === 'study') {
      srcBooks = books.filter(function (b) { return studyBookIds.indexOf(b.id) >= 0; });
    } else {
      srcBooks = books.slice();
    }

    // 去重：同一 term 在所有选中词库里只取信息最全的那条
    var byTerm = {};
    srcBooks.forEach(function (b) {
      (b.items || []).forEach(function (it) {
        var k = termKey(it.term);
        if (!k) return;
        var prev = byTerm[k];
        if (!prev) { byTerm[k] = it; return; }
        var score = function (x) { return (x.meaningFull || x.meaning || '').length + (x.corePoints || []).length * 10 + (x.examples || []).length * 3; };
        if (score(it) > score(prev)) byTerm[k] = it;
      });
    });
    var picked = [];
    Object.keys(byTerm).forEach(function (k) {
      var f = getExamFreq(byTerm[k].term);
      // 只用真实语料次数（basis=corpus），联网参考/未覆盖词计次为0，不冒充真题次数
      if (f && f.basis === 'corpus' && f.count >= th) picked.push(byTerm[k]);
    });
    if (!picked.length) { setFreqCompileMsg('所选词库中没有单词达到 ≥' + th + ' 次的真题考频，试试降低阈值或换选词库'); return; }
    picked.sort(function (a, b) { return examCountOf(b.term) - examCountOf(a.term); });

    // v3.3.0 用户自定义命名：留空时用默认名，不阻断
    var name = String(freqBookName || '').trim() || ('高考真题≥' + th + '次词库(' + picked.length + '词)');
    var items = picked.map(function (it, i) {
      return Object.assign({}, it, {
        id: 'freqbook-' + Date.now() + '-' + i + '-' + termKey(it.term),
        meaning: freqTrim ? trimToExamSenses(it.term, it.meaningFull || it.meaning) : (it.meaningFull || it.meaning),
        sourceBooks: [it.source || '汇编']
      });
    });
    var nb = { id: 'book-' + Date.now(), name: name, editable: true, items: items };
    updateBooks([...books, nb]);
    setFreqCompileMsg('已汇编「' + name + '」：从 ' + srcBooks.length + ' 本所选词库中筛出 ' + items.length + ' 个真题出现 ≥' + th + ' 次的单词，已按考频降序排列');
    try {
      setLibraryBookIds(function (prev) { return prev.indexOf(nb.id) >= 0 ? prev : [...prev, nb.id]; });
      localStorage.setItem('gaokao_library_books', JSON.stringify((() => {
        var cur = []; try { cur = JSON.parse(localStorage.getItem('gaokao_library_books') || '[]'); } catch (e) {}
        return cur.indexOf(nb.id) >= 0 ? cur : [...cur, nb.id];
      })()));
    } catch (e) {}
    // v3.3.0 创建成功明确提示（应用内弹窗，不用系统原生弹窗）
    confirmInApp({
      title: '汇编完成',
      body: '已创建新词库「' + name + '」\n\n单词数：' + items.length + ' 个\n真题阈值：≥' + th + ' 次\n来源词库：' + srcBooks.length + ' 本\n排序：按真题考频从高到低\n\n可在「词库管理 / Library」中找到它。',
      okText: '知道了', cancelText: '关闭'
    });
  }

  // 导入后关联词检索：内置算法即时完成，联网数据异步补全。
  // v2.86.0：全程不需要用户提供任何配置，也不调用任何大模型。
  async function autoCheckFamilyAfterImport(newItems) {
    // 免密钥联网补全（异步、不阻塞）：考频等级 + 近义/反义/语义关联
    if (settings.netEnrich !== false) {
      runNetEnrichFor(newItems, '导入词联网补全');
    }
    // 内置算法：同源词族 + 易混词，分片让出主线程（导入后更保守，不抢首屏）
    setFamilyCheckStatus('正在用内置算法检索同源词族与易混词...');
    setFamilyChecking(true);
    familyCheckAbortRef.current = false;
    try {
      const allItems = books.flatMap(b => b.items);
      const result = await autoTagWordFamily(newItems, allItems, (cur, total, word) => {
        setFamilyCheckStatus(`内置检索中 ${cur}/${total}${word ? '：' + word : ''}`);
      }, { shouldAbort: () => familyCheckAbortRef.current, timeBudgetMs: 8 });
      setFamilyCheckStatus(result.aborted
        ? `已取消：已处理 ${result.totalChecked} 个单词，结果已保存`
        : `内置算法检索完成：${result.totalChecked} 个单词，${result.totalFound} 个有同源词族、${result.totalConfusing} 个有易混词`);
    } catch (e) {
      setFamilyCheckStatus('关联词检索失败：' + e.message);
    } finally {
      setFamilyChecking(false);
      familyCheckAbortRef.current = false;
    }
  }

  // 手动触发：用内置算法检索当前词库所有单词的同源词族与易混词
  async function runManualFamilyCheck() {
    // v2.95.0：检索中再次点击 = 取消（分片循环会在下一个让出点退出）
    if (familyChecking) {
      familyCheckAbortRef.current = true;
      setFamilyCheckStatus('正在取消检索…');
      return;
    }
    const itemsToCheck = libraryActiveBook.items;
    if (!itemsToCheck.length) { setFamilyCheckStatus('当前词库没有单词'); return; }

    familyCheckAbortRef.current = false;
    setFamilyChecking(true);
    setFamilyCheckStatus('正在用内置算法检索关联词和易混词...');
    try {
      const allItems = books.flatMap(b => b.items);
      const result = await autoTagWordFamily(itemsToCheck, allItems, (cur, total, word) => {
        setFamilyCheckStatus(`内置检索中 ${cur}/${total}${word ? '：' + word : ''}`);
      }, { shouldAbort: () => familyCheckAbortRef.current, timeBudgetMs: 12 });
      if (result.aborted) {
        setFamilyCheckStatus(`已取消：已处理 ${result.totalChecked} 个单词，结果已保存，可再次点击继续`);
      } else if (result.truncated) {
        setFamilyCheckStatus(`已完成前 ${result.totalChecked} 个单词（${result.totalFound} 个有同源词族、${result.totalConfusing} 个有易混词），可再次点击继续`);
      } else {
        setFamilyCheckStatus(`内置算法检索完成：${result.totalChecked} 个单词，${result.totalFound} 个有同源词族、${result.totalConfusing} 个有易混词`);
      }
    } catch (e) {
      setFamilyCheckStatus('检索失败：' + e.message);
    } finally {
      setFamilyChecking(false);
      familyCheckAbortRef.current = false;
    }
  }

  // v2.85.0：免密钥联网补全 —— 给内置真题表未收录的词补关联词与考频等级
  // 只在开关开启时由「导入完成 / 手动按钮」触发；失败静默降级，不阻塞背诵
  async function runNetEnrichFor(items, label) {
    if (netEnriching) return;
    setNetEnriching(true);
    setNetEnrichStatus('正在联网补全关联词与考频…');
    try {
      const result = await batchNetEnrich(items, (cur, total, word) => {
        setNetEnrichStatus(`联网补全中 ${cur}/${total}：${word}`);
      });
      const cached = netCacheSize();
      setNetCacheCount(cached);
      if (result.total === 0) {
        setNetEnrichStatus(`${label}完成：当前没有需要补全的词（内置词已有真题数据，其余均已缓存）`);
      } else {
        setNetEnrichStatus(`${label}完成：检查 ${result.total} 个词，成功补全 ${result.ok} 个；本机已缓存 ${cached} 词，离线可用`);
      }
      try { _emitBookData(); } catch (e) {}   // 立即刷新徽标 / 详情页
    } catch (e) {
      setNetEnrichStatus('联网补全未完成：' + (e && e.message ? e.message : '网络不可用') + '（不影响原有功能，可稍后重试）');
    } finally {
      setNetEnriching(false);
    }
  }

  async function clearNetEnrichCache() {
    if (netEnriching) return;
    clearNetCache();
    setNetCacheCount(0);
    setNetEnrichStatus('已清除联网缓存；下次导入或手动补全时重新获取（内置真题数据不受影响）');
  }

  async function handleFile(file) {
    if (!file) { setImportStatus('未选文件'); return; }
    try {
      setLastFile(file);
      setImportStatus('读取中…');
      setImportStep('input');
      const text = await readFileText(file);
      setImportText(text);
      if (!text || !String(text).trim()) { setImportStatus('未读到内容'); return; }
      setImportStatus(`已读取 ${file.name}，点「解析词表」查看。`);
    } catch (e) { setImportStatus(`读取失败：${e && e.message ? e.message : e}`); }
  }

  /* 步骤②：内置算法解析 + 缺中文按内置词库补全，展示给用户确认 */
  function previewImport() {
    const src = String(importText || '');
    if (!src.trim()) { setImportStatus('请先给出数据'); return; }
    let items = [];
    try { items = parseImportedText(src, 'word') || []; }
    catch (e) { setImportStatus('解析失败：' + e.message); return; }
    if (!items.length) { setImportStatus('未识别到单词，请按「英文 中文」分行'); return; }
    // 中文缺失 → 用内置词库补全，并标注来源
    let filled = 0;
    const enriched = items.map(function (it) {
      const item = Object.assign({}, it);
      const miss = !item.meaning || item.meaning === '请补充中文意思';
      if (miss) {
        const hit = findWordInBank(item.term);
        const extra = hit ? getShortMeaning(hit.meaning) : extraWordInfo(item.term);
        if (extra) {
          item.meaning = typeof extra === 'string' ? extra : (extra.meaning || '');
          item._filled = true;
          filled++;
        }
      }
      return item;
    });
    setImportParsed(enriched);
    setImportFilled(filled);
    setImportStep('preview');
    const dup = parseImportedText.lastDupCount || 0;
    setImportStatus(`解析 ${enriched.length} 词${filled ? `，${filled} 个补全中文` : ''}${dup ? `，合并重复 ${dup}` : ''}`);
  }

  /* 步骤③：确认创建词库（用户命名）并写入 */
  function confirmImport() {
    const items = (importParsed || []).map(function (it) {
      const copy = Object.assign({}, it);
      delete copy._filled; // 去掉预览临时标记，不写进词库
      return copy;
    });
    if (!items.length) { setImportStatus('无可导入单词'); return; }
    const name = String(importName || '').trim() || `导入词库-${new Date().toLocaleDateString()}`;
    // 始终按用户确认创建新词库
    const nb = { id: `book-${Date.now()}`, name, editable: true, items };
    updateBooks([...books, nb]);
    setImportTargetBookId(nb.id);
    setImportStep('done');
    setImportStatus(`已建「${name}」导入 ${items.length} 词`);
    autoCheckFamilyAfterImport(items);
    appTip(`已建「${name}」导入 ${items.length} 词`, '成功');
  }

  // 反馈通过 Gitee Issues 提交（仅APP使用）
  async function submitFeedback() {
    if (!feedbackText.trim()) { setFeedbackStatus('请填写反馈内容'); return; }
    setFeedbackStatus('提交中...');
    const title = `[${feedbackType === 'suggest' ? '建议' : 'bug'}] ${feedbackText.slice(0, 30)}...`;
    const body = `反馈类型: ${feedbackType}\n版本: v${APP_VERSION}\n内容: ${feedbackText}\n时间: ${new Date().toLocaleString()}`;

    // 从服务端获取 feedbackToken，然后创建 Gitee Issue
    try {
      let serverData = null;

      // 方式1: jsdelivr CDN（国内最快）
      try {
        const cdnResp = await fetch('https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/app-update.json?_t=' + Date.now());
        if (cdnResp.ok) serverData = await cdnResp.json();
      } catch (e) { /* CDN 失败 */ }

      // 方式2: Gitee raw URL
      if (!serverData || !serverData.feedbackToken) {
        try {
          const rawResp = await fetch(UPDATE_SERVER_RAW + '?_t=' + Date.now());
          if (rawResp.ok) serverData = await rawResp.json();
        } catch (e) { /* raw 失败 */ }
      }

      // 方式3: 尝试 Gitee API（base64 解码）
      if (!serverData || !serverData.feedbackToken) {
        try {
          const apiResp = await fetch(UPDATE_SERVER_API + '&_t=' + Date.now());
          if (apiResp.ok) {
            const apiResult = await apiResp.json();
            if (apiResult.content && apiResult.encoding === 'base64') {
              const decoded = decodeURIComponent(escape(atob(apiResult.content)));
              serverData = JSON.parse(decoded);
            }
          }
        } catch (e) { /* API 失败 */ }
      }

      if (!serverData || !serverData.feedbackToken) {
        setFeedbackStatus('⚠️ 反馈服务暂不可用，请稍后再试');
        return;
      }

      const issueResp = await fetch('https://gitee.com/api/v5/repos/xdbzys/app/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_token: serverData.feedbackToken, title, body, labels: ['用户反馈'] })
      });

      if (issueResp.ok) {
        setFeedbackStatus('✅ 提交成功！感谢你的反馈');
        setFeedbackText('');
        setTimeout(() => { setShowFeedback(false); setFeedbackStatus(''); }, 1500);
      } else {
        const err = await issueResp.json().catch(() => ({}));
        setFeedbackStatus(`提交失败: ${err.message || issueResp.status}`);
      }
    } catch (e) {
      console.error('[Feedback] Error:', e);
      setFeedbackStatus('网络错误，请检查网络后重试');
    }
  }

  // 版本更新检查：优先使用 raw 直链，失败则回退到 API
  // silent 模式：静默检查，发现更新后自动下载APK，下载完成后弹出安装提示
  async function checkCloudUpdate(silent = false) {
    setCheckingUpdate(true);
    setUpdateInfo(null);
    if (!silent) {
      const nc0 = nativePkgVersionCode();
      setCloudStatus('正在检查更新…（本机 v' + (nativePkgVersionName() || APP_VERSION) + ' / code ' + (nc0 > 0 ? nc0 : APP_VERSION_CODE) + '）');
    }

    async function fetchFromRaw() {
      const url = `${UPDATE_SERVER_RAW}?_t=${Date.now()}`;
      console.log('[Update] Trying raw URL:', url);
      // 使用 redirect: 'follow' 确保 WebView 跟随 302 重定向
      const resp = await fetch(url, { cache: 'no-store', redirect: 'follow', headers: { 'Accept': 'application/json, text/plain, */*' } });
      if (!resp.ok) throw new Error(`raw 连接失败（HTTP ${resp.status}）`);
      return await resp.json();
    }

    async function fetchFromApi() {
      const url = `${UPDATE_SERVER_API}&_t=${Date.now()}`;
      console.log('[Update] Trying API URL:', url);
      // 添加浏览器标准 headers 避免 Gitee WAF 拦截 WebView 请求
      const resp = await fetch(url, {
        cache: 'no-store',
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        }
      });
      if (!resp.ok) throw new Error(`API 连接失败（HTTP ${resp.status}）`);
      const apiData = await resp.json();
      if (apiData.content && apiData.encoding === 'base64') {
        const decoded = decodeURIComponent(escape(atob(apiData.content)));
        return JSON.parse(decoded);
      } else if (apiData.versionCode) {
        return apiData;
      }
      throw new Error('API 数据格式无法识别');
    }

    try {
      let data;
      // v2.73.0：清单同时从三个源取，选 versionCode 最大的那份。
      // 旧逻辑"第一个成功就用"，一旦该源（jsDelivr 对 @master 缓存最长 12 小时）
      // 还停在上一版，就会把「有新版本」判成「已是最新」，更新入口永远点不动。
      const manifestUrls = [
        `https://xdbzys.github.io/gaokao-vocab/app-update.json?_t=${Date.now()}`,
        `${UPDATE_SERVER_RAW}?_t=${Date.now()}`,
        `https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/app-update.json?_t=${Date.now()}`,
      ];
      const fetched = await Promise.all(manifestUrls.map(async (u) => {
        try {
          console.log('[Update] Trying', u);
          // v2.91.0：单源挂起曾让 Promise.all 永远不落地，「检查更新」一直转圈 → 无法更新
          const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
          const to = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 6000) : null;
          let r;
          try {
            r = await fetch(u, { cache: 'no-store', redirect: 'follow', signal: ctrl ? ctrl.signal : undefined });
          } finally { if (to) clearTimeout(to); }
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const j = await r.json();
          if (!j || typeof j.versionCode !== 'number') throw new Error('bad manifest');
          return j;
        } catch (e) {
          console.warn('[Update] source failed:', u, e.message);
          return null;
        }
      }));
      const good = fetched.filter(Boolean);
      if (good.length) {
        good.sort((a, b) => b.versionCode - a.versionCode);
        data = good[0];
        console.log('[Update] manifest picked:', data.version, data.versionCode, 'of', good.length, 'sources');
      } else {
        // 三源全失败：最后尝试 Gitee API（base64）
        try {
          data = await fetchFromApi();
          console.log('[Update] API fallback success:', data);
        } catch (apiErr) {
          console.warn('[Update] API failed:', apiErr.message);
          throw new Error('检查更新失败，请检查网络连接后重试');
        }
      }

      if (typeof data.versionCode !== 'number') {
        throw new Error(`versionCode 无效: ${data.versionCode}`);
      }

      console.log('[Update] Local versionCode:', APP_VERSION_CODE, 'Remote:', data.versionCode);
      const nativeCode = nativePkgVersionCode();
      const nativeName = nativePkgVersionName();
      console.log('[Update] Installed package versionCode:', nativeCode, nativeName);

      // v3.4.1 根因修复 —— 「检查不到新版本」的直接原因。
      // 历史口径 localCode = Math.max(页面常量 APP_VERSION_CODE, 本机版本 nativeCode)：
      // 页面常量会随云端热更/构建产物被抬高到最新，一旦它等于远端版本，就永远算出
      // 「已是最新」，即使本机 APK 仍是旧版 —— 用户点检查更新毫无反应，无从升级。
      // 正确口径：原生 App 只以【本机安装包真实 versionCode】为基线，页面常量不得抬高基线；
      // 只有桥接读不到真实版本(nativeCode<=0)时才回退页面常量。网页版无安装包，用页面常量。
      const hasNativeCode = isNativeApp && nativeCode > 0;
      const localCode = hasNativeCode ? nativeCode : APP_VERSION_CODE;
      let hasUpdate = data.versionCode > localCode;
      // 页面已到/超过远端版本，但本机 APK 落后 → 需安装新安装包（原生功能只随 APK 更新）。
      const pkgOutdated = hasNativeCode && data.versionCode > nativeCode && data.versionCode <= APP_VERSION_CODE;
      console.log('[Update] baseline=', localCode, 'hasUpdate=', hasUpdate, 'pkgOutdated=', pkgOutdated);
      // v2.91.0：移除 v2.60.0「NativePlayer 缺失即强制 hasUpdate」兜底。
      // 该条件中 data.versionCode >= 221 对现在所有版本恒成立，一旦桥接注入稍晚
      // 或缺失，就会永远判定「需要安装新版安装包」，用户装完仍提示 → 无法更新。
      const changelog = data.changelog || data.updateLog || '';
      let version = data.version || data.versionCode;
      const finalChangelog = hasUpdate ? (data.changelog || data.updateLog || changelog) : changelog;
      const finalVersion = hasUpdate ? (data.version || data.versionCode) : version;

      const apkUrl = data.apkUrl || data.appUrl || '';

      const apkUsable = isUsableApkManifest(data) && !!(data.apkUrl || data.appUrl || data.apkUrlCdn);
      const pkgInfo = {
        pkgOutdated: pkgOutdated,
        nativeCode: nativeCode,
        nativeName: nativeName,
        remoteCode: data.versionCode,
        usable: apkUsable,
        unusableReason: apkUsable ? '' : '安装包尚未就绪',
      };
      const pkgHint = pkgOutdated
        ? `本机安装包为 v${nativeName || (nativeCode > 0 ? nativeCode : '2.66.0 以下')}，需安装 v${version} 安装包后听读新功能才生效`
        : '';

      if (data.books && Array.isArray(data.books) && !hasUpdate) {
        setUpdateInfo({
          hasUpdate: true,
          version: finalVersion,
          versionCode: APP_VERSION_CODE,
          updateLog: finalChangelog || `词库更新：共 ${data.books.length} 个词库`,
          changelog: finalChangelog || `词库更新：共 ${data.books.length} 个词库`,
          apkUrl: '',
          appUrl: '',
          booksData: data.books,
          updating: false,
          ...pkgInfo,
          usable: false,
          unusableReason: '仅词库更新',
          pkgHint: '',
        });
        setUpdateFailure(null);
        if (!silent) setCloudStatus('发现词库更新');
      } else {
        setUpdateInfo({
          hasUpdate,
          version: finalVersion,
          versionCode: data.versionCode,
          updateLog: finalChangelog,
          changelog: finalChangelog,
          apkUrl: apkUrl,
          appUrl: apkUrl,
          apkUrlCdn: data.apkUrlCdn || '',
          apkSha256: data.apkSha256 || '',
          apkSize: data.apkSize || 0,
          booksData: data.books || null,
          updating: false,
          ...pkgInfo,
          pkgHint: pkgHint,
        });
        setUpdateFailure(null);
        if (!silent) {
          /* v3.6.3：把本机/线上版本同时显示出来，避免"点了没反应、不知道差在哪" */
          const localName = nativeName || APP_VERSION;
          setCloudStatus(hasUpdate
            ? (pkgOutdated
                ? `需要安装新版安装包 v${version}（本机 v${localName}，${pkgHint}）`
                : `发现新版本 v${version}（本机 v${localName}）`)
            : `已是最新版本（本机 v${localName} / code ${localCode}，线上 v${version} / code ${data.versionCode}）`);
        }
      }

      // 开屏公告：APP 专属，静默模式下如果用户开启了公告且未关闭过当前版本
      if (isNativeApp && silent && hasUpdate && settings.showAnnouncement) {
        const remoteVersion = String(finalVersion);
        if (remoteVersion !== dismissedVersion) {
          setAnnouncementData({ version: remoteVersion, changelog: finalChangelog });
          setShowAnnouncementModal(true);
        }
      }

      // 静默模式：发现新版本且有APK地址，自动在后台下载
      if (silent && hasUpdate && (data.apkUrl || data.appUrl)) {
        // v2.91.0：网页版只记录「新版本就绪」，绝不自动 reload / document.write。
        // 自动刷新会打断背诵、清空界面状态，是「无辜刷新界面」的另一处根因。
        if (!isNativeApp && data.webHtmlUrl) {
          try { localStorage.setItem('gaokao_web_update_ready', String(data.version || data.versionCode || 0)); } catch (e) {}
          setWebUpdateReady(String(data.version || ''));
          return;
        }

        setUpdateVersion(version);
        setUpdateChangelog(changelog);

        // v2.55.6: 原生应用支持应用内下载安装（NativeApkInstaller），无需浏览器
        if (isNativeApp) {
          setCloudStatus(`发现新版本 v${version}（本机 v${nativeName || APP_VERSION}），点击"立即更新"在应用内下载安装`);
        } else {
          if (!silent) {
            setCloudStatus('发现新版本，点击下方按钮前往下载');
          }
        }
      }
    } catch (e) {
      console.error('[Update] Error:', e);
      const fail = classifyUpdateFailure('manifest', e.message);
      setUpdateFailure(fail);
      if (!silent) {
        setCloudStatus(`❌ ${fail.title}：${fail.hint}`);
        setUpdateInfo(null);
        // 所有线路都失败时，提供浏览器下载回退
        setShowBrowserFallback(true);
      }
    } finally {
      setCheckingUpdate(false);
    }
  }

  // v2.67.0：安装包下载候选源（按优先级排序）。
  // 原生侧会解析每个下载结果里的 versionCode，比本机旧的源自动跳过，避免「装完还是旧版本」。
  const apkCandidates = (info) => {
    const list = [];
    const push = (u) => { if (u && typeof u === 'string' && list.indexOf(u) < 0) list.push(u); };
    // v2.72.1 下载源重排（实测依据）：
    // Gitee 镜像随每次构建更新、国内直连约 3 秒 → 首选；
    // jsDelivr ≈ CDN 缓存 12 小时，实测曾滞后一版 → 次选（到期后会自愈）；
    // GitHub Release / ghproxy / raw 国内常被墙或限速 → 末位兜底。
    // 原生侧仍会解析下载结果的 versionCode，比本机旧就自动换下一个源。
    push('https://gitee.com/xdbzys/app/raw/master/gaokao-vocab.apk');
    push(info && info.apkUrlCdn);     // jsDelivr CDN 镜像
    push('https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/gaokao-vocab.apk');
    push(info && info.apkUrl);        // GitHub Release 官方直链
    push('https://github.com/xdbzys/gaokao-vocab/releases/latest/download/app-release.apk');
    push('https://ghproxy.com/https://github.com/xdbzys/gaokao-vocab/releases/latest/download/app-release.apk');
    push('https://mirror.ghproxy.com/https://github.com/xdbzys/gaokao-vocab/releases/latest/download/app-release.apk');
    push('https://raw.githubusercontent.com/xdbzys/gaokao-vocab/master/gaokao-vocab.apk');
    return list;
  };

  /**
   * v2.67.0 统一的安装包更新入口（「我的 → 立即更新」与开屏公告都走这里）
   * - 新安装包（NativeUpdater）：多源自动重试 + 下载后解析包内版本号 + 未知来源授权引导
   * - 旧安装包（NativeApkInstaller）：依次尝试每个源，失败自动换下一个
   * - 网页 / 无桥接：浏览器打开下载地址
   */
  async function installApk(info) {
    const urls = apkCandidates(info || updateInfo);
    const minCode = (info && info.remoteCode) || APP_VERSION_CODE;

    // v2.73.0：更新动作互斥。旧版连点「立即更新」会同时起多条下载线程写同一个 apk 文件，
    // 交叉写入必然产出损坏包 —— 这是「下载失败」最常见的来源。
    if (apkUpdateLockRef.current) {
      setCloudStatus('⏳ 更新正在下载中，请稍候…');
      return;
    }
    apkUpdateLockRef.current = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      apkUpdateLockRef.current = false;
    };
    // 兜底：原生长时间无任何回调（进程被系统杀掉等）时自动解锁，避免按钮永久卡死
    setTimeout(release, 10 * 60 * 1000);

    // v3.9.0：usable 前置检查 —— apkSize=0 或 apkSha256 为空/非法时禁止应用内下载，
    // 降级为打开下载页并提示「安装包尚未就绪」，避免下载损坏包。
    const srcInfo = info || updateInfo || {};
    if (!isUsableApkManifest(srcInfo)) {
      const reason = '安装包尚未就绪（更新清单缺少有效的 APK 大小或 SHA-256 校验值）';
      const fallback = urls[0] || 'https://xdbzys.github.io/gaokao-vocab/';
      setUpdateFailure({ code: 'manifest', title: '安装包尚未就绪', hint: reason + '，已切换为打开下载页。' });
      setCloudStatus('⚠️ ' + reason + '，已切换为打开下载页');
      setInAppDownloading(false);
      setUpdateInfo(prev => (prev ? { ...prev, updating: false, usable: false, unusableReason: reason } : prev));
      try {
        if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser) {
          Capacitor.Plugins.Browser.open({ url: fallback }).catch(function () { window.open(fallback, '_blank'); });
        } else { window.open(fallback, '_blank'); }
      } catch (e2) { try { window.open(fallback, '_blank'); } catch (e3) {} }
      release();
      return;
    }
    setUpdateFailure(null);

    const wireCallbacks = () => {
      window.__apkUpdateProgress = (pct, msg) => {
        if (pct < 0) return; // 失败原因统一由 __apkUpdateDetail 展示
        setApkDownloadProgress(pct);
        setCloudStatus(msg || `下载中 ${pct}%`);
        setInAppDownloading(pct < 100);
      };
      window.__apkUpdateDetail = (evt, msg) => {
        const tag = ({ source: '🔎 ', found: '✅ ', old_source: '⚠️ ', fail_source: '⚠️ ',
                       installing: '📲 ', permission: '🔐 ', signature: '🔏 ', busy: '⏳ ',
                       error: '❌ ' })[evt] || '';
        // v3.9.0：结构化区分网络不可达 / 下载失败 / 校验失败 / 无安装权限 / 安装失败
        const stage = ({ source: 'download', found: 'download', old_source: 'download',
          fail_source: 'download', installing: 'install', permission: 'permission',
          signature: 'verify', busy: 'install', error: 'download' })[evt] || 'unknown';
        if (evt === 'error' || evt === 'fail_source' || evt === 'permission' || evt === 'signature') {
          const fail = classifyUpdateFailure(stage, msg);
          setUpdateFailure(fail);
          setCloudStatus(`❌ ${fail.title}：${fail.hint}` + (msg ? `（${msg}）` : ''));
        } else if (msg) {
          setCloudStatus(tag + msg);
        }
        if (evt === 'error' || evt === 'installing' || evt === 'permission' || evt === 'busy') {
          setInAppDownloading(false);
          setUpdateInfo(prev => (prev ? { ...prev, updating: false } : prev));
          release();
        }
      };
      // v2.73.0：安装结果由原生比对「真实 installedVersionCode」后回调。
      // 以前装完没有任何回执，用户只能看到版本号没变却不知道为什么 —— 现在有明确结论。
      window.__apkInstallResult = (result, code, target) => {
        release();
        refreshPkgVer();
        if (result === 'success') {
          setInAppDownloading(false);
          setApkDownloadProgress(100);
          let nm = '';
          try {
            nm = (window.NativeVersion && window.NativeVersion.versionName)
              ? window.NativeVersion.versionName() : '';
          } catch (e) {}
          setCloudStatus(`✅ 已升级到 v${nm || target || code}，页面重新加载中…`);
          setUpdateInfo(null);
          try { localStorage.removeItem('gaokao_dismissed_version'); } catch (e) {}
        } else {
          setInAppDownloading(false);
          const fail = classifyUpdateFailure('install', '安装未生效 code=' + code);
          setUpdateFailure(fail);
          setCloudStatus(`❌ ${fail.title}（本机仍是版本号 ${code}）：${fail.hint}`);
          setUpdateInfo(prev => (prev ? { ...prev, updating: false } : prev));
        }
      };
    };

    if (isNativeApp && window.NativeUpdater && window.NativeUpdater.install) {
      wireCallbacks();
      setUpdateInfo(prev => ({ ...prev, updating: true }));
      setInAppDownloading(true);
      setApkDownloadProgress(0);
      setCloudStatus('正在下载更新...');
      try {
        const sha = (info && info.apkSha256) || (updateInfo && updateInfo.apkSha256) || '';
        if (typeof window.NativeUpdater.installV2 === 'function') {
          window.NativeUpdater.installV2(JSON.stringify(urls), minCode, sha);
        } else {
          window.NativeUpdater.install(JSON.stringify(urls), minCode);
        }
      } catch (e) {
        release();
        setInAppDownloading(false);
        setCloudStatus('❌ 启动更新失败：' + e.message);
      }
      return;
    }

    if (isNativeApp && window.NativeApkInstaller && window.NativeApkInstaller.downloadAndInstall) {
      // 老安装包（v2.67.0 之前）：只有单地址下载接口，原生侧已统一走同一套校验
      wireCallbacks();
      setUpdateInfo(prev => ({ ...prev, updating: true }));
      setInAppDownloading(true);
      setApkDownloadProgress(0);
      setCloudStatus('🔎 正在下载更新...');
      try {
        window.NativeApkInstaller.downloadAndInstall(urls[0]);
      } catch (e) {
        release();
        setInAppDownloading(false);
        setCloudStatus('❌ 启动更新失败：' + e.message);
      }
      return;
    }

    // 网页 / 无桥接：浏览器打开下载
    setUpdateInfo(prev => ({ ...prev, updating: true }));
    setCloudStatus('正在打开下载页面...');
    try {
      if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser) {
        try { await Capacitor.Plugins.Browser.open({ url: urls[0] }); } catch {}
      } else {
        window.open(urls[0], '_blank');
      }
      setCloudStatus('已打开下载页面，下载完成后安装即可。');
    } catch (e) {
      setCloudStatus(`打开失败：${e.message}`);
    }
    release();
    setUpdateInfo(prev => ({ ...prev, updating: false }));
  }

  // v2.67.0：一键复制更新诊断信息（页面版本 / 安装包版本 / 原生能力是否具备），便于快速定位
  const copyUpdateDiag = () => {
    const lines = [
      '页面版本: v' + APP_VERSION + ' (' + APP_VERSION_CODE + ')',
      '安装包版本: ' + (pkgVer.code > 0 ? ('v' + (pkgVer.name || pkgVer.code) + ' (' + pkgVer.code + ')') : '未知（低于 v2.67.0）'),
      '更新判定基线: ' + Math.max(APP_VERSION_CODE, pkgVer.code > 0 ? pkgVer.code : 0),
      '清单版本: ' + (updateInfo ? ('v' + updateInfo.version + ' / code ' + updateInfo.versionCode) : '未检查到'),
      '清单 APK SHA-256: ' + ((updateInfo && updateInfo.apkSha256) || '无'),
      '可靠更新器 NativeUpdater: ' + (window.NativeUpdater ? '有' : '无'),
      '带哈希校验 installV2: ' + (window.NativeUpdater && typeof window.NativeUpdater.installV2 === 'function' ? '有' : '无'),
      '应用内下载 NativeApkInstaller: ' + (window.NativeApkInstaller ? '有' : '无'),
      '系统播放器 NativePlayer: ' + (window.NativePlayer ? '有' : '无'),
      '整库合成 playAlbumFile: ' + (window.NativePlayer && typeof window.NativePlayer.playAlbumFile === 'function' ? '有' : '无'),
      '更新检查状态: ' + (cloudStatus || '未执行'),
    ];
    try { lines.push('听读设置: ' + JSON.stringify(listenCfgRef.current || {})); } catch (e) {}
    const txt = lines.join('\n');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt);
    } catch (e) {}
    appTip(txt);
  };

  // 执行APP更新
  async function applyUpdate() {
    if (!updateInfo || !updateInfo.hasUpdate) return;
    await installApk(updateInfo);
  }

  // 对比记忆模块（基于 seed 数据，不依赖词库列表）
  const compareBook = compareTab === 'synonym' ? { items: makeAllItems(seedSynonyms, 'phrase') } :
                     { items: makeAllItems(seedAntonyms, 'phrase') };
  const compareItems = compareBook ? compareBook.items : [];
  const compareCurrent = compareItems[compareIndex % Math.max(compareItems.length, 1)];

  // 词根词缀（问题3：基于全量词汇）
  const affixMatchWords = useMemo(() => {
    if (extendTab !== 'affix') return {};
    const result = {};
    const list = affixTab === 'prefix' ? affixData.prefixes : affixTab === 'suffix' ? affixData.suffixes : affixData.roots;
    if (!list) return result;
    list.forEach(([name]) => {
      // 从allWords中查找包含该词根/词缀的词
      const root = name.replace(/^(un|re|dis|in|im|pre|mis|over|out|sub|trans|super|fore|under|non|anti|auto|co|de|ex|inter|multi|post|semi|tele)-?/i, '').replace(/-(able|ible|ful|less|ous|ive|al|ial|ly|tion|sion|ment|ness|ity|er|or|ist|ism|ize|ise|fy|en|teen|ty|th|ward|wise|like)$/, '');
      const key = name.toLowerCase().replace(/[^a-z]/g, '');
      result[name] = allWords.filter(w => {
        const t = w.term.toLowerCase();
        return t.includes(key) || (root && root.length > 2 && t.includes(root.toLowerCase()));
      }).slice(0, 12);
    });
    return result;
  }, [extendTab, affixTab, allWords]);

  // 词库页面可见的词性筛选列表
  const posFilterList = getPosFilterList();

  // 正确率
  const accuracy = sessionTotal > 0 ? Math.round(sessionCorrect / sessionTotal * 100) : 0;

  return (
    <div className="app">
      {/* ====== v2.93.0 独立「设置」界面（二级页面）：整屏切换，里面只有设置项 ====== */}
      {settingsPageOpen && (
        <section className="settingsPage" role="region" aria-label="设置">
          <div className="settingsPageBar">
            <button type="button" className="settingsBackBtn" aria-label="返回我的" onClick={() => setSettingsPageOpen(false)}>
              <Icon name="chevronLeft" />返回
            </button>
            <h2 className="settingsPageTitle">设置</h2>
            <span className="settingsPageBarSpacer" />
          </div>
          <div className="settingsPageScroll">
          <div id="settingsPageBody" className="settingsGroup meSettingsAll settingsPageBody">
            <p className="muted settingsLead">全部开关集中在此，点按右侧按钮即可开 / 关，修改后自动保存。</p>

            <ToggleSwitch label="自动发音" desc="背诵新词与页面跳转时自动朗读" value={settings.autoSpeak !== false} onChange={v => { setSettings(s => ({ ...s, navAutoSpeak: v, autoSpeak: v })); saveSettings({ ...settings, navAutoSpeak: v, autoSpeak: v }); }} />

            {/* v3.8.0：每日背单词数改为档位快捷选择，避免手输；保留自定义输入 */}
            <div className="settingsGroupInner">
              <div className="settingsRowTitle">每日背单词数</div>
              <div className="dailyGoalChips">
                {[10, 20, 30, 50, 100, 200].map(function (n) {
                  const on = (settings.dailyGoal | 0) === n;
                  return (
                    <button type="button" key={n}
                      className={'dailyGoalChip' + (on ? ' on' : '')}
                      onClick={function () {
                        setSettings(s => ({ ...s, dailyGoal: n }));
                        saveSettings({ ...settings, dailyGoal: n });
                      }}>{n}</button>
                  );
                })}
              </div>
              <label className="dailyGoalCustom">自定义（1–1000）
                <input type="number" value={settings.dailyGoal} min={1} max={1000}
                  onChange={e => { const v = Math.max(1, Math.min(1000, Number(e.target.value) || 50)); setSettings(s => ({ ...s, dailyGoal: v })); saveSettings({ ...settings, dailyGoal: v }); }} />
              </label>
            </div>

            {/* v3.8.0：背单词定时提醒（仅原生 App 有系统通知能力；网页端保留设置但不下发） */}
            <div className="settingsGroupInner">
              <div className="settingsRowTitle">背单词提醒</div>
              <ToggleSwitch label="每日定时提醒" desc="到点发通知提醒背单词（需允许通知权限）"
                value={!!settings.remindEnabled}
                onChange={function (v) {
                  setSettings(s => ({ ...s, remindEnabled: v }));
                  saveSettings({ ...settings, remindEnabled: v });
                  if (isNativeApp && window.NativeStudy && window.NativeStudy.setReminder) {
                    try { window.NativeStudy.setReminder(v, settings.remindHour | 0, settings.remindMinute | 0); } catch (e) {}
                  }
                }} />
              {!!settings.remindEnabled && (
                <label className="remindTimeRow">提醒时间
                  <input type="time" value={String(settings.remindHour | 0).padStart(2, '0') + ':' + String(settings.remindMinute | 0).padStart(2, '0')}
                    onChange={function (e) {
                      const parts = String(e.target.value || '20:00').split(':');
                      const h = Math.max(0, Math.min(23, Number(parts[0]) || 0));
                      const m = Math.max(0, Math.min(59, Number(parts[1]) || 0));
                      setSettings(s => ({ ...s, remindHour: h, remindMinute: m }));
                      saveSettings({ ...settings, remindHour: h, remindMinute: m });
                      if (isNativeApp && window.NativeStudy && window.NativeStudy.setReminder) {
                        try { window.NativeStudy.setReminder(true, h, m); } catch (e) {}
                      }
                    }} />
                </label>
              )}
              {!!settings.remindEnabled && (
                <button type="button" className="smallBtn" onClick={function () {
                  if (isNativeApp && window.NativeStudy && window.NativeStudy.testReminder) {
                    try { window.NativeStudy.testReminder(); appTip('已发送一条测试通知，请到通知栏查看。', '背单词提醒'); }
                    catch (e) { appTip('测试通知发送失败，请检查通知权限。', '背单词提醒'); }
                  } else {
                    appTip('网页版无系统通知，提醒仅在安装的软件版生效。', '背单词提醒');
                  }
                }}>测试提醒</button>
              )}
            </div>
            <label>发音语速（左右滑动调节）
              <WheelPicker
                values={WHEEL_SPEAK_RATE}
                value={WHEEL_SPEAK_RATE.indexOf(settings.speakRate) >= 0 ? settings.speakRate : 0.78}
                onChange={v => { setSettings(s => ({ ...s, speakRate: v })); saveSettings({ ...settings, speakRate: v }); }}
                format={v => v.toFixed(2) + 'x'}
                width={140}
              />
            </label>
            {settings.autoJump && <label>自动跳转延迟
              <InlineSelect block value={settings.autoJumpDelay || 1500} onChange={v => { setSettings(s => ({ ...s, autoJumpDelay: v })); saveSettings({ ...settings, autoJumpDelay: v }); }}
                options={[500, 800, 1000, 1200, 1500, 2000, 2500, 3000, 4000, 5000, 8000].map(n => ({ value: n, label: (n / 1000).toFixed(1) + ' 秒' }))} />
            </label>}
            {isFullApp && (
              <ToggleSwitch label="开屏更新公告" desc="启动时显示新版本更新公告" value={settings.showAnnouncement} onChange={v => { setSettings(s => ({ ...s, showAnnouncement: v })); saveSettings({ ...settings, showAnnouncement: v }); }} />
            )}

            <h4 className="settingsSubTitle">学习辅助与反馈</h4>
            <ToggleSwitch label="护眼模式" desc="绿色低蓝光，长时间阅读更舒适" value={settings.eyeCare} onChange={v => { setSettings(s => ({ ...s, eyeCare: v })); saveSettings({ ...settings, eyeCare: v }); }} />
            <div className="settingsRowTitle byyScaleTitle">显示字号 <span className="byyScaleVal">{Math.round((settings.fontScale || 1) * 100)}%</span></div>
            <input type="range" className="byyScaleSlider" min={0.9} max={1.15} step={0.05}
              value={settings.fontScale || 1} aria-label="显示字号"
              onChange={e => {
                const v = Number(e.target.value) || 1;
                const next = { ...settings, fontScale: v };
                setSettings(next); saveSettings(next);
                try { document.documentElement.style.setProperty('--byy-font-scale', String(v)); } catch (err) {}
              }} />
            <ToggleSwitch label="深色模式" desc="深色背景，夜间阅读更舒适" value={!!settings.darkMode}
              onChange={v => { const next = { ...settings, darkMode: v }; setSettings(next); saveSettings(next); }} />
            <ToggleSwitch label="艾宾浩斯记忆法" desc="按遗忘曲线智能安排复习" value={settings.ebbinghaus} onChange={v => { setSettings(s => ({ ...s, ebbinghaus: v })); saveSettings({ ...settings, ebbinghaus: v }); }} />
            <ToggleSwitch label="答题后显示全部考点" desc="关闭时仅显示其他选项单词的中文对照；开启后展示该单词全部考点、搭配、词族与例句" value={settings.answerFullPoints} onChange={v => { setSettings(s => ({ ...s, answerFullPoints: v })); saveSettings({ ...settings, answerFullPoints: v }); }} />
            <ToggleSwitch label="优先背诵高频词" desc="按高考真题考频分档推进：高频 → 中频 → 低频，同档内按出现次数降序" value={settings.freqFirst} onChange={v => { setSettings(s => ({ ...s, freqFirst: v })); saveSettings({ ...settings, freqFirst: v }); }} />

            <ToggleSwitch label="联网补全关联词与考频" desc="内置表未收录的词（含自导入单词）自动联网获取词频与关联词，无需任何配置；结果缓存本机、离线可用" value={settings.netEnrich !== false} onChange={v => { setSettings(s => ({ ...s, netEnrich: v })); saveSettings({ ...settings, netEnrich: v }); }} />
            <div className="netEnrichRow">
              <button className="smallBtn" disabled={netEnriching} onClick={() => runNetEnrichFor(books.flatMap(b => b.items), '全库补全')}>{netEnriching ? '补全中…' : '立即补全全部词库'}</button>
              <button className="smallBtn" disabled={netEnriching} onClick={clearNetEnrichCache}>清除联网缓存</button>
              <span className="muted netEnrichCount">已缓存 {netCacheCount} 词</span>
            </div>
            {netEnrichStatus && (
              <p className={`familyCheckStatus${netEnriching ? ' active' : ''}`}>{netEnrichStatus}</p>
            )}

            <label>真题文章 · 默认回答方式
              <InlineSelect block value={settings.passageWay === 'blank' ? 'blank' : 'choice'} onChange={v => { setSettings(s => ({ ...s, passageWay: v })); saveSettings({ ...settings, passageWay: v }); }} options={[{ value: 'choice', label: '选项（从四个英文单词中选）' }, { value: 'blank', label: '填空（写中文意思，语义相近即判对）' }]} />
              <span className="muted" style={{ display: 'block', fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>背诵页切到「真题文章」模式时，一篇文章里的多个空一起作答；卡上也可随时临时切换回答方式。填空不给任何选项，按你写的意思与词库释义的相近程度判断，不要求逐字一致。</span>
            </label>

            <ToggleSwitch label="答题音效" desc="答对 / 答错给出不同音效反馈" value={settings.soundEnabled} onChange={v => { setSettings(s => ({ ...s, soundEnabled: v })); saveSettings({ ...settings, soundEnabled: v }); }} />
            {settings.soundEnabled && (
              <div className="toggleSub">
                <label>答对音效
                  <button className="smallBtn" onClick={() => { const list = SFX_CORRECT; const idx = Math.max(0, list.findIndex(s => s.id === settings.soundCorrect)); const next = list[(idx + 1) % list.length]; setSettings(s => ({ ...s, soundCorrect: next.id })); saveSettings({ ...settings, soundCorrect: next.id }); playAnswerSfx(true, next.id, settings.soundWrong); }}>{SFX_CORRECT.find(s => s.id === settings.soundCorrect)?.name || '清脆叮咚'} · 切换</button>
                </label>
                <label>答错音效
                  <button className="smallBtn" onClick={() => { const list = SFX_WRONG; const idx = Math.max(0, list.findIndex(s => s.id === settings.soundWrong)); const next = list[(idx + 1) % list.length]; setSettings(s => ({ ...s, soundWrong: next.id })); saveSettings({ ...settings, soundWrong: next.id }); playAnswerSfx(false, settings.soundCorrect, next.id); }}>{SFX_WRONG.find(s => s.id === settings.soundWrong)?.name || '温柔下降'} · 切换</button>
                </label>
              </div>
            )}

          </div>
          </div>
        </section>
      )}

      {/* ====== 背诵页 ====== */}
      {section === 'learn' && (
        <section className={'learnPage' + (practiceMode === 'passage' ? ' passageMode' : '')}>
          {/* 专属标识（仅旧网页版；新网页版 /app/ 与 App 保持一致，不显示） */}
          {!isFullApp && (
            <div className="learnBrand" style={{ textAlign: 'center', padding: '8px 0 4px', }}>
              <span style={{ color: '#2563eb', fontWeight: 800, fontSize: 20, letterSpacing: 2, textShadow: '0 1px 4px rgba(37,99,235,0.25)' }}><Icon name="sparkle" />李群雁专属<Icon name="sparkle" /></span>
            </div>
          )}
          {/* 顶部栏 */}
          <div className="learnTop">
            <div className="multiBookSelect" style={{ position: 'relative', flex: 1 }}>
              <button className="multiBookBtn" onClick={() => setShowBookPicker(!showBookPicker)}>
                {activeBook.name}<Icon name="chevronDown" />
              </button>
              {showBookPicker && (
                <div className="bookPickerDropdown">
                  <div className="bookPickerActions">
                    <button onClick={selectAllStudyBooks}>{(wrongWords.length > 0 ? [...books.filter(b => !b.id.includes('confused') && !b.id.includes('dual-sentiment') && !hiddenBookIds.includes(b.id)).map(b => b.id), 'wrong-words'] : books.filter(b => !b.id.includes('confused') && !b.id.includes('dual-sentiment') && !hiddenBookIds.includes(b.id)).map(b => b.id)).every(id => studyBookIds.includes(id)) ? '全不选' : '全选'}</button>
                    <button onClick={() => { setStudyBookIds(['gaokao-3500']); try { localStorage.setItem('gaokao_study_books', 'gaokao-3500'); } catch {} }}>重置</button>
                  </div>
                  {/* 错词本（单独复习） */}
                  {wrongWords.length > 0 && (
                    <label key="wrong-words" className="bookPickerItem" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 8, marginBottom: 4 }}>
                      <input type="checkbox" checked={studyBookIds.includes('wrong-words')} onChange={() => switchStudyBook('wrong-words')} />
                      <span style={{ color: '#ef4444', fontWeight: 600 }}>错词本</span>
                      <span className="bookCount">({wrongWords.length})</span>
                    </label>
                  )}
                  {books.filter(b => !b.id.includes('confused') && !b.id.includes('dual-sentiment') && !hiddenBookIds.includes(b.id)).map(b => (
                    <label key={b.id} className="bookPickerItem">
                      <input type="checkbox" checked={studyBookIds.includes(b.id)} onChange={() => switchStudyBook(b.id)} />
                      <span>{b.name}</span>
                      <span className="bookCount">({(b.items || []).length || b.total || 0})</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <span className="progressTag">{practiceMode === 'passage' && passagesReady && EXAM_PASSAGES.length
              ? `第 ${passageIdx % EXAM_PASSAGES.length + 1}/${EXAM_PASSAGES.length} 篇`
              : `${index + 1}/${learnItems.length}`}</span>
          </div>

          {/* 背诵模式快捷开关（v2.72.0：去 emoji，统一线性图标 + 状态色） */}
          <div className="quickToggleRow">
            <button
              className="quickToggleBtn modeBtn"
              onClick={() => { const modes = choiceModes.map(m => m.id); const cur = modes.indexOf(practiceMode); const next = modes[(cur + 1) % modes.length]; setPracticeMode(next); setSettings(s => ({ ...s, mode: next })); saveSettings({ ...settings, mode: next }); setSelected(''); setShowBack(false); }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.2A2.2 2.2 0 0 1 6.2 4H19v14.5H6.2A2.2 2.2 0 0 0 4 20.7V6.2Z"/><path d="M8 8h7M8 11.2h5"/></svg>
              <span>{choiceModes.find(m => m.id === practiceMode)?.name || '英文选中文'}</span>
            </button>
            {practiceMode !== 'flashcard' && (
              <button
                className={`quickToggleBtn ${settings.difficulty === 'hard' ? 'hardOn' : 'easyOn'}`}
                onClick={() => { const v = settings.difficulty === 'hard' ? 'easy' : 'hard'; setSettings(s => ({ ...s, difficulty: v })); saveSettings({ ...settings, difficulty: v }); setSelected(''); }}
              >
                {settings.difficulty === 'hard'
                  ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3s4.6 3.3 4.6 7.4c0 2-1.1 3.6-2.4 4.6.2-1.6-.6-2.9-1.7-3.6.4 1.9-.7 3-1.6 3.9-.6.6-1 1.4-1 2.3 0 .9.4 1.6 1 2-2.6-.5-4.6-2.8-4.6-5.6C6.3 6.6 12 3 12 3Z"/></svg>
                  : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M18 6l-1.4 1.4M7.4 16.6 6 18"/><circle cx="12" cy="12" r="3.6"/></svg>}
                <span>{settings.difficulty === 'hard' ? '困难模式' : '简单模式'}</span>
              </button>
            )}
            {/* v3.1.0 中文义项范围：高考频中文 / 熟词生义 / 随机 */}
            <button
              className={`quickToggleBtn scopeOn`}
              title="选择背诵时考查哪个中文义项：高考频中文（核心高频义）/ 熟词生义 / 随机义项"
              onClick={() => {
                const scopes = ['highfreq', 'familiar', 'random'];
                const cur = scopes.indexOf(meaningScopeNow);
                const next = scopes[(cur + 1) % scopes.length];
                setSettings(s => ({ ...s, meaningScope: next }));
                saveSettings({ ...settings, meaningScope: next });
                setSelected(''); setShowBack(false);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5h16M4 12h16M4 18.5h10"/><circle cx="18" cy="18.5" r="2"/></svg>
              <span>{meaningScopeNow === 'highfreq' ? '高考频中文' : (meaningScopeNow === 'familiar' ? '熟词生义' : '随机义项')}</span>
            </button>
            <button
              className={`quickToggleBtn ${settings.shuffleMode ? 'shuffleOn' : 'shuffleOff'}`}
              onClick={() => { setSettings(s => ({ ...s, shuffleMode: !s.shuffleMode })); saveSettings({ ...settings, shuffleMode: !settings.shuffleMode }); }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h3.2c1.4 0 2.3.7 3.1 1.9l3.4 5.2c.8 1.2 1.7 1.9 3.1 1.9H20"/><path d="M17.4 4.6 20 7l-2.6 2.4M17.4 14.2 20 16.6l-2.6 2.4M4 17h3.2c1.4 0 2.3-.7 3.1-1.9"/></svg>
              <span>{settings.shuffleMode ? '乱序' : '顺序'}</span>
            </button>
            <button
              className={`quickToggleBtn ${settings.autoMaster ? 'masterOn' : 'masterOff'}`}
              onClick={() => { const v = !settings.autoMaster; setSettings(s => ({ ...s, autoMaster: v })); saveSettings({ ...settings, autoMaster: v }); }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.2"/><path d="m8.4 12.2 2.5 2.5 4.7-5"/></svg>
              <span>自动掌握</span>
            </button>
            <button
              className={`quickToggleBtn ${settings.autoJump ? 'jumpOn' : 'jumpOff'}`}
              onClick={() => { const v = !settings.autoJump; setSettings(s => ({ ...s, autoJump: v })); saveSettings({ ...settings, autoJump: v }); }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6.5v11l7-5.5-7-5.5Z"/><path d="M17 6.5v11"/></svg>
              <span>自动跳转</span>
            </button>
            {/* v3.6.0：自动发音按钮常驻背诵页（所有模式），做题时随手即可开关，无需再去设置页 */}
            <button
              className={`quickToggleBtn ${settings.autoSpeak !== false ? 'speakOn' : 'speakOff'}`}
              title="开启后背诵页出现新单词时自动发音"
              onClick={() => { const v = settings.autoSpeak === false; setSettings(s => ({ ...s, autoSpeak: v, navAutoSpeak: v })); saveSettings({ ...settings, autoSpeak: v, navAutoSpeak: v }); }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 6v12L7.2 14.5H4z" /><path d="M15.5 8.5a4 4 0 0 1 0 7" /><path d="M18 6a7.5 7.5 0 0 1 0 12" /></svg>
              <span>{settings.autoSpeak !== false ? '发音开' : '发音关'}</span>
            </button>
            {/* v2.78.0 音量键翻页开关放到背诵页：原来只在「我的-设置」里，做题时想开还得退出背诵页 */}
            {isNativeApp && (
              <button
                className={`quickToggleBtn ${settings.volumeKeyNav ? 'volOn' : 'volOff'}`}
                title="开启后按手机音量上/下键翻到上一个/下一个词"
                onClick={() => {
                  const v = !settings.volumeKeyNav;
                  setSettings(s => ({ ...s, volumeKeyNav: v }));
                  saveSettings({ ...settings, volumeKeyNav: v });
                  try { if (window.VolumeKeyNative) window.VolumeKeyNative.setVolumeKeyNavEnabled(v); } catch (e) {}
                  appTip(v ? '音量上键上一个词，音量下键下一个词' : '已关闭，音量键恢复调节音量', '音量键翻页', 1800);
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 6v12L7.2 14.5H4z" /><path d="M16.2 9.2a4 4 0 0 1 0 5.6" /><path d="M18.6 6.6a7.6 7.6 0 0 1 0 10.8" /></svg>
                <span>音量键{settings.volumeKeyNav ? '开' : '关'}</span>
              </button>
            )}
          </div>

          {/* 单词/短语分类 */}
          <div className="typeFilterRow">
            {['全部', 'word', 'phrase'].map(t => (
              <button key={t} className={`typeFilterBtn ${typeFilter === t ? 'active' : ''}`}
                onClick={() => { setTypeFilter(t); setIndex(0); }}>
                {t === 'word' ? '单词' : t === 'phrase' ? '短语' : '全部'}
              </button>
            ))}
          </div>

          {/* 进度条 */}
          <div className="progressBar">
            <div className="progressTrack">
              <div className="progressFill" style={{ width: `${progressStats.total ? (progressStats.mastered / progressStats.total * 100) : 0}%` }} />
            </div>
            <div className="progressInfo">
              <span>已掌握 {progressStats.mastered}/{progressStats.total}</span>
              <span>剩余 {progressStats.remaining}词</span>
              <span>今日 {todayCount}词</span>
              {sessionTotal > 0 && <span>正确率 {accuracy}%</span>}
              <button className="smallBtn" onClick={() => {
                setHideMastered(h => { const v = !h; try { localStorage.setItem('gaokao_hide_mastered', v); } catch {}; return v; });
              }}>
                {hideMastered ? '显示已掌握' : '隐藏已掌握'}
              </button>
            </div>
          </div>

          {/* 答题区：v2.84.0 真题文章联答走独立分支，不复用一词一题的词卡 */}
          {practiceMode === 'passage' ? (
            passagesReady && EXAM_PASSAGES.length > 0 ? (
              <PassagePractice
                key={passageIdx}
                passage={EXAM_PASSAGES[passageIdx % EXAM_PASSAGES.length]}
                meta={EXAM_PASSAGES_META}
                pool={EXAM_DISTRACTORS}
                way={settings.passageWay === 'blank' ? 'blank' : 'choice'}
                onWayChange={v => { setSettings(st => ({ ...st, passageWay: v })); saveSettings({ ...settings, passageWay: v }); }}
                onNext={() => setPassageIdx(i => (i + 1) % EXAM_PASSAGES.length)}
                onFinish={(c, t) => { if (settings.soundEnabled) playAnswerSfx(c >= Math.ceil(t / 2), settings.soundCorrect, settings.soundWrong); }}
                idx={passageIdx}
                total={EXAM_PASSAGES.length}
              />
            ) : (
              <div className="empty">真题文章加载中…<br />首次进入需下载 200 篇历年高考真题原文，请稍等 1~2 秒。</div>
            )
          ) : current ? (
            <div className="card">
              <div className="cardMeta">
                <span className="freqTag" style={{ color: freqColor(displayCurrent.frequency), borderColor: freqColor(displayCurrent.frequency) }}>{displayCurrent.frequency}</span>
                {examFreqReady && <ExamFreqTag term={displayCurrent.term} />}
                {displayCurrent.pos && <span className="posTag" style={{ color: posColor(displayCurrent.pos), background: posColor(displayCurrent.pos) + '18' }}>{displayCurrent.pos}</span>}
                {/* v2.44.0 显示单词所属词库 */}
                {(() => {
                  const books = (displayCurrent.sourceBooks && displayCurrent.sourceBooks.length > 0)
                    ? displayCurrent.sourceBooks
                    : (displayCurrent.source ? [displayCurrent.source] : []);
                  if (books.length === 0) return null;
                  const isMulti = books.length > 1;
                  // v2.49.0: 单词只属于一个词库 → 黄底；属于多个词库 → 蓝底
                  const bg = isMulti ? '#dbeafe' : '#fef9c3';
                  const clr = isMulti ? '#1e40af' : '#a16207';
                  return <span style={{ fontSize: 11, background: bg, color: clr, padding: '1px 6px', borderRadius: 6, fontWeight: 500 }}><Icon name="book" />{books.join('/')}</span>;
                })()}
                {progress[termKey(displayCurrent.term)] === 'mastered' && <span className="masteredTag">已掌握</span>}
              </div>

              <div className="questionArea">
              {practiceMode === 'sentence' ? (() => {
                const sent = sentenceMap[String(displayCurrent.term).toLowerCase()];
                if (sent) {
                  // 用真实双语例句（优先高考真题）作语境：英文原句高亮目标词，答题后揭示中文译文
                  const safe = String(displayCurrent.term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                  const parts = sent.en.split(new RegExp('(' + safe + ')', 'i'));
                  return (
                    <div className="sentenceCtx">
                      <div className="ctxBadge">{sent.isExam ? '高考真题语境' : '例句语境'}</div>
                      <p className="ctxSentence">
                        {parts.map((p, i) => (String(p).toLowerCase() === String(displayCurrent.term).toLowerCase())
                          ? <b key={i} className="ctxTarget">{p}</b>
                          : <span key={i}>{p}</span>)}
                      </p>
                      {selected
                        ? <p className="ctxTranslation">{sent.zh}</p>
                        : <p className="ctxHint">根据语境，选出「{displayCurrent.term}」在句中的含义</p>}
                      <button className="passageEntryBtn" onClick={() => { setPracticeMode('passage'); setSettings(st => ({ ...st, mode: 'passage' })); saveSettings({ ...settings, mode: 'passage' }); setSelected(''); setShowBack(false); }}>体验真题文章联答（一段文章多个词一起答）→</button>
                    </div>
                  );
                }
                return <h2 style={{ color: wordStatusColor(displayCurrent, progress, wrongWords) || undefined }}>{displayCurrent.term}</h2>;
              })() : (
                <h2 style={{ color: wordStatusColor(displayCurrent, progress, wrongWords) || undefined }}>{practiceMode === 'cn-to-en' ? quizAnswer(displayCurrent) : displayCurrent.term}</h2>
              )}
                {quizPos(displayCurrent) && <p className="posText" style={{ color: posColor(quizPos(displayCurrent)), fontWeight: 600, fontSize: '1.1em', margin: '4px 0' }}>{quizPos(displayCurrent)}</p>}
                {practiceMode !== 'cn-to-en' && practiceMode !== 'sentence' && displayCurrent.phonetic && <p className="phoneticText">{displayCurrent.phonetic}</p>}
                <button className="sound" onClick={() => speak(displayCurrent.term, settings.speakRate)}><Icon name="speaker" />发音</button>
              </div>

              {/* 问题1：4选项答题 - 未回答时显示选项，回答后隐藏 */}
              {practiceMode !== 'flashcard' && !selected && (
                <div className="options">
                  {options.map(option => {
                    const right = practiceMode === 'cn-to-en' ? current.term : quizAnswer(current);
                    // v2.78.0：选项本身就是核心释义（短、高频），不需要再截断
                    return <button key={option} onClick={() => handleSelect(option)}>{option}</button>;
                  })}
                </div>
              )}

              {/* 闪卡模式 */}
              {practiceMode === 'flashcard' && !showBack && (
                <button className="primary" onClick={() => { if (!lockedCurrent.current) lockedCurrent.current = current; setShowBack(true); recordStudy(displayCurrent); }}>显示释义</button>
              )}

              {/* 答题后选项消失，解释内容顶替选项位置 */}
              {(showBack || selected) && (() => {
                const isFlashcard = practiceMode === 'flashcard';
                const isCorrect = selected && (practiceMode === 'cn-to-en' ? displayCurrent.term : quizAnswer(displayCurrent)) === selected;
                // v2.82.0：默认答题后只给「其他选项单词的中文对照」，保持首屏紧凑；
                // 在「我的 → 学习辅助与反馈」开启「答题后显示全部考点」后，才展开该单词全部考点。
                const fullPoints = settings.answerFullPoints === true;
                const showDetail = fullPoints || isFlashcard;
                const enrichment = (isFlashcard || isCorrect || fullPoints) ? getWordEnrichment(displayCurrent.term) : null;
                const showAll = fullPoints || isFlashcard || detailMode === 'full' || isCorrect;
                const mergedPoints = getMergedPoints(displayCurrent); // v2.56.0 跨词库考点整合
                return (
                <div className="answerBox">
                  {selected && (
                    <p style={{ fontWeight: 600, marginBottom: 8, color: (practiceMode === 'cn-to-en' ? displayCurrent.term : quizAnswer(displayCurrent)) === selected ? '#16a34a' : '#dc2626' }}>
                      {selected === (practiceMode === 'cn-to-en' ? displayCurrent.term : quizAnswer(displayCurrent)) ? '回答正确' : `回答错误（你选了：${selected}）`}
                    </p>
                  )}
                  {/* v2.82.0：答题后展示「其他选项单词的中文对照」；开启全部考点后带考点跳转入口 */}
                  {selected && practiceMode !== 'flashcard' && (() => {
                    const right = practiceMode === 'cn-to-en' ? displayCurrent.term : quizAnswer(displayCurrent);
                    return (
                      <div className="points" style={{ marginTop: 8, marginBottom: 10 }}>
                        <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 6 }}><Icon name="target" />选项词汇 · 点击查看考点</p>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {options.map(opt => {
                            const w = optionItemMap.get(opt);
                            const isRight = opt === right;
                            const isPicked = opt === selected;
                            const mainText = opt;
                            return (
                              <div key={opt}
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
                                  background: isRight ? 'rgba(22,163,74,0.10)' : (isPicked ? 'rgba(220,38,38,0.08)' : 'var(--bg-tertiary)'),
                                  border: `1.5px solid ${isRight ? '#16a34a' : (isPicked ? '#dc2626' : 'var(--border-light)')}`,
                                  borderRadius: 10, padding: '7px 10px',
                                  cursor: w ? 'pointer' : 'default',
                                }}
                                onClick={() => { if (w) { openDetailItem(w); if (settings.navAutoSpeak !== false) speak(w.term, settings.speakRate); } }}
                              >
                                <span style={{ fontSize: 14, fontWeight: 700, color: isRight ? '#16a34a' : (isPicked ? '#dc2626' : 'inherit'), minWidth: 16 }}>
                                  {isRight ? '✓' : (isPicked ? '✗' : '•')}
                                </span>
                                <span style={{ fontSize: 15, fontWeight: 600 }}>
                                  {mainText}
                                </span>
                                {/* v3.6.0：每个选项都标注「英文单词 + 中文释义」，不再因模式或映射缺失而漏掉英文 */}
                                <span style={{ fontSize: 13, opacity: 0.8 }}>
                                  {practiceMode === 'cn-to-en'
                                    ? (w ? `— ${w.term}${w.meaning ? '（' + cnWithPos(w.term, getShortMeaning(w.meaning), w.pos, w.meaningFull || w.meaning) + '）' : ''}` : '')
                                    : (w ? `— ${w.term}${w.meaning ? '（' + cnWithPos(w.term, getShortMeaning(w.meaning), w.pos, w.meaningFull || w.meaning) + '）' : ''}` : '')}
                                </span>
                                {w && <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--primary)', fontWeight: 600, whiteSpace: 'nowrap' }}>考点 ›</span>}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                  <h3>{displayCurrent.term} &middot; {showDetail ? <Meanings text={displayCurrent.meaningFull || displayCurrent.meaning} /> : quizAnswer(displayCurrent)}</h3>
                  {/* v3.6.9：答案区词性常驻显示，跟随答案义项（题干词性同源），不再因中文考频出现而丢失 */}
                  {quizPos(displayCurrent) && <p className="answerPosText" style={{ color: posColor(quizPos(displayCurrent)), fontWeight: 600, fontSize: '1.05em', margin: '2px 0 5px' }}>{quizPos(displayCurrent)}</p>}
                  {showDetail && <p className="muted">{displayCurrent.pos} &middot; {displayCurrent.source}</p>}
                  {/* v3.6.1：背诵页答题后直接显示中文考频（等级 + 真题次数） */}
                  {(selected || showBack) && (() => {
                    const f = getExamFreq(displayCurrent.term);
                    if (!f) return null;
                    const lv = EXAM_LEVEL_LABEL[f.level] || '';
                    const cnt = f.basis === 'corpus' && f.count > 0 ? `真题 ${f.count} 次` : (f.basis === 'net' ? '联网参考' : '');
                    return <p className="examFreqInline"><Icon name="target" />中文考频：{lv}{cnt ? ' · ' + cnt : ''}</p>;
                  })()}
                  {showDetail && <div className="points">
                    {/* v2.56.0: 跨词库整合考点——同一单词在所有词库的考点一并展示 */}
                    {(showAll ? mergedPoints.allPoints : mergedPoints.corePoints.slice(0, 2)).map(p => <p key={p}>• {p}</p>)}
                  </div>}
                  {/* 开启「答题后显示全部考点」或闪卡模式：显示全部考点和增强数据 */}
                  {showDetail && enrichment && (
                    <>
                      {enrichment.examPoints.length > 0 && (
                        <div className="points" style={{ marginTop: 8 }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="note" />常考要点</p>
                          {enrichment.examPoints.map((p, i) => <p key={i}>• {p}</p>)}
                        </div>
                      )}
                      {enrichment.collocations.length > 0 && (
                        <div className="points" style={{ marginTop: 8 }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="link" />词组搭配</p>
                          {enrichment.collocations.map((p, i) => <p key={i} style={{ cursor: 'pointer' }} onClick={() => speak(extractEnglish(p), settings.speakRate)}>• {p}</p>)}
                        </div>
                      )}
                      {/* v3.7.2：答题后考点区补充「词性变换」（语法填空必考），与详情弹层同源，逐词 wordForms */}
                      {enrichment.wordForms && Object.keys(enrichment.wordForms).length > 0 && (
                        <div className="points" style={{ marginTop: 8 }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="refresh" />词性变换 · 语法填空必考</p>
                          <div className="detailFormGrid">
                            {Object.keys(enrichment.wordForms).filter(k => enrichment.wordForms[k]).map(k => {
                              const LB = { noun: '名词', adjective: '形容词', adverb: '副词', pastTense: '过去式', pastParticiple: '过去分词', presentParticiple: '现在分词', comparative: '比较级', superlative: '最高级', thirdPerson: '第三人称单数', plural: '复数' };
                              const v = enrichment.wordForms[k];
                              return <div className="detailFormItem" key={k}><span className="detailFormLabel">{LB[k] || k}</span><span className="detailFormValue" style={{ cursor: 'pointer' }} onClick={() => speak(v, settings.speakRate)}>{v}</span></div>;
                            })}
                          </div>
                        </div>
                      )}
                      {enrichment.derivatives.length > 0 && (
                        <div className="points" style={{ marginTop: 8 }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="leaf" />派生词</p>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {enrichment.derivatives.map((d, i) => {
                              const derivWord = d.split(' ')[0];
                              const derivItem = allWords.find(w => w.term.toLowerCase() === derivWord.toLowerCase());
                              const derivExtra = derivItem ? cnWithPos(derivWord, getShortMeaning(derivItem.meaning), derivItem.pos, derivItem.meaningFull || derivItem.meaning) : extraWordInfo(derivWord);
                              return <span key={i} style={{ display: 'inline-block', background: derivItem ? 'var(--primary-light)' : 'var(--border-light)', borderRadius: 8, padding: '2px 8px', fontSize: 13, cursor: 'pointer' }} onClick={() => { if (derivItem) { openDetailItem(derivItem); if (settings.navAutoSpeak !== false) speak(derivWord, settings.speakRate); } else { speak(derivWord, settings.speakRate); } }}>{d}{derivExtra && <span style={{ opacity: 0.75, fontSize: 12 }}>（{derivExtra}）</span>}</span>;
                            })}
                          </div>
                        </div>
                      )}
                      {enrichment.synonyms.length > 0 && (
                        <div className="points" style={{ marginTop: 8 }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="pin" />近义词</p>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {enrichment.synonyms.map((s, i) => {
                              const synWord = extractEnglish(s).split(/\s+/)[0];
                              const synItem = allWords.find(w => w.term.toLowerCase() === synWord.toLowerCase());
                              const synExtra = synItem ? '' : extraWordInfo(synWord);
                              return <span key={i} style={{ display: 'inline-block', background: synItem ? 'var(--primary-light)' : 'var(--border-light)', borderRadius: 8, padding: '2px 8px', fontSize: 13, cursor: 'pointer' }} onClick={() => { if (synItem) { openDetailItem(synItem); if (settings.navAutoSpeak !== false) speak(synWord, settings.speakRate); } else { speak(synWord, settings.speakRate); } }}>{s}{synExtra && <span style={{ opacity: 0.75, fontSize: 12 }}>（{synExtra}）</span>}</span>;
                            })}
                          </div>
                        </div>
                      )}
                      {enrichment.antonyms.length > 0 && (
                        <div className="points" style={{ marginTop: 8 }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="bolt" />反义词</p>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {enrichment.antonyms.map((a, i) => {
                              const antWord = extractEnglish(a).split(/\s+/)[0];
                              const antItem = allWords.find(w => w.term.toLowerCase() === antWord.toLowerCase());
                              const antExtra = antItem ? '' : extraWordInfo(antWord);
                              return <span key={i} style={{ display: 'inline-block', background: antItem ? 'var(--danger-light)' : 'var(--border-light)', borderRadius: 8, padding: '2px 8px', fontSize: 13, cursor: 'pointer' }} onClick={() => { if (antItem) { openDetailItem(antItem); if (settings.navAutoSpeak !== false) speak(antWord, settings.speakRate); } else { speak(antWord, settings.speakRate); } }}>{a}{antExtra && <span style={{ opacity: 0.75, fontSize: 12 }}>（{antExtra}）</span>}</span>;
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  {/* 开启「答题后显示全部考点」或闪卡模式：显示关联词族和易混词 */}
                  {showDetail && (() => {
                    // v2.86.0：词族只由内置词根算法给出；联网同义词语义关联不混入，保证检索准确
                    const family = findWordFamily(displayCurrent.term, allWords);
                    const confusing = findConfusingWords(displayCurrent.term, allWords);
                    if (family.length === 0 && confusing.length === 0) return null;
                    return (
                      <>
                        {family.length > 0 && (
                          <div className="points" style={{ marginTop: 8 }}>
                            <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="link" />关联词族</p>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                              {family.map(item => {
                                const inBank = !!findWordInBank(item.term);
                                const inTotal = isInTotalBook(item.term);
                                return (
                                <span key={item.id} style={{ display: 'inline-block', background: inTotal ? '#d6e4de' : 'var(--primary-light)', borderRadius: 8, padding: '2px 8px', fontSize: 13, cursor: 'pointer' }}
                                  onClick={() => { if (inBank) openDetailItem(item); }}>
                                  {item.term} <small style={{ opacity: 0.7 }}>{item.pos}</small>
                                  {inTotal && <small className="totalBookBadge">总汇词库</small>}
                                  {!inBank && !inTotal && item.meaning && <small style={{ opacity: 0.75 }}>（<CnText item={item} />）</small>}
                                </span>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        {confusing.length > 0 && (
                          <div className="points" style={{ marginTop: 8 }}>
                            <p style={{ fontWeight: 600, color: 'var(--primary-dark)', marginBottom: 4 }}><Icon name="warn" />易混词</p>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                              {confusing.map(item => {
                                const inBank = !!findWordInBank(item.term);
                                return (
                                <span key={item.id} style={{ display: 'inline-block', background: inBank ? 'var(--primary-light)' : 'var(--border-light)', borderRadius: 8, padding: '2px 8px', fontSize: 13, cursor: 'pointer', border: '1px solid var(--border-light)' }}
                                  onClick={() => { openDetailItem(item); }}>
                                  {item.term} <small style={{ opacity: 0.7 }}>{item.pos}</small>
                                  {!inBank && <small style={{ opacity: 0.6, fontSize: 11 }}>（非当前词库）</small>}
                                </span>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </>
                    );
                  })()}
                  {(showAll || isFlashcard) && (displayCurrent.examples || []).length > 0 && (
                    <div className="examples">{displayCurrent.examples.map((e, i) => {
                      const [en, zh] = e.split('|||');
                      return (
                        <div key={i} className="examplePair">
                          <p className="exampleEn">{en}</p>
                          {zh && <p className="exampleZh">{zh}</p>}
                        </div>
                      );
                    })}</div>
                  )}
                  {/* v3.9.2：背诵自评三档（认识 / 模糊 / 不认识）→ 驱动复习间隔与错词本 */}
                  <div className="reciteMasteryRow" role="group" aria-label="背诵掌握度自评">
                    <button type="button" className="byyMasteryBtn known" onClick={() => rateReciteMastery('known')}>认识</button>
                    <button type="button" className="byyMasteryBtn vague" onClick={() => rateReciteMastery('vague')}>模糊</button>
                    <button type="button" className="byyMasteryBtn unknown" onClick={() => rateReciteMastery('unknown')}>不认识</button>
                  </div>
                  <div className="answerActions">
                    <button className="masterBtn" onClick={() => toggleProgress(displayCurrent)}>
                      {progress[termKey(displayCurrent.term)] === 'mastered' ? '取消掌握' : '标记掌握'}
                    </button>
                  </div>
                </div>
                );
              })()}

              {/* 底部导航按钮 */}
              <div className="navButtons">
                <button className="navBtn" onClick={prevCard}><Icon name="chevronLeft" />上一个</button>
                <button className={`navBtn ${autoJumping ? 'autoJumpBtn' : ''}`} onClick={nextCard}>{autoJumping ? '即将自动跳转...' : <>下一个<Icon name="chevronRight" /></>}</button>
                <button className="navBtn skipBtn" onClick={nextCard}>跳过</button>
              </div>
            </div>
          ) : bookDataLoad.status === 'error' ? (
            /* v2.79.0：分片下载失败要有明确出口，不能让用户对着「加载中」一直等 */
            <div className="empty bookDataFail" style={{ textAlign: 'center', padding: '28px 18px' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: '#b91c1c', marginBottom: 8 }}>词库数据加载失败</div>
              <div style={{ fontSize: 13, color: '#6b7280', lineHeight: 1.6, marginBottom: 16 }}>
                {bookDataLoad.reason}
                {bookDataLoad.failedCount > 1 ? `（共 ${bookDataLoad.failedCount} 本词库未加载）` : ''}
              </div>
              <button
                type="button"
                className="bookDataRetryBtn"
                onClick={handleRetryBookData}
                style={{ padding: '9px 26px', fontSize: 14, fontWeight: 600, color: '#fff', background: '#2563eb', border: 0, borderRadius: 10, cursor: 'pointer' }}
              >重试</button>
            </div>
          ) : bookDataLoad.status === 'loading' ? (
            /* v2.79.0：网页版首屏会先出界面，词库数据在后台下载，这里给个明确的等待提示 */
            <div className="empty">词库加载中…<br />首次打开需要下载词库数据，请稍等 1~2 秒。</div>
          ) : (
            <ByyEmptyState
              title={practiceMode === 'sentence' ? '当前词库暂无可用例句' : '当前筛选下没有可练习内容'}
              hint={practiceMode === 'sentence'
                ? '例句语境模式建议切换到「近五年真题高频词」，或在其他词库中挑选带例句的单词。'
                : '可重置筛选条件后继续练习，已学进度不会丢失。'}
              actionText="重置筛选"
              onAction={() => {
                setTypeFilter('全部'); setIndex(0);
                if (practiceMode === 'sentence') setPracticeMode('en-to-cn');
              }}
            />
          )}
        </section>
      )}

      {/* ====== 听读页（音乐播放器式：自动播英文+中文） ====== */}
      {section === 'listen' && (
        <section className="panel listenPage">
          <div className="listenTop">
            <div className="multiBookSelect" style={{ position: 'relative', flex: 1 }}>
              <button className="multiBookBtn" onClick={() => toggleListenPanel('books')}>
                {listenActiveBook.name}<Icon name="chevronDown" />
              </button>
              {listenShowBooks && (
                <div className="bookPickerDropdown">
                  <div className="bookPickerActions">
                    <button onClick={() => { stopListenPlayback(); setListenBookIds(['gaokao-3500']); try { localStorage.setItem(LISTEN_BOOKS_KEY, 'gaokao-3500'); } catch (e) {} }}>重置</button>
                  </div>
                  {wrongWords.length > 0 && (
                    <label className="bookPickerItem">
                      <input type="checkbox" checked={listenBookIds.includes('wrong-words')} onChange={() => toggleListenBook('wrong-words')} />
                      <span style={{ color: '#ef4444', fontWeight: 600 }}>错词本</span>
                      <span className="bookCount">({wrongWords.length})</span>
                    </label>
                  )}
                  {books.filter(b => !b.id.includes('confused') && !b.id.includes('dual-sentiment') && !hiddenBookIds.includes(b.id)).map(b => (
                    <label key={b.id} className="bookPickerItem">
                      <input type="checkbox" checked={listenBookIds.includes(b.id)} onChange={() => toggleListenBook(b.id)} />
                      <span>{b.name}</span>
                      <span className="bookCount">({(b.items || []).length || b.total || 0})</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <span className="progressTag">{listenDisplayQueue.length ? (listenIndex + 1) : 0}/{listenDisplayQueue.length}</span>
          </div>

          {/* 是否隐藏已掌握 / 是否只播放已掌握 */}
          <div className="listenFilterRow">
            <button className={listenFilter === 'all' ? 'on' : ''} onClick={() => changeListenFilter('all')}>全部 {listenStats.total}</button>
            <button className={listenFilter === 'hide' ? 'on' : ''} onClick={() => changeListenFilter('hide')}>隐藏已掌握 {listenStats.remaining}</button>
            <button className={listenFilter === 'only' ? 'on' : ''} onClick={() => changeListenFilter('only')}>仅已掌握 {listenStats.mastered}</button>
          </div>
          <div className="listenHint">
            {listenFilter === 'hide' ? '已自动跳过标记为掌握的单词' : listenFilter === 'only' ? '只播放已标记掌握的单词，用于巩固复习' : '播放词库内全部单词'}
          </div>

          {/* 播放器主体（v3.9.3：音乐播放器式唱片 + 进度 + 播控） */}
          <div className={'listenCard lpCard' + (listenPlaying ? ' playing' : '') + (listenPlaying && !listenPaused ? ' live' : '')}>
            <div className="lpAura" aria-hidden="true" />
            <div className="listenStatusRow lpTopRow">
              <span className={'listenStatusPill' + (listenPlaying && !listenPaused ? ' live' : '')}>
                {listenBuildInfo ? '音频生成中' : (listenPlaying && !listenPaused ? '正在播放' : listenPlaying ? '已暂停' : '待播放')}
              </span>
              <span className="listenCountPill">
                {listenDisplayQueue.length ? (listenIndex + 1) : 0} / {listenDisplayQueue.length}
              </span>
            </div>

            <div className="lpHero">
              <div className={'listenCoverArt lpDisc' + (listenPlaying && !listenPaused ? ' spin' : '')}>
                <span className="lpDiscRing" aria-hidden="true" />
                <span className="lpDiscLabel">{listenCurrent && listenCurrent.term ? String(listenCurrent.term).trim().charAt(0).toUpperCase() : <Icon name="headphones" size={30} />}</span>
              </div>
              <div className="lpTitleWrap">
                {listenCurrent ? (
                  <React.Fragment>
                    {/* key 随序号变化触发淡入，换词时视觉明显 */}
                    <div className="listenWord" key={'w_' + listenIndex + '_' + (listenCurrent.term || '')}>{listenCurrent.term}</div>
                    <div className="listenSubRow lpSubRow">
                      {listenCurrent.phonetic ? <span className="listenPhonetic">{listenCurrent.phonetic}</span> : null}
                      {listenCurrent.pos ? <span className="listenPosTag">{listenCurrent.pos}</span> : null}
                    </div>
                    <div className="listenMeaning lpMeaning"><Meanings text={listenCurrent.meaning} term={listenCurrent.term} pos={listenCurrent.pos} full={listenCurrent.meaningFull || listenCurrent.meaning} /></div>
                  </React.Fragment>
                ) : (
                  <div className="listenEmpty">
                    <div>{listenStats.total === 0 ? '当前词库没有单词' : (listenFilter === 'only' ? '还没有标记为已掌握的单词' : '没有可播放的单词')}</div>
                    {(listenFilter !== 'all' || listenBookIds.length > 0) && (
                      <button type="button" className="byyResetBtn" onClick={() => changeListenFilter('all')}>重置筛选</button>
                    )}
                  </div>
                )}
              </div>
            </div>
            {listenBuildInfo ? <div className="listenBuildTip">{listenBuildInfo}</div> : null}

            {listenDur > 0 ? (
              <div className="listenSeekRow lpSeekRow">
                <input
                  className="listenSeek lpSeek"
                  type="range"
                  min={0}
                  max={listenDur}
                  step={200}
                  aria-label="播放进度"
                  style={{ '--p': Math.round(Math.min(100, Math.max(0, (seekDragging ? seekDraft : listenPos) / listenDur * 100))) + '%' }}
                  value={Math.min(seekDragging ? seekDraft : listenPos, listenDur)}
                  onPointerDown={e => beginSeek(Number(e.currentTarget.value))}
                  onTouchStart={e => beginSeek(Number(e.currentTarget.value))}
                  onChange={e => onSeekChange(Number(e.target.value))}
                  onPointerUp={commitSeek}
                  onTouchEnd={commitSeek}
                  onMouseUp={commitSeek}
                  onKeyUp={commitSeek}
                  onBlur={commitSeek}
                />
                <div className="listenTimeRow lpTimeRow">
                  <span>{fmtDuration(seekDragging ? seekDraft : listenPos)}</span>
                  <span>{fmtDuration(listenDur)}</span>
                </div>
              </div>
            ) : (
              <div className="listenBar lpBar">
                <div className="listenBarFill" style={{ width: `${listenDisplayQueue.length ? ((listenIndex + 1) / listenDisplayQueue.length * 100) : 0}%` }} />
              </div>
            )}

            <div className="listenControls lpTransport">
              <button className="listenSkipBtn lpSideBtn" onClick={listenPrev} disabled={!listenDisplayQueue.length} title="上一句" aria-label="上一句"><Icon name="prev" /></button>
              <button className="listenPlayBtn lpPlayBtn" onClick={toggleListenPlay} disabled={!listenDisplayQueue.length} title="播放/暂停" aria-label={listenPlaying && !listenPaused ? '暂停' : '播放'}>
                {listenPlaying && !listenPaused ? <Icon name="pause" /> : <Icon name="play" />}
              </button>
              <button className="listenSkipBtn lpSideBtn" onClick={listenNext} disabled={!listenDisplayQueue.length} title="下一句" aria-label="下一句"><Icon name="next" /></button>
              <button className="listenMp3Btn lpMoreBtn" onClick={downloadCurrentMp3} disabled={!listenCurrent} title="下载本词 MP3" aria-label="下载本词 MP3"><Icon name="download" /></button>
            </div>

            <div className="listenMeta lpMeta">
              {listenActiveBook.name} · 第 {listenDisplayQueue.length ? listenIndex + 1 : 0} / {listenDisplayQueue.length} 词 · 已掌握 {listenStats.mastered} / {listenStats.total}
            </div>
            {listenSystemPlayerOn() && mediaDiag && mediaDiag.ok ? (
              <div className="lpSysBadge"><span className="lpDot" />已接入系统媒体播控 · 锁屏 / 控制中心 / 耳机可用</div>
            ) : null}
          </div>

          {isNativeApp && mediaDiag && !mediaDiag.ok ? (
            <div className="lpMediaWarn" role="alert">
              <Icon name="bellOff" />
              <div className="lpMediaWarnText">
                <b>系统控制面板未开启</b>
                <span>{mediaBlocked || '通知权限或通知开关被关闭'}，开启后锁屏、控制中心与耳机才能控制听读播放</span>
              </div>
              <button type="button" onClick={() => {
                try {
                  notifAskedRef.current = true;
                  if (window.NativePlayer && window.NativePlayer.requestNotificationPermission) window.NativePlayer.requestNotificationPermission();
                  else if (window.NativeAudio && window.NativeAudio.openNotificationSettings) window.NativeAudio.openNotificationSettings();
                } catch (e) {}
                setTimeout(() => { if (refreshMediaDiagRef.current) refreshMediaDiagRef.current(); }, 900);
              }}>开启</button>
            </div>
          ) : null}

          {/* 快捷开关（v3.9.3：音乐播放器式操作条） */}
          <div className="listenChips lpChips">
            <button onClick={() => updateListenCfg({ loop: listenCfg.loop === 'list' ? 'one' : (listenCfg.loop === 'one' ? 'off' : 'list') })}>
              {listenCfg.loop === 'list' ? '列表循环' : listenCfg.loop === 'one' ? '单曲循环' : '顺序播放'}
            </button>
            <button className={listenShowSpeed ? 'on' : ''} onClick={() => toggleListenPanel('speed')}>
              {listenCfg.rate.toFixed(2)}x
            </button>
            <button className={listenCfg.shuffle ? 'on' : ''} onClick={() => updateListenCfg({ shuffle: !listenCfg.shuffle })}>随机</button>
            <button className={listenShowTimer ? 'on' : (sleepTimer > 0 ? 'on' : '')} onClick={() => toggleListenPanel('timer')}>{sleepTimer > 0 ? (Math.max(1, Math.ceil(sleepRemainSec / 60)) + ' 分钟') : '定时'}</button>
            <button className={listenShowCfg ? 'on' : ''} onClick={() => toggleListenPanel('cfg')}>参数</button>
            <button className={listenShowMp3 ? 'on' : ''} onClick={() => toggleListenPanel('mp3')}>MP3</button>
            <button className={listenShowPL ? 'on' : ''} onClick={() => toggleListenPanel('pl')}>列表</button>
          </div>

          {/* v3.9.3：定时关闭（睡前听读） */}
          {listenShowTimer && (
            <div className="listenSettings lpPanel">
              <div className="sheetHead">
                <b><Icon name="clock" />定时关闭</b>
                <button className="sheetClose" onClick={() => setListenPanel(null)}>完成</button>
              </div>
              <div className="listenSeg lpTimerSeg">
                {[0, 15, 30, 60].map(m => (
                  <button key={m} className={sleepTimer === m ? 'on' : ''} onClick={() => { toggleSleepTimer(m); if (m > 0) setListenPanel(null); }}>{m === 0 ? '关闭' : m + ' 分钟'}</button>
                ))}
              </div>
              <div className="lpPanelHint">{sleepTimer > 0 ? ('剩余 ' + Math.floor(sleepRemainSec / 60) + ':' + String(sleepRemainSec % 60).padStart(2, '0') + ' 后自动暂停播放（锁屏 / 后台同样生效）') : '到点自动暂停，锁屏与后台同样生效，适合睡前/通勤听读'}</div>
            </div>
          )}

          {/* v2.76.0：MP3 下载面板（全参数自定义 + 自定义保存目录 + 面板内关闭） */}
          {listenShowMp3 && (
            <div className="listenSettings">
              <div className="sheetHead">
                <b><Icon name="download" />MP3 下载</b>
                <button className="sheetClose" onClick={() => setListenPanel(null)}>完成</button>
              </div>
              <div className="listenSettingRow">
                <span>范围</span>
                <div className="listenSeg">
                  {[20, 50, 100, 300].map(n => (
                    <button key={n} className={mp3Count === n && !mp3CustomCount ? 'on' : ''} onClick={() => { setMp3Count(n); setMp3CustomCount(''); }}>{n} 词</button>
                  ))}
                  <button className={mp3Count === 0 && !mp3CustomCount ? 'on' : ''} onClick={() => { setMp3Count(0); setMp3CustomCount(''); }}>全部</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>自定义</span>
                <div className="mp3NumRow">
                  <label>从第
                    <input type="number" min="1" inputMode="numeric" value={mp3Start}
                      onChange={(e) => setMp3Start(e.target.value.replace(/[^0-9]/g, ''))} />词
                  </label>
                  <label>取
                    <input type="number" min="1" inputMode="numeric" placeholder={String(mp3Count > 0 ? mp3Count : listenDisplayQueue.length)} value={mp3CustomCount}
                      onChange={(e) => setMp3CustomCount(e.target.value.replace(/[^0-9]/g, ''))} />词
                  </label>
                  <span className="muted">共 {listenDisplayQueue.length} 词</span>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>音频内容</span>
                <div className="listenSeg">
                  <button className={mp3SaveScope === 'both' ? 'on' : ''} onClick={() => setMp3SaveScope('both')}>英+中</button>
                  <button className={mp3SaveScope === 'en' ? 'on' : ''} onClick={() => setMp3SaveScope('en')}>仅英文</button>
                  <button className={mp3SaveScope === 'zh' ? 'on' : ''} onClick={() => setMp3SaveScope('zh')}>仅中文</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>导出语速</span>
                <div className="listenSeg">
                  {[0.75, 1, 1.25, 1.5].map(r => (
                    <button key={r} className={(mp3Rate || listenCfg.rate) === r ? 'on' : ''} onClick={() => setMp3Rate(r)}>{r.toFixed(2)}x</button>
                  ))}
                  <button className={mp3Rate === null ? 'on' : ''} onClick={() => setMp3Rate(null)}>跟随听读</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>文件名</span>
                <input className="mp3NameInput" value={mp3Name} placeholder="背群英听读MP3"
                  onChange={(e) => setMp3Name(e.target.value.slice(0, 40))} />
              </div>
              <div className="listenSettingRow">
                <span>保存目录</span>
                <div className="mp3DirRow">
                  <span className="mp3DirLabel" title={mp3Dir || '下载/背群英'}>
                    <Icon name="folder" />{mp3Dir || '默认：下载/背群英'}
                  </span>
                  <button className="smallBtn" onClick={mp3PickDir}>选择</button>
                </div>
              </div>
              <button className="primary mp3Go" onClick={doDownloadMp3} disabled={mp3Busy}>
                {mp3Busy ? `打包中 ${mp3State ? mp3State.done : 0}/${mp3State ? mp3State.total : 0}` : '开始下载 MP3 压缩包'}
              </button>
              {mp3State && !mp3Busy && (
                <div className="mp3Result">
                  <Icon name="check" />
                  <span>{mp3State.msg}</span>
                </div>
              )}
            </div>
          )}

          {/* v2.69.0 语速快捷轮盘 */}
          {listenShowSpeed && (
            <div className="listenSettings listenSpeedSheet">
              <div className="sheetHead">
                <b><Icon name="bolt" />语速</b>
                <button className="sheetClose" onClick={() => setListenPanel(null)}>完成</button>
              </div>
              <WheelPicker values={WHEEL_RATE} value={listenCfg.rate} onChange={function (v) { updateListenCfg({ rate: v }); }} format={function (v) { return v.toFixed(2) + 'x'; }} width={180} />
            </div>
          )}

          {/* 朗读参数 */}
          {listenShowCfg && (
            <div className="listenSettings">
              <div className="sheetHead">
                <b><Icon name="sliders" />朗读参数</b>
                <button className="sheetClose" onClick={() => setListenPanel(null)}>完成</button>
              </div>
              {/* v2.70.0 数值参数改为横向轮盘：左右滑动选择，精度自定义 */}
              <div className="wheelRow">
                <span className="wheelRowLabel">英文遍数</span>
                <WheelPicker values={WHEEL_EN_REPEAT} value={listenCfg.enRepeat} onChange={function (n) { updateListenCfg({ enRepeat: n }); }} format={function (v) { return v + ' 遍'; }} />
              </div>
              <div className="wheelRow">
                <span className="wheelRowLabel">中文遍数</span>
                <WheelPicker values={WHEEL_ZH_REPEAT} value={listenCfg.zhRepeat} onChange={function (n) { updateListenCfg({ zhRepeat: n }); }} format={function (v) { return v === 0 ? '不读中文' : v + ' 遍'; }} />
              </div>
              <div className="wheelRow">
                <span className="wheelRowLabel">语速</span>
                <WheelPicker values={WHEEL_RATE} value={listenCfg.rate} onChange={function (v) { updateListenCfg({ rate: v }); }} format={function (v) { return v.toFixed(2) + 'x'; }} />
              </div>
              <div className="wheelRow">
                <span className="wheelRowLabel">词间间隔</span>
                <WheelPicker values={WHEEL_WORD_GAP} value={listenCfg.wordGap} onChange={function (v) { updateListenCfg({ wordGap: v }); }} format={function (v) { return v + ' 秒'; }} />
              </div>
              <div className="wheelRow">
                <span className="wheelRowLabel">遍间隔</span>
                <WheelPicker values={WHEEL_INNER_GAP} value={listenCfg.innerGap} onChange={function (v) { updateListenCfg({ innerGap: v }); }} format={function (v) { return v + ' 秒'; }} />
              </div>
              <div className="listenSettingRow">
                <span>朗读顺序</span>
                <div className="listenSeg">
                  <button className={listenCfg.order === 'en-zh' ? 'on' : ''} onClick={() => updateListenCfg({ order: 'en-zh' })}>英→中</button>
                  <button className={listenCfg.order === 'zh-en' ? 'on' : ''} onClick={() => updateListenCfg({ order: 'zh-en' })}>中→英</button>
                  <button className={listenCfg.order === 'en' ? 'on' : ''} onClick={() => updateListenCfg({ order: 'en' })}>仅英文</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>后台播放</span>
                <div className="listenSeg">
                  <button className={listenCfg.systemPlayer !== false ? 'on' : ''} onClick={() => updateListenCfg({ systemPlayer: true })}>系统播放器</button>
                  <button className={listenCfg.systemPlayer === false ? 'on' : ''} onClick={() => updateListenCfg({ systemPlayer: false })}>仅应用内</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>中文发音</span>
                <div className="listenSeg">
                  <button className={listenCfg.zhSource === 'auto' ? 'on' : ''} onClick={() => updateListenCfg({ zhSource: 'auto' })}>自动·推荐</button>
                  <button className={listenCfg.zhSource === 'net' ? 'on' : ''} onClick={() => updateListenCfg({ zhSource: 'net' })}>网络配音</button>
                  <button className={listenCfg.zhSource === 'system' ? 'on' : ''} onClick={() => updateListenCfg({ zhSource: 'system' })}>手机语音</button>
                </div>
              </div>
              {(listenCfg.zhSource === 'net' || listenCfg.zhSource === 'auto') && (
                <React.Fragment>
                  <div className="listenSettingRow">
                    <span>配音音色</span>
                    <div className="listenSeg">
                      {[[0, '晓晓·女'], [3, '云希·男'], [4, '晓伊·活力']].map(function (v) {
                        return <button key={v[0]} className={listenCfg.zhVoice === v[0] ? 'on' : ''} onClick={() => updateListenCfg({ zhVoice: v[0] })}>{v[1]}</button>;
                      })}
                    </div>
                  </div>
                  <div className="listenTip" style={{ fontSize: 12, color: '#64748b' }}>
                    音色切换依赖神经语音通道；该通道不可用时统一使用云端配音（不切换音色）。
                  </div>
                </React.Fragment>
              )}
              {listenBuildInfo && <div className="listenTip" style={{ color: '#2563eb', fontWeight: 600 }}>{listenBuildInfo}</div>}
              {mediaBlocked && (
                <div className="listenTip mediaWarn" onClick={() => {
                  try { window.NativeAudio && window.NativeAudio.openNotificationSettings && window.NativeAudio.openNotificationSettings(); } catch (e) {}
                }}>
                  <Icon name="bellOff" />
                  <span>控制中心看不到播放卡片：{mediaBlocked}。点此处去开启通知</span>
                </div>
              )}
              {ttsEngine && (
                <div className="listenTip" style={{ color: '#64748b' }}>
                  <Icon name="music" />
                  <span>中文语音引擎：{ttsEngine}</span>
                </div>
              )}
            </div>
          )}

          {/* 播放列表（v2.66.0：稳定分块窗口 + 自动滚动跟随当前词） */}
          {listenShowPL && (
            <div className="listenPlaylist" ref={listenPlRef}>
              <div className="sheetHead">
                <b><Icon name="list" />播放列表</b>
                <button className="sheetClose" onClick={() => setListenPanel(null)}>完成</button>
              </div>
              {(() => {
                const total = listenDisplayQueue.length;
                if (!total) return <div className="listenEmpty">暂无单词</div>;
                // 按 30 词一块取窗口：块内序号变化不重建列表（避免整列表跳动），
                // 再由 useEffect 的 scrollIntoView 把当前词稳稳居中。
                const BLOCK = 30;
                const startAt = Math.max(0, Math.floor(listenIndex / BLOCK) * BLOCK - BLOCK);
                const endAt = Math.min(total, startAt + BLOCK * 4);
                const rows = [];
                for (let i2 = startAt; i2 < endAt; i2++) {
                  const it = listenDisplayQueue[i2];
                  const on = i2 === listenIndex;
                  rows.push(
                    <button
                      key={(it.term || '') + '_' + i2}
                      ref={on ? listenPlCurRef : null}
                      className={'listenPLItem' + (on ? ' on' : '')}
                      onClick={() => jumpListenTo(i2)}
                    >
                      <span className="listenPLIdx">{i2 + 1}</span>
                      <span className="listenPLTerm">{it.term}</span>
                      <span className="listenPLMeaning"><Meanings text={it.meaning} term={it.term} pos={it.pos} full={it.meaningFull || it.meaning} /></span>
                      {on && listenPlaying && !listenPaused ? <span className="listenPLWave"><i /><i /><i /></span> : null}
                    </button>
                  );
                }
                return rows;
              })()}
            </div>
          )}
        </section>
      )}

      {/* ====== 错词本页 ====== */}
      {section === 'wrong' && (
        <section className="panel">
          <div className="libraryHeader">
            <h2 className="sectionTitle">错词本</h2>
            {wrongWords.length > 0 && <button className="smallBtn dangerGhost" onClick={clearWrongWords}>清空</button>}
          </div>
          <p className="muted">答错的单词会自动加入这里，方便集中复习。掌握后可移除。</p>
          {wrongWords.length > 0 && (
            <input
              type="text"
              placeholder="搜索错词..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ marginTop: 12 }}
            />
          )}
          {(() => {
            const filteredWrong = wrongWords.filter(item =>
              !search || `${item.term}${item.meaning}${item.pos}`.toLowerCase().includes(search.toLowerCase())
            );
            if (filteredWrong.length === 0) return (
              <ByyEmptyState
                title={search ? '没有找到匹配的错词' : BYY_WRONG_EMPTY.title}
                hint={search ? '换个关键词试试，或重置筛选条件。' : BYY_WRONG_EMPTY.hint}
                actionText={search ? '重置筛选' : BYY_WRONG_EMPTY.btn}
                onAction={() => { if (search) setSearch(''); else setSection('learn'); }}
              />
            );
            return (
            <div className="list">
              {filteredWrong.map(item => (
                <article key={item.id} className="listItem" onClick={() => openDetailItem(item)}>
                  <div className="listItemMain">
                    <div className="listItemTitle">
                      <h3 style={{ color: '#ef4444' }}>{item.term}</h3>
                      {item.phonetic && <span className="phoneticSmall">{item.phonetic}</span>}
                      {item.pos && <span className="posTag" style={{ color: posColor(item.pos), background: posColor(item.pos) + '18' }}>{item.pos}</span>}
                    </div>
                    <p><CnText item={item} /></p>
                    <small>
                      {item.sourceBooks && item.sourceBooks.length > 0
                        ? `词库：${item.sourceBooks.join('、')}`
                        : `来源：${item.source || '未知'}`}
                      · {new Date(item.wrongAt).toLocaleDateString()}
                    </small>
                  </div>
                  <div className="listActions" onClick={e => e.stopPropagation()}>
                    <button className="smallBtn" onClick={() => speak(item.term, settings.speakRate)}><Icon name="speaker" /></button>
                    <button className="smallBtn masterBtn" onClick={() => { toggleProgress(item); removeWrongWord(item.id); }}>已掌握</button>
                    <button className="smallBtn dangerGhost" onClick={() => removeWrongWord(item.id)}>移除</button>
                  </div>
                </article>
              ))}
            </div>
            );
          })()}
        </section>
      )}

      {/* ====== 词库页 ====== */}
      {section === 'library' && (
        <section className="panel">
          <div className="libraryHeader">
            <div className="multiBookSelect" style={{ position: 'relative', flex: 1 }}>
              <button className="multiBookBtn" onClick={() => setShowBookPicker2(!showBookPicker2)}>
                {activeBook.name}<Icon name="chevronDown" />
              </button>
              {showBookPicker2 && (
                <div className="bookPickerDropdown">
                  <div className="bookPickerActions">
                    <button onClick={selectAllLibraryBooks}>{books.filter(b => !hiddenBookIds.includes(b.id)).every(b => libraryBookIds.includes(b.id)) ? '全不选' : '全选'}</button>
                    <button onClick={() => { setLibraryBookIds(['gaokao-3500']); try { localStorage.setItem('gaokao_library_books', 'gaokao-3500'); } catch {} }}>重置</button>
                  </div>
                  {books.filter(b => !hiddenBookIds.includes(b.id)).map(b => (
                    <label key={b.id} className="bookPickerItem">
                      <input type="checkbox" checked={libraryBookIds.includes(b.id)} onChange={() => switchLibraryBook(b.id)} />
                      <span>{b.name}</span>
                      <span className="bookCount">({(b.items || []).length || b.total || 0})</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <button onClick={createBook}>+ 新建</button>
            <button className="exportVocabBtn" onClick={() => setShowExport(!showExport)}>导出词库</button>
          </div>
          {showExport && (
            <div className="exportPanel">
              <div className="listenSettingRow">
                <span>导出范围</span>
                <div className="listenSeg">
                  <button className={exportScope === 'book' ? 'on' : ''} onClick={() => setExportScope('book')}>当前词库</button>
                  <button className={exportScope === 'filtered' ? 'on' : ''} onClick={() => setExportScope('filtered')}>筛选结果</button>
                  <button className={exportScope === 'all' ? 'on' : ''} onClick={() => setExportScope('all')}>全部词库</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>导出顺序</span>
                <div className="listenSeg">
                  <button className={exportOrder === 'freq' ? 'on' : ''} onClick={() => { setExportOrder('freq'); setExportMsg(''); }}>按考频（高频优先）</button>
                  <button className={exportOrder === 'source' ? 'on' : ''} onClick={() => { setExportOrder('source'); setExportMsg(''); }}>词库原顺序</button>
                </div>
              </div>
              <div className="listenTip exportOrderTip">
                {exportOrder === 'freq'
                  ? (examFreqReady
                    ? '已按高考考频排序：高频 → 中频 → 低频 → 基础；同档按真题出现次数降序。与「优先背诵高频词」使用同一套数据，导入词按联网参考等级排在对应档位。'
                    : '考频数据正在载入，载入完成后会自动按考频排序；此时先保持词库原顺序。')
                  : '已切换为词库原顺序，不按考频重排。'}
              </div>
              <div className="listenSettingRow">
                <span>掌握状态</span>
                <div className="listenSeg">
                  <button className={exportScope === 'mastered' ? 'on' : ''} onClick={() => setExportScope('mastered')}>已掌握</button>
                  <button className={exportScope === 'unmastered' ? 'on' : ''} onClick={() => setExportScope('unmastered')}>未掌握</button>
                  <button className={exportScope === 'wrong' ? 'on' : ''} onClick={() => setExportScope('wrong')}>错词本</button>
                </div>
              </div>
              <div className="listenSettingRow">
                <span>分隔方式</span>
                <InlineSelect
                  value={exportSep}
                  onChange={v => { setExportSep(v); setExportMsg(''); }}
                  options={[
                    { value: 'space', label: '空格（单词 释义）' },
                    { value: 'tab', label: 'Tab（粘进 Excel）' },
                    { value: 'comma', label: '逗号（单词, 释义）' },
                    { value: 'semi', label: '分号（单词; 释义）' },
                    { value: 'word', label: '仅单词（不带释义）' },
                    { value: 'custom', label: '自定义分隔符…' },
                  ]}
                />
              </div>
              {exportSep === 'custom' && (
                <div className="listenSettingRow">
                  <span>自定义</span>
                  <input
                    className="exportSepInput"
                    value={exportSepCustom}
                    placeholder="输入分隔符，如 | 或 —— （可用 \t 表示制表符）"
                    onChange={e => { setExportSepCustom(e.target.value); setExportMsg(''); }}
                  />
                </div>
              )}
              <div className="exportPreview">
                <div className="exportPreviewTitle">格式预览（前 2 行；· = 空格，⇥ = Tab）</div>
                <pre className="exportPreviewBody">{exportPreview()}</pre>
              </div>
              <div className="exportActions">
                <button className="primary" onClick={doCopyExport}>复制到剪贴板</button>
                <button className="primary ghost" onClick={doDownloadExport}>下载 txt</button>
              </div>
              {exportMsg ? <div className="listenTip exportMsgBox">{exportMsg}</div> : null}
              {/* v2.72.0 百词斩直导：固定英文逗号 + 纯单词，粘贴即导入 */}
              {(() => {
                const info = getBcBatchText(bcBatch);
                if (!info.total) return null;
                return (
                  <div className="bcDirectBox">
                    <div className="bcDirectHead">
                      <b>百词斩直导</b>
                      <span>共 {info.total} 词 · {info.totalBatches} 批（每批 ≤500）</span>
                    </div>
                    <p className="bcDirectTip">格式为英文逗号分隔的纯单词，百词斩「词本 → 添加单词」长按粘贴即可直接导入，不需要再改格式。</p>
                    <div className="exportActions">
                      {info.batch > 0 && <button onClick={() => setBcBatch(info.batch - 1)}>上一批</button>}
                      <button className="primary" style={{ flex: 1 }} onClick={doCopyBcBatch}>复制第 {info.batch + 1}/{info.totalBatches} 批</button>
                      {info.batch + 1 < info.totalBatches && <button onClick={() => setBcBatch(info.batch + 1)}>下一批</button>}
                    </div>
                  </div>
                );
              })()}
              <div className="listenTip">按「导出顺序」输出；「复制到剪贴板」按上面选的分隔方式输出「单词 + 释义」，适合 Excel / 墨墨 / Anki；「百词斩直导」固定英文逗号 + 纯单词，是百词斩能直接吃下的格式。下载的文件名会标明所用顺序。</div>
            </div>
          )}
          <input className="searchInput" value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索英文、中文、词性、高考考点（如 doing、介词）..." />
          {/* 词性分类标签（横向滚动） */}
          <div className="posFilterRow">
            {posFilterList.map(f => (
              <button key={f.id} className={`posFilterBtn ${posFilter === f.id ? 'active' : ''}`} onClick={() => { setPosFilter(f.id); setIndex(0); }}>{f.label}</button>
            ))}
          </div>
          {/* 词条列表 */}
          <div className="list">
            {filteredItems.slice(0, libraryLimit).map(item => (
              <article key={item.id} className="listItem" onClick={() => openDetailItem(item)}>
                <div className="listItemMain">
                  <div className="listItemTitle">
                    <h3 style={{ color: wordStatusColor(item, progress, wrongWords) || freqColor(item.frequency) }}>{item.term}</h3>
                    {item.phonetic && <span className="phoneticSmall">{item.phonetic}</span>}
                    {item.pos && <span className="posTag" style={{ color: posColor(item.pos), background: posColor(item.pos) + '18' }}>{item.pos}</span>}
                    <span className="freqTag" style={{ color: freqColor(item.frequency), borderColor: freqColor(item.frequency) }}>{item.frequency}</span>
                    {examFreqReady && <ExamFreqTag term={item.term} compact />}
                  </div>
                  <p><CnText item={item} /></p>
                  {searchDebounced.trim() && getPointSnippet(item.term, searchDebounced.trim(), 46) && (
                    <p className="pointSnippet">考点 · {getPointSnippet(item.term, searchDebounced.trim(), 46)}</p>
                  )}
                </div>
                <div className="listActions" onClick={e => e.stopPropagation()}>
                  <button className="smallBtn" onClick={() => speak(item.term, settings.speakRate)}><Icon name="speaker" /></button>
                  <button className={`smallBtn ${progress[termKey(item.term)] === 'mastered' ? 'masterBtn' : ''}`} onClick={() => toggleProgress(item)}>
                    {progress[termKey(item.term)] === 'mastered' ? '已掌握' : '未掌握'}
                  </button>
                  {activeBook.editable && <button className="smallBtn dangerGhost" onClick={() => deleteItem(item.id)}>删</button>}
                </div>
              </article>
            ))}
          </div>
          {filteredItems.length > libraryLimit && (
            <button className="primary" style={{ width: '100%', marginTop: 8 }} onClick={() => setLibraryLimit(n => n + 60)}>
              加载更多（剩余 {filteredItems.length - libraryLimit} 个）
            </button>
          )}
        </section>
      )}

      {/* ====== 温习页面（全屏覆盖，从"我的"页面打开） ====== */}
      {showReview && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'var(--bg)', zIndex: 1000,
          overflowY: 'auto', WebkitOverflowScrolling: 'touch',
        }}>
          <div style={{ maxWidth: 600, margin: '0 auto', padding: '16px 16px 80px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <button className="closeBtn" onClick={() => setShowReview(false)} title="返回" style={{ flexShrink: 0 }}><Icon name="chevronLeft" /></button>
              <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>温习</h2>
            </div>
            <div style={{ textAlign: 'center', margin: '0 0 8px', padding: '10px 16px', background: 'linear-gradient(135deg, #f0f7ff 0%, #fff8f0 100%)', borderRadius: 10, border: '1px solid var(--border)' }}>
              <p style={{ fontSize: 17, fontWeight: 700, color: 'var(--primary-dark)', margin: 0, letterSpacing: 2 }}>温故而知新，可以为师矣</p>
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '4px 0 0' }}>——《论语·为政》</p>
            </div>
            <p className="muted" style={{ margin: '8px 0' }}>按日期回顾每天学习的单词，支持列表浏览和背诵两种模式。</p>

          {/* 日期选择器：显示有学习记录的日期 */}
          {(() => {
            const studyDates = Object.keys(studyWordsLog).filter(d => studyWordsLog[d] && studyWordsLog[d].length > 0).sort().reverse();
            if (studyDates.length === 0) {
              return <div className="empty" style={{ marginTop: 16 }}>还没有学习记录，去背诵几个单词吧！</div>;
            }
            return (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '12px 0', borderBottom: '1px solid var(--border)' }}>
                  {studyDates.map(d => {
                    const dateObj = new Date(d);
                    const isToday = d === getToday();
                    const isSelected = d === reviewDate;
                    const count = studyWordsLog[d].length;
                    return (
                      <button key={d} style={{
                        flexShrink: 0, padding: '8px 12px', borderRadius: 8, border: '1px solid',
                        borderColor: isSelected ? 'var(--primary)' : 'var(--border)',
                        background: isSelected ? 'var(--primary-light)' : 'transparent',
                        fontWeight: isSelected ? 700 : 400, fontSize: 13, cursor: 'pointer',
                        color: isSelected ? 'var(--primary-dark)' : 'var(--text)',
                      }} onClick={() => { setReviewDate(d); setReviewIndex(0); setReviewShowBack(false); setReviewSelected(''); }}>
                        <div>{isToday ? '今天' : `${dateObj.getMonth() + 1}月${dateObj.getDate()}日`}</div>
                        <small style={{ opacity: 0.7 }}>{count}词</small>
                      </button>
                    );
                  })}
                </div>

                {/* 模式切换 */}
                <div className="segmented" style={{ marginTop: 12 }}>
                  <button className={reviewMode === 'list' ? 'active' : ''} onClick={() => setReviewMode('list')}><Icon name="list" />列表模式</button>
                  <button className={reviewMode === 'practice' ? 'active' : ''} onClick={() => { setReviewMode('practice'); setReviewIndex(0); setReviewShowBack(false); setReviewSelected(''); }}><Icon name="note" />背诵模式</button>
                </div>

                {/* 列表模式 */}
                {reviewMode === 'list' && (() => {
                  const words = studyWordsLog[reviewDate] || [];
                  if (words.length === 0) return <div className="empty" style={{ marginTop: 16 }}>该日期没有学习记录</div>;
                  return (
                    <div className="list" style={{ marginTop: 12 }}>
                      {words.map((item, i) => (
                        <article key={i} className="listItem" onClick={() => openDetailItem(item)}>
                          <div className="listItemMain">
                            <div className="listItemTitle">
                              <h3>{item.term}</h3>
                              {item.phonetic && <span className="phoneticSmall">{item.phonetic}</span>}
                              {item.pos && <span className="posTag" style={{ color: posColor(item.pos), background: posColor(item.pos) + '18' }}>{item.pos}</span>}
                              {progress[termKey(item.term)] === 'mastered' && <span className="masteredTag">已掌握</span>}
                            </div>
                            <p><CnText item={item} /></p>
                          </div>
                          <div className="listActions" onClick={e => e.stopPropagation()}>
                            <button className="smallBtn" onClick={() => speak(item.term, settings.speakRate)}><Icon name="speaker" /></button>
                          </div>
                        </article>
                      ))}
                    </div>
                  );
                })()}

                {/* 背诵模式 */}
                {reviewMode === 'practice' && (() => {
                  const words = studyWordsLog[reviewDate] || [];
                  if (words.length === 0) return <div className="empty" style={{ marginTop: 16 }}>该日期没有学习记录</div>;
                  const reviewItem = words[reviewIndex % words.length];
                  if (!reviewItem) return null;
                  return (
                    <div className="card" style={{ marginTop: 12 }}>
                      <div className="cardMeta">
                        <span className="progressTag">{reviewIndex + 1}/{words.length}</span>
                        {reviewItem.pos && <span className="posTag" style={{ color: posColor(reviewItem.pos), background: posColor(reviewItem.pos) + '18' }}>{reviewItem.pos}</span>}
                        {progress[termKey(reviewItem.term)] === 'mastered' && <span className="masteredTag">已掌握</span>}
                      </div>
                      <div className="questionArea">
                        <h2>{reviewItem.term}</h2>
                        {reviewItem.phonetic && <p className="phoneticText">{reviewItem.phonetic}</p>}
                        <button className="sound" onClick={() => speak(reviewItem.term, settings.speakRate)}><Icon name="speaker" />发音</button>
                      </div>
                      {!reviewShowBack && !reviewSelected && (
                        <button className="primary" onClick={() => setReviewShowBack(true)}>显示释义</button>
                      )}
                      {(reviewShowBack || reviewSelected) && (
                        <div className="answerBox">
                          <h3>{reviewItem.term} &middot; <Meanings text={reviewItem.meaning} term={reviewItem.term} pos={reviewItem.pos} full={reviewItem.meaningFull || reviewItem.meaning} /></h3>
                          {reviewItem.source && <p className="muted">{reviewItem.source}</p>}
                          {(() => {
                            const mp = getMergedPoints(reviewItem); // v2.56.0 跨词库考点整合
                            return (mp.corePoints || []).length > 0 ? (
                              <div className="points">
                                {mp.corePoints.map((p, i) => <p key={i}>• {p}</p>)}
                              </div>
                            ) : null;
                          })()}
                          {reviewItem.examples && reviewItem.examples.length > 0 && (
                            <div className="examples" style={{ marginTop: 8 }}>
                              {reviewItem.examples.map((e, i) => {
                                const [en, zh] = e.split('|||');
                                return (
                                  <div key={i} className="examplePair">
                                    <p className="exampleEn" style={{ cursor: 'pointer' }} onClick={() => speak(extractEnglish(en), settings.speakRate)}>{en}</p>
                                    {zh && <p className="exampleZh">{zh}</p>}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          <div className="answerActions">
                            <button className="masterBtn" onClick={() => toggleProgress(reviewItem)}>
                              {progress[termKey(reviewItem.term)] === 'mastered' ? '取消掌握' : '标记掌握'}
                            </button>
                          </div>
                          <div className="navButtons">
                            <button className="navBtn" onClick={() => { setReviewIndex(i => (i - 1 + words.length) % words.length); setReviewShowBack(false); setReviewSelected(''); }}><Icon name="chevronLeft" />上一个</button>
                            <button className="navBtn" onClick={() => { setReviewIndex(i => (i + 1) % words.length); setReviewShowBack(false); setReviewSelected(''); }}>下一个<Icon name="chevronRight" /></button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </>
            );
          })()}
          </div>
        </div>
      )}

      {/* ====== 扩展页（词根词缀+对比+易错词） ====== */}
      {section === 'extend' && (
        <section className="panel panel-extend">
          <div className="ext2-tabs ext-main-tabs" role="tablist" aria-label="扩展学习分类">
            <button role="tab" aria-selected={extendTab === 'phrase'} className={extendTab === 'phrase' ? 'active' : ''} onClick={() => setExtendTab('phrase')}>高考短语</button>
            <button role="tab" aria-selected={extendTab === 'essay'} className={extendTab === 'essay' ? 'active' : ''} onClick={() => setExtendTab('essay')}>作文素材</button>
            <button role="tab" aria-selected={extendTab === 'affix'} className={extendTab === 'affix' ? 'active' : ''} onClick={() => setExtendTab('affix')}>词根词缀</button>
            <button role="tab" aria-selected={extendTab === 'compare'} className={extendTab === 'compare' ? 'active' : ''} onClick={() => setExtendTab('compare')}>对比记忆</button>
            <button role="tab" aria-selected={extendTab === 'scene'} className={extendTab === 'scene' ? 'active' : ''} onClick={() => setExtendTab('scene')}>情景记忆</button>
            <button role="tab" aria-selected={extendTab === 'numberdate'} className={extendTab === 'numberdate' ? 'active' : ''} onClick={() => setExtendTab('numberdate')}>数字日期</button>
            <button role="tab" aria-selected={extendTab === 'transform'} className={extendTab === 'transform' ? 'active' : ''} onClick={() => setExtendTab('transform')}>变形扩展</button>
          </div>

          <div className="ext-scroll">
          {/* 高考短语 —— v3.6.0：同一介词 / 同一单词不同介词搭配聚集，逐条标注考频 */}
          {extendTab === 'phrase' && (() => {
            const groups = (phraseGroupBy === 'verb' ? gaokaoPhraseData.byVerb : gaokaoPhraseData.byPreposition) || [];
            const totalPhrases = groups.reduce((s, g) => s + (g.items ? g.items.length : 0), 0);
            const freqColor = f => f === '高频' ? '#dc2626' : (f === '中频' ? '#ea580c' : '#64748b');
            return (
              <div style={{ marginTop: 12 }}>
                <div className="ext2-tabs" style={{ marginBottom: 8 }}>
                  <button className={phraseGroupBy === 'preposition' ? 'active' : ''} onClick={() => setPhraseGroupBy('preposition')}>按介词归类</button>
                  <button className={phraseGroupBy === 'verb' ? 'active' : ''} onClick={() => setPhraseGroupBy('verb')}>按动词归类</button>
                </div>
                <div className="ext2-note">共 {totalPhrases} 条高考高频搭配，按{phraseGroupBy === 'verb' ? '动词' : '介词'}归类 · 红=高频 橙=中频 灰=低频 · 点英文发音</div>
                {groups.map((g, gi) => (
                  <div key={g.name} className="ext2-table-wrap">
                    <table className="ext2-table cols-4">
                      <caption>{g.label || g.name} <span style={{ color: 'var(--text-tertiary)', fontWeight: 400, fontSize: 12 }}>· {g.items.length} 条</span></caption>
                      <thead><tr><th className="col-no">#</th><th>短语（点击发音）</th><th>中文释义</th><th>考频</th></tr></thead>
                      <tbody>
                        {g.items.map((it, i) => (
                          <tr key={i}>
                            <td className="col-no">{i + 1}</td>
                            <td className="col-en" onClick={() => speak(it[0], settings.speakRate)}>{it[0]}</td>
                            <td className="col-cn">{it[1]}</td>
                            <td><span className={'cell-tag ' + (it[2] === '高频' ? 'f-high' : (it[2] === '中频' ? 'f-mid' : 'f-low'))}>{it[2]}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            );
          })()}

          {/* 作文素材 —— v3.6.0：节日英文名 + 新历/农历日期 + 衔接词 + 高分句型，为写作服务 */}
          {extendTab === 'essay' && (
            <div style={{ marginTop: 12 }}>
              <div className="ext2-tabs" style={{ marginBottom: 10 }}>
                {[
                  { key: 'festivals', label: '节日英文名' },
                  { key: 'dates', label: '日期表达' },
                  { key: 'connectors', label: '逻辑衔接词' },
                  { key: 'sentences', label: '高分句型' },
                  { key: 'continuation', label: '读后续写' },
                ].map(t => (
                  <button key={t.key} className={essaySubTab === t.key ? 'active' : ''} onClick={() => setEssaySubTab(t.key)}>{t.label}</button>
                ))}
              </div>
              <div className="ext2-note">一英儿、刘晓艳等老师高频写作素材，全部表格对照 · 点英文即可发音跟读。</div>
              {/* 节日 / 日期：表格 */}
              {(essaySubTab === 'festivals' || essaySubTab === 'dates') && (
                <div className="ext2-table-wrap">
                  <table className={'ext2-table ' + (essaySubTab === 'festivals' ? 'cols-5' : 'cols-4')}>
                    <thead><tr><th className="col-no">#</th><th>英文</th><th>中文</th>{essaySubTab === 'festivals' && <th>日期</th>}<th>例句 / 用法</th></tr></thead>
                    <tbody>
                      {(() => {
                        const list = essaySubTab === 'festivals' ? essayData.festivals : essayData.dateExpressions;
                        return (list || []).map((m, i) => (
                          <tr key={i}>
                            <td className="col-no">{i + 1}</td>
                            <td className="col-en" onClick={() => speak(m.word, settings.speakRate)}>{m.word}</td>
                            <td className="col-cn">{m.cn}</td>
                            {essaySubTab === 'festivals' && <td className="col-sub">{m.date}</td>}
                            <td className="cell-ex"><b onClick={() => speak(m.usage, settings.speakRate)}>{m.usage}</b><br/><i>{m.usageCn}</i></td>
                          </tr>
                        ));
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
              {/* 逻辑衔接词：表格（功能 / 衔接词 / 中文 / 例句） */}
              {essaySubTab === 'connectors' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-5">
                    <thead><tr><th className="col-no">#</th><th>功能</th><th>衔接词</th><th>中文</th><th>例句</th></tr></thead>
                    <tbody>
                      {(essayData.connectors || []).map((c, i) => (
                        <tr key={i}>
                          <td className="col-no">{i + 1}</td>
                          <td><span className="cell-cat">{c.category}</span></td>
                          <td className="col-en" onClick={() => speak(c.word, settings.speakRate)}>{c.word}</td>
                          <td className="col-cn">{c.cn}</td>
                          <td className="cell-ex"><b onClick={() => speak(c.usage, settings.speakRate)}>{c.usage}</b><br/><i>{c.usageCn}</i></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {/* 高分句型：表格（分类 / 英文句型 / 中文），英文点击发音 */}
              {essaySubTab === 'sentences' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-4">
                    <thead><tr><th className="col-no">#</th><th>功能分类</th><th>英文句型（点击发音）</th><th>中文含义</th></tr></thead>
                    <tbody>
                      {(essayData.sentences || []).map((s, i) => (
                        <tr key={i}>
                          <td className="col-no">{i + 1}</td>
                          <td><span className="cell-cat">{s.category}</span></td>
                          <td className="col-en" style={{ whiteSpace: 'normal' }} onClick={() => speak(s.en, settings.speakRate)}>{s.en}</td>
                          <td className="col-cn">{s.cn}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {/* 读后续写：一英儿/刘晓艳 情感描写 + 主题升华，表格 */}
              {essaySubTab === 'continuation' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-4">
                    <thead><tr><th className="col-no">#</th><th>情感 / 主题</th><th>英文表达（点击发音）</th><th>中文含义</th></tr></thead>
                    <tbody>
                      {(essayData.continuation || []).map((s, i) => (
                        <tr key={i}>
                          <td className="col-no">{i + 1}</td>
                          <td><span className="cell-cat">{s.category}</span></td>
                          <td className="col-en" style={{ whiteSpace: 'normal' }} onClick={() => speak(s.en, settings.speakRate)}>{s.en}</td>
                          <td className="col-cn">{s.cn}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* 词根词缀 */}
          {extendTab === 'affix' && (
            <>
              <div className="ext2-tabs">
                <button className={affixTab === 'prefix' ? 'active' : ''} onClick={() => setAffixTab('prefix')}>前缀</button>
                <button className={affixTab === 'suffix' ? 'active' : ''} onClick={() => setAffixTab('suffix')}>后缀</button>
                <button className={affixTab === 'root' ? 'active' : ''} onClick={() => setAffixTab('root')}>词根</button>
              </div>
              <div className="ext2-note">{affixTab === 'prefix' ? '前缀改变词义方向（否定/时间/程度/位置）' : affixTab === 'suffix' ? '后缀主要改变词性，附常考词性转换' : '词根是单词的核心，掌握一个词根可猜一串词'} · 点「例词」看词库单词。</div>
              <div className="ext2-table-wrap">
                <table className="ext2-table ext2-table-wide cols-affix">
                  <thead><tr><th className="col-no">#</th><th>{affixTab === 'root' ? '词根' : affixTab === 'suffix' ? '后缀' : '前缀'}</th><th>中文意义</th><th>高考考点</th><th style={{ minWidth: 46 }}>例词</th></tr></thead>
                  <tbody>
                    {(affixTab === 'prefix' ? affixData.prefixes : affixTab === 'suffix' ? affixData.suffixes : affixData.roots).map(([name, meaning, property, examPoint, examples], i) => (
                      <React.Fragment key={i}>
                        <tr>
                          <td className="col-no">{i + 1}</td>
                          <td className="col-en" style={{ color: affixTab === 'root' ? '#7c3aed' : '#2563eb' }}>{name}</td>
                          <td className="col-cn">{meaning}<div style={{ marginTop: 3 }}><span className="cell-cat">{property}</span></div></td>
                          <td className="cell-ex">{examPoint || '—'}</td>
                          <td><span className="cell-more" style={{ whiteSpace: 'nowrap' }} onClick={() => setShowAffixWords(prev => ({ ...prev, [name]: !prev[name] }))}>{showAffixWords[name] ? '收起' : '例词'}</span></td>
                        </tr>
                        {showAffixWords[name] && (
                          <tr><td colSpan="5" style={{ background: 'var(--primary-bg)' }}>
                            <div className="cell-words">
                              {(affixMatchWords[name] || []).length > 0 ? (
                                (affixMatchWords[name] || []).map(w => (
                                  <span key={w.id} onClick={() => speakOrNavigate(w.term)} style={{ marginRight: 12 }}>{w.term}{getShortMeaning(w.meaning) ? '（' + cnWithPos(w.term, getShortMeaning(w.meaning), w.pos, w.meaningFull || w.meaning) + '）' : ''}</span>
                                ))
                              ) : <span className="col-sub">词库中暂无含该词根词缀的单词</span>}
                            </div>
                          </td></tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* 对比记忆 */}
          {extendTab === 'compare' && (
            <>
              <div className="ext2-tabs">
                <button className={compareTab === 'synonym' ? 'active' : ''} onClick={() => { setCompareTab('synonym'); setCompareIndex(0); }}>同义词</button>
                <button className={compareTab === 'antonym' ? 'active' : ''} onClick={() => { setCompareTab('antonym'); setCompareIndex(0); }}>反义词</button>
              </div>
              {compareCurrent && (
                <div className="card">
                  <div className="cardMeta">
                    <span>{compareIndex + 1}/{compareItems.length}</span>
                  </div>
                  <h2 className="compareTitle">
                    {compareCurrent.term.split(' / ').map((word, i, arr) => {
                      const wItem = findWordInBank(word);
                      const wMeaning = wItem ? getShortMeaning(wItem.meaning) : '';
                      return (
                        <span key={i}>
                          <span style={{ cursor: 'pointer', color: wItem ? '#2563eb' : 'inherit' }} onClick={() => speakOrNavigate(word)}>{word}</span>
                          {wMeaning && <span className="sceneWordMeaning">（{wMeaning}）</span>}
                          {i < arr.length - 1 && ' / '}
                        </span>
                      );
                    })}
                  </h2>
                  <p className="compareMeaning"><Meanings text={compareCurrent.meaning} term={compareCurrent.term} pos={compareCurrent.pos} full={compareCurrent.meaningFull || compareCurrent.meaning} /></p>
                  <div className="points">
                    {compareCurrent.allPoints.map(p => <p key={p}>• {p}</p>)}
                  </div>
                  {compareCurrent.examples && compareCurrent.examples.length > 0 && (
                    <div className="points" style={{ marginTop: 8 }}>
                      {compareCurrent.examples.map((ex, i) => {
                        const [en, zh] = ex.split('|||');
                        return (
                          <div key={i} className="examplePair" style={{ padding: '4px 8px', marginBottom: 4 }}>
                            <p style={{ margin: 0, fontSize: '0.85em' }}>• {en}</p>
                            {zh && <p style={{ margin: '0 0 0 10px', fontSize: '0.78em', color: 'var(--text-tertiary)' }}>{zh}</p>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="compareNav">
                    <button className="primary" onClick={() => setCompareIndex(i => (i - 1 + compareItems.length) % compareItems.length)}><Icon name="chevronLeft" />上一个</button>
                    <button className="primary" onClick={() => setCompareIndex(i => (i + 1) % compareItems.length)}>下一个<Icon name="chevronRight" /></button>
                  </div>
                </div>
              )}
            </>
          )}

          {/* 情景记忆 —— v3.5.0：逐句对照，中文紧跟原文，可一键显示/隐藏中文 */}
          {extendTab === 'scene' && (() => {
            const SCENE_PAGE_SIZE = 3;
            const totalScenePages = Math.ceil(sceneData.length / SCENE_PAGE_SIZE);
            const safePage = Math.min(scenePage, totalScenePages - 1);
            const startIdx = safePage * SCENE_PAGE_SIZE;
            const currentScenes = sceneData.slice(startIdx, startIdx + SCENE_PAGE_SIZE);
            const toggleCn = function () {
              setSceneShowCn(function (v) {
                var next = !v;
                try { localStorage.setItem('scene_show_cn', next ? '1' : '0'); } catch (e) {}
                return next;
              });
            };
            return (
            <div style={{ marginTop: 16 }}>
              <div className="sceneToolbar">
                <p className="muted" style={{ margin: 0 }}>高考真题主题文章 · 点击蓝色单词查看详情</p>
                <button className={'sceneCnToggle' + (sceneShowCn ? ' on' : '')} onClick={toggleCn}
                  aria-pressed={sceneShowCn} title={sceneShowCn ? '隐藏中文翻译' : '显示中文翻译'}>
                  <Icon name="book" />
                  {sceneShowCn ? '隐藏中文' : '显示中文'}
                </button>
                <span className="sceneCounter">{startIdx + 1}-{Math.min(startIdx + SCENE_PAGE_SIZE, sceneData.length)} / {sceneData.length}</span>
              </div>
              {currentScenes.map((scene, i) => {
                const enSents = splitSceneEn(scene.text);
                const zhSents = splitSceneZh(scene.textCn);
                const targetWords = scene.words.map(function (w) { return w.toLowerCase(); });
                return (
                <div key={startIdx + i} className="sceneCard">
                  <h3>{scene.title}</h3>
                  <div className="sceneWordChips">
                    {scene.words.map((w, j) => {
                      const wordItem = findWordInBank(w);
                      let meaning = wordItem ? getShortMeaning(wordItem.meaning) : '';
                      if (!meaning) meaning = sceneWordCn[w.toLowerCase()] || '';
                      return (
                        <span key={j} className="sceneWord" onClick={() => speakOrNavigate(w)}>
                          {w}{meaning && <span className="sceneWordMeaning">（{meaning}）</span>}
                        </span>
                      );
                    })}
                  </div>
                  <div className={'sceneSentences' + (sceneShowCn ? '' : ' cnHidden')}>
                    {enSents.map((sent, si) => (
                      <div key={si} className="sceneSentence">
                        <p className="sceneEnSentence">
                          <span className="sceneSentenceNo">{si + 1}</span>
                          {sent.split(/(\b[a-zA-Z][a-zA-Z'-]*\b)/g).map((tok, ti) =>
                            targetWords.indexOf(tok.toLowerCase()) >= 0
                              ? <span key={ti} className="sceneHitWord" onClick={() => speakOrNavigate(tok)}>{tok}</span>
                              : <span key={ti}>{tok}</span>
                          )}
                        </p>
                        {zhSents[si] && <p className="sceneZhSentence">{zhSents[si]}</p>}
                      </div>
                    ))}
                  </div>
                </div>
                );
              })}
              {/* 分页控件 */}
              {totalScenePages > 1 && (
                <div className="scenePagination">
                  <button
                    className="scenePageBtn"
                    disabled={safePage === 0}
                    onClick={() => setScenePage(p => Math.max(0, p - 1))}
                  ><Icon name="chevronLeft" />上一页</button>
                  <div className="scenePageDots">
                    {Array.from({ length: totalScenePages }).map((_, i) => (
                      <span
                        key={i}
                        className={`scenePageDot ${i === safePage ? 'active' : ''}`}
                        onClick={() => setScenePage(i)}
                      />
                    ))}
                  </div>
                  <button
                    className="scenePageBtn"
                    disabled={safePage >= totalScenePages - 1}
                    onClick={() => setScenePage(p => Math.min(totalScenePages - 1, p + 1))}
                  >下一页<Icon name="chevronRight" /></button>
                </div>
              )}
            </div>
            );
          })()}

          {/* 数字日期 */}
          {extendTab === 'numberdate' && (
            <div style={{ marginTop: 16 }}>
              <div className="segmented" style={{ marginBottom: 16 }}>
                {[
                  { key: 'months', label: '月份' },
                  { key: 'weekdays', label: '星期' },
                  { key: 'seasons', label: '季节' },
                  { key: 'dateWords', label: '日期词汇' },
                  { key: 'numbers', label: '数字' },
                ].map(t => (
                  <button key={t.key} className={numberDateSubTab === t.key ? 'active' : ''} onClick={() => setNumberDateSubTab(t.key)}>{t.label}</button>
                ))}
              </div>
              {/* 月份 */}
              {(numberDateSubTab === 'months' || numberDateSubTab === 'weekdays' || numberDateSubTab === 'seasons' || numberDateSubTab === 'dateWords') && (
                <div>
                  <p className="muted">点击英文可听发音或查看详情 · 缩写在日记、书信中常用。</p>
                  <div className="ext2-table-wrap">
                    <table className="ext2-table cols-6">
                      <thead><tr><th className="col-no">#</th><th>英文（点击发音）</th><th>音标</th><th>缩写</th><th>中文</th><th>例句</th></tr></thead>
                      <tbody>
                        {(numberDateSubTab === 'months' ? numberDateData.months
                          : numberDateSubTab === 'weekdays' ? numberDateData.weekdays
                          : numberDateSubTab === 'seasons' ? numberDateData.seasons
                          : numberDateData.dateWords).map((m, i) => (
                          <tr key={i}>
                            <td className="col-no">{i + 1}</td>
                            <td className="col-en" onClick={() => speakOrNavigate(m.word)}>{m.word}</td>
                            <td className="cell-phonetic">{m.phonetic || '—'}</td>
                            <td>{m.abbr ? <span className="cell-cat">{m.abbr}</span> : '—'}</td>
                            <td className="col-cn">{m.cn}</td>
                            <td className="cell-ex">
                              {(m.examples || []).map((ex, j) => { const [en, zh] = ex.split('|||'); return <div key={j}><b onClick={() => speak(en, settings.speakRate)}>{en}</b>{zh && <i> · {zh}</i>}</div>; })}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {/* 数字（基数词+序数词） */}
              {numberDateSubTab === 'numbers' && (
                <div>
                  <p className="muted">基数词用于计数，序数词用于顺序和日期 · 点击单词听发音。</p>
                  <div className="ext2-table-wrap">
                    <table className="ext2-table cols-5">
                      <thead><tr><th className="col-no">#</th><th>数字</th><th>基数词（点击发音）</th><th>序数词（点击发音）</th><th>中文</th></tr></thead>
                      <tbody>
                        {numberDateData.numbers.map((item, i) => (
                          <tr key={item.n}>
                            <td className="col-no">{i + 1}</td>
                            <td className="col-en">{item.n}</td>
                            <td className="col-en" style={{ color: '#16a34a' }} onClick={() => speakOrNavigate(item.cardinal)}>{item.cardinal}</td>
                            <td className="col-en" style={{ color: '#ea580c' }} onClick={() => speakOrNavigate(item.ordinal)}>{item.ordinal}</td>
                            <td className="col-cn">第{item.n}</td>
                          </tr>
                        ))}
                        {numberDateData.extraNumbers.map((item, i) => (
                          <tr key={'x' + item.n}>
                            <td className="col-no">—</td>
                            <td className="col-en">{item.n.toLocaleString()}</td>
                            <td className="col-en" style={{ color: '#16a34a' }} onClick={() => speakOrNavigate(item.cardinal)}>{item.cardinal}</td>
                            <td className="col-en" style={{ color: '#ea580c' }} onClick={() => speakOrNavigate(item.ordinal)}>{item.ordinal}</td>
                            <td className="col-cn">大数字 {i + 1}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 变形扩展 */}
          {extendTab === 'transform' && (
            <>
              <div className="ext2-tabs" role="tablist" aria-label="变形与词性变换分类">
                <button role="tab" aria-selected={transformTab === 'wordFormation' ? 'true' : 'false'} className={transformTab === 'wordFormation' ? 'active' : ''} onClick={() => setTransformTab('wordFormation')}>★词性变换</button>
                <button role="tab" aria-selected={transformTab === 'adjToAdverb' ? 'true' : 'false'} className={transformTab === 'adjToAdverb' ? 'active' : ''} onClick={() => setTransformTab('adjToAdverb')}>形容词变副词</button>
                <button role="tab" aria-selected={transformTab === 'comparative' ? 'true' : 'false'} className={transformTab === 'comparative' ? 'active' : ''} onClick={() => setTransformTab('comparative')}>比较级最高级</button>
                <button role="tab" aria-selected={transformTab === 'pastTense' ? 'true' : 'false'} className={transformTab === 'pastTense' ? 'active' : ''} onClick={() => setTransformTab('pastTense')}>过去式过去分词</button>
                <button role="tab" aria-selected={transformTab === 'presentParticiple' ? 'true' : 'false'} className={transformTab === 'presentParticiple' ? 'active' : ''} onClick={() => setTransformTab('presentParticiple')}>现在分词</button>
                <button role="tab" aria-selected={transformTab === 'nounPlural' ? 'true' : 'false'} className={transformTab === 'nounPlural' ? 'active' : ''} onClick={() => setTransformTab('nounPlural')}>名词复数</button>
                <button role="tab" aria-selected={transformTab === 'irregular' ? 'true' : 'false'} className={transformTab === 'irregular' ? 'active' : ''} onClick={() => setTransformTab('irregular')}>不规则动词表</button>
              </div>

              {/* ★ 词性变换：语法填空必考 —— 判断技巧 + 转换规则 + 易错词 */}
              {transformTab === 'wordFormation' && (
                <div>
                  <div className="wf-tip">
                    <div className="wf-tip-title">语法填空·词性变换 三步法</div>
                    <div className="wf-tip-line"><b>① 定词性</b>：看空格前后锚点（冠词/系动词/动词…）判断填名/动/形/副</div>
                    <div className="wf-tip-line"><b>② 定方向</b>：括号词是什么词性 → 要变成什么词性（v→n、adj→adv…）</div>
                    <div className="wf-tip-line"><b>③ 加词缀</b>：套用下方规则表，注意拼写陷阱</div>
                    <div className="wf-tip-line" style={{ fontSize: 11.5, color: '#94a3b8', marginTop: 4 }}>↓ 下方表格向下滚动查看完整内容</div>
                  </div>

                  {/* 一、判断词性 */}
                  <div className="ext2-group">
                    <div className="ext2-group-hd"><span className="ext2-group-title">① 先定词性：看位置锁定答案</span><span className="ext2-group-count">4 步定位法</span></div>
                    <div className="ext2-table-wrap">
                      <table className="ext2-table ext2-table-wide cols-5">
                        <thead><tr><th className="col-no">#</th><th>填什么</th><th>判断信号（看空格前后）</th><th>记忆口诀</th><th>真题示例</th></tr></thead>
                        <tbody>
                          {posJudgeRules.map((r, i) => (
                            <tr key={i}>
                              <td className="col-no">{i + 1}</td>
                              <td><span className="wf-pos-badge">{r.pos} {r.badge}</span></td>
                              <td className="col-cn">{r.signal}</td>
                              <td className="wf-mnemonic">{r.mnemonic}</td>
                              <td className="cell-ex">
                                {r.samples.map((s, j) => (
                                  <div key={j} style={{ marginBottom: 4 }}>
                                    <span onClick={() => speak(s.en, settings.speakRate)} style={{ cursor: 'pointer' }}>{s.en}</span>
                                    {' → '}<b style={{ color: '#16a34a' }}>{s.ans}</b>
                                    <div className="col-sub">↳ {s.why}</div>
                                  </div>
                                ))}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* 二、转换规则 */}
                  <div className="ext2-group">
                    <div className="ext2-group-hd"><span className="ext2-group-title">② 再定方向：词性转换规则表</span><span className="ext2-group-count">6 大方向</span></div>
                    {wordFormationRules.map((rule, i) => (
                      <div key={i} className="wf-rule-block">
                        <div className="wf-rule-head"><span className="wf-rule-badge">{rule.badge}</span><b>{rule.from}</b></div>
                        <div className="ext2-table-wrap">
                          <table className="ext2-table ext2-table-wide cols-3">
                            <thead><tr><th>词缀</th><th>要点</th><th>例词（点击发音）</th></tr></thead>
                            <tbody>
                              {rule.groups.map((g, j) => (
                                <tr key={j}>
                                  <td className="col-en">{g.suffix}</td>
                                  <td className="col-cn">{g.note}</td>
                                  <td className="cell-words">
                                    {g.pairs.map((p, k) => (
                                      <span key={k} onClick={() => speakOrNavigate(p[1].split(' / ')[0])} style={{ marginRight: 10 }}>
                                        {p[0]} → <b style={{ color: '#16a34a' }}>{p[1]}</b>（{p[2]}）
                                      </span>
                                    ))}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* 三、易错词 */}
                  <div className="ext2-group">
                    <div className="ext2-group-hd"><span className="ext2-group-title">③ 高频易错词：真题里反复考</span><span className="ext2-group-count">{trickyWordForms.length} 组</span></div>
                    <div className="ext2-table-wrap">
                      <table className="ext2-table ext2-table-wide cols-6">
                        <thead><tr><th className="col-no">#</th><th>原词（点击发音）</th><th>正确变形</th><th>转换</th><th>易错提醒</th><th>真题语境</th></tr></thead>
                        <tbody>
                          {trickyWordForms.map((w, i) => (
                            <tr key={i}>
                              <td className="col-no">{i + 1}</td>
                              <td className="col-en" onClick={() => speakOrNavigate(w.base)}>{w.base}</td>
                              <td className="col-cn" style={{ color: '#16a34a', fontWeight: 700 }}>{w.right}</td>
                              <td><span className="cell-cat">{w.pos}</span></td>
                              <td className="col-cn">{w.note}</td>
                              <td className="cell-ex"><i onClick={() => speak(w.real, settings.speakRate)} style={{ cursor: 'pointer' }}>{w.real}</i></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {/* 形容词变副词 */}
              {transformTab === 'adjToAdverb' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-5">
                    <thead><tr><th className="col-no">#</th><th>规则</th><th>形容词（点击发音）</th><th>副词</th><th>中文</th></tr></thead>
                    <tbody>
                      {adjToAdverbRules.flatMap(ruleData => ruleData.examples.map((ex, j) => (
                        <tr key={ruleData.rule + j}>
                          <td className="col-no">{j + 1}</td>
                          <td><span className="cell-cat">{ruleData.rule}</span></td>
                          <td className="col-en" onClick={() => speakOrNavigate(ex.adj)}>{ex.adj}</td>
                          <td className="col-cn">{ex.adverb}</td>
                          <td className="col-sub">{ex.meaning || '—'}</td>
                        </tr>
                      )))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* 比较级最高级 */}
              {transformTab === 'comparative' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-6">
                    <thead><tr><th className="col-no">#</th><th>规则</th><th>原级（点击发音）</th><th>比较级</th><th>最高级</th><th>中文</th></tr></thead>
                    <tbody>
                      {comparativeRules.flatMap(ruleData => ruleData.examples.map((ex, j) => (
                        <tr key={ruleData.rule + j}>
                          <td className="col-no">{j + 1}</td>
                          <td><span className="cell-cat">{ruleData.rule}</span></td>
                          <td className="col-en" onClick={() => speakOrNavigate(ex.word)}>{ex.word}</td>
                          <td className="col-cn">{ex.comparative}</td>
                          <td className="col-cn">{ex.superlative}</td>
                          <td className="col-sub">{ex.meaning || '—'}</td>
                        </tr>
                      )))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* 过去式过去分词 */}
              {transformTab === 'pastTense' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-6">
                    <thead><tr><th className="col-no">#</th><th>规则</th><th>动词原形（点击发音）</th><th>过去式</th><th>过去分词</th><th>中文</th></tr></thead>
                    <tbody>
                      {pastTenseRules.flatMap(ruleData => ruleData.examples.map((ex, j) => (
                        <tr key={ruleData.rule + j}>
                          <td className="col-no">{j + 1}</td>
                          <td><span className="cell-cat">{ruleData.rule}</span></td>
                          <td className="col-en" onClick={() => speakOrNavigate(ex.verb)}>{ex.verb}</td>
                          <td className="col-cn">{ex.pastTense}</td>
                          <td className="col-cn">{ex.pastParticiple}</td>
                          <td className="col-sub">{ex.meaning || '—'}</td>
                        </tr>
                      )))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* 现在分词 */}
              {transformTab === 'presentParticiple' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-5">
                    <thead><tr><th className="col-no">#</th><th>规则</th><th>动词（点击发音）</th><th>现在分词</th><th>中文</th></tr></thead>
                    <tbody>
                      {presentParticipleRules.flatMap(ruleData => ruleData.examples.map((ex, j) => (
                        <tr key={ruleData.rule + j}>
                          <td className="col-no">{j + 1}</td>
                          <td><span className="cell-cat">{ruleData.rule}</span></td>
                          <td className="col-en" onClick={() => speakOrNavigate(ex.verb)}>{ex.verb}</td>
                          <td className="col-cn">{ex.presentParticiple}</td>
                          <td className="col-sub">{ex.meaning || '—'}</td>
                        </tr>
                      )))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* 名词复数 */}
              {transformTab === 'nounPlural' && (
                <div className="ext2-table-wrap">
                  <table className="ext2-table cols-5">
                    <thead><tr><th className="col-no">#</th><th>规则</th><th>单数（点击发音）</th><th>复数</th><th>中文</th></tr></thead>
                    <tbody>
                      {nounPluralRules.flatMap(ruleData => ruleData.examples.map((ex, j) => (
                        <tr key={ruleData.rule + j}>
                          <td className="col-no">{j + 1}</td>
                          <td><span className="cell-cat">{ruleData.rule}</span></td>
                          <td className="col-en" onClick={() => speakOrNavigate(ex.singular)}>{ex.singular}</td>
                          <td className="col-cn">{ex.plural}</td>
                          <td className="col-sub">{ex.meaning || '—'}</td>
                        </tr>
                      )))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* 不规则动词表 */}
              {transformTab === 'irregular' && (
                Object.entries(irregularVerbs).map(([type, verbs]) => (
                  <div className="ext2-table-wrap" key={type}>
                    <table className="ext2-table cols-5">
                      <caption>{type} <span style={{ color: 'var(--text-tertiary)', fontWeight: 400, fontSize: 12 }}>· 共 {verbs.length} 个</span></caption>
                      <thead><tr><th className="col-no">#</th><th>原形（点击发音）</th><th>过去式</th><th>过去分词</th><th>中文</th></tr></thead>
                      <tbody>
                        {verbs.map((v, i) => (
                          <tr key={i}>
                            <td className="col-no">{i + 1}</td>
                            <td className="col-en" onClick={() => speakOrNavigate(v.verb)}>{v.verb}</td>
                            <td className="col-cn">{v.pastTense}</td>
                            <td className="col-cn">{v.pastParticiple}</td>
                            <td className="col-sub">{v.meaning || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))
              )}
            </>
          )}
          </div>
        </section>
      )}

      {/* ====== 导入页 ====== */}
      {section === 'import' && (
        <section className="panel">
          <div className="importBox">
            <h2>导入词库</h2>
            {/* 三步进度指示 */}
            <div className="importSteps">
              <span className={'impStep' + (importStep === 'input' ? ' active' : ' done')}>① 给数据</span><span className="impStepArrow">›</span>
              <span className={'impStep' + (importStep === 'preview' ? ' active' : (importStep === 'confirm' || importStep === 'done' ? ' done' : ''))}>② 解析预览</span><span className="impStepArrow">›</span>
              <span className={'impStep' + (importStep === 'confirm' || importStep === 'done' ? ' active' : '')}>③ 命名创建</span>
            </div>

            {/* ===== 步骤①：给出数据 ===== */}
            {importStep === 'input' && (
              <>
                <p className="muted">支持 TXT / 粘贴 / 图片 / PDF / DOCX，内置解析无需配置。</p>
                <div className="importBtnRow">
                  <button className="fileButton" onClick={() => document.getElementById('paste-btn')?.click()}>
                    <Icon name="clipboard" />粘贴
                    <textarea id="paste-btn" style={{position:'absolute',opacity:0,width:0,height:0}} autoFocus onChange={e => setImportText(e.target.value)} />
                  </button>
                  <label className="fileButton">
                    <Icon name="file" />TXT
                    <input type="file" accept=".txt,.csv" style={{display:'none'}} onChange={e => handleFile(e.target.files[0])} />
                  </label>
                  <label className="fileButton">
                    <Icon name="file" />PDF/DOCX
                    <input type="file" accept=".pdf,.docx,.pptx" style={{display:'none'}} onChange={e => handleFile(e.target.files[0])} />
                  </label>
                  <label className="fileButton">
                    <Icon name="image" />图片
                    <input type="file" accept=".png,.jpg,.jpeg,.webp" style={{display:'none'}} onChange={e => handleFile(e.target.files[0])} />
                  </label>
                </div>
                <textarea value={importText} onChange={e => setImportText(e.target.value)} placeholder="每行一个：英文 中文" />
                <div className="importActions">
                  <button className="primary" style={{ flex: 1 }} onClick={previewImport}>解析词表 →</button>
                </div>
              </>
            )}

            {/* ===== 步骤②：内置算法解析预览 ===== */}
            {importStep === 'preview' && (
              <>
                <div className="importPreviewList">
                  {importParsed.map((it, i) => (
                    <div className="importPreviewRow" key={it.id || i}>
                      <b>{it.term}</b>
                      {it.pos ? <small>（{it.pos}）</small> : null}
                      <span>{it.meaning || '—'}</span>
                      {it._filled && <span className="impFilledBadge">内置补全</span>}
                    </div>
                  ))}
                </div>
                <div className="importActions">
                  <button onClick={() => setImportStep('input')}>← 返回修改</button>
                  <button className="primary" onClick={() => { setImportName(`导入词库-${new Date().toLocaleDateString()}`); setImportStep('confirm'); }}>下一步：命名 →</button>
                </div>
              </>
            )}

            {/* ===== 步骤③：确认命名并创建 ===== */}
            {importStep === 'confirm' && (
              <>
                <p className="muted">共 {importParsed.length} 词，确认词库名：</p>
                <div className="importActions">
                  <input type="text" className="importNameInput" value={importName}
                    onChange={e => setImportName(e.target.value)} placeholder="输入词库名称" />
                </div>
                <div className="importActions">
                  <button onClick={() => setImportStep('preview')}>← 返回预览</button>
                  <button className="primary" onClick={confirmImport}>确认创建词库</button>
                </div>
              </>
            )}

            {importStep === 'done' && <button className="primary" onClick={() => { setImportStep('input'); setImportText(''); setImportParsed([]); }}>继续导入其他词表</button>}

            <p className="status">{importStatus || '给数据 → 解析预览 → 命名创建'}</p>

            {/* v3.3.0 按考频汇编新词库：可选具体词库 + 用户自定义命名 + 成功提示 */}
            <div className="familyCheckBox freqCompileBox">
              <div className="familyCheckHeader">
                <span className="familyCheckTitle"><Icon name="target" />按考频汇编新词库</span>
              </div>
              <p className="familyCheckDesc">
                从选定词库中按高考真题出现次数汇编成一本新词库。次数阈值<strong>完全自定义、无档位限制</strong>，例如输入 100 即收录真题出现 ≥100 次的单词。只使用真实语料统计次数，未收录词不冒充次数。
              </p>
              <div className="netEnrichRow" style={{ flexWrap: 'wrap', gap: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span>新词库名称</span>
                  <input type="text" value={freqBookName}
                    onChange={e => setFreqBookName(e.target.value)}
                    placeholder="留空则自动生成"
                    style={{ flex: 1, minWidth: 120, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border, #ccc)', background: 'var(--bg-elev, #fff)', color: 'var(--text, #222)' }} />
                </label>
              </div>
              <div className="netEnrichRow" style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span>真题出现 ≥</span>
                  <input type="number" min="0" step="1" value={freqThreshold}
                    onChange={e => setFreqThreshold(e.target.value)}
                    style={{ width: 90, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border, #ccc)', background: 'var(--bg-elev, #fff)', color: 'var(--text, #222)' }} />
                  <span>次</span>
                </label>
                <InlineSelect style={{ flex: 1, minWidth: 120 }} value={freqScope}
                  options={[{ value: 'all', label: '全部词库' }, { value: 'study', label: '背诵词库' }, { value: 'custom', label: '自选词库' }]}
                  onChange={v => setFreqScope(v)} />
              </div>
              {/* 自选词库：勾选具体要汇编的词库 */}
              {freqScope === 'custom' && (
                <div className="freqBookPicker">
                  <div className="freqBookPickerHead">
                    <span>勾选要汇编的词库（已选 {freqSelectedIds.length} 本）</span>
                    <span className="freqBookPickerOps">
                      <button type="button" onClick={() => setFreqSelectedIds(books.map(b => b.id))}>全选</button>
                      <button type="button" onClick={() => setFreqSelectedIds([])}>清空</button>
                    </span>
                  </div>
                  <div className="freqBookPickerList">
                    {books.filter(b => ((b.items || []).length || 0) > 0).map(b => (
                      <label key={b.id} className="freqBookPickerItem">
                        <input type="checkbox" checked={freqSelectedIds.indexOf(b.id) >= 0}
                          onChange={() => setFreqSelectedIds(prev => prev.indexOf(b.id) >= 0 ? prev.filter(x => x !== b.id) : [...prev, b.id])} />
                        <span>{b.name}</span>
                        <span className="bookCount">({(b.items || []).length || 0})</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              <div className="netEnrichRow" style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={freqTrim} onChange={e => setFreqTrim(e.target.checked)} />同时剔除高考不考义项
                </label>
                <button className="familyCheckBtn" disabled={!examFreqReady} onClick={compileFreqBook}>汇编为新词库</button>
              </div>
              {!examFreqReady && <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>考频数据加载中…</p>}
              {freqCompileMsg && <p className="familyCheckStatus active">{freqCompileMsg}</p>}
            </div>
            {/* 关联词检索与考频补全（内置算法 + 免密钥联网数据） */}
            <div className="familyCheckBox">
              <div className="familyCheckHeader">
                <span className="familyCheckTitle"><Icon name="link" />关联词检索与考频补全</span>
                <button
                  className={`familyCheckBtn${familyChecking ? ' checking' : ''}`}
                  onClick={runManualFamilyCheck}
                >
                  {familyChecking ? '取消检索' : '用内置算法检索当前词库'}
                </button>
              </div>
              <p className="familyCheckDesc">
                <strong>同源词族与易混词由内置词根算法即时检索</strong>，不需要任何配置；内置真题考频表未收录的词（含你自行导入的生词）再通过<strong>免密钥公开接口</strong>（Datamuse / Free Dictionary API）补全考频等级与近义 / 反义 / 语义关联词。两类关系分开标注、互不混淆，结果缓存本机、离线可用。
                {' '}
                <span style={{color: 'var(--text-tertiary)'}}><Icon name="check" />{examFreqReady ? '内置算法与考频数据已就绪' : '内置算法与考频数据加载中…'}</span>
              </p>
              <div className="netEnrichRow">
                <button className="familyCheckBtn" disabled={netEnriching} onClick={() => runNetEnrichFor(libraryActiveBook.items, '当前词库补全')}>{netEnriching ? '补全中…' : '补全当前词库（免密钥联网数据）'}</button>
                <span className="muted netEnrichCount">已缓存 {netCacheCount} 词</span>
              </div>
              {netEnrichStatus && (
                <p className={`familyCheckStatus${netEnriching ? ' active' : ''}`}>{netEnrichStatus}</p>
              )}
              {familyCheckStatus && (
                <p className={`familyCheckStatus${familyChecking ? ' active' : ''}`}>{familyCheckStatus}</p>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ====== 我的页面（设置+下载+学习统计） ====== */}
      {section === 'me' && !settingsPageOpen && (
        <section className="panel mePage">
          {/* 顶部用户信息 */}
          <div className="meHeader">
            <div className="meAvatar" style={{ position: 'relative', overflow: 'hidden', cursor: isExclusiveWeb ? 'pointer' : 'default' }}
              onClick={() => {
                if (!isExclusiveWeb) return;
                const input = document.createElement('input');
                input.type = 'file'; input.accept = 'image/*';
                input.onchange = e => {
                  const file = e.target.files && e.target.files[0];
                  if (!file) return;
                  import('./avatar-helper.js').then(function (mod) {
                    mod.compressAvatarImage(file, function (dataUrl) {
                      if (!dataUrl) { appTip('头像读取失败', '提示'); return; }
                      setAvatarUrl(dataUrl);
                      mod.applyAvatar(dataUrl);
                      appTip('头像已更换', '已更新');
                    });
                  }).catch(function () { appTip('头像加载失败', '提示'); });
                };
                try { input.click(); } catch (e) { appTip('无法打开相册', '提示'); }
              }}>
              <img src={isExclusiveWeb ? (avatarUrl || DEFAULT_AVATAR) : DEFAULT_AVATAR} alt="头像" className="meAvatarImg" />
              {isExclusiveWeb && <span className="meAvatarEdit">＋</span>}
            </div>
            <div className="meInfo">
              <h2>高考词汇学习</h2>
              <div className="meStats">
                <span>累计学习 {totalStudyDays} 天</span>
                <span className="streakBadge"><Icon name="fire" />连续 {streakDays} 天</span>
              </div>
            </div>
          </div>

          {/* v2.89.0：学习概览常驻为「我的」页简介内容，不再被一大片设置项挤到下方 */}
          <div className="meOverview">
            <div className="meOverviewItem"><span>首次使用</span><b>{firstUseDate}</b></div>
            <div className="meOverviewItem"><span>今日日期</span><b>{todayKey}</b></div>
            <div className="meOverviewItem"><span>总词库</span><b>{books.length} 个</b></div>
            <div className="meOverviewItem"><span>总词汇量</span><b>{books.reduce((s, b) => s + ((b.items || []).length || b.total || 0), 0)} 条</b></div>
          </div>

          {/* v2.93.0：点「设置」打开独立设置界面（整屏切换），不再在本页内联展开 */}
          <button type="button" className="settingsEntry"
            aria-label="打开设置界面"
            onClick={() => setSettingsPageOpen(true)}>
            <span className="settingsEntryIcon"><Icon name="sliders" /></span>
            <span className="settingsEntryText">
              <b>设置</b>
              <span>点击进入独立设置界面 · 护眼模式、艾宾浩斯、词频优先、答题音效（发音按钮在背诵页）</span>
            </span>
            <span className="settingsEntryCaret"><Icon name="chevronRight" /></span>
          </button>

          {/* 网页版：只提示，由用户主动点刷新，绝不自动刷新 */}
          {!isNativeApp && webUpdateReady && isNewerVersion(webUpdateReady, APP_VERSION) && (
            <div className="webUpdateBar">
              <Icon name="refresh" />
              <span>有新版本 v{webUpdateReady} 可用（当前 v{APP_VERSION}）</span>
              <button className="smallBtn" onClick={() => {
                try { localStorage.removeItem('gaokao_web_update_ready'); } catch (e) {}
                location.reload();
              }}>刷新到新版本</button>
            </div>
          )}

          {/* v2.93.0：设置内容已移入上方独立「设置」界面，「我的」页保持简洁 */}

          {/* 打卡日历 */}
          <div className="calendarSection">
            <h3>学习日历</h3>
            <div className="calendarGrid">
              {(() => {
                const now = new Date();
                const year = now.getFullYear();
                const month = now.getMonth();
                const firstDay = new Date(year, month, 1).getDay();
                const daysInMonth = new Date(year, month + 1, 0).getDate();
                const dayNames = ['日','一','二','三','四','五','六'];
                const cells = [];
                dayNames.forEach(d => { cells.push(<div key={`h-${d}`} className="calHead">{d}</div>); });
                for (let i = 0; i < firstDay; i++) cells.push(<div key={`e-${i}`} className="calEmpty" />);
                for (let d = 1; d <= daysInMonth; d++) {
                  const key = `${year}-${String(month+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
                  const studied = studyLog[key] && studyLog[key] > 0;
                  const isToday = key === todayKey;
                  cells.push(
                    <div key={key} className={`calDay ${studied ? 'calStudied' : ''} ${isToday ? 'calToday' : ''}`}
                      style={studied ? { cursor: 'pointer' } : {}}
                      onClick={studied ? () => { setReviewDate(key); setReviewMode('list'); setShowReview(true); } : undefined}
                      title={studied ? `点击温习 ${key} 的单词` : ''}>
                      {d}
                    </div>
                  );
                }
                return cells;
              })()}
            </div>
          </div>

          {/* 今日进度 */}
          <div className="todayProgress">
            <h3>今日学习</h3>
            <div className="ringProgress">
              <svg viewBox="0 0 100 100" className="ringSvg">
                {isExclusiveWeb ? (
                  <>
                    {/* v3.5.2：李群雁专属版（根路径网页版）保留爱心脏进度条（描边按完成度填充） */}
                    <path d="M50 88 C25 65 8 50 8 33 C8 20 18 12 30 12 C38 12 45 17 50 24 C55 17 62 12 70 12 C82 12 92 20 92 33 C92 50 75 65 50 88Z"
                      fill="none" stroke="#e5e7eb" strokeWidth="5" />
                    <path d="M50 88 C25 65 8 50 8 33 C8 20 18 12 30 12 C38 12 45 17 50 24 C55 17 62 12 70 12 C82 12 92 20 92 33 C92 50 75 65 50 88Z"
                      fill="none" stroke="#ef4444" strokeWidth="5"
                      strokeDasharray="283"
                      strokeDashoffset={283 * (1 - Math.min(todayCount / Math.max(settings.dailyGoal, 1), 1))}
                      strokeLinecap="round" />
                  </>
                ) : (
                  <>
                    {/* App 与 /app/ 普通网页版：恢复 v3.5.0 圆形进度条 */}
                    <circle cx="50" cy="50" r="42" fill="none" stroke="#e5e7eb" strokeWidth="8" />
                    <circle cx="50" cy="50" r="42" fill="none" stroke="#22c55e" strokeWidth="8"
                      strokeDasharray={`${Math.min(todayCount / Math.max(settings.dailyGoal, 1), 1) * 264} 264`}
                      strokeDashoffset="66" strokeLinecap="round" transform="rotate(-90 50 50)" />
                  </>
                )}
                <text x="50" y={isExclusiveWeb ? 48 : 50} textAnchor="middle" dy="6" fontSize="18" fill="#111827" fontWeight="bold">{todayCount}</text>
              </svg>
              <div className="ringLabel">/ {settings.dailyGoal} 词</div>
            </div>
          </div>

          {/* 温习入口 */}
          <div style={{ marginTop: 12 }}>
            <button className="primary" style={{ width: '100%', padding: '12px 0', fontSize: 15 }}
              onClick={() => { setShowReview(true); }}>
              <Icon name="book" />温习历史单词
            </button>
            {(() => {
              const studyDates = Object.keys(studyWordsLog).filter(d => studyWordsLog[d] && studyWordsLog[d].length > 0);
              if (studyDates.length === 0) return null;
              const totalWords = studyDates.reduce((sum, d) => sum + studyWordsLog[d].length, 0);
              return <p className="muted" style={{ textAlign: 'center', marginTop: 6, fontSize: 13 }}>共 {studyDates.length} 天、{totalWords} 词可温习</p>;
            })()}
          </div>

          {/* v3.6.0：重要功能（学习概览/日历/今日进度/温习/设置）在上，扩展词库下载类次要功能下放到学习数据区之后 */}
          {/* v2.91.0 初中扩展词库：默认不加载，由用户在这里选择是否下载 */}
          <div className="juniorPack" style={{ marginTop: 16 }}>
            <div className="juniorPackHead">
              <span className="juniorPackIcon"><Icon name="book" /></span>
              <div className="juniorPackTitle">
                <b>初中扩展词库</b>
                <span>必考词 1902 · 阅读词汇 406</span>
              </div>
              <span className={'juniorPackState' + (juniorDownloaded ? ' on' : '')}>
                {juniorDownloaded ? '已下载' : '未下载'}
              </span>
            </div>
            <p className="juniorPackDesc">
              默认<strong>不加载、不占用启动资源</strong>，也不出现在词库列表。需要时点「下载」，两本词库才会加入词库选择 / 背诵 / 听读 / 导出；数据随应用内置，点下载即在本机启用，<strong>无需联网</strong>，可随时移除。
            </p>
            <button className={(juniorDownloaded ? 'smallBtn ghost' : 'primary') + ' juniorPackBtn'}
              disabled={juniorBusy} onClick={juniorDownloaded ? removeJuniorBooks : installJuniorBooks}>
              <Icon name={juniorDownloaded ? 'trash' : 'download'} />
              {juniorBusy ? '正在加载词库…' : (juniorDownloaded ? '移除初中扩展词库' : '下载初中扩展词库')}
            </button>
          </div>

          {/* v3.4.0 可选词库：3500/总汇/688/985 之外的内置词库，按需下载 */}
          <div className="juniorPack optionalPack">
            <div className="juniorPackHead">
              <span className="juniorPackIcon"><Icon name="book" /></span>
              <div className="juniorPackTitle">
                <b>扩展词库</b>
                <span>已下载 {downloadedOptionalIds.length}/{OPTIONAL_EXTRA_BOOK_IDS.length} 本</span>
              </div>
            </div>
            <p className="juniorPackDesc">
              以下词库默认<strong>不加载、不出现在词库列表</strong>。需要哪本点「下载」即加入词库选择 / 背诵 / 听读 / 导出；数据随应用内置，<strong>无需联网</strong>，可随时移除。默认保留高考3500词、高考总汇、688高频词、985核心词汇四本。
            </p>
            <div className="optionalBookList">
              {OPTIONAL_EXTRA_BOOK_DEFS.map(function (def) {
                var on = downloadedOptionalIds.indexOf(def.id) >= 0;
                var busy = optionalBusyId === def.id;
                return (
                  <div className="optionalBookRow" key={def.id}>
                    <span className="optionalBookName">{def.name} <span className="bookCount">({def.total})</span></span>
                    <button className={on ? 'smallBtn ghost' : 'smallBtn'} disabled={!!optionalBusyId}
                      onClick={on ? function () { removeOptionalBook(def.id); } : function () { downloadOptionalBook(def.id); }}>
                      <Icon name={on ? 'trash' : 'download'} />
                      {busy ? '加载中…' : (on ? '移除' : '下载')}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 数据备份与恢复 */}
          <div className="settingsGroup" style={{ marginTop: 16 }}>
            <h3>数据备份</h3>
            <p className="muted" style={{ marginBottom: 12 }}>{isNativeApp ? '备份保存到 Documents/高考词汇备份/ 目录，恢复时自动读取。' : '备份学习进度、错词本、设置等数据，更新或换设备后可恢复。'}</p>
            <div className="importActions">
              <button className="smallBtn" onClick={exportData}><Icon name="upload" />备份数据</button>
              <button className="smallBtn" onClick={importData}><Icon name="download" />恢复数据</button>
            </div>
            {/* v2.76.0 自定义保存目录：MP3 压缩包与备份文件都落到这里 */}
            <div className="saveDirRow">
              <div className="saveDirInfo">
                <b><Icon name="folder" />保存位置</b>
                <span title={mp3Dir || '下载/背群英'}>{mp3Dir ? mp3Dir : (isNativeApp ? '下载/背群英' : '浏览器下载目录')}</span>
              </div>
              {isNativeApp ? (
                <div className="saveDirBtns">
                  <button className="smallBtn" onClick={mp3PickDir}>更改</button>
                  {mp3Dir ? <button className="smallBtn ghost" onClick={() => { try { window.NativeSaver && window.NativeSaver.clearDir && window.NativeSaver.clearDir(); } catch (e) {} }}>恢复默认</button> : null}
                </div>
              ) : null}
            </div>
          </div>

          {/* v2.77.0 离线语音：默认关闭。中文日常从云端取，不占手机空间 */}
          {isNativeApp ? (
          <div className="cloudUpdateSection">
            <h3><Icon name="speaker" />离线语音</h3>
            <p className="muted">中文朗读默认从云端获取，占用更小、音质更稳。只有需要断网朗读时才下载离线包。</p>
            <p className="muted" style={{ marginTop: -4 }}>听读音频联网时即点即播，不再把每个词的音频存到手机里；只有「导出 MP3」才会写入文件。</p>
            <div className="offlineVoiceBox">
              <div className="offlineVoiceRow">
                <div className="ovText">
                  <b>{zhOffline ? '已开启' : '未开启（推荐）'}</b>
                  <span>{zhPackText(zhPack)}{zhBytes > 0 ? ' · 占用 ' + fmtFileSize(zhBytes) : ''}</span>
                </div>
                <button
                  className={'ovSwitch' + (zhOffline ? ' on' : '')}
                  onClick={toggleZhOffline}
                  aria-label="离线语音开关"
                />
              </div>
              <div className="offlineVoiceBtns">
                <button className="smallBtn" onClick={downloadZhOffline}>
                  <Icon name="download" />{zhCount > 0 ? '重新下载' : '立即下载'}
                </button>
                <button className="smallBtn ghost" onClick={clearZhOfflineFiles}>
                  <Icon name="trash" />清理{zhBytes > 0 ? '（释放 ' + fmtFileSize(zhBytes) + '）' : ''}
                </button>
              </div>
            </div>
          </div>
          ) : null}

          {/* 版本更新中心 - 仅APP端显示 */}
          {isNativeApp ? (
          <div className="cloudUpdateSection">
            <div className="updateHeader">
              <h3><Icon name="refresh" />版本更新</h3>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <span className="versionBadge">页面 v{APP_VERSION}</span>
                <span
                  className="versionBadge pkgVerBadge"
                  style={{
                    background: (pkgVer.code > 0 && pkgVer.code >= APP_VERSION_CODE) ? 'rgba(34,197,94,0.12)' : 'rgba(249,115,22,0.14)',
                    color: (pkgVer.code > 0 && pkgVer.code >= APP_VERSION_CODE) ? '#16a34a' : '#ea580c',
                    cursor: 'pointer',
                  }}
                  onClick={refreshPkgVer}
                >安装包 {pkgVer.code > 0 ? ('v' + (pkgVer.name || pkgVer.code)) : 'v2.66.0 或更早'}</span>
              </div>
            </div>
            <p className="muted">点击检查更新，获取最新功能和词库。更新不会丢失任何个人数据。</p>
            {/* v2.74.0：系统播放卡片自检（vivo 控制中心不出卡片时，这里能直接看到原因并跳去开启） */}
            <div className={'mediaDiagCard' + (mediaBlocked ? ' bad' : ' ok')}>
              <div className="mediaDiagRow">
                <Icon name={mediaBlocked ? 'bellOff' : 'bell'} />
                <b>系统播放卡片</b>
                <span>{mediaBlocked ? mediaBlocked : '正常（锁屏 / 控制中心可见）'}</span>
              </div>
              <div className="mediaDiagRow">
                <Icon name="music" />
                <b>中文语音</b>
                <span>{ttsEngine ? (ttsEngine + (listenCfg.zhSource === 'auto' ? '（自动择优）' : '')) : '尚未初始化'}</span>
              </div>
              <div className="mediaDiagRow">
                <Icon name="speaker" />
                <b>高清语音包</b>
                <span>{zhPackText(zhPack)}</span>
              </div>
              <div className="mediaDiagBtns">
                <button className="smallBtn" onClick={() => { try { window.NativeAudio && window.NativeAudio.openNotificationSettings && window.NativeAudio.openNotificationSettings(); } catch (e) {} }}>通知设置</button>
                <button className="smallBtn" onClick={() => { try { window.NativeAudio && window.NativeAudio.openAppSettings && window.NativeAudio.openAppSettings(); } catch (e) {} }}>后台运行设置</button>
              </div>
              <p className="muted" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.6 }}>
                vivo 手机请在「i 管家 → 应用管理 → 权限管理 → 自启动 / 后台高耗电」里允许本应用，控制中心的媒体卡片才会常驻。
              </p>
            </div>
            {pkgVer.code > 0 && pkgVer.code < APP_VERSION_CODE && (
              <div style={{
                margin: '10px 0 0 0', padding: '10px 12px', borderRadius: 10,
                background: 'rgba(249,115,22,0.10)', border: '1px solid rgba(249,115,22,0.28)',
                color: '#9a3412', fontSize: 13, lineHeight: 1.65,
              }}>
                ⚠️ <b>本机安装包落后于页面</b>：页面已更新到 v{APP_VERSION}，但安装包还是 v{pkgVer.name || pkgVer.code}。
                听读的真人配音、点击立即出声、朗读参数实时生效都依赖安装包，必须安装新版安装包才会生效。
                点击「检查更新」后按提示安装即可（安装不会丢失数据）。
              </div>
            )}
            <div className="updateActions">
              <button className="primary" onClick={() => { refreshPkgVer(); checkCloudUpdate(false); }} disabled={checkingUpdate}>
                {checkingUpdate ? '检查中...' : '检查更新'}
              </button>
              <button className="smallBtn" onClick={() => {
                setShowFullLog(true);
                // 后台拉取完整历史，失败则用内置最近版本（离线可用）
                (async () => {
                  const urls = [
                    'https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/changelog.json?_t=' + Date.now(),
                    'https://gitee.com/xdbzys/app/raw/master/changelog.json?_t=' + Date.now(),
                  ];
                  for (const u of urls) {
                    try {
                      const ctl = new AbortController();
                      const tm = setTimeout(() => ctl.abort(), 6000);
                      const r = await fetch(u, { signal: ctl.signal, cache: 'no-store' });
                      clearTimeout(tm);
                      if (!r.ok) continue;
                      const j = await r.json();
                      if (j && Array.isArray(j.releases) && j.releases.length) {
                        setFullLogData(j.releases.map(x => ({ v: x.version, i: x.items || [] })));
                        break;
                      }
                    } catch (e) {}
                  }
                })();
              }}><Icon name="list" />更新日志</button>
              <button className="smallBtn" onClick={copyUpdateDiag}><Icon name="shield" />诊断信息</button>
            </div>
            <p className="muted" style={{ marginTop: 8, fontSize: 12, lineHeight: 1.6 }}>
              若点更新后没有弹出安装界面：请在手机「设置 → 搜索「安装未知应用」→ 允许本应用安装」，然后回到这里再点一次。
            </p>
            {updateInfo && (
              <div className="updateInfoBox">
                {updateInfo.hasUpdate ? (
                  <>
                    <p className="updateNewVersion">发现新版本 v{updateInfo.version}</p>
                    <div className="updateLog">
                      {String(updateInfo.changelog || updateInfo.updateLog || '')
                        .split('\n')
                        .map(function (l) { return l.trim(); })
                        .filter(function (l) { return l && !/^【/.test(l); })
                        .map(function (line, i) {
                          var m = /^(新增|优化|修复|调整)\s*[:：]?\s*(.+)$/.exec(line);
                          var cls = !m ? '' : (m[1] === '新增' ? 'is-new' : (m[1] === '修复' ? 'is-fix' : 'is-opt'));
                          return (
                            <div className="updateLogLine" key={i}>
                              {m ? <span className={'updateTag ' + cls}>{m[1]}</span> : null}
                              <span>{m ? m[2] : line}</span>
                            </div>
                          );
                        })}
                    </div>
                    {inAppDownloading && (
                      <div style={{ marginTop: 10, marginBottom: 8 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>下载进度</span>
                          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--primary)' }}>{apkDownloadProgress}%</span>
                        </div>
                        <div style={{ background: 'var(--bg-tertiary)', borderRadius: 10, height: 8, overflow: 'hidden' }}>
                          <div style={{
                            background: 'linear-gradient(90deg, var(--primary), var(--primary-dark))',
                            height: '100%',
                            width: `${apkDownloadProgress}%`,
                            borderRadius: 10,
                            transition: 'width 0.3s ease',
                          }} />
                        </div>
                      </div>
                    )}
                    {updateInfo.pkgHint ? (
                      <p style={{ margin: '8px 0 0', fontSize: 12.5, color: '#ea580c', lineHeight: 1.6 }}>{updateInfo.pkgHint}</p>
                    ) : null}
                    <button className="primary" onClick={applyUpdate} disabled={updateInfo.updating || inAppDownloading} style={{ marginTop: 8 }}>
                      {inAppDownloading ? `下载中 ${apkDownloadProgress}%`
                        : (updateInfo.updating ? '更新中...'
                        : (updateInfo.usable === false ? '打开下载页（安装包尚未就绪）'
                        : (updateInfo.pkgOutdated ? `安装新版安装包 v${updateInfo.version}` : '立即更新')))}
                    </button>
                    <button className="smallBtn" style={{ marginTop: 8 }}
                      onClick={() => {
                        // v2.73.0：下载过但没装上（缓存里躺着可疑包）时，一键清空重来
                        try {
                          if (window.NativeUpdater && window.NativeUpdater.clearCache) window.NativeUpdater.clearCache();
                        } catch (e) {}
                        setApkDownloadProgress(0);
                        setInAppDownloading(false);
                        setCloudStatus('已清除下载缓存，重新开始下载...');
                        installApk(updateInfo);
                      }}><Icon name="trash" />清除缓存重新下载</button>
                    <button className="smallBtn" style={{ marginTop: 8 }}
                      onClick={() => window.open(updateInfo.apkUrl || updateInfo.apkUrlCdn || APK_DOWNLOAD_SOURCES[0].url, '_blank')}>
                      <Icon name="globe" />浏览器下载安装包
                    </button>
                  </>
                ) : (
                  <p className="updateLatest">已是最新版本</p>
                )}
              </div>
            )}
            {cloudStatus && <p className="status" style={{ marginTop: 8, maxHeight: 120, overflowY: 'auto' }}>{cloudStatus}</p>}
          </div>
          ) : null}

          {/* v3.9.0：结构化更新失败提示（区分网络/清单/下载/校验/权限/安装） */}
          {updateFailure && (
            <div className="byyErrorState" role="alert">
              <div className="byyErrorTitle">❌ {updateFailure.title}</div>
              <div className="byyErrorHint">{updateFailure.hint}</div>
              <div className="byyErrorActions">
                <button type="button" className="smallBtn" onClick={() => { setUpdateFailure(null); checkCloudUpdate(false); }}>重试</button>
                <button type="button" className="smallBtn" onClick={() => {
                  window.open('https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/update.html', '_blank');
                }}>官网下载</button>
              </div>
            </div>
          )}

          {/* 浏览器下载回退（更新检查所有线路失败时显示） */}
          {showBrowserFallback && (
            <div className="cloudUpdateSection" style={{ background: '#fef3c7', borderColor: '#fde68a', marginTop: 12 }}>
              <h3 style={{ color: '#92400e' }}><Icon name="phone" />网络修复更新</h3>
              <p className="muted">APP内网络检测失败，点击下方按钮将在浏览器中打开更新页面，下载后安装即可。安装后更新将自动恢复。</p>
              <button className="primary" onClick={() => {
                window.open('https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/update.html', '_blank');
              }} style={{ background: '#f59e0b' }}>在浏览器中更新</button>
            </div>
          )}

          {/* 反馈入口（App 与新网页版） */}
          {isFullApp && (
            <div className="cloudUpdateSection" style={{ background: '#fef3c7', borderColor: '#fde68a' }}>
              <h3 style={{ color: '#92400e' }}><Icon name="chat" />反馈建议</h3>
              <p className="muted">有什么建议或遇到问题？欢迎添加QQ好友直接反馈，沟通更高效。</p>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 18, fontWeight: 700, color: '#92400e' }}>QQ: 3219858871</span>
                <button className="primary" onClick={() => {
                  // 尝试唤起 QQ 添加好友，失败则复制 QQ 号
                  const qqUrl = 'mqqapi://card/show_pslcard?src_type=internal&version=1&uin=3219858871&card_type=person&source=qrcode';
                  window.open(qqUrl, '_blank');
                  // 同时复制 QQ 号到剪贴板
                  try { navigator.clipboard?.writeText('3219858871'); } catch {}
                }} style={{ background: '#f59e0b' }}>添加QQ好友</button>
                <button className="smallBtn" onClick={() => {
                  try { navigator.clipboard?.writeText('3219858871'); appTip('QQ号已复制：3219858871'); } catch { appTip('QQ号：3219858871'); }
                }}>复制QQ号</button>
              </div>
            </div>
          )}

          {/* 隐私政策 */}
          <div className="cloudUpdateSection" style={{ background: '#f0fdf4', borderColor: '#bbf7d0' }}>
            <h3 style={{ color: '#166534' }}><Icon name="shield" />隐私政策</h3>
            <p className="muted">本应用不收集任何用户个人信息，所有数据保存在设备本地。</p>
            <button className="smallBtn" onClick={() => {
              window.open('https://xdbzys.github.io/gaokao-vocab/site/privacy.html', '_blank');
            }}>查看隐私政策</button>
          </div>

          {/* 官网 */}
          <div className="cloudUpdateSection" style={{ background: '#eff6ff', borderColor: '#bfdbfe', marginTop: 12 }}>
            <h3 style={{ color: '#1d4ed8' }}><Icon name="globe" />官网</h3>
            <p className="muted">
              <a href="https://xdbzys.github.io/gaokao-vocab/site/" target="_blank" rel="noopener noreferrer" style={{ color: '#2563eb' }}>
                xdbzys.github.io/gaokao-vocab/site
              </a>
            </p>
            <button className="smallBtn" onClick={() => {
              if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser) {
                Capacitor.Plugins.Browser.open({ url: 'https://xdbzys.github.io/gaokao-vocab/site/' });
              } else {
                window.open('https://xdbzys.github.io/gaokao-vocab/site/', '_blank');
              }
            }}>访问官网</button>
          </div>

          {/* v2.69.0：词库下载与网络搜索词库功能已移除（说明性内容统一收进更新公告） */}

          {/* 每个词库的重置进度 */}
            <div className="resetSection">
              <h3>词库管理</h3>
              <div className="list">
              {books.filter(b => b.id !== 'mastered-words' && b.id !== 'wrong-words' && !hiddenBookIds.includes(b.id)).map(b => {
                const mastered = b.items.filter(i => progress[termKey(i.term)] === 'mastered').length;
                const isBuiltIn = builtInBooks.some(bb => bb.id === b.id);
                return (
                  <div key={b.id} className="listItem">
                    <div>
                      <h3>{b.name}</h3>
                      <small>已掌握 {mastered}/{(b.items || []).length || b.total || 0}</small>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button className="smallBtn dangerGhost" onClick={() => resetBookProgress(b.id)}>重置</button>
                      <button className="smallBtn" onClick={() => renameBookById(b.id)}>重命名</button>
                      <button className="smallBtn dangerGhost" style={{ color: '#dc2626' }} onClick={async () => {
                        var isOptional = OPTIONAL_EXTRA_BOOK_IDS.indexOf(b.id) >= 0 || JUNIOR_BOOK_IDS.indexOf(b.id) >= 0;
                        var delTip = isBuiltIn ? '内置词库删除后可在下方恢复。' : (isOptional ? '这是按需下载的词库，删除后可随时在「我的」页重新下载。' : '自定义词库删除后无法恢复。');
                        if (!await confirmInApp({ title: '删除词库', body: `确定删除词库「${b.name}」？\n${delTip}`, danger: true })) return;
                        if (isOptional) {
                          // 可选下载词库：彻底移除并清下载标记，避免重启后又自动恢复
                          if (JUNIOR_BOOK_IDS.indexOf(b.id) >= 0) { removeJuniorBooks(); }
                          else { removeOptionalBook(b.id); }
                        } else if (isBuiltIn) {
                          // 内置词库：加入隐藏列表
                          const next = [...hiddenBookIds, b.id];
                          setHiddenBookIds(next);
                          localStorage.setItem('gaokao_hidden_books', JSON.stringify(next));
                          setStudyBookIds(prev => { const n = prev.filter(x => x !== b.id); localStorage.setItem('gaokao_study_books', n.join(',')); return n; });
                          setLibraryBookIds(prev => { const n = prev.filter(x => x !== b.id); localStorage.setItem('gaokao_library_books', n.join(',')); return n; });
                        } else {
                          // 自定义词库：彻底删除
                          const remaining = books.filter(x => x.id !== b.id);
                          setBooks(remaining);
                          updateBooks(remaining);
                          setStudyBookIds(prev => { const n = prev.filter(x => x !== b.id); localStorage.setItem('gaokao_study_books', n.join(',')); return n; });
                          setLibraryBookIds(prev => { const n = prev.filter(x => x !== b.id); localStorage.setItem('gaokao_library_books', n.join(',')); return n; });
                        }
                      }}>删除词库</button>
                    </div>
                  </div>
                );
              })}
            </div>
            {/* 已删除的内置词库恢复区 */}
            {books.filter(b => b.id !== 'mastered-words' && b.id !== 'wrong-words' && hiddenBookIds.includes(b.id)).length > 0 && (
              <div style={{ marginTop: 16, padding: 12, borderRadius: 10, background: 'var(--border-light)' }}>
                <h4 style={{ margin: '0 0 8px', color: 'var(--text-secondary)', fontSize: 14 }}>已删除的词库（可恢复）</h4>
                {books.filter(b => hiddenBookIds.includes(b.id)).map(b => (
                  <div key={b.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0' }}>
                    <span style={{ color: 'var(--text-tertiary)' }}>{b.name}</span>
                    <button className="smallBtn" style={{ background: '#2563eb', color: '#fff' }} onClick={() => {
                      const next = hiddenBookIds.filter(x => x !== b.id);
                      setHiddenBookIds(next);
                      localStorage.setItem('gaokao_hidden_books', JSON.stringify(next));
                    }}>恢复</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 开屏公告弹窗 */}
          {showAnnouncementModal && announcementData && (
            <div className="updateOverlay" onClick={e => { if (e.target === e.currentTarget) setShowAnnouncementModal(false); }}>
              <div className="updateModal">
                <div className="updateModalHeader">
                  <div className="updateModalIcon"><Icon name="rocket" size={34} /></div>
                  <p className="updateModalTitle">发现新版本</p>
                  <p className="updateModalSub">快来体验最新功能吧</p>
                  <div className="updateModalVersion">
                    <span>v{announcementData.version}</span>
                    <span className="updateModalBadge">NEW</span>
                  </div>
                </div>
                <div className="updateModalBody">
                  <h4>更新内容</h4>
                  <ul className="updateModalList">
                    {(announcementData.changelog || '').split('\n').filter(l => l.trim() && !l.trim().startsWith('v') && !l.trim().startsWith('【')).map((line, i) => (
                      <li key={i}><span className="updateModalDot" /><span>{line.trim().replace(/^[-\d.]+\s*/, '')}</span></li>
                    ))}
                  </ul>
                  {inAppDownloading && (
                    <div style={{ marginTop: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                        <span style={{ fontSize: 13, color: '#6b7280' }}>正在后台下载...</span>
                        <span style={{ fontSize: 13, fontWeight: 700, color: '#3b82f6' }}>{apkDownloadProgress}%</span>
                      </div>
                      <div style={{ background: '#e5e7eb', borderRadius: 10, height: 6, overflow: 'hidden' }}>
                        <div style={{
                          background: 'linear-gradient(90deg, #3b82f6, #2563eb)',
                          height: '100%',
                          width: `${apkDownloadProgress}%`,
                          borderRadius: 10,
                          transition: 'width 0.3s ease',
                        }} />
                      </div>
                    </div>
                  )}
                </div>
                <div className="updateModalFooter">
                  <button className="updateBtnGhost" onClick={() => {
                    localStorage.setItem('gaokao_dismissed_version', announcementData.version);
                    setDismissedVersion(announcementData.version);
                    setShowAnnouncementModal(false);
                  }}>下次再说</button>
                  <button className="updateBtnPrimary" onClick={() => {
                    setShowAnnouncementModal(false);
                    setSection('me'); // v2.65.0 修复：'settings' 不是合法 section，导致跳转空白页；更新入口在「我的」页
                    // 如果静默下载已在进行中，直接跳转到设置页显示进度
                    if (inAppDownloading) return;
                    // v2.67.0：统一走可靠更新入口（多源 + 版本校验 + 授权引导）
                    installApk(updateInfo);
                  }}>立即更新</button>
                </div>
              </div>
            </div>
          )}

          {/* 危险区域 */}
          <div className="dangerSection">
            <button className="dangerGhost fullWidth" onClick={async () => {
              if (await confirmInApp({ title: '清除所有自定义词库', body: '确定清除所有自定义词库吗？此操作不可撤销。', danger: true })) {
                localStorage.removeItem('customBooks');
                setBooks([...builtInBooks]);
                appTip('已清除所有自定义词库');
              }
            }}>清除所有自定义词库</button>
          </div>
        </section>
      )}

      {/* 自动更新安装弹窗 - 固定在tabbar上方 */}
      {showInstallPrompt && downloadedApkUrl && (
        <div style={{
          position: 'fixed',
          bottom: '60px',
          left: 0,
          right: 0,
          zIndex: 9999,
          background: 'linear-gradient(135deg, #1e293b 0%, #334155 100%)',
          color: '#fff',
          padding: '16px 20px',
          boxShadow: '0 -4px 20px rgba(0,0,0,0.3)',
          borderTopLeftRadius: '16px',
          borderTopRightRadius: '16px',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 22 }}>&#128640;</span>
              <span style={{ fontWeight: 'bold', fontSize: 15 }}>新版本 v{updateVersion} 已准备好</span>
            </div>
            <span style={{
              fontSize: 11,
              background: 'rgba(34,197,94,0.2)',
              color: '#4ade80',
              padding: '2px 8px',
              borderRadius: 10,
            }}>
              {apkDownloadProgress === 100 ? '下载完成' : `下载中 ${apkDownloadProgress > 0 ? apkDownloadProgress + '%' : ''}`}
            </span>
          </div>
          {updateChangelog && (
            <pre style={{
              margin: '8px 0 12px 0',
              padding: '10px 12px',
              background: 'rgba(255,255,255,0.08)',
              borderRadius: 8,
              fontSize: 12,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 150,
              overflowY: 'auto',
              color: '#cbd5e1',
              WebkitOverflowScrolling: 'touch',
            }}>{updateChangelog}</pre>
          )}
          <button
            onClick={() => {
              if (downloadedApkUrl) {
                window.open(downloadedApkUrl, '_blank');
              }
            }}
            style={{
              width: '100%',
              padding: '12px 0',
              background: 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)',
              color: '#fff',
              border: 'none',
              borderRadius: 10,
              fontSize: 15,
              fontWeight: 'bold',
              cursor: 'pointer',
              boxShadow: '0 2px 8px rgba(34,197,94,0.4)',
            }}
          >
            立即安装
          </button>
        </div>
      )}


          {/* 词条详情弹窗 */}
          {detailItem && (() => {
            const enrichment = getWordEnrichment(detailItem.term);
            const mergedPoints = getMergedPoints(detailItem); // v2.56.0 跨词库考点整合
            return (
            <div className="modal" style={{ zIndex: 1100 }} onClick={() => { setDetailHistory([]); setDetailItem(null); }}>
              <div className="modalContent" onClick={e => e.stopPropagation()}>
                <div className="modalHeader">
                  <h2>{detailItem.term}</h2>
                  {detailItem.phonetic && <p className="phoneticText">{detailItem.phonetic}</p>}
                  <button className="closeBtn" onClick={() => closeDetailItem()} title={detailHistory.length > 0 ? '返回上一个（' + detailHistory.length + '层）' : '关闭'}>{detailHistory.length > 0 ? <Icon name="chevronLeft" /> : <Icon name="close" />}</button>
                </div>
                <div className="detailMetaRow">
                  {detailItem.pos && <span className="detailPosTag" style={{ color: posColor(detailItem.pos), background: posColor(detailItem.pos) + '18' }}>{detailItem.pos}</span>}
                  {detailItem.frequency && <span className="detailFreqTag" style={{ color: freqColor(detailItem.frequency) }}>{detailItem.frequency}</span>}
                  {examFreqReady && <ExamFreqTag term={detailItem.term} />}
                  {/* v2.44.0 显示单词所属词库 */}
                  {(() => {
                    const books = (detailItem.sourceBooks && detailItem.sourceBooks.length > 0)
                      ? detailItem.sourceBooks
                      : (wordBookMapRef.current[detailItem.term.toLowerCase()] || (detailItem.source ? [detailItem.source] : []));
                    if (books.length === 0) return null;
                    const isMulti = books.length > 1;
                    // v2.49.0: 单词只属于一个词库 → 黄底；属于多个词库 → 蓝底
                    const bg = isMulti ? '#dbeafe' : '#fef9c3';
                    const clr = isMulti ? '#1e40af' : '#a16207';
                    return <span className="detailSourceTag" style={{ fontSize: 12, background: bg, color: clr, padding: '2px 8px', borderRadius: 8, fontWeight: 500 }}><Icon name="book" />{books.join(' / ')}</span>;
                  })()}
                  {progress[termKey(detailItem.term)] === 'mastered' && <span className="detailMasteredTag"><Icon name="check" />已掌握</span>}
                </div>
                <h3 className="detailMeaning"><MeaningFreqList term={detailItem.term} text={detailItem.meaningFull || detailItem.meaning} /></h3>

                {/* 例句（紧跟释义显示，确保每个单词详情都有例句） */}
                {detailItem.examples && detailItem.examples.length > 0 && (
                  <div className="detailSection">
                    <p className="detailSectionTitle"><Icon name="quote" />例句</p>
                    <div className="examples">{detailItem.examples.map((e, i) => {
                      const [en, zh] = e.split('|||');
                      return (
                        <div key={i} className="examplePair">
                          <p className="exampleEn" style={{ cursor: 'pointer' }} onClick={() => speak(extractEnglish(en), settings.speakRate)}>{en}</p>
                          {zh && <p className="exampleZh">{zh}</p>}
                        </div>
                      );
                    })}</div>
                  </div>
                )}

                {/* 考点提示 */}
                {/* v2.56.0: 跨词库整合——无论从哪个词库点开，都展示该单词在所有词库的考点 */}
                {(mergedPoints.corePoints || []).length > 0 && (
                  <div className="detailSection detailExamPoints">
                    <p className="detailSectionTitle"><Icon name="target" />核心考点{(mergedPoints.corePoints || []).length > (detailItem.corePoints || []).length ? '（含其他词库）' : ''}</p>
                    {mergedPoints.corePoints.map((p, i) => <p key={i} className="detailPointItem">{p}</p>)}
                  </div>
                )}

                {/* 增强数据：考点 */}
                {enrichment && enrichment.examPoints.length > 0 && (
                  <div className="detailSection detailExamPoints">
                    <p className="detailSectionTitle"><Icon name="note" />常考要点</p>
                    {enrichment.examPoints.map((p, i) => <p key={i} className="detailPointItem">{p}</p>)}
                  </div>
                )}

                {/* 知识点 */}
                {/* v2.56.0: 跨词库整合知识点 */}
                {(mergedPoints.allPoints || []).length > 0 && (
                  <div className="detailSection">
                    <p className="detailSectionTitle"><Icon name="bulb" />知识点</p>
                    <div className="points">
                      {mergedPoints.allPoints.map((p, i) => <p key={i}>• {p}</p>)}
                    </div>
                  </div>
                )}

                {/* 词组搭配 */}
                {enrichment && enrichment.collocations.length > 0 && (
                  <div className="detailSection detailCollocations">
                    <p className="detailSectionTitle"><Icon name="link" />词组搭配</p>
                    {enrichment.collocations.map((c, i) => <p key={i} className="detailCollocationItem" style={{ cursor: 'pointer' }} onClick={() => speak(extractEnglish(c), settings.speakRate)}>{c}</p>)}
                  </div>
                )}

                {/* 单词变形 */}
                {enrichment && Object.keys(enrichment.wordForms).length > 0 && (
                  <div className="detailSection detailWordForms">
                    <p className="detailSectionTitle"><Icon name="refresh" />单词变形</p>
                    <div className="detailFormGrid">
                      {(() => {
                        function formStyle(word) {
                          return isMasterOnlyWord(word) ? { cursor: 'pointer', color: '#4a6b5e', background: '#d6e4de', padding: '2px 6px', borderRadius: 6 } : { cursor: 'pointer' };
                        }
                        return (
                          <>
                      {enrichment.wordForms.noun && <div className="detailFormItem"><span className="detailFormLabel">名词</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.noun)} onClick={() => speakOrNavigate(enrichment.wordForms.noun)}>{enrichment.wordForms.noun}{extraWordInfo(enrichment.wordForms.noun) && <span className="exampleZhInline">（{extraWordInfo(enrichment.wordForms.noun)}）</span>}</span></div>}
                      {enrichment.wordForms.adjective && <div className="detailFormItem"><span className="detailFormLabel">形容词</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.adjective)} onClick={() => speakOrNavigate(enrichment.wordForms.adjective)}>{enrichment.wordForms.adjective}{extraWordInfo(enrichment.wordForms.adjective) && <span className="exampleZhInline">（{extraWordInfo(enrichment.wordForms.adjective)}）</span>}</span></div>}
                      {enrichment.wordForms.adverb && <div className="detailFormItem"><span className="detailFormLabel">副词</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.adverb)} onClick={() => speakOrNavigate(enrichment.wordForms.adverb)}>{enrichment.wordForms.adverb}{extraWordInfo(enrichment.wordForms.adverb) && <span className="exampleZhInline">（{extraWordInfo(enrichment.wordForms.adverb)}）</span>}</span></div>}
                      {enrichment.wordForms.pastTense && <div className="detailFormItem"><span className="detailFormLabel">过去式</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.pastTense)} onClick={() => speakOrNavigate(enrichment.wordForms.pastTense)}>{enrichment.wordForms.pastTense}</span></div>}
                      {enrichment.wordForms.pastParticiple && <div className="detailFormItem"><span className="detailFormLabel">过去分词</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.pastParticiple)} onClick={() => speakOrNavigate(enrichment.wordForms.pastParticiple)}>{enrichment.wordForms.pastParticiple}</span></div>}
                      {enrichment.wordForms.presentParticiple && <div className="detailFormItem"><span className="detailFormLabel">现在分词</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.presentParticiple)} onClick={() => speakOrNavigate(enrichment.wordForms.presentParticiple)}>{enrichment.wordForms.presentParticiple}</span></div>}
                      {enrichment.wordForms.comparative && <div className="detailFormItem"><span className="detailFormLabel">比较级</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.comparative)} onClick={() => speakOrNavigate(enrichment.wordForms.comparative)}>{enrichment.wordForms.comparative}</span></div>}
                      {enrichment.wordForms.superlative && <div className="detailFormItem"><span className="detailFormLabel">最高级</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.superlative)} onClick={() => speakOrNavigate(enrichment.wordForms.superlative)}>{enrichment.wordForms.superlative}</span></div>}
                      {enrichment.wordForms.thirdPerson && <div className="detailFormItem"><span className="detailFormLabel">第三人称单数</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.thirdPerson)} onClick={() => speakOrNavigate(enrichment.wordForms.thirdPerson)}>{enrichment.wordForms.thirdPerson}</span></div>}
                      {enrichment.wordForms.plural && <div className="detailFormItem"><span className="detailFormLabel">复数</span><span className="detailFormValue" style={formStyle(enrichment.wordForms.plural)} onClick={() => speakOrNavigate(enrichment.wordForms.plural)}>{enrichment.wordForms.plural}</span></div>}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                )}

                {/* 派生词 */}
                {enrichment && enrichment.derivatives.length > 0 && (
                  <div className="detailSection detailDerivatives">
                    <p className="detailSectionTitle"><Icon name="leaf" />派生词</p>
                    <div className="detailTagWrap">
                      {enrichment.derivatives.map((d, i) => {
                        const derivWord = d.split(' ')[0];
                        const derivItem = allWords.find(w => w.term.toLowerCase() === derivWord.toLowerCase());
                        const masterOnly = derivItem && isMasterOnlyWord(derivWord);
                        const derivStyle = masterOnly ? { cursor: 'pointer', background: '#d6e4de', color: '#4a6b5e' } : { cursor: 'pointer' };
                        return <span key={i} className="detailDerivTag" style={derivStyle} onClick={() => { if (derivItem) { openDetailItem(derivItem); if (settings.navAutoSpeak !== false) speak(derivWord, settings.speakRate); } else { speak(derivWord, settings.speakRate); } }}>{d}</span>;
                      })}
                    </div>
                  </div>
                )}

                {/* 近义词 / 同义词 */}
                {enrichment && enrichment.synonyms.length > 0 && (
                  <div className="detailSection detailSynonyms">
                    <p className="detailSectionTitle"><Icon name="pin" />近义词</p>
                    <div className="detailTagWrap">
                      {enrichment.synonyms.map((s, i) => {
                        const synWord = extractEnglish(s).split(/\s+/)[0];
                        const synItem = allWords.find(w => w.term.toLowerCase() === synWord.toLowerCase());
                        const masterOnly = synItem && isMasterOnlyWord(synWord);
                        const synStyle = masterOnly ? { cursor: 'pointer', background: '#d6e4de', color: '#4a6b5e' } : { cursor: 'pointer' };
                        return <span key={i} className="detailSynonymTag" style={synStyle} onClick={() => { if (synItem) { openDetailItem(synItem); if (settings.navAutoSpeak !== false) speak(synWord, settings.speakRate); } else { speak(synWord, settings.speakRate); } }}>{s}</span>;
                      })}
                    </div>
                  </div>
                )}

                {/* 反义词 */}
                {enrichment && enrichment.antonyms.length > 0 && (
                  <div className="detailSection detailAntonyms">
                    <p className="detailSectionTitle"><Icon name="bolt" />反义词</p>
                    <div className="detailTagWrap">
                      {enrichment.antonyms.map((a, i) => {
                        const antWord = extractEnglish(a).split(/\s+/)[0];
                        const antItem = allWords.find(w => w.term.toLowerCase() === antWord.toLowerCase());
                        return <span key={i} className="detailAntonymTag" style={{ cursor: 'pointer' }} onClick={() => { if (antItem) { openDetailItem(antItem); if (settings.navAutoSpeak !== false) speak(antWord, settings.speakRate); } else { speak(antWord, settings.speakRate); } }}>{a}</span>;
                      })}
                    </div>
                  </div>
                )}

                {/* v2.86.0：联网关联词按「近义 / 反义 / 语义关联」分开标注，
                    与内置算法的同源词族互不混淆；命中词库时补真实中文释义 */}
                {(() => {
                  const net = getNetEnrich(detailItem.term);
                  if (!net) return null;
                  const syn = net.synonyms || [], ant = net.antonyms || [];
                  const groups = [
                    { label: '近义词', words: syn },
                    { label: '反义词', words: ant },
                    { label: '语义关联', words: (net.related || []).filter(w => syn.indexOf(w) < 0 && ant.indexOf(w) < 0) }
                  ].filter(g => g.words.length);
                  if (!groups.length) return null;
                  const familyKeys = new Set(findWordFamily(detailItem.term, allWords).map(i => String(i.term).toLowerCase()));
                  return (
                    <div className="detailSection netRelatedSection">
                      <p className="detailSectionTitle"><Icon name="link" />联网关联词 <span className="netRelatedBadge">联网参考</span></p>
                      {groups.map((g, gi) => (
                        <div key={gi} className="netRelatedGroup">
                          <span className="netRelatedLabel">{g.label}</span>
                          <div className="detailTagWrap">
                            {g.words.slice(0, 12).map((w, i) => {
                              const hit = allWords.find(x => x.term.toLowerCase() === w.toLowerCase());
                              let meaning = hit ? (cnWithPos(hit.term, getShortMeaning(hit.meaning), hit.pos, hit.meaningFull || hit.meaning) || '') : '';
                              // 词库释义里可能带「贬义（消极态度）——」等元标签前缀，展示时只保留释义本身
                              const dash = meaning.indexOf('——');
                              if (dash >= 0) meaning = meaning.slice(dash + 2).trim();
                              if (meaning.length > 18) meaning = meaning.slice(0, 18) + '…';
                              const dual = familyKeys.has(w.toLowerCase());
                              const inTotal = isInTotalBook(w);
                              return <span key={i} className="netRelatedTag" onClick={() => { if (hit) { openDetailItem(hit); if (settings.navAutoSpeak !== false) speak(w, settings.speakRate); } else { speak(w, settings.speakRate); } }}>{w}{meaning && <small style={{ opacity: 0.75 }}> {meaning}</small>}{inTotal ? <small className="totalBookBadge">总汇词库</small> : (hit && <small style={{ opacity: 0.6 }}> · 词库</small>)}{dual && <small style={{ opacity: 0.85 }}> · 同源</small>}</span>;
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {/* 同源词族 */}
                {(() => {
                  const family = findWordFamily(detailItem.term, allWords);
                  if (family.length === 0) return null;
                  return (
                    <div className="detailSection detailWordFamily">
                      <p className="detailSectionTitle">
                        <Icon name="link" />同源词族
                      </p>
                      <div className="detailTagWrap">
                        {family.map(item => {
                          const inBank = !!findWordInBank(item.term);
                          const inTotal = isInTotalBook(item.term);
                          const familyBtnStyle = inTotal ? { background: '#d6e4de', color: '#4a6b5e', borderColor: '#b8ccc3' } : {};
                          return (
                            <button key={item.id} className="detailFamilyBtn"
                              style={familyBtnStyle}
                              onClick={() => { if (inBank) openDetailItem(item); }}>
                              {item.term} <small>{item.pos}</small>
                              {inTotal && <small className="totalBookBadge">总汇词库</small>}
                              {!inBank && !inTotal && item.meaning && <small style={{ opacity: 0.8 }}>（<CnText item={item} />）</small>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* 易混词（拼写相似但含义不同） */}
                {(() => {
                  const confusing = findConfusingWords(detailItem.term, allWords);
                  if (confusing.length === 0) return null;
                  const note = getConfusingNote(detailItem.term);
                  const tagged = getCachedConfusing(detailItem.term);
                  return (
                    <div className="detailSection detailConfusing">
                      <p className="detailSectionTitle">
                        <Icon name="warn" />易混词辨析
                      </p>
                      {note && <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 8px' }}>{note}</p>}
                      <div className="detailTagWrap">
                        {confusing.map(item => {
                          const isTagged = isTaggedConfusingWord(detailItem.term, item.term);
                          const masterOnly = isMasterOnlyWord(item.term);
                          const confBtnStyle = masterOnly ? { background: '#d6e4de', color: '#4a6b5e', borderColor: '#b8ccc3' } : {};
                          return (
                            <button key={item.id} className={`detailConfusingBtn${isTagged ? ' tagged' : ''}`}
                              style={confBtnStyle}
                              onClick={() => openDetailItem(item)}>
                              {item.term} <small>{item.pos}</small>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                <div className="modalActions">
                  <button onClick={() => speak(detailItem.term, settings.speakRate)}><Icon name="speaker" />发音</button>
                  <button className="masterBtn" onClick={() => { toggleProgress(detailItem); setDetailItem({...detailItem}); }}>
                    {progress[termKey(detailItem.term)] === 'mastered' ? '取消掌握' : '标记掌握'}
                  </button>
                </div>
              </div>
            </div>
            );
          })()}

      {/* v2.97.0 完整更新日志弹窗（应用内，离线可看近期版本，联网看全部） */}
      {showFullLog && (
        <div className="tipMask" onClick={() => setShowFullLog(false)}>
          <div className="fullLogCard" onClick={(e) => e.stopPropagation()}>
            <div className="tipHead">
              <Icon name="list" />
              <b>更新日志</b>
              <button className="fullLogClose" onClick={() => setShowFullLog(false)} aria-label="关闭">×</button>
            </div>
            <div className="fullLogScroll">
              {(fullLogData || []).map((rel, ri) => (
                <div className="fullLogRel" key={ri}>
                  <div className="fullLogVer">{rel.v}</div>
                  {rel.i.map((line, li) => {
                    const m = /^(新增|优化|修复|调整|删除|校正|完善)\s*·\s*(.+)$/.exec(line);
                    const tag = m ? m[1] : '更新';
                    const text = m ? m[2] : line;
                    return (
                      <div className="fullLogItem" key={li}>
                        <span className={'fullLogTag tag-' + (tag === '修复' ? 'fix' : tag === '删除' ? 'del' : 'new')}>{tag}</span>
                        <span>{text}</span>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
            <button className="tipOk" onClick={() => setShowFullLog(false)}>关闭</button>
          </div>
        </div>
      )}

      {/* v2.76.0 应用内提示卡片 */}
      {tipMsg && (
        <div className="tipMask" onClick={() => setTipMsg(null)}>
          <div className="tipCard" onClick={(e) => e.stopPropagation()}>
            <div className="tipHead">
              <Icon name="info" />
              <b>{tipMsg.title}</b>
            </div>
            <pre className="tipBody">{tipMsg.text}</pre>
            <button className="tipOk" onClick={() => setTipMsg(null)}>知道了</button>
          </div>
        </div>
      )}

      {/* v2.95.0 应用内确认 / 输入弹窗（替代 window.confirm / window.prompt，
          不再出现「网址为 file:// 的网页显示」系统标题与裂图） */}
      {inAppDialog && (
        <div className="tipMask" onClick={() => {
          const r = inAppDialog.resolve; const isPrompt = inAppDialog.kind === 'prompt';
          setInAppDialog(null);
          if (r) r(isPrompt ? null : false);
        }}>
          <div className="tipCard" onClick={(e) => e.stopPropagation()}>
            <div className="tipHead">
              <Icon name="info" />
              <b>{inAppDialog.title}</b>
            </div>
            {inAppDialog.body ? <pre className="tipBody">{inAppDialog.body}</pre> : null}
            {inAppDialog.kind === 'prompt' ? (
              <input className="tipInput" autoComplete="off" value={inAppDialogValue}
                placeholder={inAppDialog.placeholder}
                onChange={(e) => setInAppDialogValue(e.target.value)} />
            ) : null}
            <div className="tipActions">
              <button className="tipCancel" onClick={() => {
                const r = inAppDialog.resolve; const isPrompt = inAppDialog.kind === 'prompt';
                setInAppDialog(null);
                if (r) r(isPrompt ? null : false);
              }}>{inAppDialog.cancelText}</button>
              <button className={'tipOk' + (inAppDialog.danger ? ' danger' : '')} onClick={() => {
                const r = inAppDialog.resolve; const isPrompt = inAppDialog.kind === 'prompt';
                const v = inAppDialogValue;
                setInAppDialog(null);
                if (r) r(isPrompt ? v : true);
              }}>{inAppDialog.okText}</button>
            </div>
          </div>
        </div>
      )}

      {/* 底部Tab栏（v3.8.2：M3 贴边底座 + 伸缩标签 + 滑动胶囊 + 错词徽标） */}
      <nav ref={tabbarRef} className={'tabbar' + (settingsPageOpen ? ' hidden' : '')} aria-label="主导航">
        <span
          className={'tabIndicator' + (tabIndicator.ready ? ' ready' : '')}
          style={{ transform: 'translateX(' + tabIndicator.x + 'px)', width: tabIndicator.w + 'px' }}
          aria-hidden="true"
        />
        {TABS.map(tab => {
          const isActive = section === tab.id;
          return (
            <button
              key={tab.id}
              ref={function (el) { tabBtnRefs.current[tab.id] = el; }}
              type="button"
              className={(isActive ? 'active' : '') + (tabPulse === tab.id ? ' tabPulse' : '')}
              aria-current={isActive ? 'page' : undefined}
              title={tab.label}
              onClick={() => {
                setTabPulse(tab.id);
                if (tabPulseTimer.current) clearTimeout(tabPulseTimer.current);
                tabPulseTimer.current = setTimeout(function () { setTabPulse(''); }, 460);
                setSection(tab.id);
              }}
            >
              <span className="tabIcon"><tab.icon /></span>
              <span className="tabLabel">{tab.label}</span>
              {tab.id === 'wrong' && wrongWords.length > 0 && (
                <span key={'badge-' + wrongWords.length} className="tabBadge" aria-hidden="true">
                  {wrongWords.length > 99 ? '99+' : wrongWords.length}
                </span>
              )}
            </button>
          );
        })}
      </nav>
      {/* v3.9.0：新手引导与页面内提示（不阻塞学习、更新与播放控制） */}
      <Suspense fallback={null}>
        <ByyOnboarding onGo={function (s) { if (s) setSection(s); }} />
        {section === 'listen' && <ByyTip tipId="listen" />}
      </Suspense>
    </div>
  );
}

// 确保 DOM 就绪后再渲染（兼容内联脚本在解析时执行的场景）
let _mounted = false;
function mountApp() {
  if (_mounted) return;
  const rootEl = document.getElementById('root');
  if (rootEl) {
    _mounted = true;
    createRoot(rootEl).render(
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    );
    // v2.92.0：挂载成功 → 清除「未完成启动」标记。只有真正完成启动才清零，
    // 因此 OOM/ANR/整页重载中断都会在下一次启动被记为一次异常。
    try { if (window.__bootGuard) window.__bootGuard.markReady(); } catch (e) {}
    // v2.92.0：连续启动异常后进入安全模式，把最重的后台词库构建延后到界面稳定之后，
    // 避免启动瞬间「大 HTML 解析 + 全库词条构造 + 网络请求」叠加把主线程/内存打满。
    if (window.__safeMode) {
      setTimeout(function () {
        try { loadBookDataInBackground(); } catch (e) { console.error('[book-data] 安全模式延迟加载失败', e); }
      }, 6000);
      // 纯 DOM 横幅（不依赖 React 树），让用户看得见安全模式并能主动退出
      setTimeout(function () {
        try {
          if (document.querySelector('[data-safe-mode-bar]')) return;
          var bar = document.createElement('div');
          bar.setAttribute('data-safe-mode-bar', '1');
          bar.textContent = '安全模式已开启（已延后后台加载，避免再次闪退）· 点此恢复正常模式';
          bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:99998;padding:9px 12px;'
            + 'background:#fff7ed;color:#9a3412;font-size:12px;text-align:center;cursor:pointer;'
            + 'box-shadow:0 2px 8px rgba(0,0,0,.08)';
          bar.onclick = function () {
            try {
              localStorage.setItem('gaokao_boot_guard_v1', JSON.stringify(
                { pending: 0, crashes: 0, forced: 0, ts: Date.now(), lastError: '' }));
            } catch (e) {}
            try { location.reload(); } catch (e) {}
          };
          document.body.appendChild(bar);
        } catch (e) {}
      }, 900);
    } else {
      // v2.79.0：壳子先上屏，词库数据在后台并行下载（见 loadBookDataInBackground）
      try { loadBookDataInBackground(); } catch (e) { console.error('[book-data] 启动失败', e); }
    }
    // 通知 index.html 里的静态骨架退场（手机端首屏不会白屏）
    try {
      if (typeof window.__removeSkeleton === 'function') window.__removeSkeleton();
    } catch (e) {}
  } else {
    setTimeout(mountApp, 50);
  }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountApp);
} else {
  mountApp();
}

// Capacitor 应用不需要 Service Worker（资源从 APK 本地加载）
// 注销已有的 Service Worker 以避免缓存外部 API 请求
// 注意：Android WebView 中 SW API 处于 invalid state，每个 Promise 都必须
//       单独接 catch（外层 catch 兜不住 forEach 内丢弃的 unregister() Promise）
window.__SW_GUARD__ = window.__SW_GUARD__ || 1; // 安全标记（勿删，MainActivity 校验用）
(function () {
  try {
    if ('serviceWorker' in navigator) {
      var pRegs = navigator.serviceWorker.getRegistrations();
      if (pRegs && pRegs.then) {
        pRegs.then(function (regs) {
          (regs || []).forEach(function (r) {
            try {
              var pu = r.unregister();
              if (pu && pu.catch) pu.catch(function () {});
            } catch (e) {}
          });
        }).catch(function () {});
      }
    }
  } catch (e) {}
})();
