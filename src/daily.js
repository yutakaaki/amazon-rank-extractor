#!/usr/bin/env node
// 1日2回(朝6:00 / 夕18:00)の自動抽出と、同一書籍の朝→夕ランク変化の比較。
//
// 使い方:
//   node src/daily.js            … 現在時刻から朝/夕を判定して実行
//   node src/daily.js 0600       … 朝として実行
//   node src/daily.js 1800       … 夕として実行(朝のスナップショットがあれば比較CSVを生成)
//
// 出力:
//   snapshots/コミック_YYYYMMDD_HHMM.json … 突き合わせ用(asin・順位を含む)
//   results/コミック_発売日YYYYMMDD_HHMM.csv … その回の一覧
//   results/コミック_発売日YYYYMMDD_朝夜比較.csv … 朝→夕のランク変化(夕の回で生成)
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GENRES } from './config.js';
import {
  createBrowser,
  collectByDate,
  scrapeProduct,
  fetchComicBestsellerRanks,
  CheckpointError,
} from './scraper.js';
import { buildXTop5, buildPool } from './xdraft.js';
import { extractVolume } from './parse.js';
import { searchForItems } from './xsearch.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SNAP_DIR = join(ROOT, 'snapshots');
const RESULTS_DIR = join(ROOT, 'results');
const DOCS_DIR = join(ROOT, 'docs'); // GitHub Pages 公開用

const STATUS_PATH = join(DOCS_DIR, 'fetch-status.json'); // 取得できなかった回の記録

const DIGEST_DAYS = 30; // ダイジェストに残す日数

// 取りこぼし救済: 公開ランキングの何位までを確認対象にするか / 1回の上限件数
const RECOVERY_MAX_RANK = 60;
const RECOVERY_LIMIT = 40;

// 取得失敗(公開ランキング0件)時のやり直し: 回数 / 待ち時間(分)
const BLOCK_RETRIES = 3;
const BLOCK_RETRY_WAIT_MIN = 12;

const GENRE = 'コミック'; // 自動実行の対象ジャンル
const MORNING = '0600';
const EVENING = '1800';

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 実行タグ(朝/夕)を決める。引数優先、無ければ現在の時刻帯で判定。
// タグが引数で明示指定されたか(手動実行の意思表示)
function tagWasExplicit() {
  return process.argv.includes(MORNING) || process.argv.includes(EVENING);
}

function resolveTag() {
  const arg = process.argv[2];
  if (arg === MORNING || arg === EVENING) return arg;
  const h = new Date().getHours();
  return h < 12 ? MORNING : EVENING;
}

function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function writeCsv(path, headers, rows) {
  const lines = [headers.join(',')];
  for (const r of rows) lines.push(headers.map((h) => csvEscape(r[h])).join(','));
  writeFileSync(path, '﻿' + lines.join('\n'), 'utf8');
}

// スリープ起床直後はWi-Fiの再接続が終わっておらず、すぐ実行すると
// net::ERR_INTERNET_DISCONNECTED で全滅する。接続が回復するまで待つ。
// フタを閉じたまま起床した場合はWi-Fiが戻らないことがあるため、
// 長めに待つ(PCを開いた時点で接続が戻り、そこから実行が始まる)。
async function waitForNetwork({ maxWaitMs = 60 * 60 * 1000 } = {}) {
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    try {
      const ctl = AbortSignal.timeout(8000);
      const res = await fetch('https://www.amazon.co.jp/robots.txt', {
        method: 'HEAD',
        signal: ctl,
      });
      if (res.ok || res.status < 500) {
        if (attempt > 1) console.log(`[daily] ネットワーク接続を確認(${attempt}回目)`);
        return true;
      }
    } catch {
      /* まだ繋がっていない */
    }
    if (attempt === 1) console.log('[daily] ネットワーク未接続。接続を待機します...');
    await new Promise((r) => setTimeout(r, 10000));
  }
  console.warn('[daily] ネットワークが回復しませんでした(そのまま続行します)');
  return false;
}

