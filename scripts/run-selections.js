// scripts/run-selections.js
// Love To Bet (lovetobetracing.com) — Class 2–4 Handicap System (V13 — Final Master Edition)

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { chromium } from "playwright";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const RP_COOKIE = process.env.RP_COOKIE || "";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID;
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID;
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID;
const LOCAL_HTML_FILE = process.env.LOCAL_HTML_FILE || "";
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";

const FETCH_CONCURRENCY = 2;
const FETCH_STAGGER_MS = 900;
const MAX_RETRIES = 3;
const RP_BASE = ["https://www.racingpost.com", "racecards"].join("/");
const UK_COURSES = new Set([
  "aintree", "ascot", "ayr", "bangor-on-dee", "bangor on dee", "bath", "beverley",
  "brighton", "carlisle", "cartmel", "catterick", "chelmsford", "chelmsford city",
  "cheltenham", "chepstow", "chester", "doncaster", "epsom", "epsom downs",
  "exeter", "fakenham", "ffos las", "fontwell", "fontwell park", "goodwood",
  "hamilton", "hamilton park", "haydock", "haydock park", "hereford", "hexham",
  "huntingdon", "kelso", "kempton", "kempton park", "leicester", "lingfield",
  "lingfield park", "ludlow", "market rasen", "musselburgh", "newbury",
  "newcastle", "newmarket", "newton abbot", "nottingham", "perth", "plumpton",
  "pontefract", "redcar", "ripon", "salisbury", "sandown", "sandown park",
  "sedgefield", "southwell", "stratford", "stratford-on-avon", "taunton",
  "thirsk", "uttoxeter", "warwick", "wetherby", "wincanton", "windsor",
  "wolverhampton", "worcester", "yarmouth", "great yarmouth", "york"
]);

const AW_COURSES = new Set([
  "chelmsford", "chelmsford city", "kempton", "kempton park",
  "lingfield", "lingfield park", "newcastle", "southwell", "wolverhampton"
]);

function getTargetDateISO() {
  if (process.env.TARGET_DATE) return process.env.TARGET_DATE.trim();
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  const d = parts.find((p) => p.type === "day").value;
  return `${y}-${m}-${d}`;
}

function getUKMonth(dateISO) {
  return parseInt(dateISO.split("-")[1], 10);
}

function isSaturdayUK(dateISO) {
  const dt = new Date(`${dateISO}T12:00:00Z`);
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short"
  }).format(dt);
  return weekday.toLowerCase().startsWith("sat");
}

function normalizeCourse(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/-/g, " ")
    .replace(/\(a\.?w\.?\)/gi, "")
    .replace(/\baw\b/gi, "")
    .replace(/\(uk\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let _browser = null;
let _context = null;

function parseCookieHeader(rawCookie) {
  if (!rawCookie || typeof rawCookie !== "string") return [];
  return rawCookie
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) return null;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (!name) return null;
      return {
        name,
        value,
        domain: ".racingpost.com",
        path: "/",
        httpOnly: false,
        secure: true,
        sameSite: "Lax"
      };
    })
    .filter(Boolean);
}

async function getPlaywrightContext() {
  if (_context) return _context;

  _browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled"
    ]
  });

  _context = await _browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1440, height: 900 },
    locale: "en-GB",
    timezoneId: "Europe/London"
  });

  const cookies = parseCookieHeader(RP_COOKIE);
  if (cookies.length > 0) {
    await _context.addCookies(cookies);
    console.log(`[Playwright] Injected ${cookies.length} Racing Post session cookies.`);
  } else {
    console.warn("[Playwright] WARNING: RP_COOKIE is empty — Postdata & Adjusted ratings may be hidden.");
  }

  await _context.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (["image", "media", "font"].includes(type)) {
      return route.abort();
    }
    return route.continue();
  });

  return _context;
}
async function fetchViaScraperAPI(targetUrl) {
  const context = await getPlaywrightContext();
  let lastErr = null;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const page = await context.newPage();
    try {
      await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });

      const acceptBtn = page.locator("#onetrust-accept-btn-handler");
      if (await acceptBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await acceptBtn.click().catch(() => {});
      }
            // Expand all collapsed meeting drawers on the racecards index page
      const expandAllBtn = page.locator('button:has-text("Expand All"), [data-test-selector="RC-expandAll"]');
      if (await expandAllBtn.first().isVisible({ timeout: 1500 }).catch(() => false)) {
        await expandAllBtn.first().click().catch(() => {});
        await page.waitForTimeout(1000);
      }
      // Wait for racecard runner rows or meeting cards to hydrate in Next.js
      await page
        .waitForSelector('[data-test-selector*="RC-"], [class*="RC-runnerRow"], [class*="rp-racecard"]', {
          timeout: 12000
        })
        .catch(() => {});

      const html = await page.content();
      if (!html || html.length < 5000) {
        throw new Error(`Short HTML (${html ? html.length : 0} bytes) on ${targetUrl}`);
      }

      return html;
    } catch (err) {
      lastErr = err;
      console.warn(`[Playwright] Attempt ${attempt} failed for ${targetUrl}: ${err.message}`);
      if (attempt < MAX_RETRIES) await new Promise((res) => setTimeout(res, 2000 * attempt));
    } finally {
      await page.close().catch(() => {});
    }
  }

  throw lastErr || new Error(`Failed fetching ${targetUrl}`);
}

async function closePlaywright() {
  if (_context) {
    await _context.close().catch(() => {});
    _context = null;
  }
  if (_browser) {
    await _browser.close().catch(() => {});
    _browser = null;
  }
}

