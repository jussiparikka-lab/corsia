// Corsia – päivän tärppien haku (POST /api/refresh-deals).
// Runko: { categories: [...] }   Vastaus: { deals: [{ cat, name, price, store, mainCat }] }

const { ApiError, callGemini, extractText, strList, createHandler, isSearchBlocked } = require("./_lib/gemini");

const TAVILY_URL = "https://api.tavily.com/search";

const STORE_NAMES = [
  "K-Citymarket Tammisto",
  "K-Citymarket Jumbo (Pakkala)",
  "Prisma Jumbo (Pakkala)",
  "Lidl Tammisto"
];

const STORE_CONFIGS = [
  {
    store: STORE_NAMES[0],
    matchText: /(citymarket|k-ruoka).{0,40}tammisto|tammisto.{0,40}citymarket/i,
    urlHint: /tammisto/i,
    query: "K-Citymarket Vantaa Tammisto tarjoukset tämä viikko tarjouslehti kala liha",
    pages: ["https://www.k-ruoka.fi/kauppa/k-citymarket-vantaa-tammisto/tarjoukset"]
  },
  {
    store: STORE_NAMES[1],
    matchText: /(citymarket|k-ruoka).{0,40}(jumbo|pakkala)|(jumbo|pakkala).{0,40}citymarket/i,
    urlHint: /vantaa-jumbo|cm-jumbo/i,
    query: "K-Citymarket Vantaa Jumbo tarjoukset tämä viikko tarjouslehti kala liha",
    pages: ["https://www.k-ruoka.fi/kauppa/k-citymarket-vantaa-jumbo/tarjoukset"]
  },
  {
    store: STORE_NAMES[2],
    matchText: /(prisma|s-kaupat).{0,40}(jumbo|pakkala)|(jumbo|pakkala).{0,40}prisma/i,
    urlHint: /prisma-jumbo|s-kaupat\.fi.*jumbo/i,
    query: "Prisma Jumbo Vantaa tarjoukset asiakasomistajapäivät ruoka viikko",
    pages: ["https://www.s-kaupat.fi/myymala/prisma-jumbo"]
  },
  {
    store: STORE_NAMES[3],
    matchText: /\blidl\b/i,
    urlHint: /lidl/i,
    query: "Lidl Suomi viikon tarjoukset ruokatarjoukset superlauantai tämä viikko",
    pages: ["https://www.lidl.fi/c/viikon-tarjoukset/a10006055"]
  }
];

const clean = t => String(t || "").replace(/\s+/g, " ").trim();

function canonicalStore(raw) {
  const t = String(raw || "").toLowerCase();
  if (/citymarket|cittari/.test(t)) {
    if (/tammisto/.test(t)) return STORE_NAMES[0];
    if (/(jumbo|pakkala)/.test(t)) return STORE_NAMES[1];
    return null;
  }
  if (/prisma/.test(t)) return /(jumbo|pakkala|vantaa)/.test(t) ? STORE_NAMES[2] : null;
  if (/lidl/.test(t)) return STORE_NAMES[3];
  return null;
}

function parseDeals(data) {
  const text = extractText(data);
  const start = text.indexOf("["), end = text.lastIndexOf("]");
  let arr = [];
  if (start >= 0 && end > start) {
    try { arr = JSON.parse(text.slice(start, end + 1)); } catch (e) { arr = []; }
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    arr = [];
    (text.match(/\{[^{}]*\}/g) || []).forEach(s => { try { arr.push(JSON.parse(s)); } catch (e) {} });
  }
  return arr
    .filter(d => d && typeof d === "object")
    .map(d => ({
      cat: d.cat ?? d.category ?? d.kategoria,
      name: d.name ?? d.nimi ?? d.tuote ?? d.product ?? d.title,
      price: d.price ?? d.hinta,
      store: d.store ?? d.kauppa ?? d.myymala,
      mainCat: d.mainCat ?? d.main_cat
    }))
    .filter(d => d.name && d.price)
    .slice(0, 80)
    .map(d => ({
      cat: String(d.cat || "🔥 Tärppi").trim(),
      name: String(d.name).trim(),
      price: String(d.price).trim(),
      store: String(d.store || "").trim(),
      mainCat: d.mainCat ? String(d.mainCat).trim() : null
    }));
}

const MAX_PER_STORE = 10;
const MAX_DEALS = 40;
const MEAT_FISH = /(kala|lohi|kirjolohi|siika|silakka|kuha|ahven|taimen|katkarap|rapu|äyriäi|liha|nauta|naudan|possu|porsa|sian|broileri|kana|kanan|kalkkuna|pihvi|filee|paisti|ribsi|kylki|makkara|nakki|kinkku|pekoni|poro|riista|lammas|ulkofile|sisäfile|jauheliha)/i;
const isMeatFish = d => d.mainCat === "Liha" || MEAT_FISH.test(`${d.name} ${d.cat}`);

