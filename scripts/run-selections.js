#!/usr/bin/env node
/**
 * Love To Bet (lovetobetracing.com) — Automated Daily Racing Tips Bot
 * ES Module compatible ("type": "module" in package.json)
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// CONFIGURATION & ENVIRONMENT
// ============================================================================
const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY || "";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID || "";
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID || "";
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID || "";

const DRY_RUN = process.env.DRY_RUN === "true" || process.argv.includes("--dry-run");
const FETCH_CONCURRENCY = Number(process.env.FETCH_CONCURRENCY || 5);
const MAX_RETRIES = 3;

const UK_IRE_COURSES = new Set([
  "aintree", "ascot", "ayr", "bangor-on-dee", "bangor", "bath", "beverley",
  "brighton", "carlisle", "cartmel", "catterick", "chelmsford", "chelmsford city",
  "cheltenham", "chepstow", "chester", "doncaster", "epsom", "epsom downs",
  "exeter", "fakenham", "ffos las", "fontwell", "fontwell park", "goodwood",
  "hamilton", "hamilton park", "haydock", "haydock park", "hereford",
  "hexham", "huntingdon", "kelso", "kempton", "kempton park", "leicester",
  "lingfield", "lingfield park", "ludlow", "market rasen", "musselburgh",
  "newbury", "newcastle", "newmarket", "newton abbot", "nottingham", "perth",
  "plumpton", "pontefract", "redcar", "ripon", "salisbury", "sandown",
  "sandown park", "sedgefield", "southwell", "stratford", "stratford-on-avon",
  "taunton", "thirsk", "uttoxeter", "warwick", "wetherby", "wincanton",
  "windsor", "wolverhampton", "worcester", "yarmouth", "great yarmouth", "york",
  // Ireland
  "ballinrobe", "bellewstown", "clonmel", "cork", "curragh", "the curragh",
  "down royal", "downpatrick", "dundalk", "fairyhouse", "galway", "gowran park",
  "kilbeggan", "killarney", "laytown", "leopardstown", "limerick", "listowel",
  "naas", "navan", "punchestown", "roscommon", "sligo", "thurles", "tipperary",
  "tramore", "wexford"
]);

// ============================================================================
// UTILITY HELPERS
// ============================================================================
function getLondonDateString() {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(new Date());
}

function getLondonDayOfWeek() {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "long",
  });
  return formatter.format(new Date());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&frac12;|½/g, ".5")
    .replace(/&frac14;|¼/g, ".25")
    .replace(/&frac34;|¾/g, ".75")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function htmlToCleanLines(html) {
  if (!html) return [];
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, "
")
    .replace(/<style[\s\S]*?<\/style>/gi, "
")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "
")
    .replace(/<!--[\s\S]*?-->/g, "
");

  text = text.replace(
    /<\/?(?:div|p|li|ul|ol|tr|td|th|h[1-6]|section|article|header|footer|br|hr|span|a|strong|b|em|small|label|button)[^>]*>/gi,
    "
"
  );
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeHtmlEntities(text);

  return text
    .split(/
?
/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
}

function extractPageTitle(html) {
  const m = html && html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim() : "(no title)";
}

function parseDistanceToFurlongs(distStr) {
  if (!distStr) return null;
  const cleaned = distStr
    .toLowerCase()
    .replace(/½/g, ".5")
    .replace(/¼/g, ".25")
    .replace(/¾/g, ".75")
    .replace(/\s+/g, "");

  let miles = 0;
  let furlongs = 0;
  let yards = 0;

  const mMatch = cleaned.match(/(\d+(?:\.\d+)?)m/);
  const fMatch = cleaned.match(/(\d+(?:\.\d+)?)f/);
  const yMatch = cleaned.match(/(\d+)y/);

  if (mMatch) miles = parseFloat(mMatch[1]);
  if (fMatch) furlongs = parseFloat(fMatch[1]);
  if (yMatch) yards = parseInt(yMatch[1], 10);

  if (!mMatch && !fMatch) return null;
  return miles * 8 + furlongs + yards / 220;
}

function normalizeCourseSlug(slug) {
  return decodeURIComponent(slug || "")
    .toLowerCase()
    .replace(/-\(aw\)|-aw|\(aw\)|\(ire\)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isUkIreCourse(courseNameOrSlug) {
  const norm = normalizeCourseSlug(courseNameOrSlug);
  if (!norm) return false;
  if (UK_IRE_COURSES.has(norm)) return true;
  for (const c of UK_IRE_COURSES) {
    if (norm === c || norm.startsWith(c + " ") || norm.endsWith(" " + c)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// SCRAPERAPI FETCH WITH RETRY & CONCURRENCY POOL
// ============================================================================
async function fetchViaScraperApi(targetUrl, { render = true, waitForSelector = null } = {}) {
  if (!SCRAPER_API_KEY) {
    throw new Error("Missing SCRAPER_API_KEY environment variable.");
  }

  const params = new URLSearchParams({
    api_key: SCRAPER_API_KEY,
    url: targetUrl,
    country_code: "uk",
    render: render ? "true" : "false",
  });

  if (render && waitForSelector) {
    params.set("wait_for_selector", waitForSelector);
  }

  const endpoint = `https://api.scraperapi.com/?${params.toString()}`;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 75000);

      const res = await fetch(endpoint, {
        method: "GET",
        signal: controller.signal,
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      clearTimeout(timeoutId);

      const text = await res.text();

      if (res.ok && text && text.length > 500) {
        return { ok: true, status: res.status, html: text };
      }

      const retryable = [429, 500, 502, 503, 504].includes(res.status) || !text || text.length <= 500;
      if (retryable && attempt < MAX_RETRIES) {
        const delay = 1500 * Math.pow(2, attempt - 1);
        await sleep(delay);
        continue;
      }

      return { ok: false, status: res.status, html: text || "" };
    } catch (err) {
      if (attempt < MAX_RETRIES) {
        const delay = 1500 * Math.pow(2, attempt - 1);
        await sleep(delay);
        continue;
      }
      return { ok: false, status: 0, html: "", error: err.message };
    }
  }

  return { ok: false, status: 0, html: "" };
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// ============================================================================
// STEP A: DISCOVER ALL UK & IRISH RACECARD URLS FOR TODAY
// ============================================================================
function extractRaceUrlsFromHtml(html, dateStr) {
  const found = new Set();
  if (!html) return found;

  // Match /racecards/<course>/<YYYY-MM-DD>/<HHMM>/<raceId>
  const regex = new RegExp(
    `(?:https?:\/\/(?:www\.)?racingpost\.com)?(\/racecards\/([a-z0-9\-()%]+)\/(${dateStr})\/(\d{4})\/(\d+))`,
    "gi"
  );

  let match;
  while ((match = regex.exec(html)) !== null) {
    const relPath = match[1];
    const courseSlug = match[2];
    if (isUkIreCourse(courseSlug)) {
      found.add(`https://www.racingpost.com${relPath}`);
    }
  }

  // Also check escaped JSON strings (e.g. \/racecards\/sandown\/2026-12-04\/1310\/901234)
  const unescaped = html.replace(/\\//g, "/");
  let match2;
  while ((match2 = regex.exec(unescaped)) !== null) {
    const relPath = match2[1];
    const courseSlug = match2[2];
    if (isUkIreCourse(courseSlug)) {
      found.add(`https://www.racingpost.com${relPath}`);
    }
  }

  return found;
}

function extractMeetingHubUrls(html, dateStr) {
  const hubs = new Set();
  if (!html) return hubs;
  const unescaped = html.replace(/\\//g, "/");
  const hubRegex = new RegExp(
    `(?:https?:\/\/(?:www\.)?racingpost\.com)?(\/racecards\/([a-z0-9\-()%]+)\/${dateStr})(?:["'\s?#<]|$)`,
    "gi"
  );
  let m;
  while ((m = hubRegex.exec(unescaped)) !== null) {
    const rel = m[1];
    const slug = m[2];
    if (isUkIreCourse(slug)) {
      hubs.add(`https://www.racingpost.com${rel}`);
    }
  }
  return hubs;
}

async function fetchTodaysRacecards(dateStr) {
  const candidateIndexUrls = [
    `https://www.racingpost.com/racecards/${dateStr}`,
    "https://www.racingpost.com/racecards",
  ];

  const allRaceUrls = new Set();
  const meetingHubs = new Set();

  for (const idxUrl of candidateIndexUrls) {
    console.log(`Fetching index: ${idxUrl}`);
    const res = await fetchViaScraperApi(idxUrl, { render: true });
    if (!res.ok) {
      console.warn(`Index fetch warning (${res.status}) for ${idxUrl}`);
      continue;
    }

    const urls = extractRaceUrlsFromHtml(res.html, dateStr);
    urls.forEach((u) => allRaceUrls.add(u));

    const hubs = extractMeetingHubUrls(res.html, dateStr);
    hubs.forEach((h) => meetingHubs.add(h));

    if (allRaceUrls.size > 0) break;
  }

  // Expand any meeting hub whose individual races weren't already captured
  const missingHubs = [...meetingHubs].filter((hubUrl) => {
    const slugMatch = hubUrl.match(/\/racecards\/([^/]+)\//);
    if (!slugMatch) return false;
    const slug = slugMatch[1];
    return ![...allRaceUrls].some((u) => u.includes(`/racecards/${slug}/`));
  });

  if (missingHubs.length > 0) {
    console.log(`Expanding ${missingHubs.length} collapsed meeting hub(s)...`);
    await runWithConcurrency(missingHubs, 3, async (hubUrl) => {
      const res = await fetchViaScraperApi(hubUrl, { render: true });
      if (res.ok) {
        const urls = extractRaceUrlsFromHtml(res.html, dateStr);
        urls.forEach((u) => allRaceUrls.add(u));
      }
    });
  }

  const sorted = [...allRaceUrls].sort();
  console.log(`Found ${sorted.length} UK/IRE racecard URLs for ${dateStr}`);
  return sorted;
}

// ============================================================================
// STEP B: PARSE RENDERED RACECARD PAGE (DOM TEXT + __NEXT_DATA__ FALLBACK)
// ============================================================================
function parseNextDataRunners(html) {
  const nextMatch = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!nextMatch) return null;

  try {
    const json = JSON.parse(nextMatch[1]);
    const pageProps = json?.props?.pageProps || {};
    const raceObj =
      pageProps.race ||
      pageProps.raceData ||
      pageProps.initialState?.race ||
      pageProps.dehydratedState?.queries?.[0]?.state?.data ||
      null;

    if (!raceObj || !Array.isArray(raceObj.runners) || raceObj.runners.length === 0) {
      return null;
    }

    const runners = raceObj.runners.map((r, idx) => {
      const isNonRunner = Boolean(r.nonRunner || r.isNonRunner || r.status === "NR");
      return {
        number: Number(r.saddleClothNumber || r.clothNumber || idx + 1),
        draw: r.draw ? Number(r.draw) : null,
        name: (r.horseName || r.name || "").trim(),
        age: r.age ? Number(r.age) : null,
        weight: r.weight || "",
        form: r.form || r.recentForm || "",
        jockey: r.jockeyName || r.jockey?.name || "",
        trainer: r.trainerName || r.trainer?.name || "",
        or: r.officialRating != null ? Number(r.officialRating) : null,
        ts: r.topspeed != null ? Number(r.topspeed) : null,
        rpr: r.rpr != null ? Number(r.rpr) : null,
        courseWinner: Boolean(r.courseWinner || r.isCourseWinner || r.cd),
        distanceWinner: Boolean(r.distanceWinner || r.isDistanceWinner || r.cd),
        cd: Boolean(r.cd || (r.courseWinner && r.distanceWinner)),
        forecastPrice: r.forecastPrice || r.odds || "",
        nonRunner: isNonRunner,
      };
    });

    return {
      course: raceObj.courseName || raceObj.course?.name || "",
      time: raceObj.raceTime || raceObj.offTime || "",
      title: raceObj.raceTitle || raceObj.title || "",
      raceClass: raceObj.raceClass ? Number(String(raceObj.raceClass).replace(/\D/g, "")) : null,
      isHandicap: /handicap|hcap/i.test(raceObj.raceTitle || raceObj.raceType || ""),
      distanceStr: raceObj.distance || raceObj.distanceFurlongs || "",
      distanceFurlongs: parseDistanceToFurlongs(String(raceObj.distance || "")),
      going: raceObj.going || "",
      surface: raceObj.surface || "",
      bettingForecast: raceObj.bettingForecast || "",
      runners,
    };
  } catch {
    return null;
  }
}

function parseRunnersFromDomLines(lines) {
  const runners = [];
  const nonRunnerNumbers = new Set();

  // Scan for explicit NR(...) declarations anywhere on page
  for (const line of lines) {
    const nrMatch = line.match(/NR\s*\(([^)]+)\)/i);
    if (nrMatch) {
      nrMatch[1]
        .split(/[,&\s]+/)
        .map((n) => parseInt(n.trim(), 10))
        .filter((n) => !Number.isNaN(n))
        .forEach((n) => nonRunnerNumbers.add(n));
    }
  }

  // Locate each runner block anchored by OR: / TS: / RPR: lines
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Check if this line or immediate neighbors contain TS / RPR / OR markers
    const isRatingLine =
      /^(?:OR|TS|RPR)\s*:?\s*(?:\d+|—|-|\*)$/i.test(line) ||
      /(?:TS|RPR|OR)\s*:?\s*\d+/i.test(line);

    if (!isRatingLine) continue;

    // Gather a window around this rating cluster to inspect one runner card
    const windowStart = Math.max(0, i - 14);
    const windowEnd = Math.min(lines.length - 1, i + 10);
    const slice = lines.slice(windowStart, windowEnd + 1);
    const joined = slice.join(" | ");

    // Extract OR, TS, RPR
    let orVal = null;
    let tsVal = null;
    let rprVal = null;

    for (let k = windowStart; k <= windowEnd; k++) {
      const l = lines[k];
      const nextL = lines[k + 1] || "";

      const mOrInline = l.match(/OR\s*:?\s*(\d{1,3})/i);
      if (mOrInline) orVal = Number(mOrInline[1]);
      else if (/^OR\s*:?$/i.test(l) && /^\d{1,3}$/.test(nextL)) orVal = Number(nextL);

      const mTsInline = l.match(/TS\s*:?\s*(\d{1,3})/i);
      if (mTsInline) tsVal = Number(mTsInline[1]);
      else if (/^TS\s*:?$/i.test(l) && /^\d{1,3}$/.test(nextL)) tsVal = Number(nextL);

      const mRprInline = l.match(/RPR\s*:?\s*(\d{1,3})/i);
      if (mRprInline) rprVal = Number(mRprInline[1]);
      else if (/^RPR\s*:?$/i.test(l) && /^\d{1,3}$/.test(nextL)) rprVal = Number(nextL);
    }

    if (tsVal === null && rprVal === null && orVal === null) continue;

    // Look backwards from i for Horse Name, Saddle Number, Form, CD/C/D badges, Jockey, Trainer
    let horseName = "";
    let saddleNum = null;
    let drawNum = null;
    let formStr = "";
    let jockey = "";
    let trainer = "";
    let hasCD = false;
    let hasC = false;
    let hasD = false;
    let isNR = false;

    for (let j = i; j >= windowStart; j--) {
      const l = lines[j];

      if (/^NR$/i.test(l) || /Non[- ]?Runner/i.test(l)) {
        isNR = true;
      }

      if (/^CD$/i.test(l)) hasCD = true;
      else if (/^C$/i.test(l)) hasC = true;
      else if (/^D$/i.test(l)) hasD = true;
      else if (/^C\s+D$/i.test(l)) {
        hasC = true;
        hasD = true;
      }

      const jMatch = l.match(/^J:\s*(.+)$/i);
      if (jMatch && !jockey) jockey = jMatch[1].trim();

      const tMatch = l.match(/^T:\s*(.+)$/i);
      if (tMatch && !trainer) trainer = tMatch[1].trim();

      // Form string: digits, -, /, P, F, U, R, B, 0 (length 1-10)
      if (!formStr && /^[0-9\-/PFURBD]{1,12}$/.test(l) && /[0-9PFU]/.test(l) && !/^\d{1,2}$/.test(l)) {
        formStr = l;
      }

      // Draw like (4)
      const drawMatch = l.match(/^\((\d{1,2})\)$/);
      if (drawMatch && drawNum === null) {
        drawNum = Number(drawMatch[1]);
      }

      // Saddle cloth number 1..40
      if (/^\d{1,2}$/.test(l) && saddleNum === null) {
        const num = Number(l);
        if (num >= 1 && num <= 40) {
          saddleNum = num;
        }
      }

      // Horse name candidate: uppercase/titlecase words, not metadata labels
      if (
        !horseName &&
        l.length >= 3 &&
        l.length <= 42 &&
        /^[A-Za-z][A-Za-z0-9'’\-\s]+$/.test(l) &&
        !/^(?:OR|TS|RPR|CD|C|D|NR|J:|T:|Age|Wgt|Form|Odds|SP|RTV|ITV|ATR|GBB|Hcap|Chase|Hurdle|Flat|Novice|Maiden|Class|Going|Timeform|Spotlight|Verdict|Betting|Forecast|Show|Hide|View|More|Less|Stats|Tips|Free|Bets)/i.test(
          l
        )
      ) {
        // Avoid grabbing jockey/trainer names if prefixed
        if (!/^J:|^T:/i.test(l)) {
          horseName = l.trim();
        }
      }
    }

    // Also check forward lines up to windowEnd for J: and T:
    for (let j = i + 1; j <= windowEnd; j++) {
      const l = lines[j];
      const jMatch = l.match(/^J:\s*(.+)$/i);
      if (jMatch && !jockey) jockey = jMatch[1].trim();
      const tMatch = l.match(/^T:\s*(.+)$/i);
      if (tMatch && !trainer) trainer = tMatch[1].trim();
      if (/^NR$/i.test(l) || /Non[- ]?Runner/i.test(l)) isNR = true;
    }

    if (!horseName) continue;

    // Deduplicate by normalized horse name
    const normName = horseName.toLowerCase();
    if (runners.some((r) => r.name.toLowerCase() === normName)) {
      // Advance i past current rating block
      while (i + 1 < lines.length && /^(?:OR|TS|RPR|\d{1,3}|—|-)$/i.test(lines[i + 1])) {
        i++;
      }
      continue;
    }

    if (saddleNum !== null && nonRunnerNumbers.has(saddleNum)) {
      isNR = true;
    }

    runners.push({
      number: saddleNum || runners.length + 1,
      draw: drawNum,
      name: horseName,
      age: null,
      weight: "",
      form: formStr,
      jockey,
      trainer,
      or: orVal,
      ts: tsVal,
      rpr: rprVal,
      courseWinner: hasC || hasCD,
      distanceWinner: hasD || hasCD,
      cd: hasCD || (hasC && hasD),
      forecastPrice: "",
      nonRunner: isNR,
      rawContext: joined,
    });

    // Advance i past the rest of this runner's rating lines
    while (i + 1 < lines.length && /^(?:OR|TS|RPR|\d{1,3}|—|-)$/i.test(lines[i + 1])) {
      i++;
    }
  }

  return runners;
}

function parseRacePage(html, url) {
  // Fallback info from URL: /racecards/<course>/<date>/<time>/<id>
  const urlMatch = url.match(/\/racecards\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/(\d{4})\/(\d+)/i);
  const urlCourse = urlMatch
    ? decodeURIComponent(urlMatch[1])
        .replace(/-/g, " ")
        .replace(/\w/g, (c) => c.toUpperCase())
    : "";
  const urlTime = urlMatch ? `${urlMatch[3].slice(0, 2)}:${urlMatch[3].slice(2)}` : "";

  const lines = htmlToCleanLines(html);
  const fullText = lines.join("
");

  // 1. Course & Time
  let course = urlCourse;
  let time = urlTime;

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeHtmlEntities(h1Match[1]).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";

  // 2. Race Title
  let title = h1Text;
  if (!title || title.length < 5) {
    const titleCandidate = lines.find((l) =>
      /(?:Handicap|Hurdle|Chase|Stakes|Novice|Maiden|Bumper|Conditions|Claiming|Selling)/i.test(l) &&
      l.length > 10 &&
      l.length < 140
    );
    if (titleCandidate) title = titleCandidate;
  }

  // 3. Class (Class 1..7 or Cl1..Cl7)
  let raceClass = null;
  const classMatch = fullText.match(/(?:Class|Cl)\s*([1-7])/i);
  if (classMatch) {
    raceClass = Number(classMatch[1]);
  }

  // 4. Handicap flag
  const isHandicap = /(?:handicap|hcap|nursery)/i.test(`${title}
${lines.slice(0, 45).join(" ")}`);

  // 5. Distance
  let distanceStr = "";
  let distanceFurlongs = null;
  for (const l of lines.slice(0, 50)) {
    const dMatch = l.match(/(\d+m(?:\s*\d+(?:½|¼|¾|\.5)?f)?(?:\s*\d+y)?|\d+(?:½|¼|¾|\.5)?f(?:\s*\d+y)?)/i);
    if (dMatch) {
      const parsed = parseDistanceToFurlongs(dMatch[1]);
      if (parsed && parsed >= 5 && parsed <= 36) {
        distanceStr = dMatch[1];
        distanceFurlongs = parsed;
        break;
      }
    }
  }

  // 6. Going
  let going = "";
  const goingLine = lines.find((l) => /^Going/i.test(l) || /Going\s*:/i.test(l));
  if (goingLine) {
    going = goingLine.replace(/^Going\s*:?\s*/i, "").trim();
  }

  // 7. Betting Forecast
  let bettingForecast = "";
  const bfIdx = lines.findIndex((l) => /Betting Forecast/i.test(l));
  if (bfIdx !== -1) {
    bettingForecast = lines.slice(bfIdx, bfIdx + 4).join(" ");
  }

  // 8. Parse runners from rendered DOM first, fallback to __NEXT_DATA__
  let runners = parseRunnersFromDomLines(lines);
  if (runners.length === 0) {
    const nextParsed = parseNextDataRunners(html);
    if (nextParsed && nextParsed.runners.length > 0) {
      runners = nextParsed.runners;
      if (!course && nextParsed.course) course = nextParsed.course;
      if (!time && nextParsed.time) time = nextParsed.time;
      if (!title && nextParsed.title) title = nextParsed.title;
      if (!raceClass && nextParsed.raceClass) raceClass = nextParsed.raceClass;
      if (!distanceFurlongs && nextParsed.distanceFurlongs) {
        distanceFurlongs = nextParsed.distanceFurlongs;
        distanceStr = nextParsed.distanceStr;
      }
      if (!going && nextParsed.going) going = nextParsed.going;
    }
  }

  // Attach forecast prices from Betting Forecast string if available
  if (bettingForecast && runners.length > 0) {
    for (const r of runners) {
      if (!r.forecastPrice) {
        const escaped = r.name.replace(/[.*+?^${}()|[\]\]/g, "\$&");
        const pMatch = bettingForecast.match(new RegExp(`(\d+\/\d+|Evs|Evens)\s+${escaped}`, "i"));
        if (pMatch) r.forecastPrice = pMatch[1];
      }
    }
  }

  const activeRunners = runners.filter((r) => !r.nonRunner);
  const maxTS = activeRunners.reduce((m, r) => (r.ts && r.ts > m ? r.ts : m), 0);
  const maxRPR = activeRunners.reduce((m, r) => (r.rpr && r.rpr > m ? r.rpr : m), 0);

  return {
    url,
    course,
    time,
    title,
    raceClass,
    isHandicap,
    distanceStr,
    distanceFurlongs,
    going,
    bettingForecast,
    runners,
    activeRunners,
    maxTS,
    maxRPR,
    lines,
  };
}