// Amazonから1回ぶん取得する(本日発売の候補 + 公開ランキング + 取りこぼし救済)。
// ロボット確認画面が出たら CheckpointError を投げる(途中まで取れた分は使わない)。
async function fetchOnce(date) {
  const { browser, context } = await createBrowser({ headless: true });
  const records = [];
  let bestsellerRanks = new Map();
  try {
    const candidates = await collectByDate(context, GENRES[GENRE].searchBase, date);
    console.log(`[daily] ${date} 発売の候補 ${candidates.length} 件`);
    let i = 0;
    for (const c of candidates) {
      i++;
      const asin = c.url.match(/\/dp\/([A-Z0-9]{10})/)?.[1] || null;
      const data = await scrapeProduct(context, c.url, GENRES[GENRE].label, {
        requireRank: false,
      });
      // 商品ページの取得に失敗しても、検索カードのタイトルから巻数を復元する。
      // (巻数不明のまま残すと、11巻以上でもTOP5に紛れ込むため)
      const title = (data && data.title) || c.title;
      records.push({
        asin,
        title,
        volume: (data && data.volume) ?? extractVolume(title),
        rank: data && data.genreRank != null ? data.genreRank : null,
        date,
      });
      process.stdout.write(
        `  [${i}/${candidates.length}] ${records.at(-1).rank ?? '—'} ${records.at(-1).title.slice(0, 26)}\n`
      );
    }
    // 公開コミックランキングを取得(順位補正 + 取りこぼし救済に使う)。
    bestsellerRanks = await fetchComicBestsellerRanks(context);
    console.log(`[daily] 公開ランキング ${bestsellerRanks.size} 件を取得`);

    // ── 取りこぼし救済 ──
    // 発売日順検索はカテゴリ絞り込みの都合で一部の新刊を拾えないことがある
    // (例: 日本文芸社の作品が「コミック」検索に出てこない)。
    // 上位は取りこぼすと影響が大きいので、公開ランキング上位のうち未取得のものは
    // 商品ページを開いて発売日を確認し、本日発売なら records に加える。
    const known = new Set(records.map((r) => r.asin).filter(Boolean));
    const missing = [...bestsellerRanks.entries()]
      .filter(([asin, rank]) => rank <= RECOVERY_MAX_RANK && !known.has(asin))
      .sort((a, b) => a[1] - b[1])
      .slice(0, RECOVERY_LIMIT);
    if (missing.length) {
      console.log(`[daily] 公開ランキング上位の未取得 ${missing.length} 件を確認します`);
      let recovered = 0;
      for (const [asin, rank] of missing) {
        const data = await scrapeProduct(
          context,
          `https://www.amazon.co.jp/dp/${asin}`,
          GENRES[GENRE].label,
          { requireRank: false }
        );
        if (!data || data.releaseDate !== date) continue;
        records.push({
          asin,
          title: data.title,
          volume: data.volume ?? extractVolume(data.title),
          rank: data.genreRank ?? rank,
          date,
        });
        recovered++;
        console.log(`  ＋救済 ${data.genreRank ?? rank}位 ${data.title.slice(0, 30)}`);
      }
      console.log(`[daily] 救済した本日発売: ${recovered} 件`);
    }
  } finally {
    await browser.close();
  }
  return { records, bestsellerRanks };
}

// 取得できなかった回を docs/fetch-status.json に記録する(公開ページの表示用)。
// blocked=false なら記録を消す(取り直しに成功した場合)。
function readStatus() {
  try {
    return JSON.parse(readFileSync(STATUS_PATH, 'utf8'));
  } catch {
    return {};
  }
}
function setBlocked(date, tag, blocked) {
  const status = readStatus();
  const key = `${date}_${tag}`;
  if (blocked) status[key] = { reason: 'checkpoint', at: new Date().toISOString() };
  else if (key in status) delete status[key];
  else return;
  mkdirSync(DOCS_DIR, { recursive: true });
  writeFileSync(STATUS_PATH, JSON.stringify(status, null, 2), 'utf8');
}

