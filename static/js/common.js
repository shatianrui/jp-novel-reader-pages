const NAROU_API_BASE = "https://api.syosetu.com/novelapi/api/";
const READING_PROGRESS_KEY = "readingProgress";
const BOOKSHELF_KEY = "bookshelf";
const PROXY_STORAGE_KEY = "ncodeProxyBase";
const PROXY_WINNER_KEY = "ncodeProxyWinner";
const API_CACHE_KEY = "narouApiCache";
const API_BLOCKED_KEY = "narouApiBlocked";
const API_CACHE_TTL_MS = 5 * 60 * 1000;
const HTML_CACHE_TTL_MS = 3 * 60 * 1000;
const HTML_CACHE_MAX = 40;
const JSONP_TIMEOUT_MS = 2500;
const PROXY_TIMEOUT_MS = 5000;

// Public CORS proxies. Override via localStorage ncodeProxyBase or ?proxy=
const DEFAULT_PROXY_BUILDERS = [
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
  (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
  (url) => `https://proxy.cors.sh/${url}`,
  (url) => `https://cors.eu.org/${url}`,
  (url) => `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,
  (url) => `https://proxy.corsfix.com/?${encodeURIComponent(url)}`,
  (url) => `https://corsproxy.org/?${encodeURIComponent(url)}`,
  (url) => `https://api.cors.lol/?url=${encodeURIComponent(url)}`,
  (url) => `https://test.cors.workers.dev/?${encodeURIComponent(url)}`,
];

/** In-memory HTML cache (target URL → { html, expiresAt }). */
const htmlFetchCache = new Map();
/** In-flight HTML fetches to coalesce duplicate requests. */
const htmlFetchInflight = new Map();

const GENRE_MAP = {
  "101": "异世界·恋爱", "102": "现实世界·恋爱",
  "201": "高幻想·奇幻", "202": "低幻想·奇幻",
  "301": "纯文学", "302": "人情剧", "303": "历史",
  "304": "推理", "305": "恐怖", "306": "动作", "307": "喜剧",
  "401": "VR游戏", "402": "宇宙", "403": "科幻", "404": "惊悚",
  "9901": "童话", "9902": "诗歌", "9903": "随笔",
  "9904": "对战记录", "9999": "其他", "9801": "无分类",
};

const GENRE_ICON = {
  "101": "💕", "102": "💝", "201": "⚔️", "202": "🌿",
  "301": "📚", "302": "🎭", "303": "🏯", "304": "🔍",
  "305": "👻", "306": "💥", "307": "😂",
  "401": "🎮", "402": "🚀", "403": "🔬", "404": "⚡",
  "9901": "🧸", "9902": "🌸", "9903": "✍️", "9999": "📖", "9801": "📄",
};

function parsePositiveInt(value, defaultValue = 1) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("zh-CN");
}

function formatLength(length) {
  return length >= 100000 ? `${Math.floor(length / 10000)}万字` : `${length}字`;
}

function enrichNovel(novel) {
  const genre = String(novel.genre ?? "");
  const length = Number(novel.length || 0);
  return {
    ...novel,
    genre_name: GENRE_MAP[genre] || "其他",
    genre_icon: GENRE_ICON[genre] || "📖",
    is_completed: Number(novel.end || 0) === 1,
    is_series: Number(novel.noveltype || 1) === 1,
    length_label: formatLength(length),
  };
}

function getQueryParam(name) {
  return new URLSearchParams(window.location.search).get(name) || "";
}

function buildLocalUrl(page, params = {}) {
  const url = new URL(page, window.location.href);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== "" && value !== null && value !== undefined) {
      url.searchParams.set(key, value);
    }
  });
  return `${url.pathname.split("/").pop()}${url.search}`;
}

/* getNovelUrl / getReadUrl / getOrigin*Url are provided by sources.js */

function normalizeProxyBase(value) {
  const base = String(value || "").trim();
  if (!base) {
    return "";
  }
  // Query-style (...?url=) must not gain a trailing slash.
  if (base.includes("?") || base.endsWith("=")) {
    return base;
  }
  return base.endsWith("/") ? base : `${base}/`;
}

function getCustomProxyBase() {
  const fromQuery = getQueryParam("proxy").trim();
  if (fromQuery) {
    return normalizeProxyBase(fromQuery);
  }
  try {
    return normalizeProxyBase(localStorage.getItem(PROXY_STORAGE_KEY) || "");
  } catch (error) {
    return "";
  }
}

