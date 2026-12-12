// Corsia – reseptigeneraattori (POST /api/generate-recipes).
// Kaksi vaihetta (body.step):
//   "identify" -> { image: { base64, mimeType } } TAI { text: "puhuttu lista" } => { ingredients: [...] }
//   "recipes"  -> { ingredients, diners, cook_twice, cuisines, categories } => { effective_diners, recipes: [...] }
//   "week"     -> { ..., days: ["Ma", ...] }                                 => { effective_diners, days, recipes }
//   "detail"   -> { recipe_title, ingredients: ["Aines (määrä)", ...], target_servings }
//                                                                            => { prep_time, cook_time, equipment_needed, steps, pro_tips }
const { ApiError, callGemini, callWithSearchFallback, extractText, parseJson, validateImage, strList, createHandler } = require("./_lib/gemini");

// Puhuttu tai kirjoitettu raaka-ainelista -> siisti lista perusmuodossa (ei kuvaa).
async function parseSpokenIngredients(key, text) {
  const prompt = `Olet tarkka suomalainen keittiöapuri. Alla on PUHUTTU RAAKA-AINELISTA (puheentunnistuksen tulos, voi sisältää virheitä ja taivutettuja muotoja).
Poimi kaikki mainitut ruoka-aineet ja raaka-aineet. Älä keksi aineksia, joita ei mainita. Korjaa ilmeiset kuulovirheet vain, jos tarkoitus on selvä.
Palauta PELKKÄ JSON-objekti: {"ingredients": ["Kananmunat", "Maito", "Paprika", ...]}
Nimet suomeksi, ilman määriä, samaan tapaan kuin esimerkeissä. Jos mitään ei löydy, palauta {"ingredients": []}.

TEKSTI: "${text.replace(/"/g, "'")}"`;
  const { data } = await callGemini(key, {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, responseMimeType: "application/json" }
  });
  const parsed = parseJson(extractText(data), "{", "}");
  const list = Array.isArray(parsed) ? parsed : parsed?.ingredients;
  return {
    ingredients: (Array.isArray(list) ? list : [])
      .map(x => String(typeof x === "string" ? x : x?.name || "").trim())
      .filter(Boolean)
      .slice(0, 60)
  };
}

async function identifyIngredients(key, body) {
  const spoken = String(body.text || "").trim().slice(0, 1500);
  if (!body.image && spoken) return parseSpokenIngredients(key, spoken);
  const image = validateImage(body.image);
  const prompt = `Olet tarkka suomalainen keittiöapuri. Kuvassa on jääkaapin, pakastimen tai ruokakaapin sisältöä.
Tunnista KAIKKI selvästi näkyvät ruoka-aineet ja raaka-aineet. Älä keksi asioita, joita ei näy.
Palauta PELKKÄ JSON-objekti: {"ingredients": ["Kananmunat", "Maito", "Paprika", ...]}
Nimet suomeksi perusmuodossa, ilman määriä. Jos mitään ei tunnisteta, palauta {"ingredients": []}.`;

  const { data } = await callGemini(key, {
    contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: image }] }],
    generationConfig: { temperature: 0.1, responseMimeType: "application/json" }
  });
  const parsed = parseJson(extractText(data), "{", "}");
  const list = Array.isArray(parsed) ? parsed : parsed?.ingredients;
  return {
    ingredients: (Array.isArray(list) ? list : [])
      .map(x => String(typeof x === "string" ? x : x?.name || "").trim())
      .filter(Boolean)
      .slice(0, 60)
  };
}

// Ruokavalio: "all" = tavallinen, "vege" = kaikki kasvisruokaa, "mixed" = yksi kasvissyöjä (vege-vinkit)
function dietBlock(diet, isWeek, count) {
  if (diet === "vege") return `
RUOKAVALIO: KASVISRUOKA. Kaikkien reseptien pitää olla täysin kasvisruokaa: ei lihaa, kalaa, äyriäisiä eikä niistä tehtyjä liemiä tai valmisteita. Kananmunat, maitotuotteet ja juustot ovat sallittuja. Tee oikeita, ravitsevia pääruokia (proteiinia esim. pavuista, linsseistä, tofusta, tempehistä, kikherneistä, kananmunasta tai juustosta), älä pelkkiä lisukkeita. Jos käyttäjän aineksissa on lihaa tai kalaa, jätä ne käyttämättä.
Kun keittiötyyli on valittu, tee siitä aito kasvisversio (esim. italialainen = pasta, risotto tai pizza ilman lihaa; thai = tofu- tai kasviscurry; intialainen = dal tai paneer; amerikkalainen = kasvisburgeri tai mac & cheese). Aseta "is_vegetarian": true.`;
  if (diet === "mixed") return `
RUOKAVALIO: PERHEESSÄ ON YKSI KASVISSYÖJÄ. Reseptit voivat olla tavallisia, mutta:
- Täytä jokaiselle reseptille "vege_note": yksi lyhyt lause, jolla yhden annoksen saa kasvisversioksi (esim. "Korvaa kana 150 g:lla paistettua tofua tai halloumia"). Jos resepti on jo kasvisruokaa, kirjoita "Sopii sellaisenaan kasvissyöjälle" ja aseta "is_vegetarian": true.
- ${isWeek ? `Vähintään ${count >= 4 ? "kaksi" : "yksi"} viikon ruoista on sellaisenaan kasvisruokaa (is_vegetarian: true).` : "Vähintään yksi ehdotuksista on sellaisenaan kasvisruokaa (is_vegetarian: true)."}
- vege_note ei saa sisältää lihaa, kalaa tai äyriäisiä.`;
  return "";
}

