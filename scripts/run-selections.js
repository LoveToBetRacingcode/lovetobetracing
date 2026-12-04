// scripts/run-selections.js
// Love To Bet — Automated Daily Racing Tips Bot (Alistair / Arthur Vance Engine)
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

const FETCH_CONCURRENCY = 5;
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

const NOISE_LABELS = new Set([
  "HORSE", "JOCKEY", "TRAINER", "AGE", "WGT", "WEIGHT", "OR", "TS", "RPR",
  "FORM", "NO", "DRAW", "ODDS", "SP", "TIP", "VERDICT", "SILKS", "CARD",
  "RACECARD", "NON-RUNNERS", "NON RUNNERS", "BETTING FORECAST", "GOING",
  "DISTANCE", "CLASS", "PRIZE", "TV", "STALLS", "SHOW ALL", "HIDE ALL",
  "QUOTE", "MY NOTES", "SPOTLIGHT", "EXCLUDE", "SHOW CONTROLS", "BEST ODDS",
  "SELECT", "BOOKMAKER", "SORT BY ODDS", "ODDS COMPARISON", "LIVE", "NEWSPAPER",
  "SMART STATS", "COMPACT", "SETTINGS", "ST LB"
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

function isSaturdayUK(dateISO) {
  const dt = new Date(`${dateISO}T12:00:00Z`);
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short"
  }).format(dt);
  return weekday.toLowerCase().startsWith("sat");
}

// ============================================================================
// 2. SCRAPERAPI FETCHING WITH RETRY & PARALLEL BATCHING
// ============================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchViaScraperAPI(targetUrl, render = true) {
  if (!SCRAPER_API_KEY) {
    throw new Error("Missing SCRAPER_API_KEY environment variable");
  }

  const apiUrl = new URL("https://api.scraperapi.com/");
  apiUrl.searchParams.set("api_key", SCRAPER_API_KEY);
  apiUrl.searchParams.set("url", targetUrl);
  apiUrl.searchParams.set("country_code", "uk");
  if (render) {
    apiUrl.searchParams.set("render", "true");
  }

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
      if (!html || html.length < 500) {
        lastErr = new Error(`Empty/short response (${html ? html.length : 0} bytes) on ${targetUrl}`);
        await sleep(1500 * attempt);
        continue;
      }

      return html;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES) {
        await sleep(1500 * attempt);
      }
    }
  }

  throw lastErr || new Error(`Failed fetching ${targetUrl}`);
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

// ============================================================================
// 3. MEETING & RACECARD URL DISCOVERY (UK & IRELAND)
// ============================================================================