function buildProxyCandidates(targetUrl) {
  const builders = [];
  const custom = getCustomProxyBase();
  if (custom) {
    builders.push(() => {
      // Support both prefix style (proxy/URL) and query style (...?url=)
      if (custom.includes("?") || custom.endsWith("=")) {
        return `${custom}${encodeURIComponent(targetUrl)}`;
      }
      return `${custom}${targetUrl}`;
    });
  }
  DEFAULT_PROXY_BUILDERS.forEach((fn) => builders.push(() => fn(targetUrl)));
  return builders;
}

function looksLikeBlockedOrErrorPage(html) {
  if (!html || html.length < 200) {
    return true;
  }
  const sample = html.slice(0, 800).toLowerCase();
  if (sample.includes("403 forbidden") || sample.includes("access denied")) {
    return true;
  }
  if (sample.includes("just a moment") && sample.includes("cloudflare")) {
    return true;
  }
  if (sample.includes("rate limit exceeded")) {
    return true;
  }
  // Real novel pages (なろう / カクヨム) contain at least one of these.
  const hasNovelMarkup =
    html.includes("p-eplist") ||
    html.includes("index_box") ||
    html.includes("p-novel__body") ||
    html.includes("novel_honbun") ||
    html.includes("p-novel__title") ||
    html.includes("novel_subtitle") ||
    html.includes("ncode.syosetu.com") ||
    html.includes("kakuyomu.jp") ||
    html.includes("__NEXT_DATA__") ||
    html.includes("widget-episodeBody") ||
    html.includes("widget-workCard") ||
    html.includes("tableOfContentsV2");
  return !hasNovelMarkup;
}

function cleanNarouParams(params, outMode) {
  const cleanParams = { ...params, out: outMode };
  Object.keys(cleanParams).forEach((key) => {
    if (cleanParams[key] === "" || cleanParams[key] == null) {
      delete cleanParams[key];
    }
  });
  return cleanParams;
}

function apiCacheKey(params) {
  const clean = cleanNarouParams(params, "json");
  return JSON.stringify(Object.keys(clean).sort().reduce((acc, key) => {
    acc[key] = clean[key];
    return acc;
  }, {}));
}

