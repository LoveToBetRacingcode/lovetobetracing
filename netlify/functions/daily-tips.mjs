import Anthropic from "@anthropic-ai/sdk";
import * as cheerio from "cheerio";

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const MIDWEEK_ONLY_MODE = false;

async function fetchWithScraperApi(targetUrl) {
  const apiKey = (process.env.SCRAPER_API_KEY || "").trim();
  const params = new URLSearchParams({
    api_key: apiKey,
    url: targetUrl,
    country_code: "uk",
    render: "true",
  });
  const fetchUrl = apiKey
    ? "https://api.scraperapi.com/?" + params.toString()
    : targetUrl;

  const res = await fetch(fetchUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-GB,en;q=0.9",
    },
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${targetUrl}`);
  }
  return await res.text();
}

async function fetchTodaysRacecards(dateStr) {
  const baseDomain = "https://www." + "racingpost.com";
  const indexUrl = baseDomain + "/racecards";

  try {
    const html = await fetchWithScraperApi(indexUrl);
    const $ = cheerio.load(html);
    const raceLinks = new Set();
    $('a[href*="/racecards/"]').each((_, el) => {
      const href = $(el).attr("href");
      if (href && /\/racecards\/\d+\/[^/]+\/\d{4}-\d{2}-\d{2}\/\d+/.test(href)) {
        const fullUrl = href.startsWith("http") ? href : baseDomain + href;
           const rpp = JSON.parse($r("#__NEXT_DATA__").html() || "{}")?.props?.pageProps || {};
   const st = rpp.initialState || {};
   console.log("MEETINGS_RACES:", JSON.stringify({ meetings: st.meetings, races: st.races }).slice(0, 2000));
   console.log("RACE_PAGE:", JSON.stringify(st.racePage || st.raceCards || {}).slice(0, 3500));

    const firstUrl = Array.from(raceLinks)[0];
    if (firstUrl) {
      const rHtml = await fetchWithScraperApi(firstUrl);
      const $r = cheerio.load(rHtml);
      const rpp = JSON.parse($r("#__NEXT_DATA__").html() || "{}")?.props?.pageProps || {};
      const st = rpp.initialState || {};
      console.log("MEETINGS_RACES:", JSON.stringify({ meetings: st.meetings, races: st.races }).slice(0, 2000));
      console.log("RACE_PAGE:", JSON.stringify(st.racePage || st.raceCards || {}).slice(0, 3500));
    }
  } catch (err) {
    console.error("Fetch failed:", err.message);
  }

  return Array.of();
}

      const st = rpp.initialState || {};
      console.log("RACE_STATE_KEYS:", Object.keys(st));
      console.log("RACE_STATE_JSON:", JSON.stringify(st).slice(0, 3500));
    }
  } catch (err) {
    console.error("Fetch failed:", err.message);
  }

  return Array.of();
}


function parseRacePage(html, url) {
  const $ = cheerio.load(html);console.log(`DEBUG ${url} -> title="${$("title").text().trim()}", hasNextData=${Boolean($("#__NEXT_DATA__").html())}, runnerRows=${$('[data-test-selector="RC-cardPage-runnerRow"]').length}`);

  let course = $('[data-test-selector="RC-courseHeader__name"]').text().trim();
  let offTime = $('[data-test-selector="RC-courseHeader__time"]').text().trim();
  let title = $('[data-test-selector="RC-header__raceInstanceTitle"]').text().trim();
  let classText = $('[data-test-selector="RC-header__raceClass"]').text().trim();
  let distText = $('[data-test-selector="RC-header__raceDistanceRound"]').text().trim();
  let surfaceText = $('[data-test-selector="RC-header__surface"]').text().trim();
  let goingText = $('[data-test-selector="RC-header__going"]').text().trim();
  let bettingForecast = $('[data-test-selector="RC-bettingForecast"]').text().trim();

  const runners = Array.of();
  let nonRunnerCount = 0;

  // 1. Try Next.js __NEXT_DATA__ JSON payload first (used on modern Racing Post SSR pages)
  const nextDataRaw = $("#__NEXT_DATA__").html();
  if (nextDataRaw) {
    try {
      const nextJson = JSON.parse(nextDataRaw);
      const pageProps = nextJson?.props?.pageProps || {};
      const card = pageProps.racecard || pageProps.race || pageProps.data?.racecard || {};
      const raceInfo = card.race || card;
      if (raceInfo.courseName) course = raceInfo.courseName;
      if (raceInfo.raceTime) offTime = raceInfo.raceTime;
      if (raceInfo.raceTitle) title = raceInfo.raceTitle;
      if (raceInfo.raceClass) classText = `Class ${raceInfo.raceClass}`;
      if (raceInfo.distance) distText = raceInfo.distance;
      if (raceInfo.surface) surfaceText = raceInfo.surface;
      if (raceInfo.going) goingText = raceInfo.going;

      const rawRunners = card.runners || raceInfo.runners || [];
      for (const item of rawRunners) {
        if (item.nonRunner || item.isNonRunner) {
          nonRunnerCount += 1;
          continue;
        }
        const name = (item.horseName || item.name || "").trim();
        if (!name) continue;
        const hasCD = Boolean(item.courseDistanceWinner || item.cd);
        const hasC = Boolean(item.courseWinner || item.c) || hasCD;
        const hasD = Boolean(item.distanceWinner || item.d) || hasCD;
        runners.push({
          name,
          hasCD,
          hasC,
          hasD,
          formFigures: String(item.form || item.formFigures || ""),
          jockey: item.jockeyName || item.jockey?.name || "",
          trainer: item.trainerName || item.trainer?.name || "",
          officialRating: String(item.officialRating || item.or || ""),
          adjustedRpr: parseInt(item.rpr || item.racingPostRating || 0, 10) || 0,
          adjustedTs: parseInt(item.topspeed || item.ts || 0, 10) || 0,
          daysSinceLastRun: parseInt(item.daysSinceLastRun || item.dslr || 0, 10) || null,
          ltoRaceType: String(item.lastRunType || ""),
          ltoDistanceFurlongs: item.lastRunDistance ? parseDistanceToFurlongs(String(item.lastRunDistance)) : null,
          ltoGoing: String(item.lastRunGoing || ""),
          spotlight: String(item.spotlight || item.verdict || ""),
        });
      }
    } catch (_) {
      // Fall back to DOM parsing below
    }
  }

  // 2. Fallback to DOM selectors if __NEXT_DATA__ didn't populate runners
  if (runners.length === 0) {
    $('[data-test-selector="RC-cardPage-runnerRow"]').each((_, row) => {
      const hasNrClass = $(row).hasClass("RC-runnerRow_nonRunner");
      const nrBadge = $(row).find('[data-test-selector="RC-cardPage-runnerNumber"]').text().trim();
      if (hasNrClass || /\bNR\b/.test(nrBadge)) {
        nonRunnerCount += 1;
        return;
      }

      const name = $(row).find('[data-test-selector="RC-cardPage-runnerName"]').text().trim();
      const cdText = $(row).find('[data-test-selector="RC-cardPage-runnerStats-cd"]').text().trim();
      const formFigures = $(row).find('[data-test-selector="RC-cardPage-runnerForm"]').text().trim();
      const jockey = $(row).find('[data-test-selector="RC-cardPage-runnerJockey-name"]').text().trim();
      const trainer = $(row).find('[data-test-selector="RC-cardPage-runnerTrainer-name"]').text().trim();
      const orText = $(row).find('[data-test-selector="RC-cardPage-runnerOr"]').text().trim();
      const rprText = $(row).find('[data-test-selector="RC-cardPage-runnerRpr"]').text().trim();
      const tsText = $(row).find('[data-test-selector="RC-cardPage-runnerTs"]').text().trim();
      const dslrText = $(row).find('[data-test-selector="RC-cardPage-runnerStats-lastRun"]').text().trim();
      const spotlight = $(row).find('[data-test-selector="RC-cardPage-runnerSpotlight"]').text().trim();

      const ltoRaceType = $(row).attr("data-lto-type") || "";
      const ltoDistText = $(row).attr("data-lto-dist") || "";
      const ltoGoing = $(row).attr("data-lto-going") || "";

      const tokens = cdText.split(/\s+/).filter(Boolean);
      const hasCD = tokens.includes("CD");
      const hasC = tokens.includes("C") || hasCD;
      const hasD = tokens.includes("D") || hasCD;

      let ltoDistanceFurlongs = null;
      if (ltoDistText) {
        ltoDistanceFurlongs = parseDistanceToFurlongs(ltoDistText);
      }

      runners.push({
        name,
        hasCD,
        hasC,
        hasD,
        formFigures,
        jockey,
        trainer,
        officialRating: orText,
        adjustedRpr: parseInt(rprText, 10) || 0,
        adjustedTs: parseInt(tsText, 10) || 0,
        daysSinceLastRun: parseInt(dslrText, 10) || null,
        ltoRaceType,
        ltoDistanceFurlongs,
        ltoGoing,
        spotlight,
      });
    });
  }

  const classMatch = classText.match(/Class\s*(\d)/i);
  let raceClass = null;
  if (classMatch) {
    raceClass = parseInt(classMatch.at(1), 10);
  }

  const isHandicap = /handicap/i.test(title);
  const isDivided = /\(Div\s*(I|II|1|2)\)|Division\s*(1|2)/i.test(title);

  let code = "FLAT_TURF";
  if (/hurdle/i.test(title)) {
    code = "HURDLE";
  } else if (/chase/i.test(title)) {
    code = "CHASE";
  } else if (/aw|all-weather|polytrack|tapeta|fibresand/i.test(`${surfaceText} ${course}`)) {
    code = "FLAT_AW";
  }

  const distanceFurlongs = parseDistanceToFurlongs(distText);

  console.log(`Parsed ${course} ${offTime}: class=${raceClass}, hcap=${isHandicap}, runners=${runners.length}, maxTS=${Math.max(0, ...runners.map(r => r.adjustedTs))}, maxRPR=${Math.max(0, ...runners.map(r => r.adjustedRpr))}`);

  return {
    url,
    course,
    offTime,
    title,
    raceClass,
    isHandicap,
    isDivided,
    code,
    distText,
    goingText,
    distanceFurlongs,
    bettingForecast,
    activeRunners: runners.length,
    declaredRunners: runners.length + nonRunnerCount,
    runners,
  };
}
function parseDistanceToFurlongs(distStr) {
  const mMatch = distStr.match(/(\d+)m/);
  const fMatch = distStr.match(/(\d+(?:\.\d+)?)f/);
  let miles = 0;
  let furlongs = 0;
  if (mMatch) miles = parseInt(mMatch.at(1), 10);
  if (fMatch) furlongs = parseFloat(fMatch.at(1));
  return miles * 8 + furlongs;
}

function getTopAdjustedTsQualifiers(runners) {
  const valid = runners
    .filter((r) => r.adjustedTs > 0)
    .sort((a, b) => b.adjustedTs - a.adjustedTs);
  const distinctScores = Array.from(new Set(valid.map((r) => r.adjustedTs))).slice(0, 2);
  const selected = Array.of();
  for (const score of distinctScores) {
    const tierRunners = valid.filter((r) => r.adjustedTs === score);
    if (selected.length + tierRunners.length <= 4) {
      selected.push(...tierRunners);
    } else {
      break;
    }
  }
  return selected;
}

function getTopAdjustedRprQualifiers(runners) {
  const valid = runners
    .filter((r) => r.adjustedRpr > 0)
    .sort((a, b) => b.adjustedRpr - a.adjustedRpr);
  const distinctScores = Array.from(new Set(valid.map((r) => r.adjustedRpr))).slice(0, 3);
  const selected = Array.of();
  for (let i = 0; i < distinctScores.length; i++) {
    const score = distinctScores.at(i);
    const tierRunners = valid.filter((r) => r.adjustedRpr === score);
    if (selected.length + tierRunners.length <= 5) {
      selected.push(...tierRunners);
    } else if (i === 2) {
      if (selected.length < 5) {
        selected.push(tierRunners.at(0));
      }
      break;
    } else {
      break;
    }
  }
  return selected;
}

function evaluateAndRouteRace(race, runDateObj) {
  const allowedClasses = Array.of(1, 2, 3, 4);
  const preferredClasses = Array.of(2, 3, 4);
  const flatCodes = Array.of("FLAT_AW", "FLAT_TURF");
  const nhCodes = Array.of("HURDLE", "CHASE");

  if (!race.isHandicap || race.isDivided) return Array.of();
  if (!allowedClasses.includes(race.raceClass)) return Array.of();
  if (race.activeRunners < 5) return Array.of();

  const turfStart = new Date(Date.UTC(2026, 2, 15));
  if (race.code === "FLAT_TURF") {
    if (runDateObj < turfStart) return Array.of();
  }

  const dist = race.distanceFurlongs;
  let isSweetSpotDistance = false;
  if (flatCodes.includes(race.code)) {
    if (dist >= 7.0) {
      if (dist <= 12.0) isSweetSpotDistance = true;
    }
  }
  if (nhCodes.includes(race.code)) {
    if (dist >= 16.0) {
      if (dist <= 24.0) isSweetSpotDistance = true;
    }
  }

  let isPreferredClassSweetSpot = false;
  if (isSweetSpotDistance) {
    if (preferredClasses.includes(race.raceClass)) isPreferredClassSweetSpot = true;
  }

  let isSpecialistSprint = false;
  if (flatCodes.includes(race.code)) {
    if (dist >= 5.0) {
      if (dist < 7.0) {
        if (preferredClasses.includes(race.raceClass)) {
          if (race.activeRunners < 10) isSpecialistSprint = true;
        }
      }
    }
  }

  let isSpecialistStaying = false;
  if (nhCodes.includes(race.code)) {
    if (dist > 24.0) isSpecialistStaying = true;
  }

  if (!isSweetSpotDistance) {
    if (!isSpecialistSprint) {
      if (!isSpecialistStaying) return Array.of();
    }
  }


  const tsTop = getTopAdjustedTsQualifiers(race.runners);
  const rprTop = getTopAdjustedRprQualifiers(race.runners);
  const rprNames = new Set(rprTop.map((r) => r.name));

  const step1Qualifiers = tsTop.filter((r) => {
    if (!rprNames.has(r.name)) return false;
    if (!isSweetSpotDistance) {
      if (!isSpecialistSprint) {
        const hasCandD = r.hasC ? r.hasD : false;
        return r.hasCD || hasCandD;
      }
    }
    return true;
  });

  if (step1Qualifiers.length === 0) return Array.of();

  const nonHandicapRegex =
    /\b(listed|grade|graded|group|maiden|novice|seller|selling|claimer|claiming|nhf|bumper)\b/i;

  const audited = step1Qualifiers.map((r) => {
    const ltoSource = `${r.ltoRaceType} ${r.spotlight}`;
    const nonHcapMatch = ltoSource.match(nonHandicapRegex);
    const isLtoHandicap = !nonHcapMatch;
    let eliminationReason = null;
    if (nonHcapMatch) {
      eliminationReason = `Non-qualifying LTO run (${nonHcapMatch.at(0).toUpperCase()})`;
    }

    let within1f = false;
    if (r.ltoDistanceFurlongs !== null) {
      if (Math.abs(r.ltoDistanceFurlongs - dist) <= 1.0) {
        within1f = true;
      }
    }
    const distanceQualified = within1f || r.hasD || r.hasCD;

    let goingFirstWord = "";
    if (race.goingText) {
      goingFirstWord = race.goingText.toLowerCase().split(" ").at(0);
    }
    let goingMatch = false;
    if (r.ltoGoing) {
      if (goingFirstWord) {
        if (r.ltoGoing.toLowerCase().includes(goingFirstWord)) {
          goingMatch = true;
        }
      }
    }

    let step2Passed = false;
    if (isLtoHandicap) {
      if (distanceQualified) step2Passed = true;
    }

    let tierLabel = "SILVER (Form/Rating)";
    if (r.hasCD) {
      tierLabel = "GOLD (CD)";
    } else if (r.hasC) {
      if (r.hasD) tierLabel = "SILVER (C D)";
    }

    return {
      ...r,
      step2Passed,
      isLtoHandicap,
      eliminationReason,
      within1f,
      distanceQualified,
      goingMatch,
      isGold: r.hasCD,
      tierLabel,
    };
  });

  audited.sort((a, b) => {
    if (a.step2Passed !== b.step2Passed) {
      if (b.step2Passed) return 1;
      return -1;
    }
    if (a.isGold !== b.isGold) {
      if (b.isGold) return 1;
      return -1;
    }
    return b.adjustedRpr + b.adjustedTs - (a.adjustedRpr + a.adjustedTs);
  });

  const active = race.activeRunners;
  const declared = race.declaredRunners;
  let is7From8LockIn = false;
  if (active === 7) {
    if (declared >= 8) is7From8LockIn = true;
  }
  let is15From16LockIn = false;
  if (active === 15) {
    if (declared >= 16) is15From16LockIn = true;
  }

  const baseMeta = {
    raceHeader: `${race.offTime} ${race.course}`,
    raceTitle: race.title,
    raceClass: `Class ${race.raceClass}`,
    isPreferredClassSweetSpot,
    distance: race.distText,
    going: race.goingText,
    activeRunners: active,
    bettingForecast: race.bettingForecast,
    step2AuditSummary: audited.map((a) => ({
      name: a.name,
      tier: a.tierLabel,
      step2Passed: a.step2Passed,
      eliminationReason: a.eliminationReason,
      daysSinceLastRun: a.daysSinceLastRun,
      goingMatch: a.goingMatch,
    })),
  };

  const outputs = Array.of();

  if (active >= 5) {
    if (active <= 7) {
      if (!is7From8LockIn) {
        const top = audited.at(0);
        if (top.isGold) {
          outputs.push({
            channel: "VIP",
            ...baseMeta,
            selections: Array.of({ ...top, stakeText: "1.0pt Win Only" }),
          });
        } else {
          outputs.push({
            channel: "PLACE_ONLY_PRO",
            ...baseMeta,
            placesPaid: 2,
            selections: Array.of({ ...top, stakeText: "0.75pt Place at BSP" }),
          });
        }
        return outputs;
      }
    }
  }

  const selected = audited.slice(0, 2);

  const buildPlacePayload = (placesPaid) => {
    if (selected.length === 1) {
      return {
        channel: "PLACE_ONLY_PRO",
        ...baseMeta,
        placesPaid,
        selections: Array.of({ ...selected.at(0), stakeText: "1.0pt Place at BSP" }),
      };
    }
    return {
      channel: "PLACE_ONLY_PRO",
      ...baseMeta,
      placesPaid,
      selections: Array.of(
        { ...selected.at(0), stakeText: "1.25pts Place at BSP" },
        { ...selected.at(1), stakeText: "0.75pt Place at BSP" }
      ),
    };
  };

  const buildVipPayload = () => {
    if (selected.length === 1) {
      const s = selected.at(0);
      let ewStake = "0.75pt Each-Way";
      let winStake = "1.0pt Win Only";
      if (s.isGold) {
        ewStake = "1.0pt Each-Way";
        winStake = "1.25pts Win Only";
      }
      return {
        channel: "VIP",
        ...baseMeta,
        selections: Array.of({
          ...s,
          ewStake,
          winStake,
        }),
      };
    }
    return {
      channel: "VIP",
      ...baseMeta,
      selections: Array.of(
        { ...selected.at(0), ewStake: "0.75pt Each-Way", winStake: "1.25pts Win Only" },
        { ...selected.at(1), ewStake: "0.5pt Each-Way", winStake: "0.75pt Win Only" }
      ),
    };
  };

  let is8Or9 = false;
  if (active >= 8) {
    if (active <= 9) is8Or9 = true;
  }
  if (is7From8LockIn || is8Or9) {
    outputs.push(buildPlacePayload(3));
    return outputs;
  }

  let is10Or11 = false;
  if (active >= 10) {
    if (active <= 11) is10Or11 = true;
  }
  if (is10Or11) {
    outputs.push(buildVipPayload());
    return outputs;
  }

  if (active >= 12) {
    let placesPaid = 3;
    if (active >= 16 || is15From16LockIn) {
      placesPaid = 4;
    }
    outputs.push(buildVipPayload());
    outputs.push(buildPlacePayload(placesPaid));
    return outputs;
  }

  return outputs;
}
async function formatMessageWithClaude(payload) {
  const systemPrompt = `You are Arthur Vance, lead form expert at Love To Bet (lovetobetracing.com).
Produce the final Telegram output for the provided selection payload using HTML formatting (<b>, <i>) and the EXACT Unicode Bold Inline Header required by the system.

MANDATORY UNICODE BOLD INLINE HEADER FORMAT (MUST START EVERY SELECTION WITH THIS EXACT LINE):
HORSE NAME (Time & Course) — Stake | Odds & Boosts | Write-up goes here.

Convert the horse's name, stake, and odds/boosts into Unicode Mathematical Bold Serif characters inside that opening line, followed immediately by " | " and your free-flowing, creative Arthur Vance stats & form write-up.

9:00 AM BENCHMARK PRICE RULE:
- Check live/Oddschecker benchmark odds first if present; if unavailable at 9:00 AM, use the Racing Post "bettingForecast" as a rough guide while keeping all hard price cutoffs active in the template wording.

STRICT RULES FOR VIP MESSAGES:
1. 5-7 RUNNERS (Top GOLD CD only):
   - Stake: 1.0pt Win Only (with BOG if available, or BSP if preferred).
   - Hard Cutoff: 9/4 - 6/1+ Win-Only (strictly no bet below 9/4 / 3.25). If benchmark is under 9/4, flag as Watch Only unless drifting to 9/4+ with BOG.
2. 10+ RUNNERS:
   - If benchmark price is 9/4 to 6/1: Lead with Win-Only stake ([winStake] — 1.25pts Gold / 1.0pt Silver single, or 1.25pts Gold / 0.75pt Silver split) with BOG, noting "or [ewStake] if drifting to 13/2-20/1". At 6/1 or shorter, 1/4 or 1/5 place terms do not cover the each-way stake.
   - If benchmark price is 13/2 to 20/1 (Sweet spot 7/1 - 14/1): Lead with Each-Way stake ([ewStake] — 1.0pt EW Gold / 0.75pt EW Silver single, or 0.75pt EW Gold / 0.5pt EW Silver split) with BOG & extra places where available, noting "or [winStake] if shortening to 9/4-6/1".
   - Hard Cap: Strictly cap Each-Way at 20/1 (or 25/1 cutoff at 0.5pt EW when 5 places are offered). Exclude 26/1-40/1+ outsiders unless flagged as a manual form pick.
3. VIP WRITE-UP CONTENT:
   - Fluently weave together Step 1 Precedence status (Adjusted TS Top 2 & Adjusted RPR Top 3 standing) vs Step 2 audit (LTO Handicap confirmation, ±1f distance or Distance Winner fallback, Going match, and Days Since Last Run — highlighting strong recency within 31 days or noting 90+ day absences).
   - Highlight GOLD (CD) vs SILVER (C D) credentials, Jockey/Trainer combo stats & recent form figures, and how the race pace sets up for their running style (e.g., smooth-travelling type).
   - End every VIP post with:
     <b>Rule:</b> Win-Only 9/4-6/1 (No bet under 9/4) | Each-Way 13/2-20/1 (Hard cap 20/1, or 25/1 at 0.5pt EW for 5 places) — Take BOG & extra places where available.

STRICT RULES FOR PLACE_ONLY_PRO MESSAGES (5-7 Silver Fallback, 7 from 8+ NR Lock-In, 8-9 Runners & 12+ Strongest Crossover):
1. Use the exact Unicode Bold Inline Header with the Betfair Place-Only (BSP) stake:
   - 5-7 Runners (no Gold, top Silver fallback): 0.75pt Place at BSP (2 Places).
   - 7 from 8+ NR lock-in, 8-9 Runners, or 12+ Crossover (including 15 from 16+ NR lock-in & 16+ 4-Place races): 1.0pt Place at BSP (single) or 1.25pts Gold / 0.75pt Silver Place at BSP (2-runner split).
2. Price Guidance: Target 6/1 - 20/1 win-price equivalent on Betfair Place at BSP (Hard cap at 20/1 win equivalent — exclude 25/1-40/1+ outsiders unless manually added as a form pick).
3. Write a sharp 1-2 sentence Arthur Vance place-angle summary highlighting CD / C D consistency, Days Since Last Run, and Jockey/Trainer setup for the Betfair Exchange Place market ([placesPaid] Places at BSP).

Output ONLY the final Telegram message text—no markdown backticks or extra commentary.`;

  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-5",
    max_tokens: 800,
    system: systemPrompt,
    messages: Array.of({
      role: "user",
      content: JSON.stringify(payload),
    }),
  });

  return response.content.at(0).text.trim();
}

async function postToTelegram(channel, htmlMessage) {
  const token = process.env.TELEGRAM_BOT_TOKEN;

  const chatMap = {
    VIP: process.env.TELEGRAM_VIP_CHAT_ID,
    PLACE_ONLY_PRO: process.env.TELEGRAM_PLACE_CHAT_ID,
    FREE: process.env.TELEGRAM_FREE_CHAT_ID,
  };

  const chatId = chatMap[channel];
  if (!chatId) {
    throw new Error(`Missing Telegram Chat ID for channel: ${channel}`);
  }

      const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: htmlMessage,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram API error (${channel}): ${errText}`);
  }
}

