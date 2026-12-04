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
  "DISTANCE", "CLASS", "PRIZE", "TV", "STALLS", "SHOW ALL", "HIDE ALL"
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
    // Expected: /racecards/{courseId}/{course-slug}/{YYYY-MM-DD}/{raceId}
    if (parts[0] !== "racecards") return false;
    if (parts.length < 5) return false;
    const urlDate = parts[3];
    if (urlDate !== dateISO) return false;
    const raceId = parts[4];
    if (!/^\d+$/.test(raceId)) return false;

    const course1 = normalizeCourseSlug(parts[1]);
    const course2 = normalizeCourseSlug(parts[2]);
    return UK_IRE_COURSES.has(course1) || UK_IRE_COURSES.has(course2);
  } catch {
    return false;
  }
}

function extractRaceUrlsFromHtml(html, dateISO) {
  const found = new Set();
  // Unescape JSON slashes so embedded Next.js script payloads are also matched
  const unescaped = String(html || "").replace(/\\\//g, "/");

  // 1. Absolute URLs
  const absRegex = new RegExp("https?:\\/\\/(?:www\\.)?racingpost\\.com\\/racecards\\/[^\\s\"'<>\\\\]+", "gi");
  let m;
  while ((m = absRegex.exec(unescaped)) !== null) {
    const clean = m[0].split("#")[0].split("?")[0].replace(/\/$/, "");
    if (isUkOrIreRaceUrl(clean, dateISO)) {
      found.add(clean);
    }
  }

  // 2. Relative /racecards/{id}/{course}/{date}/{raceId} paths in DOM or JSON
  const pathRegex = new RegExp("(\\/racecards\\/\\d+\\/[a-z0-9-]+\\/" + dateISO + "\\/\\d+)", "gi");
  while ((m = pathRegex.exec(unescaped)) !== null) {
    const full = `https://www.racingpost.com${m[1]}`;
    if (isUkOrIreRaceUrl(full, dateISO)) {
      found.add(full);
    }
  }

  return Array.from(found);
}

function extractMeetingHubUrlsFromHtml(html, dateISO) {
  const hubs = new Set();
  const unescaped = String(html || "").replace(/\\\//g, "/");
  const hubRegex = new RegExp("(\\/racecards\\/\\d+\\/[a-z0-9-]+\\/" + dateISO + ")(?=[\"'?#\\s<])", "gi");
  let m;
  while ((m = hubRegex.exec(unescaped)) !== null) {
    const parts = m[1].split("/").filter(Boolean);
    const course = normalizeCourseSlug(parts[2]);
    if (UK_IRE_COURSES.has(course)) {
      hubs.add(`https://www.racingpost.com${m[1]}`);
    }
  }
  return Array.from(hubs);
}

async function fetchTodaysRacecards(dateISO) {
  const indexUrls = [
    `https://www.racingpost.com/racecards/${dateISO}`,
    "https://www.racingpost.com/racecards"
  ];

  const discovered = new Set();
  const meetingHubs = new Set();

  for (const idxUrl of indexUrls) {
    console.log(`Fetching index: ${idxUrl}`);
    try {
      const html = await fetchViaScraperAPI(idxUrl, true);
      extractRaceUrlsFromHtml(html, dateISO).forEach((u) => discovered.add(u));
      extractMeetingHubUrlsFromHtml(html, dateISO).forEach((h) => meetingHubs.add(h));
      if (discovered.size >= 15) {
        break;
      }
    } catch (err) {
      console.error(`Index fetch warning (${idxUrl}): ${err.message}`);
    }
  }

  // If collapsed meetings left some courses unexpanded, fetch each meeting hub
  if (meetingHubs.size > 0) {
    const hubList = Array.from(meetingHubs);
    console.log(`Expanding ${hubList.length} UK/IRE meeting hubs...`);
    await mapWithConcurrency(hubList, FETCH_CONCURRENCY, async (hubUrl) => {
      try {
        const hubHtml = await fetchViaScraperAPI(hubUrl, true);
        extractRaceUrlsFromHtml(hubHtml, dateISO).forEach((u) => discovered.add(u));
      } catch (err) {
        console.error(`Hub fetch warning (${hubUrl}): ${err.message}`);
      }
    });
  }

  const list = Array.from(discovered);
  console.log(`Found ${list.length} UK/IRE racecard URLs for ${dateISO}`);
  return list;
}

// ============================================================================
// 4. NEXT.JS EMBEDDED PAYLOAD + RENDERED HTML DOM PARSER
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

function extractEmbeddedNextRunners(html) {
  // Racing Post Next.js App Router embeds serialized JSON in self.__next_f.push([1,"..."])
  const chunks = [];
  const pushRegex = /self\.__next_f\.push\(\[\d+,"([\s\S]*?)"\]\)/g;
  let m;
  while ((m = pushRegex.exec(html)) !== null) {
    try {
      const unescaped = JSON.parse(`"${m[1]}"`);
      chunks.push(unescaped);
    } catch {
      chunks.push(m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
    }
  }

  const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (nextDataMatch) {
    chunks.push(nextDataMatch[1]);
  }

  const combined = chunks.join("\n");
  if (!combined) return null;

  // Extract metadata hints from embedded JSON
  const meta = {
    title: null,
    raceClass: null,
    distanceText: null,
    distanceFurlongs: null,
    going: null,
    isHandicap: null
  };

  const titleM = combined.match(/"(?:raceTitle|race_title|title)"\s*:\s*"([^"]{8,140})"/i);
  if (titleM) meta.title = titleM[1];

  const classM = combined.match(/"(?:raceClass|race_class|class)"\s*:\s*"?(?:Class\s*)?([1-7])"?/i);
  if (classM) meta.raceClass = parseInt(classM[1], 10);

  const distM = combined.match(/"(?:distance|distanceText|distance_text)"\s*:\s*"([^"]{2,20})"/i);
  if (distM) {
    meta.distanceText = distM[1];
    meta.distanceFurlongs = parseDistanceToFurlongs(distM[1]);
  }

  const distFM = combined.match(/"(?:distanceFurlongs|distance_furlongs|furlongs)"\s*:\s*(\d+(?:\.\d+)?)/i);
  if (distFM && !meta.distanceFurlongs) {
    meta.distanceFurlongs = parseFloat(distFM[1]);
  }

  const goingM = combined.match(/"(?:going|goingDescription|going_description)"\s*:\s*"([^"]{3,60})"/i);
  if (goingM) meta.going = goingM[1];

  // Extract runners array if present in JSON
  const runnersArrRegex = /"runners"\s*:\s*(\[[\s\S]{50,150000}?\])\s*[,}]/g;
  let bestRunners = [];

  while ((m = runnersArrRegex.exec(combined)) !== null) {
    try {
      const arr = JSON.parse(m[1]);
      if (!Array.isArray(arr) || arr.length === 0) continue;

      const parsed = [];
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        const nonRunner = Boolean(
          item.nonRunner || item.non_runner || item.isNonRunner ||
          String(item.status || "").toUpperCase() === "NR"
        );
        if (nonRunner) continue;

        const name = String(
          item.horseName || item.horse_name || item.name || item.horse?.name || ""
        ).replace(/\s*\([A-Z]{2,3}\)\s*$/, "").trim();
        if (!name || name.length < 2) continue;

        const orVal = Number(item.officialRating ?? item.official_rating ?? item.or ?? 0) || 0;
        const tsVal = Number(item.topspeed ?? item.topSpeed ?? item.ts ?? 0) || 0;
        const rprVal = Number(item.rpr ?? item.racingPostRating ?? item.racing_post_rating ?? 0) || 0;

        const cdFlag = Boolean(item.cd || item.courseDistanceWinner || item.course_distance_winner);
        const cFlag = Boolean(item.c || item.courseWinner || item.course_winner || cdFlag);
        const dFlag = Boolean(item.d || item.distanceWinner || item.distance_winner || cdFlag);

        const jockey = String(
          item.jockeyName || item.jockey_name || item.jockey?.name || item.jockey || ""
        ).trim();
        const trainer = String(
          item.trainerName || item.trainer_name || item.trainer?.name || item.trainer || ""
        ).trim();

        const fcOdds = item.forecastPrice || item.forecast_price || item.odds || null;

        parsed.push({
          name,
          saddleNo: Number(item.saddleClothNumber ?? item.saddle_cloth_number ?? item.clothNumber ?? 0) || null,
          draw: Number(item.draw ?? item.stall ?? 0) || null,
          form: String(item.form ?? item.formFigures ?? item.form_figures ?? "").trim(),
          age: Number(item.age ?? 0) || null,
          weightLbs: Number(item.weightLbs ?? item.weight_lbs ?? 0) || null,
          or: orVal,
          ts: tsVal,
          rpr: rprVal,
          cd: cdFlag || (cFlag && dFlag),
          c: cFlag,
          d: dFlag,
          jockey,
          trainer,
          forecastOdds: fcOdds ? String(fcOdds) : null,
          decimalOdds: fcOdds ? fractionalToDecimal(String(fcOdds)) : null
        });
      }

      if (parsed.length > bestRunners.length) {
        bestRunners = parsed;
      }
    } catch {
      // Ignore partial JSON slices
    }
  }

  return { meta, runners: bestRunners, rawChunksText: combined };
}

