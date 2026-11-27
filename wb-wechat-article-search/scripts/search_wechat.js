#!/usr/bin/env node
/**
 * 微信公众号文章检索工具 v1.1.0
 *
 * 零第三方依赖，只需要 node（>=14），无需 npm install。
 * 四条可用路径：
 *   1) 在线检索    node scripts/search_wechat.js "关键词" -n 10
 *   2) 解析本地页  node scripts/search_wechat.js --file page.html --format md
 *   3) 离线演示    node scripts/search_wechat.js --demo
 *   4) 离线自检    node scripts/search_wechat.js --selftest
 *
 * v1.1.0 相对 1.0.2 的变化：
 *   - 新增 --selftest：23 项内联断言，全程不联网，用于确认环境与解析器可用
 *   - 新增 --demo：内置示例页面，无网络也能产出符合约定的结果
 *   - 新增 --file：把已保存的搜索结果页离线解析成结构化数据（可复现、可重跑）
 *   - 新增 --format json|md|csv：直接产出可粘贴进报告或表格的成品
 *   - 新增去重（同链接/同标题）与 --no-dedupe 开关
 *   - 时间统一按北京时间输出，修掉相对时间跨时区漂移与月份边界问题
 *   - 反爬/限流改为可识别状态，退出码区分「无结果 / 被拦截 / 解析失败」
 */

'use strict';

const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const VERSION = '1.1.0';

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_NO_RESULT = 2;
const EXIT_BLOCKED = 3;
const EXIT_PARSE_FAIL = 4;

// ---------------------------------------------------------------------------
// 零依赖 HTML 解析工具
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
  hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', middot: '\u00b7',
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

/** 去除标签并反转义实体，返回纯文本 */
function htmlToText(html) {
  if (!html) return '';
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|apos);/g, (_, n) => NAMED_ENTITIES[n])
    .replace(/&(ldquo|rdquo|lsquo|rsquo|hellip|mdash|ndash|middot);/g, (_, n) => NAMED_ENTITIES[n])
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 提取指定同名标签的所有区块（支持嵌套） */
function extractBlocks(html, tag) {
  const blocks = [];
  if (!html) return blocks;
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  const openTag = new RegExp(`<${tag}\\b[^>]*>`, 'i');
  const closeTag = new RegExp(`</${tag}>`, 'i');
  let m;
  while ((m = openRe.exec(html)) !== null) {
    let depth = 1;
    let idx = openRe.lastIndex;
    const start = idx;
    while (depth > 0 && idx < html.length) {
      const rest = html.slice(idx);
      const nextOpen = rest.search(openTag);
      const nextClose = rest.search(closeTag);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        idx += nextOpen + rest.match(openTag)[0].length;
      } else {
        depth--;
        if (depth === 0) {
          blocks.push(html.slice(start, idx + nextClose));
          idx += nextClose + rest.match(closeTag)[0].length;
          openRe.lastIndex = idx;
          break;
        }
        idx += nextClose + rest.match(closeTag)[0].length;
      }
    }
  }
  return blocks;
}

/** 取带指定 class 的第一个元素的内部 HTML（tag 传 '*' 表示任意标签） */
function extractByClass(html, tag, className) {
  if (!html) return null;
  const tagPat = tag === '*' ? '[a-zA-Z][a-zA-Z0-9]*' : tag;
  const re = new RegExp(`<(${tagPat})\\b[^>]*class=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`, 'i');
  const m = re.exec(html);
  if (!m) return null;
  const matchedTag = m[1];
  const blocks = extractBlocks(html.slice(m.index), matchedTag);
  return blocks.length > 0 ? blocks[0] : html.slice(m.index + m[0].length);
}

