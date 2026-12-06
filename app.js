import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_KEY } from "./config.js";
import {
  MEALS, mealLabel, parseKg, dateRange, balePrice,
  computeBalances, remainingBales, recentConsumption,
} from "./calc.js";

const db = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } });
const app = document.getElementById("app");

// ---------- hjälpare ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nf = new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 1 });
const kr = (n) => new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 0 }).format(Math.round(n)) + " kr";
const kgTxt = (n) => nf.format(n) + " kg";
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const dateSv = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("sv-SE", { weekday: "short", day: "numeric", month: "long" });
const dateShort = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("sv-SE", { day: "numeric", month: "short" });
const $ = (sel, root = app) => root.querySelector(sel);
const $$ = (sel, root = app) => [...root.querySelectorAll(sel)];

function toast(text) {
  const t = document.getElementById("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 2600);
}

function friendlyError(e) {
  const m = e?.message || String(e);
  if (/foreign key|violates/i.test(m)) return "Går inte att ta bort – det finns utfodringar eller balar som hänger ihop med den.";
  if (/fetch|network/i.test(m)) return "Ingen kontakt med servern. Kolla nätet och försök igen.";
  return m;
}

// Två-klicks-bekräftelse på knappar (inga popup-dialoger)
function confirmClick(btn, label = "Säker?") {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = "1";
  const old = btn.textContent;
  btn.textContent = label;
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = old; }, 3000);
  return false;
}

// ---------- data ----------
const state = { owners: [], horses: [], purchases: [], bales: [], feedings: [], loaded: false };

async function fetchAll(table, order) {
  const out = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await db.from(table).select("*").order(order, { ascending: true }).order("id").range(from, from + size - 1);
    if (error) throw error;
    out.push(...data);
    if (data.length < size) break;
  }
  return out;
}

async function load() {
  const [owners, horses, purchases, bales, feedings] = await Promise.all([
    fetchAll("owners", "name"),
    fetchAll("horses", "name"),
    fetchAll("purchases", "date"),
    fetchAll("bales", "opened_at"),
    fetchAll("feedings", "date"),
  ]);
  Object.assign(state, { owners, horses, purchases, bales, feedings, loaded: true });
}

async function run(fn, okText) {
  try {
    await fn();
    await load();
    if (okText) toast(okText);
    render();
  } catch (e) {
    console.error(e);
    toast(friendlyError(e));
  }
}

const ownerName = (id) => state.owners.find((o) => o.id === id)?.name ?? "–";
const horseById = (id) => state.horses.find((h) => h.id === id);
const purchaseById = (id) => state.purchases.find((p) => p.id === id);
const openBale = () => state.bales.find((b) => b.status === "open");
const activeHorses = () => state.horses.filter((h) => h.active !== false);
const baleName = (b) => {
  if (!b) return "Ingen bal";
  const p = purchaseById(b.purchase_id);
  const nr = state.bales.filter((x) => x.purchase_id === b.purchase_id).sort((x, y) => x.opened_at.localeCompare(y.opened_at)).findIndex((x) => x.id === b.id) + 1;
  return `${p?.note || "Inköp"} ${p ? dateShort(p.date) : ""} · bal ${nr}`;
};
const kgOnBale = (id) => state.feedings.filter((f) => f.bale_id === id).reduce((s, f) => s + Number(f.kg), 0);

// ---------- sidor ----------
function header(title, sub = "") {
  return `<header class="top"><div><small>Höboken</small><h1>${esc(title)}</h1>${sub ? `<div class="muted">${sub}</div>` : ""}</div></header>`;
}

function needSetup() {
  if (state.owners.length && state.horses.length) return "";
  return `<div class="card"><h2>Kom igång</h2><p class="muted">Lägg först in ägare och hästar.</p><a href="#installningar"><button class="full">Gå till Hästar</button></a></div>`;
}

// ===== Utfodra =====
const form = { from: null, to: null, feeder: localStorage.getItem("hb_feeder") || "", bale: "", amounts: {}, warn: null };

