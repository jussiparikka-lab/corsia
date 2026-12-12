// Corsia – päivän tärppien haku & tarjouskuvan luku (POST /api/refresh-deals).
// Runko:
//   1) Verkkohaku (kaikki 4 myymälää tai yksi myymälä): { categories: [...], store?: string }
//   2) Kuvakaappaus (K-Ruoka / S-mobiili / Lidl Plus / mainoslehti): { categories: [...], image: { base64, mimeType }, store?: string }
// Vastaus: { deals: [{ cat, name, price, store, mainCat }], storeStatus?: { [store]: count }, diag?: string[] }

const { ApiError, callGemini, extractText, parseJson, validateImage, strList, createHandler, isSearchBlocked } = require("./_lib/gemini");

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const TAVILY_EXTRACT_URL = "https://api.tavily.com/extract";

const STORE_NAMES = [
  "K-Citymarket Tammisto",
  "K-Citymarket Jumbo",
  "Prisma Jumbo",
  "Lidl Tammisto"
];

// Jokaiselle Tammiston/Jumbon alueen kaupalle sekä yleishaku että täsmähaku kalalle ja kahville.
// Prismassa huomioidaan myös HOK-Elannon pääkaupunkiseudun yhteiset Prisma-viikkotarjoukset (voimassa Prisma Jumbossa)
// ja Lidlissä valtakunnalliset viikkotarjoukset (voimassa Lidl Tammistossa).
const STORE_CONFIGS = [
  {
    id: "cm_tammisto",
    store: STORE_NAMES[0],
    short: "CM Tammisto",
    matchText: /(citymarket|k-ruoka|cittari).{0,50}tammisto|tammisto.{0,50}(citymarket|k-ruoka)/i,
    chainFallbackText: /\bk-citymarket\b|\bplussa\b/i,
    urlHint: /tammisto/i,
    queries: [
      "K-Citymarket Vantaa Tammisto tarjoukset tämä viikko lohi kirjolohi kala kahvi juhla mokka",
      "site:k-ruoka.fi k-citymarket-vantaa-tammisto tarjoukset"
    ],
    extractUrls: [
      "https://www.k-ruoka.fi/kauppa/k-citymarket-vantaa-tammisto/tarjoukset",
      "https://www.k-ruoka.fi/tarjouslehdet/kauppa/k-citymarket-vantaa-tammisto"
    ],
    groundingRules: `Hae K-Citymarket Vantaa Tammiston voimassa olevat tarjoukset (k-ruoka.fi/kauppa/k-citymarket-vantaa-tammisto/tarjoukset tai Tammiston tarjouslehti). Tarkista myös Plussa-tarjoukset.`
  },
  {
    id: "cm_jumbo",
    store: STORE_NAMES[1],
    short: "CM Jumbo",
    matchText: /(citymarket|k-ruoka|cittari).{0,50}(jumbo|pakkala)|(jumbo|pakkala).{0,50}(citymarket|k-ruoka)/i,
    chainFallbackText: /\bk-citymarket\b|\bplussa\b/i,
    urlHint: /vantaa-jumbo|citymarket.*jumbo/i,
    queries: [
      "K-Citymarket Vantaa Jumbo tarjoukset tämä viikko lohi kirjolohi kala kahvi juhla mokka",
      "site:k-ruoka.fi k-citymarket-vantaa-jumbo tarjoukset"
    ],
    extractUrls: [
      "https://www.k-ruoka.fi/kauppa/k-citymarket-vantaa-jumbo/tarjoukset",
      "https://www.k-ruoka.fi/tarjouslehdet/kauppa/k-citymarket-vantaa-jumbo"
    ],
    groundingRules: `Hae K-Citymarket Vantaa Jumbon (Pakkala, Vantaanportinkatu 3) voimassa olevat tarjoukset (k-ruoka.fi/kauppa/k-citymarket-vantaa-jumbo/tarjoukset tai K-Citymarketin pääkaupunkiseudun Plussa-ruokatarjoukset, jotka ovat voimassa Jumbossa).`
  },
  {
    id: "prisma_jumbo",
    store: STORE_NAMES[2],
    short: "Prisma Jumbo",
    matchText: /(prisma|s-kaupat|hok-elanto|s-etukortti).{0,60}(jumbo|vantaa|pääkaupunkiseutu|tarjou)|(jumbo).{0,40}prisma/i,
    chainFallbackText: /\bprisma\b|\bhok-elanto\b|\bs-kaupat\b/i,
    urlHint: /prisma|s-kaupat|hok-elanto/i,
    queries: [
      "Prisma Jumbo Vantaa HOK-Elanto ruokatarjoukset tämä viikko lohi kirjolohi kala kahvi",
      "Prisma viikon ruokatarjoukset S-Etukortti HOK-Elanto Vantaa kala kahvi liha"
    ],
    extractUrls: [
      "https://www.s-kaupat.fi/myymala/prisma-jumbo",
      "https://www.prisma.fi/kampanjat"
    ],
    groundingRules: `Hae Prisma Jumbon (Vantaa) sekä HOK-Elannon pääkaupunkiseudun Prismojen yhteiset tämän viikon ruokatarjoukset ja S-Etukorttitarjoukset (kaikki HOK-Elannon Prisma-ruokatarjoukset ovat voimassa Prisma Jumbossa).`
  },
  {
    id: "lidl_tammisto",
    store: STORE_NAMES[3],
    short: "Lidl Tammisto",
    matchText: /\blidl\b/i,
    chainFallbackText: /\blidl\b/i,
    urlHint: /lidl/i,
    queries: [
      "Lidl Suomi viikon tarjoukset ruokatarjoukset lohi kirjolohi kala kahvi tämä viikko",
      "Lidl mainoslehti tarjoukset torstai superlauantai Lidl Plus kala kahvi liha"
    ],
    extractUrls: [
      "https://www.lidl.fi/c/viikon-tarjoukset/a10006055"
    ],
    groundingRules: `Hae Lidl Suomen tämän viikon ruokatarjoukset, Lidl Plus -tarjoukset ja viikkomainoksen tarjoukset (Lidlin tarjoukset ovat samat Lidl Tammistossa Vantaalla).`
  }
];