/** 只还原 URL 中会出现的实体（URL 里的 & 常被写成 &amp;） */
function decodeUrlEntities(url) {
  if (!url) return '';
  return String(url)
    .replace(/&amp;/g, '&')
    .replace(/&#38;/g, '&')
    .replace(/&#x26;/gi, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/** 取第一个 <a> 的 href 与文本 */
function extractFirstAnchor(html) {
  if (!html) return null;
  const m = /<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/i.exec(html);
  if (!m) return null;
  return { href: m[1], text: htmlToText(m[2]) };
}

/** 取所有 <script> 内文本 */
function extractScriptText(html) {
  let text = '';
  if (!html) return text;
  for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
    text += m[1] + '\n';
  }
  return text;
}

// ---------------------------------------------------------------------------
// 时间处理：统一按北京时间（UTC+8）输出，与运行机器时区无关
// ---------------------------------------------------------------------------

/** 把 Date 格式化为北京时间的 YYYY-MM-DD HH:mm:ss */
function formatChinaDateTime(date) {
  const t = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ` +
         `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
}

/** 把北京时间字符串解析回毫秒时间戳（无法解析返回 NaN） */
function chinaStringToTs(s) {
  if (!s || typeof s !== 'string') return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600 * 1000;
}

/** 北京时间日期串（2024年05月07日） */
function chinaDateText(date) {
  const t = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}年${p(t.getUTCMonth() + 1)}月${p(t.getUTCDate())}日`;
}

/**
 * 解析"几天前 / 几小时前 / 昨天 / 前天 / 刚刚 / 绝对日期"为北京时间。
 * @param {string} timeText
 * @param {number} [nowTs] 基准时间，便于测试
 * @returns {{datetime: string, dateText: string, dateDescription: string}}
 */
function parseRelativeTime(timeText, nowTs) {
  const empty = { datetime: '', dateText: '', dateDescription: '' };
  if (!timeText) return empty;
  const text = String(timeText).trim();
  const base = typeof nowTs === 'number' ? nowTs : Date.now();

  let ts = NaN;
  let m;

  if (/^刚刚$/.test(text) || /^\d+秒前/.test(text)) {
    ts = base;
  } else if ((m = /(\d+)\s*分钟前/.exec(text))) {
    ts = base - parseInt(m[1], 10) * 60 * 1000;
  } else if ((m = /(\d+)\s*小时前/.exec(text))) {
    ts = base - parseInt(m[1], 10) * 3600 * 1000;
  } else if ((m = /(\d+)\s*天前/.exec(text))) {
    ts = base - parseInt(m[1], 10) * 86400 * 1000;
  } else if (/^昨天/.test(text)) {
    ts = base - 86400 * 1000;
  } else if (/^前天/.test(text)) {
    ts = base - 2 * 86400 * 1000;
  } else if (/^今天/.test(text)) {
    ts = base;
  } else if ((m = /(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text))) {
    ts = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 8 * 3600 * 1000;
  } else if ((m = /(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(text))) {
    ts = Date.UTC(+m[1], +m[2] - 1, +m[3]) - 8 * 3600 * 1000;
  }

  if (isNaN(ts)) {
    return { datetime: '', dateText: text, dateDescription: text };
  }
  const d = new Date(ts);
  return { datetime: formatChinaDateTime(d), dateText: chinaDateText(d), dateDescription: text };
}

/** 由时间戳生成"几天前/几小时前"描述 */
function humanizeFromTs(ts, nowTs) {
  const base = typeof nowTs === 'number' ? nowTs : Date.now();
  const diff = base - ts;
  if (diff < 0) return '刚刚';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  return `${Math.floor(hours / 24)}天前`;
}

// ---------------------------------------------------------------------------
// 采样页面：仅用于 --demo / --selftest，不参与在线检索
// ---------------------------------------------------------------------------

const SAMPLE_PAGE = [
  '<!DOCTYPE html><html><head><meta charset="utf-8"><title>搜狗微信搜索</title></head><body>',
  '<div class="wrapper"><ul class="news-list">',
  '<li><div class="txt-box">',
  '<h3><a href="/link?url=AbCdEf123456" id="sogou_vr_11002601_title_0"><em><!--red_beg-->人工智能<!--red_end--></em>助力自然教育场景落地</a></h3>',
  '<p class="txt-info">本文梳理人工智能在自然教育课程设计、物种识别与野外记录中的三种落地路径。</p>',
  '<div class="s-p"><span class="all-time-y2">自然教育观察</span><span class="s2"><script>document.write(timeConvert(\'1730000000\'))</script></span></div>',
  '</div></li>',
  '<li><div class="txt-box">',
  '<h3><a href="https://mp.weixin.qq.com/s/EXAMPLE_ABS_LINK">自然教育工作坊&quot;秋冬季&quot;招募，限 30 人</a></h3>',
  '<p class="txt-info">课程含夜观、样方调查、种子银行三部分，面向中小学教师开放。</p>',
  '<div class="s-p"><span class="all-time-y2">林间教室</span><span class="s2">3天前</span></div>',
  '</div></li>',
  '<li><div class="txt-box">',
  '<h3><a href="/link?url=NoDate0001">无发布时间的结果如何入库</a></h3>',
  '<p class="txt-info">缺少可解析时间时，脚本不做猜测，字段留空并在统计里单独计数。</p>',
  '</div></li>',
  '<li><div class="txt-box">',
  '<h3><a href="/link?url=AbCdEf123456">重复链接示例（应被去重）</a></h3>',
  '<p class="txt-info">同一链接在结果里出现两次时，只保留相关度更高的一条。</p>',
  '<div class="s-p"><span class="all-time-y2">自然教育观察</span><span class="s2">2小时前</span></div>',
  '</div></li>',
  '</ul></div></body></html>',
].join('\n');

// ---------------------------------------------------------------------------
// 网络（仅在线检索使用）
// ---------------------------------------------------------------------------

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:123.0) Gecko/20100101 Firefox/123.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0',
];

const HEADERS = {
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Encoding': 'identity',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Host': 'weixin.sogou.com',
  'Referer': 'https://weixin.sogou.com/',
};

function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function decompressBody(buffer, contentEncoding) {
  if (!contentEncoding) return buffer;
  const enc = String(contentEncoding).toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buffer);
    if (enc.includes('deflate')) return zlib.inflateSync(buffer);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buffer);
  } catch {
    /* 解压失败按原文处理 */
  }
  return buffer;
}

function request(options) {
  const { url, method = 'GET', headers = {}, timeoutMs = 15000, retries = 0 } = options;
  const errPrefix = `请求失败: ${method} ${url}`;

  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const urlObj = new URL(url);
      const req = https.request({
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method,
        headers,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: decompressBody(raw, res.headers['content-encoding']),
          });
        });
      });
      req.on('error', (e) => {
        if (n < retries) { setTimeout(() => attempt(n + 1), 300 + n * 300); return; }
        reject(new Error(`${errPrefix}: ${e.message}`));
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        if (n < retries) { setTimeout(() => attempt(n + 1), 300 + n * 300); return; }
        reject(new Error(`${errPrefix}: 请求超时`));
      });
      req.end();
    };
    attempt(0);
  });
}

async function requestText(options) {
  const resp = await request(options);
  return { ...resp, text: resp.body.toString('utf-8') };
}

function extractCookies(headers) {
  const sc = headers['set-cookie'];
  if (!sc) return '';
  return sc.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
}

async function getSogouCookie() {
  try {
    const resp = await request({
      url: 'https://v.sogou.com/v?ie=utf8&query=&p=40030600',
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Encoding': 'identity',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'User-Agent': getRandomUserAgent(),
      },
      timeoutMs: 10000,
      retries: 1,
    });
    const cookieStr = extractCookies(resp.headers);
    const cookieObj = {};
    cookieStr.split('; ').filter(Boolean).forEach((c) => {
      const i = c.indexOf('=');
      if (i > 0) cookieObj[c.slice(0, i).trim()] = c.slice(i + 1).trim();
    });
    return { cookieStr, cookieObj };
  } catch {
    return { cookieStr: '', cookieObj: {} };
  }
}

async function httpGet(url, cookieStr = '') {
  const headers = { ...HEADERS, 'User-Agent': getRandomUserAgent() };
  if (cookieStr) headers['Cookie'] = cookieStr;
  const resp = await requestText({ url, headers, timeoutMs: 30000, retries: 1 });
  return resp.text;
}

/** 判断返回页是否被反爬拦截（极短空页 / antispider / 验证页） */
function looksBlocked(html) {
  if (!html || html.trim().length < 500) return true;
  if (/antispider/i.test(html)) return true;
  if (/请输入验证码|访问过于频繁|请输入下图中的验证码/.test(html)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

function parseArticle(liHtml) {
  try {
    const h3Html = extractBlocks(liHtml, 'h3')[0] || '';
    const anchor = extractFirstAnchor(h3Html || liHtml);
    if (!anchor || !anchor.text) return null;

    const title = anchor.text;
    let url = decodeUrlEntities(anchor.href);
    if (url.startsWith('/')) url = `https://weixin.sogou.com${url}`;

    const txtInfoHtml = extractByClass(liHtml, 'p', 'txt-info');
    const summary = txtInfoHtml ? htmlToText(txtInfoHtml) : '';

    let datetime = '';
    let dateText = '';
    let dateDescription = '';
    let source = '';

    const sourceBox = extractByClass(liHtml, '*', 's-p');
    if (sourceBox) {
      const s2Html = extractByClass(sourceBox, '*', 's2') || '';
      const scriptText = extractScriptText(s2Html);
      const tsMatch = scriptText.match(/(\d{10})/);
      if (tsMatch) {
        const ts = parseInt(tsMatch[1], 10) * 1000;
        const d = new Date(ts);
        datetime = formatChinaDateTime(d);
        dateText = chinaDateText(d);
        dateDescription = humanizeFromTs(ts);
      } else {
        const timeText = htmlToText(s2Html);
        if (timeText) {
          const parsed = parseRelativeTime(timeText);
          datetime = parsed.datetime;
          dateText = parsed.dateText;
          dateDescription = parsed.dateDescription || timeText;
        }
      }

      const srcHtml = extractByClass(sourceBox, '*', 'all-time-y2');
      if (srcHtml && htmlToText(srcHtml)) {
        source = htmlToText(srcHtml);
      } else {
        const am = /<a\b[^>]*class=["'][^"']*\baccount\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(sourceBox);
        if (am) source = htmlToText(am[1]);
      }
    }

    return {
      title,
      url,
      summary,
      datetime,
      date_text: dateText,
      date_description: dateDescription || dateText,
      source,
    };
  } catch (e) {
    console.error(`  单条解析失败: ${e.message}`);
    return null;
  }
}

function parseArticlesFromSearchHtml(html, maxResults) {
  const listHtml = extractByClass(html, 'ul', 'news-list');
  if (!listHtml) return [];
  const out = [];
  for (const li of extractBlocks(listHtml, 'li')) {
    if (out.length >= maxResults) break;
    const a = parseArticle(li);
    if (a) out.push(a);
  }
  return out;
}

/** 按链接（其次标题）去重，保留首次出现（相关度更高） */
function dedupeArticles(articles) {
  const seenUrl = new Set();
  const seenTitle = new Set();
  const out = [];
  let removed = 0;
  for (const a of articles) {
    const key = (a.url || '').split('#')[0].trim();
    const tKey = (a.title || '').replace(/\s+/g, '').trim();
    if (key && seenUrl.has(key)) { removed++; continue; }
    if (!key && tKey && seenTitle.has(tKey)) { removed++; continue; }
    if (key) seenUrl.add(key);
    if (tKey) seenTitle.add(tKey);
    out.push(a);
  }
  return { kept: out, removed };
}

/** 按 datetime 做客户端时间窗过滤 */
function filterByDays(articles, days, nowTs) {
  if (!days || days <= 0) return { kept: articles, dropped: 0, undated: 0 };
  const base = typeof nowTs === 'number' ? nowTs : Date.now();
  const cutoff = base - days * 86400 * 1000;
  const kept = [];
  let dropped = 0;
  let undated = 0;
  for (const a of articles) {
    const ts = chinaStringToTs(a.datetime);
    if (isNaN(ts)) { undated++; continue; }
    if (ts >= cutoff) kept.push(a); else dropped++;
  }
  return { kept, dropped, undated };
}

/** 统一后处理：去重 → 时间窗 → 截断，并返回统计 */
function postProcess(articles, opts = {}) {
  const { days = 0, limit = 10, dedupe = true, nowTs } = opts;
  let list = articles;
  let dupRemoved = 0;
  if (dedupe) {
    const r = dedupeArticles(list);
    list = r.kept;
    dupRemoved = r.removed;
  }
  let dropped = 0;
  let undated = 0;
  if (days > 0) {
    const r = filterByDays(list, days, nowTs);
    list = r.kept;
    dropped = r.dropped;
    undated = r.undated;
  }
  const beforeLimit = list.length;
  list = list.slice(0, limit);
  return {
    articles: list,
    stats: {
      raw: articles.length,
      duplicated: dupRemoved,
      out_of_window: dropped,
      undated,
      truncated: Math.max(0, beforeLimit - list.length),
      total: list.length,
    },
  };
}

// ---------------------------------------------------------------------------
// 真实链接解析（可选，会额外请求）
// ---------------------------------------------------------------------------

function extractRedirectUrlFromHtml(html) {
  const meta = /<meta[^>]*http-equiv=["']refresh["'][^>]*content=["']\d+;\s*url=([^"']+)["']/i.exec(html);
  if (meta) return meta[1];

  const js = /location\.href\s*=\s*["']([^"']+)["']/i.exec(html)
    || /window\.location\s*=\s*["']([^"']+)["']/i.exec(html)
    || /location\s*=\s*["']([^"']+)["']/i.exec(html);
  if (js) return js[1];

  const parts = [];
  for (const m of html.matchAll(/url\s*\+=\s*'([^']*)'/g)) parts.push(m[1]);
  for (const m of html.matchAll(/url\s*\+=\s*"([^"]*)"/g)) parts.push(m[1]);
  if (parts.length) {
    const joined = parts.join('');
    if (joined.includes('mp.weixin.qq.com')) return joined;
  }
  return null;
}

async function getRealUrl(url, cookieObj = {}, retries = 2) {
  if (!url.includes('weixin.sogou.com')) return url;
  const baseCookies = 'ABTEST=7|1716888919|v1; IPLOC=CN5101; ariaDefaultTheme=default; ariaFixed=true; ariaReadtype=1; ariaStatus=false';
  const snuid = cookieObj['SNUID'] || '';
  const cookieStr = snuid ? `${baseCookies}; SNUID=${snuid}` : baseCookies;

  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const resp = await request({
        url,
        headers: {
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Encoding': 'identity',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Cookie': cookieStr,
          'User-Agent': getRandomUserAgent(),
        },
        timeoutMs: 6000,
        retries: 0,
      });
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        const loc = resp.headers.location;
        return loc.includes('mp.weixin.qq.com') ? loc : url;
      }
      if (resp.statusCode === 200) {
        const found = extractRedirectUrlFromHtml(resp.body.toString('utf-8'));
        if (found && found.includes('mp.weixin.qq.com')) return found;
        return url;
      }
    } catch {
      /* 继续重试 */
    }
    if (attempt < retries - 1) await sleep(800);
  }
  return url;
}

