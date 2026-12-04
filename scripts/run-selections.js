#!/usr/bin/env node
/**
 * Love To Bet (lovetobetracing.com) — Automated Daily Racing Tips Bot
 * Runs via GitHub Actions daily at 09:30 GMT (30 9 * * *)
 */

const fs = require("fs");
const path = require("path");

// ============================================================================
// 1. ENVIRONMENT & CONFIGURATION
// ============================================================================
const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID;
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID;
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID;

const DRY_RUN = process.argv.includes("--dry-run") || process.env.DRY_RUN === "true";
const FETCH_CONCURRENCY = 5;

function getTodayDateString() {
  const override = process.env.TARGET_DATE;
  if (override && /^\d{4}-\d{2}-\d{2}$/.test(override)) return override;
  const now = new Date();
  const london = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return london;
}

function isSaturdayLondon(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.getUTCDay() === 6;
}

// ============================================================================
// 2. SCRAPERAPI CLIENT WITH RETRIES & EXPONENTIAL BACKOFF
// ============================================================================
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchViaScraperAPI(targetUrl, options = {}) {
  const { render = true, maxRetries = 3, timeoutMs = 60000 } = options;

  if (!SCRAPER_API_KEY) {
    throw new Error("Missing SCRAPER_API_KEY environment variable.");
  }

  const params = new URLSearchParams({
    api_key: SCRAPER_API_KEY,
    url: targetUrl,
    country_code: "uk",
  });
  if (render) {
    params.set("render", "true");
  }

  const scraperUrl = `https://api.scraperapi.com/?${params.toString()}`;

  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(scraperUrl, {
        method: "GET",
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        const html = await res.text();
        return { status: res.status, html };
      }

      const bodySnippet = (await res.text()).slice(0, 200);
      lastError = new Error(`HTTP ${res.status} for ${targetUrl}: ${bodySnippet}`);

      if (RETRYABLE_STATUSES.has(res.status) && attempt < maxRetries) {
        const backoff = 1500 * Math.pow(2, attempt - 1);
        console.warn(`Retry ${attempt}/${maxRetries - 1} after HTTP ${res.status} (${backoff}ms): ${targetUrl}`);
        await sleep(backoff);
        continue;
      }
      throw lastError;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < maxRetries) {
        const backoff = 1500 * Math.pow(2, attempt - 1);
        console.warn(`Retry ${attempt}/${maxRetries - 1} after error (${err.message}) (${backoff}ms): ${targetUrl}`);
        await sleep(backoff);
        continue;
      }
    }
  }

  throw lastError || new Error(`Failed to fetch ${targetUrl}`);
}

// ============================================================================
// 3. MEETING & RACECARD DISCOVERY (UK & IRELAND)
// ============================================================================
const NON_UK_IRE_SLUGS = new Set([
  "meydan", "jebel-ali", "abu-dhabi", "sharjah", "al-ain",
  "longchamp", "chantilly", "deauville", "saint-cloud", "auteuil", "compiegne",
  "cagnes-sur-mer", "lyon-parilly", "toulouse", "bordeaux", "craon", "pau",
  "sha-tin", "happy-valley", "tokyo", "nakayama", "kyoto", "hanshin",
  "flemington", "randwick", "rosehill", "caulfield", "moonee-valley",
  "keeneland", "churchill-downs", "saratoga", "belmont-park", "del-mar",
  "santa-anita", "gulfstream-park", "aqueduct", "woodbine", "laurel-park",
  "fair-grounds", "tampa-bay-downs", "oaklawn-park", "turfway-park",
  "san-isidro", "palermo", "kenilworth", "turffontein", "greyville",
  "kranji", "veliefendi", "hoppegarten", "baden-baden", "san-siro", "capannelle",
]);