// Keittiökohtaiset ohjeet kehotteeseen: aidot ruoat, tyypilliset maut ja oikeat kauppakategoriat aineksille
// (kategorianimet ovat sovelluksen omia: Hevi, Juurekset, Hedelmät, Liha, Aasia / Texmex, Kuivat, Jauhot, Leivät, Vegaaniset ...).
const CUISINE_HINTS = [
  {
    match: /vietnam/i,
    text: `KEITTIÖOHJE – VIETNAMILAINEN (Vietnamese): Tee aitoja vietnamilaisia ruokia, esim. Phở (nuudelikeitto), Bánh mì (patonkivoileipä), Bún chả (grillattu possu ja riisivermiselli), Gỏi cuốn (tuorekevätrullat riisipaperissa dippikastikkeineen), Bún bò, Cơm tấm tai Bánh xèo. Tyypillisiä makuja: kalakastike, limetti, chili, inkivääri, tuoreet yrtit (korianteri, minttu, thai-basilika), vihersipuli, idut, riisinuudelit tai -vermiselli; liemiin tähtianis ja kaneli.
Raaka-ainekategoriat vietnamilaisille aineksille (käytä TÄSMÄLLEEN näitä kategorianimiä, jos ne ovat sallittujen listalla): tuoreet yrtit, vihersipuli, kevätsipuli, idut, inkivääri, chili, kurkku, salaatti, kaali -> "Hevi"; porkkana, retiisi (daikon) -> "Juurekset"; limetti -> "Hedelmät"; naudan-, possun- ja broilerinliha, kala ja katkaravut -> "Liha"; riisinuudelit, riisivermiselli, riisipaperi, kalakastike, soijakastike, hoisin, sriracha, riisiviinietikka -> "Aasia / Texmex"; jasmiiniriisi, tähtianis, kaneli, mausteet, liemikuutiot -> "Kuivat"; sokeri -> "Jauhot"; tofu -> "Vegaaniset"; patonki -> "Leivät"; kananmuna -> "Maitotuotteet". Kasvisversiossa korvaa kalakastike soijakastikkeella ja liha tofulla tai sienillä.`
  }
];

function cuisineHintBlock(names) {
  const picked = CUISINE_HINTS.filter(h => names.some(n => h.match.test(String(n))));
  return picked.length > 0 ? "\n" + picked.map(h => h.text).join("\n") : "";
}

// Tavoitevalmistusaika (pyynnön kenttä max_prep_time): kokonaisaika = esivalmistelu + kypsennys
const PREP_LIMITS = { "20min": 20, "30min": 30, "45min": 45, "60min": 60, "over60min": "over" };

function prepTimeBlock(maxPrep, isWeek) {
  const lim = PREP_LIMITS[maxPrep];
  if (!lim) return "";
  if (lim === "over") {
    return `\nAIKATAVOITE: Kokonaisvalmistusaika (esivalmistelu + kypsennys) saa olla yli 60 minuuttia: rauhallisesti valmistuva, työläämpi ruoka sopii. Kirjoita arvioitu kokonaisaika kenttään "total_time_minutes".`;
  }
  return `\nAIKATAVOITE: Reseptin KOKONAISVALMISTUSAJAN (esivalmistelu + kypsennys) pitää olla enintään ${lim} minuuttia${isWeek ? " JOKAISENA päivänä" : " jokaisella ehdotuksella"}. Valitse vain reseptejä, jotka oikeasti ehtii valmistaa tässä ajassa, äläkä pyöristä aikaa alaspäin. Kirjoita arvioitu kokonaisaika kenttään "total_time_minutes" (kokonaisluku minuutteina).`;
}