function parseBettingForecast(lines) {
  const forecastMap = new Map();
  const fullText = lines.join(" ");
  const bfMatch = fullText.match(/Betting Forecast\s*:?\s*([\s\S]{10,600}?)(?:Verdict|Spotlight|Postdata|Key Stats|Timeform|18\+|$)/i);
  if (!bfMatch) return forecastMap;

  const segment = bfMatch[1];
  const itemRegex = /\b(Evs|Evens|\d+\/\d+)\s+([A-Za-z0-9'’.\-\s]{2,35}?)(?=,|\s+\d+\/\d+|\s+Evs|\s+Evens|$)/gi;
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

function extractInlineOrNextNumber(lines, startIdx, endIdx, labelRegex) {
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i];
    const inline = line.match(new RegExp(`${labelRegex.source}\\s*:?\\s*(\\d{2,3})\\b`, "i"));
    if (inline) {
      return parseInt(inline[1], 10);
    }
    if (new RegExp(`^${labelRegex.source}\\s*:?$`, "i").test(line) && i + 1 < endIdx) {
      const nextLine = lines[i + 1].trim();
      if (/^\d{2,3}$/.test(nextLine)) {
        return parseInt(nextLine, 10);
      }
    }
  }
  return 0;
}

function isLikelyHorseName(line) {
  if (!line || line.length < 2 || line.length > 36) return false;
  const upper = line.toUpperCase();
  if (NOISE_LABELS.has(upper)) return false;
  if (/^(OR|TS|RPR|J:|T:|CD|C|D|NR|BF|TV|RTV|ATR|ITV)\b/i.test(line)) return false;
  if (/^\d/.test(line)) return false;
  if (/[/:|]/.test(line)) return false;
  if (/\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|class|going|furlongs|runners|forecast|sign up|log in|free bets)\b/i.test(line)) return false;
  return /^[A-Za-z][A-Za-z0-9'’.\-\s]+$/.test(line);
}

function parseRunnersFromDomLines(lines, forecastMap) {
  const runners = [];
  const seenNames = new Set();

  // Anchor on either "J:" lines OR "OR" / "TS" / "RPR" rating lines
  const anchorIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^J:\s*\S+/i.test(lines[i]) || /^(?:OR|TS|RPR)\s*:?\s*(?:\d{2,3}|-)$/i.test(lines[i])) {
      // Avoid clustering multiple anchors within 4 lines of the same runner
      if (anchorIndices.length === 0 || i - anchorIndices[anchorIndices.length - 1] > 4) {
        anchorIndices.push(i);
      }
    }
  }

  for (let a = 0; a < anchorIndices.length; a++) {
    const anchorIdx = anchorIndices[a];
    const prevAnchor = a > 0 ? anchorIndices[a - 1] : Math.max(0, anchorIdx - 18);
    const nextAnchor = a + 1 < anchorIndices.length ? anchorIndices[a + 1] : Math.min(lines.length, anchorIdx + 18);

    const blockStart = Math.max(prevAnchor + 1, anchorIdx - 14);
    const blockEnd = Math.min(nextAnchor, anchorIdx + 14);
    const blockLines = lines.slice(blockStart, blockEnd);
    const blockText = blockLines.join(" | ");

    if (/\bNR\s*\(\d+\)|\bNON[- ]RUNNER\b/i.test(blockText)) {
      continue;
    }

    let horseName = "";
    let saddleNo = null;
    let draw = null;
    let form = "";

    for (let k = anchorIdx; k >= blockStart; k--) {
      const candidate = lines[k];
      if (!horseName && isLikelyHorseName(candidate)) {
        horseName = candidate.replace(/\s*\([A-Z]{2,3}\)\s*$/, "").trim();
        continue;
      }
      if (!saddleNo && /^\d{1,2}$/.test(candidate)) {
        saddleNo = parseInt(candidate, 10);
      }
      if (!draw && /^\(\d{1,2}\)$/.test(candidate)) {
        draw = parseInt(candidate.replace(/[()]/g, ""), 10);
      }
      if (!form && /^[0-9PUFBDRO\/\-]{2,12}$/i.test(candidate) && !/^\d{1,2}$/.test(candidate)) {
        form = candidate;
      }
    }

    if (!horseName) continue;
    const normKey = horseName.toLowerCase();
    if (seenNames.has(normKey)) continue;
    seenNames.add(normKey);

    let jockey = "";
    let trainer = "";
    for (let k = blockStart; k < blockEnd; k++) {
      if (!jockey && /^J:\s*\S+/i.test(lines[k])) {
        jockey = lines[k].replace(/^J:\s*/i, "").trim();
      }
      if (!trainer && /^T:\s*\S+/i.test(lines[k])) {
        trainer = lines[k].replace(/^T:\s*/i, "").trim();
      }
    }

    const orVal = extractInlineOrNextNumber(lines, blockStart, blockEnd, /\bOR\b/);
    const tsVal = extractInlineOrNextNumber(lines, blockStart, blockEnd, /\bTS\b/);
    const rprVal = extractInlineOrNextNumber(lines, blockStart, blockEnd, /\bRPR\b/);

    let cd = false;
    let c = false;
    let d = false;
    for (let k = blockStart; k < blockEnd; k++) {
      const tok = lines[k].trim().toUpperCase();
      if (tok === "CD" || tok === "C D") {
        cd = true;
        c = true;
        d = true;
      } else if (tok === "C") {
        c = true;
      } else if (tok === "D") {
        d = true;
      }
    }
    if (c && d) cd = true;

    const fc = forecastMap.get(normKey) || null;

    runners.push({
      name: horseName,
      saddleNo,
      draw,
      form,
      age: null,
      weightLbs: null,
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
  const embedded = extractEmbeddedNextRunners(html);

  const urlParts = new URL(url).pathname.split("/").filter(Boolean);
  const urlCourse = (urlParts[2] || urlParts[1] || "")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  const urlSlug = (urlParts[5] || "").replace(/-/g, " ");

  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitleTag = titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, " ").trim() : "";

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  // Off time
  let time = "";
  const timeMatch = `${pageTitleTag} ${h1Text} ${lines.slice(0, 45).join(" ")}`.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (timeMatch) {
    time = `${timeMatch[1].padStart(2, "0")}:${timeMatch[2]}`;
  }

  // Course name
  let course = urlCourse;
  for (const line of lines.slice(0, 35)) {
    const norm = normalizeCourseSlug(line);
    if (UK_IRE_COURSES.has(norm)) {
      course = line.replace(/\s+/g, " ").trim();
      break;
    }
  }

  // Race title
  let raceTitle = embedded?.meta?.title || h1Text || pageTitleTag.split("|")[0].trim() || urlSlug;
  for (const line of lines.slice(0, 65)) {
    if (
      line.length > 12 &&
      line.length < 140 &&
      /\b(handicap|hurdle|chase|stakes|maiden|novice|juvenile|nursery|bumper|flat|allowance)\b/i.test(line)
    ) {
      raceTitle = line;
      break;
    }
  }

  const embeddedSnippet = embedded?.rawChunksText ? embedded.rawChunksText.slice(0, 4000) : "";
  const headerWindow = `${pageTitleTag} | ${h1Text} | ${raceTitle} | ${urlSlug} | ${lines.slice(0, 80).join(" | ")} | ${embeddedSnippet}`;

  // Handicap check
  const isHandicap =
    /\bhandicap\b|\bhcap\b|\bnursery\b/i.test(headerWindow) ||
    /\(\s*\d{1,3}yo\+?\s+\d{1,3}-\d{2,3}\s*\)/i.test(headerWindow);

  // Class extraction
  let raceClass = embedded?.meta?.raceClass || null;
  const classMatch = headerWindow.match(/\b(?:Class|Cl)\s*([1-7])\b/i);
  if (classMatch) {
    raceClass = parseInt(classMatch[1], 10);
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

  // Distance extraction
  let distanceText = embedded?.meta?.distanceText || "";
  let distanceFurlongs = embedded?.meta?.distanceFurlongs || null;
  if (!distanceFurlongs) {
    const distRegex = /\b(\d+m(?:\s*\d+(?:½|\.5)?f)?(?:\s*\d+y)?|\d+(?:½|\.5)?f(?:\s*\d+y)?)\b/i;
    for (const line of lines.slice(0, 80)) {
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
  }

  // Going extraction
  let going = embedded?.meta?.going || "Unknown";
  if (going === "Unknown") {
    const goingMatch = headerWindow.match(/Going\s*:?\s*([A-Za-z\s,\-()]+?)(?:\||GoingStick|Rail|Weather|Surface|Class|Cl\d|$)/i);
    if (goingMatch && goingMatch[1].trim().length >= 3) {
      going = goingMatch[1].trim();
    } else if (/\b(?:aw|all-weather|polytrack|tapeta|fibresand)\b/i.test(headerWindow)) {
      going = "Standard";
    }
  }

  const isJumps = /\b(hurdle|chase|nh flat|bumper|steeplechase)\b/i.test(headerWindow);
  const code = isJumps ? "NH" : "Flat";

  const forecastMap = parseBettingForecast(lines);
  let runners = embedded?.runners && embedded.runners.length > 0
    ? embedded.runners
    : parseRunnersFromDomLines(lines, forecastMap);

  // Enrich embedded runners with forecast odds if missing
  if (runners.length > 0 && forecastMap.size > 0) {
    runners = runners.map((r) => {
      if (r.forecastOdds) return r;
      const fc = forecastMap.get(r.name.toLowerCase());
      return fc ? { ...r, forecastOdds: fc.fractional, decimalOdds: fc.decimal } : r;
    });
  }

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
    maxRPR,
    _diagLines: lines
  };
}

// ============================================================================
// 5. 3-STEP SELECTION & STAKING ENGINE (LOCKED CORE LOGIC)
// ============================================================================

function evaluateAndRouteRace(race) {
  // Gate 1: Class 1-4 Handicaps with 5+ active runners
  if (!race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;
  if (!race.runners || race.runners.length < 5) return null;

  const runnerCount = race.runners.length;
  const f = race.distanceFurlongs;

  // Distance Rules:
  // - Flat: 7f to 1m4f (7f - 12f), or <7f sprints ONLY if <10 runners
  // - NH: 2m to 3m (16f - 24f), or >3m staying ONLY if selection holds CD or C+D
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

  // Step 1 Precedence: Adjusted TS Top 2 + Adjusted RPR Top 3
  const validTS = race.runners.filter((r) => r.ts > 0).sort((a, b) => b.ts - a.ts);
  const validRPR = race.runners.filter((r) => r.rpr > 0).sort((a, b) => b.rpr - a.rpr);

  if (validTS.length < 2 || validRPR.length < 2) return null;

  const top2TS = new Set(validTS.slice(0, 2).map((r) => r.name));
  const top3RPR = new Set(validRPR.slice(0, 3).map((r) => r.name));

  const step1Candidates = race.runners.filter(
    (r) => top2TS.has(r.name) && top3RPR.has(r.name)
  );

  if (step1Candidates.length === 0) return null;

  // Step 2 Audit: Course/Distance suitability (CD or C+D)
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
  let printedZeroDiag = false;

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
        } else if (!printedZeroDiag && race.runners.length === 0) {
          printedZeroDiag = true;
          const midStart = Math.min(40, Math.floor(race._diagLines.length / 3));
          console.log(
            `[Zero-runner diagnostic] url=${url} | bytes=${html.length} | midLines=${JSON.stringify(race._diagLines.slice(midStart, midStart + 25))}`
          );
        }

        delete race._diagLines;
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

    // 1. All qualified tips -> VIP Channel
    await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, message);

    // 2. Place-eligible (8+ runners) -> Place-Only Pro Channel
    if (sel.placeEligible) {
      const placeMsg =
        `🎯 𝗣𝗟𝗔𝗖𝗘-𝗢𝗡𝗟𝗬 𝗣𝗥𝗢 (𝗕𝗦𝗣)\n` +
        `📍 ${sel.race.time} ${sel.race.course} (${sel.runnerCount} runners)\n` +
        `🐎 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡: ${sel.pick.name} — Place Market (Betfair SP)\n` +
        `📊 𝗥𝗔𝗧𝗜𝗡𝗚𝗦: TS ${sel.pick.ts} | RPR ${sel.pick.rpr}`;
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, placeMsg);
    }

    // 3. Saturday Free Teaser -> First top selection on Saturdays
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
