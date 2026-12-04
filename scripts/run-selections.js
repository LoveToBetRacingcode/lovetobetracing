import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// CONFIGURATION & ENVIRONMENT
// ============================================================================
const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_VIP_CHAT_ID = process.env.TELEGRAM_VIP_CHAT_ID;
const TELEGRAM_PLACE_CHAT_ID = process.env.TELEGRAM_PLACE_CHAT_ID;
const TELEGRAM_FREE_CHAT_ID = process.env.TELEGRAM_FREE_CHAT_ID;
const DRY_RUN = process.env.DRY_RUN === "true";

const FETCH_CONCURRENCY = 5;

const UK_IRE_COURSES = [
  "aintree", "ascot", "ayr", "ballinrobe", "bangor", "bath", "bellewstown",
  "beverley", "brighton", "carlisle", "cartmel", "catterick", "chelmsford",
  "cheltenham", "chepstow", "chester", "clonmel", "cork", "curragh",
  "doncaster", "downpatrick", "down-royal", "dundalk", "epsom", "exeter",
  "fairyhouse", "fakenham", "ffos-las", "fontwell", "galway", "goodwood",
  "gowran-park", "hamilton", "haydock", "hereford", "hexham", "huntingdon",
  "kelso", "kempton", "kilbeggan", "killarney", "laytown", "leicester",
  "leopardstown", "limerick", "lingfield", "listowel", "ludlow", "market-rasen",
  "musselburgh", "naas", "navan", "newbury", "newcastle", "newmarket",
  "newton-abbot", "nottingham", "perth", "plumpton", "pontefract", "punchestown",
  "redcar", "ripon", "roscommon", "salisbury", "sandown", "sedgefield",
  "sligo", "southwell", "stratford", "taunton", "thirsk", "thurles",
  "tipperary", "towcester", "tramore", "uttoxeter", "warwick", "wetherby",
  "wexford", "wincanton", "windsor", "wolverhampton", "worcester", "yarmouth",
  "york"
];

const IRISH_COURSES = new Set([
  "ballinrobe", "bellewstown", "clonmel", "cork", "curragh", "downpatrick",
  "down-royal", "dundalk", "fairyhouse", "galway", "gowran-park", "kilbeggan",
  "killarney", "laytown", "leopardstown", "limerick", "listowel", "naas",
  "navan", "punchestown", "roscommon", "sligo", "thurles", "tipperary",
  "tramore", "wexford"
]);

// ============================================================================
// UTILITY HELPERS
// ============================================================================
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getTodayLondonISO() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function getLondonDayOfWeek() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "long",
  }).format(new Date());
}

