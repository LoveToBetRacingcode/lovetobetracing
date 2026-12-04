import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY || "";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID || "";
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID || "";
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID || "";
const DRY_RUN = String(process.env.DRY_RUN || "false").toLowerCase() === "true";

const FETCH_CONCURRENCY = 5;
const MAX_RETRIES = 3;
let loggedZeroRunnerDiag = false;

function getLondonDateInfo() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dateStr = fmt.format(now);
  const weekdayFmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "long",
  });
  const weekday = weekdayFmt.format(now);
  return { dateStr, weekday, isSaturday: weekday.toLowerCase() === "saturday" };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchViaScraperApi(targetUrl, { render = false } = {}) {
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

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), render ? 65000 : 30000);
      const res = await fetch(scraperUrl, { signal: controller.signal });
      clearTimeout(timeout);

      const html = await res.text();
      if ([429, 500, 502, 503, 504].includes(res.status)) {
        lastErr = new Error(`HTTP ${res.status} for ${targetUrl}`);
        if (attempt < MAX_RETRIES) {
          await sleep(1500 * attempt);
          continue;
        }
      }
      return { status: res.status, html };
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES) {
        await sleep(1500 * attempt);
      }
    }
  }
  throw lastErr || new Error(`Failed fetching ${targetUrl}`);
}

function decodeHtmlEntities(str) {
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
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function htmlToLines(html) {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "\n");
  const withBreaks = withoutScripts
    .replace(/<\/(div|p|li|tr|h1|h2|h3|h4|h5|h6|section|article|header|footer|span|td|th|a)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");
  const stripped = decodeHtmlEntities(withBreaks.replace(/<[^>]+>/g, " "));
  return stripped
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim() : "";
}

function isUkOrIreRaceUrl(url) {
  if (!url.includes("/racecards/")) return false;
  const lower = url.toLowerCase();
  const excluded = [
    "-fr-",
    "-usa-",
    "-uae-",
    "-aus-",
    "-saf-",
    "-ger-",
    "-ity-",
    "-jpn-",
    "-hk-",
    "meydan",
    "deauville",
    "chantilly",
    "longchamp",
    "auteuil",
    "cagnes",
    "pau-",
    "sha-tin",
    "happy-valley",
    "gulfstream",
    "santa-anita",
    "aqueduct",
    "turffontein",
    "kenilworth",
    "greyville",
    "flemington",
    "randwick",
  ];
  if (excluded.some((ex) => lower.includes(ex))) return false;
  return /\/racecards\/[^/]+\/[^/]+\/\d{4}-\d{2}-\d{2}\/\d+\/?$/i.test(url);
}

function extractRaceUrlsFromHtml(html, dateStr) {
  const found = new Set();
  const absRegex = /https?:\/\/(?:www\.)?racingpost\.com(\/racecards\/[^"'\\\s<>]+)/gi;
  let m;
  while ((m = absRegex.exec(html)) !== null) {
    const clean = `https://www.racingpost.com${m[1].split("?")[0].split("#")[0]}`;
    if (clean.includes(dateStr) && isUkOrIreRaceUrl(clean)) found.add(clean);
  }
  const relRegex = /["'](\/racecards\/[^"'\\\s<>]+)["']/gi;
  while ((m = relRegex.exec(html)) !== null) {
    const clean = `https://www.racingpost.com${m[1].split("?")[0].split("#")[0]}`;
    if (clean.includes(dateStr) && isUkOrIreRaceUrl(clean)) found.add(clean);
  }
  return Array.from(found);
}

async function fetchTodaysRacecards(dateStr) {
  const indexUrls = [
    `https://www.racingpost.com/racecards/${dateStr}`,
    "https://www.racingpost.com/racecards",
  ];

  let raceUrls = [];
  for (const idxUrl of indexUrls) {
    console.log(`Fetching index: ${idxUrl}`);
    const { html } = await fetchViaScraperApi(idxUrl, { render: true });
    raceUrls = extractRaceUrlsFromHtml(html, dateStr);
    if (raceUrls.length > 0) break;
  }

  raceUrls = Array.from(new Set(raceUrls)).sort();
  console.log(`Found ${raceUrls.length} UK/IRE racecard URLs for ${dateStr}`);
  return raceUrls;
}

function parseDistanceToFurlongs(distStr) {
  if (!distStr) return null;
  const s = distStr.toLowerCase().replace(/\s+/g, "");
  let miles = 0;
  let furlongs = 0;
  const mMatch = s.match(/(\d+(?:\.\d+)?)m/);
  if (mMatch) miles = parseFloat(mMatch[1]);
  const fMatch = s.match(/(\d+(?:\.\d+)?)f/);
  if (fMatch) furlongs = parseFloat(fMatch[1]);
  const total = miles * 8 + furlongs;
  return total > 0 ? total : null;
}

function extractMetadataFromUrl(url) {
  const m = url.match(/\/racecards\/\d+\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/(\d+)/i);
  if (!m) return { courseFromUrl: "", raceId: "" };
  const courseSlug = m[1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return { courseFromUrl: courseSlug, raceId: m[3] };
}

function parseNextDataRunners(html) {
  const scriptMatch = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!scriptMatch) return [];
  try {
    const json = JSON.parse(scriptMatch[1]);
    const runners = [];
    const stack = [json];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }
      if (
        (node.horseName || node.horse_name || node.name) &&
        (node.rpr !== undefined || node.topspeed !== undefined || node.officialRating !== undefined)
      ) {
        const name = String(node.horseName || node.horse_name || node.name || "").trim();
        const isNonRunner = Boolean(node.nonRunner || node.isNonRunner || node.status === "NR");
        if (name && !isNonRunner) {
          runners.push({
            number: Number(node.saddleClothNumber || node.clothNumber || 0) || null,
            draw: Number(node.draw || 0) || null,
            name,
            form: String(node.form || node.recentForm || "").trim(),
            or: Number(node.officialRating || node.or || 0) || null,
            ts: Number(node.topspeed || node.ts || 0) || null,
            rpr: Number(node.rpr || 0) || null,
            cd: Boolean(node.courseAndDistanceWinner || node.cd),
            c: Boolean(node.courseWinner || node.c),
            d: Boolean(node.distanceWinner || node.d),
            jockey: String(node.jockeyName || node.jockey || "").trim(),
            trainer: String(node.trainerName || node.trainer || "").trim(),
            age: Number(node.age || 0) || null,
            weight: String(node.weight || "").trim(),
            odds: String(node.forecastOdds || node.odds || "").trim(),
          });
        }
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === "object") stack.push(val);
      }
    }
    const dedup = new Map();
    for (const r of runners) {
      if (!dedup.has(r.name)) dedup.set(r.name, r);
    }
    return Array.from(dedup.values());
  } catch {
    return [];
  }
}

