// 한국산업안전보건공단_물질안전보건자료 조회 서비스 → data/kosha/{0-9}.json
// 소방청 데이터(data/materials.json)의 위험물 물질 CAS로 공단 MSDS 9항(물리화학적 특성)·15항(법적 규제)을 수집.
// 일일 호출 한도(개발계정 2,000회) 안에서 나눠 받고, 다음 실행 때 이어서 받는다.
// 실행: DATA_GO_KR_KEY=인증키 [MAX_CALLS=1800] node scripts/fetch-kosha.mjs
// 데이터 출처: 한국산업안전보건공단 (공공데이터포털) — 참고용 정보
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const KEY = process.env.DATA_GO_KR_KEY;
const fail = (msg) => { console.log(`::error title=공단 MSDS 수집 실패::${msg}`); process.exit(1); };
if (!KEY) fail('DATA_GO_KR_KEY 시크릿이 비어 있습니다');
const BASE = process.env.KOSHA_BASE || 'https://apis.data.go.kr/B552468/msdschem1';
const MAX_CALLS = +process.env.MAX_CALLS || 1800;
const REFRESH_DAYS = 365;   // 1년 지난 자료는 다시 받음
const MISS_RETRY_DAYS = 90; // 공단에 없는 CAS는 90일 뒤 재시도
const DIR = 'data/kosha';
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const daysSince = d => d ? (Date.parse(today) - Date.parse(d)) / 864e5 : 1e9;
const shardOf = cas => cas.slice(-1); // CAS 마지막 자리(검증숫자 0~9)로 10개 파일로 나눔

// ── 응답 파싱 (XML / JSON 모두 처리) ──
const unxml = s => (s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
const tag = (x, t) => unxml((x.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)) || [])[1]);
function collectItems(o, out = []) {
  if (Array.isArray(o)) o.forEach(v => collectItems(v, out));
  else if (o && typeof o === 'object') {
    if ('chemId' in o || 'msdsItemCode' in o) out.push(o);
    else Object.values(o).forEach(v => collectItems(v, out));
  }
  return out;
}
let calls = 0;
async function call(op, params) {
  if (calls >= MAX_CALLS) throw new Error('BUDGET');
  const q = new URLSearchParams({ serviceKey: KEY, ...params });
  for (let attempt = 1; attempt <= 3; attempt++) {
    calls++;
    try {
      const res = await fetch(`${BASE}/${op}?${q}`, { headers: { Accept: 'application/xml' }, signal: AbortSignal.timeout(30000) });
      const text = (await res.text()).trim();
      if (/LIMITED_NUMBER_OF_SERVICE_REQUESTS|일일 호출/.test(text)) throw new Error('DAILY_LIMIT');
      if (text.startsWith('{')) {
        const j = JSON.parse(text);
        const code = String(j?.header?.resultCode ?? j?.response?.header?.resultCode ?? '');
        if (code && code !== '00' && code !== '0') throw new Error(`API 오류 ${code}`);
        return collectItems(j).map(o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v == null ? '' : String(v)])));
      }
      if (!res.ok || /<errMsg>|<returnReasonCode>/.test(text)) throw new Error(`API 오류 ${tag(text, 'errMsg') || tag(text, 'returnAuthMsg') || res.status}`);
      const code = tag(text, 'resultCode');
      if (code && code !== '00' && code !== '0') throw new Error(`API 오류 ${code} ${tag(text, 'resultMsg')}`);
      return [...text.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => {
        const o = {}; for (const t of m[1].matchAll(/<(\w+)>([\s\S]*?)<\/\1>|<(\w+)\/>/g)) o[t[1] || t[3]] = unxml(t[2] || ''); return o;
      });
    } catch (e) {
      if (e.message === 'DAILY_LIMIT' || attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}
// '값 |   ※출처 : HSDB' → '값', 여러 값은 ' · '로 연결
const clean = s => (s || '').split(/\||\n/).map(x => x.trim()).filter(x => x && !/^※/.test(x)).join(' · ').replace(/\s{2,}/g, ' ').trim();
const pick = (items, code) => clean((items.find(i => i.msdsItemCode === code) || {}).itemDetail);
const nz = v => (v && !/^(자료없음|해당없음|-)$/.test(v)) ? v : undefined;

async function fetchOne(cas) {
  const list = await call('getChemList001', { searchWrd: cas, searchCnd: '1', numOfRows: '10', pageNo: '1' });
  const hit = list.find(i => (i.casNo || '').trim() === cas) || null;
  if (!hit) return null;
  const id = hit.chemId;
  const d9 = await call('getChemDetail091', { chemId: id });
  const d15 = await call('getChemDetail151', { chemId: id });
  const r = {
    id, nm: hit.chemNameKor, d: hit.lastDate,
    st: nz(pick(d9, 'I0202')), bp: nz(pick(d9, 'I12')), fp: nz(pick(d9, 'I14')),
    sol: nz(pick(d9, 'I24')), sg: nz(pick(d9, 'I28')), ait: nz(pick(d9, 'I32')),
    osh: nz(pick(d15, 'O02')), chem: nz(pick(d15, 'O04')), haz: nz(pick(d15, 'O06')), got: today,
  };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));
}

