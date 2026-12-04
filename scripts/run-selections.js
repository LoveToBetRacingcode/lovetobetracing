// scripts/run-selections.js
// Love To Bet — Automated Daily Racing Tips Bot (Arthur Vance Engine)
// Runs via GitHub Actions at 09:30 GMT daily (or manual workflow_dispatch)

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// 1. CONFIGURATION & ENVIRONMENT
// ============================================================================

const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID;
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID;
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID;
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";

// Staggered 2-worker concurrency avoids ScraperAPI headless browser drops
const CONCURRENCY = 2;
const STAGGER_MS = 900;
const MAX_RETRIES = 3;

const UK_IRE_COURSES = new Set([
  "aintree", "ascot", "ayr", "ballinrobe", "bangor-on-dee", "bangor", "bath",
  "bellewstown", "beverley", "brighton", "carlisle", "cartmel", "catterick",
  "chelmsford", "chelmsford city", "cheltenham", "chepstow", "chester",
  "clonmel", "cork", "curragh", "the curragh", "doncaster", "down royal",
  "downpatrick", "dundalk", "epsom", "epsom downs", "exeter", "fairyhouse",
  "fakenham", "ffos las", "fontwell", "fontwell park", "galway", "goodwood",
  "gowran park", "hamilton", "hamilton park", "haydock", "haydock park",
  "hereford", "hexham", "huntingdon", "kelso", "kempton", "kempton park",
  "kilbeggan", "killarney", "laytown", "leicester", "leopardstown", "limerick",
  "lingfield", "lingfield park", "listowel", "ludlow", "market rasen",
  "musselburgh", "naas", "navan", "newbury", "newcastle", "newmarket",
  "newton abbot", "nottingham", "perth", "plumpton", "pontefract",
  "punchestown", "redcar", "ripon", "roscommon", "salisbury", "sandown",
  "sandown park", "sedgefield", "sligo", "southwell", "stratford",
  "stratford-on-avon", "taunton", "thirsk", "thurles", "tipperary",
  "tralee", "tramore", "uttoxeter", "warwick", "wetherby", "wexford",
  "wincanton", "windsor", "wolverhampton", "worcester", "yarmouth",
  "great yarmouth", "york"
]);

function getTargetDateISO() {
  if (process.env.TARGET_DATE) return process.env.TARGET_DATE.trim();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  const d = parts.find((p) => p.type === "day").value;
  return `${y}-${m}-${d}`;
}

function isSaturdayUK(dateISO) {
  const dt = new Date(`${dateISO}T12:00:00Z`);
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short"
  }).format(dt);
  return weekday.toLowerCase().startsWith("sat");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// 2. SCRAPERAPI FETCHING (STAGGERED RETRY)
// ============================================================================

async function fetchHtml(targetUrl) {
  if (!SCRAPER_API_KEY) {
    throw new Error("Missing SCRAPER_API_KEY environment variable");
  }

  const apiUrl = new URL("https://api.scraperapi.com/");
  apiUrl.searchParams.set("api_key", SCRAPER_API_KEY);
  apiUrl.searchParams.set("url", targetUrl);
  apiUrl.searchParams.set("country_code", "uk");
  apiUrl.searchParams.set("render", "true");

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(apiUrl.toString(), {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml" }
      });

      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status} on ${targetUrl}`);
        await sleep(1500 * attempt);
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} on ${targetUrl}`);
      }

      const html = await res.text();
      if (!html || html.length < 1000) {
        lastErr = new Error(`Short HTML (${html ? html.length : 0} bytes) on ${targetUrl}`);
        await sleep(1500 * attempt);
        continue;
      }
      return html;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES) await sleep(1500 * attempt);
    }
  }
  throw lastErr || new Error(`Failed to fetch ${targetUrl}`);
}

async function runStaggeredPool(items, concurrency, staggerMs, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker(workerId) {
    await sleep(workerId * staggerMs);
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await fn(items[i], i);
      if (nextIdx < items.length) await sleep(staggerMs);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    (_, w) => worker(w)
  );
  await Promise.all(workers);
  return results;
}