function parseRunnersFromDomLines(lines, fullText) {
  const nonRunnerNames = new Set();
  const nrRegex = /NR\s*\(\d+\)\s*([A-Za-z0-9'’\-\s]+?)(?=(?:\s*NR\s*\(|\s*Betting Forecast|\s*Verdict|\s*Spotlight|$))/gi;
  let nrMatch;
  while ((nrMatch = nrRegex.exec(fullText)) !== null) {
    const cleaned = nrMatch[1].trim();
    if (cleaned) nonRunnerNames.add(cleaned.toLowerCase());
  }

  const runners = [];
  const seenNames = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Look for RPR / TS / OR markers in proximity
    const hasMetric =
      /\b(?:RPR|TS|OR)\s*[:\-]?\s*\d{2,3}\b/i.test(line) ||
      (/^\d{2,3}$/.test(line) &&
        i > 0 &&
        /^(?:RPR|TS|OR)$/i.test(lines[i - 1]));

    if (!hasMetric) continue;

    // Scan a window around this metric block for the horse card
    const winStart = Math.max(0, i - 14);
    const winEnd = Math.min(lines.length - 1, i + 10);
    const windowLines = lines.slice(winStart, winEnd + 1);
    const windowStr = windowLines.join(" | ");

    let orVal = null;
    let tsVal = null;
    let rprVal = null;

    const orM = windowStr.match(/\bOR\s*[:\-|]?\s*(\d{2,3})\b/i);
    if (orM) orVal = Number(orM[1]);
    const tsM = windowStr.match(/\bTS\s*[:\-|]?\s*(\d{2,3})\b/i);
    if (tsM) tsVal = Number(tsM[1]);
    const rprM = windowStr.match(/\bRPR\s*[:\-|]?\s*(\d{2,3})\b/i);
    if (rprM) rprVal = Number(rprM[1]);

    if (!rprVal && !tsVal) continue;

    let cd = /\bCD\b/.test(windowStr);
    let c = /\bC\b/.test(windowStr);
    let d = /\bD\b/.test(windowStr);

    let jockey = "";
    let trainer = "";
    const jM = windowStr.match(/\bJ:\s*([^|]+?)(?=\s*(?:\||T:|OR|TS|RPR|$))/i);
    if (jM) jockey = jM[1].trim();
    const tM = windowStr.match(/\bT:\s*([^|]+?)(?=\s*(?:\||J:|OR|TS|RPR|$))/i);
    if (tM) trainer = tM[1].trim();

    let form = "";
    const formM = windowStr.match(/\b([0-9PBFUR\/\-]{2,10})\b/);
    if (formM && /[0-9]/.test(formM[1])) form = formM[1];

    // Identify horse name from candidate lines before the metrics
    let horseName = "";
    let saddleNo = null;
    let drawNo = null;

    for (let k = i - 1; k >= winStart; k--) {
      const cand = lines[k];
      if (
        /^(?:OR|TS|RPR|CD|C|D|J:|T:|BF|SP|EVS|\d+\/\d+|\d+\-\d+|\d+st|\d+lb|\d+yo)$/i.test(cand) ||
        /^J:\s*/i.test(cand) ||
        /^T:\s*/i.test(cand) ||
        /^(?:OR|TS|RPR)\s*[:\-]?\s*\d+/i.test(cand) ||
        /^\(\d+\)$/.test(cand) ||
        /^\d{1,2}$/.test(cand)
      ) {
        if (/^\d{1,2}$/.test(cand) && !saddleNo) saddleNo = Number(cand);
        if (/^\(\d{1,2}\)$/.test(cand) && !drawNo) drawNo = Number(cand.replace(/[()]/g, ""));
        continue;
      }

      // Clean leading number/draw if attached (e.g., "4 (2) Desert Flower")
      let cleaned = cand
        .replace(/^\d{1,2}\s*(?:\(\d{1,2}\))?\s+/, "")
        .replace(/\s*\([A-Z]{2,3}\)\s*$/, "")
        .trim();

      if (
        cleaned.length >= 3 &&
        cleaned.length <= 36 &&
        /^[A-Za-z][A-Za-z0-9'’\-\s]+$/.test(cleaned) &&
        !/^(?:Betting|Forecast|Verdict|Spotlight|Going|Class|Distance|Age|Weight|Jockey|Trainer|Form|Odds|Timeform|Racing Post)/i.test(cleaned)
      ) {
        horseName = cleaned;
        break;
      }
    }

    if (!horseName) continue;
    const key = horseName.toLowerCase();
    if (nonRunnerNames.has(key) || seenNames.has(key)) continue;
    seenNames.add(key);

    runners.push({
      number: saddleNo,
      draw: drawNo,
      name: horseName,
      form,
      or: orVal,
      ts: tsVal,
      rpr: rprVal,
      cd,
      c,
      d,
      jockey,
      trainer,
      age: null,
      weight: "",
      odds: "",
    });
  }

  return runners;
}

function parseRacePage(html, url) {
  const { courseFromUrl } = extractMetadataFromUrl(url);
  const titleTag = extractTitle(html);
  const lines = htmlToLines(html);
  const fullText = lines.join(" ");

  // Time (e.g., 13:10 or 1:10)
  let time = "";
  const timeMatch =
    titleTag.match(/\b(\d{1,2}:\d{2})\b/) ||
    fullText.match(/\b(\d{1,2}:\d{2})\b/);
  if (timeMatch) time = timeMatch[1];

  // Course
  let course = courseFromUrl;
  const titleCourseMatch = titleTag.match(/\d{1,2}:\d{2}\s+([A-Za-z\s\(\)\-]+?)\s*(?:\||Racecard|Full)/i);
  if (titleCourseMatch && titleCourseMatch[1].trim()) {
    course = titleCourseMatch[1].trim();
  }

  // Race Title
  let raceTitle = "";
  for (const line of lines.slice(0, 60)) {
    if (
      line.length > 10 &&
      line.length < 140 &&
      /(?:Handicap|Hurdle|Chase|Stakes|Novice|Maiden|Nursery|Trophy|Cup|Plate|Classic)/i.test(line) &&
      !/^Today's racecards/i.test(line)
    ) {
      raceTitle = line;
      break;
    }
  }
  if (!raceTitle) raceTitle = titleTag;

  // Class (1-7)
  let raceClass = null;
  const classMatch = fullText.match(/\b(?:Class|Cl)\s*([1-7])\b/i);
  if (classMatch) raceClass = Number(classMatch[1]);

  // Handicap check
  const isHandicap = /\b(?:handicap|hcap|nursery)\b/i.test(`${raceTitle} ${titleTag}`);

  // Distance
  let distanceText = "";
  const distMatch = fullText.match(/\b(\d+m(?:\d+(?:½|\.5|¼|\.25|¾|\.75)?f)?|\d+(?:½|\.5|¼|\.25|¾|\.75)?f)\b/i);
  if (distMatch) distanceText = distMatch[1];
  const distanceFurlongs = parseDistanceToFurlongs(distanceText);

  // Code (Flat vs NH)
  const isNH = /\b(?:hurdle|chase|national hunt|bumper|nh flat)\b/i.test(`${raceTitle} ${fullText.slice(0, 2500)}`);
  const code = isNH ? "NH" : "Flat";

  // Going
  let going = "";
  const goingMatch = fullText.match(/\bGoing[:\s\-]+([A-Za-z\s,]+?)(?=\s*(?:\(|Class|Cl|\d+m|\d+f|Stalls|Surface|Runners|$))/i);
  if (goingMatch) going = goingMatch[1].trim();

  // Betting Forecast
  let bettingForecast = "";
  const bfMatch = fullText.match(/Betting Forecast[:\s]+([^.]+(?:\.[^.]+)?)/i);
  if (bfMatch) bettingForecast = bfMatch[1].trim().slice(0, 400);

  // Extract runners from rendered DOM first, fallback to __NEXT_DATA__
  let runners = parseRunnersFromDomLines(lines, fullText);
  if (runners.length === 0) {
    runners = parseNextDataRunners(html);
  }

  return {
    url,
    course,
    time,
    raceTitle,
    raceClass,
    isHandicap,
    code,
    distanceText,
    distanceFurlongs,
    going,
    bettingForecast,
    runners,
    _diag: {
      titleTag,
      htmlBytes: html.length,
      sampleLines: lines.slice(0, 20),
    },
  };
}

function evaluateAndRouteRace(race) {
  if (!race || !race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;

  const runners = race.runners || [];
  const runnerCount = runners.length;
  if (runnerCount < 5) return null;

  const f = race.distanceFurlongs;
  if (!f) return null;

  // Distance rules
  const isSprint = race.code === "Flat" && f < 7;
  const isStandardFlat = race.code === "Flat" && f >= 7 && f <= 12;
  const isStandardNH = race.code === "NH" && f >= 16 && f <= 24;
  const isStaying = f > 24;

  if (isSprint && runnerCount >= 10) return null;
  if (!isSprint && !isStandardFlat && !isStandardNH && !isStaying) return null;

  // Step 1: Adjusted TS Top 2 + Adjusted RPR Top 3
  const byTS = [...runners]
    .filter((r) => typeof r.ts === "number" && r.ts > 0)
    .sort((a, b) => b.ts - a.ts);
  const byRPR = [...runners]
    .filter((r) => typeof r.rpr === "number" && r.rpr > 0)
    .sort((a, b) => b.rpr - a.rpr);

  if (byTS.length === 0 || byRPR.length === 0) return null;

  const top2TSNames = new Set(byTS.slice(0, 2).map((r) => r.name));
  const top3RPRNames = new Set(byRPR.slice(0, 3).map((r) => r.name));

  const step1Candidates = runners.filter(
    (r) => top2TSNames.has(r.name) && top3RPRNames.has(r.name)
  );
  if (step1Candidates.length === 0) return null;

  // Step 2: Form & Course/Distance audit
  const qualified = step1Candidates
    .map((r) => {
      const hasCD = Boolean(r.cd);
      const hasCAndD = Boolean(r.c && r.d);
      if (isStaying && !hasCD && !hasCAndD) return null;

      const tier = hasCD ? "GOLD" : hasCAndD ? "SILVER" : null;
      if (!tier) return null;

      return {
        ...r,
        tier,
        tsRank: byTS.findIndex((x) => x.name === r.name) + 1,
        rprRank: byRPR.findIndex((x) => x.name === r.name) + 1,
      };
    })
    .filter(Boolean);

  if (qualified.length === 0) return null;

  // Sort Gold ahead of Silver, then highest combined RPR+TS
  qualified.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === "GOLD" ? -1 : 1;
    return (b.rpr || 0) + (b.ts || 0) - ((a.rpr || 0) + (a.ts || 0));
  });

  const primary = qualified[0];

  // Runner-count routing & staking
  let marketRoute = "WIN_ONLY";
  let placeTerms = "Win Only";
  let stakeAdvice = "1pt Win";

  if (runnerCount >= 16) {
    marketRoute = "EW_4_PLACES";
    placeTerms = "4 Places (1/4 or 1/5 odds)";
    stakeAdvice = primary.tier === "GOLD" ? "1pt E/W (4 Places)" : "0.5pt E/W (4 Places)";
  } else if (runnerCount >= 12) {
    marketRoute = "EW_3_PLACES";
    placeTerms = "3 Places (1/4 odds)";
    stakeAdvice = primary.tier === "GOLD" ? "1pt E/W" : "0.5pt E/W";
  } else if (runnerCount >= 8) {
    marketRoute = "EW_OR_PLACE";
    placeTerms = "3 Places (1/5 odds)";
    stakeAdvice = primary.tier === "GOLD" ? "1pt E/W" : "0.5pt E/W";
  } else {
    marketRoute = "WIN_ONLY";
    placeTerms = "2 Places (Win Priority)";
    stakeAdvice = primary.tier === "GOLD" ? "1.5pt Win" : "1pt Win";
  }

  return {
    race,
    primary,
    secondary: qualified[1] || null,
    runnerCount,
    marketRoute,
    placeTerms,
    stakeAdvice,
  };
}

async function generateArthurVancePreview(selectionObj, dateStr) {
  if (!ANTHROPIC_API_KEY) {
    const { race, primary, stakeAdvice, placeTerms } = selectionObj;
    return `𝗧𝗵𝗲 𝗚𝗼𝗹𝗱 𝗦𝘁𝗮𝗿 𝗦𝗲𝗹𝗲𝗰𝘁𝗶𝗼𝗻 — ${race.time} ${race.course}\n𝗦𝗲𝗹𝗲𝗰𝘁𝗶𝗼𝗻: ${primary.name} (${primary.tier} | ${stakeAdvice})\n𝗧𝗵𝗲 𝗔𝗻𝗴𝗹𝗲: Top-rated on Adjusted TS (#${primary.tsRank}, ${primary.ts}) and RPR (#${primary.rprRank}, ${primary.rpr}) with proven course/distance credentials (${placeTerms}).`;
  }

  const prompt = `You are Arthur Vance, the senior form analyst and mathematician behind Love To Bet (lovetobetracing.com).
Write a sharp, authoritative, concise Telegram racing tip card for the following qualified selection on ${dateStr}.

Use Unicode Mathematical Sans-Serif Bold for inline headers (e.g. 𝗧𝗵𝗲 𝗦𝗲𝗹𝗲𝗰𝘁𝗶𝗼𝗻, 𝗧𝗵𝗲 𝗠𝗮𝘁𝗵 & 𝗙𝗼𝗿𝗺 𝗘𝗱𝗴𝗲, 𝗦𝘁𝗮𝗸𝗶𝗻𝗴 & 𝗠𝗮𝗿𝗸𝗲𝘁 𝗣𝗹𝗮𝗻).
Keep it crisp, punchy, and tailored to UK/Irish racing punters. Do not invent facts beyond the data supplied.

Race: ${selectionObj.race.time} ${selectionObj.race.course} — ${selectionObj.race.raceTitle}
Class: Class ${selectionObj.race.raceClass} | Distance: ${selectionObj.race.distanceText} | Going: ${selectionObj.race.going || "Standard"} | Runners: ${selectionObj.runnerCount}
Betting Forecast: ${selectionObj.race.bettingForecast || "N/A"}
Primary Selection: ${selectionObj.primary.name} (${selectionObj.primary.tier} Tier)
Ratings: OR ${selectionObj.primary.or || "N/A"} | TS ${selectionObj.primary.ts} (Rank #${selectionObj.primary.tsRank}) | RPR ${selectionObj.primary.rpr} (Rank #${selectionObj.primary.rprRank})
Badges: CD=${selectionObj.primary.cd}, C=${selectionObj.primary.c}, D=${selectionObj.primary.d} | Form: ${selectionObj.primary.form || "N/A"}
Jockey / Trainer: ${selectionObj.primary.jockey || "TBC"} / ${selectionObj.primary.trainer || "TBC"}
Staking & Routing: ${selectionObj.stakeAdvice} (${selectionObj.placeTerms})`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 450,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API error ${res.status}: ${errText}`);
  }

  const data = await res.json();
  return data.content?.[0]?.text?.trim() || "";
}

async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId || !text) return;
  if (DRY_RUN) {
    console.log(`[DRY_RUN] Would send to ${chatId}:\n${text}\n---`);
    return;
  }
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    console.error(`Telegram send failed for ${chatId}: ${res.status} ${errText}`);
  }
}

async function processRaceUrl(url) {
  try {
    // Fast-path: try render=false first, fallback to render=true if no runners parsed
    let fetched = await fetchViaScraperApi(url, { render: false });
    let parsed = parseRacePage(fetched.html, url);

    if (parsed.runners.length === 0) {
      fetched = await fetchViaScraperApi(url, { render: true });
      parsed = parseRacePage(fetched.html, url);
    }

    const maxTS = parsed.runners.reduce((m, r) => Math.max(m, r.ts || 0), 0);
    const maxRPR = parsed.runners.reduce((m, r) => Math.max(m, r.rpr || 0), 0);

    console.log(
      `Parsed ${parsed.course} ${parsed.time}: class=${parsed.raceClass}, hcap=${parsed.isHandicap}, runners=${parsed.runners.length}, maxTS=${maxTS}, maxRPR=${maxRPR}`
    );

    if (parsed.runners.length === 0 && !loggedZeroRunnerDiag) {
      loggedZeroRunnerDiag = true;
      console.log("--- DIAGNOSTIC FOR FIRST ZERO-RUNNER PAGE ---");
      console.log("URL:", url);
      console.log("HTTP Status:", fetched.status, "| HTML Bytes:", parsed._diag.htmlBytes);
      console.log("Page Title:", parsed._diag.titleTag);
      console.log("Sample Lines:", JSON.stringify(parsed._diag.sampleLines, null, 2));
      console.log("---------------------------------------------");
    }

    return parsed;
  } catch (err) {
    console.error(`Error processing ${url}: ${err.message}`);
    return null;
  }
}

async function runInBatches(items, batchSize, workerFn) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchRes = await Promise.all(batch.map(workerFn));
    results.push(...batchRes);
  }
  return results;
}

async function main() {
  const { dateStr, isSaturday } = getLondonDateInfo();
  const raceUrls = await fetchTodaysRacecards(dateStr);

  const parsedRaces = (await runInBatches(raceUrls, FETCH_CONCURRENCY, processRaceUrl)).filter(
    (r) => r && r.runners && r.runners.length > 0
  );

  const qualifiedSelections = parsedRaces
    .map(evaluateAndRouteRace)
    .filter(Boolean);

  const previews = [];
  for (const sel of qualifiedSelections) {
    const text = await generateArthurVancePreview(sel, dateStr);
    previews.push({
      course: sel.race.course,
      time: sel.race.time,
      selection: sel.primary.name,
      tier: sel.primary.tier,
      route: sel.marketRoute,
      text,
    });
  }

  if (previews.length > 0) {
    const vipHeader = `🏇 𝗟𝗢𝗩𝗘 𝗧𝗢 𝗕𝗘𝗧 — 𝗩𝗜𝗣 𝗖𝗔𝗥𝗗 (${dateStr})\n\n`;
    const vipBody = previews.map((p) => p.text).join("\n\n━━━━━━━━━━━━━━\n\n");
    await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, vipHeader + vipBody);

    const placePlays = previews.filter((p) => p.route !== "WIN_ONLY");
    if (placePlays.length > 0) {
      const placeHeader = `🎯 𝗣𝗟𝗔𝗖𝗘-𝗢𝗡𝗟𝗬 𝗣𝗥𝗢 (𝗕𝗦𝗣) — ${dateStr}\n\n`;
      const placeBody = placePlays.map((p) => p.text).join("\n\n━━━━━━━━━━━━━━\n\n");
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, placeHeader + placeBody);
    }

    if (isSaturday) {
      const freePick = previews[0];
      const freeMsg = `🔥 𝗙𝗥𝗘𝗘 𝗦𝗔𝗧𝗨𝗥𝗗𝗔𝗬 𝗧𝗘𝗔𝗦𝗘𝗥 — ${dateStr}\n\n${freePick.text}\n\n🔓 Full VIP & Place-Only Pro cards live at lovetobetracing.com`;
      await sendTelegramMessage(TELEGRAM_FREE_CHAT_ID, freeMsg);
    }
  }

  const summary = {
    date: dateStr,
    dryRun: DRY_RUN,
    racesScanned: parsedRaces.length,
    tipsGenerated: previews.length,
    previews: previews.map((p) => ({
      course: p.course,
      time: p.time,
      selection: p.selection,
      tier: p.tier,
      route: p.route,
    })),
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