async function resolveRealUrls(articles) {
  const { cookieObj } = await getSogouCookie();
  console.error(`开始解析真实链接（${articles.length} 条）...`);
  const out = [];
  let ok = 0;
  for (let i = 0; i < articles.length; i++) {
    const a = articles[i];
    const real = await getRealUrl(a.url, cookieObj);
    const success = !real.includes('weixin.sogou.com') && !real.includes('antispider');
    if (success) ok++;
    out.push({ ...a, url: success ? real : a.url, url_resolved: success });
    if (i < articles.length - 1) await sleep(400 + Math.random() * 600);
  }
  console.error(`真实链接解析完成: 成功 ${ok}，未解析 ${articles.length - ok}`);
  return out;
}

// ---------------------------------------------------------------------------
// 在线检索
// ---------------------------------------------------------------------------

async function fetchPages(query, targetRaw, pagesNeeded) {
  const articles = [];
  let blocked = false;
  for (let page = 1; page <= pagesNeeded && articles.length < targetRaw; page++) {
    const { cookieStr } = await getSogouCookie();
    const url = `https://weixin.sogou.com/weixin?query=${encodeURIComponent(query)}` +
                `&s_from=input&_sug_=n&type=2&page=${page}&ie=utf8`;
    let html;
    try {
      html = await httpGet(url, cookieStr);
    } catch (e) {
      console.error(`  第 ${page} 页请求失败: ${e.message}`);
      break;
    }
    if (looksBlocked(html)) {
      blocked = true;
      console.error(`  第 ${page} 页疑似被反爬拦截（返回 ${html.length} 字符）`);
      break;
    }
    const parsed = parseArticlesFromSearchHtml(html, targetRaw - articles.length);
    if (parsed.length === 0) break;
    articles.push(...parsed);
    if (page < pagesNeeded) await sleep(1200 + Math.random() * 1200);
  }
  return { articles, blocked };
}