// ロボット確認画面で止められた回の後始末。やり直しはせず、
// 「取得できませんでした」を公開して終わる。
function finishBlocked(date, tag) {
  console.error(
    '[daily] Amazonのロボット確認画面が出たため、この回の取得を中止しました(やり直しはしません)。'
  );
  setBlocked(date, tag, true);
  if (tag === EVENING) {
    writeFileSync(
      join(DOCS_DIR, 'xtop5.json'),
      JSON.stringify({
        date,
        generatedAt: new Date().toISOString(),
        blocked: true,
        top5: [],
        pool: [],
        postsByAsin: {},
        loginRequired: false,
      }),
      'utf8'
    );
  }
  buildDigest();
  pushResults(`${date} ${tag} 取得できず`);
  rearmWake(tag);
  process.exitCode = 1;
}

async function main() {
  mkdirSync(SNAP_DIR, { recursive: true });
  mkdirSync(RESULTS_DIR, { recursive: true });

  await waitForNetwork();
  syncFromRemote();

  const date = todayStr();
  const stamp = date.replaceAll('-', '');
  const tag = resolveTag();

  // すでにその回のデータがある場合(クラウドが定時に取得済みなど)は再取得しない。
  // Macを開いた時刻の順位で上書きすると、6:00/18:00時点の数値が失われるため。
  // この場合はX告知候補の補完だけ行う(--force で強制的に再取得)。
  const snapPath = join(SNAP_DIR, `${GENRE}_${stamp}_${tag}.json`);
  const force = process.argv.includes('--force');
  if (!force && existsSync(snapPath)) {
    let existing = null;
    try {
      existing = JSON.parse(readFileSync(snapPath, 'utf8'));
    } catch {
      /* 壊れていれば通常取得へ */
    }
    if (existing && Array.isArray(existing.records) && existing.records.length) {
      console.log(
        `[daily] ${date} ${tag} は取得済み(${existing.records.length}件)。再取得せずX告知候補の補完のみ行います。`
      );
      await enrichOnly(existing.records, date, stamp, tag);
      return;
    }
  }

  // cronが大幅に遅延すると、深夜に「翌日の朝の回」として走ってしまい
  // まだ1冊も登録されていない状態で空振りする。時間帯が妥当でなければ静かに終了する。
  const hour = new Date().getHours();
  const sane = tag === MORNING ? hour >= 4 && hour <= 11 : hour >= 16 && hour <= 23;
  // 手動実行(タグを明示)や --force は意図的なので、時間帯に関係なく実行する
  if (!sane && !tagWasExplicit() && !process.argv.includes('--force')) {
    console.log(
      `[daily] 実行時刻(${hour}時)が ${tag} の想定から外れているためスキップします(遅延実行)。`
    );
    return;
  }

  console.log(`[daily] ${date} ${tag} ${GENRE} の抽出を開始`);

  // 公開ランキングか本日発売の候補が0件なら、時間をおいて取り直す。
  // ただしロボット確認画面が出た場合は、やり直さずにその回を終える。
  let records = [];
  let bestsellerRanks = new Map();
  for (let attempt = 1; attempt <= 1 + BLOCK_RETRIES; attempt++) {
    let got;
    try {
      got = await fetchOnce(date);
    } catch (e) {
      if (!(e instanceof CheckpointError)) throw e;
      console.error(`[daily] ${e.message}`);
      finishBlocked(date, tag);
      return;
    }
    // 取れた量が多い方を残す(やり直しで悪化した場合に備える)
    if (got.records.length + got.bestsellerRanks.size >= records.length + bestsellerRanks.size) {
      records = got.records;
      bestsellerRanks = got.bestsellerRanks;
    }
    // 公開ランキングと本日発売の候補の両方が取れたら成功。
    // (候補0件は読み取り失敗のことがある。土日など本当に発売が無い日は、
    //  やり直しても0件のまま最後まで進むだけなので害はない)
    if (bestsellerRanks.size > 0 && records.length > 0) break;
    if (attempt <= BLOCK_RETRIES) {
      console.warn(
        `[daily] ${bestsellerRanks.size === 0 ? '公開ランキング' : '本日発売の候補'}が0件(読み取り失敗の可能性)。` +
          `${BLOCK_RETRY_WAIT_MIN}分後にやり直します(${attempt}/${BLOCK_RETRIES})`
      );
      await new Promise((r) => setTimeout(r, BLOCK_RETRY_WAIT_MIN * 60 * 1000));
    } else {
      console.warn('[daily] やり直しても取れませんでした。');
    }
  }

  // 0件は通信障害などの取得失敗がほぼ確実。
  // 空のスナップショットを保存すると比較データを壊すため、保存せず終了する。
  if (records.length === 0) {
    // 公開ランキングが取れていれば通信は正常＝本当に発売が無いだけ。
    // この場合はエラー終了しない(失敗アラートの誤報を防ぐ)。
    if (bestsellerRanks.size > 0) {
      console.log('[daily] 本日発売の対象がありませんでした(通信は正常)。保存はしません。');
      return;
    }
    console.error(
      `[daily] 取得0件のため保存を中止しました(通信障害の可能性)。既存データは保持されます。`
    );
    process.exitCode = 1;
    return;
  }

  setBlocked(date, tag, false);

  // スナップショット(突き合わせ用)
  writeFileSync(snapPath, JSON.stringify({ genre: GENRE, date, tag, records }, null, 2), 'utf8');

  // その回の一覧CSV(順位順、圏外は末尾)
  const sorted = [...records].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  const runCsv = join(RESULTS_DIR, `${GENRE}_発売日${stamp}_${tag}.csv`);
  writeCsv(runCsv, ['順位', 'タイトル', '巻数', '発売日'], sorted.map((r) => ({
    順位: r.rank ?? '—',
    タイトル: r.title,
    巻数: r.volume,
    発売日: r.date,
  })));
  console.log(`[daily] 一覧を出力: ${runCsv}`);

  // 夕の回で、同日の朝スナップショットがあれば比較CSVを生成
  if (tag === EVENING) {
    const morningPath = join(SNAP_DIR, `${GENRE}_${stamp}_${MORNING}.json`);
    if (existsSync(morningPath)) {
      buildComparison(morningPath, records, date, stamp);
    } else {
      console.log('[daily] 朝のスナップショットが無いため比較はスキップ');
    }

    // 本日発売の新刊TOP5(巻1〜10)のX投稿ドラフトを生成 → docs/xtop5.json
    const top5 = buildXTop5(records, date, bestsellerRanks);
    // 画面上で差し替えできるよう、候補プール(順位順)も用意する
    const pool = buildPool(records, date, bestsellerRanks, 20);

    // 発売告知ポストの候補をXで検索して添付する。
    // 差し替え後の作品でも候補が出るよう、上位 SEARCH_TOP 件ぶん先に取得しておく。
    // .x-profile が未ログインでも致命的ではない(loginRequired を立てて続行)。
    const SEARCH_TOP = 10;
    let postsByAsin = {};
    let loginRequired = false;
    const targets = pool.slice(0, SEARCH_TOP);
    if (targets.length) {
      try {
        const found = await searchForItems(
          targets.map((t) => ({ asin: t.asin, title: t.タイトル, volume: t.巻数 })),
          { max: 5 }
        );
        for (const f of found) {
          postsByAsin[f.asin] = f.candidates || [];
          if (f.loginRequired) loginRequired = true;
        }
        const total = Object.values(postsByAsin).reduce((n, a) => n + a.length, 0);
        console.log(
          `[daily] 発売告知の候補ポスト ${total} 件を取得(${targets.length}作品)` +
            (loginRequired ? ' (※Xの再ログインが必要)' : '')
        );
      } catch (e) {
        console.warn('[daily] X検索に失敗(ドラフトは検索リンクのみ): ' + (e.message || e));
      }
    }

    mkdirSync(DOCS_DIR, { recursive: true });
    writeFileSync(
      join(DOCS_DIR, 'xtop5.json'),
      JSON.stringify({
        date,
        generatedAt: new Date().toISOString(),
        top5,
        pool,
        postsByAsin,
        loginRequired,
      }),
      'utf8'
    );
    console.log(
      `[daily] X投稿ドラフトを出力: docs/xtop5.json (TOP5=${top5.length} / 候補プール=${pool.length})`
    );
  }

  // GitHub Pages 用ダイジェスト(docs/data.json)を全スナップショットから再生成
  buildDigest();

  // 結果・ダイジェストを GitHub に push(iPadからどこでも閲覧できるように)
  pushResults(`${date} ${tag} 抽出`);

  // 翌回の自動起床を再設定(任意・失敗しても致命的ではない)
  rearmWake(tag);
}