function finalizeDeals(rawDeals) {
  const deals = rawDeals
    .map(d => ({ ...d, store: canonicalStore(d.store) }))
    .filter(d => d.store && /\d/.test(d.price));
  const seen = new Set();
  const groups = new Map();
  deals.forEach(d => {
    const key = `${d.store}|${d.name.toLowerCase().slice(0, 25)}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!groups.has(d.store)) groups.set(d.store, []);
    groups.get(d.store).push(d);
  });
  const out = [];
  STORE_NAMES.forEach(storeName => {
    const list = groups.get(storeName) || [];
    const meat = list.filter(isMeatFish), rest = list.filter(d => !isMeatFish(d));
    out.push(...[...meat, ...rest].slice(0, MAX_PER_STORE));
  });
  return out.slice(0, MAX_DEALS);
}

// ---------- 1) Gemini Google Search (rinnakkaiset täsmähaut per kauppa) ----------

async function groundedDealsForStore(keys, cfg, cats, today) {
  const prompt = `Tänään on ${today}. Hae Google-haulla tämän viikon voimassa olevat ruokatarjoukset myymälälle: ${cfg.store}.
Hakuvihje: ${cfg.query} (lähteenä esim. ${cfg.pages[0] || "kaupan oma sivu tai viikkomainos"}).
SÄÄNNÖT:
1. Palauta VAIN aitoja, nyt voimassa olevia ruokatarjouksia tästä myymälästä (Lidlillä valtakunnalliset viikkotarjoukset). Älä ota muiden kaupunkien tarjouksia äläkä keksi hintoja.
2. Jokaisella tuotteella on oltava selkeä eurohinta (esim. "9,90 €/kg", "2,49 €" tai "2 pkt 5,00 €").
3. Etsi enintään 10 parasta tarjousta. Painota kalaa, lihaa ja kanaa ensin, sitten hevi, maitotuotteet ja kahvi/peruselintarvikkeet.
4. "store" on TÄSMÄLLEEN "${cfg.store}".

Vastaa PELKÄLLÄ JSON-taulukolla ilman selityksiä:
[{"cat": "🐟 Kala", "name": "Tuotteen tarkka nimi", "price": "12,90 €/kg", "store": "${cfg.store}", "mainCat": "yksi näistä: ${cats}"}]`;

  const { data } = await callGemini(keys, {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    tools: [{ googleSearch: {} }],
    generationConfig: { temperature: 0.2 }
  });
  return parseDeals(data).map(d => ({ ...d, store: cfg.store }));
}

async function fetchAllGrounded(keys, cats, today) {
  const settled = await Promise.allSettled(
    STORE_CONFIGS.map(cfg => groundedDealsForStore(keys, cfg, cats, today))
  );
  const deals = [];
  let firstErr = null;
  settled.forEach(r => {
    if (r.status === "fulfilled") deals.push(...r.value);
    else if (!firstErr) firstErr = r.reason;
  });
  const final = finalizeDeals(deals);
  if (final.length > 0) return final;
  throw firstErr || new ApiError(502, "Google-haku ei palauttanut tarjouksia");
}

// ---------- 2) Tavily-haku + tekstistä poiminta ----------

async function tavilySearch(apiKey, query) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 14000);
  try {
    const res = await fetch(TAVILY_URL, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query,
        search_depth: "advanced",
        max_results: 6,
        include_raw_content: true
      }),
      signal: ac.signal
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const e = new ApiError(res.status, String(err?.detail?.error || err?.error || res.statusText || ""));
      e.tavily = true;
      throw e;
    }
    const data = await res.json();
    return Array.isArray(data?.results) ? data.results : [];
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const err = new ApiError(502, e?.name === "AbortError" ? "haku aikakatkaistiin" : "yhteysvirhe");
    err.tavily = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Varmistaa, että hinta ja tuotteen avainsana löytyvät lähdetekstistä (huomioi myös "5 €" vs "5,00 €")
function supportedByText(deal, hay) {
  const text = hay.toLowerCase();
  const m = String(deal.price).match(/(\d+)(?:[.,](\d+))?/);
  if (!m) return false;
  const whole = m[1], dec = m[2];
  const priceVariants = dec
    ? [`${whole},${dec}`, `${whole}.${dec}`, ...(dec === "00" ? [`${whole} €`, `${whole}€`, `${whole},00`, `${whole}:-`, `${whole},-`] : [])]
    : [`${whole} €`, `${whole}€`, `${whole},00`, `${whole}.00`, `${whole},-`];

  if (!priceVariants.some(v => text.includes(v))) return false;

  const words = String(deal.name)
    .toLowerCase()
    .split(/[^a-zäöå0-9]+/)
    .filter(w => w.length >= 4);
  if (words.length === 0) return false;
  return words.some(w => text.includes(w.slice(0, Math.max(4, w.length - 2))));
}

async function extractStoreDeals(keys, store, text, cats, today) {
  const prompt = `Tänään on ${today}. Alla on hakutuloksia kaupan "${store}" tarjouksista.
Poimi tekstistä voimassa olevia ruokatarjouksia. Säännöt:
1. Poimi VAIN tekstissä mainitut tuotteet ja niiden täsmälliset hinnat (esim. "9,90 €/kg", "2,99 €"). Älä keksi tai arvaa yhtään hintaa.
2. Ohita muiden kaupunkien (esim. Oulu, Turku, Tampere) myymäläkohtaiset tulokset.
3. Poimi enintään 10 parasta ruokatarjousta. Painota kalaa ja lihaa ensin.
4. "store" on TÄSMÄLLEEN "${store}".

Vastaa PELKÄLLÄ JSON-taulukolla:
[{"cat": "🥩 Liha", "name": "Tuote", "price": "Hinta", "store": "${store}", "mainCat": "yksi näistä: ${cats}"}]

LÄHDETEKSTI:
${text}`;

  const ask = async jsonMode => {
    const { data } = await callGemini(keys, {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: jsonMode ? { temperature: 0.1, responseMimeType: "application/json" } : { temperature: 0.2 }
    });
    return parseDeals(data);
  };
  let list = await ask(true);
  if (list.length === 0 && text.length > 250) list = await ask(false);
  return list.map(d => ({ ...d, store }));
}

const authLike = e => e && [401, 403, 429, 432, 433].includes(e.status);

const describeTavily = e => {
  if (e.status === 401 || e.status === 403) return "Tavily-avain ei kelpaa";
  if ([429, 432, 433].includes(e.status)) return "Tavilyn kuukausikiintiö on täynnä";
  return `Tavily-haku epäonnistui (${e.status}: ${e.message})`.slice(0, 140);
};

async function dealsViaTavily(keys, cats, today) {
  const diag = [];

  const storeTexts = await Promise.all(STORE_CONFIGS.map(async cfg => {
    try {
      const results = await tavilySearch(keys.tavily, cfg.query);
      const relevant = results.filter(r => {
        const hay = `${r.url || ""} ${r.title || ""} ${r.content || ""}`;
        if (/(oulu|turku|tampere|jyväskylä|kuopio|lahti|pori|rovaniemi|seinäjoki|lappeenranta)/i.test(r.url || "")) return false;
        return cfg.urlHint.test(r.url || "") || cfg.matchText.test(hay);
      });
      const chunks = (relevant.length > 0 ? relevant : results.slice(0, 2)).map(r =>
        `OTSIKKO: ${clean(r.title)}\nOSOITE: ${r.url}\n${clean(r.raw_content || r.content).slice(0, 4500)}`
      );
      return { cfg, text: chunks.join("\n---\n").slice(0, 16000) };
    } catch (e) {
      if (authLike(e)) throw e;
      diag.push(`${cfg.store}: haku ${e.status}`);
      return { cfg, text: "" };
    }
  }));

  const perStore = await Promise.all(storeTexts.map(async ({ cfg, text }) => {
    if (text.length < 100) {
      diag.push(`${cfg.store.split(" (")[0]}: ei tekstiä`);
      return [];
    }
    try {
      const proposed = await extractStoreDeals(keys, cfg.store, text, cats, today);
      const verified = proposed.filter(d => supportedByText(d, text));
      diag.push(`${cfg.store.split(" (")[0]}: ${verified.length}/${proposed.length} ok`);
      return verified;
    } catch (e) {
      diag.push(`${cfg.store.split(" (")[0]}: AI-virhe ${e.status || ""}`);
      return [];
    }
  }));

  const kept = finalizeDeals(perStore.flat());
  if (kept.length === 0) {
    const err = new ApiError(502, `Varmistettuja tarjouksia ei saatu (${diag.join(", ")})`);
    err.detail = diag.join("; ");
    throw err;
  }
  return kept;
}

const NO_SEARCH_MSG = "Tarjoushaku vaatii joko Google-hakua tukevan Gemini-avaimen tai ilmaisen Tavily-avaimen (tavily.com → ⚙️-asetukset tai TAVILY_API_KEY).";

module.exports = createHandler(async (keys, body) => {
  const cats = strList(body.categories, 40).join(", ");
  const today = new Date().toLocaleDateString("fi-FI", {
    weekday: "long", day: "numeric", month: "numeric", year: "numeric", timeZone: "Europe/Helsinki"
  });

  let groundedErr = null;
  if (keys.gemini && !isSearchBlocked()) {
    try {
      const deals = await fetchAllGrounded(keys, cats, today);
      if (deals.length >= 6 || !keys.tavily) return { deals };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      groundedErr = e;
    }
  }

  if (keys.tavily) {
    try {
      return { deals: await dealsViaTavily(keys, cats, today) };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      throw e.tavily ? new ApiError(e.status === 429 ? 429 : 502, describeTavily(e)) : e;
    }
  }

  const keyProblem = groundedErr && (/api key|API_KEY/i.test(groundedErr.message || "") || [401, 403].includes(groundedErr.status));
  throw keyProblem ? groundedErr : (groundedErr || new ApiError(503, NO_SEARCH_MSG));
});