function renderUtfodra() {
  form.from ??= today();
  form.to ??= today();
  const ob = openBale();
  const left = remainingBales(state.purchases, state.bales).filter((x) => x.left > 0);
  const stock = left.reduce((s, x) => s + x.left, 0);
  const recent = recentConsumption(state.feedings, today(), 7);
  const maxRecent = Math.max(1, ...Object.values(recent));
  const horses = activeHorses();
  if (!form.bale || !state.bales.some((b) => b.id === form.bale)) form.bale = ob?.id || "";
  if (form.feeder && !state.owners.some((o) => o.id === form.feeder)) form.feeder = "";

  const days = dateRange(form.from, form.to);
  const perDay = horses.reduce((s, h) => s + MEALS.reduce((t, m) => t + parseKg(form.amounts[h.id]?.[m.value]), 0), 0);

  app.innerHTML = `
    ${header("Utfodra", new Date().toLocaleDateString("sv-SE", { weekday: "long", day: "numeric", month: "long" }))}
    ${needSetup()}
    <div class="card dark">
      <span class="label" style="color:#cfdcd5">Öppen bal</span>
      ${ob ? `<b>${esc(baleName(ob))}</b><div class="muted">${kgTxt(kgOnBale(ob.id))} loggat · ${kr(balePrice(purchaseById(ob.purchase_id)))}/bal</div>`
           : `<b>Ingen bal öppen</b><div class="muted">Öppna en bal när ni börjar på en ny.</div>`}
      <div style="margin-top:10px">
        ${left.length ? `<div class="row"><select id="newBalePurchase">${left.map((x) =>
            `<option value="${x.purchase.id}">${esc(x.purchase.note || "Inköp")} ${dateShort(x.purchase.date)} · ${x.left} kvar · ${kr(balePrice(x.purchase))}/bal</option>`).join("")}</select>
            <button class="light" id="openBale" style="flex:0 0 auto">+ Ny bal öppnad</button></div>`
          : `<div class="muted">Inga oöppnade balar. Lägg in ett inköp under Inköp.</div>`}
      </div>
    </div>

    <div class="card">
      <div class="row" style="justify-content:space-between"><span>Oöppnade balar kvar</span><b style="flex:0 0 auto;font-size:20px">${stock}</b></div>
    </div>

    ${horses.length ? `<div class="card">
      <span class="label">Förbrukning senaste 7 dagarna</span>
      ${horses.map((h) => `<div style="margin:8px 0"><div class="row"><span>${esc(h.name)} <span class="muted">${esc(ownerName(h.owner_id))}</span></span><span style="flex:0 0 auto">${kgTxt(recent[h.id] || 0)}</span></div><div class="bar"><i style="width:${((recent[h.id] || 0) / maxRecent) * 100}%"></i></div></div>`).join("")}
    </div>` : ""}

    <div class="card">
      <h2>Logga utfodring</h2>
      <div class="grid2">
        <label><span class="label">Från datum</span><input type="date" id="fFrom" value="${form.from}"></label>
        <label><span class="label">Till datum</span><input type="date" id="fTo" value="${form.to}" min="${form.from}"></label>
      </div>
      <div class="grid2" style="margin-top:10px">
        <label><span class="label">Utfodrar</span><select id="fFeeder"><option value="">Välj…</option>${state.owners.map((o) => `<option value="${o.id}" ${o.id === form.feeder ? "selected" : ""}>${esc(o.name)}</option>`).join("")}</select></label>
        <label><span class="label">Bal</span><select id="fBale"><option value="">Välj bal…</option>${[...state.bales].reverse().map((b) => `<option value="${b.id}" ${b.id === form.bale ? "selected" : ""}>${esc(baleName(b))}${b.status === "open" ? " (öppen)" : ""}</option>`).join("")}</select></label>
      </div>

      <div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center">
        <span class="label" style="margin:0">Kg per mål</span>
        <button class="ghost small" id="fillLast">Fyll i som förra gången</button>
      </div>
      ${horses.length ? horses.map((h) => `
        <div class="horse">
          <div class="horse-head"><b>${esc(h.name)}</b><span class="muted">${esc(ownerName(h.owner_id))}</span></div>
          <div class="meals">${MEALS.map((m) => `<label><span>${m.label}</span><input inputmode="decimal" placeholder="0" data-h="${h.id}" data-m="${m.value}" value="${esc(form.amounts[h.id]?.[m.value] ?? "")}"></label>`).join("")}</div>
        </div>`).join("") : `<p class="muted">Inga aktiva hästar.</p>`}

      <p class="muted" id="sumLine" style="margin:12px 0 8px">${sumText(days.length, perDay)}</p>
      ${form.warn ? `<div class="msg ${form.warn.type}">${form.warn.text}</div>` : ""}
      <button class="full" id="save" style="margin-top:10px">${form.warn?.confirm ? "Spara ändå" : "Spara"}</button>
    </div>`;

  $("#openBale")?.addEventListener("click", () => {
    const pid = $("#newBalePurchase").value;
    run(async () => {
      const ob2 = openBale();
      if (ob2) {
        const { error } = await db.from("bales").update({ status: "finished", finished_at: new Date().toISOString() }).eq("id", ob2.id);
        if (error) throw error;
      }
      const { data, error } = await db.from("bales").insert({ purchase_id: pid, status: "open" }).select().single();
      if (error) throw error;
      form.bale = data.id;
    }, "Ny bal öppnad");
  });

  $("#fFrom").addEventListener("change", (e) => {
    form.from = e.target.value || today();
    if (!form.to || form.to < form.from) form.to = form.from;
    form.warn = null;
    render();
  });
  $("#fTo").addEventListener("change", (e) => { form.to = e.target.value || form.from; form.warn = null; render(); });
  $("#fFeeder").addEventListener("change", (e) => { form.feeder = e.target.value; localStorage.setItem("hb_feeder", form.feeder); });
  $("#fBale").addEventListener("change", (e) => { form.bale = e.target.value; });
  $$(".meals input").forEach((inp) => inp.addEventListener("input", () => {
    (form.amounts[inp.dataset.h] ??= {})[inp.dataset.m] = inp.value;
    if (form.warn) { form.warn = null; $(".msg")?.remove(); $("#save").textContent = "Spara"; }
    const per = activeHorses().reduce((s, h) => s + MEALS.reduce((t, m) => t + parseKg(form.amounts[h.id]?.[m.value]), 0), 0);
    $("#sumLine").textContent = sumText(dateRange(form.from, form.to).length, per);
  }));
  $("#fillLast").addEventListener("click", () => {
    const last = [...state.feedings].sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!last) return toast("Inget loggat ännu");
    form.amounts = {};
    for (const f of state.feedings.filter((x) => x.date === last.date)) {
      (form.amounts[f.horse_id] ??= {})[f.meal] = String(f.kg).replace(".", ",");
    }
    toast(`Ifyllt från ${dateSv(last.date)}`);
    render();
  });
  $("#save").addEventListener("click", saveFeedings);
}