function buildRecipePrompt({ ingredients, diners, cookTwice, effective, cuisines, categories, count = 3, days = [], avoid = [], deals = [], dayCuisines = {}, diet = "all", maxPrep = "" }) {
  // Viikkolistassa lisukkeita on vähemmän ja lyhyempinä, jotta vastaus pysyy pienenä ja nopeana
  const sideRule = days.length > 0 ? { count: "2", maxIng: 4 } : { count: "2-3", maxIng: 6 };
  const stepSentences = days.length > 0 ? "3-5" : "4-7";   // hakutilassa seikkaperäisemmät vaiheet
  const dcEntries = days.filter(d => dayCuisines[d]).map(d => `${d} = ${dayCuisines[d]}`);
  const cuisineStr = dcEntries.length > 0 ? "vaihtelee päivittäin (katso KEITTIÖ PÄIVITTÄIN)" : (cuisines.length > 0 ? cuisines.join(", ") : "vapaavalintainen");
  const catLine = categories.length > 0 ? `TÄSMÄLLEEN yksi näistä: ${categories.join(", ")}` : "kaupan osasto suomeksi";
  const weekTask = days.length > 0
    ? `1. Laadi viikon ruokalista: ${count} ERI reseptiä, yksi kullekin päivälle tässä järjestyksessä: ${days.join(", ")}. Vaihtele pääraaka-ainetta (kana, kala, liha, kasvis) ja keittiötyyliä; ${PREP_LIMITS[maxPrep] ? "kaikkien päivien reseptit noudattavat AIKATAVOITETTA." : "arkipäiville nopeampia (alle 40 min), viikonlopulle saa olla työläämpi."} Käytä jääkaapin ainekset ensimmäisinä päivinä.${dcEntries.length > 0 ? `\n   KEITTIÖ PÄIVITTÄIN (noudata tarkasti, jokaisen päivän resepti on aidosti kyseisen keittiön ruokaa ja "cuisine"-kenttään kyseisen keittiön nimi): ${dcEntries.join("; ")}.` : ""}`
    : `1. Hae/valitse ${count} aitoa, laadukasta reseptiä, jotka vastaavat toivottuja keittiötyylejä ja hyödyntävät käyttäjän aineksia mahdollisimman paljon.`;
  return `Olet suomalainen keittiöapuri ja reseptiasiantuntija.

KÄYTTÄJÄLLÄ ON JO (tunnistettu jääkaappikuvasta): ${ingredients.length > 0 ? ingredients.join(", ") : "ei tunnistettuja aineksia"}.
TOIVOTUT KEITTIÖTYYLIT: ${cuisineStr}.
RUOKAILIJAT: ${diners}${cookTwice ? " (ruoka syödään kahdesti)" : ""} => skaalaa TÄSMÄLLEEN ${effective} annokselle.${dietBlock(diet, days.length > 0, count)}${prepTimeBlock(maxPrep, days.length > 0)}${cuisineHintBlock([...cuisines, ...Object.values(dayCuisines)])}${deals.length > 0 ? `\nTÄMÄN VIIKON TARJOUKSET (suosi, jos sopivat): ${deals.join("; ")}.` : ""}${avoid.length > 0 ? `\nÄLÄ EHDOTA NÄITÄ (jo suunniteltu): ${avoid.join(", ")}.` : ""}

TEHTÄVÄT:
${weekTask}
   Käytä sekä kotimaisia lähteitä (esim. K-Ruoka, Valio, Kotikokki, Yhteishyvä, Soppa365) että kansainvälisiä (esim. BBC Good Food, Serious Eats, Allrecipes, Just One Cookbook, RecipeTin Eats).
2. Kerro reseptin alkuperäinen annosmäärä (original_servings) ja skaalaa ainesmäärät suhteessa ${effective} / original_servings.
3. Käytä metrisiä yksiköitä (g, kg, dl, l, rkl, tl, kpl) ja pyöristä järkeviin kaupan pakkauskokoihin.
4. in_fridge = true, jos aines (tai selvä vastine) on käyttäjän listalla, muuten false.
5. to_shopping_list = kauppalapulle kirjoitettava rivi muodossa "Aines (määrä)", esim. "Kookosmaito (4 dl)". Jos in_fridge on true, to_shopping_list = "".
6. Listaa KAIKKI valmistukseen tarvittavat ainekset tarkkoine määrineen, myös öljy, voi, suola, pippuri, mausteet, liemikuutiot, sokeri, jauhot, vesi ja koristeet. Mikään valmistusvaihe ei saa vaatia ainesta, jota ei ole aineslistalla, ja jokainen aineslistan aines käytetään jossakin vaiheessa. Perusaineet (suola, pippuri, vesi, öljy, voi, sokeri, jauhot, yleisimmät kuivamausteet) merkitään in_fridge=true, mutta ne listataan silti.
7. Ehdota JOKAISELLE reseptille ${sideRule.count} sopivaa lisuketta kenttään "side_dishes" (esim. perunat, riisi, salaatti, uunijuurekset, leipä). Jokaisella lisukkeella on "title" (nimi suomeksi) ja "ingredients" (enintään ${sideRule.maxIng} ainesta; kentät name, amount_needed, cat). Määrät ${effective} annokselle ja "cat" samoin kuin pääruoan aineksilla. Lisukkeet täydentävät pääruokaa: älä toista sen pääraaka-ainetta, ja valitse mieluiten kasvispohjaisia.${diet === "vege" || diet === "mixed" ? " Kaikkien lisukkeiden pitää olla kasvisruokaa (ei lihaa, kalaa eikä äyriäisiä)." : ""}
8. "instructions_brief": ${stepSentences} lausetta: valmistusvaiheet järjestyksessä, lämpötilat, ajat ja valmiuden merkit sekä mahdolliset etukäteen tehtävät työvaiheet.
9. Hinta: jokaiselle aineksille (myös lisukkeiden aineksille) kenttä "price_eur" = arvio euroina VAIN reseptissä käytetylle määrälle (ei koko pakkaukselle) suomalaisten ruokakauppojen (K-Citymarket, Prisma, Lidl) tyypillisillä hinnoilla, kaksi desimaalia. Perusaineille (suola, mausteet, öljy) pieni osuus pakkauksen hinnasta.
10. Ravintoarvio: kenttä "nutrition_per_serving" = arvio YHTÄ annosta kohden pääruoalle (ilman lisukkeita): energy_kcal, protein_g, carbs_g, fat_g, fiber_g. Lisukkeelle vastaava arvio yhtä lisukeannosta kohden: energy_kcal, protein_g, carbs_g, fat_g. Laske ainesten määristä ja jaa ${effective} annoksella.

Vastaa PELKÄLLÄ JSON-taulukolla, ei muuta tekstiä:
[{
  "recipe_title": "reseptin nimi suomeksi",
  "cuisine": "esim. Aasialainen",
  "source_url": "todellinen reseptin URL tai null",
  "original_servings": 4,
  "target_servings": ${effective},
  "ingredients": [{"name": "aines perusmuodossa suomeksi", "amount_needed": "esim. 400 g", "in_fridge": false, "to_shopping_list": "Aines (400 g)", "cat": ${JSON.stringify(catLine)}, "price_eur": 2.4}],
  "side_dishes": [{"title": "lisukkeen nimi", "ingredients": [{"name": "aines perusmuodossa suomeksi", "amount_needed": "esim. 800 g", "cat": ${JSON.stringify(catLine)}, "price_eur": 1.6}], "nutrition_per_serving": {"energy_kcal": 150, "protein_g": 3, "carbs_g": 25, "fat_g": 4}}],
  "nutrition_per_serving": {"energy_kcal": 520, "protein_g": 35, "carbs_g": 45, "fat_g": 20, "fiber_g": 6},
  "total_time_minutes": 30,
  "is_vegetarian": false,
  "vege_note": ${diet === "mixed" ? '"yksi lause kasvisversiosta"' : '""'},
  "instructions_brief": "${stepSentences} lausetta suomeksi"
}]`;
}