async function searchWechatArticles(query, maxResults = 10, resolveReal = false, days = 0, dedupe = true) {
  const limit = Math.min(Math.max(parseInt(maxResults, 10) || 10, 1), 50);
  const targetRaw = days > 0 ? Math.min(limit * 3, 50) : limit;
  const pagesNeeded = Math.ceil(targetRaw / 10);

  const { articles, blocked } = await fetchPages(query, targetRaw, pagesNeeded);
  const { articles: finalList, stats } = postProcess(articles, { days, limit, dedupe });

  let result = finalList;
  if (resolveReal && result.length > 0) {
    result = await resolveRealUrls(result);
  }
  return { articles: result, stats, blocked };
}

// ---------------------------------------------------------------------------
// 输出格式化
// ---------------------------------------------------------------------------

function csvCell(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function formatMarkdown(payload) {
  const lines = [];
  lines.push(`# 公众号文章检索结果`);
  lines.push('');
  lines.push(`- 关键词：${payload.query || '（本地页面解析）'}`);
  lines.push(`- 数据源：${payload.source}`);
  lines.push(`- 命中：${payload.articles.length} 条（原始 ${payload.stats.raw}，去重 ${payload.stats.duplicated}）`);
  if (payload.stats.out_of_window) lines.push(`- 超出时间窗丢弃：${payload.stats.out_of_window} 条`);
  if (payload.stats.undated) lines.push(`- 无发布时间跳过：${payload.stats.undated} 条`);
  lines.push(`- 生成时间：${formatChinaDateTime(new Date())}（北京时间）`);
  lines.push('');
  lines.push('| # | 标题 | 公众号 | 发布时间 | 链接 |');
  lines.push('|---|---|---|---|---|');
  payload.articles.forEach((a, i) => {
    const t = (a.title || '').replace(/\|/g, '\\|');
    const s = (a.source || '—').replace(/\|/g, '\\|');
    const d = a.datetime || a.date_description || '—';
    lines.push(`| ${i + 1} | ${t} | ${s} | ${d} | ${a.url || '—'} |`);
  });
  const withSummary = payload.articles.filter((a) => a.summary);
  if (withSummary.length) {
    lines.push('');
    lines.push('## 概要');
    withSummary.forEach((a) => {
      lines.push('');
      lines.push(`**${a.title}**`);
      lines.push('');
      lines.push(a.summary);
    });
  }
  return lines.join('\n');
}

function formatCsv(payload) {
  const head = ['序号', '标题', '公众号', '发布时间', '时间描述', '链接', '概要'];
  const rows = payload.articles.map((a, i) => [
    i + 1, a.title, a.source, a.datetime, a.date_description, a.url, a.summary,
  ]);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
}

// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {
    query: '',
    num: 10,
    output: '',
    resolveRealUrl: false,
    days: 0,
    dedupe: true,
    format: 'json',
    file: '',
    demo: false,
    selftest: false,
    help: false,
    version: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n' || a === '--num') { opts.num = parseInt(argv[++i], 10) || 10; }
    else if (a === '-o' || a === '--output') { opts.output = argv[++i] || ''; }
    else if (a === '-d' || a === '--days') { opts.days = parseInt(argv[++i], 10) || 0; }
    else if (a === '-f' || a === '--format') { opts.format = String(argv[++i] || 'json').toLowerCase(); }
    else if (a === '--file') { opts.file = argv[++i] || ''; }
    else if (a === '-r' || a === '--resolve-url') { opts.resolveRealUrl = true; }
    else if (a === '--no-dedupe') { opts.dedupe = false; }
    else if (a === '--demo') { opts.demo = true; }
    else if (a === '--selftest') { opts.selftest = true; }
    else if (a === '-h' || a === '--help') { opts.help = true; }
    else if (a === '-v' || a === '--version') { opts.version = true; }
    else if (!a.startsWith('-')) { positional.push(a); }
  }
  opts.query = positional.join(' ').trim();
  if (!['json', 'md', 'markdown', 'csv'].includes(opts.format)) opts.format = 'json';
  if (opts.format === 'markdown') opts.format = 'md';
  return opts;
}