// ============================================================================
// 3. MEETING & RACECARD URL DISCOVERY (UK & IRELAND)
// ============================================================================

function normalizeCourse(slug) {
  return String(slug || "")
    .toLowerCase()
    .replace(/-/g, " ")
    .replace(/\(aw\)/g, "")
    .replace(/\(ire\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isUkIreCourse(slug) {
  return UK_IRE_COURSES.has(normalizeCourse(slug));
}

function extractUrlsFromHtml(html, dateISO) {
  const raceUrls = new Set();
  const meetingUrls = new Set();

  // Scan raw HTML (including embedded Next.js scripts) for /racecards/... paths
  const pathRegex = new RegExp(
    "(?:https?:\\/\\/(?:www\\.)?racingpost\\.com)?(\\/racecards\\/[a-z0-9\\-\\/]+)",
    "gi"
  );

  let m;
  while ((m = pathRegex.exec(html)) !== null) {
    const cleanPath = m[1].split("#")[0].split("?")[0].replace(/\/$/, "");
    const parts = cleanPath.split("/").filter(Boolean);
    // Individual racecard: /racecards/{courseId}/{courseSlug}/{YYYY-MM-DD}/{raceId}
    if (
      parts.length >= 5 &&
      parts[0] === "racecards" &&
      parts[3] === dateISO &&
      /^\d+$/.test(parts[4]) &&
      (isUkIreCourse(parts[1]) || isUkIreCourse(parts[2]))
    ) {
      raceUrls.add(`https://www.racingpost.com/${parts.slice(0, 5).join("/")}`);
      continue;
    }

    // Meeting hub: /racecards/{courseId}/{courseSlug}/{YYYY-MM-DD} or /racecards/{courseSlug}
    if (
      parts.length === 4 &&
      parts[0] === "racecards" &&
      parts[3] === dateISO &&
      (isUkIreCourse(parts[1]) || isUkIreCourse(parts[2]))
    ) {
      meetingUrls.add(`https://www.racingpost.com/${parts.join("/")}`);
    } else if (
      parts.length === 2 &&
      parts[0] === "racecards" &&
      isUkIreCourse(parts[1])
    ) {
      meetingUrls.add(`https://www.racingpost.com/racecards/${parts[1]}/${dateISO}`);
    }
  }

  return {
    raceUrls: Array.from(raceUrls),
    meetingUrls: Array.from(meetingUrls)
  };
}

async function fetchTodaysRacecards(dateISO) {
  const indexUrls = [
    `https://www.racingpost.com/racecards/${dateISO}`,
    "https://www.racingpost.com/racecards"
  ];

  const allRaces = new Set();
  const meetingHubs = new Set();

  for (const idxUrl of indexUrls) {
    console.log(`Fetching index: ${idxUrl}`);
    try {
      const html = await fetchHtml(idxUrl);
      const { raceUrls, meetingUrls } = extractUrlsFromHtml(html, dateISO);
      raceUrls.forEach((u) => allRaces.add(u));
      meetingUrls.forEach((u) => meetingHubs.add(u));
      if (allRaces.size > 0 || meetingHubs.size > 0) break;
    } catch (err) {
      console.error(`Index warning (${idxUrl}): ${err.message}`);
    }
  }

  // Expand any collapsed UK/IRE meeting hubs (e.g., Newcastle AW, Dundalk AW)
  const coveredPrefixes = new Set(
    Array.from(allRaces).map((u) => u.split("/").slice(0, 6).join("/"))
  );
  const missingHubs = Array.from(meetingHubs).filter((hub) => {
    const slug = hub.split("/")[5] || hub.split("/")[4] || "";
    return !Array.from(coveredPrefixes).some((p) => p.includes(`/${slug}/`));
  });

  if (missingHubs.length > 0) {
    await runStaggeredPool(missingHubs, CONCURRENCY, STAGGER_MS, async (hubUrl) => {
      try {
        const hubHtml = await fetchHtml(hubUrl);
        const { raceUrls } = extractUrlsFromHtml(hubHtml, dateISO);
        raceUrls.forEach((u) => allRaces.add(u));
      } catch (err) {
        console.error(`Meeting hub warning (${hubUrl}): ${err.message}`);
      }
    });
  }

  const finalList = Array.from(allRaces);
  console.log(`Found ${finalList.length} UK/IRE racecard URLs for ${dateISO}`);
  return finalList;
}

// ============================================================================
// 4. DIRECT RENDERED HTML DOM PARSER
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
  const text = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/th|\/h[1-6]|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeEntities(text)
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

  if (!miles && !furlongs && !yards) return null;
  return Math.round((miles * 8 + furlongs + yards / 220) * 100) / 100;
}

function fractionalToDecimal(oddsStr) {
  if (!oddsStr) return null;
  const clean = String(oddsStr).trim().toUpperCase();
  if (clean === "EVS" || clean === "EVENS") return 2.0;
  const m = clean.match(/^(\d+)\s*[\/-]\s*(\d+)$/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  const den = parseFloat(m[2]);
  return den ? Math.round((num / den + 1) * 100) / 100 : null;
}

function parseBettingForecast(lines) {
  const map = new Map();
  const full = lines.join(" ");
  const bf = full.match(/Betting Forecast\s*:?\s*([\s\S]{10,600}?)(?:Verdict|Spotlight|Postdata|Key Stats|18\+|$)/i);
  if (!bf) return map;

  const re = /\b(Evs|Evens|\d+\/\d+)\s+([A-Za-z0-9'’.\-\s]{2,35}?)(?=,|\s+\d+\/\d+|\s+Evs|\s+Evens|$)/gi;
  let m;
  while ((m = re.exec(bf[1])) !== null) {
    const odds = m[1];
    const horse = m[2].trim().toLowerCase();
    const dec = fractionalToDecimal(odds);
    if (horse && dec) map.set(horse, { fractional: odds, decimal: dec });
  }
  return map;
}

function isHorseNameCandidate(line) {
  if (!line || line.length < 2 || line.length > 36) return false;
  if (/^(NO|DRAW|HORSE|OR|TS|RPR|AGE|WEIGHT|JOCKEY|TRAINER|ODDS|QUOTE|MY NOTES|SPOTLIGHT|FORM|EXCLUDE|SHOW CONTROLS|CARD|COMPACT|SMART STATS)\b/i.test(line)) {
    return false;
  }
  if (/^(J:|T:|OR:|TS:|RPR:|NR\b|\d)/i.test(line)) return false;
  if (/[/:|]/.test(line)) return false;
  if (/\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|class|going|runners|forecast|fences)\b/i.test(line)) {
    return false;
  }
  return /^[A-Za-z][A-Za-z0-9'’.\-\s]+$/.test(line);
}

function parseRunnersFromDom(lines, forecastMap) {
  const runners = [];
  const seen = new Set();

  // Anchor directly on Racing Post's rendered rating line: "OR: 142 TS: 97 RPR: 153" (or "OR: - TS: ... RPR: ...")
  const ratingIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/\bOR:\s*(?:\d{1,3}|-)\s+TS:\s*(?:\d{1,3}|-)\s+RPR:\s*(?:\d{1,3}|-)/i.test(lines[i])) {
      ratingIndices.push(i);
    }
  }

  for (let idx = 0; idx < ratingIndices.length; idx++) {
    const rLineIdx = ratingIndices[idx];
    const prevIdx = idx > 0 ? ratingIndices[idx - 1] : Math.max(0, rLineIdx - 20);
    const start = Math.max(prevIdx + 1, rLineIdx - 16);
    const block = lines.slice(start, rLineIdx + 1);
    const blockText = block.join(" | ");

    // Exclude Non-Runners
    if (/\bNR\s*\(\d+\)|\bNON[- ]RUNNER\b/i.test(blockText)) continue;

    // Extract OR, TS, RPR from exact line
    const rMatch = lines[rLineIdx].match(/\bOR:\s*(\d{1,3}|-)\s+TS:\s*(\d{1,3}|-)\s+RPR:\s*(\d{1,3}|-)/i);
    const orVal = rMatch && rMatch[1] !== "-" ? parseInt(rMatch[1], 10) : 0;
    const tsVal = rMatch && rMatch[2] !== "-" ? parseInt(rMatch[2], 10) : 0;
    const rprVal = rMatch && rMatch[3] !== "-" ? parseInt(rMatch[3], 10) : 0;

    // Walk backwards from rating line to extract Jockey, Trainer, Badges, Form, Saddle No, Horse Name
    let horseName = "";
    let saddleNo = null;
    let draw = null;
    let form = "";
    let jockey = "";
    let trainer = "";
    let cd = false;
    let c = false;
    let d = false;

    for (let k = rLineIdx - 1; k >= start; k--) {
      const ln = lines[k];

      const jMatch = ln.match(/\bJ:\s*([^|]+?)(?:\s+\d+\s*st\b|\s+T:|$)/i);
      if (jMatch && !jockey) jockey = jMatch[1].trim();

      const tMatch = ln.match(/\bT:\s*(?:\d+\s+)?([^|]+?)(?:\s+\d+%|$)/i);
      if (tMatch && !trainer) trainer = tMatch[1].trim();

      const tok = ln.toUpperCase();
      if (/\bCD\b|\bC\s+D\b/.test(tok)) {
        cd = true;
        c = true;
        d = true;
      } else if (tok === "C" || /^C\b/.test(tok)) {
        c = true;
      } else if (tok === "D" || /^D\b/.test(tok)) {
        d = true;
      }

      if (!form && /^(?:\/|\d|[PUFBDRO\-]){2,15}$/i.test(ln.replace(/\s+/g, "")) && !/^\d{1,2}$/.test(ln)) {
        form = ln;
      }

      if (!saddleNo && /^\d{1,2}$/.test(ln)) {
        saddleNo = parseInt(ln, 10);
      }

      if (!draw && /^\(\d{1,2}\)$/.test(ln)) {
        draw = parseInt(ln.replace(/[()]/g, ""), 10);
      }

      if (!horseName && isHorseNameCandidate(ln)) {
        // Strip country suffix & days-since-run superscript (e.g., "Captain Teague IRE 51" -> "Captain Teague")
        horseName = ln
          .replace(/\s+\d{1,3}$/, "")
          .replace(/\s+(?:IRE|FR|GB|GER|USA|ITY|SPA|AUS|NZ|CAN|JPN)\b.*$/i, "")
          .trim();
      }
    }

    if (c && d) cd = true;
    if (!horseName) continue;
    const key = horseName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const fc = forecastMap.get(key) || null;
    runners.push({
      name: horseName,
      saddleNo,
      draw,
      form,
      or: orVal,
      ts: tsVal,
      rpr: rprVal,
      cd,
      c,
      d,
      jockey,
      trainer,
      forecastOdds: fc ? fc.fractional : null,
      decimalOdds: fc ? fc.decimal : null
    });
  }

  return runners;
}

function parseRacePage(html, url) {
  const lines = htmlToLines(html);
  const urlParts = new URL(url).pathname.split("/").filter(Boolean);
  const urlCourse = (urlParts[2] || urlParts[1] || "")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  const h2Match = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  const h2Text = h2Match ? decodeEntities(h2Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  // Off time & course from <h1> (e.g., "14:15 Sandown") or <title>
  let time = "";
  const tm = `${h1Text} ${pageTitle}`.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (tm) time = `${tm[1].padStart(2, "0")}:${tm[2]}`;

  let course = urlCourse;
  const h1Course = h1Text.replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/, "").trim();
  if (h1Course && isUkIreCourse(h1Course)) {
    course = h1Course;
  }

  // Race title from <h2> or <title>
  const raceTitle = h2Text || pageTitle.split("|")[0].trim() || urlCourse;
  const headerBlob = `${pageTitle} | ${h1Text} | ${h2Text} | ${lines.slice(0, 70).join(" | ")}`;

  // Strict Handicap detection
  const isHandicap =
    /\bhandicap\b|\bhcap\b|\bnursery\b/i.test(headerBlob) ||
    /\(\s*\d{1,3}yo\+?\s+\d{1,3}-\d{2,3}\s*\)/i.test(headerBlob);

  // Strict Class detection: "(Class 3)" or "Class 3" or "Cl3"
  let raceClass = null;
  const classMatch = headerBlob.match(/\(\s*Class\s*([1-7])\s*\)|\bClass\s*([1-7])\b|\bCl\s*([1-7])\b/i);
  if (classMatch) {
    raceClass = parseInt(classMatch[1] || classMatch[2] || classMatch[3], 10);
  } else if (
    isHandicap &&
    /dundalk|curragh|leopardstown|naas|navan|fairyhouse|punchestown|galway|cork|limerick|tipperary|gowran|thurles|wexford|down|sligo|roscommon|kilbeggan|killarney|listowel|tramore|clonmel|bellewstown|ballinrobe|laytown/i.test(course)
  ) {
    const band = headerBlob.match(/\b(\d{2,3})-(\d{2,3})\b/);
    const top = band ? parseInt(band[2], 10) : 80;
    if (top >= 95) raceClass = 2;
    else if (top >= 80) raceClass = 3;
    else if (top >= 65) raceClass = 4;
    else raceClass = 5;
  }

  // Distance
  let distanceText = "";
  let distanceFurlongs = null;
  const dm = `${h2Text} ${lines.slice(0, 65).join(" ")}`.match(
    /\b(\d+m(?:\s*\d+(?:½|\.5)?f)?(?:\s*\d+y)?|\d+(?:½|\.5)?f(?:\s*\d+y)?)\b/i
  );
  if (dm) {
    const f = parseDistanceToFurlongs(dm[1]);
    if (f && f >= 5 && f <= 36) {
      distanceText = dm[1];
      distanceFurlongs = f;
    }
  }

  // Going
  let going = "Unknown";
  const gm = headerBlob.match(/Going\s*:?\s*([A-Za-z\s,\-()]+?)(?:\||GoingStick|Rail|Weather|Surface|Partly|Cloudy|Sunny|Rain|Showers|$)/i);
  if (gm && gm[1].trim().length >= 3) {
    going = gm[1].trim();
  } else if (/\b(?:aw|all-weather|polytrack|tapeta|fibresand)\b/i.test(headerBlob)) {
    going = "Standard";
  }

  const isJumps = /\b(hurdle|chase|nh flat|bumper|steeplechase)\b/i.test(headerBlob);
  const code = isJumps ? "NH" : "Flat";

  const forecastMap = parseBettingForecast(lines);
  const runners = parseRunnersFromDom(lines, forecastMap);

  const maxTS = runners.reduce((m, r) => Math.max(m, r.ts || 0), 0);
  const maxRPR = runners.reduce((m, r) => Math.max(m, r.rpr || 0), 0);

  return {
    url,
    course,
    time,
    title: raceTitle,
    raceClass,
    isHandicap,
    code,
    distanceText,
    distanceFurlongs,
    going,
    runners,
    maxTS,
    maxRPR
  };
}

// ============================================================================
// 5. 3-STEP SELECTION & STAKING ENGINE (LOCKED CORE LOGIC)
// ============================================================================

function evaluateAndRouteRace(race) {
  if (!race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;
  if (!race.runners || race.runners.length < 5) return null;

  const runnerCount = race.runners.length;
  const f = race.distanceFurlongs;

  let requiresStayingCD = false;
  if (f !== null) {
    if (race.code === "Flat") {
      if (f < 7 && runnerCount >= 10) return null;
      if (f > 12) return null;
    } else {
      if (f < 15.5) return null;
      if (f > 24.5) requiresStayingCD = true;
    }
  }

  // Step 1: Adjusted TS Top 2 + Adjusted RPR Top 3
  const validTS = race.runners.filter((r) => r.ts > 0).sort((a, b) => b.ts - a.ts);
  const validRPR = race.runners.filter((r) => r.rpr > 0).sort((a, b) => b.rpr - a.rpr);

  if (validTS.length < 2 || validRPR.length < 2) return null;

  const top2TS = new Set(validTS.slice(0, 2).map((r) => r.name));
  const top3RPR = new Set(validRPR.slice(0, 3).map((r) => r.name));

  const step1 = race.runners.filter((r) => top2TS.has(r.name) && top3RPR.has(r.name));
  if (step1.length === 0) return null;

  // Step 2: Course / Distance suitability audit
  const audited = step1.filter((r) => {
    const hasCD = r.cd || (r.c && r.d);
    if (requiresStayingCD && !hasCD) return false;
    return r.cd || r.c || r.d;
  });

  if (audited.length === 0) return null;

  audited.sort((a, b) => (b.ts + b.rpr) - (a.ts + a.rpr));
  const pick = audited[0];

  const isGold = Boolean(pick.cd || (pick.c && pick.d));
  const tier = isGold ? "GOLD STAR" : "SILVER (NEXT BEST)";

  let stakeAdvice = "";
  let betType = "WIN";
  let placeEligible = false;

  if (runnerCount >= 5 && runnerCount <= 7) {
    betType = "WIN ONLY";
    stakeAdvice = isGold ? "1.5 pts Win" : "1.0 pt Win";
    placeEligible = false;
  } else if (runnerCount === 8 || runnerCount === 9) {
    betType = "EACH-WAY (3 Places 1/5)";
    stakeAdvice = isGold ? "1.0 pt Each-Way" : "0.75 pt Each-Way";
    placeEligible = true;
  } else if (runnerCount === 10 || runnerCount === 11) {
    betType = "EACH-WAY (3 Places 1/5)";
    stakeAdvice = isGold ? "1.0 pt Each-Way" : "0.75 pt Each-Way";
    placeEligible = true;
  } else if (runnerCount >= 12 && runnerCount <= 15) {
    betType = "EACH-WAY (3-4 Places 1/5)";
    stakeAdvice = isGold ? "1.0 pt Each-Way" : "0.75 pt Each-Way";
    placeEligible = true;
  } else if (runnerCount >= 16) {
    betType = "EACH-WAY (4 Places 1/5)";
    stakeAdvice = isGold ? "1.0 pt Each-Way" : "0.75 pt Each-Way";
    placeEligible = true;
  }

  return {
    race,
    pick,
    tier,
    isGold,
    betType,
    stakeAdvice,
    placeEligible,
    runnerCount
  };
}

// ============================================================================
// 6. CLAUDE FORMATTING (ARTHUR VANCE PERSONA)
// ============================================================================

async function generateArthurVanceWriteup(selection) {
  const { race, pick, tier, betType, stakeAdvice, runnerCount } = selection;

  const fallbackText =
    `🏇 𝗔𝗥𝗧𝗛𝗨𝗥 𝗩𝗔𝗡𝗖𝗘 — ${tier}\n` +
    `📍 ${race.time} ${race.course} (${race.title})\n` +
    `🐎 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡: ${pick.name} (${pick.forecastOdds || "BSP"})\n` +
    `📊 𝗥𝗔𝗧𝗜𝗡𝗚𝗦: OR ${pick.or || "-"} | TS ${pick.ts} | RPR ${pick.rpr} (${pick.cd ? "CD" : pick.c ? "C" : "D"})\n` +
    `💰 𝗦𝗧𝗔𝗞𝗜𝗡𝗚: ${stakeAdvice} — ${betType} (${runnerCount} runners)\n` +
    `📝 𝗔𝗡𝗔𝗟𝗬𝗦𝗜𝗦: Stands out on combined Topspeed and Racing Post Ratings in this Class ${race.raceClass} handicap with proven course and distance credentials.`;

  if (!ANTHROPIC_API_KEY) return fallbackText;

  const prompt = `You are Arthur Vance, senior form expert and creator of the Gold Star & Place-Only mathematical racing engines at Love To Bet (lovetobetracing.com).
Write a crisp, authoritative Telegram betting alert for the following verified selection using Unicode Mathematical Sans-Serif Bold inline headers (e.g., 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡:, 𝗥𝗔𝗧𝗜𝗡𝗚𝗦:, 𝗦𝗧𝗔𝗞𝗜𝗡𝗚:, 𝗙𝗢𝗥𝗠 𝗔𝗡𝗗 𝗩𝗔𝗟𝗨𝗘:).
Keep it under 140 words, punchy, confident, and free of markdown asterisks (**).

Race: ${race.time} ${race.course} — ${race.title} (Class ${race.raceClass}, ${race.distanceText}, Going: ${race.going}, ${runnerCount} runners)
Tier: ${tier}
Horse: ${pick.name} (Jockey: ${pick.jockey || "TBC"}, Trainer: ${pick.trainer || "TBC"})
Official Rating: ${pick.or || "N/A"} | Topspeed (TS): ${pick.ts} | Racing Post Rating (RPR): ${pick.rpr}
Course/Distance Badges: ${pick.cd ? "CD" : pick.c ? "C" : pick.d ? "D" : "None"}
Forecast Price: ${pick.forecastOdds || "Market / BSP"}
Recommended Bet: ${stakeAdvice} (${betType})`;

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
        max_tokens: 450,
        messages: [{ role: "user", content: prompt }]
      })
    });
    if (!res.ok) return fallbackText;
    const data = await res.json();
    return data?.content?.[0]?.text?.trim() || fallbackText;
  } catch {
    return fallbackText;
  }
}