const BASIC_PANTRY = /^(suola|pippuri|mustapippuri|merisuola|vesi|sokeri|jauhot)$/i;

// Löytyykö aines käyttäjän tunnistetuista raaka-aineista (jääkaappikuva/puhe)?
function inFridgeList(name, fridge) {
  const n = String(name).trim().toLowerCase();
  if (!n) return false;
  if (BASIC_PANTRY.test(n)) return true;
  return fridge.some(f => {
    const x = String(f).trim().toLowerCase();
    return x === n || (n.length >= 4 && x.includes(n)) || (x.length >= 4 && n.includes(x));
  });
}

// Numero rajattuna ja pyöristettynä; muuten null
function cleanNumber(v, min, max, digits = 1) {
  if (v === null || v === undefined || String(v).trim() === "") return null;   // puuttuva arvo ei ole 0
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

// Ravintoarvio yhtä annosta kohden: null, jos yhtään kelvollista arvoa ei ole
function normalizeNutrition(o, withFiber) {
  if (!o || typeof o !== "object") return null;
  const out = {
    energy_kcal: cleanNumber(o.energy_kcal ?? o.kcal, 0, 3000, 0),
    protein_g: cleanNumber(o.protein_g, 0, 300),
    carbs_g: cleanNumber(o.carbs_g, 0, 500),
    fat_g: cleanNumber(o.fat_g, 0, 300)
  };
  if (withFiber) out.fiber_g = cleanNumber(o.fiber_g, 0, 100);
  return Object.values(out).some(v => v !== null) ? out : null;
}

// Ainesten hintojen summa (€) ja kuinka monella aineksella hinta tiedetään
function sumPrices(list) {
  const priced = list.filter(i => i.price_eur !== null);
  return { cost_total_eur: Math.round(priced.reduce((a, i) => a + i.price_eur, 0) * 100) / 100, cost_known: priced.length, cost_count: list.length };
}

// Lisukkeet: 2-3 kpl, kullakin nimi + ainekset (samat kentät kuin pääruoan aineksilla, jotta kytkimet toimivat samoin)
function normalizeSideDishes(list, fridge, maxSides = 3) {
  return (Array.isArray(list) ? list : [])
    .filter(sd => sd && String(sd.title || "").trim())
    .map(sd => ({
      title: String(sd.title).trim().slice(0, 80),
      ingredients: (Array.isArray(sd.ingredients) ? sd.ingredients : [])
        .filter(i => i && String(i.name || "").trim())
        .slice(0, 10)
        .map(i => {
          const name = String(i.name).trim();
          const amount = String(i.amount_needed ?? i.amount ?? "").trim();
          const inFridge = inFridgeList(name, fridge);
          return {
            name, amount_needed: amount, in_fridge: inFridge,
            to_shopping_list: inFridge ? "" : (amount ? `${name} (${amount})` : name),
            cat: i.cat ? String(i.cat) : null,
            price_eur: cleanNumber(i.price_eur, 0, 200, 2)
          };
        }),
      nutrition_per_serving: normalizeNutrition(sd.nutrition_per_serving, false)
    }))
    .map(sd => ({ ...sd, ...sumPrices(sd.ingredients) }))
    .filter(sd => sd.ingredients.length > 0)   // tyhjät lisukkeet pois ennen rajausta
    .slice(0, maxSides);
}

function normalizeRecipes(parsed, effective, max = 5, diet = "all", fridge = []) {
  const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.recipes) ? parsed.recipes : []);
  return arr
    .filter(r => r && r.recipe_title)
    .slice(0, max)
    .map(r => ({
      recipe_title: String(r.recipe_title),
      cuisine: String(r.cuisine || "Resepti"),
      source_url: typeof r.source_url === "string" && /^https?:\/\//i.test(r.source_url) ? r.source_url : null,
      original_servings: Number(r.original_servings) || null,
      target_servings: effective,
      ingredients: (Array.isArray(r.ingredients) ? r.ingredients : [])
        .filter(i => i && i.name)
        .map(i => {
          const name = String(i.name).trim();
          const amount = String(i.amount_needed ?? i.amount ?? "").trim();
          const inFridge = i.in_fridge === true || i.in_fridge === "true" || BASIC_PANTRY.test(name);
          let toList = inFridge ? "" : String(i.to_shopping_list || "").trim();
          if (!inFridge && !toList) toList = amount ? `${name} (${amount})` : name;
          return { name, amount_needed: amount, in_fridge: inFridge, to_shopping_list: toList, cat: i.cat ? String(i.cat) : null, price_eur: cleanNumber(i.price_eur, 0, 200, 2) };
        }),
      total_time_minutes: (n => (Number.isFinite(n) && n >= 1 && n <= 600 ? Math.round(n) : null))(Number(r.total_time_minutes)),
      nutrition_per_serving: normalizeNutrition(r.nutrition_per_serving, true),
      side_dishes: normalizeSideDishes(r.side_dishes, fridge),
      is_vegetarian: diet === "vege" ? true : (r.is_vegetarian === true || r.is_vegetarian === "true"),
      vege_note: diet === "mixed" ? String(r.vege_note || "").trim().slice(0, 240) : "",
      instructions_brief: String(r.instructions_brief || "")
    }))
    .map(r => ({ ...r, ...sumPrices(r.ingredients) }));   // cost_total_eur (pääruoka, kaikki ainekset), cost_known, cost_count
}

