// Bygger en Excel-fil (.xlsx) av all data i webbläsaren. Biblioteket laddas först när man trycker på knappen.
import { MEALS, mealLabel, balePrice, computeBalances, remainingBales, feedingCosts, kgPerBale, balesInOrder } from "./calc.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r0 = (n) => Math.round(Number(n) || 0);

export async function downloadExcel(state, today, stockMode = "none") {
  const XLSX = await import("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm");
  const { owners, horses, purchases, bales } = state;
  const feedings = state.feedings.filter((f) => !f.queued);
  const payments = state.payments || [];
  const ownerName = (id) => owners.find((o) => o.id === id)?.name ?? "";
  const horse = (id) => horses.find((h) => h.id === id);
  const purchase = (id) => purchases.find((p) => p.id === id);
  const baleNr = (b) => balesInOrder(bales.filter((x) => x.purchase_id === b.purchase_id)).findIndex((x) => x.id === b.id) + 1;
  const baleName = (id) => {
    const b = bales.find((x) => x.id === id);
    if (!b) return "";
    const p = purchase(b.purchase_id);
    return `${p?.note || "Inköp"} ${p?.date ?? ""} bal ${baleNr(b)}`;
  };

  const bal = computeBalances(state, { stockMode, today });
  const cost = feedingCosts(state);
  const load = kgPerBale(feedings);
  const left = Object.fromEntries(remainingBales(purchases, bales).map((x) => [x.purchase.id, x.left]));
  const sorted = [...feedings].sort((a, b) => a.date.localeCompare(b.date) || a.meal - b.meal || (horse(a.horse_id)?.name || "").localeCompare(horse(b.horse_id)?.name || ""));

  const sheets = [];

  const counted = stockMode !== "none" && Object.keys(bal.stockShares).length > 0;
  sheets.push(["Saldo", [
    ["Ägare", "Köpt hö (kr)", "Ätit av öppnade balar (kr)", "Andel av lager (kr)", "Kostnad totalt (kr)", "Swishat (kr)", "Fått (kr)", "Saldo (kr)"],
    ...bal.owners.map((x) => [x.owner.name, r0(x.paid), r0(x.cost), r0(x.stockCost), r0(x.cost + x.stockCost), r0(x.sent), r0(x.received), r0(x.balance)]),
    [],
    [counted
      ? `Saldo: + = har till godo, − = är skyldig. Alla inköpta balar räknas; höet i lager delas efter vad hästarna ätit de senaste ${bal.shareDays} dagarna. Registrerade betalningar är inräknade.`
      : "Saldo: + = har till godo, − = är skyldig. Bara balar som det har utfodrats från räknas."],
    ["Hö i lager totalt (kr)", r0(bal.stockValue)],
    [],
    ["Att swisha", "", "", ""],
    ["Från", "Till", "Belopp (kr)", "Swish-nummer"],
    ...bal.transfers.map((t) => [t.from.name, t.to.name, r0(t.amount), t.to.phone || ""]),
    [],
    ["Kostnad per häst", "", "", ""],
    ["Häst", "Ägare", "Ätit (kr)", "Andel av lager (kr)", "Totalt (kr)"],
    ...horses.map((h) => {
      const e = bal.costByHorse[h.id] || 0, st = bal.stockByHorse[h.id] || 0;
      return [h.name, ownerName(h.owner_id), r0(e), r0(st), r0(e + st)];
    }),
  ], [22, 13, 24, 18, 18, 12, 10, 12]]);

  sheets.push(["Betalningar", [
    ["Datum", "Från", "Till", "Belopp (kr)", "Anteckning"],
    ...[...payments].sort((a, b) => a.date.localeCompare(b.date)).map((p) => [p.date, ownerName(p.from_owner), ownerName(p.to_owner), r2(p.amount), p.note || ""]),
  ], [11, 18, 18, 12, 24]]);

  // Kostnad per häst och månad
  const monthly = {};
  for (const f of feedings) {
    const k = `${f.date.slice(0, 7)}|${f.horse_id}`;
    const m = (monthly[k] ??= { kg: 0, kr: 0 });
    m.kg += Number(f.kg);
    m.kr += cost[f.id] || 0;
  }
  sheets.push(["Per häst och månad", [
    ["Månad", "Häst", "Ägare", "Kg", "Kostnad (kr)"],
    ...Object.entries(monthly).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => {
      const [month, hid] = k.split("|");
      const h = horse(hid);
      return [month, h?.name ?? "", ownerName(h?.owner_id), r2(v.kg), r0(v.kr)];
    }),
  ], [10, 18, 18, 10, 14]]);

  // Per dag: en rad per dag och häst, en kolumn per måltid
  const perDay = {};
  for (const f of sorted) {
    const k = `${f.date}|${f.horse_id}`;
    const d = (perDay[k] ??= { date: f.date, hid: f.horse_id, m: {}, kr: 0 });
    d.m[f.meal] = (d.m[f.meal] ?? 0) + Number(f.kg);
    d.kr += cost[f.id] || 0;
  }
  sheets.push(["Per dag", [
    ["Datum", "Häst", "Ägare", ...MEALS.map((m) => `${m.label} (kg)`), "Totalt (kg)", "Kostnad (kr)"],
    ...Object.values(perDay).map((d) => {
      const h = horse(d.hid);
      const kgs = MEALS.map((m) => r2(d.m[m.value] ?? 0));
      return [d.date, h?.name ?? "", ownerName(h?.owner_id), ...kgs, r2(kgs.reduce((s, x) => s + x, 0)), r2(d.kr)];
    }),
  ], [11, 16, 16, 11, 11, 11, 11, 11, 12]]);

  sheets.push(["Utfodringar", [
    ["Datum", "Måltid", "Häst", "Ägare", "Kg", "Bal", "Kostnad (kr)"],
    ...sorted.map((f) => {
      const h = horse(f.horse_id);
      return [f.date, mealLabel(f.meal), h?.name ?? "", ownerName(h?.owner_id), r2(f.kg), baleName(f.bale_id), r2(cost[f.id])];
    }),
  ], [11, 9, 16, 16, 8, 26, 12]]);

  sheets.push(["Inköp", [
    ["Datum", "Betalare", "Anteckning", "Antal balar", "Totalpris (kr)", "Pris per bal (kr)", "Ca vikt per bal (kg)", "Oöppnade balar"],
    ...[...purchases].sort((a, b) => a.date.localeCompare(b.date)).map((p) =>
      [p.date, ownerName(p.payer_id), p.note || "", p.bale_count, r2(p.total_price), r2(balePrice(p)), p.weight_per_bale ? r2(p.weight_per_bale) : "", left[p.id] ?? 0]),
  ], [11, 16, 20, 11, 13, 14, 18, 14]]);

  sheets.push(["Balar", [
    ["Bal", "Öppnad", "Status", "Loggat (kg)", "Ca vikt (kg)", "Pris (kr)"],
    ...balesInOrder(bales).map((b) => {
      const p = purchase(b.purchase_id);
      return [baleName(b.id), b.opened_date, b.status === "open" ? "Öppen" : "Slut", r2(load[b.id] ?? 0), p?.weight_per_bale ? r2(p.weight_per_bale) : "", r2(balePrice(p))];
    }),
  ], [28, 11, 8, 12, 12, 10]]);

  sheets.push(["Hästar", [
    ["Häst", "Ägare", "Aktiv"],
    ...horses.map((h) => [h.name, ownerName(h.owner_id), h.active === false ? "Nej" : "Ja"]),
  ], [18, 18, 8]]);

  const wb = XLSX.utils.book_new();
  for (const [name, rows, widths] of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = widths.map((w) => ({ wch: w }));
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  XLSX.writeFile(wb, `Höboken ${today}.xlsx`);
}