function sumText(nDays, perDay) {
  if (!nDays) return "Välj datum.";
  const d = nDays === 1 ? "1 dag" : `${nDays} dagar`;
  return `${d} × ${kgTxt(perDay)} = ${kgTxt(nDays * perDay)} totalt`;
}

async function saveFeedings() {
  const days = dateRange(form.from, form.to);
  const entries = [];
  for (const h of activeHorses()) {
    for (const m of MEALS) {
      const kg = parseKg(form.amounts[h.id]?.[m.value]);
      if (kg > 0) entries.push({ horse_id: h.id, meal: m.value, kg });
    }
  }
  const setWarn = (type, text, confirm = false) => { form.warn = { type, text, confirm }; render(); };
  if (!days.length) return setWarn("err", "Till-datum måste vara samma som eller efter från-datum.");
  if (!form.feeder) return setWarn("err", "Välj vem som utfodrar.");
  if (!form.bale) return setWarn("err", "Välj bal (öppna en bal först om ingen finns).");
  if (!entries.length) return setWarn("err", "Skriv in kg i minst en ruta.");

  if (!form.warn?.confirm) {
    const daySet = new Set(days);
    const keys = new Set(entries.map((e) => `${e.horse_id}|${e.meal}`));
    const dup = state.feedings.filter((f) => daySet.has(f.date) && keys.has(`${f.horse_id}|${f.meal}`));
    if (dup.length) {
      const dupDays = [...new Set(dup.map((f) => f.date))].sort();
      const list = dupDays.slice(0, 4).map(dateShort).join(", ") + (dupDays.length > 4 ? " m.fl." : "");
      return setWarn("warn", `Det finns redan ${dup.length} loggade mål för samma häst och mål (${list}). Spara ändå lägger till dem en gång till.`, true);
    }
  }

  const rows = days.flatMap((date) => entries.map((e) => ({ ...e, date, bale_id: form.bale, feeder_id: form.feeder })));
  const btn = $("#save");
  btn.disabled = true;
  btn.textContent = "Sparar…";
  await run(async () => {
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from("feedings").insert(rows.slice(i, i + 500));
      if (error) throw error;
    }
    form.amounts = {};
    form.warn = null;
  }, `Sparat: ${rows.length} rader för ${days.length === 1 ? "1 dag" : days.length + " dagar"}`);
}

