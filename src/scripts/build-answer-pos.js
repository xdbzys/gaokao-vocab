/* 生成「答案义项词性」表（v3.6.4）
 *
 * 目的：修复背诵页「题干词性 vs 答案义项词性不匹配」。
 * 题干词性必须跟随当前答案义项（高频核心义 / 熟词生义），而不是词条整体 pos。
 *
 * 同源原则（关键）：答案文本来自 CORE_MEANINGS / FAMILIAR_MAP，词性也从它们的出处取，
 * 绝不用词库 meaningFull 做文本反查（老词库用词与精选表不同，如「住址」vs「地址」会错配）。
 *   ① 核心义词性 CORE_POS_TABLE：核心义文本来自 curated 三表，逐词在同源 trans 里按
 *      中文片段交集找到命中的那条义项，取其词性前缀；MANUAL 人工表给默认名词/动词。
 *   ② 熟词生义词性 FAM_POS_TABLE：生义词库 seedFamiliarNew 每条自带词性字段，直接取。
 *
 * 用法：node src/scripts/build-answer-pos.js
 * 输出 src/data/answer-pos.js
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CURATED = path.join(ROOT, 'data', 'curated');

const POS_TOKEN = /(?<![A-Za-z])(n|vt|vi|v|adj|adv|a|ad|prep|conj|pron|num|art|int|aux|modal|abbr)\s*\.\s*/g;
const POS_NORM = { n: 'n.', v: 'v.', vt: 'vt.', vi: 'vi.', adj: 'adj.', a: 'adj.', adv: 'adv.', ad: 'adv.', prep: 'prep.', conj: 'conj.', pron: 'pron.', num: 'num.', art: 'art.', int: 'int.', aux: 'aux.', modal: 'modal.', abbr: 'abbr.' };

function readJson(name) { return JSON.parse(fs.readFileSync(path.join(CURATED, name), 'utf8')); }
function cn(s) { return String(s || '').replace(/[^\u4e00-\u9fa5]/g, ''); }
function frags(s) {
  return String(s || '').replace(/[（(][^）)]*[）)]/g, '')
    .split(/[，,、；;\s]+/).map(x => cn(x)).filter(x => x.length >= 2);
}
// 从一条 trans（可能含多条词性+释义）里，找出包含目标片段的那条义项的词性
function posForText(trans, target) {
  const tf = frags(target);
  if (!tf.length) return '';
  let best = '', bestHit = 0;
  // buildIndex 里同一 term 的多个词条会 push 成嵌套数组，这里统一拍平成字符串行
  const rows = [];
  (trans || []).forEach(function (x) {
    if (Array.isArray(x)) x.forEach(function (y) { rows.push(String(y)); });
    else rows.push(String(x));
  });
  for (const t of rows) {
    // 按词性标记切分 "n. 地址" / "v. 预订" 等
    const marks = [];
    let m;
    const re = new RegExp(POS_TOKEN.source, 'g');
    while ((m = re.exec(t)) !== null) marks.push({ pos: POS_NORM[m[1]] || '', start: m.index, end: re.lastIndex });
    const segs = [];
    if (!marks.length) segs.push({ pos: '', text: t });
    else {
      if (marks[0].start > 0) segs.push({ pos: '', text: t.slice(0, marks[0].start) });
      marks.forEach((mk, i) => {
        const end = i + 1 < marks.length ? marks[i + 1].start : t.length;
        segs.push({ pos: mk.pos, text: t.slice(mk.end, end) });
      });
    }
    for (const seg of segs) {
      const sf = frags(seg.text);
      let hit = 0;
      for (const a of tf) for (const b of sf) if (a === b || (a.length >= 2 && b.indexOf(a) >= 0) || (b.length >= 2 && a.indexOf(b) >= 0)) hit++;
      if (hit > bestHit || (hit > 0 && hit === bestHit && seg.pos && !best)) {
        bestHit = hit; best = seg.pos;
      }
    }
  }
  return best;
}

function buildIndex(list) {
  const idx = new Map();
  for (const row of list) {
    const k = String(row.name || '').toLowerCase();
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(row.trans || []);
  }
  return idx;
}