// ============================================================================
// CORE 3-STEP SELECTION & STAKING ENGINE (PRESERVED)
// ============================================================================
function evaluateAndRouteRace(race) {
  if (!race || !race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;

  const active = race.activeRunners || [];
  const totalDeclared = (race.runners || []).length;
  const runnerCount = active.length;
  if (runnerCount < 5) return null;

  // Distance rules: Flat 7f-1m4f (7-12f), NH 2m-3m (16-24f), <7f sprints (<10 runners), >3m staying with CD/C+D
  const distF = race.distanceFurlongs;
  if (!distF) return null;

  const isSprint = distF < 7;
  const isStaying = distF > 24;
  const isStandardFlat = distF >= 7 && distF <= 12;
  const isStandardNH = distF >= 16 && distF <= 24;

  if (isSprint && runnerCount >= 10) return null;
  if (!isSprint && !isStaying && !isStandardFlat && !isStandardNH) return null;

  // Step 1: Adjusted TS Top 2 + Adjusted RPR Top 3 precedence
  const byTS = [...active].filter((r) => r.ts !== null).sort((a, b) => b.ts - a.ts);
  const byRPR = [...active].filter((r) => r.rpr !== null).sort((a, b) => b.rpr - a.rpr);

  const top2TS = new Set(byTS.slice(0, 2).map((r) => r.name));
  const top3RPR = new Set(byRPR.slice(0, 3).map((r) => r.name));

  const step1Candidates = active.filter((r) => top2TS.has(r.name) && top3RPR.has(r.name));
  if (step1Candidates.length === 0) return null;

  // Step 2: Form & Course/Distance Audit + Gold (CD) vs Silver (C + D) tiers
  const qualified = [];
  for (const horse of step1Candidates) {
    const hasCD = Boolean(horse.cd);
    const hasCAndD = Boolean(horse.courseWinner && horse.distanceWinner);

    if (isStaying && !hasCD && !hasCAndD) continue;
    if (!hasCD && !hasCAndD) continue;

    // Form recency check (must have completed recent runs without string of PU/F)
    const formClean = (horse.form || "").replace(/[^0-9PFUR]/gi, "");
    if (formClean.endsWith("PP") || formClean.endsWith("FF") || formClean.endsWith("PU")) {
      continue;
    }

    const tier = hasCD ? "GOLD" : "SILVER";
    qualified.push({ horse, tier });
  }

  if (qualified.length === 0) return null;

  // Pick highest-rated qualified runner (TS + RPR composite)
  qualified.sort((a, b) => {
    const scoreA = (a.horse.ts || 0) + (a.horse.rpr || 0) + (a.tier === "GOLD" ? 5 : 0);
    const scoreB = (b.horse.ts || 0) + (b.horse.rpr || 0) + (b.tier === "GOLD" ? 5 : 0);
    return scoreB - scoreA;
  });

  const pick = qualified[0];

  // Step 3: Exact Runner-Count Routing & NR Lock-Ins
  const hadNonRunners = totalDeclared > runnerCount;
  const is7From8LockIn = totalDeclared === 8 && runnerCount === 7;
  const is15From16LockIn = totalDeclared === 16 && runnerCount === 15;

  let channels = [];
  let betInstruction = "";
  let stakePts = 1;

  if (runnerCount >= 5 && runnerCount <= 7) {
    if (is7From8LockIn) {
      channels = ["VIP", "PLACE_ONLY_PRO"];
      betInstruction = "1pt Win + 1pt Place (7-from-8 NR 3-Place Lock-In)";
      stakePts = 2;
    } else {
      channels = ["VIP"];
      betInstruction = "1pt Win (5–7 Runners)";
      stakePts = 1;
    }
  } else if (runnerCount >= 8 && runnerCount <= 9) {
    channels = ["VIP", "PLACE_ONLY_PRO"];
    betInstruction = "1pt Win / 1pt Place (3 Places)";
    stakePts = 2;
  } else if (runnerCount >= 10 && runnerCount <= 11) {
    channels = ["VIP", "PLACE_ONLY_PRO"];
    betInstruction = "1pt Each-Way / BSP Place (3 Places)";
    stakePts = 2;
  } else if (runnerCount >= 12 && runnerCount <= 15) {
    if (is15From16LockIn) {
      channels = ["VIP", "PLACE_ONLY_PRO"];
      betInstruction = "1pt Each-Way / BSP Place (15-from-16 NR 4-Place Lock-In)";
      stakePts = 2;
    } else {
      channels = ["VIP", "PLACE_ONLY_PRO"];
      betInstruction = "1pt Each-Way / BSP Place (3 Places)";
      stakePts = 2;
    }
  } else if (runnerCount >= 16) {
    channels = ["VIP", "PLACE_ONLY_PRO"];
    betInstruction = "1pt Each-Way / BSP Place (4 Places)";
    stakePts = 2;
  }

  return {
    race,
    selection: pick.horse,
    tier: pick.tier,
    runnerCount,
    totalDeclared,
    hadNonRunners,
    is7From8LockIn,
    is15From16LockIn,
    channels,
    betInstruction,
    stakePts,
  };
}

// ============================================================================
// CLAUDE (ARTHUR VANCE PERSONA) WRITE-UP GENERATOR
// ============================================================================
async function generateArthurVancePreview(tip) {
  if (!ANTHROPIC_API_KEY) {
    return (
      `🏇 𝗧𝗛𝗘 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡: ${tip.selection.name.toUpperCase()} (${tip.race.time} ${tip.race.course})
` +
      `📊 𝗧𝗛𝗘 𝗙𝗜𝗚𝗨𝗥𝗘𝗦: OR ${tip.selection.or ?? "N/A"} | TS ${tip.selection.ts ?? "N/A"} | RPR ${tip.selection.rpr ?? "N/A"} (${tip.tier})
` +
      `🎯 𝗧𝗛𝗘 𝗣𝗟𝗔𝗡: ${tip.betInstruction}`
    );
  }

  const prompt = `You are Arthur Vance, lead form analyst and mathematical racing strategist for Love To Bet (lovetobetracing.com).
Write a sharp, authoritative, concise Telegram race preview for today's qualified selection.
Use Unicode Mathematical Sans-Serif Bold inline section headers (e.g. 🏇 𝗧𝗛𝗘 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡:, 📊 𝗧𝗛𝗘 𝗙𝗜𝗚𝗨𝗥𝗘𝗦:, 🔍 𝗙𝗢𝗥𝗠 & 𝗖𝗢𝗡𝗗𝗜𝗧𝗜𝗢𝗡𝗦:, 🎯 𝗧𝗛𝗘 𝗣𝗟𝗔𝗡:).
Keep the tone confident, insightful, and grounded strictly in the verified figures provided below. Do not invent facts or prices.

RACE DETAILS:
- Meeting & Time: ${tip.race.time} ${tip.race.course}
- Race Title: ${tip.race.title} (Class ${tip.race.raceClass})
- Distance & Going: ${tip.race.distanceStr} | Going: ${tip.race.going || "Standard/As advertised"}
- Field Size: ${tip.runnerCount} active runners (Declared: ${tip.totalDeclared})
- Selection: ${tip.selection.name} (Saddle #${tip.selection.number})
- Tier: ${tip.tier} (${tip.selection.cd ? "Course & Distance Winner (CD)" : "Course & Distance Proven (C & D)"})
- Ratings: OR ${tip.selection.or ?? "N/A"} | Topspeed (TS) ${tip.selection.ts ?? "N/A"} | RPR ${tip.selection.rpr ?? "N/A"}
- Recent Form: ${tip.selection.form || "Consistent"}
- Connections: J: ${tip.selection.jockey || "TBA"} | T: ${tip.selection.trainer || "TBA"}
- Forecast Price: ${tip.selection.forecastPrice || "Check early market"}
- Staking & Routing: ${tip.betInstruction}

Output ONLY the Telegram-ready message text.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 650,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`Anthropic API error (${res.status}): ${errTxt}`);
  }

  const data = await res.json();
  return data?.content?.[0]?.text?.trim() || "";
}

// ============================================================================
// TELEGRAM DISPATCHER
// ============================================================================
async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) {
    console.warn("Skipping Telegram send: missing bot token or chat ID.");
    return;
  }

  if (DRY_RUN) {
    console.log(`[DRY RUN] Would send to ${chatId}:
${text}
---`);
    return;
  }

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error(`Telegram send failed for ${chatId} (${res.status}): ${errText}`);
  }
}

// ============================================================================
// MAIN EXECUTION FLOW
// ============================================================================
async function main() {
  const dateStr = getLondonDateString();
  const dayOfWeek = getLondonDayOfWeek();
  const isSaturday = dayOfWeek.toLowerCase() === "saturday";

  const raceUrls = await fetchTodaysRacecards(dateStr);

  if (raceUrls.length === 0) {
    console.log(
      JSON.stringify(
        { date: dateStr, dryRun: DRY_RUN, racesScanned: 0, tipsGenerated: 0, previews: [] },
        null,
        2
      )
    );
    return;
  }

  let loggedFirstZeroDiagnostic = false;

  const parsedRaces = await runWithConcurrency(raceUrls, FETCH_CONCURRENCY, async (url) => {
    // Fast-path: try render=false first, fall back to render=true if runner DOM isn't populated
    let res = await fetchViaScraperApi(url, { render: false });
    let parsed = res.ok ? parseRacePage(res.html, url) : null;

    if (!parsed || parsed.runners.length === 0) {
      res = await fetchViaScraperApi(url, { render: true });
      parsed = res.ok ? parseRacePage(res.html, url) : parseRacePage("", url);
    }

    console.log(
      `Parsed ${parsed.course} ${parsed.time}: class=${parsed.raceClass}, hcap=${parsed.isHandicap}, runners=${parsed.activeRunners.length}, maxTS=${parsed.maxTS}, maxRPR=${parsed.maxRPR}`
    );

    if (parsed.activeRunners.length === 0 && !loggedFirstZeroDiagnostic) {
      loggedFirstZeroDiagnostic = true;
      console.warn("--- DIAGNOSTIC FOR FIRST ZERO-RUNNER PAGE ---");
      console.warn(`URL: ${url}`);
      console.warn(`HTTP Status: ${res.status} | HTML Bytes: ${(res.html || "").length}`);
      console.warn(`Page <title>: ${extractPageTitle(res.html || "")}`);
      console.warn(`Sample DOM Lines:
${(parsed.lines || []).slice(0, 20).join("
")}`);
      console.warn("---------------------------------------------");
    }

    return parsed;
  });

  const qualifiedTips = [];
  for (const race of parsedRaces) {
    const decision = evaluateAndRouteRace(race);
    if (decision) {
      qualifiedTips.push(decision);
    }
  }

  const previews = [];
  for (const tip of qualifiedTips) {
    const previewText = await generateArthurVancePreview(tip);
    previews.push({
      course: tip.race.course,
      time: tip.race.time,
      selection: tip.selection.name,
      tier: tip.tier,
      channels: tip.channels,
      betInstruction: tip.betInstruction,
      previewText,
    });

    if (tip.channels.includes("VIP")) {
      await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, previewText);
    }
    if (tip.channels.includes("PLACE_ONLY_PRO")) {
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, previewText);
    }
  }

  // Saturday Free Teaser Dispatch
  if (isSaturday && previews.length > 0 && TELEGRAM_FREE_CHAT_ID) {
    const teaser =
      `🐎 𝗟𝗢𝗩𝗘 𝗧𝗢 𝗕𝗘𝗧 — 𝗙𝗥𝗘𝗘 𝗦𝗔𝗧𝗨𝗥𝗗𝗔𝗬 𝗧𝗘𝗔𝗦𝗘𝗥

` +
      `${previews[0].previewText}

` +
      `🔓 Full VIP & Place-Only Pro cards live at lovetobetracing.com`;
    await sendTelegramMessage(TELEGRAM_FREE_CHAT_ID, teaser);
  }

  console.log(
    JSON.stringify(
      {
        date: dateStr,
        dryRun: DRY_RUN,
        racesScanned: parsedRaces.length,
        tipsGenerated: previews.length,
        previews,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("Fatal execution error:", err);
  process.exit(1);
});