// ===== Inköp =====
function renderInkop() {
  const left = Object.fromEntries(remainingBales(state.purchases, state.bales).map((x) => [x.purchase.id, x.left]));
  app.innerHTML = `
    ${header("Inköp")}
    ${needSetup()}
    <div class="card">
      <h2>Nytt inköp</h2>
      <div class="grid2">
        <label><span class="label">Datum</span><input type="date" id="pDate" value="${today()}"></label>
        <label><span class="label">Betalare</span><select id="pPayer"><option value="">Välj…</option>${state.owners.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("")}</select></label>
        <label><span class="label">Antal balar</span><input id="pCount" inputmode="numeric" placeholder="t.ex. 10"></label>
        <label><span class="label">Totalpris (kr)</span><input id="pPrice" inputmode="decimal" placeholder="t.ex. 4500"></label>
        <label><span class="label">Vikt per bal (kg, valfritt)</span><input id="pWeight" inputmode="decimal" placeholder="vet ej"></label>
        <label><span class="label">Anteckning</span><input id="pNote" placeholder="t.ex. Hösilage"></label>
      </div>
      <button class="full" id="pSave" style="margin-top:12px">Spara inköp</button>
    </div>
    <div class="card">
      <h2>Alla inköp</h2>
      ${state.purchases.length ? [...state.purchases].reverse().map((p) => `
        <div class="list-item">
          <div class="grow"><b>${esc(p.note || "Inköp")}</b> · ${dateShort(p.date)}
            <div class="muted">${esc(ownerName(p.payer_id))} betalade ${kr(p.total_price)} · ${p.bale_count} balar à ${kr(balePrice(p))}${p.weight_per_bale ? ` · ${nf.format(p.weight_per_bale)} kg/bal` : ""} · ${left[p.id]} oöppnade</div></div>
          <button class="danger small" data-del="${p.id}">Ta bort</button>
        </div>`).join("") : `<p class="muted">Inga inköp än.</p>`}
    </div>`;

  $("#pSave").addEventListener("click", () => {
    const row = {
      date: $("#pDate").value || today(),
      payer_id: $("#pPayer").value,
      bale_count: Math.round(parseKg($("#pCount").value)),
      total_price: parseKg($("#pPrice").value),
      weight_per_bale: parseKg($("#pWeight").value) || null,
      note: $("#pNote").value.trim() || null,
    };
    if (!row.payer_id) return toast("Välj betalare");
    if (!row.bale_count) return toast("Fyll i antal balar");
    if (!row.total_price) return toast("Fyll i totalpris");
    run(async () => { const { error } = await db.from("purchases").insert(row); if (error) throw error; }, "Inköpet är sparat");
  });
  $$("[data-del]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { const { error } = await db.from("purchases").delete().eq("id", b.dataset.del); if (error) throw error; }, "Inköpet är borttaget");
  }));
}

// ===== Saldo =====
function renderSaldo() {
  const r = computeBalances(state);
  const horseCosts = state.horses.map((h) => ({ h, c: r.costByHorse[h.id] || 0 })).filter((x) => x.c > 0);
  const stockTotal = r.owners.reduce((s, x) => s + x.inStock, 0);
  app.innerHTML = `
    ${header("Saldo", "Kostnaden fördelas efter vad hästarna ätit av varje bal")}
    <div class="card">
      <table>
        <tr><th>Ägare</th><th class="num">Betalat</th><th class="num">Ätit</th><th class="num">Saldo</th></tr>
        ${r.owners.map((x) => `<tr><td>${esc(x.owner.name)}</td><td class="num">${kr(x.paid)}</td><td class="num">${kr(x.cost)}</td>
          <td class="num ${x.balance > 0.5 ? "pos" : x.balance < -0.5 ? "neg" : ""}">${x.balance > 0.5 ? "+" : ""}${kr(x.balance)}</td></tr>`).join("")}
      </table>
      <p class="muted" style="margin:10px 0 0">+ = har till godo, − = är skyldig. Bara balar som det har utfodrats från räknas.</p>
    </div>
    <div class="card">
      <h2>Att swisha</h2>
      ${r.transfers.length ? r.transfers.map((t) => `<div class="list-item"><div class="grow"><b>${esc(t.from.name)}</b> → <b>${esc(t.to.name)}</b>${t.to.phone ? `<div class="muted">Swish: ${esc(t.to.phone)}</div>` : ""}</div><b>${kr(t.amount)}</b></div>`).join("")
        : `<p class="muted">Allt är jämnt just nu.</p>`}
    </div>
    ${horseCosts.length ? `<div class="card"><h2>Kostnad per häst</h2><table>${horseCosts.map((x) => `<tr><td>${esc(x.h.name)} <span class="muted">${esc(ownerName(x.h.owner_id))}</span></td><td class="num">${kr(x.c)}</td></tr>`).join("")}</table></div>` : ""}
    ${stockTotal > 0 ? `<div class="card"><h2>Hö i lager (ej fördelat än)</h2><table>${r.owners.filter((x) => x.inStock > 0).map((x) => `<tr><td>${esc(x.owner.name)} har betalat</td><td class="num">${kr(x.inStock)}</td></tr>`).join("")}</table>
      <p class="muted" style="margin:10px 0 0">Räknas in i saldot när balarna börjar användas.</p></div>` : ""}`;
}

