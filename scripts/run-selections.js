import os

code = r'''// scripts/run-selections.js
// Love To Bet (lovetobetracing.com) — Class 2–4 Handicap System (V13 — Final Master Edition)
// Supports zero-credit offline HTML testing (LOCAL_HTML_FILE) + authenticated RP_COOKIE all-races fetching

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// 1. ENVIRONMENT & CONFIGURATION
// ============================================================================

const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY;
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

// UK Courses ONLY (V13 Overview: UK Class 2 to Class 4 Handicaps ONLY)
const UK_COURSES = new Set([
  "aintree", "ascot", "ayr", "bangor-on-dee", "bangor", "bath", "beverley",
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
    .replace(/\(aw\)/gi, "")
    .replace(/\(uk\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ============================================================================
// 2. SCRAPERAPI + RP_COOKIE AUTHENTICATED FETCHER (CREDIT-EFFICIENT)
// ============================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchViaScraperAPI(targetUrl) {
  if (!SCRAPER_API_KEY) {
    throw new Error("Missing SCRAPER_API_KEY environment variable");
  }

  const apiUrl = new URL("https://api.scraperapi.com/");
  apiUrl.searchParams.set("api_key", SCRAPER_API_KEY);
  apiUrl.searchParams.set("url", targetUrl);
  apiUrl.searchParams.set("country_code", "uk");
  apiUrl.searchParams.set("render", "true");
  if (RP_COOKIE) {
    apiUrl.searchParams.set("keep_headers", "true");
  }

  const headers = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-GB,en;q=0.9"
  };
  if (RP_COOKIE) {
    headers["Cookie"] = RP_COOKIE;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(apiUrl.toString(), { method: "GET", headers });
      if (res.status === 403 || res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status} on ${targetUrl}`);
        await sleep(2000 * attempt);
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} on ${targetUrl}`);
      }
      const html = await res.text();
      if (!html || html.length < 1000) {
        lastErr = new Error(`Short HTML (${html ? html.length : 0} bytes) on ${targetUrl}`);
        await sleep(2000 * attempt);
        continue;
      }
      return html;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES) await sleep(2000 * attempt);
    }
  }
  throw lastErr || new Error(`Failed fetching ${targetUrl}`);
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

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    (_, i) => worker(i)
  );
  await Promise.all(workers);
  return results;
}

// ============================================================================
// 3. MEETING DISCOVERY (1 ALL-RACES PAGE PER UK MEETING — 85% FEWER CREDITS)
// ============================================================================

function discoverUkMeetingAllRacesUrls(indexHtml, dateISO) {
  const meetingUrls = new Set();
  const fallbackRaceUrls = new Set();

  const raceRegex = new RegExp(
    `(?:https?:\\/\\/(?:www\\.)?racingpost\\.com)?(\\/racecards\\/(\\d+)\\/([a-z0-9-]+)\\/(${dateISO})\\/(\\d+))`,
    "gi"
  );

  let m;
  while ((m = raceRegex.exec(indexHtml)) !== null) {
    const courseId = m[2];
    const courseSlug = m[3];
    const norm = normalizeCourse(courseSlug);
    if (!UK_COURSES.has(norm)) continue;

    meetingUrls.add(`https://www.racingpost.com/racecards/${courseId}/${courseSlug}/${dateISO}/all-races`);
    fallbackRaceUrls.add(`https://www.racingpost.com${m[1]}`);
  }

  const allRacesRegex = new RegExp(
    `(?:https?:\\/\\/(?:www\\.)?racingpost\\.com)?(\\/racecards\\/(\\d+)\\/([a-z0-9-]+)\\/(${dateISO})\\/all-races)`,
    "gi"
  );
  while ((m = allRacesRegex.exec(indexHtml)) !== null) {
    const norm = normalizeCourse(m[3]);
    if (UK_COURSES.has(norm)) {
      meetingUrls.add(`https://www.racingpost.com${m[1]}`);
    }
  }

  return {
    meetingUrls: Array.from(meetingUrls),
    fallbackRaceUrls: Array.from(fallbackRaceUrls)
  };
}

// ============================================================================
// 4. HTML / DOM PARSER (SUPPORTS SINGLE RACECARDS & ALL-RACES MEETING PAGES)
// ============================================================================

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
    .replace(/<[^>]+>/g, " ");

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
  if (fMatch) {
    furlongs = parseFloat(fMatch[1].replace("½", ".5"));
  } else if (s.includes("½") && mMatch) {
    furlongs = 0.5;
  }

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
  const timeHeaderRegex = /<h[12][^>]*>[\s\S]*?\b(?:[01]?\d|2[0-3]):[0-5]\d\b[\s\S]*?<\/h[12]>/gi;
  const matches = [];
  let m;
  while ((m = timeHeaderRegex.exec(html)) !== null) {
    matches.push({ index: m.index, text: m[0] });
  }

  if (matches.length <= 1) {
    return [{ html, url: sourceUrl }];
  }

  const chunks = [];
  for (let i = 0; i < matches.length; i++) {
    const start = Math.max(0, matches[i].index - 400);
    const end = i + 1 < matches.length ? matches[i + 1].index : html.length;
    chunks.push({ html: html.slice(start, end), url: sourceUrl });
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

  const isNonRunner = /\bNR\s*\(\d+\)|\bNON[- ]RUNNER\b/i.test(joined);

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

  for (const line of blockLines) {
    if (!saddleNo && /^\d{1,2}$/.test(line)) {
      saddleNo = parseInt(line, 10);
      continue;
    }
    if (!draw && /^\(\d{1,2}\)$/.test(line)) {
      draw = parseInt(line.replace(/[()]/g, ""), 10);
      continue;
    }
    if (!form && /^[0-9PUFBDRO\/\-]{2,12}$/i.test(line) && !/^\d{1,2}$/.test(line)) {
      form = line;
      continue;
    }
    if (
      !horseName &&
      line.length >= 2 &&
      line.length <= 36 &&
      /^[A-Za-z][A-Za-z0-9'’.\-\s]+$/.test(line) &&
      !/^(OR|TS|RPR|MR|J:|T:|CD|C|D|NR|AGE|WGT|HORSE|JOCKEY|TRAINER|POSTDATA|SPOTLIGHT)\b/i.test(line) &&
      !/\b(handicap|hurdle|chase|stakes|maiden|novice|going|class|furlongs|runners|forecast)\b/i.test(line)
    ) {
      horseName = line.replace(/\s*\([A-Z]{2,3}\)\s*$/, "").trim();
    }
  }

  if (!horseName) return null;

  let jockey = "";
  let jockeyClaim = 0;
  const jMatch = joined.match(/\bJ:\s*([A-Za-z'’.\-\s]+?)(?:\s+(\d)\b|\||\bT:|\bOR\b|\bTS\b|$)/i);
  if (jMatch) {
    jockey = jMatch[1].trim();
    if (jMatch[2]) jockeyClaim = parseInt(jMatch[2], 10);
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
  const ageSexMatch = joined.match(/\b(\d{1,2})yo\s*(?:[a-z]+\s+)?([gcmfh])\b/i);
  if (ageSexMatch) {
    age = parseInt(ageSexMatch[1], 10);
    sex = ageSexMatch[2].toLowerCase();
  } else {
    const ageOnly = joined.match(/\b(\d{1,2})yo\b/i);
    if (ageOnly) age = parseInt(ageOnly[1], 10);
    if (/\b(?:mare|filly)\b/i.test(joined)) sex = "m";
  }

  let weightLbs = null;
  const wMatch = joined.match(/\b(\d{1,2})\s*(?:-|st)\s*(\d{1,2})\b/i);
  if (wMatch) {
    const st = parseInt(wMatch[1], 10);
    const lb = parseInt(wMatch[2], 10);
    if (st >= 7 && st <= 13 && lb >= 0 && lb <= 13) {
      weightLbs = st * 14 + lb;
    }
  }

  let daysSinceLastRun = null;
  const dslrMatch = joined.match(/\b(\d{1,4})\s*(?:days?|d)\b/i);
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
  if (/\b(?:led|front[- ]runner|prominent|make all|made all)\b/i.test(joined)) {
    runStyle = "Led";
  } else if (/\b(?:tracked leaders?|handy|close up|chased leaders?)\b/i.test(joined)) {
    runStyle = "Tracked Leaders";
  } else if (/\b(?:mid[- ]division|midfield)\b/i.test(joined)) {
    runStyle = "Mid-Division";
  } else if (/\b(?:held up|rear|patiently|slowly into stride)\b/i.test(joined)) {
    runStyle = "Held Up";
  }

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

  const ltoClassMatch = joined.match(/\bLTO\s*Class\s*:?\s*([1-7])\b/i);
  const ltoClass = ltoClassMatch ? parseInt(ltoClassMatch[1], 10) : null;

  const ltoOrMatch = joined.match(/\bLTO\s*OR\s*:?\s*(\d{2,3})\b/i);
  const ltoOR = ltoOrMatch ? parseInt(ltoOrMatch[1], 10) : null;

  const ltoClaimMatch = joined.match(/\bLTO\s*Claim\s*:?\s*(\d)\b/i);
  const ltoClaim = ltoClaimMatch ? parseInt(ltoClaimMatch[1], 10) : 0;

  const ltoTypeMatch = joined.match(/\bLTO\s*Type\s*:?\s*(Handicap|Maiden|Novice|Bumper|Seller|Claimer|Listed|Graded|Group)\b/i);
  const ltoRaceType = ltoTypeMatch ? ltoTypeMatch[1] : "Handicap";

  const provenGoing = /\b(?:Going\s*Winner|Going\s*Proven|Won\s*on\s*going)\b/i.test(joined) || c || d;
  const provenBreakForm = /\b(?:Won\s*fresh|Fresh\s*winner|Break\s*proven)\b/i.test(joined);
  const returningWinningJockey = /\b(?:Winning\s*jockey\s*returns|Jockey\s*won\s*on)\b/i.test(joined);

  return {
    name: horseName,
    isNonRunner,
    saddleNo,
    draw,
    form,
    ltoFigure,
    ltoClass,
    ltoOR,
    ltoClaim,
    ltoRaceType,
    age,
    sex,
    weightLbs,
    daysSinceLastRun,
    or: orVal,
    ts: tsVal,
    rpr: rprVal,
    adjTS,
    adjRPR,
    cd,
    c,
    d,
    jockey,
    jockeyClaim,
    trainer,
    trainerRTF,
    postdataTr,
    postdataFo,
    runStyle,
    provenGoing,
    provenBreakForm,
    returningWinningJockey,
    oddsFrac,
    oddsDec
  };
}

function parseSingleRaceChunk(html, url) {
  const lines = htmlToLines(html);
  const fullText = lines.join(" ");

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  const urlParts = new URL(url).pathname.split("/").filter(Boolean);
  const urlCourse = (urlParts[2] || "").replace(/-/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());

  let course = urlCourse;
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

  let raceTitle = h1Text || pageTitle.split("|")[0].trim();
  for (const line of lines.slice(0, 40)) {
    if (
      line.length >= 12 &&
      line.length <= 150 &&
      /\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|nursery|bumper|flat)\b/i.test(line)
    ) {
      raceTitle = line;
      break;
    }
  }

  let raceClass = null;
  const classMatch = headerScope.match(/\(\s*Class\s*([1-7])\s*\)/i) || headerScope.match(/\bClass\s*([1-7])\b/i);
  if (classMatch) raceClass = parseInt(classMatch[1], 10);

  const isHandicap = /\bhandicap\b|\bhcap\b|\bnursery\b/i.test(headerScope);
  const isDivided = /\b(?:div|division)\s*(?:1|2|i|ii)\b/i.test(headerScope);
  const isMaresOnly = /\b(?:fillies'?|mares'?)\b/i.test(raceTitle);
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
  const goingMatch = headerScope.match(/Going\s*:?\\s*([A-Za-z\s,\-()]+?)(?:\||GoingStick|Rail|Weather|Surface|Class|\(|$)/i);
  if (goingMatch && goingMatch[1].trim().length >= 3) {
    going = goingMatch[1].trim();
  }

  const isAW = AW_COURSES.has(normalizeCourse(course)) || /\b(?:aw|all-weather|polytrack|tapeta|fibresand)\b/i.test(headerScope);
  if (going === "Unknown" && isAW) going = "Standard";

  const isHurdle = /\bhurdle\b/i.test(headerScope);
  const isChase = /\b(?:chase|steeplechase)\b/i.test(headerScope);
  const code = isChase ? "Chase" : isHurdle ? "Hurdle" : isAW ? "AW" : "Flat";

  const forecastMap = parseBettingForecastFromText(fullText);

  const ratingAnchors = [];
  for (let i = 0; i < lines.length; i++) {
    if (/\b(?:OR|TS|RPR)\s*:?\s*(?:\d{2,3}|-)\b/i.test(lines[i]) || /^\d{2,3}\s*(?:OR|TS|RPR)\b/i.test(lines[i])) {
      if (ratingAnchors.length === 0 || i - ratingAnchors[ratingAnchors.length - 1] > 5) {
        ratingAnchors.push(i);
      }
    }
  }

  const allRunners = [];
  const seenNames = new Set();

  for (let a = 0; a < ratingAnchors.length; a++) {
    const idx = ratingAnchors[a];
    const start = Math.max(0, idx - 12);
    const end = Math.min(lines.length, idx + 12);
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
    url,
    course,
    time,
    title: raceTitle,
    raceClass,
    isHandicap,
    isDivided,
    isMaresOnly,
    isNovice,
    code,
    distanceText,
    distanceFurlongs,
    going,
    declaredRunners,
    nonRunnersCount: nonRunners.length,
    runners: activeRunners
  };
}

// ============================================================================
// 5. V13 MASTER SELECTION, GRADING & STAKING ENGINE (STEPS 0–4 + PARTS 2–3)
// ============================================================================

function evaluateV13Race(race, dateISO) {
  if (!UK_COURSES.has(normalizeCourse(race.course))) return null;
  if (!race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 2 || race.raceClass > 4) return null;

  if (race.isDivided) return null;
  if (race.isMaresOnly) return null;
  if (race.isNovice) return null;

  const fieldSize = race.runners.length;
  if (fieldSize < 5) return null;

  const f = race.distanceFurlongs;
  const month = getUKMonth(dateISO);

  if (race.code === "AW" && f !== null && f <= 6.5 && fieldSize > 10) {
    return null;
  }

  let isOver2m5fChase = false;
  if (f !== null) {
    if (race.code === "Flat") {
      if (f < 7 || f > 16) return null;
    } else if (race.code === "AW") {
      if (f < 5 || f > 16) return null;
    } else if (race.code === "Hurdle") {
      if (f < 15.5 || f > 21.2) return null;
    } else if (race.code === "Chase") {
      if (f < 15.5 || f > 28.5) return null;
      if (f > 21.2) isOver2m5fChase = true;
    }
  }

  const surviving = race.runners.filter((r) => {
    if (r.sex === "f" || r.sex === "m") return false;
    if (r.ltoRaceType && !/handicap/i.test(r.ltoRaceType)) return false;

    if (r.ltoClass !== null && race.raceClass !== null) {
      const classJump = r.ltoClass - race.raceClass;
      if (classJump >= 2) return false;
    }

    if (r.ltoFigure && /^[PUFBDRO0\-]$/.test(r.ltoFigure)) return false;
    if (/11/.test(r.form)) return false;

    if (r.or > 0 && r.ltoOR !== null && r.ltoOR > 0) {
      const netWeightShift = (r.or - r.ltoOR) + ((r.ltoClaim || 0) - (r.jockeyClaim || 0));
      r.netWeightShift = netWeightShift;
      const steppingUp1Class = r.ltoClass !== null && r.ltoClass - race.raceClass === 1;
      if (r.ltoFigure === "1") {
        if (steppingUp1Class && netWeightShift > 6) return false;
        if (netWeightShift >= 8) return false;
      }
      if (steppingUp1Class && netWeightShift > 6) return false;
    } else {
      r.netWeightShift = 0;
    }

    if (!r.provenGoing) return false;

    if (r.daysSinceLastRun !== null) {
      const limit = race.code === "Flat" || race.code === "AW" ? 60 : 90;
      if (r.daysSinceLastRun >= limit && !r.provenBreakForm) return false;
    }

    if (r.age !== null) {
      if (race.code === "Flat") {
        if (r.age >= 7) return false;
        if (r.age === 3 && (month < 7 || month > 10)) return false;
        if (f !== null && f < 8 && r.age !== 4) return false;
        if (f !== null && f >= 14 && (r.age < 4 || r.age > 5 || !(r.cd || (r.c && r.d)))) return false;
      } else if (race.code === "AW") {
        if (r.age >= 8) return false;
        if (r.age === 3 && month >= 1 && month <= 3) return false;
        if (r.age === 6 && f !== null && f > 10.5) return false;
        if (f !== null && f >= 14 && (r.age < 4 || r.age > 5 || !(r.cd || (r.c && r.d)))) return false;
      } else if (race.code === "Hurdle") {
        if (r.age >= 9 || r.age < 5) return false;
        if (r.age === 5 && !r.form) return false;
      } else if (race.code === "Chase") {
        if (r.age >= 10) return false;
        if (r.age === 5 && month >= 2) return false;
        if (!isOver2m5fChase && (r.age < 6 || r.age > 8)) return false;
        if (isOver2m5fChase && (r.age < 7 || r.age > 9)) return false;
      }
    }

    if (isOver2m5fChase) {
      if (!r.cd) return false;
      if (!r.oddsDec || r.oddsDec <= 3.5) return false;
    }

    if (r.postdataTr === "X" && !r.cd) return false;

    if (r.oddsDec !== null) {
      if (r.oddsDec < 3.25) return false;
      if (r.oddsDec > 26.0) return false;
      if (race.code === "Hurdle" && fieldSize >= 12 && r.oddsDec >= 15.0) return false;
    }

    const isProminent = r.runStyle === "Led" || r.runStyle === "Tracked Leaders";
    if (race.code === "Flat" && fieldSize >= 9 && !isProminent) return false;
    if (race.code === "AW") {
      if (f !== null && f <= 7.5 && !isProminent) return false;
      if (fieldSize >= 9 && !isProminent) return false;
    }
    if (race.code === "Hurdle" && fieldSize >= 12 && !isProminent) return false;
    if (race.code === "Chase" && fieldSize >= 9 && !isProminent) return false;

    return true;
  });

  if (surviving.length === 0) return null;

  const tsValues = [...new Set(race.runners.map((r) => r.adjTS).filter((v) => v > 0))].sort((a, b) => b - a);
  const rprValues = [...new Set(race.runners.map((r) => r.adjRPR).filter((v) => v > 0))].sort((a, b) => b - a);

  if (tsValues.length === 0 || rprValues.length === 0) return null;

  const top2TsCut = tsValues[Math.min(1, tsValues.length - 1)];
  const top3RprCut = rprValues[Math.min(2, rprValues.length - 1)];

  const top2TsCount = race.runners.filter((r) => r.adjTS >= top2TsCut).length;
  const top3RprCount = race.runners.filter((r) => r.adjRPR >= top3RprCut).length;

  if (top2TsCount > 4 || top3RprCount > 5) return null;

  const soleLeaderCount = race.runners.filter((r) => r.runStyle === "Led").length;

  const graded = [];
  for (const r of surviving) {
    if (r.postdataFo === "X") continue;

    const tsTier = r.adjTS === tsValues[0] ? 1 : r.adjTS >= top2TsCut ? 2 : 99;
    const rprTier =
      r.adjRPR === rprValues[0] ? 1 :
      rprValues[1] && r.adjRPR === rprValues[1] ? 2 :
      r.adjRPR >= top3RprCut ? 3 : 99;

    const hitsTop2TS = tsTier <= 2;
    const hitsTop3RPR = rprTier <= 3;

    if (!hitsTop2TS && !hitsTop3RPR) continue;

    const triggers = [];
    const hasTriggerA =
      (r.runStyle === "Led" && soleLeaderCount === 1) ||
      (r.runStyle === "Tracked Leaders" && soleLeaderCount === 2);
    if (hasTriggerA) triggers.push("Trigger A (Pace Edge)");

    const hasTriggerB = Boolean(r.cd || (r.c && r.d));
    if (hasTriggerB) triggers.push("Trigger B (Proven CD / C+D)");

    const hasTriggerC = Boolean(r.returningWinningJockey || r.jockeyClaim >= 3);
    if (hasTriggerC) triggers.push("Trigger C (Jockey Continuity / Claim Offset)");

    const hasTriggerD = r.ltoClass !== null && r.ltoClass <= race.raceClass;
    if (hasTriggerD) triggers.push("Trigger D (Class Drop / Same Class)");

    const hasTriggerE = /staying on|ran on|strong finish/i.test(r.form);
    if (hasTriggerE) triggers.push("Trigger E (Distance Step-Up)");

    const hasTriggerF = r.postdataTr === "TICK" || (r.trainerRTF !== null && r.trainerRTF >= 50);
    if (hasTriggerF) triggers.push("Trigger F (Hot Stable)");

    let grade = null;
    if (hitsTop2TS && hitsTop3RPR && triggers.length >= 3 && (hasTriggerB || hasTriggerA)) {
      grade = "GOLD";
    } else if ((hitsTop2TS || hitsTop3RPR) && triggers.length >= 2) {
      grade = "SILVER";
    }

    if (!grade) continue;

    const staking = computeV13Staking(r, grade, race);
    if (!staking) continue;

    graded.push({
      runner: r,
      grade,
      tsTier,
      rprTier,
      triggers,
      staking
    });
  }

  if (graded.length === 0) return null;

  graded.sort((a, b) => {
    if (a.grade !== b.grade) return a.grade === "GOLD" ? -1 : 1;
    const aClassAdv = a.runner.ltoClass !== null && a.runner.ltoClass <= race.raceClass ? 0 : 1;
    const bClassAdv = b.runner.ltoClass !== null && b.runner.ltoClass <= race.raceClass ? 0 : 1;
    if (aClassAdv !== bClassAdv) return aClassAdv - bClassAdv;
    if (a.tsTier !== b.tsTier) return a.tsTier - b.tsTier;
    if (a.rprTier !== b.rprTier) return a.rprTier - b.rprTier;
    const aCdScore = a.runner.cd ? 2 : a.runner.d ? 1 : 0;
    const bCdScore = b.runner.cd ? 2 : b.runner.d ? 1 : 0;
    return bCdScore - aCdScore;
  });

  return {
    race,
    selection: graded[0]
  };
}

// ============================================================================
// 6. PART 2 & PART 3 UNIFIED STAKING & BETFAIR PLACE (BSP) ROUTER
// ============================================================================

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
      vipBet = "1.5 pts Win";
      if (is5to7 || is8to7 || is16to15) {
        bspPlaceBet = "1.0 pt BSP Place";
        placeNote = is8to7 ? "8→7 NR 3-Place Lock" : is16to15 ? "16→15 NR 4-Place Lock" : "5–7 Runner Place Sweet Spot";
      }
    } else {
      vipBet = "1.0 pt Win";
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

  return {
    vipBet,
    bspPlaceBet,
    placeNote,
    is8to7,
    is16to15
  };
}

// ============================================================================
// 7. ARTHUR VANCE WRITE-UP GENERATOR (WITH ALISTAIR'S DEEP FORM ANGLES)
// ============================================================================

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
    const res = await fetch("https://api.anthropic.com/v1/messages", {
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

// ============================================================================
// 8. TELEGRAM DISPATCHER
// ============================================================================

async function sendTelegram(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  if (DRY_RUN) {
    console.log(`[DRY_RUN] Telegram -> ${chatId}:\n${text}\n`);
    return;
  }
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true
    })
  });
  if (!res.ok) {
    console.error(`Telegram error (${chatId}): ${res.status} ${await res.text()}`);
  }
}

// ============================================================================
// 9. MAIN PIPELINE (OFFLINE HTML MODE + LIVE ALL-RACES MODE)
// ============================================================================

async function main() {
  const dateISO = getTargetDateISO();
  const parsedRaces = [];

  if (LOCAL_HTML_FILE) {
    const filePath = path.resolve(process.cwd(), LOCAL_HTML_FILE);
    console.log(`[OFFLINE MODE] Reading local HTML: ${filePath}`);
    const html = fs.readFileSync(filePath, "utf8");
    const chunks = splitMeetingHtmlIntoRaceChunks(html, `https://www.racingpost.com/racecards/54/sandown/${dateISO}/999999`);
    for (const chunk of chunks) {
      const race = parseSingleRaceChunk(chunk.html, chunk.url);
      console.log(
        `Parsed ${race.course} ${race.time}: class=${race.raceClass}, hcap=${race.isHandicap}, code=${race.code}, dist=${race.distanceText}, runners=${race.runners.length}/${race.declaredRunners}`
      );
      parsedRaces.push(race);
    }
  } else {
    const indexUrl = `https://www.racingpost.com/racecards/${dateISO}`;
    console.log(`Fetching UK racecards index: ${indexUrl}`);
    const indexHtml = await fetchViaScraperAPI(indexUrl);
    const { meetingUrls, fallbackRaceUrls } = discoverUkMeetingAllRacesUrls(indexHtml, dateISO);
    const targetUrls = meetingUrls.length > 0 ? meetingUrls : fallbackRaceUrls;
    console.log(`Discovered ${meetingUrls.length} UK meeting all-races URLs (${fallbackRaceUrls.length} race links)`);

    await mapWithStaggeredConcurrency(targetUrls, FETCH_CONCURRENCY, FETCH_STAGGER_MS, async (url) => {
      try {
        const html = await fetchViaScraperAPI(url);
        const chunks = splitMeetingHtmlIntoRaceChunks(html, url);
        for (const chunk of chunks) {
          const race = parseSingleRaceChunk(chunk.html, chunk.url);
          console.log(
            `Parsed ${race.course} ${race.time}: class=${race.raceClass}, hcap=${race.isHandicap}, code=${race.code}, dist=${race.distanceText}, runners=${race.runners.length}/${race.declaredRunners}`
          );
          parsedRaces.push(race);
        }
      } catch (err) {
        console.error(`Error fetching ${url}: ${err.message}`);
      }
    });
  }

  const qualified = [];
  for (const race of parsedRaces) {
    const res = evaluateV13Race(race, dateISO);
    if (res) qualified.push(res);
  }

  qualified.sort((a, b) => {
    if (a.selection.grade !== b.selection.grade) {
      return a.selection.grade === "GOLD" ? -1 : 1;
    }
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

  console.log(
    JSON.stringify(
      {
        date: dateISO,
        offlineMode: Boolean(LOCAL_HTML_FILE),
        dryRun: DRY_RUN,
        racesScanned: parsedRaces.length,
        tipsGenerated: qualified.length,
        previews
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
'''

with open("run-selections.js.txt", "w", encoding="utf-8") as f:
    f.write(code)

print("WRITTEN:", os.path.exists("run-selections.js.txt"), os.path.getsize("run-selections.js.txt"))
