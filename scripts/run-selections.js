import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID;
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID;
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID;
const DRY_RUN = process.env.DRY_RUN === "true";

const FETCH_CONCURRENCY = 5;

const UK_IRE_COURSES = [
  "aintree", "ascot", "ayr", "ballinrobe", "bangor", "bangor-on-dee", "bath",
  "bellewstown", "beverley", "brighton", "carlisle", "cartmel", "catterick",
  "chelmsford", "chelmsford city", "cheltenham", "chepstow", "chester", "clonmel",
  "cork", "curragh", "the curragh", "doncaster", "down royal", "downpatrick",
  "dundalk", "epsom", "epsom downs", "exeter", "fairyhouse", "fakenham",
  "ffos las", "fontwell", "fontwell park", "galway", "goodwood", "gowran park",
  "hamilton", "hamilton park", "haydock", "haydock park", "hereford", "hexham",
  "huntingdon", "kelso", "kempton", "kempton park", "kilbeggan", "killarney",
  "laytown", "leicester", "leopardstown", "limerick", "lingfield", "lingfield park",
  "listowel", "ludlow", "market rasen", "musselburgh", "naas", "navan", "newbury",
  "newcastle", "newmarket", "newton abbot", "nottingham", "perth", "plumpton",
  "pontefract", "punchestown", "redcar", "ripon", "roscommon", "salisbury",
  "sandown", "sandown park", "sedgefield", "sligo", "southwell", "stratford",
  "stratford-on-avon", "taunton", "thirsk", "thurles", "tipperary", "towcester",
  "tramore", "uttoxeter", "warwick", "wetherby", "wexford", "wincanton", "windsor",
  "wolverhampton", "worcester", "yarmouth", "great yarmouth", "york"
];

function getTodayUkDate() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return fmt.format(now);
}