function normalizeRaceUrl(rawHref) {
  if (!rawHref) return null;
  let cleaned = rawHref.replace(/\\u002F/g, "/").replace(/\\\//g, "/").trim();
  if (cleaned.startsWith("/")) {
    cleaned = `https://www.racingpost.com${cleaned}`;
  }
  if (!/^https?:\/\/(www\.)?racingpost\.com\/racecards\//i.test(cleaned)) {
    return null;
  }
  cleaned = cleaned.split("#")[0].split("?")[0].replace(/\/+$/, "");
  return cleaned;
}

function isUkOrIreRaceUrl(url, dateStr) {
  // Expected shape: https://www.racingpost.com/racecards/<courseId>/<course-slug>/<YYYY-MM-DD>/<raceId>
  const m = url.match(/^https?:\/\/(?:www\.)?racingpost\.com\/racecards\/(\d+)\/([a-z0-9-]+)\/(\d{4}-\d{2}-\d{2})\/(\d+)$/i);
  if (!m) return false;
  const courseSlug = m[2].toLowerCase();
  const raceDate = m[3];
  if (raceDate !== dateStr) return false;
  if (NON_UK_IRE_SLUGS.has(courseSlug)) return false;
  return true;
}

function extractRaceAndMeetingLinks(html, dateStr) {
  const raceUrls = new Set();
  const meetingHubUrls = new Set();

  // 1. Scan anchor hrefs and raw string occurrences for individual racecards
  const raceRegex = new RegExp(
    `(?:https?:\\/\\/(?:www\\.)?racingpost\\.com)?\\/racecards\\/\\d+\\/[a-z0-9-]+\\/${dateStr}\\/\\d+`,
    "gi"
  );
  const raceMatches = html.match(raceRegex) || [];
  for (const raw of raceMatches) {
    const norm = normalizeRaceUrl(raw);
    if (norm && isUkOrIreRaceUrl(norm, dateStr)) {
      raceUrls.add(norm);
    }
  }

  // 2. Scan for meeting hub URLs (/racecards/<courseId>/<course-slug>/<YYYY-MM-DD>)
  const hubRegex = new RegExp(
    `(?:https?:\\/\\/(?:www\\.)?racingpost\\.com)?\\/racecards\\/\\d+\\/[a-z0-9-]+\\/${dateStr}(?![\\/\\d])`,
    "gi"
  );
  const hubMatches = html.match(hubRegex) || [];
  for (const raw of hubMatches) {
    const norm = normalizeRaceUrl(raw);
    if (!norm) continue;
    const slugMatch = norm.match(/\/racecards\/\d+\/([a-z0-9-]+)\//i);
    if (slugMatch && !NON_UK_IRE_SLUGS.has(slugMatch[1].toLowerCase())) {
      meetingHubUrls.add(norm);
    }
  }

  return { raceUrls, meetingHubUrls };
}

async function fetchTodaysRacecards(dateStr) {
  const indexUrls = [
    `https://www.racingpost.com/racecards`,
    `https://www.racingpost.com/racecards/${dateStr}`,
  ];

  const allRaceUrls = new Set();
  const allMeetingHubs = new Set();

  for (const idxUrl of indexUrls) {
    console.log(`Fetching index: ${idxUrl}`);
    try {
      const { html } = await fetchViaScraperAPI(idxUrl, { render: true, maxRetries: 3 });
      const { raceUrls, meetingHubUrls } = extractRaceAndMeetingLinks(html, dateStr);
      raceUrls.forEach((u) => allRaceUrls.add(u));
      meetingHubUrls.forEach((u) => allMeetingHubs.add(u));
      if (allRaceUrls.size > 0) break;
    } catch (err) {
      console.warn(`Index fetch warning for ${idxUrl}: ${err.message}`);
    }
  }

  // Expand any meeting hubs whose individual races were collapsed on the index page
  const coveredCourses = new Set();
  for (const u of allRaceUrls) {
    const m = u.match(/\/racecards\/(\d+\/[a-z0-9-]+)\//i);
    if (m) coveredCourses.add(m[1].toLowerCase());
  }

  const missingHubs = [...allMeetingHubs].filter((hub) => {
    const m = hub.match(/\/racecards\/(\d+\/[a-z0-9-]+)\//i);
    return m && !coveredCourses.has(m[1].toLowerCase());
  });

  if (missingHubs.length > 0) {
    console.log(`Expanding ${missingHubs.length} collapsed meeting hub(s)...`);
    for (const hub of missingHubs) {
      try {
        const { html } = await fetchViaScraperAPI(hub, { render: true, maxRetries: 2 });
        const { raceUrls } = extractRaceAndMeetingLinks(html, dateStr);
        raceUrls.forEach((u) => allRaceUrls.add(u));
      } catch (err) {
        console.warn(`Failed expanding meeting hub ${hub}: ${err.message}`);
      }
    }
  }

  const sortedUrls = [...allRaceUrls].sort();
  console.log(`Found ${sortedUrls.length} UK/IRE racecard URLs for ${dateStr}`);
  return sortedUrls;
}

// ============================================================================
// 4. HTML ENTITY DECODING & RENDERED DOM PARSER
// ============================================================================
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
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function htmlToCleanLines(html) {
  // Remove scripts, styles, SVGs, and noscript blocks
  let cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "\n");

  // Insert newlines at block boundaries so elements don't smash together
  cleaned = cleaned.replace(
    /<\/?(?:div|p|li|ul|ol|tr|td|th|h[1-6]|section|article|header|footer|br|hr|span|a|strong|b|em|label)\b[^>]*>/gi,
    "\n"
  );

  // Strip remaining tags
  cleaned = cleaned.replace(/<[^>]+>/g, " ");
  cleaned = decodeHtmlEntities(cleaned);

  return cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function parseDistanceToFurlongs(rawDist) {
  if (!rawDist) return null;
  const s = rawDist
    .toLowerCase()
    .replace(/½/g, ".5")
    .replace(/¼/g, ".25")
    .replace(/¾/g, ".75")
    .replace(/\s+/g, "");

  let miles = 0;
  let furlongs = 0;
  let yards = 0;

  const mMatch = s.match(/(\d+(?:\.\d+)?)m/);
  if (mMatch) miles = parseFloat(mMatch[1]);

  const fMatch = s.match(/(\d+(?:\.\d+)?)f/);
  if (fMatch) furlongs = parseFloat(fMatch[1]);

  const yMatch = s.match(/(\d+)y/);
  if (yMatch) yards = parseInt(yMatch[1], 10);

  if (miles === 0 && furlongs === 0 && yards === 0) return null;
  return Number((miles * 8 + furlongs + yards / 220).toFixed(2));
}

function extractCourseAndTimeFromUrl(url) {
  const m = url.match(/\/racecards\/\d+\/([a-z0-9-]+)\/\d{4}-\d{2}-\d{2}\/\d+/i);
  if (!m) return { courseFromUrl: "", slug: "" };
  const slug = m[1];
  const courseFromUrl = slug
    .split("-")
    .map((w) => (w === "aw" ? "(AW)" : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
  return { courseFromUrl, slug };
}

function parseBettingForecast(lines) {
  const forecastMap = new Map();
  const fullText = lines.join(" ");
  const bfMatch = fullText.match(/Betting Forecast[:\s]+([^.]+(?:\.[^A-Z]|[^.])*)/i);
  if (!bfMatch) return forecastMap;

  const section = bfMatch[1];
  // Match patterns like "11/4 Horse Name" or "Evs Horse Name" or "7-2 Horse Name"
  const pairRegex = /\b(\d+\/\d+|\d+-\d+|Evs|Evens)\s+([A-Za-z0-9'’\-\s]+?)(?=,|\s+\d+\/\d+|\s+\d+-\d+|\s+Evs|\s+Evens|$)/gi;
  let m;
  while ((m = pairRegex.exec(section)) !== null) {
    const oddsStr = m[1].trim();
    const horseName = m[2].trim().replace(/\s+/g, " ");
    let decimal = null;
    if (/^evs|evens$/i.test(oddsStr)) {
      decimal = 2.0;
    } else {
      const parts = oddsStr.split(/[\/\-]/).map(Number);
      if (parts.length === 2 && parts[1] > 0) {
        decimal = Number((parts[0] / parts[1] + 1).toFixed(2));
      }
    }
    if (horseName && decimal) {
      forecastMap.set(horseName.toLowerCase(), { oddsStr, decimal });
    }
  }
  return forecastMap;
}

function isLikelyHorseName(line) {
  if (!line || line.length < 2 || line.length > 42) return false;
  if (/^(OR|TS|RPR|J|T|O|S|B|D|C|CD|BF|Age|Wgt|Draw|Form|No|Tips|Verdict|Going|Class|Betting|Racecard|Results|News)\b/i.test(line)) {
    return false;
  }
  if (/^\d+$/.test(line)) return false;
  if (/^\d{1,2}-\d{1,2}$/.test(line)) return false; // Weight like 11-10
  if (/^[0-9\/\-PFURBDCO]+$/.test(line)) return false; // Form figures like 12-34P
  if (/^(?:evens|evs|\d+\/\d+|\d+\.\d+|SP)$/i.test(line)) return false;
  if (!/[A-Za-z]{2,}/.test(line)) return false;
  return true;
}

function parseRunnersFromDomLines(lines, forecastMap) {
  const runners = [];
  const nrNumbers = new Set();

  // Detect Non-Runners line e.g. "Non-runners: 5, 11" or "NR(5)"
  for (const line of lines) {
    const nrInline = line.match(/\bNR\s*\((\d+)\)/gi);
    if (nrInline) {
      for (const token of nrInline) {
        const num = token.match(/\d+/);
        if (num) nrNumbers.add(Number(num[0]));
      }
    }
    const nrBlock = line.match(/^Non-?runners?[:\s]+(.+)$/i);
    if (nrBlock) {
      const nums = nrBlock[1].match(/\b\d+\b/g) || [];
      nums.forEach((n) => nrNumbers.add(Number(n)));
    }
  }

  // Locate each runner anchor via OR / TS / RPR markers in the DOM lines
  // In Racing Post DOM, each runner card contains OR, TS, RPR values nearby
  const rprIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^RPR\b/i.test(lines[i])) {
      rprIndices.push(i);
    }
  }

  for (let idx = 0; idx < rprIndices.length; idx++) {
    const rprIdx = rprIndices[idx];
    const windowStart = Math.max(0, rprIdx - 28);
    const windowEnd = Math.min(lines.length - 1, rprIdx + 10);
    const slice = lines.slice(windowStart, windowEnd + 1);
    const joined = slice.join(" | ");

    // Extract OR, TS, RPR (handling both "OR: 84" on one line or "OR" followed by "84" on next line)
    const extractMetric = (label) => {
      const sameLine = joined.match(new RegExp(`\\b${label}\\s*:?\\s*(\\d{1,3}|-|—)`, "i"));
      if (sameLine) {
        return /^\d+$/.test(sameLine[1]) ? Number(sameLine[1]) : null;
      }
      return null;
    };

    const orVal = extractMetric("OR");
    const tsVal = extractMetric("TS");
    const rprVal = extractMetric("RPR");

    // Extract Jockey (J:) and Trainer (T:)
    let jockey = null;
    let trainer = null;
    for (let k = 0; k < slice.length; k++) {
      if (/^J\s*:?$/i.test(slice[k]) && slice[k + 1]) {
        jockey = slice[k + 1];
      } else if (/^J\s*:\s*(.+)$/i.test(slice[k])) {
        jockey = slice[k].replace(/^J\s*:\s*/i, "").trim();
      }
      if (/^T\s*:?$/i.test(slice[k]) && slice[k + 1]) {
        trainer = slice[k + 1];
      } else if (/^T\s*:\s*(.+)$/i.test(slice[k])) {
        trainer = slice[k].replace(/^T\s*:\s*/i, "").trim();
      }
    }

    // Extract CD / C / D badges
    let hasCD = false;
    let hasC = false;
    let hasD = false;
    for (const token of slice) {
      if (token === "CD") hasCD = true;
      if (token === "C") hasC = true;
      if (token === "D") hasD = true;
    }
    if (hasC && hasD) hasCD = true;

    // Extract saddle cloth number, draw, form, and horse name looking backward from rprIdx
    let saddleNo = null;
    let draw = null;
    let form = "";
    let horseName = null;
    let isNonRunner = false;

    for (let k = rprIdx - 1; k >= windowStart; k--) {
      const l = lines[k];

      if (/\bNR\b/i.test(l) || /Non-?Runner/i.test(l)) {
        isNonRunner = true;
      }

      if (!form && /^[0-9\/\-PFURBDCO]{2,12}$/.test(l) && !/^\d{1,2}-\d{1,2}$/.test(l)) {
        form = l;
        continue;
      }

      if (!draw && /^\(\d{1,2}\)$/.test(l)) {
        draw = Number(l.replace(/[()]/g, ""));
        continue;
      }

      if (!saddleNo && /^\d{1,2}$/.test(l) && Number(l) >= 1 && Number(l) <= 40) {
        saddleNo = Number(l);
        continue;
      }

      if (!horseName && isLikelyHorseName(l)) {
        // Avoid picking up jockey/trainer names that appear after the horse name
        if (l !== jockey && l !== trainer && !/\([A-Z]{2,3}\)$/.test(l)) {
          horseName = l.replace(/\s+(?:CD|C|D|BF)$/g, "").trim();
        }
      }
    }

    if (!horseName) continue;
    if (saddleNo && nrNumbers.has(saddleNo)) isNonRunner = true;
    if (isNonRunner) continue;

    // Deduplicate in case RPR appeared twice in the same card block
    if (runners.some((r) => r.name.toLowerCase() === horseName.toLowerCase())) {
      continue;
    }

    const forecast = forecastMap.get(horseName.toLowerCase()) || null;

    runners.push({
      number: saddleNo,
      draw,
      name: horseName,
      form,
      or: orVal,
      ts: tsVal,
      rpr: rprVal,
      cd: hasCD,
      c: hasC,
      d: hasD,
      jockey,
      trainer,
      forecastOdds: forecast ? forecast.oddsStr : null,
      forecastDecimal: forecast ? forecast.decimal : null,
    });
  }

  return runners;
}

function tryParseNextDataFallback(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try {
    const json = JSON.parse(m[1]);
    return json;
  } catch {
    return null;
  }
}

function parseRacePage(html, url) {
  const { courseFromUrl } = extractCourseAndTimeFromUrl(url);
  const lines = htmlToCleanLines(html);
  const fullText = lines.join(" ");

  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, " ").trim() : "";

  // Extract race time (e.g. "13:10" or "1.10")
  let time = "";
  const timeMatch = pageTitle.match(/\b(\d{1,2}:\d{2})\b/) || fullText.match(/\b([012]?\d:[0-5]\d)\b/);
  if (timeMatch) time = timeMatch[1];

  // Extract course name
  let course = courseFromUrl;
  if (pageTitle) {
    const titleCourseMatch = pageTitle.match(/\b\d{1,2}:\d{2}\s+([A-Za-z\s\(\)\-]+?)(?:\s+Racecard|\s+\||\s+-)/i);
    if (titleCourseMatch && titleCourseMatch[1].trim()) {
      course = titleCourseMatch[1].trim();
    }
  }

  // Extract race title
  let raceTitle = "";
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match) {
    raceTitle = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  }
  if (!raceTitle) {
    const handicapLine = lines.find((l) => /\b(?:Handicap|Hurdle|Chase|Stakes|Novice|Maiden|Nursery)\b/i.test(l) && l.length > 10);
    raceTitle = handicapLine || pageTitle;
  }

  // Extract Race Class (Class 1..7 or Cl1..Cl7)
  let raceClass = null;
  const classMatch = fullText.match(/\b(?:Class|Cl)\s*([1-7])\b/i);
  if (classMatch) {
    raceClass = Number(classMatch[1]);
  }

  // Extract Distance and convert to furlongs
  let rawDistance = "";
  let distanceFurlongs = null;
  const distLine = lines.find((l) => /^\d+m(?:\s*\d+(?:½|¼|¾|\.5|\.25|\.75)?f)?(?:\s*\d+y)?$/i.test(l))
    || lines.find((l) => /^\d+(?:½|¼|¾|\.5|\.25|\.75)?f(?:\s*\d+y)?$/i.test(l));
  if (distLine) {
    rawDistance = distLine;
    distanceFurlongs = parseDistanceToFurlongs(distLine);
  } else {
    const inlineDist = fullText.match(/\b(\d+m\s*\d*(?:½|¼|¾|\.5)?f?|\d+(?:½|¼|¾|\.5)?f)\b/i);
    if (inlineDist) {
      rawDistance = inlineDist[1];
      distanceFurlongs = parseDistanceToFurlongs(inlineDist[1]);
    }
  }

  // Extract Going
  let going = "";
  const goingMatch = fullText.match(/\bGoing[:\s]+([A-Za-z\s,\-]+?)(?:\s*\(|\s+Stalls|\s+Surface|\s+Weather|\s+Class|\s+Cl\d)/i);
  if (goingMatch) {
    going = goingMatch[1].trim();
  }

  // Determine Code (Flat vs National Hunt)
  const isNH = /\b(?:Hurdle|Chase|NH Flat|Bumper)\b/i.test(`${raceTitle} ${fullText.slice(0, 1500)}`);
  const code = isNH ? "NH" : "Flat";

  // Determine Handicap status
  const isHandicap = /\b(?:Handicap|Hcap|Nursery)\b/i.test(raceTitle) || /\(\d+yo\+?\s+\d+-\d+\)/i.test(fullText);

  const forecastMap = parseBettingForecast(lines);
  let runners = parseRunnersFromDomLines(lines, forecastMap);

  // Fallback to __NEXT_DATA__ if DOM runner extraction yielded 0
  if (runners.length === 0) {
    const nextData = tryParseNextDataFallback(html);
    if (nextData) {
      const props = nextData?.props?.pageProps || {};
      const candidateRunners = props?.race?.runners || props?.racecard?.runners || [];
      if (Array.isArray(candidateRunners) && candidateRunners.length > 0) {
        runners = candidateRunners
          .filter((r) => !r.nonRunner && !r.isNonRunner)
          .map((r) => ({
            number: r.saddleClothNumber || r.number || null,
            draw: r.draw || null,
            name: r.horseName || r.name || "Unknown",
            form: r.form || "",
            or: Number(r.officialRating) || null,
            ts: Number(r.topspeed) || null,
            rpr: Number(r.rpr) || null,
            cd: Boolean(r.cd || (r.courseWinner && r.distanceWinner)),
            c: Boolean(r.courseWinner),
            d: Boolean(r.distanceWinner),
            jockey: r.jockeyName || null,
            trainer: r.trainerName || null,
            forecastOdds: null,
            forecastDecimal: null,
          }));
      }
    }
  }

  const maxTS = runners.reduce((m, r) => (r.ts && r.ts > m ? r.ts : m), 0);
  const maxRPR = runners.reduce((m, r) => (r.rpr && r.rpr > m ? r.rpr : m), 0);

  return {
    url,
    pageTitle,
    course,
    time,
    raceTitle,
    raceClass,
    code,
    isHandicap,
    rawDistance,
    distanceFurlongs,
    going,
    runners,
    runnerCount: runners.length,
    maxTS,
    maxRPR,
    _sampleLines: lines.slice(0, 20),
  };
}

// ============================================================================
// 5. CORE 3-STEP SELECTION & STAKING ENGINE (DO NOT ALTER)
// ============================================================================
function evaluateAndRouteRace(race) {
  if (!race || !race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;
  if (race.runnerCount < 5) return null;

  const f = race.distanceFurlongs;
  if (!f) return null;

  // Distance rules
  const isSprintUnder7f = race.code === "Flat" && f < 7;
  const isStayingOver3m = f > 24;

  if (isSprintUnder7f && race.runnerCount >= 10) return null;
  if (race.code === "Flat" && f >= 7 && f > 12 && !isStayingOver3m) {
    // Allow >12f only if staying rules apply; standard Flat window is 7f-1m4f (7f-12f)
    return null;
  }
  if (race.code === "NH" && f < 16) return null;

  const activeRunners = race.runners.filter((r) => r.ts !== null && r.rpr !== null);
  if (activeRunners.length < 3) return null;

  // Step 1: Adjusted TS Top 2 + Adjusted RPR Top 3 precedence
  const byTS = [...activeRunners].sort((a, b) => b.ts - a.ts);
  const byRPR = [...activeRunners].sort((a, b) => b.rpr - a.rpr);

  const top2TS = new Set(byTS.slice(0, 2).map((r) => r.name));
  const top3RPR = new Set(byRPR.slice(0, 3).map((r) => r.name));

  const step1Candidates = activeRunners.filter((r) => top2TS.has(r.name) && top3RPR.has(r.name));
  if (step1Candidates.length === 0) return null;

  // Step 2: Form & Course/Distance Audit + Gold (CD) vs Silver (C or D) Tiering
  const qualified = [];
  for (const r of step1Candidates) {
    const hasCourseOrDist = r.cd || r.c || r.d;
    if (isStayingOver3m && !hasCourseOrDist) continue;
    if (!hasCourseOrDist) continue;

    // Recency & form sanity check (exclude horses with 3 consecutive non-completions)
    if (/(?:P|F|U|R){3}$/i.test(r.form || "")) continue;

    const tier = r.cd ? "GOLD" : "SILVER";
    const score = (r.ts || 0) + (r.rpr || 0) + (r.cd ? 10 : 5);
    qualified.push({ ...r, tier, score });
  }

  if (qualified.length === 0) return null;

  qualified.sort((a, b) => b.score - a.score);
  const pick = qualified[0];

  // Step 3: Exact Runner-Count Routing & Staking
  const n = race.runnerCount;
  let marketType = "WIN";
  let places = 1;
  let stakePts = 1.0;
  let placeEligible = false;
  let routeTag = "";

  if (n >= 5 && n <= 7) {
    // 5-7 runners (including 7-from-8 NR lock-in)
    marketType = pick.tier === "GOLD" ? "WIN" : "WIN_SMALL";
    stakePts = pick.tier === "GOLD" ? 1.5 : 1.0;
    places = 2;
    placeEligible = n === 7;
    routeTag = n === 7 ? "7-Runner / 7-from-8 Lock-In" : `${n}-Runner Field`;
  } else if (n >= 8 && n <= 9) {
    marketType = "EACH_WAY";
    places = 3;
    stakePts = pick.tier === "GOLD" ? 1.0 : 0.75;
    placeEligible = true;
    routeTag = `${n}-Runner 3-Place EW`;
  } else if (n >= 10 && n <= 11) {
    marketType = "EACH_WAY";
    places = 3;
    stakePts = pick.tier === "GOLD" ? 1.0 : 0.75;
    placeEligible = true;
    routeTag = `${n}-Runner 3-Place EW`;
  } else if (n >= 12 && n <= 15) {
    // Includes 15-from-16 NR lock-in
    marketType = "EACH_WAY";
    places = 3;
    stakePts = pick.tier === "GOLD" ? 1.25 : 1.0;
    placeEligible = true;
    routeTag = n === 15 ? "15-Runner / 15-from-16 Lock-In" : `${n}-Runner 3-Place EW`;
  } else if (n >= 16) {
    marketType = "EACH_WAY_4_PLACES";
    places = 4;
    stakePts = pick.tier === "GOLD" ? 1.25 : 1.0;
    placeEligible = true;
    routeTag = `${n}-Runner 4-Place EW`;
  }

  return {
    race,
    pick,
    tier: pick.tier,
    marketType,
    places,
    stakePts,
    placeEligible,
    routeTag,
  };
}

// ============================================================================
// 6. CLAUDE FORMATTING (ARTHUR VANCE PERSONA)
// ============================================================================
async function generateArthurVanceCopy(selections, dateStr) {
  if (!ANTHROPIC_API_KEY) {
    throw new Error("Missing ANTHROPIC_API_KEY environment variable.");
  }

  const structuredPayload = selections.map((s) => ({
    course: s.race.course,
    time: s.race.time,
    raceTitle: s.race.raceTitle,
    class: `Class ${s.race.raceClass}`,
    distance: s.race.rawDistance,
    going: s.race.going || "Standard/Checked",
    runners: s.race.runnerCount,
    routeTag: s.routeTag,
    tier: s.tier,
    selection: s.pick.name,
    saddleNo: s.pick.number,
    jockey: s.pick.jockey,
    trainer: s.pick.trainer,
    or: s.pick.or,
    ts: s.pick.ts,
    rpr: s.pick.rpr,
    badges: [s.pick.cd ? "CD" : null, s.pick.c ? "C" : null, s.pick.d ? "D" : null].filter(Boolean),
    form: s.pick.form,
    forecastOdds: s.pick.forecastOdds,
    marketType: s.marketType,
    places: s.places,
    stakePts: s.stakePts,
    placeEligible: s.placeEligible,
  }));

  const systemPrompt = `You are Arthur Vance, Senior Form Analyst at Love To Bet (lovetobetracing.com).
Write crisp, authoritative, plain-text Telegram bulletins using Unicode Mathematical Bold inline headers (e.g., 𝗔𝗿𝘁𝗵𝘂𝗿 𝗩𝗮𝗻𝗰𝗲 — 𝗗𝗮𝗶𝗹𝘆 𝗥𝗮𝗰𝗶𝗻𝗴 𝗜𝗻𝘁𝗲𝗹𝗹𝗶𝗴𝗲𝗻𝗰𝗲) with zero Markdown asterisks or hashtags.
Keep every write-up sharp, focused on pace, course/distance suitability, Topspeed/RPR edge, and value protection.
Return strictly valid JSON with keys: "vipMessage", "placeOnlyMessage", and "freeTeaserMessage".`;

  const userPrompt = `Date: ${dateStr}
Qualified Selections JSON:
${JSON.stringify(structuredPayload, null, 2)}

Generate three clean Telegram messages in JSON format:
1. "vipMessage": Full VIP card covering every selection with tier (Gold Star / Silver Next Best), race details, horse, jockey/trainer, TS/RPR edge, exact staking & place terms, and concise form verdict.
2. "placeOnlyMessage": Dedicated Betfair SP (BSP) Place-Only Pro bulletin covering only selections where placeEligible is true, specifying target place terms (${selections.map((s) => `${s.pick.name}: ${s.places} places`).join(", ")}). If none are placeEligible, return "".
3. "freeTeaserMessage": Public Saturday Free Teaser showcasing the single strongest selection as a preview with a clean call-to-action for Love To Bet VIP.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 2500,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API HTTP ${res.status}: ${errText}`);
  }

  const data = await res.json();
  const text = data?.content?.[0]?.text || "";
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Claude response did not contain valid JSON: ${text.slice(0, 300)}`);
  }

  return JSON.parse(jsonMatch[0]);
}

// ============================================================================
// 7. TELEGRAM DISPATCHER (DO NOT ALTER)
// ============================================================================
async function sendTelegramMessage(chatId, text) {
  if (!text || !text.trim()) return { skipped: true, reason: "Empty message" };
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would send to ${chatId}:\n${text}\n`);
    return { dryRun: true };
  }
  if (!TELEGRAM_BOT_TOKEN || !chatId) {
    console.warn(`Skipping Telegram dispatch: missing token or chatId (${chatId})`);
    return { skipped: true, reason: "Missing credentials" };
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });

  const payload = await res.json();
  if (!payload.ok) {
    throw new Error(`Telegram error for ${chatId}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

// ============================================================================
// 8. CONCURRENT BATCH RUNNER & MAIN ENTRYPOINT
// ============================================================================
async function fetchAndParseRaceWithFastPath(url, logDiagnostics) {
  // Fast-path: try render=false first (2-3s), fall back to render=true if runners === 0
  let result = null;
  let lastHtml = "";
  let lastStatus = null;

  try {
    const fast = await fetchViaScraperAPI(url, { render: false, maxRetries: 2, timeoutMs: 30000 });
    lastHtml = fast.html;
    lastStatus = fast.status;
    result = parseRacePage(fast.html, url);
  } catch (err) {
    // Ignore fast-path error and fall back to rendered browser fetch
  }

  if (!result || result.runnerCount === 0) {
    const rendered = await fetchViaScraperAPI(url, { render: true, maxRetries: 3, timeoutMs: 65000 });
    lastHtml = rendered.html;
    lastStatus = rendered.status;
    result = parseRacePage(rendered.html, url);
  }

  if (result.runnerCount === 0 && logDiagnostics) {
    console.log("=== DIAGNOSTIC SAMPLE (First Zero-Runner Racecard) ===");
    console.log(`URL: ${url}`);
    console.log(`HTTP Status: ${lastStatus}, HTML Bytes: ${lastHtml.length}`);
    console.log(`Page <title>: ${result.pageTitle}`);
    console.log(`First 20 text lines: ${JSON.stringify(result._sampleLines)}`);
    console.log("======================================================");
  }

  return result;
}

async function run() {
  const dateStr = getTodayDateString();
  const raceUrls = await fetchTodaysRacecards(dateStr);

  const parsedRaces = [];
  let printedDiagnostic = false;

  for (let i = 0; i < raceUrls.length; i += FETCH_CONCURRENCY) {
    const batch = raceUrls.slice(i, i + FETCH_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (url, idx) => {
        const shouldDiag = !printedDiagnostic && idx === 0;
        try {
          const parsed = await fetchAndParseRaceWithFastPath(url, shouldDiag);
          if (parsed.runnerCount === 0 && shouldDiag) {
            printedDiagnostic = true;
          }
          console.log(
            `Parsed ${parsed.course} ${parsed.time}: class=${parsed.raceClass}, hcap=${parsed.isHandicap}, runners=${parsed.runnerCount}, maxTS=${parsed.maxTS}, maxRPR=${parsed.maxRPR}`
          );
          return parsed;
        } catch (err) {
          console.error(`Error fetching/parsing ${url}: ${err.message}`);
          return null;
        }
      })
    );

    for (const r of batchResults) {
      if (r && r.runnerCount > 0) {
        parsedRaces.push(r);
      }
    }
  }

  const selections = [];
  for (const race of parsedRaces) {
    const evaluated = evaluateAndRouteRace(race);
    if (evaluated) {
      selections.push(evaluated);
    }
  }

  let previews = [];
  if (selections.length > 0) {
    const copy = await generateArthurVanceCopy(selections, dateStr);
    await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, copy.vipMessage);

    const hasPlaceSelections = selections.some((s) => s.placeEligible);
    if (hasPlaceSelections && copy.placeOnlyMessage) {
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, copy.placeOnlyMessage);
    }

    if (isSaturdayLondon(dateStr) && copy.freeTeaserMessage) {
      await sendTelegramMessage(TELEGRAM_FREE_CHAT_ID, copy.freeTeaserMessage);
    }

    previews = selections.map((s) => ({
      course: s.race.course,
      time: s.race.time,
      selection: s.pick.name,
      tier: s.tier,
      marketType: s.marketType,
      stakePts: s.stakePts,
    }));
  } else {
    console.log("No qualifying selections matched all criteria today.");
  }

  const summary = {
    date: dateStr,
    dryRun: DRY_RUN,
    racesScanned: parsedRaces.length,
    tipsGenerated: selections.length,
    previews,
  };

  console.log(JSON.stringify(summary, null, 2));
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