const VALID_DAYS = ["Ma", "Ti", "Ke", "To", "Pe", "La", "Su"];

// mode "recipes" = 3 ehdotusta, "week" = yksi resepti per pyydetty päivä (body.days).
async function generateRecipes(key, body, mode) {
  const diners = Math.min(12, Math.max(1, parseInt(body.diners, 10) || 1));
  const cookTwice = body.cook_twice === true;
  const effective = diners * (cookTwice ? 2 : 1);
  const days = mode === "week" ? strList(body.days, 7).filter(d => VALID_DAYS.includes(d)) : [];
  if (mode === "week" && days.length === 0) throw new ApiError(400, "Viikolla ei ole tyhjiä päiviä");
  const count = mode === "week" ? days.length : 3;
  const dayCuisines = {};
  if (mode === "week" && body.day_cuisines && typeof body.day_cuisines === "object") {
    days.forEach(d => { const c = String(body.day_cuisines[d] || "").trim().slice(0, 40); if (c) dayCuisines[d] = c; });
  }
  const diet = ["vege", "mixed"].includes(body.diet) ? body.diet : "all";
  const maxPrep = Object.prototype.hasOwnProperty.call(PREP_LIMITS, body.max_prep_time) ? body.max_prep_time : "";
  const prompt = buildRecipePrompt({
    ingredients: strList(body.ingredients, 60),
    dayCuisines, diet, maxPrep,
    diners, cookTwice, effective, count, days,
    cuisines: strList(body.cuisines, 10),
    categories: strList(body.categories, 40),
    avoid: strList(body.avoid, 30).map(s => s.slice(0, 80)),
    deals: strList(body.deals, 15).map(s => s.slice(0, 80))
  });
  const recipes = await callWithSearchFallback(
    key,
    [{ role: "user", parts: [{ text: prompt }] }],
    data => {
      const list = normalizeRecipes(parseJson(extractText(data), "[", "]"), effective, count, diet, strList(body.ingredients, 60));
      // Ilman verkkohakua tehdyt reseptit: linkit voisivat olla keksittyjä, joten ne poistetaan
      if (data?._ungrounded) list.forEach(r => { r.source_url = null; });
      return list;
    },
    0.4,
    false,
    mode !== "week" && process.env.RECIPE_SEARCH !== "off"   // viikkolista ilman hakua; RECIPE_SEARCH=off poistaa haun reseptihausta
  );
  if (recipes.length === 0) throw new ApiError(502, "Reseptejä ei saatu – yritä uudelleen");
  // Hakutilassa pudotetaan reseptit, jotka ylittävät tavoiteajan selvästi (yli 5 min); jos kaikki ylittävät, säilytetään ne.
  if (mode !== "week" && typeof PREP_LIMITS[maxPrep] === "number") {
    const ok = recipes.filter(r => !r.total_time_minutes || r.total_time_minutes <= PREP_LIMITS[maxPrep] + 5);
    if (ok.length > 0 && ok.length < recipes.length) recipes.splice(0, recipes.length, ...ok);
  }
  return mode === "week"
    ? { effective_diners: effective, days: days.slice(0, recipes.length), recipes }
    : { effective_diners: effective, recipes };
}