function readApiCache(params) {
  try {
    const raw = sessionStorage.getItem(API_CACHE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const hit = map[apiCacheKey(params)];
    if (!hit || !hit.expiresAt || hit.expiresAt < Date.now()) {
      return null;
    }
    return hit.data;
  } catch (error) {
    return null;
  }
}

function writeApiCache(params, data) {
  try {
    const raw = sessionStorage.getItem(API_CACHE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const now = Date.now();
    Object.keys(map).forEach((key) => {
      if (!map[key]?.expiresAt || map[key].expiresAt < now) {
        delete map[key];
      }
    });
    map[apiCacheKey(params)] = { data, expiresAt: now + API_CACHE_TTL_MS };
    const keys = Object.keys(map);
    if (keys.length > 30) {
      keys
        .map((key) => ({ key, expiresAt: map[key].expiresAt || 0 }))
        .sort((a, b) => a.expiresAt - b.expiresAt)
        .slice(0, keys.length - 30)
        .forEach((item) => delete map[item.key]);
    }
    sessionStorage.setItem(API_CACHE_KEY, JSON.stringify(map));
  } catch (error) {
    // ignore quota
  }
}

function readHtmlCache(url) {
  const hit = htmlFetchCache.get(url);
  if (!hit || hit.expiresAt < Date.now()) {
    htmlFetchCache.delete(url);
    return null;
  }
  return hit.html;
}

function writeHtmlCache(url, html) {
  htmlFetchCache.set(url, { html, expiresAt: Date.now() + HTML_CACHE_TTL_MS });
  if (htmlFetchCache.size > HTML_CACHE_MAX) {
    const oldest = htmlFetchCache.keys().next().value;
    htmlFetchCache.delete(oldest);
  }
}

function isApiMarkedBlocked() {
  try {
    return localStorage.getItem(API_BLOCKED_KEY) === "1";
  } catch (error) {
    return false;
  }
}

function markApiBlocked(blocked) {
  try {
    if (blocked) {
      localStorage.setItem(API_BLOCKED_KEY, "1");
    } else {
      localStorage.removeItem(API_BLOCKED_KEY);
    }
  } catch (error) {
    // ignore
  }
}

function fetchWithTimeout(url, options = {}, timeoutMs = PROXY_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => {
    window.clearTimeout(timer);
  });
}

function reorderProxyBuilders(builders) {
  let winner = "";
  try {
    winner = localStorage.getItem(PROXY_WINNER_KEY) || "";
  } catch (error) {
    winner = "";
  }
  if (!winner) {
    return builders;
  }
  const scored = builders.map((builder, index) => {
    try {
      const sample = builder();
      return { builder, index, hit: sample.includes(winner) };
    } catch (error) {
      return { builder, index, hit: false };
    }
  });
  scored.sort((a, b) => Number(b.hit) - Number(a.hit) || a.index - b.index);
  return scored.map((item) => item.builder);
}

function rememberProxyWinner(proxyUrl) {
  try {
    const host = new URL(proxyUrl).host;
    localStorage.setItem(PROXY_WINNER_KEY, host);
  } catch (error) {
    // ignore
  }
}

function narouJsonpOnce(params) {
  return new Promise((resolve, reject) => {
    const callbackName = `narouJsonp_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const query = new URLSearchParams(cleanNarouParams({ ...params, callback: callbackName }, "jsonp"));
    const script = document.createElement("script");
    const cleanup = () => {
      delete window[callbackName];
      script.remove();
      window.clearTimeout(timer);
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("API 请求超时"));
    }, JSONP_TIMEOUT_MS);

    window[callbackName] = (data) => {
      cleanup();
      resolve(data);
    };

    script.onerror = () => {
      cleanup();
      reject(new Error("API JSONP 失败（可能被网络拦截）"));
    };
    script.src = `${NAROU_API_BASE}?${query.toString()}`;
    document.body.appendChild(script);
  });
}

async function narouFetchOneProxy(builder) {
  const proxyUrl = builder();
  const response = await fetchWithTimeout(proxyUrl, {
    cache: "no-store",
    headers: { "X-Requested-With": "XMLHttpRequest" },
  }, PROXY_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const text = await response.text();
  const trimmed = text.trim();
  if (!trimmed.startsWith("[")) {
    throw new Error("非 JSON 响应");
  }
  const data = JSON.parse(trimmed);
  if (!Array.isArray(data)) {
    throw new Error("JSON 格式异常");
  }
  rememberProxyWinner(proxyUrl);
  return data;
}

async function narouFetchViaProxy(params) {
  const query = new URLSearchParams(cleanNarouParams(params, "json"));
  const apiUrl = `${NAROU_API_BASE}?${query.toString()}`;
  const errors = [];

  for (let round = 0; round < 2; round += 1) {
    const builders = reorderProxyBuilders(buildProxyCandidates(apiUrl));

    const firstBatch = builders.slice(0, 3);
    if (firstBatch.length) {
      try {
        return await Promise.any(firstBatch.map((builder) => narouFetchOneProxy(builder)));
      } catch (error) {
        errors.push(`第${round + 1}轮首批代理失败`);
      }
    }

    for (const builder of builders.slice(3)) {
      try {
        return await narouFetchOneProxy(builder);
      } catch (error) {
        errors.push(String(error?.message || error));
      }
    }
  }
  throw new Error(`なろう API 代理全部失败：${errors.slice(0, 2).join(" | ")}`);
}

async function loadDemoNovels() {
  const response = await fetch("static/data/demo-novels.json", { cache: "force-cache" });
  if (!response.ok) {
    throw new Error("示例数据加载失败");
  }
  const demo = await response.json();
  demo._demo = true;
  return demo;
}

/** Race JSONP + proxy; cache hits; demo fallback for home list when blocked. */
async function narouJsonp(params) {
  const cached = readApiCache(params);
  if (cached) {
    return cached;
  }

  const canUseDemo = !params.ncode && !params.word && !params.genre;
  if (isApiMarkedBlocked() && canUseDemo) {
    return loadDemoNovels();
  }

  const tasks = [];
  if (!isApiMarkedBlocked()) {
    tasks.push(narouJsonpOnce(params).then((data) => ({ source: "jsonp", data })));
  }
  tasks.push(narouFetchViaProxy(params).then((data) => ({ source: "proxy", data })));

  try {
    const winner = await Promise.any(tasks);
    markApiBlocked(false);
    writeApiCache(params, winner.data);
    return winner.data;
  } catch (error) {
    markApiBlocked(true);
    if (canUseDemo) {
      return loadDemoNovels();
    }
    throw new Error("なろう API 不可用");
  }
}

async function fetchViaBuilder(builder) {
  const proxyUrl = builder();
  const response = await fetchWithTimeout(proxyUrl, {
    cache: "no-store",
    headers: {
      "X-Requested-With": "XMLHttpRequest",
    },
  }, PROXY_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error(`代理 HTTP ${response.status}`);
  }
  let text = await response.text();
  // allorigins /get wraps the payload in JSON: { contents: "...", status: {...} }
  if (proxyUrl.includes("allorigins.win/get")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.contents === "string") {
        text = parsed.contents;
      }
    } catch (error) {
      // not JSON, keep raw text
    }
  }
  if (looksLikeBlockedOrErrorPage(text)) {
    throw new Error("代理返回了无效/拦截页面");
  }
  rememberProxyWinner(proxyUrl);
  return text;
}

async function fetchProxyHtml(url, { bypassCache = false } = {}) {
  if (!bypassCache) {
    const cached = readHtmlCache(url);
    if (cached) {
      return cached;
    }
    const inflight = htmlFetchInflight.get(url);
    if (inflight) {
      return inflight;
    }
  }

  const task = (async () => {
    const errors = [];
    // Public proxies fail intermittently; run up to 2 full passes over the pool.
    for (let round = 0; round < 2; round += 1) {
      const builders = reorderProxyBuilders(buildProxyCandidates(url));

      const firstBatch = builders.slice(0, 3);
      if (firstBatch.length) {
        try {
          const html = await Promise.any(firstBatch.map((builder) => fetchViaBuilder(builder)));
          writeHtmlCache(url, html);
          return html;
        } catch (error) {
          errors.push(`第${round + 1}轮首批代理失败`);
        }
      }

      for (const builder of builders.slice(3)) {
        try {
          const html = await fetchViaBuilder(builder);
          writeHtmlCache(url, html);
          return html;
        } catch (error) {
          errors.push(String(error?.message || error));
        }
      }
    }

    // Last-resort: Jina Reader (markdown). Useful when pure HTML proxies fail.
    try {
      const jinaResponse = await fetchWithTimeout(`https://r.jina.ai/${url}`, {
        cache: "no-store",
        headers: { Accept: "text/plain" },
      }, PROXY_TIMEOUT_MS + 2000);
      if (jinaResponse.ok) {
        const markdown = await jinaResponse.text();
        if (markdown && markdown.length > 80 && !markdown.includes("AuthenticationRequiredError")) {
          const html = wrapMarkdownAsHtml(markdown);
          writeHtmlCache(url, html);
          return html;
        }
      }
    } catch (error) {
      errors.push(`jina: ${error?.message || error}`);
    }

    throw new Error(`所有代理均失败：${errors.slice(0, 3).join(" | ")}`);
  })();

  if (!bypassCache) {
    htmlFetchInflight.set(url, task);
  }
  try {
    return await task;
  } finally {
    htmlFetchInflight.delete(url);
  }
}