export const handler = async (event) => {
  const now = new Date();
  const dayOfWeek = now.getUTCDay();
  const weekendDays = Array.of(0, 5, 6);

  if (MIDWEEK_ONLY_MODE) {
    if (weekendDays.includes(dayOfWeek)) {
      return {
        statusCode: 200,
        body: JSON.stringify({ status: "Skipped — Weekend manual mode active" }),
      };
    }
  }

  let isDryRun = false;
  if (event) {
    if (event.queryStringParameters) {
      if (event.queryStringParameters.dryRun === "true") {
        isDryRun = true;
      }
    }
  }

  const dateStr = now.toISOString().split("T").at(0);
  const races = await fetchTodaysRacecards(dateStr);
  const generatedMessages = Array.of();

  for (const race of races) {
    const payloads = evaluateAndRouteRace(race, now);
    for (const payload of payloads) {
      const formattedText = await formatMessageWithClaude(payload);
      generatedMessages.push({
        channel: payload.channel,
        raceHeader: payload.raceHeader,
        message: formattedText,
      });

      if (!isDryRun) {
        await postToTelegram(payload.channel, formattedText);
      }
    }
  }

  if (dayOfWeek === 6) {
    const firstVip = generatedMessages.find((m) => m.channel === "VIP");
    if (firstVip) {
      const freeTeaser =
        `<b>FREE SATURDAY VIP TASTER — LOVE TO BET</b>\n\n` +
        `${firstVip.message}\n\n` +
        `<i>Want all Gold Star & Place-Only Pro alerts every week? Join Full VIP at lovetobetracing.com</i>`;
      generatedMessages.push({
        channel: "FREE",
        raceHeader: firstVip.raceHeader,
        message: freeTeaser,
      });
      if (!isDryRun) {
        await postToTelegram("FREE", freeTeaser);
      }
    }
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      {
        date: dateStr,
        dryRun: isDryRun,
        racesScanned: races.length,
        tipsGenerated: generatedMessages.length,
        previews: generatedMessages,
      },
      null,
      2
    ),
  };
};
if (process.env.GITHUB_ACTIONS === "true") {
  handler()
    .then((res) => {
      console.log(res.body);
      process.exit(0);
    })
    .catch((err) => {
      console.error("Daily tips execution failed:", err);
      process.exit(1);
    });
}