// ---------- Kokkaustila: tarkka vaiheittainen ohje ----------
const toText = (v, max) => String(v ?? "").trim().slice(0, max);

// Ajastin vain järkevälle välille (5 s – 4 h), muuten null.
function toTimerSeconds(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 5 && n <= 14400 ? n : null;
}

function buildDetailPrompt(title, servings, ingredients) {
  return `Olet kokenut suomalainen kokki, joka kirjoittaa TARKKA KOKKAUSOHJE -vaiheistuksen kotikokille.

RESEPTI: ${title}
ANNOKSIA: ${servings}
AINEKSET (määrät jo skaalattu ${servings} annokselle):
${ingredients.length > 0 ? ingredients.map(i => "- " + i).join("\n") : "- (ei annettu; päättele tavalliset ainekset reseptin nimestä)"}

TEHTÄVÄ: Kirjoita tästä reseptistä selkeä, vaiheittainen ohje, jota voi seurata keittiössä puhelimen näytöltä.

SÄÄNNÖT:
1. 4-10 vaihetta, jokainen yksi selkeä tekeminen. Kirjoita "instruction" käskymuodossa suomeksi ja mainitse ainekset määrineen siinä vaiheessa, jossa niitä käytetään (esim. "Kuumenna pannulla 1 rkl öljyä ja paista 400 g kanaa 6-8 min").
2. "timer_seconds" = kokonaisluku sekunteina vain, jos vaiheessa on yksi selvä odotus- tai kypsennysaika (esim. 4 min = 240). Muuten null. Jos aika on vaihteluväli, käytä keskiarvoa tai turvallista alarajaa. Älä aseta ajastinta pelkälle pilkkomiselle tai sekoittamiselle.
3. "prep_time" ja "cook_time" lyhyinä tekstinä, esim. "15 min", "1 h 10 min".
4. "equipment_needed" = välineet suomeksi, esim. "Wokkipannu", "Kattila", "Leikkuulauta".
5. "pro_tips" = yksi tai kaksi lausetta: vinkki lisämausteeseen tai muunnelmaan.
6. Käytä metrisiä yksiköitä (g, kg, dl, l, rkl, tl, kpl) ja uunin lämpötilat Celsius-asteina. Älä keksi uusia pääraaka-aineita, jotka eivät ole listalla (perusmausteet ja öljy ovat sallittuja).

Vastaa PELKÄLLÄ JSON-objektilla, ei muuta tekstiä:
{
  "prep_time": "15 min",
  "cook_time": "20 min",
  "equipment_needed": ["Wokkipannu"],
  "steps": [{"step_number": 1, "title": "lyhyt otsikko", "instruction": "tarkka ohje", "timer_seconds": 240}],
  "pro_tips": "lyhyt vinkki"
}`;
}

async function recipeDetail(key, body) {
  const title = toText(body.recipe_title, 150);
  if (!title) throw new ApiError(400, "Reseptin nimi puuttuu");
  const servings = Math.min(24, Math.max(1, parseInt(body.target_servings, 10) || 4));
  const ingredients = strList(body.ingredients, 60).map(s => s.slice(0, 120));

  const { data } = await callGemini(key, {
    contents: [{ role: "user", parts: [{ text: buildDetailPrompt(title, servings, ingredients) }] }],
    generationConfig: { temperature: 0.3, responseMimeType: "application/json" }
  });
  const parsed = parseJson(extractText(data), "{", "}");

  const steps = (Array.isArray(parsed?.steps) ? parsed.steps : [])
    .filter(s => s && toText(s.instruction, 800))
    .slice(0, 15)
    .map((s, i) => ({
      step_number: i + 1,
      title: toText(s.title, 80) || `Vaihe ${i + 1}`,
      instruction: toText(s.instruction, 800),
      timer_seconds: toTimerSeconds(s.timer_seconds)
    }));
  if (steps.length === 0) throw new ApiError(502, "Tarkkaa ohjetta ei saatu – yritä uudelleen");

  return {
    prep_time: toText(parsed.prep_time, 40),
    cook_time: toText(parsed.cook_time, 40),
    equipment_needed: strList(parsed.equipment_needed, 15).map(s => s.trim().slice(0, 60)).filter(Boolean),
    steps,
    pro_tips: toText(parsed.pro_tips, 400)
  };
}