// 从 JS 数据文件里抽 export const NAME = [...]
function loadArrayVar(file, varName) {
  const t = fs.readFileSync(file, 'utf8');
  const st = t.indexOf('export const ' + varName);
  const s = t.indexOf('[', st);
  let d = 0, en = -1;
  for (let i = s; i < t.length; i++) {
    if (t[i] === '[') d++;
    else if (t[i] === ']' && --d === 0) { en = i + 1; break; }
  }
  return vm.runInNewContext('(' + t.slice(s, en) + ')');
}
// 从 coreMeanings.js 抽对象
function loadObjectVar(file, varName) {
  const t = fs.readFileSync(file, 'utf8');
  const st = t.indexOf('export const ' + varName);
  const s = t.indexOf('{', st);
  let d = 0, en = -1;
  for (let i = s; i < t.length; i++) {
    if (t[i] === '{') d++;
    else if (t[i] === '}' && --d === 0) { en = i + 1; break; }
  }
  return vm.runInNewContext('(' + t.slice(s, en) + ')');
}

function main() {
  const CORE = loadObjectVar(path.join(ROOT, 'coreMeanings.js'), 'CORE_MEANINGS');
  const FAM_SRC = loadObjectVar(path.join(ROOT, 'data', 'familiar-map.js'), 'FAMILIAR_MAP');
  const g = buildIndex(readJson('GaoKao_3500.json'));
  const z = buildIndex(readJson('GaoKaoZhenTiHeXinGaoPin.json'));
  const o = buildIndex(readJson('Oxford3000.json'));

  const corePos = {};
  for (const k of Object.keys(CORE)) {
    const text = CORE[k];
    let p = posForText(z.get(k) || [], text) || posForText(g.get(k) || [], text) || posForText(o.get(k) || [], text);
    if (p) corePos[k] = p;
  }

  // 熟词生义：seedFamiliarNew 每条 [term, pos, meaning, ...]。
  // 不用第2字段 pos（它标的是词条整体词性，address 标 n. 但生义「解决」实为 v.），
  // 而是从 meaning 字段（如「地址；v. 解决(问题)」）里定位生义片段对应的词性，更精确。
  const fam = loadArrayVar(path.join(ROOT, 'data', 'seeds-small.js'), 'seedFamiliarNew');
  const famPos = {};
  for (const row of fam) {
    const term = String(row[0] || '').toLowerCase();
    const meaning = String(row[2] || '');
    if (!term) continue;
    // 生义串（FAMILIAR_MAP）里的片段 = quizAnswer 的来源；在 meaning 里按片段定位词性
    const famText = FAM_MAP_SRC(term) || meaning;
    let p = posForText([meaning], famText);
    if (!p) {
      // meaning 无词性前缀时回退到词条 pos；复合 pos（如 n./v.）取第一个，
      // 因为 familiarSenseTokens 取的是生义串首片段，与首个词性对应。
      const rawPos = String(row[1] || '').trim();
      const first = rawPos.match(/^\s*([a-zA-Z]+)\.?\s*(?:[\/&]|$)/);
      if (first) p = POS_NORM[first[1]] || (first[1] + '.');
    }
    if (p) famPos[term] = p;
  }
  function FAM_MAP_SRC(term) { return FAM_SRC[term] || ''; }

  const body = `/* 自动生成，请勿手改：node src/scripts/build-answer-pos.js
 * 答案义项词性表（题干词性跟随答案，修复「题干 n. / 答案 v.」错配）
 * CORE_POS_TABLE: 核心高频义 -> 词性（与 CORE_MEANINGS 同源，来自 curated 精选表）
 * FAM_POS_TABLE : 熟词生义 -> 词性（来自生义词库 seedFamiliarNew 自带词性字段）
 */
export const CORE_POS_TABLE = ${JSON.stringify(corePos)};
export const FAM_POS_TABLE = ${JSON.stringify(famPos)};
`;
  const out = path.join(ROOT, 'data', 'answer-pos.js');
  fs.writeFileSync(out, body, 'utf8');
  console.log('CORE_POS_TABLE: ' + Object.keys(corePos).length + ' 词');
  console.log('FAM_POS_TABLE : ' + Object.keys(famPos).length + ' 词');
  ['address', 'book', 'present', 'bear', 'charge', 'abandon'].forEach(k => {
    console.log('  ' + k + ': core=' + (corePos[k] || '-') + ' fam=' + (famPos[k] || '-'));
  });
  console.log('-> ' + out);
}
try { main(); } catch (e) { console.error(e); process.exit(1); }