function getUkDayOfWeek() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "long"
  });
  return fmt.format(now);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithScraperApi(targetUrl, options = {}) {
  const { render = true, retries = 3 } = options;
  if (!SCRAPER_API_KEY) {
    throw new Error("Missing SCRAPER_API_KEY");
  }
  const params = new URLSearchParams({
    api_key: SCRAPER_API_KEY,
    url: targetUrl,
    country_code: "uk"
  });
  if (render) {
    params.set("render", "true");
  }
  const apiUrl = `https://api.scraperapi.com/?${params.toString()}`;

  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(apiUrl, {
        headers: {
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        }
      });
      if (res.ok) {
        return await res.text();
      }
      const retryable = [408, 429, 500, 502, 503, 504].includes(res.status);
      lastErr = new Error(`ScraperAPI HTTP ${res.status} for ${targetUrl}`);
      if (!retryable || attempt === retries) {
        throw lastErr;
      }
    } catch (err) {
      lastErr = err;
      if (attempt === retries) throw lastErr;
    }
    await sleep(1500 * attempt);
  }
  throw lastErr;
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
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function htmlToLines(html) {
  if (!html) return [];
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/th|\/h[1-6]|\/span|\/a|\/section|\/article|\/header)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(cleaned)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function isUkOrIreCourse(courseName) {
  if (!courseName) return false;
  const norm = courseName
    .toLowerCase()
    .replace(/\(aw\)|\(a\.w\)|\(ire\)|\(gb\)|\(uk\)/g, "")
    .replace(/[^a-z\s-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return UK_IRE_COURSES.some((c) => norm === c || norm.startsWith(c + " ") || c.startsWith(norm));
}

function normalizeRacecardUrl(rawHref) {
  if (!rawHref) return null;
  let href = decodeHtmlEntities(rawHref).trim();
  if (href.startsWith("/")) {
    href = `https://www.racingpost.com${href}`;
  }
  if (!href.startsWith("http")) return null;
  href = href.split("#")[0].split("?")[0];
  if (!/racingpost\.com\/racecards\//i.test(href)) return null;
  if (/\/(winning-times|results|non-runners|runners-index|stable-tours)/i.test(href)) return null;
  return href;
}

function extractRaceLinksFromHtml(html, targetDate) {
  const raceUrls = new Set();
  const meetingUrls = new Set();

  const patterns = [
    /href=["']([^"']*\/racecards\/[^"']+)["']/gi,
    /["'](\/racecards\/[^"'\\s]+)["']/gi,
    /(https?:\/\/(?:www\.)?racingpost\.com\/racecards\/[^\s"'<>\]+)/gi
  ];

  for (const regex of patterns) {
    let m;
    while ((m = regex.exec(html)) !== null) {
      const url = normalizeRacecardUrl(m[1]);
      if (!url) continue;

      const pathPart = url.replace(/^https?:\/\/(?:www\.)?racingpost\.com\/racecards\/?/i, "");
      const segments = pathPart.split("/").filter(Boolean);

      if (segments.length >= 4) {
        const courseSlug = segments[0];
        const datePart = segments[1];
        if (targetDate && /^\d{4}-\d{2}-\d{2}$/.test(datePart) && datePart !== targetDate) {
          continue;
        }
        if (isUkOrIreCourse(courseSlug.replace(/-/g, " "))) {
          raceUrls.add(url);
        }
      } else if (segments.length === 1 || segments.length === 2) {
        const courseSlug = segments[0];
        if (!/^\d{4}-\d{2}-\d{2}$/.test(courseSlug) && isUkOrIreCourse(courseSlug.replace(/-/g, " "))) {
          meetingUrls.add(url);
        }
      }
    }
  }

  return {
    raceUrls: Array.from(raceUrls),
    meetingUrls: Array.from(meetingUrls)
  };
}

async function fetchTodaysRacecards(targetDate) {
  const primaryUrl = `https://www.racingpost.com/racecards/${targetDate}`;
  console.log(`Fetching index: ${primaryUrl}`);

  let indexHtml = "";
  try {
    indexHtml = await fetchWithScraperApi(primaryUrl, { render: true, retries: 3 });
  } catch (err) {
    console.warn(`Primary date URL failed (${err.message}), trying /racecards...`);
  }

  let { raceUrls, meetingUrls } = extractRaceLinksFromHtml(indexHtml, targetDate);

  if (raceUrls.length === 0) {
    const fallbackUrl = "https://www.racingpost.com/racecards";
    console.log(`Fetching fallback index: ${fallbackUrl}`);
    const fallbackHtml = await fetchWithScraperApi(fallbackUrl, { render: true, retries: 3 });
    const fb = extractRaceLinksFromHtml(fallbackHtml, targetDate);
    raceUrls = Array.from(new Set([...raceUrls, ...fb.raceUrls]));
    meetingUrls = Array.from(new Set([...meetingUrls, ...fb.meetingUrls]));
  }

  const discoveredCourses = new Set(
    raceUrls.map((u) => u.split("/racecards/")[1]?.split("/")[0]?.toLowerCase())
  );

  for (const mUrl of meetingUrls) {
    const mCourse = mUrl.split("/racecards/")[1]?.split("/")[0]?.toLowerCase();
    if (mCourse && !discoveredCourses.has(mCourse)) {
      try {
        console.log(`Expanding collapsed meeting hub: ${mUrl}`);
        const mHtml = await fetchWithScraperApi(mUrl, { render: true, retries: 2 });
        const mExtracted = extractRaceLinksFromHtml(mHtml, targetDate);
        for (const rUrl of mExtracted.raceUrls) {
          raceUrls.push(rUrl);
        }
      } catch (err) {
        console.warn(`Could not expand meeting ${mUrl}: ${err.message}`);
      }
    }
  }

  const uniqueRaceUrls = Array.from(new Set(raceUrls));
  console.log(`Found ${uniqueRaceUrls.length} UK/IRE racecard URLs for ${targetDate}`);
  return uniqueRaceUrls;
}

function parseDistanceToFurlongs(distStr) {
  if (!distStr) return 0;
  const s = distStr.toLowerCase().replace(/\s+/g, "");
  let furlongs = 0;

  const milesMatch = s.match(/(\d+)m/);
  if (milesMatch) {
    furlongs += parseInt(milesMatch[1], 10) * 8;
  }

  const furMatch = s.match(/(\d+)(½|\.5|¾|\.75|¼|\.25)?f/);
  if (furMatch) {
    furlongs += parseInt(furMatch[1], 10);
    if (furMatch[2] === "½" || furMatch[2] === ".5") furlongs += 0.5;
    if (furMatch[2] === "¾" || furMatch[2] === ".75") furlongs += 0.75;
    if (furMatch[2] === "¼" || furMatch[2] === ".25") furlongs += 0.25;
  }

  const ydsMatch = s.match(/(\d+)y/);
  if (ydsMatch) {
    furlongs += parseInt(ydsMatch[1], 10) / 220;
  }

  return Math.round(furlongs * 100) / 100;
}

function parseFractionalOdds(oddsStr) {
  if (!oddsStr) return null;
  const s = oddsStr.trim().toLowerCase();
  if (s === "evs" || s === "evens") return 2.0;
  const frac = s.match(/^(\d+)\s*[\/-]\s*(\d+)$/);
  if (frac) {
    const num = parseFloat(frac[1]);
    const den = parseFloat(frac[2]);
    if (den > 0) return Math.round((num / den + 1) * 100) / 100;
  }
  const dec = parseFloat(s);
  if (!Number.isNaN(dec) && dec > 1) return dec;
  return null;
}

function titleCase(str) {
  if (!str) return "";
  return str
    .toLowerCase()
    .split(" ")
    .map((w) => {
      if (w === "(aw)" || w === "(ire)") return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

function parseRaceMetadataFromUrl(url) {
  try {
    const parts = url.replace(/^https?:\/\/(?:www\.)?racingpost\.com\/racecards\/?/i, "").split("/");
    const courseSlug = parts[0] || "";
    const dateStr = parts[1] || "";
    const timeStr = parts[2] || "";
    const course = titleCase(courseSlug.replace(/-/g, " "));
    const time = /^\d{2}:\d{2}$/.test(timeStr) ? timeStr : "";
    return { course, date: dateStr, time };
  } catch {
    return { course: "", date: "", time: "" };
  }
}

function parseBettingForecast(lines) {
  const forecastMap = {};
  const fcIdx = lines.findIndex((l) => /betting forecast/i.test(l));
  if (fcIdx === -1) return forecastMap;

  const fcBlock = lines.slice(fcIdx, fcIdx + 12).join(" ");
  const cleanBlock = fcBlock.replace(/^.*?betting forecast\s*:?\s*/i, "");
  const entryRegex = /(?:^|,|\s)(\d+\/\d+|evs|evens)\s+([A-Za-z][A-Za-z\s'\-\.]{1,35}?)(?=(?:,|\s+\d+\/\d+|\s+evs|\s+evens|$))/gi;
  let m;
  while ((m = entryRegex.exec(cleanBlock)) !== null) {
    const decOdds = parseFractionalOdds(m[1]);
    const horseName = m[2].replace(/[.,;]+$/, "").trim().toLowerCase();
    if (decOdds && horseName.length >= 2) {
      forecastMap[horseName] = {
        fractional: m[1],
        decimal: decOdds
      };
    }
  }
  return forecastMap;
}

function isLikelyHorseName(line) {
  if (!line) return false;
  if (line.length < 2 || line.length > 36) return false;
  if (/^\d+$/.test(line)) return false;
  if (/^(or|ts|rpr|cd|c|d|bf|j|t|age|wgt|form|draw|no|odds|sp|tips|verdict|betting|forecast|going|class|distance|runners|racecard|full|card|signposts|quotes|predictor|live|watch|free|bets|log in|subscribe|home|racecards|results|news|casino|shop|statistics|pools|guide)$/i.test(line)) {
    return false;
  }
  if (/^(?:OR|TS|RPR|J|T|Age|Wgt)\s*:/i.test(line)) return false;
  if (/^\d{1,2}-\d{1,2}$/.test(line)) return false;
  if (/^\d+\/\d+$/.test(line)) return false;
  if (/^(?:IRE|GB|FR|GER|USA|ITY|AUS|NZ)$/i.test(line)) return false;
  if (!/[A-Za-z]{2,}/.test(line)) return false;
  const bannedPhrases = [
    "racing post", "betting forecast", "spotlight", "verdict", "non-runner",
    "non runner", "free bets", "bookmaker", "amble responsibly", "gamstop",
    "copyright", "log in", "sign up", "my bookmakers", "horse tracker",
    "digital newspaper", "today's racecards", "going and non-runners",
    "show all racecards", "watch live", "standard time", "prize money",
    "total prize", "winner", "each-way", "places", "handicap", "hurdle",
    "chase", "stakes", "novice", "maiden", "claiming", "selling", "bumper"
  ];
  const lower = line.toLowerCase();
  if (bannedPhrases.some((p) => lower.includes(p))) return false;
  return /^[A-Za-z0-9'\-\.\s\(\)]+$/.test(line);
}

function parseRatingValue(str) {
  if (!str) return 0;
  const cleaned = str.trim();
  if (cleaned === "-" || cleaned === "—" || cleaned === "–") return 0;
  const m = cleaned.match(/^(\d{2,3})$/);
  return m ? parseInt(m[1], 10) : 0;
}

function parseRunnersFromDomLines(lines, forecastMap) {
  const runners = [];
  const seenNames = new Set();

  // Strategy A: Anchor on OR / TS / RPR tokens (supports inline "RPR: 120" AND stacked "RPR" -> "120" or "-")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hasInlineRating = /(?:OR|TS|RPR)\s*:?\s*(?:\d{2,3}|-|—)/i.test(line);
    const isStandaloneRatingLabel = /^(?:OR|TS|RPR)$/i.test(line);

    if (!hasInlineRating && !isStandaloneRatingLabel) continue;

    // Look backwards up to 18 lines to find the horse name
    let horseName = "";
    let horseIdx = -1;
    for (let back = 1; back <= 18 && i - back >= 0; back++) {
      const candidate = lines[i - back];
      const cleanedCand = candidate
        .replace(/\s*\((?:IRE|GB|FR|GER|USA|ITY|AUS|NZ)\)\s*$/i, "")
        .replace(/^\d{1,2}\s+/, "")
        .trim();
      if (isLikelyHorseName(cleanedCand) && /[A-Z]/.test(cleanedCand)) {
        horseName = cleanedCand;
        horseIdx = i - back;
        break;
      }
    }

    if (!horseName || seenNames.has(horseName.toLowerCase())) continue;

    // Gather the runner's full block from horseIdx - 4 to horseIdx + 24
    const startIdx = Math.max(0, horseIdx - 4);
    const endIdx = Math.min(lines.length, horseIdx + 25);
    const blockLines = lines.slice(startIdx, endIdx);
    const blockText = blockLines.join(" | ");

    // Check Non-Runner status
    const isNonRunner = /NR\s*\(\d+\)/i.test(blockText) || /Non[- ]Runner/i.test(blockText);
    if (isNonRunner) {
      seenNames.add(horseName.toLowerCase());
      continue;
    }

    // Extract OR, TS, RPR from both inline and stacked formats
    let orVal = 0;
    let tsVal = 0;
    let rprVal = 0;

    const inlineOr = blockText.match(/OR\s*:?\s*(\d{2,3})/i);
    if (inlineOr) orVal = parseInt(inlineOr[1], 10);

    const inlineTs = blockText.match(/TS\s*:?\s*(\d{2,3})/i);
    if (inlineTs) tsVal = parseInt(inlineTs[1], 10);

    const inlineRpr = blockText.match(/RPR\s*:?\s*(\d{2,3})/i);
    if (inlineRpr) rprVal = parseInt(inlineRpr[1], 10);

    for (let b = 0; b < blockLines.length - 1; b++) {
      const lbl = blockLines[b].toUpperCase();
      const nxt = blockLines[b + 1];
      if (lbl === "OR" && !orVal) orVal = parseRatingValue(nxt);
      if (lbl === "TS" && !tsVal) tsVal = parseRatingValue(nxt);
      if (lbl === "RPR" && !rprVal) rprVal = parseRatingValue(nxt);
    }

    // Extract CD / C / D badges
    let cdBadge = "";
    if (/CD/.test(blockText)) {
      cdBadge = "CD";
    } else {
      const hasC = /(?:^|\|\s*)C(?:\s*\||$)/.test(blockText);
      const hasD = /(?:^|\|\s*)D(?:\s*\||$)/.test(blockText);
      if (hasC && hasD) cdBadge = "C D";
      else if (hasC) cdBadge = "C";
      else if (hasD) cdBadge = "D";
    }

    // Extract Jockey & Trainer
    let jockey = "";
    let trainer = "";
    const jMatch = blockText.match(/J\s*:\s*([^|]+?)(?=\s*\||$)/i);
    if (jMatch) jockey = jMatch[1].trim();
    const tMatch = blockText.match(/T\s*:\s*([^|]+?)(?=\s*\||$)/i);
    if (tMatch) trainer = tMatch[1].trim();

    for (let b = 0; b < blockLines.length - 1; b++) {
      if (/^J\s*:?$/i.test(blockLines[b]) && !jockey) jockey = blockLines[b + 1];
      if (/^T\s*:?$/i.test(blockLines[b]) && !trainer) trainer = blockLines[b + 1];
    }

    // Extract Form Figures
    let form = "";
    for (const bl of blockLines) {
      if (/^[0-9PFURBD\/-]{2,12}$/i.test(bl) && /\d/.test(bl) && !/^\d{1,2}\/\d{1,2}$/.test(bl)) {
        form = bl;
        break;
      }
    }

    // Extract Saddle Number & Draw
    let saddleNumber = runners.length + 1;
    let draw = null;
    for (let b = 0; b < Math.min(6, blockLines.length); b++) {
      const numM = blockLines[b].match(/^(\d{1,2})$/);
      if (numM) {
        saddleNumber = parseInt(numM[1], 10);
      }
      const drawM = blockLines[b].match(/^\((\d{1,2})\)$/);
      if (drawM) {
        draw = parseInt(drawM[1], 10);
      }
    }

    // Match forecast odds
    const fc = forecastMap[horseName.toLowerCase()] || null;

    seenNames.add(horseName.toLowerCase());
    runners.push({
      saddleNumber,
      draw,
      name: horseName,
      form,
      or: orVal,
      ts: tsVal,
      rpr: rprVal,
      adjustedTs: tsVal,
      adjustedRpr: rprVal,
      cd: cdBadge,
      jockey,
      trainer,
      forecastOdds: fc ? fc.fractional : null,
      forecastDecimal: fc ? fc.decimal : null,
      rawBlock: blockText
    });

    // Advance outer index past this runner's rating cluster
    i = Math.max(i, horseIdx + 8);
  }

  return runners;
}

function extractNextDataFallback(html) {
  try {
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!m) return null;
    const json = JSON.parse(m[1]);
    return json?.props?.pageProps || null;
  } catch {
    return null;
  }
}

async function parseRacePage(url) {
  const urlMeta = parseRaceMetadataFromUrl(url);

  // Fast-path: try render=false first, fallback to render=true if runner ratings aren't in SSR HTML
  let html = "";
  let usedRender = false;
  try {
    html = await fetchWithScraperApi(url, { render: false, retries: 2 });
  } catch {
    html = "";
  }

  const hasRatingsFast = html && (/(?:OR|TS|RPR)/.test(html) || /betting forecast/i.test(html));
  if (!hasRatingsFast || html.length < 15000) {
    html = await fetchWithScraperApi(url, { render: true, retries: 3 });
    usedRender = true;
  }

  const lines = htmlToLines(html);
  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleTag = titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, " ").trim() : "";

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  const headerLines = lines.slice(0, 65);
  const headerBlob = `${titleTag} | ${h1Text} | ${headerLines.join(" | ")}`;

  // Extract race title
  let title = h1Text;
  if (!title || title.length < 6) {
    const titleCandidate = headerLines.find(
      (l) =>
        l.length >= 10 &&
        l.length <= 130 &&
        /(?:handicap|hurdle|chase|stakes|novice|maiden|claiming|selling|flat|bumper|trophy|cup|plate|classic|derby|oaks|guineas|fillies|mares|juvenile)/i.test(l)
    );
    title = titleCandidate || titleTag.split("|")[0]?.trim() || "";
  }

  // Extract UK Class (1-7) or infer Irish Handicap tier
  let raceClass = null;
  const classMatch = headerBlob.match(/(?:Class|Cl)\s*([1-7])/i);
  if (classMatch) {
    raceClass = parseInt(classMatch[1], 10);
  } else if (/(?:Grade\s*[1-3]|Group\s*[1-3]|Listed)/i.test(headerBlob)) {
    raceClass = 1;
  }

  // Detect Handicap across titleTag, h1Text, headerLines, and URL slug
  const isHandicap = /(?:handicap|h'cap|hcap)/i.test(`${titleTag} ${h1Text} ${headerLines.join(" ")} ${url}`);

  // If Irish race (no UK Class label) and is a Handicap, map into Class 1-4 eligibility
  const isIrish = /\(ire\)/i.test(headerBlob) || isIrishCourse(urlMeta.course);
  if (raceClass === null && isIrish && isHandicap) {
    if (/(?:premier|listed|grade|group)/i.test(headerBlob)) {
      raceClass = 1;
    } else if (/(?:0-1[3-9]\d|0-12\d)/.test(headerBlob)) {
      raceClass = 2;
    } else if (/(?:0-11\d|0-10\d|0-9\d|0-8\d)/.test(headerBlob)) {
      raceClass = 3;
    } else {
      raceClass = 4;
    }
  }

  // Extract Distance
  let distanceStr = "";
  const distMatch = headerBlob.match(/(\d+m(?:\s*\d+(?:½|¾|¼)?f)?(?:\s*\d+y)?|\d+(?:½|¾|¼)?f(?:\s*\d+y)?)/i);
  if (distMatch) {
    distanceStr = distMatch[1].replace(/\s+/g, "");
  }
  const distanceFurlongs = parseDistanceToFurlongs(distanceStr);

  // Extract Going
  let going = "";
  const goingMatch = headerBlob.match(/Going\s*:?\s*([A-Za-z\s,\-\(\)]{3,60}?)(?=\s*\||Stalls|Surface|Prize|Total|Runner|TV|RTV|ITV|ATR|$)/i);
  if (goingMatch) {
    going = goingMatch[1].trim();
  } else if (/(?:tapeta|polytrack|fibresand|standard to slow|standard)/i.test(headerBlob)) {
    const awMatch = headerBlob.match(/(Standard To Slow|Standard|Fast|Slow)/i);
    going = awMatch ? awMatch[1] : "Standard";
  }

  // Determine Race Code (Flat vs NH)
  const isNh = /(?:hurdle|chase|nh flat|bumper|national hunt|steeplechase)/i.test(`${title} ${headerBlob}`);
  const code = isNh ? "NH" : "Flat";

  // Extract Betting Forecast & Runners
  const forecastMap = parseBettingForecast(lines);
  let runners = parseRunnersFromDomLines(lines, forecastMap);

  // Fallback to __NEXT_DATA__ if DOM runners came back empty
  if (runners.length === 0) {
    const nextData = extractNextDataFallback(html);
    const nextRunners = nextData?.race?.runners || nextData?.runners || [];
    if (Array.isArray(nextRunners) && nextRunners.length > 0) {
      runners = nextRunners
        .filter((r) => !r.nonRunner && !r.isNonRunner)
        .map((r, idx) => ({
          saddleNumber: r.saddleClothNumber || idx + 1,
          draw: r.draw || null,
          name: r.horseName || r.name || "",
          form: r.form || "",
          or: Number(r.officialRating || r.or || 0),
          ts: Number(r.topspeed || r.ts || 0),
          rpr: Number(r.rpr || 0),
          adjustedTs: Number(r.topspeed || r.ts || 0),
          adjustedRpr: Number(r.rpr || 0),
          cd: r.courseAndDistanceWinner ? "CD" : r.courseWinner && r.distanceWinner ? "C D" : r.courseWinner ? "C" : r.distanceWinner ? "D" : "",
          jockey: r.jockeyName || "",
          trainer: r.trainerName || "",
          forecastOdds: null,
          forecastDecimal: null,
          rawBlock: ""
        }));
    }
  }

  const maxTS = runners.reduce((acc, r) => Math.max(acc, r.ts || 0), 0);
  const maxRPR = runners.reduce((acc, r) => Math.max(acc, r.rpr || 0), 0);

  return {
    url,
    course: urlMeta.course,
    date: urlMeta.date,
    time: urlMeta.time,
    title,
    raceClass,
    isHandicap,
    code,
    distanceStr,
    distanceFurlongs,
    going,
    runners,
    runnerCount: runners.length,
    maxTS,
    maxRPR,
    usedRender,
    lines
  };
}

function isIrishCourse(courseName) {
  const irish = [
    "ballinrobe", "bellewstown", "clonmel", "cork", "curragh", "the curragh",
    "down royal", "downpatrick", "dundalk", "fairyhouse", "galway", "gowran park",
    "kilbeggan", "killarney", "laytown", "leopardstown", "limerick", "listowel",
    "naas", "navan", "punchestown", "roscommon", "sligo", "thurles", "tipperary",
    "tramore", "wexford"
  ];
  const norm = (courseName || "").toLowerCase().replace(/\(aw\)|\(ire\)/g, "").trim();
  return irish.some((c) => norm === c || norm.startsWith(c));
}

// ============================================================================
// CORE SELECTION & STAKING ENGINE (LOCKED IN — DO NOT ALTER)
// ============================================================================
function evaluateAndRouteRace(race) {
  if (!race || !race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;
  if (!race.runners || race.runners.length < 5) return null;

  const f = race.distanceFurlongs;
  const isFlat = race.code === "Flat";
  const isNh = race.code === "NH";

  // Distance rules
  let isLongDistance = false;
  if (isFlat) {
    if (f > 0 && f < 7) {
      if (race.runners.length >= 10) return null;
    } else if (f > 12) {
      isLongDistance = true;
    }
  } else if (isNh) {
    if (f > 0 && f < 16) {
      return null;
    } else if (f > 24) {
      isLongDistance = true;
    }
  }

  // Step 1: Adjusted TS Top 2 + Adjusted RPR Top 3
  const validRunners = race.runners.filter((r) => (r.adjustedTs || r.ts) > 0 || (r.adjustedRpr || r.rpr) > 0);
  if (validRunners.length < 3) return null;

  const byTs = [...validRunners].sort((a, b) => (b.adjustedTs || b.ts) - (a.adjustedTs || a.ts));
  const byRpr = [...validRunners].sort((a, b) => (b.adjustedRpr || b.rpr) - (a.adjustedRpr || a.rpr));

  const top2TsNames = new Set(byTs.slice(0, 2).map((r) => r.name));
  const top3RprNames = new Set(byRpr.slice(0, 3).map((r) => r.name));

  const step1Shortlist = validRunners.filter((r) => top2TsNames.has(r.name) && top3RprNames.has(r.name));
  if (step1Shortlist.length === 0) return null;

  // Step 2: Form & Course/Distance Audit
  const qualified = step1Shortlist.filter((r) => {
    const hasCd = r.cd === "CD";
    const hasCAndD = r.cd === "C D" || (r.cd && r.cd.includes("C") && r.cd.includes("D"));
    if (isLongDistance) {
      return hasCd || hasCAndD;
    }
    return hasCd || hasCAndD || r.cd === "D" || r.cd === "C";
  });

  if (qualified.length === 0) return null;

  // Rank qualified runners by combined TS + RPR
  qualified.sort(
    (a, b) =>
      (b.adjustedTs || b.ts) + (b.adjustedRpr || b.rpr) - ((a.adjustedTs || a.ts) + (a.adjustedRpr || a.rpr))
  );

  const primary = qualified[0];
  const secondary = qualified[1] || null;

  const tier = primary.cd === "CD" ? "GOLD STAR" : "SILVER (NEXT BEST)";
  const count = race.runners.length;

  // Runner-count routing & staking
  let market = "WIN / EACH-WAY";
  let stake = "1 pt Win";
  let placeEligible = false;
  let placeTerms = "Standard";

  if (count >= 5 && count <= 7) {
    market = "WIN ONLY / 2-PLACE";
    stake = tier === "GOLD STAR" ? "1.5 pts Win" : "1 pt Win";
    placeEligible = count === 7;
    placeTerms = count === 7 ? "2 Places (7-from-8 Lock-In)" : "Win Only";
  } else if (count >= 8 && count <= 9) {
    market = "EACH-WAY (3 PLACES)";
    stake = tier === "GOLD STAR" ? "1 pt E/W" : "0.75 pt E/W";
    placeEligible = true;
    placeTerms = "3 Places (1/5 Odds)";
  } else if (count >= 10 && count <= 11) {
    market = "EACH-WAY / PLACE-ONLY PRO";
    stake = tier === "GOLD STAR" ? "1 pt E/W" : "0.75 pt E/W";
    placeEligible = true;
    placeTerms = "3 Places (1/5 Odds)";
  } else if (count >= 12 && count <= 15) {
    market = "EACH-WAY / PLACE-ONLY PRO";
    stake = tier === "GOLD STAR" ? "1 pt E/W" : "0.75 pt E/W";
    placeEligible = true;
    placeTerms = count === 15 ? "3–4 Places (15-from-16 Lock-In)" : "3 Places (1/5 Odds)";
  } else if (count >= 16) {
    market = "EACH-WAY (4 PLACES) / PLACE-ONLY PRO";
    stake = tier === "GOLD STAR" ? "1 pt E/W" : "0.75 pt E/W";
    placeEligible = true;
    placeTerms = "4 Places (1/5 Odds)";
  }

  return {
    race,
    primary,
    secondary,
    tier,
    market,
    stake,
    placeEligible,
    placeTerms
  };
}

// ============================================================================
// CLAUDE FORMATTING (ARTHUR VANCE PERSONA — LOCKED IN)
// ============================================================================
async function formatTipWithClaude(selection) {
  if (!ANTHROPIC_API_KEY) {
    throw new Error("Missing ANTHROPIC_API_KEY");
  }

  const { race, primary, secondary, tier, market, stake, placeTerms } = selection;

  const prompt = `You are Arthur Vance, Chief Form Analyst at Love To Bet (lovetobetracing.com).
Write a crisp, authoritative Telegram betting advisory for the following verified selection.
Use Unicode Bold characters for inline headers (e.g. 𝗧𝗛𝗘 𝗦𝗘𝗟𝗘𝗖𝗧𝗜𝗢𝗡, 𝗧𝗛𝗘 𝗙𝗢𝗥𝗠 & 𝗙𝗜𝗚𝗨𝗥𝗘𝗦, 𝗧𝗛𝗘 𝗩𝗘𝗥𝗗𝗜𝗖𝗧) and do NOT use markdown asterisks (**) or hashtags (#).
Keep it sharp, insightful, and punchy—no fluff.

Race Details:
- Course & Time: ${race.course} ${race.time}
- Race Title: ${race.title}
- Class: Class ${race.raceClass} | Code: ${race.code} | Distance: ${race.distanceStr} | Going: ${race.going || "Standard"}
- Field Size: ${race.runnerCount} runners (${placeTerms})
- Tier: ${tier}
- Recommended Market & Stake: ${market} — ${stake}

Primary Selection:
- Horse: ${primary.name} (Saddle #${primary.saddleNumber}${primary.draw ? `, Draw ${primary.draw}` : ""})
- Jockey / Trainer: ${primary.jockey || "TBC"} / ${primary.trainer || "TBC"}
- Form: ${primary.form || "N/A"}
- Ratings: OR ${primary.or} | TS ${primary.ts} | RPR ${primary.rpr} | Badge: ${primary.cd || "None"}
- Forecast Guide Price: ${primary.forecastOdds || "Check Market"}

${secondary ? `Next Best / Danger: ${secondary.name} (OR ${secondary.or}, TS ${secondary.ts}, RPR ${secondary.rpr}, Badge: ${secondary.cd || "None"})` : ""}`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 650,
      messages: [{ role: "user", content: prompt }]
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API error ${res.status}: ${errText}`);
  }

  const data = await res.json();
  return data?.content?.[0]?.text?.trim() || "";
}

// ============================================================================
// TELEGRAM DISPATCHER (LOCKED IN)
// ============================================================================
async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId || !text) return;
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would send to ${chatId}:
${text}
---`);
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
    const body = await res.text();
    console.error(`Telegram send failed for ${chatId}: ${res.status} ${body}`);
  }
}

async function main() {
  const targetDate = getTodayUkDate();
  const dayOfWeek = getUkDayOfWeek();
  const isSaturday = dayOfWeek.toLowerCase() === "saturday";

  const raceUrls = await fetchTodaysRacecards(targetDate);
  const parsedRaces = [];
  let debugPrinted = false;

  for (let i = 0; i < raceUrls.length; i += FETCH_CONCURRENCY) {
    const batch = raceUrls.slice(i, i + FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (url) => {
        try {
          return await parseRacePage(url);
        } catch (err) {
          console.error(`Failed to parse ${url}: ${err.message}`);
          return null;
        }
      })
    );

    for (const race of results) {
      if (!race) continue;
      parsedRaces.push(race);
      console.log(
        `Parsed ${race.course} ${race.time}: class=${race.raceClass}, hcap=${race.isHandicap}, runners=${race.runnerCount}, maxTS=${race.maxTS}, maxRPR=${race.maxRPR}`
      );

      if (!debugPrinted && race.isHandicap && race.runnerCount > 0) {
        debugPrinted = true;
        const sampleRunners = race.runners.slice(0, 3).map((r) => `${r.name}(OR:${r.or},TS:${r.ts},RPR:${r.rpr},CD:${r.cd || "-"})`);
        console.log(
          `[Debug sample] ${race.course} ${race.time} | title="${race.title}" | dist=${race.distanceStr}(${race.distanceFurlongs}f) | going="${race.going}" | top3=${sampleRunners.join("; ")}`
        );
      }
    }
  }

  const selections = [];
  for (const race of parsedRaces) {
    const sel = evaluateAndRouteRace(race);
    if (sel) selections.push(sel);
  }

  const previews = [];
  for (let idx = 0; idx < selections.length; idx++) {
    const sel = selections[idx];
    const formatted = await formatTipWithClaude(sel);
    previews.push({
      course: sel.race.course,
      time: sel.race.time,
      horse: sel.primary.name,
      tier: sel.tier,
      stake: sel.stake
    });

    await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, formatted);

    if (sel.placeEligible) {
      const placeHeader = `🛡️ 𝗣𝗟𝗔𝗖𝗘-𝗢𝗡𝗟𝗬 𝗣𝗥𝗢 (𝗕𝗦𝗣 𝗦𝗧𝗥𝗔𝗧𝗘𝗚𝗬)

`;
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, placeHeader + formatted);
    }

    if (isSaturday && idx === 0) {
      const freeHeader = `🎁 𝗙𝗥𝗘𝗘 𝗦𝗔𝗧𝗨𝗥𝗗𝗔𝗬 𝗧𝗘𝗔𝗦𝗘𝗥 — 𝗟𝗢𝗩𝗘 𝗧𝗢 𝗕𝗘𝗧

`;
      const freeFooter = `

🔓 Unlock all VIP Gold Star & Place-Only Pro selections: https://lovetobetracing.com`;
      await sendTelegramMessage(TELEGRAM_FREE_CHAT_ID, freeHeader + formatted + freeFooter);
    }
  }

  const summary = {
    date: targetDate,
    dryRun: DRY_RUN,
    racesScanned: parsedRaces.length,
    tipsGenerated: selections.length,
    previews
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