function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function htmlToLines(html) {
  if (!html) return [];
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<\/(div|p|li|tr|td|th|h[1-6]|section|article|header|footer|span|a|dd|dt|br)[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(cleaned)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function parseFractionalOdds(oddsStr) {
  if (!oddsStr) return null;
  const s = String(oddsStr).trim().toLowerCase();
  if (s === "evs" || s === "evens") return 2.0;
  const m = s.match(/^(\d+)\s*[\/\-]\s*(\d+)$/);
  if (m) {
    const num = parseFloat(m[1]);
    const den = parseFloat(m[2]);
    if (den > 0) return num / den + 1;
  }
  const dec = parseFloat(s);
  if (!Number.isNaN(dec) && dec > 1) return dec;
  return null;
}

function parseDistanceToFurlongs(distText) {
  if (!distText) return null;
  const clean = distText
    .toLowerCase()
    .replace(/½/g, ".5")
    .replace(/¼/g, ".25")
    .replace(/¾/g, ".75")
    .replace(/\s+/g, "");

  let miles = 0;
  let furlongs = 0;
  let yards = 0;

  const mMatch = clean.match(/(\d+(?:\.\d+)?)m/);
  if (mMatch) miles = parseFloat(mMatch[1]);

  const fMatch = clean.match(/(\d+(?:\.\d+)?)f/);
  if (fMatch) furlongs = parseFloat(fMatch[1]);

  const yMatch = clean.match(/(\d+)y/);
  if (yMatch) yards = parseFloat(yMatch[1]);

  const total = miles * 8 + furlongs + yards / 220;
  return total > 0 ? Math.round(total * 100) / 100 : null;
}

function isUkOrIreUrl(url) {
  const lower = url.toLowerCase();
  return UK_IRE_COURSES.some((course) => lower.includes(`/${course}/`));
}

function isIrishUrl(url) {
  const lower = url.toLowerCase();
  for (const course of IRISH_COURSES) {
    if (lower.includes(`/${course}/`)) return true;
  }
  return false;
}

// ============================================================================
// SCRAPERAPI FETCHER WITH RETRY
// ============================================================================
async function fetchViaScraperApi(targetUrl, options = {}) {
  const { render = true, retries = 3 } = options;
  if (!SCRAPER_API_KEY) {
    throw new Error("SCRAPER_API_KEY is not set in environment.");
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const apiUrl = new URL("https://api.scraperapi.com");
      apiUrl.searchParams.set("api_key", SCRAPER_API_KEY);
      apiUrl.searchParams.set("url", targetUrl);
      apiUrl.searchParams.set("country_code", "uk");
      if (render) {
        apiUrl.searchParams.set("render", "true");
      }

      const res = await fetch(apiUrl.toString(), {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml" },
      });

      if (res.ok) {
        const html = await res.text();
        if (html && html.length > 500) {
          return { ok: true, status: res.status, html };
        }
      }

      if ([429, 500, 502, 503, 504].includes(res.status) && attempt < retries) {
        await sleep(1500 * attempt);
        continue;
      }

      return { ok: false, status: res.status, html: "" };
    } catch (err) {
      if (attempt < retries) {
        await sleep(1500 * attempt);
        continue;
      }
      return { ok: false, status: 0, html: "", error: err.message };
    }
  }
  return { ok: false, status: 0, html: "" };
}

// ============================================================================
// MEETING & RACECARD URL DISCOVERY
// ============================================================================
function extractRaceUrlsFromHtml(html, dateStr) {
  const found = new Set();
  if (!html) return found;

  const normalized = html.replace(/\\\//g, "/");
  const absRegex = new RegExp(
    "https?:\\/\\/(?:www\\.)?racingpost\\.com\\/racecards\\/[^\\s\"'<>\\\\]+",
    "gi"
  );
  const relRegex = new RegExp(
    "[\"'](\\/racecards\\/[^\\s\"'<>\\\\]+)[\"']",
    "gi"
  );

  let m;
  while ((m = absRegex.exec(normalized)) !== null) {
    found.add(m[0].split("#")[0].split("?")[0]);
  }
  while ((m = relRegex.exec(normalized)) !== null) {
    found.add(`https://www.racingpost.com${m[1].split("#")[0].split("?")[0]}`);
  }

  const validRaceUrls = new Set();
  for (const rawUrl of found) {
    const clean = rawUrl.replace(/\/+$/, "");
    const parts = clean.replace(/^https?:\/\/(www\.)?racingpost\.com/, "").split("/").filter(Boolean);
    if (parts[0] !== "racecards") continue;
    if (parts.length >= 5 && /^\d{4}-\d{2}-\d{2}$/.test(parts[3]) && /^\d+$/.test(parts[4])) {
      if (!dateStr || parts[3] === dateStr) {
        if (isUkOrIreUrl(clean)) {
          validRaceUrls.add(clean);
        }
      }
    }
  }

  return validRaceUrls;
}

async function fetchTodaysRacecards(dateStr) {
  const indexUrls = [
    `https://www.racingpost.com/racecards/${dateStr}`,
    "https://www.racingpost.com/racecards",
  ];

  const allRaceUrls = new Set();

  for (const indexUrl of indexUrls) {
    console.log(`Fetching index: ${indexUrl}`);
    const resp = await fetchViaScraperApi(indexUrl, { render: true, retries: 3 });
    if (!resp.ok) {
      console.warn(`Index fetch failed (${resp.status}) for ${indexUrl}`);
      continue;
    }
    const urls = extractRaceUrlsFromHtml(resp.html, dateStr);
    for (const u of urls) allRaceUrls.add(u);
    if (allRaceUrls.size > 0) break;
  }

  const sortedUrls = Array.from(allRaceUrls).sort();
  console.log(`Found ${sortedUrls.length} UK/IRE racecard URLs for ${dateStr}`);
  return sortedUrls;
}

// ============================================================================
// RENDERED DOM RACECARD PARSER
// ============================================================================
function extractTitleAndHeaderMeta(html, lines, raceUrl) {
  let title = "";
  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleTagMatch) {
    title = decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, " ").trim();
  }

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match
    ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
    : "";

  let course = "";
  let time = "";

  const urlParts = raceUrl.replace(/^https?:\/\/(www\.)?racingpost\.com/, "").split("/").filter(Boolean);
  if (urlParts[1]) {
    course = urlParts[1]
      .split("-")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  }

  const headerSlice = lines.slice(0, 90);
  for (const line of headerSlice) {
    if (!time) {
      const tMatch = line.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
      if (tMatch) time = tMatch[0];
    }
  }

  let bestTitle = h1Text || title;
  for (const line of headerSlice) {
    if (
      /(handicap|hurdle|chase|stakes|maiden|novice|nh flat|bumper|trophy|cup|plate|classic|nursery|fillies)/i.test(
        line
      ) &&
      line.length >= 12 &&
      line.length <= 160 &&
      !/log in|free bets|racecards/i.test(line)
    ) {
      bestTitle = line;
      break;
    }
  }

  const combinedHeader = [title, h1Text, ...headerSlice].join(" | ");

  let raceClass = null;
  const classMatch = combinedHeader.match(/\b(?:Class|Cl)\s*([1-6])\b/i);
  if (classMatch) {
    raceClass = parseInt(classMatch[1], 10);
  } else if (/\bGroup\s*[123]\b|\bGrade\s*[123]\b|\bListed\b/i.test(combinedHeader)) {
    raceClass = 1;
  }

  const isHandicap =
    /\bhandicap\b|\bh'cap\b|\bhcap\b|\bnursery\b/i.test(combinedHeader) ||
    /\(\s*\d+\s*-\s*\d+\s*\)/.test(combinedHeader);

  if (raceClass === null && isIrishUrl(raceUrl) && isHandicap) {
    const bandMatch = combinedHeader.match(/\(\s*(?:\d+yo\+?\s*)?(\d+)\s*-\s*(\d+)\s*\)/i);
    if (bandMatch) {
      const topRating = parseInt(bandMatch[2], 10);
      if (topRating >= 95) raceClass = 2;
      else if (topRating >= 80) raceClass = 3;
      else if (topRating >= 68) raceClass = 4;
      else raceClass = 5;
    } else if (/premier\s+handicap/i.test(combinedHeader)) {
      raceClass = 2;
    } else {
      raceClass = 4;
    }
  }

  let distanceText = "";
  let distanceFurlongs = null;
  for (const line of headerSlice) {
    const dMatch = line.match(/\b(\d+m(?:\s*\d+(?:½|¼|¾)?f)?(?:\s*\d+y)?|\d+(?:½|¼|¾)?f(?:\s*\d+y)?)\b/i);
    if (dMatch) {
      const parsed = parseDistanceToFurlongs(dMatch[1]);
      if (parsed && parsed >= 5 && parsed <= 36) {
        distanceText = dMatch[1];
        distanceFurlongs = parsed;
        break;
      }
    }
  }

  let going = "Unknown";
  const goingMatch = combinedHeader.match(
    /\bGoing[:\s-]+([A-Za-z\s,-]+?)(?=\s*(?:\||GoingStick|Rail|Weather|Stalls|Surface|12:|13:|14:|15:|16:|17:|18:|19:|20:|$))/i
  );
  if (goingMatch) {
    going = goingMatch[1].trim();
  } else {
    const simpleGoing = combinedHeader.match(
      /\b(Heavy|Soft|Good to Soft|Good|Good to Firm|Firm|Standard to Slow|Standard|Slow)\b/i
    );
    if (simpleGoing) going = simpleGoing[1];
  }

  const isAllWeather = /\(AW\)|Tapeta|Polytrack|Fibresand/i.test(combinedHeader);
  const isJump = /\b(Hurdle|Chase|NH Flat|Bumper|Steeplechase)\b/i.test(combinedHeader);
  const code = isJump ? "NH" : "Flat";

  return {
    course,
    time,
    title: bestTitle,
    raceClass,
    isHandicap,
    distanceText,
    distanceFurlongs,
    going,
    isAllWeather,
    code,
  };
}