// ===== Historik =====
let histDays = 14;
function renderHistorik() {
  const byDate = {};
  for (const f of state.feedings) (byDate[f.date] ??= []).push(f);
  const dates = Object.keys(byDate).sort().reverse();
  const shown = dates.slice(0, histDays);
  const baleOpts = (sel) => state.bales.map((b) => `<option value="${b.id}" ${b.id === sel ? "selected" : ""}>${esc(baleName(b))}</option>`).join("");
  app.innerHTML = `
    ${header("Historik", "Ändra kg, byt bal eller ta bort")}
    <div class="card">
      ${shown.length ? shown.map((d) => `
        <div class="day-head">${dateSv(d)} <span class="muted">· ${kgTxt(byDate[d].reduce((s, f) => s + Number(f.kg), 0))}</span></div>
        ${byDate[d].sort((a, b) => a.meal - b.meal || (horseById(a.horse_id)?.name || "").localeCompare(horseById(b.horse_id)?.name || "")).map((f) => `
          <div class="hist-row">
            <div><b>${mealLabel(f.meal)}</b> · ${esc(horseById(f.horse_id)?.name || "?")}<div class="muted">${esc(ownerName(f.feeder_id))} utfodrade</div></div>
            <input inputmode="decimal" value="${String(f.kg).replace(".", ",")}" data-kg="${f.id}" aria-label="kg">
            <button class="danger small" data-delf="${f.id}">Ta bort</button>
            <select data-bale="${f.id}">${baleOpts(f.bale_id)}</select>
          </div>`).join("")}`).join("")
        : `<p class="muted">Inga utfodringar loggade än.</p>`}
      ${dates.length > histDays ? `<button class="ghost full" id="more" style="margin-top:12px">Visa fler dagar</button>` : ""}
    </div>
    <div class="card">
      <h2>Balar</h2>
      ${state.bales.length ? [...state.bales].reverse().map((b) => `<div class="list-item"><div class="grow">${esc(baleName(b))}<div class="muted">${b.status === "open" ? "Öppen" : "Slut"} · ${kgTxt(kgOnBale(b.id))} loggat</div></div>
        ${kgOnBale(b.id) === 0 ? `<button class="danger small" data-delb="${b.id}">Ta bort</button>` : ""}</div>`).join("") : `<p class="muted">Inga balar öppnade än.</p>`}
    </div>`;

  $("#more")?.addEventListener("click", () => { histDays += 14; render(); });
  $$("[data-kg]").forEach((inp) => inp.addEventListener("change", () => {
    const kg = parseKg(inp.value);
    if (!kg) { toast("Ange kg större än 0 (eller ta bort raden)"); return render(); }
    run(async () => { const { error } = await db.from("feedings").update({ kg }).eq("id", inp.dataset.kg); if (error) throw error; }, "Ändrat");
  }));
  $$("[data-bale]").forEach((s) => s.addEventListener("change", () =>
    run(async () => { const { error } = await db.from("feedings").update({ bale_id: s.value }).eq("id", s.dataset.bale); if (error) throw error; }, "Bal ändrad")));
  $$("[data-delf]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { const { error } = await db.from("feedings").delete().eq("id", b.dataset.delf); if (error) throw error; }, "Borttaget");
  }));
  $$("[data-delb]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { const { error } = await db.from("bales").delete().eq("id", b.dataset.delb); if (error) throw error; }, "Balen är borttagen");
  }));
}