// ---------- Reseptin tuonti linkistä tai keittokirjakuvasta ----------

// Poimii HTML-sivulta JSON-LD Recipe -datan (tarkin lähde) sekä siistityn leipätekstin.
function extractRecipeFromHtml(html) {
  const ldBlocks = [];
  const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRe.exec(html)) !== null) {
    const raw = m[1].trim();
    if (/"Recipe"/i.test(raw)) ldBlocks.push(raw.slice(0, 12000));
  }
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const metaDesc = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
  const bodyText = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 14000);

  return [
    titleMatch ? `OTSIKKO: ${titleMatch[1].trim()}` : "",
    metaDesc ? `KUVAUS: ${metaDesc[1].trim()}` : "",
    ldBlocks.length ? `JSON-LD RESEPTIDATA:\n${ldBlocks.join("\n").slice(0, 14000)}` : "",
    `SIVUN TEKSTI:\n${bodyText}`
  ].filter(Boolean).join("\n\n");
}

async function fetchRecipePageText(url, tavilyKey) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "fi-FI,fi;q=0.9,en;q=0.8"
      },
      redirect: "follow",
      signal: ac.signal
    });
    if (res.ok) {
      const html = await res.text();
      const extracted = extractRecipeFromHtml(html);
      if (extracted.length > 250) return extracted;
    }
  } catch (e) { /* siirrytään varakeinoon */ }
  finally { clearTimeout(timer); }

  if (tavilyKey) {
    try {
      const r = await fetch("https://api.tavily.com/extract", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${tavilyKey}` },
        body: JSON.stringify({ urls: [url], extract_depth: "advanced", format: "text" })
      });
      if (r.ok) {
        const d = await r.json();
        const raw = d?.results?.[0]?.raw_content || d?.results?.[0]?.content || "";
        if (raw.trim().length > 100) return String(raw).slice(0, 18000);
      }
    } catch (e) {}
  }
  return null;
}

function buildImportPrompt({ sourceLabel, sourceUrl, pageText, diners, cookTwice, effective, categories, fridge, diet }) {
  const catLine = categories.length > 0 ? `TÄSMÄLLEEN yksi näistä: ${categories.join(", ")}` : "kaupan osasto suomeksi";
  return `Olet tarkka suomalainen keittiömestari. Tehtäväsi on lukea resepti (${sourceLabel}) ja muuntaa se suomenkieliseksi, skaalatuksi reseptiksi.

KÄYTTÄJÄLLÄ ON JO KOTONA: ${fridge.length > 0 ? fridge.join(", ") : "ei ilmoitettuja aineksia"}.
RUOKAILIJAT: ${diners}${cookTwice ? " (syödään kahdesti)" : ""} => skaalaa TÄSMÄLLEEN ${effective} annokselle.${diet === "mixed" ? '\nPERHEESSÄ ON YKSI KASVISSYÖJÄ: lisää "vege_note"-kenttään 1 lauseen vinkki, miten yhden annoksen tekee kasvisversiona.' : diet === "vege" ? '\nRUOKAVALIO ON KASVIS: muunna liha/kala luontevaksi kasvisproteiiniksi (esim. tofu, halloumi, pavut) ja aseta "is_vegetarian": true.' : ""}

SÄÄNNÖT:
1. Säilytä alkuperäisen reseptin idea ja maut uskollisesti. Jos resepti on vieraalla kielellä, suomenna nimi, ainekset ja ohje luontevasti.
2. Tunnista alkuperäinen annosmäärä ("original_servings", jos ei mainita, arvioi tyypillinen esim. 4) ja SKAALAA kaikki ainesmäärät suhteessa ${effective} / original_servings.
3. Muunna mahdolliset ulkomaiset mitat (cup, oz, lb, tbsp, tsp, Fahrenheit) suomalaisiin metrisiin yksiköihin (g, kg, dl, l, rkl, tl, kpl) ja Celsius-asteiksi.
4. Listaa KAIKKI reseptin ainekset (myös mausteet, öljy, voi, suola). Aseta in_fridge = true vain perusmausteille/vedelle sekä aineksille, jotka ovat käyttäjän kotilistalla.
5. to_shopping_list = "Aines (määrä)" ostettaville aineksille, ja "" jos in_fridge = true.
6. Ehdota "side_dishes"-kenttään 2–3 reseptiin sopivaa lisuketta (title, ingredients, nutrition_per_serving) skaalattuna ${effective} annokselle (jos resepti kaipaa lisukkeen tai vaihtoehtoja).
7. Laske "price_eur" (suomalaisen ruokakaupan arvioitu hinta käytetylle määrälle) ja "nutrition_per_serving" (kcal, proteiini, hiilihydraatit, rasva, kuitu per annos) sekä arvioi "total_time_minutes".
8. Kirjoita "instructions_brief" (4–7 selkeää lausetta suomeksi: työvaiheet, lämpötilat ja kypsennysajat).
${pageText ? `\nLÄHDEMATERIAALI:\n${pageText}` : ""}

Vastaa PELKÄLLÄ JSON-taulukolla (1 resepti), ei muuta tekstiä:
[{
  "recipe_title": "reseptin nimi suomeksi",
  "cuisine": "keittiötyyli suomeksi, esim. Italialainen",
  "source_url": ${sourceUrl ? JSON.stringify(sourceUrl) : "null"},
  "original_servings": 4,
  "target_servings": ${effective},
  "ingredients": [{"name": "aines perusmuodossa", "amount_needed": "esim. 400 g", "in_fridge": false, "to_shopping_list": "Aines (400 g)", "cat": ${JSON.stringify(catLine)}, "price_eur": 2.4}],
  "side_dishes": [{"title": "lisukkeen nimi", "ingredients": [{"name": "aines", "amount_needed": "800 g", "cat": ${JSON.stringify(catLine)}, "price_eur": 1.5}], "nutrition_per_serving": {"energy_kcal": 150, "protein_g": 3, "carbs_g": 25, "fat_g": 4}}],
  "nutrition_per_serving": {"energy_kcal": 520, "protein_g": 35, "carbs_g": 45, "fat_g": 20, "fiber_g": 6},
  "total_time_minutes": 35,
  "is_vegetarian": false,
  "vege_note": "",
  "instructions_brief": "4-7 lausetta suomeksi"
}]`;
}

async function importRecipe(keys, body) {
  const diners = Math.min(12, Math.max(1, parseInt(body.diners, 10) || 4));
  const cookTwice = body.cook_twice === true;
  const effective = diners * (cookTwice ? 2 : 1);
  const categories = strList(body.categories, 40);
  const fridge = strList(body.ingredients, 60);
  const diet = ["vege", "mixed"].includes(body.diet) ? body.diet : "all";
  const rawUrl = String(body.url || "").trim();

  if (body.image) {
    const image = validateImage(body.image);
    const prompt = buildImportPrompt({
      sourceLabel: "valokuva keittokirjan sivusta, lehdestä tai ruutukaappauksesta",
      sourceUrl: null,
      pageText: "",
      diners, cookTwice, effective, categories, fridge, diet
    });
    const { data } = await callGemini(keys, {
      contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: image }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" }
    });
    const recipes = normalizeRecipes(parseJson(extractText(data), "[", "]"), effective, 1, diet, fridge);
    if (recipes.length === 0) throw new ApiError(422, "Kuvasta ei tunnistettu reseptiä – ota tarkempi kuva aineslistasta ja ohjeesta");
    return { effective_diners: effective, recipes };
  }

  if (!/^https?:\/\/\S+/i.test(rawUrl)) {
    throw new ApiError(400, "Anna kelvollinen verkko-osoite (alkaa http:// tai https://)");
  }
  const cleanUrl = rawUrl.slice(0, 600);
  const pageText = await fetchRecipePageText(cleanUrl, keys.tavily);

  let recipes = [];
  if (pageText) {
    const prompt = buildImportPrompt({
      sourceLabel: `verkkosivu ${cleanUrl}`,
      sourceUrl: cleanUrl,
      pageText,
      diners, cookTwice, effective, categories, fridge, diet
    });
    const { data } = await callGemini(keys, {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" }
    });
    recipes = normalizeRecipes(parseJson(extractText(data), "[", "]"), effective, 1, diet, fridge);
  } else {
    const prompt = buildImportPrompt({
      sourceLabel: `hae Google-haulla tämä tarkka reseptisivu: ${cleanUrl}`,
      sourceUrl: cleanUrl,
      pageText: `Etsi verkosta osoitteen ${cleanUrl} resepti ja sen tarkat ainekset. Jos et löydä kyseistä reseptiä luotettavasti, palauta tyhjä taulukko [].`,
      diners, cookTwice, effective, categories, fridge, diet
    });
    recipes = await callWithSearchFallback(
      keys,
      [{ role: "user", parts: [{ text: prompt }] }],
      data => normalizeRecipes(parseJson(extractText(data), "[", "]"), effective, 1, diet, fridge),
      0.2,
      true
    );
  }

  if (recipes.length === 0) {
    throw new ApiError(422, "Reseptiä ei saatu luettua tästä linkistä – ota sivusta ruutukaappaus ja käytä 'Kuvaa keittokirja' -painiketta");
  }
  recipes[0].source_url = cleanUrl;
  return { effective_diners: effective, recipes };
}

module.exports = createHandler(async (key, body) => {
  if (body.step === "identify") return identifyIngredients(key, body);
  if (body.step === "recipes") return generateRecipes(key, body, "recipes");
  if (body.step === "week") return generateRecipes(key, body, "week");
  if (body.step === "detail") return recipeDetail(key, body);
  if (body.step === "import") return importRecipe(key, body);
  throw new ApiError(400, "Tuntematon vaihe (step)");
});