function extractBettingForecast(lines) {
  const forecastMap = new Map();
  const fullText = lines.join(" ");
  const bfMatch = fullText.match(/Betting Forecast[:\s]+([\s\S]{10,1200}?)(?=(?:Verdict|Spotlight|Postdata|Key Statistics|Non-Runners|$))/i);
  if (!bfMatch) return forecastMap;

  const segment = bfMatch[1];
  const itemRegex = /\b(Evs|Evens|\d+\s*[\/\-]\s*\d+)\s+([A-Za-z0-9'’\-\s]{2,40}?)(?=(?:,|\.|;|\s+(?:Evs|Evens|\d+\s*[\/\-]\s*\d+)\b|$))/gi;
  let m;
  while ((m = itemRegex.exec(segment)) !== null) {
    const oddsStr = m[1].trim();
    const horseName = m[2].trim().toLowerCase();
    const dec = parseFractionalOdds(oddsStr);
    if (horseName && dec) {
      forecastMap.set(horseName, { oddsStr, decimalOdds: dec });
    }
  }
  return forecastMap;
}

function parseRatingValue(token) {
  if (!token) return 0;
  const clean = token.trim();
  if (clean === "-" || clean === "–" || clean === "—") return 0;
  const num = parseInt(clean, 10);
  return !Number.isNaN(num) && num > 0 && num <= 200 ? num : 0;
}

function parseRunnersFromDomLines(lines, forecastMap) {
  const runners = [];
  const nonRunners = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^Non-Runners?[:\s]/i.test(line)) {
      const rest = line.replace(/^Non-Runners?[:\s]*/i, "");
      rest.split(/,|\band\b/i).forEach((n) => {
        const clean = n.replace(/\(\d+\)/g, "").trim().toLowerCase();
        if (clean) nonRunners.add(clean);
      });
    }
    if (/^NR(?:\(\d+\))?$/i.test(line) && i + 1 < lines.length) {
      nonRunners.add(lines[i + 1].trim().toLowerCase());
    }
  }

  const ratingLineIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/\b(?:TS|RPR|OR)\b/.test(lines[i])) {
      ratingLineIndices.push(i);
    }
  }

  const anchors = [];
  for (const idx of ratingLineIndices) {
    if (anchors.length === 0 || idx - anchors[anchors.length - 1] > 8) {
      anchors.push(idx);
    }
  }

  for (let a = 0; a < anchors.length; a++) {
    const center = anchors[a];
    const start = Math.max(0, center - 14);
    const end = Math.min(lines.length - 1, center + 10);
    const block = lines.slice(start, end + 1);
    const blockText = block.join(" | ");

    let orVal = 0;
    let tsVal = 0;
    let rprVal = 0;

    for (let j = 0; j < block.length; j++) {
      const l = block[j];
      const next = j + 1 < block.length ? block[j + 1] : "";

      const orInline = l.match(/\bOR[:\s]+(\d{1,3}|-)\b/i);
      if (orInline) orVal = parseRatingValue(orInline[1]);
      else if (/^OR:?$/i.test(l)) orVal = parseRatingValue(next);

      const tsInline = l.match(/\bTS[:\s]+(\d{1,3}|-)\b/i);
      if (tsInline) tsVal = parseRatingValue(tsInline[1]);
      else if (/^TS:?$/i.test(l)) tsVal = parseRatingValue(next);

      const rprInline = l.match(/\bRPR[:\s]+(\d{1,3}|-)\b/i);
      if (rprInline) rprVal = parseRatingValue(rprInline[1]);
      else if (/^RPR:?$/i.test(l)) rprVal = parseRatingValue(next);
    }

    if (/\bNR(?:\(\d+\))?\b/.test(blockText)) {
      continue;
    }

    let horseName = "";
    let saddleNo = null;
    let draw = null;
    let form = "";

    for (let j = center - start; j >= 0; j--) {
      const candidate = block[j];

      if (!saddleNo) {
        const sdMatch = candidate.match(/^(\d{1,2})\s*(?:\((\d{1,2})\))?$/);
        if (sdMatch) {
          saddleNo = parseInt(sdMatch[1], 10);
          if (sdMatch[2]) draw = parseInt(sdMatch[2], 10);
          continue;
        }
      }

      if (!form && /^[0-9FPUROBD\/\-]{2,12}$/i.test(candidate) && /\d/.test(candidate)) {
        form = candidate;
        continue;
      }

      if (
        !horseName &&
        /^[A-Za-z][A-Za-z0-9'’\-\s]{1,36}(?:\s*\((?:IRE|FR|GB|USA|GER|ITY|NZ|AUS)\))?$/i.test(
          candidate
        ) &&
        !/^(?:OR|TS|RPR|CD|C|D|BF|J:|T:|Age|Weight|Form|Owner|Breeder|Sire|Dam|Silk|Spotlight|Verdict|Postdata|Betting Forecast|Odds|SP|Win|Each Way)/i.test(
          candidate
        )
      ) {
        horseName = candidate.replace(/\s*\((?:IRE|FR|GB|USA|GER|ITY|NZ|AUS)\)$/i, "").trim();
      }
    }

    if (!horseName) continue;
    if (nonRunners.has(horseName.toLowerCase())) continue;

    const hasCD = /\bCD\b/.test(blockText);
    const hasC = hasCD || /\bC\b/.test(blockText);
    const hasD = hasCD || /\bD\b/.test(blockText);

    let jockey = "";
    let trainer = "";
    for (let j = 0; j < block.length; j++) {
      const l = block[j];
      const next = j + 1 < block.length ? block[j + 1] : "";
      const jMatch = l.match(/\bJ[:\s]+([A-Za-z'’\-\.\s]{2,40})/i);
      if (jMatch) jockey = jMatch[1].trim();
      else if (/^J:?$/i.test(l) && next) jockey = next.trim();

      const tMatch = l.match(/\bT[:\s]+([A-Za-z'’\-\.\s]{2,40})/i);
      if (tMatch) trainer = tMatch[1].trim();
      else if (/^T:?$/i.test(l) && next) trainer = next.trim();
    }

    let age = null;
    let weightLbs = null;
    for (const l of block) {
      const wMatch = l.match(/\b(\d{1,2})-(\d{1,2})\b/);
      if (wMatch && !weightLbs) {
        const st = parseInt(wMatch[1], 10);
        const lb = parseInt(wMatch[2], 10);
        if (st >= 7 && st <= 13 && lb <= 13) {
          weightLbs = st * 14 + lb;
        }
      }
      if (/^\d{1,2}$/.test(l) && !age) {
        const aNum = parseInt(l, 10);
        if (aNum >= 2 && aNum <= 15) age = aNum;
      }
    }

    const forecast = forecastMap.get(horseName.toLowerCase()) || null;

    if (!runners.some((r) => r.name.toLowerCase() === horseName.toLowerCase())) {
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
        cd: hasCD,
        c: hasC,
        d: hasD,
        jockey,
        trainer,
        forecastOdds: forecast ? forecast.oddsStr : null,
        decimalOdds: forecast ? forecast.decimalOdds : null,
      });
    }
  }

  return runners;
}

async function parseRacePage(raceUrl) {
  let resp = await fetchViaScraperApi(raceUrl, { render: false, retries: 2 });
  let lines = resp.ok ? htmlToLines(resp.html) : [];
  let forecastMap = extractBettingForecast(lines);
  let runners = parseRunnersFromDomLines(lines, forecastMap);

  if (runners.length === 0) {
    resp = await fetchViaScraperApi(raceUrl, { render: true, retries: 3 });
    lines = resp.ok ? htmlToLines(resp.html) : [];
    forecastMap = extractBettingForecast(lines);
    runners = parseRunnersFromDomLines(lines, forecastMap);
  }

  const meta = extractTitleAndHeaderMeta(resp.html || "", lines, raceUrl);
  const maxTS = runners.reduce((m, r) => Math.max(m, r.ts || 0), 0);
  const maxRPR = runners.reduce((m, r) => Math.max(m, r.rpr || 0), 0);

  console.log(
    `Parsed ${meta.course} ${meta.time}: class=${meta.raceClass}, hcap=${meta.isHandicap}, runners=${runners.length}, maxTS=${maxTS}, maxRPR=${maxRPR}`
  );

  return {
    url: raceUrl,
    ...meta,
    runners,
    runnerCount: runners.length,
    maxTS,
    maxRPR,
  };
}

// ============================================================================
// 3-STEP SELECTION & STAKING ENGINE (CORE LOGIC PRESERVED)
// ============================================================================
function evaluateAndRouteRace(race) {
  if (!race.isHandicap) return null;
  if (!race.raceClass || race.raceClass < 1 || race.raceClass > 4) return null;
  if (race.runnerCount < 5) return null;

  const f = race.distanceFurlongs;
  if (!f) return null;

  if (race.code === "Flat") {
    if (f < 7) {
      if (race.runnerCount >= 10) return null;
    } else if (f > 12) {
      return null;
    }
  } else {
    if (f < 16) return null;
  }

  const validRunners = race.runners.filter((r) => r.ts > 0 || r.rpr > 0);
  if (validRunners.length < 3) return null;

  const byTS = [...validRunners].sort((a, b) => b.ts - a.ts);
  const byRPR = [...validRunners].sort((a, b) => b.rpr - a.rpr);

  const top2TS = new Set(byTS.slice(0, 2).map((r) => r.name));
  const top3RPR = new Set(byRPR.slice(0, 3).map((r) => r.name));

  const step1Candidates = validRunners.filter(
    (r) => top2TS.has(r.name) && top3RPR.has(r.name)
  );
  if (step1Candidates.length === 0) return null;

  const qualified = [];
  for (const horse of step1Candidates) {
    if (race.code === "NH" && f > 24 && !horse.cd && !(horse.c && horse.d)) {
      continue;
    }

    if (horse.form && /(?:PP|FF|UU)$/.test(horse.form)) {
      continue;
    }

    const tier = horse.cd ? "GOLD" : horse.c && horse.d ? "SILVER" : null;
    if (!tier) continue;

    qualified.push({
      ...horse,
      tier,
      tsRank: byTS.findIndex((r) => r.name === horse.name) + 1,
      rprRank: byRPR.findIndex((r) => r.name === horse.name) + 1,
    });
  }

  if (qualified.length === 0) return null;

  qualified.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === "GOLD" ? -1 : 1;
    return b.rpr + b.ts - (a.rpr + a.ts);
  });

  const selection = qualified[0];

  const rc = race.runnerCount;
  let stakingPlan = "";
  let placeEligible = false;
  let vipMarket = "";

  if (rc >= 5 && rc <= 7) {
    vipMarket = "Win Only (BSP / Best Odds)";
    stakingPlan = selection.tier === "GOLD" ? "1.5 pts Win" : "1.0 pt Win";
    placeEligible = rc === 7;
  } else if (rc >= 8 && rc <= 9) {
    vipMarket = "Win / Place Split (3 Places)";
    stakingPlan = selection.tier === "GOLD" ? "1.0 pt Win / 1.5 pts Place (BSP)" : "0.75 pt Win / 1.0 pt Place (BSP)";
    placeEligible = true;
  } else if (rc >= 10 && rc <= 11) {
    vipMarket = "Each-Way or Win/Place Split (3 Places)";
    stakingPlan = selection.tier === "GOLD" ? "1.0 pt Each-Way (3 Places)" : "0.75 pt Each-Way (3 Places)";
    placeEligible = true;
  } else if (rc >= 12 && rc <= 15) {
    vipMarket = "Each-Way / BSP Place (3 Places)";
    stakingPlan = selection.tier === "GOLD" ? "1.0 pt Each-Way (3 Places)" : "0.75 pt Each-Way (3 Places)";
    placeEligible = true;
  } else {
    vipMarket = "Each-Way / Extra Place (4 Places)";
    stakingPlan = selection.tier === "GOLD" ? "1.0 pt Each-Way (4 Places)" : "0.75 pt Each-Way (4 Places)";
    placeEligible = true;
  }

  return {
    race,
    selection,
    tier: selection.tier,
    vipMarket,
    stakingPlan,
    placeEligible,
  };
}

// ============================================================================
// CLAUDE COPYWRITING (ARTHUR VANCE PERSONA)
// ============================================================================
async function generateArthurVanceCopy(qualifiedRaces, dateStr) {
  if (!ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set in environment.");
  }

  const payloadSummary = qualifiedRaces.map((q) => ({
    course: q.race.course,
    time: q.race.time,
    title: q.race.title,
    class: q.race.raceClass,
    distance: q.race.distanceText,
    going: q.race.going,
    runners: q.race.runnerCount,
    horse: q.selection.name,
    tier: q.tier,
    or: q.selection.or,
    ts: q.selection.ts,
    tsRank: q.selection.tsRank,
    rpr: q.selection.rpr,
    rprRank: q.selection.rprRank,
    cdBadge: q.selection.cd ? "CD" : "C & D",
    jockey: q.selection.jockey,
    trainer: q.selection.trainer,
    form: q.selection.form,
    forecastOdds: q.selection.forecastOdds || "Market",
    vipMarket: q.vipMarket,
    stakingPlan: q.stakingPlan,
    placeEligible: q.placeEligible,
  }));

  const systemPrompt = `You are Arthur Vance, lead form analyst and mathematical strategist for Love To Bet (lovetobetracing.com).
Write sharp, authoritative, disciplined British horseracing analysis with zero hype or exclamation spam.
Use Unicode Bold Inline Headers (e.g., 𝗔𝗿𝘁𝗵𝘂𝗿 𝗩𝗮𝗻𝗰𝗲 — 𝗗𝗮𝗶𝗹𝘆 𝗩𝗜𝗣 𝗖𝗮𝗿𝗱) suitable for Telegram plain/Markdown-free readability.
Return strict JSON with keys: "vipMessage", "placeOnlyMessage", "freeTeaserMessage".`;

  const userPrompt = `Date: ${dateStr}
Qualified Selections:
${JSON.stringify(payloadSummary, null, 2)}

Generate three Telegram dispatches:
1. "vipMessage": Full VIP card covering all qualified selections with Gold Star / Silver Next Best tag, course/time, horse name, OR/TS/RPR ratings, CD/C&D edge, jockey/trainer, and exact staking plan.
2. "placeOnlyMessage": Betfair SP (BSP) Place-Only Pro bulletin covering all placeEligible selections (or empty string if none).
3. "freeTeaserMessage": Crisp Saturday/public teaser highlighting the top-rated selection without giving away the full VIP staking sheet.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 2000,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const rawText = data?.content?.[0]?.text || "{}";
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
}

// ============================================================================
// TELEGRAM DISPATCHER
// ============================================================================
async function sendTelegramMessage(chatId, text) {
  if (!text || !text.trim()) return;
  if (DRY_RUN) {
    console.log(`[DRY_RUN] Would send to ${chatId}:\n${text}\n`);
    return;
  }
  if (!TELEGRAM_BOT_TOKEN || !chatId) {
    console.warn("Missing TELEGRAM_BOT_TOKEN or chatId; skipping send.");
    return;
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

  if (!res.ok) {
    const err = await res.text();
    console.error(`Telegram send failed (${res.status}): ${err}`);
  }
}

// ============================================================================
// MAIN EXECUTION PIPELINE
// ============================================================================
async function main() {
  const dateStr = getTodayLondonISO();
  const dayOfWeek = getLondonDayOfWeek();

  const raceUrls = await fetchTodaysRacecards(dateStr);
  const parsedRaces = [];

  for (let i = 0; i < raceUrls.length; i += FETCH_CONCURRENCY) {
    const batch = raceUrls.slice(i, i + FETCH_CONCURRENCY);
    const results = await Promise.all(batch.map((u) => parseRacePage(u)));
    parsedRaces.push(...results);
  }

  const debugTarget = parsedRaces.find((r) => r.isHandicap) || parsedRaces[0];
  if (debugTarget) {
    console.log(
      `[Debug sample] ${debugTarget.course} ${debugTarget.time} | title="${debugTarget.title}" | class=${debugTarget.raceClass} | hcap=${debugTarget.isHandicap} | dist=${debugTarget.distanceText} (${debugTarget.distanceFurlongs}f) | going="${debugTarget.going}" | runners=${debugTarget.runnerCount} | sampleRunner=${JSON.stringify(debugTarget.runners[0] || null)}`
    );
  }

  const qualified = [];
  for (const race of parsedRaces) {
    const result = evaluateAndRouteRace(race);
    if (result) qualified.push(result);
  }

  const previews = [];

  if (qualified.length > 0) {
    const copy = await generateArthurVanceCopy(qualified, dateStr);
    previews.push(copy);

    await sendTelegramMessage(TELEGRAM_VIP_CHAT_ID, copy.vipMessage);

    if (copy.placeOnlyMessage && qualified.some((q) => q.placeEligible)) {
      await sendTelegramMessage(TELEGRAM_PLACE_CHAT_ID, copy.placeOnlyMessage);
    }

    if (dayOfWeek === "Saturday" && copy.freeTeaserMessage) {
      await sendTelegramMessage(TELEGRAM_FREE_CHAT_ID, copy.freeTeaserMessage);
    }
  }

  console.log(
    JSON.stringify(
      {
        date: dateStr,
        dryRun: DRY_RUN,
        racesScanned: parsedRaces.length,
        tipsGenerated: qualified.length,
        previews,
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