// ===== Hästar & ägare =====
function renderInstallningar() {
  app.innerHTML = `
    ${header("Hästar och ägare")}
    <div class="card">
      <h2>Ägare</h2>
      ${state.owners.map((o) => `<div class="list-item"><div class="grow"><b>${esc(o.name)}</b>${o.phone ? `<div class="muted">Swish ${esc(o.phone)}</div>` : ""}
        <div class="muted">${state.horses.filter((h) => h.owner_id === o.id).map((h) => esc(h.name)).join(", ") || "Inga hästar"}</div></div>
        <button class="danger small" data-delo="${o.id}">Ta bort</button></div>`).join("") || `<p class="muted">Inga ägare än.</p>`}
      <div class="grid2" style="margin-top:10px">
        <input id="oName" placeholder="Namn">
        <input id="oPhone" inputmode="tel" placeholder="Swish-nummer (valfritt)">
      </div>
      <button class="full" id="oAdd" style="margin-top:10px">Lägg till ägare</button>
    </div>
    <div class="card">
      <h2>Hästar</h2>
      ${state.horses.map((h) => `<div class="list-item"><div class="grow"><b>${esc(h.name)}</b><div class="muted">${esc(ownerName(h.owner_id))}${h.active === false ? " · vilar (visas inte i utfodring)" : ""}</div></div>
        <button class="ghost small" data-toggle="${h.id}">${h.active === false ? "Aktivera" : "Vila"}</button>
        <button class="danger small" data-delh="${h.id}">Ta bort</button></div>`).join("") || `<p class="muted">Inga hästar än.</p>`}
      <div class="grid2" style="margin-top:10px">
        <input id="hName" placeholder="Hästens namn">
        <select id="hOwner"><option value="">Ägare…</option>${state.owners.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("")}</select>
      </div>
      <button class="full" id="hAdd" style="margin-top:10px">Lägg till häst</button>
    </div>
    <p class="muted" style="text-align:center">Alla med länken kan se och ändra. Dela den bara med stallet.</p>`;

  $("#oAdd").addEventListener("click", () => {
    const name = $("#oName").value.trim();
    if (!name) return toast("Skriv ett namn");
    run(async () => { const { error } = await db.from("owners").insert({ name, phone: $("#oPhone").value.trim() || null }); if (error) throw error; }, "Ägare tillagd");
  });
  $("#hAdd").addEventListener("click", () => {
    const name = $("#hName").value.trim();
    const owner_id = $("#hOwner").value;
    if (!name) return toast("Skriv hästens namn");
    if (!owner_id) return toast("Välj ägare");
    run(async () => { const { error } = await db.from("horses").insert({ name, owner_id }); if (error) throw error; }, "Häst tillagd");
  });
  $$("[data-toggle]").forEach((b) => b.addEventListener("click", () => {
    const h = horseById(b.dataset.toggle);
    run(async () => { const { error } = await db.from("horses").update({ active: h.active === false }).eq("id", h.id); if (error) throw error; });
  }));
  $$("[data-delh]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { const { error } = await db.from("horses").delete().eq("id", b.dataset.delh); if (error) throw error; }, "Hästen är borttagen");
  }));
  $$("[data-delo]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { const { error } = await db.from("owners").delete().eq("id", b.dataset.delo); if (error) throw error; }, "Ägaren är borttagen");
  }));
}

// ---------- router ----------
const pages = { utfodra: renderUtfodra, inkop: renderInkop, saldo: renderSaldo, historik: renderHistorik, installningar: renderInstallningar };
function current() {
  const t = location.hash.slice(1);
  return pages[t] ? t : "utfodra";
}
function render() {
  if (!state.loaded) return;
  const tab = current();
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
  pages[tab]();
}
window.addEventListener("hashchange", () => { window.scrollTo(0, 0); render(); });

// Hämta om när man kommer tillbaka till appen (någon annan kan ha loggat)
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !state.loaded) return;
  if (document.activeElement && /INPUT|SELECT/.test(document.activeElement.tagName)) return;
  try { await load(); render(); } catch {}
});

load().then(render).catch((e) => {
  console.error(e);
  app.innerHTML = `<div class="center"><p>Kunde inte ladda datan.</p><p class="muted">${esc(friendlyError(e))}</p><button onclick="location.reload()">Försök igen</button></div>`;
});