// 取得済みデータに対して、X告知候補の補完だけを行う。
// クラウドが定時に取得したデータを、Macを開いた時に「順位はそのまま」で補強するための経路。
async function enrichOnly(records, date, stamp, tag) {
  // 夕の回以外はX候補を作らないので、ダイジェストだけ更新して終わる。
  if (tag !== EVENING) {
    buildDigest();
    pushResults(`${date} ${tag} ダイジェスト更新`);
    return;
  }

  const top5 = buildXTop5(records, date);
  const pool = buildPool(records, date, new Map(), 20);

  // 既存の候補ポストを読み込む(検索できなかった場合に消さないため)
  const xPath = join(DOCS_DIR, 'xtop5.json');
  let prev = {};
  if (existsSync(xPath)) {
    try {
      prev = JSON.parse(readFileSync(xPath, 'utf8'));
    } catch {
      /* 壊れていれば無視 */
    }
  }
  const postsByAsin = { ...(prev.date === date ? prev.postsByAsin || {} : {}) };
  let loginRequired = false;

  const targets = pool.slice(0, 10).filter((t) => !(postsByAsin[t.asin] || []).length);
  if (targets.length) {
    try {
      const found = await searchForItems(
        targets.map((t) => ({ asin: t.asin, title: t.タイトル, volume: t.巻数 })),
        { max: 5 }
      );
      for (const f of found) {
        if (f.loginRequired) loginRequired = true;
        else if ((f.candidates || []).length) postsByAsin[f.asin] = f.candidates;
      }
      const total = Object.values(postsByAsin).reduce((n, a) => n + a.length, 0);
      console.log(
        `[daily] 告知候補を補完: 合計 ${total} 件` + (loginRequired ? ' (※Xの再ログインが必要)' : '')
      );
    } catch (e) {
      console.warn('[daily] X検索に失敗(既存の候補は維持): ' + (e.message || e));
    }
  } else {
    console.log('[daily] 補完が必要な作品はありません');
  }

  mkdirSync(DOCS_DIR, { recursive: true });
  writeFileSync(
    xPath,
    JSON.stringify({
      date,
      generatedAt: new Date().toISOString(),
      top5,
      pool,
      postsByAsin,
      loginRequired,
    }),
    'utf8'
  );
  console.log(`[daily] X投稿ドラフトを更新: docs/xtop5.json (TOP5=${top5.length})`);

  buildDigest();
  pushResults(`${date} ${tag} 告知候補を補完`);
}