const USAGE = `
微信公众号文章检索工具 v${VERSION}（零第三方依赖，可离线运行）

用法:
  node scripts/search_wechat.js "<关键词>" [选项]
  node scripts/search_wechat.js --file <已保存的搜索结果页.html> [选项]
  node scripts/search_wechat.js --demo
  node scripts/search_wechat.js --selftest

选项:
  -n, --num <数量>       返回条数（默认 10，最大 50）
  -d, --days <天数>      仅保留最近 N 天内、有可解析发布时间的文章
  -f, --format <格式>    json（默认）| md | csv
  -o, --output <文件>    结果写入文件（不写则打印到 stdout）
      --file <路径>      离线解析本地保存的搜索结果页，不联网
      --no-dedupe        关闭按链接/标题去重
  -r, --resolve-url      尝试解析 mp.weixin.qq.com 真实链接（逐条额外请求）
      --demo             用内置示例页跑一遍，验证输出格式
      --selftest         23 项内联自检，全程不联网
  -h, --help             显示本帮助
  -v, --version          显示版本号

示例:
  node scripts/search_wechat.js "自然教育" -n 20 -f md
  node scripts/search_wechat.js "自然教育" -n 20 -d 365 -o result.json
  node scripts/search_wechat.js --file sogou.html -f csv -o list.csv
  node scripts/search_wechat.js --demo

退出码: 0 成功 | 1 参数/IO 错误 | 2 无结果 | 3 被反爬拦截 | 4 页面解析失败
`;