function normalizeCourseSlug(slug) {
  return String(slug || "")
    .toLowerCase()
    .replace(/-/g, " ")
    .replace(/\(aw\)/g, "")
    .replace(/\(ire\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isUkOrIreRaceUrl(urlStr, dateISO) {
  try {
    const u = new URL(urlStr);
    if (!u.hostname.endsWith("racingpost.com")) return false;
    const parts = u.pathname.split("/").filter(Boolean);
    // /racecards/{courseId}/{course-slug}/{YYYY-MM-DD}/{raceId}
    if (parts[0] !== "racecards" || parts.length < 5) return false;
    if (parts[3] !== dateISO) return false;
    if (!/^\d+$/.test(parts[4])) return false;

    const course1 = normalizeCourseSlug(parts[1]);
    const course2 = normalizeCourseSlug(parts[2]);
    return UK_IRE_COURSES.has(course1) || UK_IRE_COURSES.has(course2);
  } catch {
    return false;
  }
}

function isUkOrIreMeetingHubUrl(urlStr, dateISO) {
  try {
    const u = new URL(urlStr);
    if (!u.hostname.endsWith("racingpost.com")) return false;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] !== "racecards") return false;
    // Pattern A: /racecards/{courseId}/{course-slug}/{YYYY-MM-DD}
    if (parts.length === 4 && parts[3] === dateISO) {
      return UK_IRE_COURSES.has(normalizeCourseSlug(parts[2]));
    }
    // Pattern B: /racecards/{course-slug}
    if (parts.length === 2) {
      return UK_IRE_COURSES.has(normalizeCourseSlug(parts[1]));
    }
    return false;
  } catch {
    return false;
  }
}

function extractUrlsFromHtml(html, dateISO) {
  const raceUrls = new Set();
  const meetingUrls = new Set();

  const normalizedHtml = String(html || "").replace(/\\\//g, "/");

  const absRegex = new RegExp("https?:\\/\\/(?:www\\.)?racingpost\\.com\\/racecards\\/[^\\s\"'<>\\\\]+", "gi");
  let m;
  while ((m = absRegex.exec(normalizedHtml)) !== null) {
    const clean = m[0].split("#")[0].split("?")[0].replace(/\/$/, "");
    if (isUkOrIreRaceUrl(clean, dateISO)) raceUrls.add(clean);
    else if (isUkOrIreMeetingHubUrl(clean, dateISO)) meetingUrls.add(clean);
  }

  const relRegex = new RegExp("[\"'](\\/racecards\\/[^\"'#?\\\\]+)[\"']", "gi");
  while ((m = relRegex.exec(normalizedHtml)) !== null) {
    const full = `https://www.racingpost.com${m[1].replace(/\/$/, "")}`;
    if (isUkOrIreRaceUrl(full, dateISO)) raceUrls.add(full);
    else if (isUkOrIreMeetingHubUrl(full, dateISO)) meetingUrls.add(full);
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

  const discoveredRaces = new Set();
  const discoveredMeetings = new Set();

  for (const idxUrl of indexUrls) {
    console.log(`Fetching index: ${idxUrl}`);
    try {
      const html = await fetchViaScraperAPI(idxUrl, true);
      const { raceUrls, meetingUrls } = extractUrlsFromHtml(html, dateISO);
      raceUrls.forEach((u) => discoveredRaces.add(u));
      meetingUrls.forEach((u) => discoveredMeetings.add(u));
      if (discoveredRaces.size > 0 || discoveredMeetings.size > 0) {
        break;
      }
    } catch (err) {
      console.error(`Index fetch warning (${idxUrl}): ${err.message}`);
    }
  }

  // Expand any collapsed UK/IRE meeting hubs
  const representedCourses = new Set();
  for (const rUrl of discoveredRaces) {
    const parts = new URL(rUrl).pathname.split("/").filter(Boolean);
    representedCourses.add(normalizeCourseSlug(parts[2]));
  }

  const missingMeetingHubs = Array.from(discoveredMeetings).filter((mUrl) => {
    const parts = new URL(mUrl).pathname.split("/").filter(Boolean);
    const cSlug = parts.length === 4 ? normalizeCourseSlug(parts[2]) : normalizeCourseSlug(parts[1]);
    return !representedCourses.has(cSlug);
  });

  if (missingMeetingHubs.length > 0) {
    console.log(`Expanding ${missingMeetingHubs.length} additional UK/IRE meeting hubs...`);
    await mapWithConcurrency(missingMeetingHubs, FETCH_CONCURRENCY, async (mUrl) => {
      try {
        const mHtml = await fetchViaScraperAPI(mUrl, true);
        const { raceUrls } = extractUrlsFromHtml(mHtml, dateISO);
        raceUrls.forEach((u) => discoveredRaces.add(u));
      } catch (err) {
        console.error(`Meeting hub warning (${mUrl}): ${err.message}`);
      }
    });
  }

  const list = Array.from(discoveredRaces);
  console.log(`Found ${list.length} UK/IRE racecard URLs for ${dateISO}`);
  return list;
}

// ============================================================================
// 4. RENDERED HTML DOM PARSER (METADATA + RUNNERS)
// ============================================================================

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function htmlToLines(html) {
  const cleaned = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/th|\/h[1-6]|\/span|\/section|\/article|\/header)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(cleaned)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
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
  const total = miles * 8 + furlongs + yards / 220;
  return Math.round(total * 100) / 100;
}

function fractionalToDecimal(oddsStr) {
  if (!oddsStr) return null;
  const clean = String(oddsStr).trim().toUpperCase();
  if (clean === "EVS" || clean === "EVENS") return 2.0;
  const m = clean.match(/^(\d+)\s*[\/-]\s*(\d+)$/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  const den = parseFloat(m[2]);
  if (!den) return null;
  return Math.round((num / den + 1) * 100) / 100;
}

function parseBettingForecast(lines) {
  const forecastMap = new Map();
  const fullText = lines.join(" ");
  const bfMatch = fullText.match(/Betting Forecast\s*:?\s*([\s\S]{10,700}?)(?:Verdict|Spotlight|Postdata|Key Stats|Timeform|18\+|$)/i);
  if (!bfMatch) return forecastMap;

  const segment = bfMatch[1];
  const itemRegex = /\b(Evs|Evens|\d+\/\d+)\s+([A-Za-z0-9'’.\-\s]{2,35}?)(?=,|\s+\d+\/\d+|\s+Evs|\s+Evens|\.|$)/gi;
  let m;
  while ((m = itemRegex.exec(segment)) !== null) {
    const odds = m[1];
    const horse = m[2].trim().toLowerCase();
    const dec = fractionalToDecimal(odds);
    if (horse && dec) {
      forecastMap.set(horse, { fractional: odds, decimal: dec });
    }
  }
  return forecastMap;
}

function isLikelyHorseName(line) {
  if (!line || line.length < 2 || line.length > 42) return false;
  const cleaned = line.replace(/\s*\([A-Z]{2,3}\)\s*(?:\d{1,3})?$/, "").replace(/\s+[A-Z]{2,3}\s+\d{1,3}$/, "").trim();
  if (cleaned.length < 2 || cleaned.length > 35) return false;
  const upper = cleaned.toUpperCase();
  if (NOISE_LABELS.has(upper)) return false;
  if (/^(OR|TS|RPR|J:|T:|CD|C|D|NR|BF|TV|RTV|ATR|ITV)\b/i.test(cleaned)) return false;
  if (/^\d/.test(cleaned)) return false;
  if (/[/:|]/.test(cleaned)) return false;
  if (/\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|class|going|furlongs|runners|forecast|quote|spotlight|exclude|controls|bookmaker)\b/i.test(cleaned)) return false;
  return /^[A-Za-z][A-Za-z0-9'’.\-\s]+$/.test(cleaned);
}

function parseRunnersFromDomLines(lines, forecastMap) {
  const runners = [];
  const seenNames = new Set();

  // Anchor directly on Racing Post's exact inline rating line:
  // e.g. "OR: 142 TS: 97 RPR: 153" or "OR: - TS: 97 RPR: 153"
  const ratingIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/\bOR:\s*(?:\d{1,3}|-|–)\s+TS:\s*(?:\d{1,3}|-|–)\s+RPR:\s*(?:\d{1,3}|-|–)/i.test(lines[i])) {
      ratingIndices.push(i);
    }
  }

  for (let idx = 0; idx < ratingIndices.length; idx++) {
    const rLineIdx = ratingIndices[idx];
    const prevIdx = idx > 0 ? ratingIndices[idx - 1] : Math.max(0, rLineIdx - 22);
    const nextIdx = idx + 1 < ratingIndices.length ? ratingIndices[idx + 1] : Math.min(lines.length, rLineIdx + 16);

    const blockStart = Math.max(prevIdx + 1, rLineIdx - 18);
    const blockEnd = Math.min(nextIdx, rLineIdx + 12);
    const blockLines = lines.slice(blockStart, blockEnd);
    const blockText = blockLines.join(" | ");

    // Skip Non-Runners
    if (/\bNR\s*\(\d+\)|\bNON[- ]RUNNER\b/i.test(blockText)) {
      continue;
    }

    const rMatch = lines[rLineIdx].match(/\bOR:\s*(\d{1,3}|-|–)\s+TS:\s*(\d{1,3}|-|–)\s+RPR:\s*(\d{1,3}|-|–)/i);
    const orVal = rMatch && /^\d+$/.test(rMatch[1]) ? parseInt(rMatch[1], 10) : 0;
    const tsVal = rMatch && /^\d+$/.test(rMatch[2]) ? parseInt(rMatch[2], 10) : 0;
    const rprVal = rMatch && /^\d+$/.test(rMatch[3]) ? parseInt(rMatch[3], 10) : 0;

    // Scan upwards from OR/TS/RPR line to capture horse name, saddle number, draw, jockey, trainer, CD badges
    let horseName = "";
    let saddleNo = null;
    let draw = null;
    let form = "";
    let jockey = "";
    let trainer = "";
    let age = null;
    let weightLbs = null;
    let cd = false;
    let c = false;
    let d = false;

    for (let k = rLineIdx - 1; k >= blockStart; k--) {
      const line = lines[k];

      if (!jockey && /\bJ:\s*/i.test(line)) {
        jockey = line.replace(/^.*\bJ:\s*/i, "").trim();
        continue;
      }

      if (!trainer && /\bT:\s*/i.test(line)) {
        trainer = line.replace(/^.*\bT:\s*/i, "").replace(/\s+\d+%.*$/, "").trim();
        continue;
      }

      const wMatch = line.match(/\b(\d{1,2})\s*st\s*(\d{1,2})\s*lb\b|\b(\d{1,2})-(\d{1,2})\b/i);
      if (wMatch && !weightLbs) {
        const st = parseInt(wMatch[1] || wMatch[3], 10);
        const lb = parseInt(wMatch[2] || wMatch[4], 10);
        if (st >= 7 && st <= 13 && lb >= 0 && lb <= 13) {
          weightLbs = st * 14 + lb;
        }
        continue;
      }

      const ageMatch = line.match(/\b(\d{1,2})\s*yo\b/i);
      if (ageMatch && !age) {
        age = parseInt(ageMatch[1], 10);
        continue;
      }

      // Check C / D / CD badges (e.g. "CD", "C D", "C D BF", "D")
      if (/^(?:C\s*D|CD|C|D)(?:\s+BF)?$/i.test(line)) {
        const up = line.toUpperCase();
        if (up.includes("CD") || (up.includes("C") && up.includes("D"))) {
          cd = true;
          c = true;
          d = true;
        } else if (up.startsWith("C")) {
          c = true;
        } else if (up.startsWith("D")) {
          d = true;
        }
        continue;
      }

      if (!form && /^[\/0-9PUFBDRO\-\s]{2,16}$/i.test(line) && /[0-9PUFBDRO]/.test(line) && !/^\d{1,2}$/.test(line)) {
        form = line.replace(/\s+/g, "");
        continue;
      }

      if (!saddleNo && /^\d{1,2}$/.test(line)) {
        saddleNo = parseInt(line, 10);
        continue;
      }

      if (!draw && /^\(\d{1,2}\)$/.test(line)) {
        draw = parseInt(line.replace(/[()]/g, ""), 10);
        continue;
      }

      if (!horseName && isLikelyHorseName(line)) {
        horseName = line
          .replace(/\s*\([A-Z]{2,3}\)\s*(?:\d{1,3})?$/, "")
          .replace(/\s+(?:IRE|FR|GB|USA|GER|ITY|AUS|NZ|SPA|SAF|JPN|CAN|ARG|BRZ|CHI)\s*\d{0,3}$/, "")
          .trim();
      }
    }

    if (c && d) cd = true;
    if (!horseName) continue;

    const normKey = horseName.toLowerCase();
    if (seenNames.has(normKey)) continue;
    seenNames.add(normKey);

    const fc = forecastMap.get(normKey) || null;

    runners.push({
      name: horseName,
      saddleNo,
      draw,
      form,
      age,
      weightLbs,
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
  const urlSlug = (urlParts[5] || "").replace(/-/g, " ");

  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitleTag = titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, " ").trim() : "";

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  let time = "";
  const timeMatch = `${h1Text} ${pageTitleTag} ${lines.slice(0, 40).join(" ")}`.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (timeMatch) {
    time = `${timeMatch[1].padStart(2, "0")}:${timeMatch[2]}`;
  }

  let course = urlCourse;
  for (const line of lines.slice(0, 35)) {
    const norm = normalizeCourseSlug(line.replace(/^\d{1,2}:\d{2}\s+/, ""));
    if (UK_IRE_COURSES.has(norm)) {
      course = line.replace(/^\d{1,2}:\d{2}\s+/, "").replace(/\s+/g, " ").trim();
      break;
    }
  }

  // Locate the main race header block around the H1 / distance / Class line
  let raceHeaderLines = lines.slice(0, 70);
  const h1Idx = lines.findIndex((l) => l.includes(time) && l.toLowerCase().includes(course.toLowerCase()));
  if (h1Idx !== -1) {
    raceHeaderLines = lines.slice(Math.max(0, h1Idx - 2), Math.min(lines.length, h1Idx + 25));
  }

  let raceTitle = h1Text || pageTitleTag.split("|")[0].trim() || urlSlug;
  for (const line of raceHeaderLines) {
    if (
      line.length > 12 &&
      line.length < 160 &&
      /\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|nursery|bumper|flat|allowance)\b/i.test(line)
    ) {
      raceTitle = line;
      break;
    }
  }

  const headerWindow = `${pageTitleTag} | ${h1Text} | ${urlSlug} | ${raceHeaderLines.join(" | ")}`;

  const isHandicap =
    /\bhandicap\b|\bhcap\b|\bnursery\b/i.test(headerWindow) ||
    /\(\s*\d{1,3}yo\+?\s+\d{1,3}-\d{2,3}\s*\)/i.test(headerWindow);

  // Strict Class 1-7 matching from header window only (avoids matching "5th £2,010")
  let raceClass = null;
  const classMatch = headerWindow.match(/\(\s*Class\s*([1-7])\s*\)|\bClass\s*([1-7])\b|\bCl\s*([1-7])\b/i);
  if (classMatch) {
    raceClass = parseInt(classMatch[1] || classMatch[2] || classMatch[3], 10);
  } else if (
    isHandicap &&
    /dundalk|curragh|leopardstown|naas|navan|fairyhouse|punchestown|galway|cork|limerick|tipperary|gowran|thurles|wexford|down|sligo|roscommon|kilbeggan|killarney|listowel|tramore|clonmel|bellewstown|ballinrobe|laytown/i.test(course)
  ) {
    const bandMatch = headerWindow.match(/\b(\d{2,3})-(\d{2,3})\b/);
    const topBand = bandMatch ? parseInt(bandMatch[2], 10) : 80;
    if (topBand >= 95) raceClass = 2;
    else if (topBand >= 80) raceClass = 3;
    else if (topBand >= 65) raceClass = 4;
    else raceClass = 5;
  }

  let distanceText = "";
  let distanceFurlongs = null;
  const distRegex = /\b(\d+m(?:\s*\d+(?:½|\.5)?f)?(?:\s*\d+y)?|\d+(?:½|\.5)?f(?:\s*\d+y)?)\b/i;
  for (const line of raceHeaderLines) {
    const dm = line.match(distRegex);
    if (dm) {
      const parsedF = parseDistanceToFurlongs(dm[1]);
      if (parsedF && parsedF >= 5 && parsedF <= 36) {
        distanceText = dm[1];
        distanceFurlongs = parsedF;
        break;
      }
    }
  }

  let going = "Unknown";
  const goingMatch = headerWindow.match(/Going\s*:?\s*([A-Za-z\s,\-()]+?)(?:\||GoingStick|Rail|Weather|Surface|Class|Cl\d|Partly|Cloudy|Sunny|Rain|Showers|$)/i);
  if (goingMatch && goingMatch[1].trim().length >= 3) {
    going = goingMatch[1].trim();
  } else if (/\b(?:aw|all-weather|polytrack|tapeta|fibresand)\b/i.test(headerWindow)) {
    going = "Standard";
  }

  const isJumps = /\b(hurdle|chase|nh flat|bumper|steeplechase)\b/i.test(headerWindow);
  const code = isJumps ? "NH" : "Flat";

  const forecastMap = parseBettingForecast(lines);
  const runners = parseRunnersFromDomLines(lines, forecastMap);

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

  const validTS = race.runners.filter((r) => r.ts > 0).sort((a, b) => b.ts - a.ts);
  const validRPR = race.runners.filter((r) => r.rpr > 0).sort((a, b) => b.rpr - a.rpr);

  if (validTS.length < 2 || validRPR.length < 2) return null;

  const top2TS = new Set(validTS.slice(0, 2).map((r) => r.name));
  const top3RPR = new Set(validRPR.slice(0, 3).map((r) => r.name));

  const step1Candidates = race.runners.filter(
    (r) => top2TS.has(r.name) && top3RPR.has(r.name)
  );

  if (step1Candidates.length === 0) return null;

  const audited = step1Candidates.filter((r) => {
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

  if (!ANTHROPIC_API_KEY) {
    return fallbackText;
  }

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

    if (!res.ok) {
      return fallbackText;
    }

    const data = await res.json();
    const text = data?.content?.[0]?.text?.trim();
    return text || fallbackText;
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

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true
    })
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.error(`Telegram error (${chatId}): ${res.status} ${errBody}`);
  }
}

// ============================================================================
// 8. MAIN EXECUTION PIPELINE
// ============================================================================

async function main() {
  const dateISO = getTargetDateISO();
  const raceUrls = await fetchTodaysRacecards(dateISO);

  let printedDebugSample = false;

  const parsedRaces = await mapWithConcurrency(
    raceUrls,
    FETCH_CONCURRENCY,
    async (url) => {
      try {
        const html = await fetchViaScraperAPI(url, true);
        const race = parseRacePage(html, url);
        console.log(
          `Parsed ${race.course} ${race.time}: class=${race.raceClass}, hcap=${race.isHandicap}, runners=${race.runners.length}, maxTS=${race.maxTS}, maxRPR=${race.maxRPR}`
        );

        if (!printedDebugSample && race.isHandicap && race.runners.length > 0) {
          printedDebugSample = true;
          console.log(
            `[Debug sample] ${race.course} ${race.time} | title="${race.title}" | class=${race.raceClass} | hcap=${race.isHandicap} | dist=${race.distanceText} (${race.distanceFurlongs}f) | going="${race.going}" | runners=${race.runners.length} | sampleRunner=${JSON.stringify(race.runners[0])}`
          );
        }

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
    if (evaluation) {
      qualified.push(evaluation);
    }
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