const OTHER_CITY_RE = /(oulu|turku|tampere|jyväskylä|kuopio|lahti|pori|rovaniemi|seinäjoki|lappeenranta|joensuu|vaasa|kotka|kouvola|hämeenlinna|mikkeli|kokkola|kajaani|rauma|savonlinna)/i;

const FISH_RE = /(kala|lohi|kirjolohi|merilohi|siika|silakka|muikku|kuha|ahven|taimen|turska|seiti|tonnikala|katkarap|rapu|äyriäi|mätitahna|mäti|graavi|kylmäsavulohi|lämminsavulohi|kalapuik)/i;
const COFFEE_RE = /(kahvi|juhla\s*mokka|presidentti|kultakatriina|kulta\s*katriina|paulig|löfbergs|lofbergs|costa\s*rica|saludo|arvid\s*nordquist|bellarom|nescafe|espresso|suodatinkahvi|kahvipapu|pikakahvi|kapselikahvi)/i;
const MEAT_RE = /(liha|nauta|naudan|possu|porsa|sian|broileri|kana|kanan|kalkkuna|pihvi|filee|paisti|ribsi|kylki|makkara|nakki|kinkku|pekoni|poro|riista|lammas|ulkofile|sisäfile|jauheliha|kariniemen|atria|hk\s|snellman)/i;

const clean = t => String(t || "").replace(/\s+/g, " ").trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function canonicalStore(raw) {
  const t = String(raw || "").toLowerCase();
  if (/citymarket|cittari|k-ruoka/.test(t)) {
    if (/tammisto/.test(t)) return STORE_NAMES[0];
    if (/(jumbo|pakkala)/.test(t)) return STORE_NAMES[1];
    return null;
  }
  if (/prisma|hok-elanto|s-kaupat/.test(t)) {
    if (OTHER_CITY_RE.test(t)) return null;
    return STORE_NAMES[2];
  }
  if (/lidl/.test(t)) return STORE_NAMES[3];
  return null;
}

function dealPriority(d) {
  const hay = `${d.name} ${d.cat}`;
  if (FISH_RE.test(hay)) return 0;    // 🐟 Kala aina kärkeen
  if (COFFEE_RE.test(hay)) return 1;  // ☕ Kahvi heti toisena
  if (d.mainCat === "Liha" || MEAT_RE.test(hay)) return 2; // 🥩 Liha & kana kolmantena
  return 3;                           // Muut ruokatarjoukset
}