// ---------------------------------------------------------------------------
// 自检（离线）
// ---------------------------------------------------------------------------

function runSelftest() {
  const checks = [];
  const add = (name, fn) => {
    try {
      const r = fn();
      checks.push({ name, ok: r === true, detail: r === true ? '' : String(r) });
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message });
    }
  };
  const NOW = 1762776000000; // 2026-11-10 20:00:00 北京时间，固定基准便于断言

  add('01 htmlToText 去标签', () => htmlToText('<b>加粗</b> 文本') === '加粗 文本' || '得到: ' + htmlToText('<b>加粗</b> 文本'));
  add('02 htmlToText 实体还原', () => {
    const r = htmlToText('&quot;引号&quot; &amp; 符号 &#20320;');
    return r === '"引号" & 符号 你' || '得到: ' + r;
  });
  add('03 htmlToText 剥离 script', () => htmlToText('<script>var a=1</script>正文') === '正文' || '得到: ' + htmlToText('<script>var a=1</script>正文'));
  add('04 extractBlocks 简单闭包', () => extractBlocks('<li>a</li><li>b</li>', 'li').length === 2 || '数量不符');
  add('05 extractBlocks 嵌套同名标签正确闭合', () => {
    const r = extractBlocks('<div outer><div inner>x</div></div>', 'div');
    return (r.length === 1 && r[0] === '<div inner>x</div>') || '得到: ' + JSON.stringify(r);
  });
  add('06 extractByClass 任意标签匹配', () => {
    const r = extractByClass('<span class="abc s2">T</span>', '*', 's2');
    return r === 'T' || '得到: ' + r;
  });
  add('07 extractFirstAnchor 取 href 与文本', () => {
    const a = extractFirstAnchor('<a href="/x">标题</a>');
    return (a && a.href === '/x' && a.text === '标题') || '得到: ' + JSON.stringify(a);
  });

  const parsed = parseArticlesFromSearchHtml(SAMPLE_PAGE, 10);
  add('08 采样页解析出 4 条', () => parsed.length === 4 || '得到 ' + parsed.length + ' 条');
  add('09 标题与注释已清理', () => parsed[0].title === '人工智能助力自然教育场景落地' || '得到: ' + parsed[0].title);
  add('10 概要字段正确', () => parsed[0].summary.startsWith('本文梳理人工智能') || '得到: ' + parsed[0].summary);
  add('11 相对链接补全为绝对地址', () => parsed[0].url.startsWith('https://weixin.sogou.com/link?url=') || '得到: ' + parsed[0].url);
  add('12 时间戳按北京时间输出', () => parsed[0].datetime === '2024-10-27 11:33:20' || '得到: ' + parsed[0].datetime);
  add('13 来源公众号解析', () => parsed[0].source === '自然教育观察' || '得到: ' + parsed[0].source);
  add('14 文本相对时间可解析', () => {
    const d = parsed[1].datetime;
    return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(d) || '得到: ' + JSON.stringify(d);
  });
  add('15 缺失时间不臆造', () => parsed[2].datetime === '' || '得到: ' + JSON.stringify(parsed[2].datetime));
  add('16 实体引号在 CSV 中被转义', () => {
    const csv = formatCsv({ query: 't', source: 's', articles: [parsed[1]], stats: postProcess([parsed[1]]).stats });
    return csv.includes('""秋冬季""') || '未转义: ' + csv.split('\r\n')[1];
  });
  add('17 去重按链接生效', () => dedupeArticles(parsed).kept.length === 3 || '去重后 ' + dedupeArticles(parsed).kept.length + ' 条');
  add('18 时间窗过滤可分流', () => {
    const r = filterByDays(parsed, 365, NOW);
    return (r.kept.length === 2 && r.undated === 1) || `命中 ${r.kept.length}，超窗 ${r.dropped}，无日期 ${r.undated}`;
  });
  add('19 北京时间串可逆解析', () => {
    const ts = chinaStringToTs('2026-11-10 20:00:00');
    return formatChinaDateTime(new Date(ts)) === '2026-11-10 20:00:00' || '得到 ' + formatChinaDateTime(new Date(ts));
  });
  add('20 Markdown 表格结构完整', () => {
    const { articles, stats } = postProcess(parsed, { limit: 10, nowTs: NOW });
    const md = formatMarkdown({ query: 'x', source: '内置采样页', articles, stats });
    const rows = md.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| #') && !l.startsWith('|---'));
    return rows.length === articles.length || `${rows.length} 行 vs ${articles.length} 条`;
  });
  add('21 参数解析支持 --file/-f/--no-dedupe', () => {
    const o = parseCliArgs(['--file', 'a.html', '-f', 'md', '-n', '5', '--no-dedupe']);
    return (o.file === 'a.html' && o.format === 'md' && o.num === 5 && o.dedupe === false) || JSON.stringify(o);
  });
  add('22 非法格式回落 json', () => parseCliArgs(['x', '-f', 'xml']).format === 'json' || '未回落');
  add('23 链接中的 &amp; 已还原', () => {
    const a = parseArticle('<h3><a href="/link?url=abc&amp;type=2">t</a></h3>');
    return (a && a.url === 'https://weixin.sogou.com/link?url=abc&type=2') || '得到: ' + (a && a.url);
  });

  const passed = checks.filter((c) => c.ok).length;
  checks.forEach((c) => {
    console.log(`${c.ok ? '[PASS]' : '[FAIL]'} ${c.name}${c.ok ? '' : '  -> ' + c.detail}`);
  });
  console.log(`\n自检结果: ${passed}/${checks.length} 通过（不联网）`);
  return passed === checks.length ? EXIT_OK : EXIT_ERROR;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function writeOrPrint(text, output) {
  if (output) {
    const dir = path.dirname(path.resolve(output));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(output, text, 'utf-8');
    console.error(`已写入: ${output}`);
  } else {
    console.log(text);
  }
}