// ── 대상 선정 ──
const mats = JSON.parse(readFileSync('data/materials.json', 'utf8'));
const isHaz = ci => !/비위험물/.test(mats.classes[ci]);
const seen = new Set(); const targets = [];
for (const [, cas, , ci] of mats.items) {
  const c = (cas || '').trim();
  if (!/^\d{2,7}-\d{2}-\d$/.test(c) || seen.has(c) || !isHaz(ci)) continue;
  seen.add(c); targets.push({ cas: c, unsure: /자료없음|판단 필요/.test(mats.classes[ci]) });
}
targets.sort((a, b) => (b.unsure - a.unsure)); // 수용성 자료없음·종 판단 필요 물질 먼저

// ── 기존 자료 읽기 ──
if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
const shards = {}; let meta = { misses: {} };
for (let i = 0; i <= 9; i++) { const p = `${DIR}/${i}.json`; shards[i] = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}; }
if (existsSync(`${DIR}/meta.json`)) meta = JSON.parse(readFileSync(`${DIR}/meta.json`, 'utf8'));
meta.misses ||= {};

const todo = targets.filter(({ cas }) => {
  const have = shards[shardOf(cas)][cas];
  if (have) return daysSince(have.got) > REFRESH_DAYS;
  return daysSince(meta.misses[cas]) > MISS_RETRY_DAYS;
});
console.log(`대상 ${targets.length}종 중 이번에 받을 것 ${todo.length}종 (호출 한도 ${MAX_CALLS}회)`);

let ok = 0, miss = 0, stop = '';
for (const { cas } of todo) {
  if (calls + 3 > MAX_CALLS) { stop = '호출 한도 도달'; break; }
  try {
    const r = await fetchOne(cas);
    if (r) { shards[shardOf(cas)][cas] = r; delete meta.misses[cas]; ok++; }
    else { meta.misses[cas] = today; miss++; }
  } catch (e) {
    if (e.message === 'BUDGET') { stop = '호출 한도 도달'; break; }
    if (e.message === 'DAILY_LIMIT') { stop = '공공데이터 일일 한도 도달'; break; }
    if (ok + miss === 0) fail(`API 호출 실패: ${e.message}${e.cause ? ' / ' + (e.cause.code || e.cause.message) : ''}`);
    console.warn(`${cas} 실패: ${e.message}`); // 개별 실패는 다음 실행 때 재시도
  }
  await new Promise(r => setTimeout(r, 80));
}

// ── 저장 ──
const total = Object.values(shards).reduce((s, o) => s + Object.keys(o).length, 0);
for (let i = 0; i <= 9; i++) {
  const o = shards[i]; const keys = Object.keys(o).sort();
  writeFileSync(`${DIR}/${i}.json`, '{\n' + keys.map(k => JSON.stringify(k) + ':' + JSON.stringify(o[k])).join(',\n') + '\n}\n');
}
const remain = targets.filter(({ cas }) => !shards[shardOf(cas)][cas] && daysSince(meta.misses[cas]) > MISS_RETRY_DAYS).length;
meta = { source: '한국산업안전보건공단_물질안전보건자료 조회 서비스 (공공데이터포털) — 참고용', updated: today, total, targets: targets.length, remaining: remain, misses: meta.misses };
writeFileSync(`${DIR}/meta.json`, JSON.stringify(meta, null, 1) + '\n');
console.log(`이번 실행: 수집 ${ok}종, 공단 자료 없음 ${miss}종, 호출 ${calls}회${stop ? ' — ' + stop : ''}`);
console.log(`누적 ${total}종 / 남은 대상 ${remain}종`);