// 朝→夕のランク変化を比較する純粋関数。ランクが両方とれた書籍のみ対象。
// 18時順位が良い順に並べた行配列を返す。
export function compareRows(morningRecords, eveningRecords, date) {
  const mMap = new Map(morningRecords.filter((r) => r.asin).map((r) => [r.asin, r]));
  const rows = [];
  for (const ev of eveningRecords) {
    if (!ev.asin) continue;
    const mo = mMap.get(ev.asin);
    if (!mo) continue;
    if (mo.rank == null || ev.rank == null) continue; // ランキング無しは無視
    const diff = mo.rank - ev.rank; // 正=順位が上がった(数字が小さくなった)
    const pct = Math.round((diff / mo.rank) * 1000) / 10; // 上昇率(%)、小数1桁
    rows.push({
      タイトル: ev.title,
      巻数: ev.volume,
      発売日: date,
      '6時順位': mo.rank,
      '18時順位': ev.rank,
      順位変化: (diff > 0 ? '+' : '') + diff,
      'ランク上昇率(%)': pct,
    });
  }
  rows.sort((a, b) => a['18時順位'] - b['18時順位']);
  return rows;
}

// 朝→夕の比較CSVを出力。
export function buildComparison(morningPath, eveningRecords, date, stamp) {
  const morning = JSON.parse(readFileSync(morningPath, 'utf8')).records;
  const rows = compareRows(morning, eveningRecords, date);
  const outPath = join(RESULTS_DIR, `${GENRE}_発売日${stamp}_朝夜比較.csv`);
  writeCsv(
    outPath,
    ['タイトル', '巻数', '発売日', '6時順位', '18時順位', '順位変化', 'ランク上昇率(%)'],
    rows
  );
  console.log(`[daily] 朝→夕 比較を出力: ${outPath} (${rows.length}件)`);
  return outPath;
}