async function mapWithStaggeredConcurrency(items, concurrency, staggerMs, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker(workerId) {
    if (workerId > 0) await sleep(workerId * staggerMs);
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
      if (idx < items.length) await sleep(staggerMs);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, (_, i) => worker(i));
  await Promise.all(workers);
  return results;
}
function discoverUkMeetingAllRacesUrls(indexHtml, dateISO) {
  const meetingUrls = new Set();
  const fallbackRaceUrls = new Set();

  // 1. Match full racecard links with or without trailing race ID / all-races
  const fullRegex = /\/racecards\/(\d+)\/([a-z0-9-]+)\/(\d{4}-\d{2}-\d{2})(?:\/(\d+|all-races))?/gi;
  let m;
  while ((m = fullRegex.exec(indexHtml)) !== null) {
    if (m[3] !== dateISO) continue;
    const courseId = m[1];
    const courseSlug = m[2];
    if (!UK_COURSES.has(normalizeCourse(courseSlug)) && !UK_COURSES.has(normalizeCourse(courseSlug.replace(/-/g, " ")))) continue;

    meetingUrls.add(`${RP_BASE}/${courseId}/${courseSlug}/${dateISO}/all-races`);
    if (m[4] && m[4] !== "all-races") {
      fallbackRaceUrls.add(`${RP_BASE}/${courseId}/${courseSlug}/${dateISO}/${m[4]}`);
    }
  }

  // 2. Fallback: catch collapsed meeting headers (/racecards/{courseId}/{courseSlug}) on today's index
  const courseOnlyRegex = /\/racecards\/(\d+)\/([a-z0-9-]+)(?:\/|["'?#])/gi;
  while ((m = courseOnlyRegex.exec(indexHtml)) !== null) {
    const courseId = m[1];
    const courseSlug = m[2];
    if (!UK_COURSES.has(normalizeCourse(courseSlug))) continue;
    meetingUrls.add(`${RP_BASE}/${courseId}/${courseSlug}/${dateISO}/all-races`);
  }

  return {
    meetingUrls: Array.from(meetingUrls),
    fallbackRaceUrls: Array.from(fallbackRaceUrls)
  };
}

function decodeEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function htmlToLines(html) {
  const cleaned = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/th|\/h[1-6]|\/section|\/article|\/header)[^>]*>/gi, "\n")
    .replace(/<(?:i|em)\b[^>]*>/gi, "[[I]]").replace(/<\/(?:i|em)>/gi, "[[/I]]").replace(/<[^>]+>/g, " ");
  return decodeEntities(cleaned)
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function parseDistanceToFurlongs(distText) {
  if (!distText) return null;
  const s = String(distText).toLowerCase().replace(/\s+/g, "");
  let miles = 0;
  let furlongs = 0;
  let yards = 0;
  const mMatch = s.match(/(\d+)m/);
  if (mMatch) miles = parseInt(mMatch[1], 10);
  const fMatch = s.match(/(\d+(?:½|\.5)?)f/);
  if (fMatch) furlongs = parseFloat(fMatch[1].replace("½", ".5"));
  else if (s.includes("½") && mMatch) furlongs = 0.5;
  const yMatch = s.match(/(\d+)y/);
  if (yMatch) yards = parseInt(yMatch[1], 10);
  if (miles === 0 && furlongs === 0 && yards === 0) return null;
  return Math.round((miles * 8 + furlongs + yards / 220) * 100) / 100;
}

function fractionalToDecimal(oddsStr) {
  if (!oddsStr) return null;
  const clean = String(oddsStr).trim().toUpperCase().replace(/F$|J$|C$/, "");
  if (clean === "EVS" || clean === "EVENS") return 2.0;
  const m = clean.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  const den = parseFloat(m[2]);
  if (!den) return null;
  return Math.round((num / den + 1) * 100) / 100;
}

function splitMeetingHtmlIntoRaceChunks(html, sourceUrl) {
  const topText = decodeEntities(String(html || "").slice(0, 20000).replace(/<[^>]+>/g, " "));
  let detectedCourse = "";
  for (const c of UK_COURSES) {
    const escaped = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(topText)) {
      detectedCourse = c.replace(/\b\w/g, (ch) => ch.toUpperCase());
      break;
    }
  }

  // Match every race-time header element (e.g. >12:15<, >12:45<, >13:18<, >13:50<, >14:20<, >14:55<, >15:25<)
  const timeTagRegex = /<(?:h[1-4]|span|div|a)[^>]*>\s*(1[1-9]:[0-5]\d)\s*<\/(?:h[1-4]|span|div|a)>/gi;
  const rawMatches = [];
  let m;
  while ((m = timeTagRegex.exec(html)) !== null) {
    const timeStr = m[1];
    // Filter out top-bar "next race" ticker by requiring a race distance/class or runners within 4000 chars
    const lookahead = html.slice(m.index, m.index + 4000);
    if (/\b(?:Class\s*[1-7]|runners|Hurdle|Chase|Handicap|Maiden|Novice|Stakes|Bumper)\b/i.test(lookahead)) {
      if (rawMatches.length === 0 || m.index - rawMatches[rawMatches.length - 1].index > 3000) {
        rawMatches.push({ index: m.index, time: timeStr });
      }
    }
  }

  const prefix = detectedCourse ? `<!-- COURSE:${detectedCourse} -->\n` : "";
  if (rawMatches.length <= 1) return [{ html: prefix + html, url: sourceUrl }];

  const chunks = [];
  for (let i = 0; i < rawMatches.length; i++) {
    const start = Math.max(0, rawMatches[i].index - 250);
    const end = i + 1 < rawMatches.length ? rawMatches[i + 1].index - 250 : html.length;
    chunks.push({ html: prefix + html.slice(start, end), url: sourceUrl });
  }
  return chunks;
}