// ============================================================================
// 7. TELEGRAM DISPATCHER
// ============================================================================

async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  if (DRY_RUN) {
    console.log(`[DRY_RUN] Would send to ${chatId}:\n${text}\n`);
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
// 8. MAIN EXECUTION PIPELINE
// ============================================================================

async function main() {
  const dateISO = getTargetDateISO();
  const raceUrls = await fetchTodaysRacecards(dateISO);

  const parsedRaces = await runStaggeredPool(
    raceUrls,
    CONCURRENCY,
    STAGGER_MS,
    async (url) => {
      try {
        const html = await fetchHtml(url);
        const race = parseRacePage(html, url);
        console.log(
          `Parsed ${race.course} ${race.time}: class=${race.raceClass}, hcap=${race.isHandicap}, runners=${race.runners.length}, maxTS=${race.maxTS}, maxRPR=${race.maxRPR}`
        );
        return race;
      } catch (err) {
        console.error(`Error parsing ${url}: ${err.message}`);
        return null;
      }
    }
  );

  const validRaces = parsedRaces.filter(Boolean);
  const qualified = [];

  for (const race of validRaces) {
    const evaluation = evaluateAndRouteRace(race);
    if (evaluation) qualified.push(evaluation);
  }

  qualified.sort((a, b) => {
    if (a.isGold !== b.isGold) return a.isGold ? -1 : 1;
    return (b.pick.ts + b.pick.rpr) - (a.pick.ts + a.pick.rpr);
  });

  const previews = [];

  for (let i = 0; i < qualified.length; i++) {
    const sel = qualified[i];
    const message = await generateArthurVanceWriteup(sel);
    previews.push({
      course: sel.race.course,
      time: sel.race.time,
      horse: sel.pick.name,
      tier: sel.tier,
      message
    });

    await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, message);

    if (sel.placeEligible) {
      const placeMsg =
        `🎯 𝗣𝗟𝗔𝗖𝗘-𝗢𝗡𝗟𝗬 𝗣𝗥𝗢 (𝗕𝗦𝗣)\n` +
        `📍 ${sel.race.time} ${sel.race.course} (${sel.runnerCount} runners)\n` +
        `🐎 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡: ${sel.pick.name} — Place Market (Betfair SP)\n` +
        `📊 𝗥𝗔𝗧𝗜𝗡𝗚𝗦: TS ${sel.pick.ts} | RPR ${sel.pick.rpr}`;
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, placeMsg);
    }

    if (i === 0 && isSaturdayUK(dateISO)) {
      const freeMsg =
        `🔥 𝗙𝗥𝗘𝗘 𝗦𝗔𝗧𝗨𝗥𝗗𝗔𝗬 𝗧𝗘𝗔𝗦𝗘𝗥 — 𝗟𝗢𝗩𝗘 𝗧𝗢 𝗕𝗘𝗧\n\n` +
        `${message}\n\n` +
        `🔓 Want every Gold Star & Place-Only Pro selection? Join VIP at lovetobetracing.com`;
      await sendTelegramMessage(TELEGRAM_FREE_CHAT_ID, freeMsg);
    }
  }

  console.log(
    JSON.stringify(
      {
        date: dateISO,
        dryRun: DRY_RUN,
        racesScanned: validRaces.length,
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