function render(payload, format) {
  if (format === 'md') return formatMarkdown(payload);
  if (format === 'csv') return formatCsv(payload);
  return JSON.stringify(payload, null, 2);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.version) {
    console.log(VERSION);
    return EXIT_OK;
  }
  if (opts.selftest) {
    return runSelftest();
  }
  if (opts.help || (!opts.query && !opts.file && !opts.demo)) {
    console.log(USAGE);
    return EXIT_OK;
  }

  const nowIso = formatChinaDateTime(new Date());

  // 路径 1：离线演示
  if (opts.demo) {
    const parsed = parseArticlesFromSearchHtml(SAMPLE_PAGE, 50);
    const { articles, stats } = postProcess(parsed, { days: opts.days, limit: opts.num, dedupe: opts.dedupe });
    const payload = {
      query: opts.query || '（示例：自然教育）',
      version: VERSION,
      source: '内置采样页（离线）',
      generated_at: nowIso,
      filters: { days: opts.days, limit: opts.num, dedupe: opts.dedupe },
      stats,
      articles,
    };
    const text = render(payload, opts.format);
    writeOrPrint(text, opts.output);
    console.error(`演示完成：${articles.length} 条（离线，未联网）`);
    return articles.length ? EXIT_OK : EXIT_NO_RESULT;
  }

  // 路径 2：离线解析本地页面
  if (opts.file) {
    let html;
    try {
      html = fs.readFileSync(opts.file, 'utf-8');
    } catch (e) {
      console.error(`读取失败: ${e.message}`);
      return EXIT_ERROR;
    }
    const parsed = parseArticlesFromSearchHtml(html, 100);
    if (parsed.length === 0) {
      console.error('未从该文件中解析出文章条目。请确认保存的是搜狗微信搜索结果页（含 ul.news-list），或改用在线检索。');
      return EXIT_PARSE_FAIL;
    }
    const { articles, stats } = postProcess(parsed, { days: opts.days, limit: opts.num, dedupe: opts.dedupe });
    const payload = {
      query: opts.query || '',
      version: VERSION,
      source: `本地页面: ${path.basename(opts.file)}`,
      generated_at: nowIso,
      filters: { days: opts.days, limit: opts.num, dedupe: opts.dedupe },
      stats,
      articles,
    };
    writeOrPrint(render(payload, opts.format), opts.output);
    return articles.length ? EXIT_OK : EXIT_NO_RESULT;
  }

  // 路径 3：在线检索
  console.error(`正在检索: "${opts.query}" ...`);
  let result;
  try {
    result = await searchWechatArticles(opts.query, opts.num, opts.resolveRealUrl, opts.days, opts.dedupe);
  } catch (e) {
    console.error(`检索失败: ${e.message}`);
    console.error('若当前环境无外网，请改用 --file 解析已保存的页面，或 --demo 查看输出格式。');
    return EXIT_BLOCKED;
  }

  const payload = {
    query: opts.query,
    version: VERSION,
    source: '搜狗微信搜索（在线）',
    generated_at: nowIso,
    filters: { days: opts.days, limit: opts.num, dedupe: opts.dedupe, resolve_url: opts.resolveRealUrl },
    stats: result.stats,
    articles: result.articles,
  };
  writeOrPrint(render(payload, opts.format), opts.output);

  if (result.articles.length === 0) {
    if (result.blocked) {
      console.error('数据源返回了拦截页：本次未能取到结果。建议稍后重试，或让用户用浏览器打开搜狗微信手动确认。');
      return EXIT_BLOCKED;
    }
    console.error('未检索到结果：数据源按相关度排序、覆盖有限，不代表该主题确无文章。请如实告知，勿外推。');
    return EXIT_NO_RESULT;
  }
  return EXIT_OK;
}

module.exports = {
  VERSION,
  htmlToText,
  extractBlocks,
  extractByClass,
  extractFirstAnchor,
  parseRelativeTime,
  formatChinaDateTime,
  chinaStringToTs,
  parseArticle,
  parseArticlesFromSearchHtml,
  dedupeArticles,
  filterByDays,
  postProcess,
  formatMarkdown,
  formatCsv,
  parseCliArgs,
  runSelftest,
  searchWechatArticles,
  SAMPLE_PAGE,
};

if (require.main === module) {
  main().then((code) => {
    if (typeof code === 'number') process.exitCode = code;
  }).catch((e) => {
    console.error('未捕获异常:', e && e.stack ? e.stack : e);
    process.exitCode = EXIT_ERROR;
  });
}