function parseBettingForecastFromText(text) {
  const map = new Map();
  const bfMatch = text.match(/Betting Forecast\s*:?\s*([\s\S]{10,800}?)(?:Verdict|Spotlight|Postdata|Key Stats|18\+|$)/i);
  if (!bfMatch) return map;
  const seg = bfMatch[1];
  const rx = /\b(Evs|Evens|\d+\/\d+)\s+([A-Za-z0-9'’.\-\s]{2,36}?)(?=,|\s+\d+\/\d+|\s+Evs|\s+Evens|$)/gi;
  let m;
  while ((m = rx.exec(seg)) !== null) {
    const frac = m[1];
    const dec = fractionalToDecimal(frac);
    const name = m[2].trim().toLowerCase();
    if (name && dec) map.set(name, { fractional: frac, decimal: dec });
  }
  return map;
}
function parseRunnerBlock(blockLines, forecastMap) {
  const joined = blockLines.join(" | ");
  const headJoined = blockLines.slice(0, 12).join(" | ");
  const isNonRunner = /(?:^|\|\s*)NR(?:\s*\(\d+\))?(?:\s*\||$)|\bNON[- ]RUNNER\b/i.test(headJoined);


  let orVal = 0;
  let tsVal = 0;
  let rprVal = 0;

  const orInline = joined.match(/\bOR\s*:?\s*(\d{2,3})\b/i) || joined.match(/\b(\d{2,3})\s*OR\b/i);
  const tsInline = joined.match(/\bTS\s*:?\s*(\d{2,3})\b/i) || joined.match(/\b(\d{2,3})\s*TS\b/i);
  const rprInline = joined.match(/\bRPR\s*:?\s*(\d{2,3})\b/i) || joined.match(/\b(\d{2,3})\s*RPR\b/i);

  if (orInline) orVal = parseInt(orInline[1], 10);
  if (tsInline) tsVal = parseInt(tsInline[1], 10);
  if (rprInline) rprVal = parseInt(rprInline[1], 10);

  const adjTsMatch = joined.match(/\bAdj(?:usted)?\s*TS\s*:?\s*(\d{2,3})\b/i);
  const adjRprMatch = joined.match(/\bAdj(?:usted)?\s*RPR\s*:?\s*(\d{2,3})\b/i);
  const adjTS = adjTsMatch ? parseInt(adjTsMatch[1], 10) : tsVal;
  const adjRPR = adjRprMatch ? parseInt(adjRprMatch[1], 10) : rprVal;

  let horseName = "";
  let saddleNo = null;
  let draw = null;
  let form = "";

    for (const rawLine of blockLines) { const line = rawLine.replace(/\[\[\/?I\]\]/g, "");
    if (!saddleNo && /^\d{1,2}$/.test(line)) {
      saddleNo = parseInt(line, 10);
      continue;
    }
    if (!draw && /^\(\d{1,2}\)$/.test(line)) {
      draw = parseInt(line.replace(/[()]/g, ""), 10);
      continue;
    }
    // Form figures never contain "/" (which is odds like 11/2)
    if (!form && !line.includes("/") && /^[0-9PUFBDRO\-]{2,12}$/i.test(line) && !/^\d{1,2}$/.test(line)) {
            form = line;
      var hasItalicLto = /\[\[I\]\][^\[\]]+\[\[\/I\]\]\s*$/.test(rawLine);
      continue;
    }
      // Exclude colour+sex abbreviations & spaced form lines like "P 7 P - 5 5 D"
    if (/^(?:b|bb|br|bl|ch|gr|ro|wh|db)\s+[gcmfh]$/i.test(line)) continue;
    if (/^(?:[0-9PUFBDRO\-]\s+){2,}/i.test(line)) continue;
         if (
      !horseName &&
      line.length >= 3 &&
      line.length <= 36 &&
      /^[A-Za-z][A-Za-z0-9'’.\-\s()]+$/.test(line) &&
      !/^(OR|TS|RPR|MR|ODDS|SP|BF|J:|T:|CD|C|D|NR|AGE|WGT|ST\s*LB|HORSE|JOCKEY|TRAINER|POSTDATA|SPOTLIGHT|VERDICT|EXCLUDE|INCLUDE|QUOTE|MY\s*NOTES|FORM|VIDEO|REPLAY|STATS|ENTRIES|PEDIGREE|SALES|HIDE|SHOW|COMPARE|TIPS|BET|ODDS\s*COMPARISON|SORT\s*BY)\b/i.test(line) &&
      !/\b(handicap|hurdle|chase|stakes|maiden|novice|going|class|furlongs|runners|forecast|spotlight|my notes)\b/i.test(line)
    ) {
      horseName = line.replace(/\s*\([A-Z]{2,3}\)\s*$/, "").trim();
    }
   }
  
  if (!horseName) return null;

  let jockey = "";
  let jockeyClaim = 0;
    const jMatch = joined.match(/\bJ:\s*(?:\|\s*)?(?:(\d)\s*\|\s*)?([A-Za-z'’.\-\s]+?)(?:\s*\((\d)\))?(?:\s*\||\bT:|\bOR\b|\bTS\b|$)/i);
  if (jMatch) {
    jockey = (jMatch[2] || "").trim();
    if (jMatch[3]) jockeyClaim = parseInt(jMatch[3], 10);
  }

  let trainer = "";
  let trainerRTF = null;
  const tMatch = joined.match(/\bT:\s*(?:\d+\s+)?([A-Za-z'’.\-\s&]+?)(?:\s+(\d{1,3})%|\||\bJ:|\bOR\b|$)/i);
  if (tMatch) {
    trainer = tMatch[1].trim();
    if (tMatch[2]) trainerRTF = parseInt(tMatch[2], 10);
  }

  let age = null;
  let sex = "g";
  const ageSexMatch = joined.match(/\b(\d{1,2})yo\s*(?:[a-z]+\s+)?([gcmfh])\b/i) || joined.match(/\b(?:b|bb|br|bl|ch|gr|ro)\s+([gcmfh])\b/i);
  if (ageSexMatch && ageSexMatch[2]) {
    age = parseInt(ageSexMatch[1], 10);
    sex = ageSexMatch[2].toLowerCase();
  } else if (ageSexMatch && ageSexMatch[1] && /^[gcmfh]$/i.test(ageSexMatch[1])) {
    sex = ageSexMatch[1].toLowerCase();
  }
  if (!age) {
    const ageOnly = joined.match(/\b(\d{1,2})yo\b/i) || joined.match(/\|\s*(\d{1,2})\s*\|/);
    if (ageOnly) {
      const parsedAge = parseInt(ageOnly[1], 10);
      if (parsedAge >= 2 && parsedAge <= 16 && parsedAge !== saddleNo) age = parsedAge;
    }
  }

  let weightLbs = null;
  const wMatch = joined.match(/\b(\d{1,2})\s*(?:-|st)\s*(\d{1,2})\b/i);
  if (wMatch) {
    const st = parseInt(wMatch[1], 10);
    const lb = parseInt(wMatch[2], 10);
    if (st >= 7 && st <= 13 && lb >= 0 && lb <= 13) weightLbs = st * 14 + lb;
  }

  let daysSinceLastRun = null;
  const dslrMatch = joined.match(/\b(\d{1,4})\s*(?:days?|d)\b/i) || joined.match(/\([A-Z]{2,3}\)\s*\|\s*(\d{2,4})\b/) || joined.match(new RegExp(`${horseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\|\\s*(\\d{2,4})\\b`, "i"));
  if (dslrMatch) daysSinceLastRun = parseInt(dslrMatch[1], 10);

  const cd = /\bCD\b|\bC\s+D\b/.test(joined);
  const c = cd || /\bC\b/.test(joined);
  const d = cd || /\bD\b/.test(joined);

  let postdataTr = "?";
  const trCol = joined.match(/\bTr\s*:?\s*([✓✔X?])/i);
  if (trCol) postdataTr = trCol[1] === "X" ? "X" : trCol[1] === "?" ? "?" : "TICK";
  else if (trainerRTF !== null && trainerRTF >= 50) postdataTr = "TICK";

  let postdataFo = "?";
  const foCol = joined.match(/\bFo\s*:?\s*([✓✔X?])/i);
  if (foCol) postdataFo = foCol[1] === "X" ? "X" : foCol[1] === "?" ? "?" : "TICK";

  let runStyle = "Tracked Leaders";
  if (/\b(?:led|front[- ]runner|prominent|make all|made all)\b/i.test(joined)) runStyle = "Led";
  else if (/\b(?:tracked leaders?|handy|close up|chased leaders?)\b/i.test(joined)) runStyle = "Tracked Leaders";
  else if (/\b(?:mid[- ]division|midfield)\b/i.test(joined)) runStyle = "Mid-Division";
  else if (/\b(?:held up|rear|patiently|slowly into stride)\b/i.test(joined)) runStyle = "Held Up";

  const fc = forecastMap.get(horseName.toLowerCase()) || null;
  let oddsFrac = fc ? fc.fractional : null;
  let oddsDec = fc ? fc.decimal : null;
  const liveOddsMatch = joined.match(/\b(Evs|Evens|\d+\/\d+)\b/);
  if (!oddsDec && liveOddsMatch) {
    oddsFrac = liveOddsMatch[1];
    oddsDec = fractionalToDecimal(oddsFrac);
  }

  const ltoFigureMatch = form.match(/([0-9PUFBDRO\-])\s*$/i);
  const ltoFigure = ltoFigureMatch ? ltoFigureMatch[1].toUpperCase() : "";
  let ltoDistanceFurlongs = null;
const ltoRowMatch = joined.match(/\b\d{2}[A-Za-z]{3}\d{2}\b[\s\S]{0,60}?\b(\d+(?:½|\.5)?f|\d+m(?:\s*\d+(?:½|\.5)?f)?)\b/i);
if (ltoRowMatch) {
  const parsedLtoDist = parseDistanceToFurlongs(ltoRowMatch[1]);
  if (parsedLtoDist && parsedLtoDist >= 5 && parsedLtoDist <= 36) ltoDistanceFurlongs = parsedLtoDist;
}
  const ltoClassMatch = joined.match(/\bLTO\s*Class\s*:?\s*([1-7])\b/i);
  const ltoClass = ltoClassMatch ? parseInt(ltoClassMatch[1], 10) : null;
  const ltoOrMatch = joined.match(/\bLTO\s*OR\s*:?\s*(\d{2,3})\b/i);
  const ltoOR = ltoOrMatch ? parseInt(ltoOrMatch[1], 10) : null;
  const ltoClaimMatch = joined.match(/\bLTO\s*Claim\s*:?\s*(\d)\b/i);
  const ltoClaim = ltoClaimMatch ? parseInt(ltoClaimMatch[1], 10) : 0;
  const ltoTypeMatch = joined.match(/\bLTO\s*Type\s*:?\s*(Handicap|Maiden|Novice|Bumper|Seller|Claimer|Listed|Graded|Group)\b/i);
  const ltoRaceType = ltoTypeMatch ? ltoTypeMatch[1] : "Handicap";

  // Reject only when going stats explicitly confirm 0 wins and <2 places; otherwise allow
  const explicitZeroGoing = /\bGoing\s*0\s*wins?\s*0\s*places?\b/i.test(joined);
  const provenGoing = !explicitZeroGoing;
  const provenBreakForm = /\b(?:Won\s*fresh|Fresh\s*winner|Break\s*proven)\b/i.test(joined) || /-[12]/.test(form);
  const returningWinningJockey = /\b(?:Winning\s*jockey\s*returns|Jockey\s*won\s*on)\b/i.test(joined);

  return {
    name: horseName, isNonRunner, saddleNo, draw, form, ltoFigure, hasItalicLto: Boolean(hasItalicLto), ltoClass, ltoOR,
    ltoClaim, ltoRaceType, ltoDistanceFurlongs, age, sex, weightLbs, daysSinceLastRun, or: orVal,
    ts: tsVal, rpr: rprVal, adjTS, adjRPR, cd, c, d, jockey, jockeyClaim,
    trainer, trainerRTF, postdataTr, postdataFo, runStyle, provenGoing,
    provenBreakForm, returningWinningJockey, oddsFrac, oddsDec
  };
}

function parseSingleRaceChunk(html, url) {
  const lines = htmlToLines(html);
  const fullText = lines.join(" ");

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  const injectedCourse = html.match(/<!-- COURSE:([^>]+) -->/);
  const urlParts = new URL(url).pathname.split("/").filter(Boolean);
  const urlCourse = (urlParts[2] || "").replace(/-/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());

  let course = injectedCourse ? injectedCourse[1].trim() : urlCourse;
  for (const line of lines.slice(0, 30)) {
    const norm = normalizeCourse(line);
    if (UK_COURSES.has(norm)) {
      course = line;
      break;
    }
  }

  const headerScope = `${h1Text} | ${pageTitle} | ${lines.slice(0, 55).join(" | ")}`;

  let time = "";
  const tm = headerScope.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (tm) time = `${tm[1].padStart(2, "0")}:${tm[2]}`;
  let raceTitle = (h1Text || pageTitle.split("|")[0]).replace(/^[^>]*>\s*/, "").trim();
  for (const line of lines.slice(0, 40)) {
    const cleanLine = line.replace(/^[^>]*>\s*/, "").trim();
    if (
      cleanLine.length >= 12 &&
      cleanLine.length <= 150 &&
      !/goingstick|weather|watered/i.test(cleanLine) &&
      /\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|nursery|bumper|flat)\b/i.test(cleanLine)
    ) {
      raceTitle = cleanLine;
      break;
    }
  }

  let raceClass = null;
  const classScope = lines.slice(0, 160).join(" "); const classMatch = classScope.match(/\(\s*Class\s*([1-7])\s*\)/i) || classScope.match(/\bClass\s*([1-7])\b/i);
  if (classMatch) raceClass = parseInt(classMatch[1], 10);

  const isHandicap = /\bhandicap\b|\bhcap\b/i.test(headerScope);
  const isDivided = /\b(?:div|division)\s*(?:1|2|i|ii)\b/i.test(headerScope);
  const isMaresOnly = /\b(?:fillies'?|mares'?)\b/i.test(raceTitle) || /\bnursery\b/i.test(headerScope) || /\(\s*2yo\b/i.test(headerScope);
  const isNovice = /\bnovices'?\b/i.test(raceTitle);

  let distanceText = "";
  let distanceFurlongs = null;
  for (const line of lines.slice(0, 55)) {
    const dm = line.match(/\b(\d+m(?:\s*\d+(?:½|\.5)?f)?(?:\s*\d+y)?|\d+(?:½|\.5)?f(?:\s*\d+y)?)\b/i);
    if (dm) {
      const f = parseDistanceToFurlongs(dm[1]);
      if (f && f >= 5 && f <= 36) {
        distanceText = dm[1];
        distanceFurlongs = f;
        break;
      }
    }
  }

  let going = "Unknown";
  const goingMatch = headerScope.match(/Going\s*:?\s*([A-Za-z\s,\-()]+?)(?:\||GoingStick|Rail|Weather|Surface|Class|\(|$)/i);
  if (goingMatch && goingMatch[1].trim().length >= 3) {
    going = goingMatch[1].trim();
  }

  const isAW = AW_COURSES.has(normalizeCourse(course)) || /\b(?:aw|all-weather|polytrack|tapeta|fibresand)\b/i.test(headerScope);
  if (going === "Unknown" && isAW) going = "Standard";

  const isHurdle = /\bhurdle\b/i.test(raceTitle);
  const isChase = /\b(?:chase|steeplechase)\b/i.test(raceTitle);
  const code = isChase ? "Chase" : isHurdle ? "Hurdle" : isAW ? "AW" : "Flat";

  const forecastMap = parseBettingForecastFromText(fullText);

     const ratingAnchors = [];
  for (let i = 0; i < lines.length; i++) {
    const window5 = lines.slice(i, i + 5).join(" ");
    if (
      /\bOR\s*:?\s*(?:\d{2,3}|-)\b[\s\S]{0,60}\b(?:TS|RPR)\s*:?\s*(?:\d{2,3}|-)\b/i.test(window5) ||
      /\bRPR\s*:?\s*\d{2,3}\b[\s\S]{0,40}\bTS\s*:?\s*(?:\d{2,3}|-)\b/i.test(window5)
    ) {
      if (ratingAnchors.length === 0 || i - ratingAnchors[ratingAnchors.length - 1] > 4) {
        ratingAnchors.push(i);
      }
    }
  }

  const allRunners = [];
  const seenNames = new Set();

  for (let a = 0; a < ratingAnchors.length; a++) {
    const idx = ratingAnchors[a];
    const start = Math.max(0, idx - 11);
    const end = Math.min(lines.length, idx + 28);
    const runner = parseRunnerBlock(lines.slice(start, end), forecastMap);
    if (runner && !seenNames.has(runner.name.toLowerCase())) {
      seenNames.add(runner.name.toLowerCase());
      allRunners.push(runner);
    }
  }

  const declaredCountMatch = fullText.match(/\b(\d{1,2})\s+runners\b/i);
  const nonRunners = allRunners.filter((r) => r.isNonRunner);
  const activeRunners = allRunners.filter((r) => !r.isNonRunner);
  const declaredRunners = declaredCountMatch
    ? Math.max(parseInt(declaredCountMatch[1], 10), allRunners.length)
    : allRunners.length;

  return {
    url, course, time, title: raceTitle, raceClass, isHandicap, isDivided,
    isMaresOnly, isNovice, code, distanceText, distanceFurlongs, going,
    declaredRunners, nonRunnersCount: nonRunners.length, runners: activeRunners
  };
}
function evaluateV13Race(race, dateISO) {
  if (!UK_COURSES.has(normalizeCourse(race.course))) return null;
  if (!race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 2 || race.raceClass > 4) return null;

  console.log(`\n[V13 Audit] ${race.course} ${race.time} — ${race.title} (Class ${race.raceClass}, ${race.code}, ${race.distanceText}, Going: ${race.going}, Active: ${race.runners.length}/${race.declaredRunners})`);

  if (race.isDivided || race.isMaresOnly || race.isNovice) {
    console.log(`  -> Skipped race: divided=${race.isDivided}, mares=${race.isMaresOnly}, novice=${race.isNovice}`);
    return null;
  }

  const fieldSize = race.runners.length;
  if (fieldSize < 5) return null;

  const f = race.distanceFurlongs;
  const month = getUKMonth(dateISO);
  const is3mHurdlePocket = race.code === "Hurdle" && race.raceClass <= 3 && f !== null && f >= 24.0 && f <= 24.5;
  if (f !== null && f >= 12.0 && !is3mHurdlePocket && fieldSize > 10) return null;
  if (race.code === "AW" && f !== null && f <= 6.5 && fieldSize > 10) return null;

  // Chases: Class 2–3 ONLY, strictly 2m to 2m5f (15.5f to 21.2f)
  if (race.code === "Chase") {
    if (/veterans'?/i.test(race.title)) return null;
    if (race.raceClass > 3) {
      console.log(`  -> Skipped Class ${race.raceClass} Chase (Chases restricted to Class 2–3 only)`);
      return null;
    }
    if (f !== null && (f < 15.5 || f > 21.0)) {
      console.log(`  -> Skipped Chase distance: ${f}f (strictly 2m–2m5f / 15.5f–21.2f only)`);
      return null;
    }
  }

  // Hurdles: Class 2–4, strictly 2m to 2m5f (15.5f to 21.2f)
  if (race.code === "Hurdle" && f !== null && ((f < 15.5 || f > 21.0) && !(is3mHurdlePocket && fieldSize <= 12))) {
  console.log(`  -> Skipped Hurdle distance: ${f}f (strictly 2m–2m5f / 15.5f–21.2f only)`);
    return null;
  }

  if (f !== null) {
    if (race.code === "Flat" && (f < 7 || f > 16)) return null;
    if (race.code === "AW" && (f < 5 || f > 16)) return null;
  }

  const surviving = race.runners.filter((r) => {
    const reasons = [];
    if (r.sex === "f" || r.sex === "m") reasons.push(`sex=${r.sex}`);
    if (r.ltoRaceType && !/handicap/i.test(r.ltoRaceType)) reasons.push(`ltoType=${r.ltoRaceType}`);
    if (r.ltoClass !== null && r.ltoClass - race.raceClass >= 2) reasons.push(`classJump=${r.ltoClass}->${race.raceClass}`);
    if (r.hasItalicLto) reasons.push(`italicLto=${r.form}`);
    if (r.ltoFigure && /^[PUFBDRO0\-]$/.test(r.ltoFigure)) reasons.push(`ltoFig=${r.ltoFigure}`);
    if (/11/.test(r.form)) reasons.push(`hatTrick=${r.form}`);
    if (f !== null && r.ltoDistanceFurlongs !== null && (f - r.ltoDistanceFurlongs >= 2.0) && !r.d && !r.cd) {
  reasons.push(`unprovenStepUp=+${(f - r.ltoDistanceFurlongs).toFixed(1)}f(noD)`);
}

    if (r.or > 0 && r.ltoOR !== null && r.ltoOR > 0) {
      const netWeightShift = (r.or - r.ltoOR) + ((r.ltoClaim || 0) - (r.jockeyClaim || 0));
      r.netWeightShift = netWeightShift;
      const steppingUp1Class = r.ltoClass !== null && r.ltoClass - race.raceClass === 1;
      if (r.ltoFigure === "1" && (netWeightShift >= 8 || (steppingUp1Class && netWeightShift > 6))) {
        reasons.push(`weightHike=+${netWeightShift}lb`);
      }
    } else {
      r.netWeightShift = 0;
    }

    if (!r.provenGoing) reasons.push("unprovenGoing");
    if (r.daysSinceLastRun !== null) {
      const limit = race.code === "Flat" || race.code === "AW" ? 60 : 90;
      const breakOk = r.provenBreakForm && !(race.code === "AW" || race.code === "Flat");
if (r.daysSinceLastRun >= limit && !breakOk) reasons.push(`layoff=${r.daysSinceLastRun}d`);
    }

    if (r.age !== null) {
      if (race.code === "Flat" && r.age >= 7) reasons.push(`age=${r.age}`);
      if (race.code === "AW" && r.age >= 8) reasons.push(`age=${r.age}`);
      if (race.code === "Hurdle" && (r.age >= 9 || r.age < 5)) reasons.push(`age=${r.age}`);
      if (race.code === "Chase" && (r.age >= 10 || (r.age === 5 && month >= 2) || r.age < 6 || r.age > 8)) {
        reasons.push(`age=${r.age}`);
      }
    }

    if (r.postdataTr === "X" && !r.cd) reasons.push("postdataTr=X");

    // Odds gate moved after Top-2 TS & Top-3 RPR tier qualification
    
    const isProminent = r.runStyle === "Led" || r.runStyle === "Tracked Leaders";
    if (race.code === "Flat" && fieldSize >= 9 && !isProminent) reasons.push(`pace=${r.runStyle}`);
    if (race.code === "AW" && ((f !== null && f <= 7.5) || fieldSize >= 9) && !isProminent) reasons.push(`pace=${r.runStyle}`);
    if (race.code === "Hurdle" && fieldSize >= 12 && !isProminent) reasons.push(`pace=${r.runStyle}`);
    if (race.code === "Chase" && fieldSize >= 9 && !isProminent) reasons.push(`pace=${r.runStyle}`);

    if (reasons.length > 0) {
      console.log(`  [OUT] ${r.name} (OR:${r.or} TS:${r.adjTS} RPR:${r.adjRPR} CD:${r.cd} Odds:${r.oddsFrac || "-"}) -> ${reasons.join(", ")}`);
      return false;
    }
    console.log(`  [IN]  ${r.name} (OR:${r.or} TS:${r.adjTS} RPR:${r.adjRPR} CD:${r.cd} Odds:${r.oddsFrac || "-"})`);
    return true;
  });

  if (surviving.length === 0) return null;

  const tsValues = [...new Set(race.runners.map((r) => r.adjTS).filter((v) => v > 0))].sort((a, b) => b - a);
  const rprValues = [...new Set(race.runners.map((r) => r.adjRPR).filter((v) => v > 0))].sort((a, b) => b - a);
  if (tsValues.length === 0 || rprValues.length === 0) return null;

  const top2TsCut = tsValues[Math.min(1, tsValues.length - 1)];
  const allRprs = race.runners.map((r) => r.adjRPR).filter((v) => v > 0).sort((a, b) => b - a);
  const top3RprCut = allRprs[Math.min(2, allRprs.length - 1)];
  const top2TsCount = race.runners.filter((r) => r.adjTS >= top2TsCut).length;
  const top3RprCount = race.runners.filter((r) => r.adjRPR >= top3RprCut).length;

  if (top2TsCount > 4 || top3RprCount > 5) {
    console.log(`  -> Stop Rule triggered: top2TsCount=${top2TsCount}, top3RprCount=${top3RprCount}`);
    return null;
  }

  const soleLeaderCount = race.runners.filter((r) => r.runStyle === "Led").length;
  const graded = [];

  for (const r of surviving) {
    if (r.postdataFo === "X") continue;
    const tsTier = r.adjTS === tsValues[0] ? 1 : r.adjTS >= top2TsCut ? 2 : 99;
    const rprTier = r.adjRPR === rprValues[0] ? 1 : rprValues[1] && r.adjRPR === rprValues[1] ? 2 : r.adjRPR >= top3RprCut ? 3 : 99;
    const hitsTop2TS = tsTier <= 2;
    const hitsTop3RPR = rprTier <= 3;

     // Both GOLD and SILVER strictly require Top-2 Adj TS AND Top-3 Adj RPR
    if (!hitsTop2TS || !hitsTop3RPR) {
      console.log(`  [TIER] ${r.name}: TS_Tier=${tsTier} RPR_Tier=${rprTier} -> Excluded (must hit BOTH Top-2 TS and Top-3 RPR)`);
      continue;
    }
    
    if (!r.oddsDec || r.oddsDec < 3.25 || r.oddsDec > 26.0) {
      console.log(`  [ODDS] ${r.name}: TS_Tier=${tsTier} RPR_Tier=${rprTier} Odds=${r.oddsFrac || "-"} -> Excluded (outside 9/4–25/1 window)`);
      continue;
    }

       const triggers = [];
    const hasTriggerA = (r.runStyle === "Led" && soleLeaderCount === 1) || (r.runStyle === "Tracked Leaders" && soleLeaderCount === 2);
    if (hasTriggerA) triggers.push("Trigger A (Pace Edge)");
    const hasTriggerB = Boolean(r.cd || r.d || r.c);
    if (hasTriggerB) {
      triggers.push(r.cd || (r.c && r.d) ? "Trigger B (Proven CD / C+D)" : r.d ? "Trigger B (Distance Winner)" : "Trigger B (Course Winner)");
    }
    if (r.returningWinningJockey || r.jockeyClaim >= 3) triggers.push("Trigger C (Jockey/Claim)");
    if ((r.ltoClass !== null && r.ltoClass <= race.raceClass) || (r.ltoClass === null && r.or > 0)) {
      triggers.push(r.ltoClass !== null && r.ltoClass < race.raceClass ? "Trigger D (Class Drop)" : "Trigger D (Same Class / Handicapper)");
    }
          
    if (/staying on|ran on|strong finish/i.test(r.form)) triggers.push("Trigger E (Step-Up)");
    if (r.postdataTr === "TICK") triggers.push("Trigger F (Hot Stable)");

    let grade = null;
    if (hitsTop2TS && hitsTop3RPR && triggers.length >= 3 && (hasTriggerB || hasTriggerA)) grade = "GOLD";
    else if (hitsTop2TS && hitsTop3RPR && triggers.length >= 2) grade = "SILVER";

    console.log(`  [TIER] ${r.name}: TS_Tier=${tsTier} RPR_Tier=${rprTier} Triggers=${triggers.length} (${triggers.join(", ")}) -> Grade=${grade || "NONE"}`);
    if (!grade) continue;

    const staking = computeV13Staking(r, grade, race);
    if (!staking) continue;
    graded.push({ runner: r, grade, tsTier, rprTier, triggers, staking });
  }

  if (graded.length === 0) return null;

  graded.sort((a, b) => {
    if (a.grade !== b.grade) return a.grade === "GOLD" ? -1 : 1;
    const aClassAdv = a.runner.ltoClass !== null && a.runner.ltoClass <= race.raceClass ? 0 : 1;
    const bClassAdv = b.runner.ltoClass !== null && b.runner.ltoClass <= race.raceClass ? 0 : 1;
    if (aClassAdv !== bClassAdv) return aClassAdv - bClassAdv;
    if (a.tsTier !== b.tsTier) return a.tsTier - b.tsTier;
    if (a.rprTier !== b.rprTier) return a.rprTier - b.rprTier;
    return (b.runner.cd ? 2 : b.runner.d ? 1 : 0) - (a.runner.cd ? 2 : a.runner.d ? 1 : 0);
  });

  return { race, selection: graded[0] };
}

function computeV13Staking(runner, grade, race) {
  const odds = runner.oddsDec || 4.5;
  const fieldSize = race.runners.length;
  const is8to7 = race.declaredRunners >= 8 && fieldSize === 7;
  const is16to15 = race.declaredRunners >= 16 && fieldSize === 15;
  const is5to7 = fieldSize >= 5 && fieldSize <= 7;

  if (odds < 3.25 || odds > 26.0) return null;

  let vipBet = "";
  let bspPlaceBet = null;
  let placeNote = "";

  if (odds >= 3.25 && odds <= 7.0) {
    if (grade === "GOLD") {
      vipBet = "1.25 pts Win";
      if (is5to7 || is8to7 || is16to15) {
        bspPlaceBet = "1.0 pt BSP Place";
        placeNote = is8to7 ? "8→7 NR 3-Place Lock" : is16to15 ? "16→15 NR 4-Place Lock" : "5–7 Runner Place Sweet Spot";
      }
    } else {
      vipBet = "0.75 pt Win";
      if (is5to7 || is8to7 || is16to15) {
        bspPlaceBet = "0.75 pt BSP Place";
        placeNote = is8to7 ? "8→7 NR 3-Place Lock" : is16to15 ? "16→15 NR 4-Place Lock" : "5–7 Runner Place Sweet Spot";
      }
    }
  } else if (odds > 7.0 && odds <= 21.0) {
    if (grade === "GOLD") {
      if (is5to7) {
        vipBet = "1.0 pt Win + 1.0 pt BSP Place";
        bspPlaceBet = "1.0 pt BSP Place";
        placeNote = is8to7 ? "8→7 NR 3-Place Lock" : "5–7 Runner Primary Place Sweet Spot";
      } else {
        vipBet = "1.0 pt Each-Way (2.0 pts total)";
        bspPlaceBet = "1.0 pt BSP Place";
        placeNote = is16to15 ? "16→15 NR 4-Place Lock" : "Strong EW + BSP Place Overlap";
      }
    } else {
      vipBet = "0.5 pt Each-Way (1.0 pt total)";
      if (is5to7 || is8to7 || is16to15) {
        bspPlaceBet = "0.75 pt BSP Place";
        placeNote = is8to7 ? "8→7 NR 3-Place Lock" : is16to15 ? "16→15 NR 4-Place Lock" : "5–7 Runner Place Sweet Spot";
      }
    }
  } else if (odds > 21.0 && odds <= 26.0) {
    if (grade !== "GOLD" || fieldSize < 8) return null;
    vipBet = "0.75 pt Each-Way (1.5 pts total)";
    bspPlaceBet = "1.0 pt BSP Place";
    placeNote = is16to15 ? "16→15 NR 4-Place Lock (Max Price Cap)" : "Max Price Cap (22/1–25/1)";
  }

  return { vipBet, bspPlaceBet, placeNote, is8to7, is16to15 };
}
async function generateArthurVanceAlert(qualifiedItem) {
  const { race, selection } = qualifiedItem;
  const { runner, grade, triggers, staking } = selection;

  const badgeStr = runner.cd ? "CD" : runner.c && runner.d ? "C & D" : runner.c ? "C" : runner.d ? "D" : "None";
  const weightShiftStr = runner.netWeightShift
    ? `${runner.netWeightShift > 0 ? "+" : ""}${runner.netWeightShift}lb net shift`
    : "Level / Well-in";

  const fallbackMsg =
    `🏇 𝗔𝗥𝗧𝗛𝗨𝗥 𝗩𝗔𝗡𝗖𝗘 — ${grade} 𝗤𝗨𝗔𝗟𝗜𝗙𝗜𝗘𝗥\n` +
    `📍 ${race.time} ${race.course} | ${race.title} (Class ${race.raceClass}, ${race.distanceText}, ${race.going})\n` +
    `🐎 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡: ${runner.name} (${runner.oddsFrac || "BSP"})\n` +
    `📊 𝗥𝗔𝗧𝗜𝗡𝗚𝗦 & 𝗣𝗥𝗢𝗙𝗜𝗟𝗘: OR ${runner.or || "-"} (${weightShiftStr}) | Adj TS ${runner.adjTS} | Adj RPR ${runner.adjRPR} | Badges: ${badgeStr}\n` +
    `🧭 𝗣𝗔𝗖𝗘 & 𝗖𝗢𝗡𝗡𝗘𝗖𝗧𝗜𝗢𝗡𝗦: ${runner.runStyle} | J: ${runner.jockey || "TBC"}${runner.jockeyClaim ? ` (-${runner.jockeyClaim}lb)` : ""} | T: ${runner.trainer || "TBC"}${runner.trainerRTF ? ` (${runner.trainerRTF}% RTF)` : ""}\n` +
    `🔥 𝗩𝟭𝟯 𝗧𝗥𝗜𝗚𝗚𝗘𝗥𝗦: ${triggers.join(", ")}\n` +
    `💰 𝗦𝗧𝗔𝗞𝗜𝗡𝗚: ${staking.vipBet}${staking.bspPlaceBet ? ` | Place Market: ${staking.bspPlaceBet} (${staking.placeNote})` : ""}`;

  if (!ANTHROPIC_API_KEY) return fallbackMsg;

  const prompt = `You are Arthur Vance, senior form analyst at Love To Bet (lovetobetracing.com), writing with Alistair's sharp, enthusiastic paddock-and-data expertise.
Write a high-conviction, energetic Telegram betting alert for this V13 Master System qualifier using Unicode Mathematical Sans-Serif Bold inline headers (𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡:, 𝗣𝗔𝗖𝗘 & 𝗚𝗢𝗜𝗡𝗚 𝗘𝗗𝗚𝗘:, 𝗧𝗥𝗔𝗜𝗡𝗘𝗥 & 𝗝𝗢𝗖𝗞𝗘𝗬 𝗔𝗡𝗚𝗟𝗘:, 𝗥𝗔𝗧𝗜𝗡𝗚𝗦 & 𝗩𝗔𝗟𝗨𝗘 𝗧𝗥𝗜𝗚𝗚𝗘𝗥𝗦:, 𝗦𝗧𝗔𝗞𝗜𝗡𝗚:).
Do NOT use markdown asterisks (**). Keep it crisp, authoritative, and under 170 words.

Race: ${race.time} ${race.course} — ${race.title} (Class ${race.raceClass}, ${race.code}, ${race.distanceText}, Going: ${race.going}, ${race.runners.length} active runners from ${race.declaredRunners} declared)
Grade: ${grade} QUALIFIER
Horse: ${runner.name} | Age/Sex: ${runner.age || "?"}yo ${runner.sex} | Form: ${runner.form || "N/A"}
Ratings: OR ${runner.or || "N/A"} (${weightShiftStr}) | Adj TS: ${runner.adjTS} | Adj RPR: ${runner.adjRPR} | Course/Distance Badges: ${badgeStr}
Run Style: ${runner.runStyle}
Jockey: ${runner.jockey || "TBC"} (Claim: ${runner.jockeyClaim}lb, Returning Winning Jockey: ${runner.returningWinningJockey ? "Yes" : "No"})
Trainer: ${runner.trainer || "TBC"} (RTF: ${runner.trainerRTF !== null ? runner.trainerRTF + "%" : "N/A"}, Postdata Tr: ${runner.postdataTr})
Triggers Hit: ${triggers.join(" | ")}
Recommended VIP Stake: ${staking.vipBet}
Betfair Place (BSP): ${staking.bspPlaceBet ? `${staking.bspPlaceBet} (${staking.placeNote})` : "Not triggered"}`;

  try {
    const res = await fetch("https://anthropic.com", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 550,
        messages: [{ role: "user", content: prompt }]
      })
    });
    if (!res.ok) return fallbackMsg;
    const data = await res.json();
    return data?.content?.[0]?.text?.trim() || fallbackMsg;
  } catch {
    return fallbackMsg;
  }
}

async function sendTelegram(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  if (DRY_RUN) {
    console.log(`[DRY_RUN] Telegram -> ${chatId}:\n${text}\n`);
    return;
  }
  const res = await fetch(`https://telegram.org{TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true })
  });
  if (!res.ok) {
    console.error(`Telegram error (${chatId}): ${res.status} ${await res.text()}`);
  }
}

async function main() {
  const dateISO = getTargetDateISO();
  const parsedRaces = [];

  if (LOCAL_HTML_FILE) {
    const filePath = path.resolve(process.cwd(), LOCAL_HTML_FILE);
    console.log(`[OFFLINE MODE] Reading local HTML: ${filePath}`);
    const html = fs.readFileSync(filePath, "utf8");
    const chunks = splitMeetingHtmlIntoRaceChunks(html, `${RP_BASE}/0/offline/${dateISO}/999999`);
        for (const chunk of chunks) {
      const race = parseSingleRaceChunk(chunk.html, chunk.url);
      if (race.raceClass && race.runners.length > 0) parsedRaces.push(race);
    }
  } else {

    const indexUrl = `${RP_BASE}/${dateISO}`;
    console.log(`Fetching UK racecards index: ${indexUrl}`);
    const indexHtml = await fetchViaScraperAPI(indexUrl);
    const { meetingUrls, fallbackRaceUrls } = discoverUkMeetingAllRacesUrls(indexHtml, dateISO);
    console.log(`Discovered ${meetingUrls.length} UK meeting all-races URLs (${fallbackRaceUrls.length} race links)`);

    const seenRaceKeys = new Set();
    const collectValidRaces = (chunks) => {
      let added = 0;
      for (const chunk of chunks) {
        const race = parseSingleRaceChunk(chunk.html, chunk.url);
        if (!race.raceClass || race.runners.length === 0) { console.log(`  [SKIP-PARSE] ${chunk.url} -> class=${race.raceClass}, runners=${race.runners.length}`); continue; }
        const key = `${normalizeCourse(race.course)}|${race.time}`;
        if (seenRaceKeys.has(key)) continue;
        seenRaceKeys.add(key);
        console.log(`Parsed ${race.course} ${race.time}: class=${race.raceClass}, hcap=${race.isHandicap}, code=${race.code}, dist=${race.distanceText}, runners=${race.runners.length}/${race.declaredRunners}`);
        parsedRaces.push(race);
        added++;
      }
      return added;
    };

    // 1. Try meeting all-races pages first
    if (meetingUrls.length > 0) {
      await mapWithStaggeredConcurrency(meetingUrls, FETCH_CONCURRENCY, FETCH_STAGGER_MS, async (url) => {
        try {
          const html = await fetchViaScraperAPI(url);
          const chunks = splitMeetingHtmlIntoRaceChunks(html, url);
          collectValidRaces(chunks);
        } catch (err) {
          console.error(`Error fetching meeting ${url}: ${err.message}`);
        }
      });
    }

    // 2. Fallback to individual race URLs if all-races returned 0 valid races
    if (parsedRaces.length === 0 && fallbackRaceUrls.length > 0) {
      console.log(`all-races returned 0 races — falling back to ${fallbackRaceUrls.length} individual race URLs...`);
      await mapWithStaggeredConcurrency(fallbackRaceUrls, FETCH_CONCURRENCY, FETCH_STAGGER_MS, async (url) => {
        try {
          const html = await fetchViaScraperAPI(url);
          const chunks = splitMeetingHtmlIntoRaceChunks(html, url);
          collectValidRaces(chunks);
        } catch (err) {
          console.error(`Error fetching race ${url}: ${err.message}`);
        }
      });
    }
  }
  const qualified = [];
  for (const race of parsedRaces) {
    const res = evaluateV13Race(race, dateISO);
    if (res) qualified.push(res);
  }

  qualified.sort((a, b) => {
    if (a.selection.grade !== b.selection.grade) return a.selection.grade === "GOLD" ? -1 : 1;
    return (b.selection.runner.adjTS + b.selection.runner.adjRPR) - (a.selection.runner.adjTS + a.selection.runner.adjRPR);
  });

  const previews = [];
  for (let i = 0; i < qualified.length; i++) {
    const item = qualified[i];
    const vipMessage = await generateArthurVanceAlert(item);
    previews.push({
      course: item.race.course,
      time: item.race.time,
      horse: item.selection.runner.name,
      grade: item.selection.grade,
      vipBet: item.selection.staking.vipBet,
      bspPlaceBet: item.selection.staking.bspPlaceBet,
      message: vipMessage
    });

    await sendTelegram(TELEGRAM_VIP_CHAT_ID, vipMessage);

    if (item.selection.staking.bspPlaceBet) {
      const placeMsg =
        `🎯 𝗕𝗘𝗧𝗙𝗔𝗜𝗥 𝗣𝗟𝗔𝗖𝗘 (𝗕𝗦𝗣) — ${item.selection.grade}\n` +
        `📍 ${item.race.time} ${item.race.course} (${item.race.runners.length} active / ${item.race.declaredRunners} declared)\n` +
        `🐎 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡: ${item.selection.runner.name} (${item.selection.runner.oddsFrac || "BSP"})\n` +
        `💰 𝗦𝗧𝗔𝗞𝗘: ${item.selection.staking.bspPlaceBet} — ${item.selection.staking.placeNote}\n` +
        `📊 𝗥𝗔𝗧𝗜𝗡𝗚𝗦: Adj TS ${item.selection.runner.adjTS} | Adj RPR ${item.selection.runner.adjRPR}`;
      await sendTelegram(TELEGRAM_PLACE_CHAT_ID, placeMsg);
    }

    if (i === 0 && isSaturdayUK(dateISO)) {
      const freeMsg =
        `🔥 𝗙𝗥𝗘𝗘 𝗦𝗔𝗧𝗨𝗥𝗗𝗔𝗬 𝗧𝗘𝗔𝗦𝗘𝗥 — 𝗟𝗢𝗩𝗘 𝗧𝗢 𝗕𝗘𝗧\n\n` +
        `${vipMessage}\n\n` +
        `🔓 Full V13 Gold & Silver selections live at lovetobetracing.com`;
      await sendTelegram(TELEGRAM_FREE_CHAT_ID, freeMsg);
    }
  }

  console.log(JSON.stringify({
    date: dateISO,
    offlineMode: Boolean(LOCAL_HTML_FILE),
    dryRun: DRY_RUN,
    racesScanned: parsedRaces.length,
    tipsGenerated: qualified.length,
    previews
  }, null, 2));
}

main()
  .catch((err) => {
    console.error("Fatal error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePlaywright();
  });
