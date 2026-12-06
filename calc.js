// Ren uträkningslogik – inga beroenden, testbar i Node.

export const MEALS = [
  { value: 1, label: "Frukost" },
  { value: 2, label: "Lunch" },
  { value: 3, label: "Middag" },
  { value: 4, label: "Natt" },
];

export function mealLabel(v) {
  return MEALS.find((m) => m.value === Number(v))?.label ?? `Mål ${v}`;
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** "2,5" / "2.5" / "" -> number (0 om tomt/ogiltigt) */
export function parseKg(text) {
  if (text == null) return 0;
  const n = Number(String(text).trim().replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Alla datum (YYYY-MM-DD) från from till to, inklusive. Tomt om to < from. Max 366 dagar. */
export function dateRange(from, to) {
  const out = [];
  if (!from) return out;
  const end = to || from;
  const d = new Date(from + "T12:00:00Z");
  const e = new Date(end + "T12:00:00Z");
  while (d <= e && out.length < 366) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

export function balePrice(purchase) {
  const count = num(purchase?.bale_count);
  return count > 0 ? num(purchase.total_price) / count : 0;
}

/**
 * Saldo per ägare.
 * - Använda balar: varje bals pris fördelas på hästarna efter deras andel av loggade kg på balen (exakt),
 *   och betalaren krediteras balens pris. Summan av alla saldon blir 0.
 * - Lager (oöppnade + öppnade men oanvända balar), stockMode:
 *     "none"  – lagret räknas inte i saldot, visas bara som värde per betalare (inStock / stockValue)
 *     "equal" – hela inköpet räknas direkt; lagret delas lika per aktiv häst tills balarna används
 *     "eaten" – som "equal" men delas efter vad hästarna ätit de senaste `shareDays` dagarna (räknat från `today`);
 *               har inget ätits då används allt som ätits, och annars lika per aktiv häst
 * - Betalningar (swish) mellan ägare: den som betalat får beloppet tillgodo, mottagaren dras.
 */
export function computeBalances({ owners, horses, purchases, bales, feedings, payments = [] }, { stockMode = "none", today = null, shareDays = 30 } = {}) {
  const horseById = Object.fromEntries(horses.map((h) => [h.id, h]));
  const purchaseById = Object.fromEntries(purchases.map((p) => [p.id, p]));

  const kgByBale = {}; // baleId -> { total, byHorse: {horseId: kg} }
  const kgByHorse = {};
  const kgByHorseRecent = {};
  let since = null;
  if (today) {
    const d = new Date(today + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() - (shareDays - 1));
    since = d.toISOString().slice(0, 10);
  }
  for (const f of feedings) {
    const kg = num(f.kg);
    if (kg <= 0 || !f.bale_id) continue;
    const b = (kgByBale[f.bale_id] ??= { total: 0, byHorse: {} });
    b.total += kg;
    b.byHorse[f.horse_id] = (b.byHorse[f.horse_id] ?? 0) + kg;
    if (horseById[f.horse_id]) {
      kgByHorse[f.horse_id] = (kgByHorse[f.horse_id] ?? 0) + kg;
      if (since && f.date >= since && f.date <= today) kgByHorseRecent[f.horse_id] = (kgByHorseRecent[f.horse_id] ?? 0) + kg;
    }
  }

  const row = () => ({ paid: 0, cost: 0, stockCost: 0, inStock: 0, sent: 0, received: 0 });
  const byOwner = Object.fromEntries(owners.map((o) => [o.id, row()]));
  const get = (id) => (byOwner[id] ??= row());
  const costByHorse = {};
  const stockByHorse = {};

  for (const bale of bales) {
    const p = purchaseById[bale.purchase_id];
    if (!p) continue;
    const price = balePrice(p);
    const usage = kgByBale[bale.id];
    if (!usage || usage.total <= 0) continue;
    get(p.payer_id).paid += price;
    for (const [horseId, kg] of Object.entries(usage.byHorse)) {
      const share = (price * kg) / usage.total;
      costByHorse[horseId] = (costByHorse[horseId] ?? 0) + share;
      const ownerId = horseById[horseId]?.owner_id;
      if (ownerId) get(ownerId).cost += share;
    }
  }

  // Lager: oöppnade + öppnade men oanvända balar
  const usedBalesByPurchase = {};
  for (const bale of bales) {
    if (kgByBale[bale.id]?.total > 0) usedBalesByPurchase[bale.purchase_id] = (usedBalesByPurchase[bale.purchase_id] ?? 0) + 1;
  }
  let stockValue = 0;
  for (const p of purchases) {
    const unused = Math.max(0, num(p.bale_count) - (usedBalesByPurchase[p.id] ?? 0));
    const value = unused * balePrice(p);
    get(p.payer_id).inStock += value;
    stockValue += value;
  }

  // Andelar för lagret: efter ätet senaste perioden, annars allt ätet, annars lika per aktiv häst
  const sum = (o) => Object.values(o).reduce((s, x) => s + x, 0);
  const basis = sum(kgByHorseRecent) > 0 ? kgByHorseRecent : kgByHorse;
  const shareBasis = sum(kgByHorseRecent) > 0 ? "recent" : sum(kgByHorse) > 0 ? "all" : "equal";
  const totalKg = sum(basis);
  let shares = {};
  if (stockMode === "eaten" && totalKg > 0) for (const [h, kg] of Object.entries(basis)) shares[h] = kg / totalKg;
  else {
    const act = horses.filter((h) => h.active !== false);
    for (const h of act) shares[h.id] = 1 / act.length;
  }
  const stockAllocated = stockMode !== "none" && stockValue > 0 && Object.keys(shares).length > 0;
  if (stockAllocated) {
    for (const p of purchases) {
      const unused = Math.max(0, num(p.bale_count) - (usedBalesByPurchase[p.id] ?? 0));
      get(p.payer_id).paid += unused * balePrice(p);
    }
    for (const [h, sh] of Object.entries(shares)) {
      stockByHorse[h] = stockValue * sh;
      get(horseById[h].owner_id).stockCost += stockValue * sh;
    }
  }

  for (const p of payments) {
    const amt = num(p.amount);
    if (amt <= 0) continue;
    get(p.from_owner).sent += amt;
    get(p.to_owner).received += amt;
  }

  const result = owners.map((o) => {
    const r = byOwner[o.id] ?? row();
    return {
      owner: o, paid: r.paid, cost: r.cost, stockCost: r.stockCost, inStock: r.inStock, sent: r.sent, received: r.received,
      balance: r.paid - r.cost - r.stockCost + r.sent - r.received,
    };
  });
  return {
    owners: result, costByHorse, stockByHorse, stockValue, transfers: settle(result),
    stockShares: stockAllocated ? shares : {}, shareBasis: stockMode === "eaten" ? shareBasis : "equal", shareDays,
  };
}

/** Färre överföringar: den som är skyldig mest betalar den som har mest till godo. */
export function settle(rows) {
  const eps = 0.5;
  const debt = rows.filter((r) => r.balance < -eps).map((r) => ({ o: r.owner, a: -r.balance }));
  const cred = rows.filter((r) => r.balance > eps).map((r) => ({ o: r.owner, a: r.balance }));
  debt.sort((a, b) => b.a - a.a);
  cred.sort((a, b) => b.a - a.a);
  const out = [];
  let i = 0, j = 0;
  while (i < debt.length && j < cred.length) {
    const amt = Math.min(debt[i].a, cred[j].a);
    if (amt > eps) out.push({ from: debt[i].o, to: cred[j].o, amount: amt });
    debt[i].a -= amt;
    cred[j].a -= amt;
    if (debt[i].a <= eps) i++;
    if (cred[j].a <= eps) j++;
  }
  return out;
}

/** Antal balar kvar att öppna per inköp. */
export function remainingBales(purchases, bales) {
  const opened = {};
  for (const b of bales) opened[b.purchase_id] = (opened[b.purchase_id] ?? 0) + 1;
  return purchases.map((p) => ({ purchase: p, left: Math.max(0, num(p.bale_count) - (opened[p.id] ?? 0)) }));
}

/**
 * Bygger rader att spara: en per dag × (häst, mål) × bal.
 * Används flera balar delas varje mängd lika på dem (resten hamnar på sista balen),
 * så att varje bal får samma andelar mellan hästarna.
 */
export function buildRows(days, entries, baleIds) {
  const rows = [];
  const n = baleIds.length;
  if (!n) return rows;
  for (const date of days) {
    for (const e of entries) {
      const part = Math.floor((e.kg / n) * 100) / 100;
      baleIds.forEach((bale_id, i) => {
        const kg = i === n - 1 ? Math.round((e.kg - part * (n - 1)) * 100) / 100 : part;
        if (kg > 0) rows.push({ date, horse_id: e.horse_id, meal: e.meal, kg, bale_id });
      });
    }
  }
  return rows;
}

/** Balar sorterade i den ordning de öppnades (datum, sedan klockslag). */
export function balesInOrder(bales) {
  return [...bales].sort((a, b) =>
    String(a.opened_date).localeCompare(String(b.opened_date)) || String(a.opened_at ?? "").localeCompare(String(b.opened_at ?? "")));
}

/** Den bal som var öppen ett visst datum: den senast öppnade med öppningsdatum <= datum. */
export function baleForDate(bales, date) {
  let found = null;
  for (const b of balesInOrder(bales)) {
    if (String(b.opened_date) <= date) found = b;
    else break;
  }
  return found;
}

/** Rader där varje dag kopplas till den bal som var öppen den dagen. Returnerar { rows, missing: [datum utan bal] }. */
export function buildRowsByDate(days, entries, bales) {
  const rows = [];
  const missing = [];
  for (const date of days) {
    const b = baleForDate(bales, date);
    if (!b) { if (entries.length) missing.push(date); continue; }
    for (const e of entries) rows.push({ date, horse_id: e.horse_id, meal: e.meal, kg: e.kg, bale_id: b.id });
  }
  return { rows, missing };
}

/** Utfodringar som ligger på en annan bal än den som var öppen det datumet. */
export function rebaleChanges(feedings, bales) {
  const out = [];
  for (const f of feedings) {
    const b = baleForDate(bales, f.date);
    if (b && b.id !== f.bale_id) out.push({ id: f.id, from: f.bale_id, to: b.id });
  }
  return out;
}

/** Kostnad i kr för varje utfodringsrad: radens andel av balens loggade kg × balens pris. */
export function feedingCosts({ feedings, bales, purchases }) {
  const load = kgPerBale(feedings);
  const pById = Object.fromEntries(purchases.map((p) => [p.id, p]));
  const priceByBale = Object.fromEntries(bales.map((b) => [b.id, balePrice(pById[b.purchase_id])]));
  const out = {};
  for (const f of feedings) {
    const total = load[f.bale_id];
    out[f.id] = total > 0 ? ((priceByBale[f.bale_id] ?? 0) * num(f.kg)) / total : 0;
  }
  return out;
}

/** Loggade kg per bal (valfritt med extra rader som ännu inte sparats). */
export function kgPerBale(feedings, extraRows = []) {
  const out = {};
  for (const f of [...feedings, ...extraRows]) out[f.bale_id] = (out[f.bale_id] ?? 0) + num(f.kg);
  return out;
}

/** Balar där loggade kg är mer än ca-vikten × tolerans. Balar utan känd vikt kontrolleras inte. */
export function overloadedBales({ bales, purchases, feedings, extraRows = [], baleIds = null, tolerance = 1.1 }) {
  const load = kgPerBale(feedings, extraRows);
  const pById = Object.fromEntries(purchases.map((p) => [p.id, p]));
  return bales
    .filter((b) => !baleIds || baleIds.includes(b.id))
    .map((b) => ({ bale: b, logged: load[b.id] ?? 0, weight: num(pById[b.purchase_id]?.weight_per_bale) }))
    .filter((x) => x.weight > 0 && x.logged > x.weight * tolerance);
}

/** Kg per häst de senaste `days` dagarna räknat bakåt från `today` (YYYY-MM-DD). */
export function recentConsumption(feedings, today, days = 7) {
  const from = dateRange(today, today)[0];
  const start = new Date(from + "T12:00:00Z");
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const startStr = start.toISOString().slice(0, 10);
  const out = {};
  for (const f of feedings) {
    if (f.date >= startStr && f.date <= today) out[f.horse_id] = (out[f.horse_id] ?? 0) + num(f.kg);
  }
  return out;
}