function enrichDealCategory(d) {
  const hay = `${d.name} ${d.cat}`;
  if (FISH_RE.test(hay)) {
    return { ...d, cat: /🐟/.test(d.cat) ? d.cat : "🐟 Kalatärppi", mainCat: d.mainCat || "Liha" };
  }
  if (COFFEE_RE.test(hay)) {
    return { ...d, cat: /☕/.test(d.cat) ? d.cat : "☕ Kahvitärppi", mainCat: "Kuivat" };
  }
  if (MEAT_RE.test(hay)) {
    return { ...d, cat: /(🥩|🍗)/.test(d.cat) ? d.cat : "🥩 Lihatärppi", mainCat: d.mainCat || "Liha" };
  }
  return d;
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
    .filter(d => d.name && d.price && /\d/.test(String(d.price)))
    .slice(0, 100)
    .map(d => enrichDealCategory({
      cat: String(d.cat || "🔥 Tärppi").trim(),
      name: String(d.name).trim(),
      price: String(d.price).trim(),
      store: String(d.store || "").trim(),
      mainCat: d.mainCat ? String(d.mainCat).trim() : null
    }));
}

const MAX_PER_STORE = 12;
const MAX_DEALS = 48;

function finalizeDeals(rawDeals, allowedStores = STORE_NAMES) {
  const deals = rawDeals
    .map(d => ({ ...d, store: canonicalStore(d.store) || (allowedStores.length === 1 ? allowedStores[0] : null) }))
    .filter(d => d.store && allowedStores.includes(d.store) && /\d/.test(d.price));

  const seen = new Set();
  const groups = new Map();
  deals.forEach(d => {
    const normName = d.name.toLowerCase().replace(/[^a-zäöå0-9]+/g, " ").trim().slice(0, 28);
    const key = `${d.store}|${normName}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!groups.has(d.store)) groups.set(d.store, []);
    groups.get(d.store).push(d);
  });

  const out = [];
  allowedStores.forEach(storeName => {
    const list = groups.get(storeName) || [];
    list.sort((a, b) => dealPriority(a) - dealPriority(b));
    out.push(...list.slice(0, MAX_PER_STORE));
  });
  return out.slice(0, MAX_DEALS);
}

// ---------- Kuvakaappauksen luku (K-Ruoka / S-mobiili / Lidl Plus / mainoslehti) ----------

async function parseDealsFromScreenshot(keys, body, cats) {
  const image = validateImage(body.image);
  const forcedStore = canonicalStore(body.store);
  const storeInstruction = forcedStore
    ? `Aseta jokaisen tarjouksen "store"-kentäksi TÄSMÄLLEEN "${forcedStore}".`
    : `Tunnista kuvasta mikä kauppa on kyseessä ja aseta "store"-kentäksi yksi näistä: ${STORE_NAMES.join(", ")} (jos kuvassa lukee K-Ruoka/Plussa ilman paikkaa, käytä "K-Citymarket Tammisto"; jos S-mobiili/Prisma, käytä "Prisma Jumbo"; jos Lidl Plus, käytä "Lidl Tammisto").`;

  const prompt = `Olet tarkka suomalainen hintavahti. Kuvassa on ruokakaupan tarjouslehti tai kuvakaappaus etusovelluksesta (K-Ruoka, S-mobiili, Lidl Plus tai verkkosivu).
Poimi kuvasta KAIKKI näkyvät ruoka-, kala-, kahvi- ja päivittäistavaratarjoukset hintoineen.
SÄÄNNÖT:
1. Poimi erityisen tarkasti kaikki KALA- (lohi, kirjolohi, siika, katkaravut ym.) ja KAHVITARJOUKSET (Juhla Mokka, Presidentti, Kulta Katriina, Paulig, Löfbergs, Bellarom ym.) sekä lihat ja muut tuotteet.
2. Kirjoita "price" täsmälleen kuvan mukaisena (esim. "9,90 €/kg", "3,99 €/pkt" tai "2 pkt 7,00 €"). Jos kuvassa näkyy alennusprosentti tai Plussa/S-Etukortti/Lidl Plus -merkintä, ota se mukaan hintaan (esim. "4,99 € Plussa").
3. ${storeInstruction}

Vastaa PELKÄLLÄ JSON-taulukolla:
[{"cat": "🐟 Kalatärppi", "name": "Tuotteen tarkka nimi ja pakkauskoko", "price": "12,90 €/kg", "store": "${forcedStore || STORE_NAMES[0]}", "mainCat": "yksi näistä: ${cats}"}]`;

  const { data } = await callGemini(keys, {
    contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: image }] }],
    generationConfig: { temperature: 0.1, responseMimeType: "application/json" }
  });
  const parsed = parseDeals(data);
  const deals = finalizeDeals(
    forcedStore ? parsed.map(d => ({ ...d, store: forcedStore })) : parsed,
    forcedStore ? [forcedStore] : STORE_NAMES
  );
  if (deals.length === 0) throw new ApiError(422, "Kuvasta ei tunnistettu hinnoiteltuja tarjouksia – ota selkeämpi kuvakaappaus");
  return { deals };
}

// ---------- 1) Gemini Google Search (porrastetusti 2+2 kauppaa RPM-rajan säästämiseksi) ----------

async function groundedDealsForStore(keys, cfg, cats, today) {
  const prompt = `Tänään on ${today}. Etsi Google-haulla tämän viikon voimassa olevat ruokatarjoukset myymälälle: ${cfg.store}.
${cfg.groundingRules}

TÄRKEÄ PAINOTUS – ETSITÄÄN ERITYISESTI:
1. 🐟 KALATARJOUKSET: lohi, kirjolohi, lohifilee, siika, kuha, silakka, kalapuikot, katkaravut, savukala. Tee tarvittaessa haku kalatarjouksille tässä myymälässä/ketjussa!
2. ☕ KAHVITARJOUKSET: Juhla Mokka, Presidentti, Kulta Katriina, Paulig, Löfbergs, Saludo, Bellarom, suodatinkahvi tai papukahvi. Tarkista onko kahvi tarjouksessa!
3. 🥩 LIHA, KANA & MUUT HYVÄT TÄRPIT: jauheliha, kanafilee, paistit, juustot, hedelmät, vihannekset.

SÄÄNNÖT:
- Palauta VAIN aitoja, nyt voimassa olevia tarjouksia, joille löytyy selkeä eurohinta (esim. "9,90 €/kg", "3,95 €/pkt", "2 pkt 7,50 €"). Älä keksi hintoja.
- Älä ota muiden kaupunkien (Oulu, Tampere, Turku jne.) yksittäisten myymälöiden omia tarjouksia.
- Etsi 6–12 parasta tarjousta tästä kaupasta.
- "store" on TÄSMÄLLEEN "${cfg.store}".

Vastaa PELKÄLLÄ JSON-taulukolla ilman selitystekstiä:
[{"cat": "🐟 Kalatärppi", "name": "Norjan lohifilee", "price": "12,90 €/kg", "store": "${cfg.store}", "mainCat": "yksi näistä: ${cats}"}]`;

  const { data } = await callGemini(keys, {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    tools: [{ googleSearch: {} }],
    generationConfig: { temperature: 0.2 }
  });
  return parseDeals(data).map(d => ({ ...d, store: cfg.store }));
}

// ---------- 2) Tavily-haku + suora sivunluku (paikkaa kaupat, joista Gemini Grounding sai < 2 osumaa) ----------

async function tavilySearch(apiKey, query) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 13000);
  try {
    const res = await fetch(TAVILY_SEARCH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query,
        search_depth: "advanced",
        max_results: 7,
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

async function tavilyExtract(apiKey, urls) {
  if (!urls || urls.length === 0) return [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 13000);
  try {
    const res = await fetch(TAVILY_EXTRACT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ urls, extract_depth: "basic", format: "text" }),
      signal: ac.signal
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (Array.isArray(data?.results) ? data.results : [])
      .map(r => ({ url: r.url, title: "Kaupan tarjoussivu", raw_content: r.raw_content || r.content || "" }))
      .filter(r => r.raw_content.length > 150);
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// Joustava hintatarkistus: varmistaa, että hinta (myös "5 €", "5,-", "5.90", "2 kpl 7 €") ja tuotesana esiintyvät lähdetekstissä
function supportedByText(deal, hay) {
  const text = hay.toLowerCase();
  const nums = [...String(deal.price).matchAll(/(\d+)(?:[.,](\d{1,2}))?/g)];
  if (nums.length === 0) return false;

  // Otetaan viimeinen numero (esim. "2 pkt 6,50 €" -> 6,50 on varsinainen hinta)
  const priceMatch = nums[nums.length - 1];
  const whole = priceMatch[1], dec = priceMatch[2];
  const variants = [];
  if (dec) {
    variants.push(`${whole},${dec}`, `${whole}.${dec}`, `${whole} ${dec}`);
    if (dec === "00" || dec === "0") {
      variants.push(`${whole} €`, `${whole}€`, `${whole},-`, `${whole}:-`, ` ${whole} `);
    }
  } else {
    variants.push(`${whole} €`, `${whole}€`, `${whole},00`, `${whole}.00`, `${whole},-`, `${whole}:-`);
  }

  if (!variants.some(v => text.includes(v))) return false;

  const words = String(deal.name)
    .toLowerCase()
    .split(/[^a-zäöå0-9]+/)
    .filter(w => w.length >= 3 && !/^(pkt|kpl|rasia|pussi|suomalainen|tuore|pakaste|uusi|erä)$/.test(w));
  if (words.length === 0) return true;
  return words.some(w => text.includes(w.slice(0, Math.max(3, w.length - 2))));
}

async function fetchStoreViaTavily(keys, cfg, cats, today, diag) {
  const [r1, r2, extracted] = await Promise.all([
    tavilySearch(keys.tavily, cfg.queries[0]).catch(e => {
      if ([401, 403, 429, 432, 433].includes(e.status)) throw e;
      return [];
    }),
    cfg.queries[1]
      ? tavilySearch(keys.tavily, cfg.queries[1]).catch(() => [])
      : Promise.resolve([]),
    tavilyExtract(keys.tavily, cfg.extractUrls)
  ]);

  const combined = [...extracted, ...r1, ...r2];
  const seenUrls = new Set();
  const unique = combined.filter(r => {
    const u = String(r.url || "").toLowerCase();
    if (!u || seenUrls.has(u)) return false;
    if (OTHER_CITY_RE.test(u)) return false;
    seenUrls.add(u);
    return true;
  });

  const strict = unique.filter(r => {
    const hay = `${r.url || ""} ${r.title || ""} ${r.content || ""}`;
    return cfg.urlHint.test(r.url || "") || cfg.matchText.test(hay);
  });
  const chainOk = strict.length >= 2 ? strict : unique.filter(r => {
    const hay = `${r.url || ""} ${r.title || ""} ${r.content || ""}`;
    return !OTHER_CITY_RE.test(r.title || "") && cfg.chainFallbackText.test(hay);
  });

  const picked = (chainOk.length > 0 ? chainOk : unique).slice(0, 6);
  const text = picked
    .map(r => `OTSIKKO: ${clean(r.title)}\nLÄHDE: ${r.url}\n${clean(r.raw_content || r.content).slice(0, 4200)}`)
    .join("\n---\n")
    .slice(0, 18000);

  if (text.length < 100) {
    diag.push(`${cfg.short}: ei hakutekstiä`);
    return [];
  }

  const prompt = `Tänään on ${today}. Alla on hakutuloksia myymälän/ketjun "${cfg.store}" tämän viikon tarjouksista.
Poimi tekstistä voimassa olevat ruokatarjoukset.
ERITYISPAINOTUS:
1. Poimi AINA kaikki tekstissä näkyvät 🐟 KALATARJOUKSET (lohi, kirjolohi, siika, katkaravut, kalapuikot ym.) ja ☕ KAHVITARJOUKSET (Juhla Mokka, Presidentti, Kulta Katriina, Paulig, Löfbergs, Bellarom ym.)!
2. Poimi lisäksi parhaat liha-, kana-, maito-, hedelmä- ja vihannestarjoukset (yhteensä enintään 12 tarjousta).
3. Käytä VAIN lähdetekstissä mainittuja tuotteita ja niiden oikeita hintoja (esim. "9,90 €/kg", "3,99 €", "2 pkt 7,00 €"). Älä keksi yhtään hintaa.
4. Ohita muiden kaupunkien (esim. Oulu, Turku, Tampere) myymäläkohtaiset rivit.
5. "store" on TÄSMÄLLEEN "${cfg.store}".

Vastaa PELKÄLLÄ JSON-taulukolla:
[{"cat": "🐟 Kalatärppi", "name": "Tuote", "price": "Hinta", "store": "${cfg.store}", "mainCat": "yksi näistä: ${cats}"}]

LÄHDETEKSTI:
${text}`;

  const ask = async jsonMode => {
    const { data } = await callGemini(keys, {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: jsonMode ? { temperature: 0.1, responseMimeType: "application/json" } : { temperature: 0.2 }
    });
    return parseDeals(data);
  };

  let proposed = await ask(true);
  if (proposed.length === 0 && text.length > 250) proposed = await ask(false);

  const verified = proposed
    .map(d => ({ ...d, store: cfg.store }))
    .filter(d => supportedByText(d, text));

  diag.push(`${cfg.short}: ${verified.length} vahvistettu`);
  return verified;
}

const describeTavily = e => {
  if (e.status === 401 || e.status === 403) return "Tavily-avain ei kelpaa";
  if ([429, 432, 433].includes(e.status)) return "Tavilyn kuukausikiintiö on täynnä";
  return `Tavily-haku epäonnistui (${e.status}: ${e.message})`.slice(0, 140);
};

const NO_SEARCH_MSG = "Tarjoushaku vaatii joko Google-hakua tukevan Gemini-avaimen tai ilmaisen Tavily-avaimen (tavily.com → ⚙️-asetukset tai TAVILY_API_KEY). Voit myös lukea tarjoukset kuvakaappauksesta 📷-painikkeella!";

module.exports = createHandler(async (keys, body) => {
  const cats = strList(body.categories, 40).join(", ");

  // A) Kuvakaappauksesta tai tarjouslehden valokuvasta lukeminen (toimii kaikilla Vision-malleilla ilman hakukiintiötä)
  if (body.image) {
    return parseDealsFromScreenshot(keys, body, cats);
  }

  const today = new Date().toLocaleDateString("fi-FI", {
    weekday: "long", day: "numeric", month: "numeric", year: "numeric", timeZone: "Europe/Helsinki"
  });

  // Mahdollisuus päivittää vain yksi myymälä tai kaikki 4 Tammiston/Jumbon myymälää
  const targetStore = canonicalStore(body.store);
  const activeConfigs = targetStore
    ? STORE_CONFIGS.filter(c => c.store === targetStore)
    : STORE_CONFIGS;

  const byStore = new Map(activeConfigs.map(c => [c.store, []]));
  const diag = [];
  let groundedErr = null;

  // 1) Gemini Google Search porrastetusti (2 myymälää kerrallaan, jotta 4 yhtäaikaista kutsua ei kaada ilmaistason RPM-rajaa)
  if (keys.gemini && !isSearchBlocked()) {
    for (let i = 0; i < activeConfigs.length; i += 2) {
      const batch = activeConfigs.slice(i, i + 2);
      const settled = await Promise.allSettled(
        batch.map(cfg => groundedDealsForStore(keys, cfg, cats, today))
      );
      settled.forEach((r, idx) => {
        const cfg = batch[idx];
        if (r.status === "fulfilled" && r.value.length > 0) {
          byStore.set(cfg.store, finalizeDeals(r.value, [cfg.store]));
          diag.push(`${cfg.short}: Google ${byStore.get(cfg.store).length} kpl`);
        } else {
          if (r.status === "rejected" && !groundedErr) groundedErr = r.reason;
          diag.push(`${cfg.short}: Google 0`);
        }
      });
      // Jos ensimmäinen pari kaatui avainvirheeseen (401/403), ei tuhlata aikaa toiseen pariin
      if (groundedErr && [401, 403].includes(groundedErr.status)) break;
      if (i + 2 < activeConfigs.length) await sleep(350);
    }
  }

  // 2) Tavily-täydennys JOKAISELLE kaupalle, josta puuttuu tarjouksia (< 2 kpl) – ei jätetä muita kauppoja tyhjiksi,
  // vaikka CM Tammistosta olisi jo löytynyt 10 osumaa!
  if (keys.tavily) {
    const missingConfigs = activeConfigs.filter(cfg => (byStore.get(cfg.store) || []).length < 2);
    if (missingConfigs.length > 0) {
      try {
        const tavilyLists = await Promise.all(
          missingConfigs.map(cfg => fetchStoreViaTavily(keys, cfg, cats, today, diag))
        );
        missingConfigs.forEach((cfg, idx) => {
          const merged = [...(byStore.get(cfg.store) || []), ...tavilyLists[idx]];
          byStore.set(cfg.store, finalizeDeals(merged, [cfg.store]));
        });
      } catch (e) {
        if (e.tavily && [...byStore.values()].every(arr => arr.length === 0)) {
          throw new ApiError(e.status === 429 ? 429 : 502, describeTavily(e));
        }
      }
    }
  }

  const allDeals = finalizeDeals(
    [...byStore.values()].flat(),
    activeConfigs.map(c => c.store)
  );

  if (allDeals.length > 0) {
    const storeStatus = {};
    activeConfigs.forEach(cfg => {
      storeStatus[cfg.store] = allDeals.filter(d => d.store === cfg.store).length;
    });
    return { deals: allDeals, storeStatus, diag };
  }

  const keyProblem = groundedErr && (/api key|API_KEY/i.test(groundedErr.message || "") || [401, 403].includes(groundedErr.status));
  throw keyProblem ? groundedErr : (groundedErr || new ApiError(503, NO_SEARCH_MSG));
});