// レコード配列を表示用リスト(順位順・圏外は末尾)に変換。
function toList(records) {
  return [...records]
    .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity))
    .map((r) => ({ 順位: r.rank ?? '—', タイトル: r.title, 巻数: r.volume ?? '' }));
}

// 全スナップショットから日別ダイジェスト(docs/data.json)を再生成する。
// Pages の閲覧ページ(docs/index.html)がこれを読んで表示する。
export function buildDigest() {
  mkdirSync(DOCS_DIR, { recursive: true });
  const files = existsSync(SNAP_DIR) ? readdirSync(SNAP_DIR).filter((f) => f.endsWith('.json')) : [];
  // 日付ごとに朝/夕レコードをまとめる
  const byDate = new Map(); // 'YYYY-MM-DD' -> { morning, evening }
  for (const f of files) {
    const m = f.match(/_(\d{8})_(\d{4})\.json$/);
    if (!m) continue;
    const date = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
    let snap;
    try {
      snap = JSON.parse(readFileSync(join(SNAP_DIR, f), 'utf8'));
    } catch {
      continue;
    }
    const entry = byDate.get(date) || {};
    if (m[2] === MORNING) entry.morning = snap.records;
    else if (m[2] === EVENING) entry.evening = snap.records;
    byDate.set(date, entry);
  }

  // 取得できなかった回(データが1件も無い日も一覧に出す)
  const status = readStatus();
  for (const key of Object.keys(status)) {
    const date = key.split('_')[0];
    if (!byDate.has(date)) byDate.set(date, {});
  }

  const days = [...byDate.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1)) // 新しい日付が先頭
    .slice(0, DIGEST_DAYS)
    .map(([date, e]) => {
      const morning = e.morning || [];
      const evening = e.evening || [];
      const comparison =
        morning.length && evening.length ? compareRows(morning, evening, date) : [];
      return {
        date,
        morningCount: morning.filter((r) => r.rank != null).length,
        eveningCount: evening.filter((r) => r.rank != null).length,
        morningBlocked: `${date}_${MORNING}` in status,
        eveningBlocked: `${date}_${EVENING}` in status,
        hasComparison: comparison.length > 0,
        comparison,
        morningList: toList(morning),
        eveningList: toList(evening),
      };
    });

  const digest = { genre: GENRE, generatedAt: new Date().toISOString(), days };
  writeFileSync(join(DOCS_DIR, 'data.json'), JSON.stringify(digest), 'utf8');
  console.log(`[daily] ダイジェスト更新: docs/data.json (${days.length}日分)`);
}

// 実行前にリモートの最新を取り込む。
// クラウドが先に取得していれば、それを見て「補完のみ」に分岐でき、
// 同じファイルを二重に作って競合することを防げる。
function syncFromRemote() {
  try {
    const git = (args) => execFileSync('git', args, { cwd: ROOT, stdio: 'pipe' });
    git(['fetch', 'origin', 'main']);
    // ローカルに未コミットの生成物があると rebase できないので、競合しない時だけ取り込む
    git(['merge', '--ff-only', 'origin/main']);
    console.log('[daily] リモートの最新を取り込みました');
  } catch {
    // 取り込めなくても処理は継続(初回/ローカル変更ありなど)
  }
}