function wrapMarkdownAsHtml(markdown) {
  // Convert jina markdown dump into a minimal DOM the existing parsers can read.
  const lines = String(markdown).split(/\r?\n/);
  let title = "";
  const bodyLines = [];
  for (const line of lines) {
    if (!title) {
      const m = line.match(/^Title:\s*(.+)$/i) || line.match(/^#\s+(.+)$/);
      if (m) {
        title = m[1].trim();
        continue;
      }
    }
    if (/^(URL Source:|Published Time:|Markdown Content:|Warning:)/i.test(line)) {
      continue;
    }
    bodyLines.push(line);
  }

  const paragraphs = bodyLines
    .join("\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("\n");

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body>
  <h1 class="p-novel__title">${escapeHtml(title || "章节")}</h1>
  <div class="p-novel__body"><div class="p-novel__text">${paragraphs}</div></div>
</body></html>`;
}

function parseHtml(html) {
  return new DOMParser().parseFromString(html, "text/html");
}

function getChildElements(node) {
  return Array.from(node.childNodes).filter((child) => child.nodeType === Node.ELEMENT_NODE);
}

function extractChapterNumber(href, fallbackValue) {
  const parts = String(href || "")
    .split("/")
    .filter(Boolean);
  // Prefer trailing numeric segment: /ncode/12/ or ncode/12
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const parsed = Number.parseInt(parts[i], 10);
    if (Number.isInteger(parsed) && String(parsed) === parts[i]) {
      return parsed;
    }
  }
  return fallbackValue;
}

function normalizeNcode(value) {
  return String(value || "").trim().toLowerCase();
}

function loadReadingProgressMap() {
  try {
    const raw = localStorage.getItem(READING_PROGRESS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    return {};
  }
}

function resolveItemKey(refOrKey) {
  if (typeof refOrKey === "object" && refOrKey) {
    return makeItemKey(refOrKey.source || "narou", refOrKey.id || refOrKey.ncode);
  }
  const raw = String(refOrKey || "").trim();
  if (!raw) {
    return "";
  }
  if (raw.includes(":")) {
    return makeItemKey(parseItemKey(raw).source, parseItemKey(raw).id);
  }
  // Legacy bookshelf / progress keys were bare ncode values.
  return makeItemKey("narou", raw);
}

function getReadingProgress(refOrKey) {
  const key = resolveItemKey(refOrKey);
  if (!key) {
    return null;
  }
  const map = loadReadingProgressMap();
  const progress = map[key] || map[parseItemKey(key).id];
  if (!progress || typeof progress !== "object") {
    return null;
  }
  return progress;
}

function setReadingProgress(refOrKey, progress) {
  const key = resolveItemKey(refOrKey);
  if (!key || !progress || typeof progress !== "object") {
    return;
  }
  const map = loadReadingProgressMap();
  const legacyId = parseItemKey(key).id;
  const prev = map[key] || map[legacyId] || {};
  const chapterValue = progress.chapter != null ? progress.chapter : prev.chapter;
  map[key] = {
    ...prev,
    ...progress,
    source: parseItemKey(key).source,
    id: legacyId,
    ncode: legacyId,
    chapter: chapterValue,
    scrollRatio: Number.isFinite(Number(progress.scrollRatio))
      ? Math.min(1, Math.max(0, Number(progress.scrollRatio)))
      : Number(prev.scrollRatio) || 0,
    updatedAt: new Date().toISOString(),
  };
  if (map[legacyId] && key !== legacyId) {
    delete map[legacyId];
  }
  localStorage.setItem(READING_PROGRESS_KEY, JSON.stringify(map));
  // Only refresh shelf metadata when the book is already shelved — never auto-add.
  if (isOnShelf(key)) {
    touchShelfFromProgress(key, {
      title: progress.title || map[key].title,
      writer: progress.writer,
      genre_icon: progress.genre_icon,
      source: parseItemKey(key).source,
    });
  }
}

function getResumeChapter(refOrKey, chapters, defaultChapter = 1) {
  const progress = getReadingProgress(refOrKey);
  const savedRaw = progress?.chapter;
  if (!Array.isArray(chapters) || chapters.length === 0) {
    return savedRaw != null && savedRaw !== "" ? savedRaw : defaultChapter;
  }
  const chapterSet = new Set(chapters.map((item) => String(item?.num)));
  if (savedRaw != null && chapterSet.has(String(savedRaw))) {
    return savedRaw;
  }
  return chapters[0]?.num != null ? chapters[0].num : defaultChapter;
}

function sanitizeNovelFragment(html) {
  if (!html) {
    return "";
  }
  const doc = parseHtml(`<div id="__sanitize_root">${html}</div>`);
  const root = doc.getElementById("__sanitize_root");
  if (!root) {
    return "";
  }
  root.querySelectorAll("script,iframe,object,embed,link,style,form").forEach((node) => node.remove());
  root.querySelectorAll("*").forEach((element) => {
    Array.from(element.attributes).forEach((attr) => {
      const name = attr.name.toLowerCase();
      const value = attr.value || "";
      if (name.startsWith("on") || (name === "href" && /^\s*javascript:/i.test(value))) {
        element.removeAttribute(attr.name);
      }
    });
  });
  return root.innerHTML;
}

function parseContentBlock(container) {
  if (!container) {
    return "";
  }

  // Prefer direct paragraph children / descendants, skipping nested note blocks when requested.
  const paragraphs = Array.from(container.querySelectorAll("p"));
  if (paragraphs.length === 0) {
    const text = container.textContent.trim();
    return text ? `<p>${escapeHtml(text)}</p>` : "";
  }

  return paragraphs
    .map((paragraph) => {
      const html = sanitizeNovelFragment(paragraph.innerHTML.trim());
      return html ? `<p>${html}</p>` : '<p class="blank-line">&nbsp;</p>';
    })
    .join("\n");
}

function parseMainContent(doc) {
  // New markup puts preface/body/afterword inside .p-novel__body
  const body = doc.querySelector("div#novel_honbun, div.p-novel__body");
  if (!body) {
    return "";
  }

  // If separate text blocks exist, take the main one (not preface/afterword).
  const textBlocks = Array.from(body.querySelectorAll(":scope > .p-novel__text, :scope .p-novel__text"));
  if (textBlocks.length > 0) {
    const mainBlocks = textBlocks.filter((block) => {
      const cls = block.className || "";
      return !cls.includes("preface") && !cls.includes("afterword");
    });
    if (mainBlocks.length > 0) {
      return mainBlocks.map((block) => parseContentBlock(block)).filter(Boolean).join("\n");
    }
  }

  // Fallback: strip known note blocks then parse remaining paragraphs.
  const clone = body.cloneNode(true);
  clone.querySelectorAll(".p-novel__text--preface, .p-novel__text--afterword, #novel_p, #novel_a").forEach((node) => node.remove());
  return parseContentBlock(clone);
}

function parseForeword(doc) {
  const modern = doc.querySelector(".p-novel__text--preface, div.p-novel__text--preface");
  if (modern) {
    return parseContentBlock(modern);
  }
  return parseContentBlock(doc.querySelector("div#novel_p"));
}

function parseAfterword(doc) {
  const modern = doc.querySelector(".p-novel__text--afterword, div.p-novel__text--afterword");
  if (modern) {
    return parseContentBlock(modern);
  }
  return parseContentBlock(doc.querySelector("div#novel_a"));
}

function parseChapterTitle(doc, fallbackChapter) {
  const titleElement = doc.querySelector(
    "h1.p-novel__title, .p-novel__title, p.novel_subtitle, h1.novel_subtitle"
  );
  return titleElement?.textContent.trim() || `第${fallbackChapter}话`;
}

function parseNovelTitleFromChapter(doc, ncode) {
  const novelTitleElement =
    doc.querySelector("a.c-announce__text, a.p-novel__series-title, a.novel_title, p.novel_title") ||
    doc.querySelector(`a[href='/${ncode}/'], a[href='/${ncode}']`);
  return novelTitleElement?.textContent.trim() || ncode;
}

function parseChapterNavigation(doc, currentChapter) {
  let prevChapter = null;
  let nextChapter = null;
  const selectors = [
    "div.novel_bn",
    "div.p-novel__navigation",
    "nav.p-novel__navi",
    "div.c-pager",
    "div.p-novel__navi",
  ];
  const roots = [];
  selectors.forEach((selector) => {
    doc.querySelectorAll(selector).forEach((node) => roots.push(node));
  });
  // Fallback: scan all links if nav containers missing
  const links = roots.length > 0
    ? roots.flatMap((root) => Array.from(root.querySelectorAll("a")))
    : Array.from(doc.querySelectorAll("a"));

  links.forEach((link) => {
    const href = link.getAttribute("href") || "";
    const text = (link.textContent || "").trim();
    const number = extractChapterNumber(href, NaN);
    if (!Number.isInteger(number)) {
      return;
    }
    if (number < currentChapter) {
      prevChapter = number;
    } else if (number > currentChapter) {
      if (nextChapter === null || number < nextChapter) {
        nextChapter = number;
      }
    }
    // Text-based fallback for relative labels
    if (/前/.test(text) && Number.isInteger(number)) {
      prevChapter = number;
    }
    if (/次/.test(text) && Number.isInteger(number)) {
      nextChapter = number;
    }
  });

  return { prevChapter, nextChapter };
}

function getTocPageCount(doc) {
  const last = doc.querySelector("a.c-pager__item--last, a.novelview_pager-last");
  if (!last) {
    return 1;
  }
  const href = last.getAttribute("href") || "";
  const match = href.match(/[?&]p=(\d+)/);
  return match ? parsePositiveInt(match[1], 1) : 1;
}

function parseChapterListFromDoc(doc) {
  const chapters = [];
  const arcs = [];
  let currentArc = null;

  // ---- New markup: div.p-eplist ----
  const eplist = doc.querySelector("div.p-eplist");
  if (eplist) {
    eplist.querySelectorAll(".p-eplist__chapter-title, a").forEach((element) => {
      if (element.classList?.contains("p-eplist__chapter-title")) {
        currentArc = { title: element.textContent.trim(), chapters: [] };
        arcs.push(currentArc);
        return;
      }
      if (element.tagName !== "A") {
        return;
      }
      const href = element.getAttribute("href") || "";
      const num = extractChapterNumber(href, chapters.length + 1);
      if (!Number.isInteger(num)) {
        return;
      }
      // Skip non-episode links (info, bookmark, etc.)
      if (!/\/n?\d+[a-z]*\/\d+\/?/i.test(href) && !/\/\d+\/?$/.test(href)) {
        // still allow bare /ncode/1/
        if (!href.split("/").filter(Boolean).some((part) => /^\d+$/.test(part))) {
          return;
        }
      }

      let date = "";
      const row = element.closest(".p-eplist__sublist, li, div");
      if (row) {
        const dateNode = row.querySelector(".p-eplist__update, .long_update, time, .p-eplist__date");
        if (dateNode && dateNode !== element) {
          date = dateNode.textContent.trim();
        }
      }

      const entry = {
        num,
        title: element.textContent.trim(),
        date,
      };
      // de-dupe by chapter number
      if (chapters.some((item) => item.num === entry.num)) {
        return;
      }
      chapters.push(entry);
      if (currentArc) {
        currentArc.chapters.push(entry);
      }
    });
    return { chapters, arcs };
  }

  // ---- Legacy markup: div.index_box ----
  const indexBox = doc.querySelector("div.index_box");
  if (!indexBox) {
    return { chapters, arcs };
  }

  getChildElements(indexBox).forEach((element) => {
    if (element.classList.contains("chapter_title")) {
      currentArc = { title: element.textContent.trim(), chapters: [] };
      arcs.push(currentArc);
      return;
    }

    if (element.tagName !== "DL") {
      return;
    }

    const dd = element.querySelector("dd.subtitle");
    const dt = element.querySelector("dt");
    const link = dd?.querySelector("a");
    if (!link) {
      return;
    }

    const entry = {
      num: extractChapterNumber(link.getAttribute("href"), chapters.length + 1),
      title: link.textContent.trim(),
      date: dt?.textContent.trim() || "",
    };
    chapters.push(entry);
    if (currentArc) {
      currentArc.chapters.push(entry);
    }
  });

  return { chapters, arcs };
}

function mergeChapterPartials(merged, partial) {
  partial.chapters.forEach((entry) => {
    if (!merged.chapters.some((item) => item.num === entry.num)) {
      merged.chapters.push(entry);
    }
  });
  partial.arcs.forEach((arc) => {
    if (!arc.chapters.length) {
      return;
    }
    const existing = merged.arcs.find((item) => item.title === arc.title);
    if (existing) {
      arc.chapters.forEach((entry) => {
        if (!existing.chapters.some((item) => item.num === entry.num)) {
          existing.chapters.push(entry);
        }
      });
    } else {
      merged.arcs.push(arc);
    }
  });
}

async function fetchAllChapters(ncode) {
  const ref = { source: "narou", id: normalizeNcode(ncode) };
  const firstHtml = await fetchProxyHtml(getOriginIndexUrl(ref, 1));
  const firstDoc = parseHtml(firstHtml);
  const pageCount = getTocPageCount(firstDoc);
  const merged = parseChapterListFromDoc(firstDoc);

  if (pageCount > 1) {
    // Parallel TOC pages (cap concurrency via chunking) for faster long series.
    const pages = Array.from({ length: pageCount - 1 }, (_, index) => index + 2);
    const chunkSize = 3;
    for (let offset = 0; offset < pages.length; offset += chunkSize) {
      const chunk = pages.slice(offset, offset + chunkSize);
      const results = await Promise.all(
        chunk.map(async (page) => {
          try {
            const html = await fetchProxyHtml(getOriginIndexUrl(ref, page));
            return parseChapterListFromDoc(parseHtml(html));
          } catch (error) {
            console.warn(`目录第 ${page} 页加载失败`, error);
            return null;
          }
        })
      );
      let failed = false;
      results.forEach((partial) => {
        if (!partial) {
          failed = true;
          return;
        }
        mergeChapterPartials(merged, partial);
      });
      if (failed) {
        break;
      }
    }
  }

  merged.chapters.sort((a, b) => a.num - b.num);
  return merged;
}


/* ---------- Bookshelf (local memory) ---------- */
function loadBookshelfMap() {
  try {
    const raw = localStorage.getItem(BOOKSHELF_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    return {};
  }
}

function saveBookshelfMap(map) {
  localStorage.setItem(BOOKSHELF_KEY, JSON.stringify(map));
}

function listBookshelf() {
  const map = loadBookshelfMap();
  const migrated = {};
  Object.entries(map).forEach(([rawKey, value]) => {
    const ref = value?.source ? { source: value.source, id: value.id || value.ncode } : parseItemKey(rawKey);
    const key = makeItemKey(ref.source, ref.id || value?.ncode || rawKey);
    if (!key) {
      return;
    }
    migrated[key] = {
      ...value,
      source: ref.source,
      id: normalizeNovelId(ref.source, ref.id || value?.ncode || rawKey),
      ncode: normalizeNovelId(ref.source, ref.id || value?.ncode || rawKey),
      key,
    };
  });
  if (JSON.stringify(Object.keys(map).sort()) !== JSON.stringify(Object.keys(migrated).sort())) {
    saveBookshelfMap(migrated);
  }
  return Object.values(migrated).sort((a, b) => {
    const ta = Date.parse(b.updatedAt || b.addedAt || 0) || 0;
    const tb = Date.parse(a.updatedAt || a.addedAt || 0) || 0;
    return ta - tb;
  });
}

function isOnShelf(refOrKey) {
  const key = resolveItemKey(refOrKey);
  if (!key) {
    return false;
  }
  const map = loadBookshelfMap();
  const legacyId = parseItemKey(key).id;
  return Boolean(map[key] || map[legacyId]);
}

function addToShelf(novel) {
  const source = normalizeSourceId(novel?.source || "narou");
  const id = normalizeNovelId(source, novel?.id || novel?.ncode);
  const key = makeItemKey(source, id);
  if (!key) {
    return null;
  }
  const map = loadBookshelfMap();
  const prev = map[key] || map[id] || {};
  const now = new Date().toISOString();
  map[key] = {
    key,
    source,
    id,
    ncode: id,
    title: novel.title || prev.title || id,
    writer: novel.writer || prev.writer || "",
    genre: novel.genre ?? prev.genre ?? "",
    genre_icon: novel.genre_icon || prev.genre_icon || "📖",
    story: novel.story || prev.story || "",
    addedAt: prev.addedAt || now,
    updatedAt: now,
  };
  if (map[id] && key !== id) {
    delete map[id];
  }
  saveBookshelfMap(map);
  return map[key];
}

function removeFromShelf(refOrKey) {
  const key = resolveItemKey(refOrKey);
  if (!key) {
    return;
  }
  const map = loadBookshelfMap();
  const legacyId = parseItemKey(key).id;
  delete map[key];
  delete map[legacyId];
  saveBookshelfMap(map);
}

function touchShelfFromProgress(refOrKey, extra = {}) {
  const key = resolveItemKey(refOrKey);
  if (!key) {
    return;
  }
  const ref = parseItemKey(key);
  const map = loadBookshelfMap();
  const prev = map[key] || map[ref.id];
  // Never create a new shelf entry from progress alone.
  if (!prev) {
    return;
  }
  const now = new Date().toISOString();
  map[key] = {
    key,
    source: extra.source || ref.source,
    id: ref.id,
    ncode: ref.id,
    title: extra.title || prev?.title || ref.id,
    writer: extra.writer || prev?.writer || "",
    genre: extra.genre ?? prev?.genre ?? "",
    genre_icon: extra.genre_icon || prev?.genre_icon || "📖",
    story: extra.story || prev?.story || "",
    addedAt: prev?.addedAt || now,
    updatedAt: now,
  };
  if (map[ref.id] && key !== ref.id) {
    delete map[ref.id];
  }
  saveBookshelfMap(map);
}

function setErrorText(elementId, message) {
  const element = document.getElementById(elementId);
  if (element) {
    element.textContent = message;
  }
}