// results / snapshots / docs を GitHub に push。
// git 未設定・リモート無し・認証失敗でもエラーで止めない(ローカル運用は継続)。
function pushResults(message) {
  try {
    const git = (args) => execFileSync('git', args, { cwd: ROOT, stdio: 'pipe' });
    git(['add', 'results', 'snapshots', 'docs']);
    try {
      git(['diff', '--cached', '--quiet']);
      console.log('[daily] 変更なし(push省略)');
      return; // 差分なし
    } catch {
      // 差分あり → commit
    }
    git(['-c', 'user.name=amazon-rank-bot', '-c', 'user.email=bot@local', 'commit', '-m', `auto: ${message}`]);

    // クラウドとMacが同じファイルを書くため rebase が競合しうる。
    // 競合したまま push すると衝突マーカーがJSONに混入して壊れるので、
    // 必ず rebase を中断し、push せずに終了する(次回の実行で解消する)。
    try {
      git(['pull', '--rebase', '--autostash', 'origin', 'main']);
    } catch (e) {
      try {
        git(['rebase', '--abort']);
      } catch {
        /* rebase中でなければ無視 */
      }
      console.error(
        '[daily] リモートと競合したため push を中止しました(データはローカルに保存済み)。'
      );
      return;
    }

    // 念のため、衝突マーカーが混入していないか確認してから push する
    try {
      git(['grep', '-l', '-e', '^<<<<<<< ', '--', 'snapshots', 'docs', 'results']);
      console.error('[daily] 衝突マーカーを検出したため push を中止しました。');
      return;
    } catch {
      /* grep がヒットしない = 正常 */
    }

    git(['push', 'origin', 'main']);
    console.log('[daily] GitHub へ push 完了');
    triggerPagesDeploy();
  } catch (e) {
    console.warn('[daily] push に失敗(ローカルには保存済み): ' + (e.message || e));
  }
}

// Pages公開ワークフローを明示的に起動する。
// GitHubのpush自動トリガーは稀に取りこぼすため、push後に直接キックして確実にする。
// gh が見つからない/失敗しても致命的ではない(push自動トリガー側で拾われることも多い)。
function triggerPagesDeploy() {
  const candidates = [
    `${process.env.HOME}/.local/bin/gh`,
    '/usr/local/bin/gh',
    '/opt/homebrew/bin/gh',
    'gh',
  ];
  for (const gh of candidates) {
    try {
      execFileSync(gh, ['workflow', 'run', 'pages.yml'], { cwd: ROOT, stdio: 'ignore' });
      console.log('[daily] Pages公開ワークフローを起動');
      return;
    } catch {
      /* 次の候補を試す */
    }
  }
  console.warn('[daily] Pages公開の明示起動に失敗(自動トリガー側に委ねる)');
}

// 1日2回のスリープ自動起床を維持するための再設定。
// 朝の回 → 当日夕方(17:58)の起床を予約 / 夕の回 → 翌朝(05:58)の起床を予約。
// pmset の実行には root 権限が必要(sudoers で pmset を NOPASSWD 許可している前提)。
// 設定が無い/失敗する環境でもエラーで止めない。
function rearmWake(tag) {
  try {
    const d = new Date();
    let when;
    if (tag === MORNING) {
      when = fmtWake(d, 17, 58); // 当日 17:58
    } else {
      d.setDate(d.getDate() + 1);
      when = fmtWake(d, 5, 58); // 翌日 05:58
    }
    execFileSync('sudo', ['-n', 'pmset', 'schedule', 'wake', when], { stdio: 'ignore' });
    console.log(`[daily] 次回の自動起床を予約: ${when}`);
  } catch {
    // sudoers 未設定など。自動起床の再設定はスキップ(手動運用は可能)。
  }
}
function fmtWake(d, hh, mm) {
  const p = (n) => String(n).padStart(2, '0');
  // pmset の書式: "MM/dd/yyyy HH:mm:ss"
  return `${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()} ${p(hh)}:${p(mm)}:00`;
}

// 直接実行されたときだけ main() を走らせる(importしても実行されない)。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
