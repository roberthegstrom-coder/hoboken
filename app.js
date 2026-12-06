import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_KEY } from "./config.js";
import { downloadExcel } from "./excel.js";
import {
  MEALS, mealLabel, parseKg, dateRange, balePrice, buildRows, kgPerBale, overloadedBales,
  balesInOrder, baleForDate, buildRowsByDate, rebaleChanges,
  computeBalances, remainingBales, recentConsumption,
} from "./calc.js";

// Stallkoden skickas med varje anrop; databasen släpper bara igenom rätt kod.
const CODE_KEY = "hb_stall_code";
const savedCode = () => { try { return localStorage.getItem(CODE_KEY) || ""; } catch { return ""; } };
const makeClient = (code) => createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false },
  global: { headers: { "x-stall-code": code } },
});
let db = makeClient(savedCode());
const app = document.getElementById("app");

// ---------- hjälpare ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nf = new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 1 });
const kr = (n) => new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 0 }).format(Math.round(n)) + " kr";
const kgTxt = (n) => nf.format(n) + " kg";
const kgInput = (n) => (n ? String(Math.round(n * 100) / 100).replace(".", ",") : "");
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

const must = ({ error, data }) => { if (error) throw error; return data; };
const isNetErr = (e) => /fetch|network|load failed|timed? ?out/i.test(e?.message || String(e));

// ---------- data ----------
const state = { owners: [], horses: [], purchases: [], bales: [], feedings: [], payments: [], loaded: false, offlineSince: null };

// Utan nät: senast hämtade data sparas i telefonen, och nya utfodringar köas tills nätet är tillbaka.
const CACHE_KEY = "hb_cache";
const QUEUE_KEY = "hb_queue";
const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const queue = () => readJSON(QUEUE_KEY, []);
const queuedRows = () => queue().flatMap((q, qi) => q.rows.map((r, i) => ({ ...r, id: `queued-${q.at}-${i}`, queued: true })));

async function fetchAll(table, order) {
  const out = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const data = must(await db.from(table).select("*").order(order, { ascending: true }).order("id").range(from, from + size - 1));
    out.push(...data);
    if (data.length < size) break;
  }
  return out;
}

async function load() {
  try {
    const [owners, horses, purchases, bales, feedings, payments] = await Promise.all([
      fetchAll("owners", "name"),
      fetchAll("horses", "name"),
      fetchAll("purchases", "date"),
      fetchAll("bales", "opened_date"),
      fetchAll("feedings", "date"),
      fetchAll("payments", "date"),
    ]);
    Object.assign(state, { owners, horses, purchases, bales, feedings: [...feedings, ...queuedRows()], payments, loaded: true, offlineSince: null });
    writeJSON(CACHE_KEY, { at: new Date().toISOString(), owners, horses, purchases, bales, feedings, payments });
  } catch (e) {
    const c = readJSON(CACHE_KEY, null);
    if (!isNetErr(e) || !c) throw e;
    Object.assign(state, {
      owners: c.owners, horses: c.horses, purchases: c.purchases, bales: c.bales, payments: c.payments || [],
      feedings: [...c.feedings, ...queuedRows()], loaded: true, offlineSince: c.at,
    });
  }
}

// Skicka köade utfodringar när nätet finns
let flushing = false;
async function flushQueue() {
  if (flushing || !queue().length) return;
  flushing = true;
  let sent = 0;
  try {
    for (const item of queue()) {
      for (let i = 0; i < item.rows.length; i += 500) must(await db.from("feedings").insert(item.rows.slice(i, i + 500)));
      writeJSON(QUEUE_KEY, queue().filter((q) => q.at !== item.at));
      sent++;
    }
  } catch (e) {
    if (!isNetErr(e)) { console.error(e); toast("Kunde inte skicka sparade utfodringar: " + friendlyError(e)); }
  } finally {
    flushing = false;
  }
  if (sent) { await load().catch(() => {}); render(); toast("Utfodringar som sparats utan nät är nu skickade"); }
}
window.addEventListener("online", () => flushQueue().then(() => load().then(render).catch(() => {})));

const offlineBar = () => {
  const n = queue().length;
  if (!state.offlineSince && !n) return "";
  const when = state.offlineSince ? new Date(state.offlineSince).toLocaleString("sv-SE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  return `<div class="msg warn" style="margin:0 0 12px">${state.offlineSince ? `Ingen kontakt – visar data från ${when}. ` : ""}${n ? `${n} utfodring${n === 1 ? "" : "ar"} sparade i telefonen skickas när nätet är tillbaka.` : ""}</div>`;
};

async function run(fn, okText) {
  try {
    await fn();
    await load();
    if (okText) toast(okText);
    render();
    return true;
  } catch (e) {
    console.error(e);
    toast(friendlyError(e));
    try { await load(); render(); } catch {}
    return false;
  }
}

const ownerName = (id) => state.owners.find((o) => o.id === id)?.name ?? "–";
const horseById = (id) => state.horses.find((h) => h.id === id);
const purchaseById = (id) => state.purchases.find((p) => p.id === id);
const openBale = () => state.bales.find((b) => b.status === "open");
const activeHorses = () => state.horses.filter((h) => h.active !== false);
const baleById = (id) => state.bales.find((b) => b.id === id);
const baleWeight = (b) => Number(purchaseById(b?.purchase_id)?.weight_per_bale) || 0;
const baleName = (b) => {
  if (!b) return "Okänd bal";
  const p = purchaseById(b.purchase_id);
  const nr = balesInOrder(state.bales.filter((x) => x.purchase_id === b.purchase_id)).findIndex((x) => x.id === b.id) + 1;
  return `${p?.note || "Inköp"} ${p ? dateShort(p.date) : ""} · bal ${nr}`;
};
const loadTxt = (b, load) => {
  const w = baleWeight(b);
  return w ? `${kgTxt(load)} av ca ${kgTxt(w)}` : `${kgTxt(load)} loggat`;
};

// ---------- sidor ----------
function header(title, sub = "") {
  return `<header class="top"><div><small>Höboken</small><h1>${esc(title)}</h1>${sub ? `<div class="muted">${sub}</div>` : ""}</div></header>${offlineBar()}`;
}

function needSetup() {
  if (state.owners.length && state.horses.length) return "";
  return `<div class="card"><h2>Kom igång</h2><p class="muted">Lägg först in ägare och hästar.</p><a href="#installningar"><button class="full">Gå till Hästar</button></a></div>`;
}

// ===== Utfodra =====
// editDate: när satt ersätter Spara allt som är loggat den dagen (rätta fel).
// baleMode "auto": varje dag kopplas till balen som var öppen då (enligt öppningsdatum).
// baleMode "manual": de ibockade balarna används och mängden delas lika på dem.
const form = { from: null, to: null, bales: [], baleMode: "auto", amounts: {}, warn: null, editDate: null, lastSaved: null };

// Balar som "auto" använder för datumen i formuläret
function autoBaleIds() {
  return [...new Set(dateRange(form.from, form.to).map((d) => baleForDate(state.bales, d)?.id).filter(Boolean))];
}
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

function startEditDay(date) {
  const rows = state.feedings.filter((f) => f.date === date);
  form.editDate = date;
  form.from = form.to = date;
  form.amounts = {};
  for (const f of rows) {
    const a = (form.amounts[f.horse_id] ??= {});
    a[f.meal] = (a[f.meal] ?? 0) + Number(f.kg);
  }
  for (const h of Object.keys(form.amounts)) for (const m of Object.keys(form.amounts[h])) form.amounts[h][m] = kgInput(form.amounts[h][m]);
  const existing = [...new Set(rows.map((f) => f.bale_id))];
  form.baleMode = sameSet(existing, autoBaleIds()) ? "auto" : "manual";
  form.bales = form.baleMode === "auto" ? [] : existing;
  form.showBales = form.baleMode === "manual";
  form.warn = null;
  form.lastSaved = null;
  if (current() !== "utfodra") location.hash = "#utfodra";
  else render();
  setTimeout(() => window.scrollTo(0, ($("#logCard")?.offsetTop || 10) - 10), 60);
}

function cancelEdit() {
  Object.assign(form, { editDate: null, from: today(), to: today(), amounts: {}, warn: null, bales: [], baleMode: "auto", showBales: false });
  render();
}

function renderUtfodra() {
  form.from ??= today();
  form.to ??= today();
  const ob = openBale();
  const load = kgPerBale(state.feedings);
  const left = remainingBales(state.purchases, state.bales).filter((x) => x.left > 0);
  const horses = formHorses();
  form.bales = form.bales.filter((id) => baleById(id));
  if (form.baleMode === "manual" && !form.bales.length) form.baleMode = "auto";
  const chosen = form.baleMode === "auto" ? autoBaleIds() : form.bales;

  const obOver = ob && baleWeight(ob) && load[ob.id] > baleWeight(ob) * 1.1;
  const obPct = ob && baleWeight(ob) ? Math.min(100, ((load[ob.id] || 0) / baleWeight(ob)) * 100) : 0;

  // Balar att välja bland: de 6 senaste + de som redan är valda
  const recentBales = [...state.bales].reverse().slice(0, 6);
  const choosable = [...recentBales, ...chosen.map(baleById).filter((b) => b && !recentBales.includes(b))];

  app.innerHTML = `
    ${header("Utfodra", new Date().toLocaleDateString("sv-SE", { weekday: "long", day: "numeric", month: "long" }))}
    ${needSetup()}
    <div class="card dark">
      <span class="label" style="color:#cfdcd5">Öppen bal</span>
      ${ob ? `<b>${esc(baleName(ob))}</b><div class="muted">${loadTxt(ob, load[ob.id] || 0)} · ${kr(balePrice(purchaseById(ob.purchase_id)))}/bal</div>
              ${baleWeight(ob) ? `<div class="bar dark-bar"><i style="width:${obPct}%"></i></div>` : ""}
              ${obOver ? `<div class="msg warn" style="margin-top:10px">Det är loggat mer än balen väger. Har ni glömt att öppna en ny bal?</div>` : ""}`
           : `<b>Ingen bal öppen</b><div class="muted">Öppna en bal när ni börjar på en ny.</div>`}
      <div style="margin-top:10px">
        ${left.length ? `<select id="newBalePurchase">${left.map((x) =>
            `<option value="${x.purchase.id}" data-left="${x.left}">${esc(x.purchase.note || "Inköp")} ${dateShort(x.purchase.date)} · ${x.left} kvar · ${kr(balePrice(x.purchase))}/bal</option>`).join("")}</select>
            <div style="margin-top:8px">
              <label><span class="label" style="color:#cfdcd5">Öppnad</span><input type="date" id="newBaleDate" value="${today()}" max="${today()}"></label>
            </div>
            <button class="light full" id="openBale" style="margin-top:8px">+ Ny bal öppnad</button>
`
          : `<div class="muted">Inga oöppnade balar. Lägg in ett inköp under Inköp.</div>`}
      </div>
    </div>

    <div class="card" id="logCard">
      ${form.editDate ? `<div class="msg warn" style="margin:0 0 12px">Du ändrar <b>${dateSv(form.editDate)}</b>. Spara ersätter allt som är loggat den dagen. <button class="ghost small" id="cancelEdit" style="margin-left:6px">Avbryt</button></div>` : ""}
      <h2>${form.editDate ? "Ändra utfodring" : "Logga utfodring"}</h2>
      <div class="grid2">
        <label><span class="label">Från datum</span><input type="date" id="fFrom" value="${form.from}" ${form.editDate ? "disabled" : ""}></label>
        <label><span class="label">Till datum</span><input type="date" id="fTo" value="${form.to}" min="${form.from}" ${form.editDate ? "disabled" : ""}></label>
      </div>

      <span class="label" style="margin-top:14px">Bal</span>
      ${!choosable.length ? `<p class="muted" style="margin:0">Öppna en bal först (ovan).</p>`
        : form.baleMode === "auto" && !form.showBales ? `<div class="row" style="align-items:center">
            <div class="muted" style="font-size:14px">${chosen.length ? chosen.map((id) => esc(baleName(baleById(id)))).join(", ") : "Ingen bal öppen de dagarna"}<br>väljs efter öppningsdatum</div>
            <button class="ghost small" id="showBales" style="flex:0 0 auto">Välj bal själv</button></div>`
        : `<div class="checks">${choosable.map((b) => `
        <label class="check"><input type="checkbox" value="${b.id}" ${chosen.includes(b.id) ? "checked" : ""}>
          <span><b>${esc(baleName(b))}</b>${b.status === "open" ? " · öppen" : ""}<br><span class="muted">Öppnad ${dateShort(b.opened_date)} · ${loadTxt(b, load[b.id] || 0)}</span></span></label>`).join("")}</div>
        <p class="muted" style="margin:6px 0 0">${form.baleMode === "auto"
          ? `Bocka i de balar som användes. <button class="ghost small" id="autoBales">Välj efter datum</button>`
          : `Mängden delas lika på de ibockade balarna. <button class="ghost small" id="autoBales">Välj efter datum</button>`}</p>`}

      <div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center">
        <span class="label" style="margin:0">Kg per mål</span>
        ${form.editDate ? "" : `<button class="ghost small" id="fillLast">Fyll i som förra gången</button>`}
      </div>
      ${horses.length ? horses.map((h) => `
        <div class="horse">
          <div class="horse-head"><b>${esc(h.name)}</b><span class="muted">${esc(ownerName(h.owner_id))}</span></div>
          <div class="meals">${MEALS.map((m) => `<label><span>${m.label}</span><input inputmode="decimal" placeholder="0" data-h="${h.id}" data-m="${m.value}" value="${esc(form.amounts[h.id]?.[m.value] ?? "")}"></label>`).join("")}</div>
        </div>`).join("") : `<p class="muted">Inga aktiva hästar.</p>`}

      <p class="muted" id="sumLine" style="margin:12px 0 8px"></p>
      ${form.warn ? `<div class="msg ${form.warn.type}" id="formWarn">${form.warn.text}</div>` : ""}
      <button class="full" id="save" style="margin-top:10px">${form.warn?.confirm ? "Spara ändå" : form.editDate ? "Spara ändringen" : "Spara"}</button>
      ${undoBar()}
    </div>`;

  updateSum();

  $("#openBale")?.addEventListener("click", () => {
    const pid = $("#newBalePurchase").value;
    const date = $("#newBaleDate").value || today();
    if (date > today()) return toast("Datumet kan inte vara i framtiden");
    run(async () => {
      const at = date === today() ? new Date() : new Date(date + "T12:00:00");
      must(await db.from("bales").insert({ purchase_id: pid, status: "finished", opened_date: date, opened_at: at.toISOString() }));
      await normalizeOpen();
      form.warn = null;
    }, "Ny bal öppnad");
  });

  $("#cancelEdit")?.addEventListener("click", cancelEdit);
  $("#fFrom").addEventListener("change", (e) => {
    form.from = e.target.value || today();
    if (!form.to || form.to < form.from) form.to = form.from;
    form.warn = null;
    render();
  });
  $("#fTo").addEventListener("change", (e) => { form.to = e.target.value || form.from; form.warn = null; render(); });
  $$(".checks input").forEach((c) => c.addEventListener("change", () => {
    form.bales = $$(".checks input:checked").map((x) => x.value);
    form.baleMode = "manual";
    form.warn = null;
    render();
  }));
  $$(".meals input").forEach((inp) => inp.addEventListener("input", () => {
    (form.amounts[inp.dataset.h] ??= {})[inp.dataset.m] = inp.value;
    clearWarn();
    updateSum();
  }));
  $("#fillLast")?.addEventListener("click", () => {
    const last = [...state.feedings].sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!last) return toast("Inget loggat ännu");
    form.amounts = {};
    for (const f of state.feedings.filter((x) => x.date === last.date)) {
      const a = (form.amounts[f.horse_id] ??= {});
      a[f.meal] = (parseKg(a[f.meal]) || 0) + Number(f.kg);
    }
    for (const h of Object.keys(form.amounts)) for (const m of Object.keys(form.amounts[h])) form.amounts[h][m] = kgInput(form.amounts[h][m]);
    toast(`Ifyllt från ${dateSv(last.date)}`);
    render();
  });
  $("#autoBales")?.addEventListener("click", () => { form.baleMode = "auto"; form.bales = []; form.showBales = false; form.warn = null; render(); });
  $("#showBales")?.addEventListener("click", () => { form.showBales = true; render(); });
  $("#save").addEventListener("click", saveFeedings);
  bindUndo();
}

function clearWarn() {
  if (!form.warn) return;
  form.warn = null;
  $("#formWarn")?.remove();
  $("#save").textContent = form.editDate ? "Spara ändringen" : "Spara";
}

// Aktiva hästar + hästar som har en mängd ifylld (t.ex. en vilande häst när man ändrar en gammal dag)
const formHorses = () => state.horses.filter((h) => h.active !== false || Object.values(form.amounts[h.id] ?? {}).some((v) => parseKg(v) > 0));

function currentEntries() {
  const entries = [];
  for (const h of formHorses()) {
    for (const m of MEALS) {
      const kg = parseKg(form.amounts[h.id]?.[m.value]);
      if (kg > 0) entries.push({ horse_id: h.id, meal: m.value, kg });
    }
  }
  return entries;
}

function updateSum() {
  const el = $("#sumLine");
  if (!el) return;
  const nDays = dateRange(form.from, form.to).length;
  const perDay = currentEntries().reduce((s, e) => s + e.kg, 0);
  if (!nDays) { el.textContent = "Välj datum."; return; }
  const total = nDays * perDay;
  let txt = `${nDays === 1 ? "1 dag" : nDays + " dagar"} × ${kgTxt(perDay)} = ${kgTxt(total)} totalt`;
  const weights = (form.baleMode === "auto" ? autoBaleIds() : form.bales).map((id) => baleWeight(baleById(id))).filter(Boolean);
  if (total > 0 && weights.length) {
    const avg = weights.reduce((s, w) => s + w, 0) / weights.length;
    txt += ` · ungefär ${nf.format(total / avg)} bal${total / avg >= 1.05 ? "ar" : ""}`;
  }
  el.textContent = txt;
}

async function saveFeedings() {
  const days = dateRange(form.from, form.to);
  const entries = currentEntries();
  const setWarn = (type, text, confirm = null) => { form.warn = { type, text, confirm }; render(); };
  if (!days.length) return setWarn("err", "Till-datum måste vara samma som eller efter från-datum.");
  if (form.baleMode === "manual" && !form.bales.length) return setWarn("err", "Bocka i vilken bal som användes.");
  if (!entries.length && !form.editDate) return setWarn("err", "Skriv in kg i minst en ruta.");

  let rows;
  if (form.baleMode === "auto") {
    const r = buildRowsByDate(days, entries, state.bales);
    if (r.missing.length) {
      const list = r.missing.slice(0, 3).map(dateShort).join(", ") + (r.missing.length > 3 ? " m.fl." : "");
      return setWarn("err", `Ingen bal var öppnad: ${list} – öppna en bal med rätt datum ovan, eller ändra öppningsdatum under Historik → Balar.`);
    }
    rows = r.rows;
  } else rows = buildRows(days, entries, form.bales);
  const replacing = form.editDate ? state.feedings.filter((f) => f.date === form.editDate) : [];
  const others = state.feedings.filter((f) => !replacing.includes(f));
  const confirmed = form.warn?.confirm;

  // 1) Dubbletter (bara vid ny loggning)
  if (!form.editDate && confirmed !== "dup" && confirmed !== "over") {
    const daySet = new Set(days);
    const keys = new Set(entries.map((e) => `${e.horse_id}|${e.meal}`));
    const dup = state.feedings.filter((f) => daySet.has(f.date) && keys.has(`${f.horse_id}|${f.meal}`));
    if (dup.length) {
      const dupDays = [...new Set(dup.map((f) => f.date))].sort();
      const list = dupDays.slice(0, 4).map(dateShort).join(", ") + (dupDays.length > 4 ? " m.fl." : "");
      return setWarn("warn", `Det finns redan loggat för samma häst och mål (${list}). Vill du rätta en dag – tryck Ändra på den dagen under Historik. Spara ändå lägger till en gång till.`, "dup");
    }
  }
  // 2) Balen har fått mer än den väger
  if (confirmed !== "over") {
    const over = overloadedBales({ bales: state.bales, purchases: state.purchases, feedings: others, extraRows: rows, baleIds: [...new Set(rows.map((r) => r.bale_id))] });
    if (over.length) {
      const txt = over.map((o) => `${esc(baleName(o.bale))}: ${kgTxt(o.logged)} av ca ${kgTxt(o.weight)}`).join("<br>");
      return setWarn("warn", `Balen blir mer än full:<br>${txt}<br>Har ni glömt att öppna en ny bal? Öppna den ovan och bocka i båda balarna.`, "over");
    }
  }

  const btn = $("#save");
  btn.disabled = true;
  btn.textContent = "Sparar…";
  const editDate = form.editDate;
  let inserted = [];
  // Utan nät: köa ny loggning i telefonen (ändring av en dag kräver nät)
  const queueIt = (skip = 0) => {
    const at = Date.now();
    const rest = rows.slice(skip);
    writeJSON(QUEUE_KEY, [...queue(), { at, rows: rest }]);
    state.feedings.push(...rest.map((r, i) => ({ ...r, id: `queued-${at}-${i}`, queued: true })));
    form.lastSaved = {
      undo: async () => {
        writeJSON(QUEUE_KEY, queue().filter((q) => q.at !== at));
        state.feedings = state.feedings.filter((f) => !String(f.id).startsWith(`queued-${at}-`));
      },
      text: `Sparat i telefonen (${days.length === 1 ? dateSv(days[0]) : `${days.length} dagar`}) – skickas när nätet är tillbaka.`,
    };
    Object.assign(form, { amounts: {}, warn: null });
    toast("Ingen kontakt – sparat i telefonen");
    render();
  };
  if (!editDate && (state.offlineSince || !navigator.onLine)) return queueIt();
  let insertedCount = 0;
  const ok = await run(async () => {
    if (editDate) must(await db.from("feedings").delete().eq("date", editDate));
    for (let i = 0; i < rows.length; i += 500) {
      inserted.push(...must(await db.from("feedings").insert(rows.slice(i, i + 500)).select("id")));
      insertedCount = inserted.length;
    }
    const ids = inserted.map((r) => r.id);
    const restore = editDate ? replacing.map(stripFeeding) : [];
    form.lastSaved = {
      undo: () => undoInsert(ids, restore),
      text: editDate ? `${dateSv(editDate)} är ändrad.` : `Sparat för ${days.length === 1 ? dateSv(days[0]) : `${days.length} dagar (${dateShort(days[0])}–${dateShort(days.at(-1))})`}.`,
    };
    Object.assign(form, { amounts: {}, warn: null, editDate: null });
    if (editDate) { form.from = form.to = today(); form.bales = []; form.baleMode = "auto"; form.showBales = false; }
  }, editDate ? "Ändringen är sparad" : "Sparat");
  if (!ok) {
    if (!editDate && (state.offlineSince || !navigator.onLine)) return queueIt(insertedCount);
    btn.disabled = false; btn.textContent = "Spara";
  }
}

const stripFeeding = ({ date, meal, horse_id, kg, bale_id, feeder_id }) => ({ date, meal, horse_id, kg, bale_id, feeder_id });

async function undoInsert(ids, restore) {
  for (let i = 0; i < ids.length; i += 200) must(await db.from("feedings").delete().in("id", ids.slice(i, i + 200)));
  for (let i = 0; i < restore.length; i += 500) must(await db.from("feedings").insert(restore.slice(i, i + 500)));
}

// Flytta utfodringar till andra balar: changes = [{id, to}]
async function moveFeedings(changes) {
  const byBale = {};
  for (const c of changes) (byBale[c.to] ??= []).push(c.id);
  for (const [bale, ids] of Object.entries(byBale)) {
    for (let i = 0; i < ids.length; i += 200) must(await db.from("feedings").update({ bale_id: bale }).in("id", ids.slice(i, i + 200)));
  }
}

// Den senast öppnade balen (efter datum) är "öppen", övriga är slut.
async function normalizeOpen() {
  const bales = must(await db.from("bales").select("id,status,opened_date,opened_at"));
  const latest = balesInOrder(bales).at(-1);
  for (const b of bales) {
    const want = b.id === latest?.id ? "open" : "finished";
    if (b.status !== want) must(await db.from("bales").update({ status: want, finished_at: want === "open" ? null : new Date().toISOString() }).eq("id", b.id));
  }
}

const undoBar = () => form.lastSaved ? `<div class="msg ok" id="undoBar">${esc(form.lastSaved.text)} <button class="ghost small" id="undo" style="margin-left:6px">Ångra</button></div>` : "";
function bindUndo() { $("#undo")?.addEventListener("click", undoLast); }

async function undoLast() {
  const last = form.lastSaved;
  if (!last) return;
  if (last.text.startsWith("Sparat i telefonen")) { await last.undo(); form.lastSaved = null; toast("Ångrat"); return render(); }
  await run(async () => { await last.undo(); form.lastSaved = null; }, "Ångrat");
}

// ===== Inköp =====
let editPurchase = null;
function renderInkop() {
  const left = Object.fromEntries(remainingBales(state.purchases, state.bales).map((x) => [x.purchase.id, x.left]));
  const p = editPurchase ? purchaseById(editPurchase) : null;
  if (editPurchase && !p) editPurchase = null;
  const v = (k, d = "") => esc(p ? (p[k] ?? "") : d);
  app.innerHTML = `
    ${header("Inköp")}
    ${needSetup()}
    <div class="card" id="pCard">
      <h2>${p ? "Ändra inköp" : "Nytt inköp"}</h2>
      <div class="grid2">
        <label><span class="label">Datum</span><input type="date" id="pDate" value="${p ? p.date : today()}"></label>
        <label><span class="label">Betalare</span><select id="pPayer"><option value="">Välj…</option>${state.owners.map((o) => `<option value="${o.id}" ${p?.payer_id === o.id ? "selected" : ""}>${esc(o.name)}</option>`).join("")}</select></label>
        <label><span class="label">Antal balar</span><input id="pCount" inputmode="numeric" placeholder="t.ex. 10" value="${v("bale_count")}"></label>
        <label><span class="label">Totalpris (kr)</span><input id="pPrice" inputmode="decimal" placeholder="t.ex. 4500" value="${p ? kgInput(Number(p.total_price)) : ""}"></label>
        <label><span class="label">Ca vikt per bal (kg)</span><input id="pWeight" inputmode="decimal" placeholder="t.ex. 400" value="${p?.weight_per_bale ? kgInput(Number(p.weight_per_bale)) : ""}"></label>
        <label><span class="label">Anteckning</span><input id="pNote" placeholder="t.ex. Hösilage" value="${v("note")}"></label>
      </div>
      <p class="muted" style="margin:8px 0 0">Ca vikt behövs inte för uträkningen, men då varnar appen när en bal borde vara slut.</p>
      <div class="row" style="margin-top:12px">
        ${p ? `<button class="ghost" id="pCancel">Avbryt</button>` : ""}
        <button id="pSave">${p ? "Spara ändring" : "Spara inköp"}</button>
      </div>
    </div>
    <div class="card">
      <h2>Alla inköp</h2>
      ${state.purchases.length ? [...state.purchases].reverse().map((x) => `
        <div class="list-item">
          <div class="grow"><b>${esc(x.note || "Inköp")}</b> · ${dateShort(x.date)}
            <div class="muted">${esc(ownerName(x.payer_id))} betalade ${kr(x.total_price)} · ${x.bale_count} balar à ${kr(balePrice(x))}${x.weight_per_bale ? ` · ca ${nf.format(x.weight_per_bale)} kg/bal` : ""} · ${left[x.id]} oöppnade</div></div>
          <button class="ghost small" data-edit="${x.id}">Ändra</button>
          <button class="danger small" data-del="${x.id}">Ta bort</button>
        </div>`).join("") : `<p class="muted">Inga inköp än.</p>`}
    </div>`;

  $("#pCancel")?.addEventListener("click", () => { editPurchase = null; render(); });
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
    if (p) {
      const opened = state.bales.filter((b) => b.purchase_id === p.id).length;
      if (row.bale_count < opened) return toast(`${opened} balar är redan öppnade från det här inköpet`);
    }
    const id = editPurchase;
    run(async () => {
      if (id) must(await db.from("purchases").update(row).eq("id", id));
      else must(await db.from("purchases").insert(row));
      editPurchase = null;
    }, id ? "Inköpet är ändrat" : "Inköpet är sparat");
  });
  $$("[data-edit]").forEach((b) => b.addEventListener("click", () => {
    editPurchase = b.dataset.edit;
    render();
    window.scrollTo(0, 0);
  }));
  $$("[data-del]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { must(await db.from("purchases").delete().eq("id", b.dataset.del)); }, "Inköpet är borttaget");
  }));
}

// ===== Excel =====
const excelCard = () => `<div class="card"><div class="row" style="align-items:center">
  <div><b>Excel-fil</b><div class="muted">Saldo, utfodringar, inköp, balar och kostnad per häst och månad</div></div>
  <button class="ghost" id="excelBtn" style="flex:0 0 auto">Ladda ner</button></div></div>`;
function bindExcel() {
  $("#excelBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Skapar…";
    try { await downloadExcel(state, today(), STOCK_MODE); toast("Excel-filen är nedladdad"); }
    catch (err) { console.error(err); toast("Kunde inte skapa Excel-filen. Kolla nätet och försök igen."); }
    btn.disabled = false;
    btn.textContent = "Ladda ner";
  });
}

// ===== Saldo =====
// Hur höet i lager räknas i saldot: hela inköpet direkt, lagret delas efter vad hästarna ätit hittills
// (lika per aktiv häst innan något är loggat).
const STOCK_MODE = "eaten";

function renderSaldo() {
  const r = computeBalances(state, { stockMode: STOCK_MODE, today: today() });
  const left = remainingBales(state.purchases, state.bales).filter((x) => x.left > 0);
  const stock = left.reduce((s, x) => s + x.left, 0);
  const recent = recentConsumption(state.feedings, today(), 7);
  const perHorse = state.horses
    .map((h) => ({ h, kg7: recent[h.id] || 0, eaten: r.costByHorse[h.id] || 0, stock: r.stockByHorse[h.id] || 0 }))
    .filter((x) => x.h.active !== false || x.eaten + x.stock > 0.5);
  const shareTxt = Object.entries(r.stockShares).sort((a, b) => b[1] - a[1])
    .map(([id, sh]) => `${esc(horseById(id)?.name || "?")} ${Math.round(sh * 100)} %`).join(", ");
  const basisTxt = { recent: `efter vad hästarna ätit de senaste ${r.shareDays} dagarna`, all: "efter vad hästarna ätit totalt", equal: "lika per häst (inget ätet än)" }[r.shareBasis];
  const pays = [...state.payments].sort((a, b) => b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at));
  const ownerOpts = (sel = "") => state.owners.map((o) => `<option value="${o.id}" ${o.id === sel ? "selected" : ""}>${esc(o.name)}</option>`).join("");
  app.innerHTML = `
    ${header("Saldo", "Alla balar fördelas efter vad hästarna ätit")}
    <div class="card">
      <table>
        <tr><th>Ägare</th><th class="num">Köpt hö</th><th class="num">Kostnad</th><th class="num">Saldo</th></tr>
        ${r.owners.map((x) => {
          const sub = [`ätit ${kr(x.cost)}`, `lager ${kr(x.stockCost)}`];
          if (x.sent > 0.5) sub.push(`swishat ${kr(x.sent)}`);
          if (x.received > 0.5) sub.push(`fått ${kr(x.received)}`);
          return `<tr><td>${esc(x.owner.name)}<div class="muted" style="font-size:12px">${sub.join(" · ")}</div></td>
          <td class="num">${kr(x.paid)}</td><td class="num">${kr(x.cost + x.stockCost)}</td>
          <td class="num ${x.balance > 0.5 ? "pos" : x.balance < -0.5 ? "neg" : ""}">${x.balance > 0.5 ? "+" : ""}${kr(x.balance)}</td></tr>`;
        }).join("")}
      </table>
      <p class="muted" style="margin:10px 0 0">+ = har till godo, − = är skyldig. <b>Hö i lager: ${kr(r.stockValue)}</b> (${stock} oöppnade balar)${shareTxt ? ` – delas ${basisTxt}: ${shareTxt}` : ""}.</p>
    </div>

    <div class="card">
      <h2>Att swisha</h2>
      ${r.transfers.length ? r.transfers.map((t, i) => `<div class="list-item"><div class="grow"><b>${esc(t.from.name)}</b> → <b>${esc(t.to.name)}</b> <b style="white-space:nowrap">${kr(t.amount)}</b>${t.to.phone ? `<div class="muted">Swish: ${esc(t.to.phone)}</div>` : ""}</div>
          <button class="small" data-paid="${i}">Betalt</button></div>`).join("")
        : `<p class="muted" style="margin:0">Allt är jämnt just nu.</p>`}
    </div>

    <div class="card">
      <h2>Betalningar</h2>
      ${pays.length ? pays.slice(0, 20).map((p) => `<div class="list-item"><div class="grow"><b>${esc(ownerName(p.from_owner))}</b> → <b>${esc(ownerName(p.to_owner))}</b> ${kr(p.amount)}<div class="muted">${dateSv(p.date)}${p.note ? " · " + esc(p.note) : ""}</div></div>
          <button class="danger small" data-delpay="${p.id}">Ta bort</button></div>`).join("") : `<p class="muted" style="margin-top:0">Inga betalningar registrerade än. Tryck <b>Betalt</b> ovan när någon har swishat.</p>`}
      <details style="margin-top:10px"><summary class="muted" style="cursor:pointer">Lägg till betalning själv</summary>
        <div class="grid2" style="margin-top:8px">
          <label><span class="label">Från</span><select id="payFrom"><option value="">Välj…</option>${ownerOpts()}</select></label>
          <label><span class="label">Till</span><select id="payTo"><option value="">Välj…</option>${ownerOpts()}</select></label>
          <label><span class="label">Belopp (kr)</span><input id="payAmt" inputmode="decimal" placeholder="t.ex. 500"></label>
          <label><span class="label">Datum</span><input type="date" id="payDate" value="${today()}" max="${today()}"></label>
        </div>
        <button class="full" id="payAdd" style="margin-top:10px">Spara betalning</button>
      </details>
    </div>

    ${perHorse.length ? `<div class="card"><h2>Per häst</h2><table>
      <tr><th>Häst</th><th class="num">7 dagar</th><th class="num">Ätit</th><th class="num">Lager</th></tr>
      ${perHorse.map((x) => `<tr><td>${esc(x.h.name)}<div class="muted" style="font-size:12px">${esc(ownerName(x.h.owner_id))}</div></td><td class="num">${kgTxt(x.kg7)}</td><td class="num">${kr(x.eaten)}</td><td class="num">${kr(x.stock)}</td></tr>`).join("")}
    </table></div>` : ""}
    ${undoBar()}
    ${excelCard()}`;
  bindExcel();
  bindUndo();

  $$("[data-paid]").forEach((b) => b.addEventListener("click", () => {
    const t = r.transfers[Number(b.dataset.paid)];
    const amount = Math.round(t.amount);
    let id = null;
    run(async () => {
      id = must(await db.from("payments").insert({ from_owner: t.from.id, to_owner: t.to.id, amount, date: today() }).select("id").single()).id;
      form.lastSaved = { undo: async () => must(await db.from("payments").delete().eq("id", id)), text: `${t.from.name} har betalat ${kr(amount)} till ${t.to.name}.` };
    }, "Betalningen är registrerad");
  }));
  $$("[data-delpay]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    const p = state.payments.find((x) => x.id === b.dataset.delpay);
    const { from_owner, to_owner, amount, date, note } = p;
    run(async () => {
      must(await db.from("payments").delete().eq("id", p.id));
      form.lastSaved = { undo: async () => must(await db.from("payments").insert({ from_owner, to_owner, amount, date, note })), text: "Betalningen är borttagen." };
    }, "Betalningen är borttagen");
  }));
  $("#payAdd").addEventListener("click", () => {
    const row = { from_owner: $("#payFrom").value, to_owner: $("#payTo").value, amount: parseKg($("#payAmt").value), date: $("#payDate").value || today() };
    if (!row.from_owner || !row.to_owner) return toast("Välj från och till");
    if (row.from_owner === row.to_owner) return toast("Från och till måste vara olika personer");
    if (!row.amount) return toast("Skriv ett belopp");
    run(async () => { must(await db.from("payments").insert(row)); }, "Betalningen är sparad");
  });
}

// ===== Historik =====
let histDays = 14;
function renderHistorik() {
  const byDate = {};
  for (const f of state.feedings) (byDate[f.date] ??= []).push(f);
  const dates = Object.keys(byDate).sort().reverse();
  const shown = dates.slice(0, histDays);
  const load = kgPerBale(state.feedings);
  const changes = rebaleChanges(state.feedings, state.bales);
  const dayCard = (d) => {
    const rows = byDate[d];
    const horseIds = [...new Set(rows.map((f) => f.horse_id))].sort((a, b) => (horseById(a)?.name || "").localeCompare(horseById(b)?.name || ""));
    const cell = (h, m) => rows.filter((f) => f.horse_id === h && f.meal === m).reduce((s, f) => s + Number(f.kg), 0);
    const bales = [...new Set(rows.map((f) => f.bale_id))].map(baleById);
    return `<div class="day">
      <div class="row" style="align-items:flex-start">
        <div><b>${dateSv(d)}</b><div class="muted">${kgTxt(rows.reduce((s, f) => s + Number(f.kg), 0))} · ${bales.map((b) => esc(baleName(b))).join(", ")}</div></div>
        <div style="flex:0 0 auto;display:flex;gap:6px"><button class="ghost small" data-editday="${d}">Ändra</button><button class="danger small" data-delday="${d}">Ta bort</button></div>
      </div>
      <table class="mini"><tr><th></th>${MEALS.map((m) => `<th class="num">${m.label.slice(0, 3)}</th>`).join("")}</tr>
        ${horseIds.map((h) => `<tr><td>${esc(horseById(h)?.name || "?")}</td>${MEALS.map((m) => { const v = cell(h, m.value); return `<td class="num">${v ? nf.format(v) : "–"}</td>`; }).join("")}</tr>`).join("")}
      </table>
    </div>`;
  };
  app.innerHTML = `
    ${header("Historik", "Tryck Ändra för att rätta en dag")}
    ${undoBar()}
    <div class="card">
      ${shown.length ? shown.map(dayCard).join("") : `<p class="muted">Inga utfodringar loggade än.</p>`}
      ${dates.length > histDays ? `<button class="ghost full" id="more" style="margin-top:12px">Visa fler dagar</button>` : ""}
    </div>
    <div class="card" id="balesCard">
      <h2>Balar</h2>
      ${changes.length ? `<div class="msg warn" style="margin:0 0 10px">${changes.length} ${changes.length === 1 ? "loggning" : "loggningar"} ligger på en annan bal än den som var öppen den dagen.
        <button class="small" id="rebale" style="margin-top:8px;display:block">Koppla om efter öppningsdatum</button></div>` : ""}
      ${state.bales.length ? balesInOrder(state.bales).reverse().map((b) => `<div class="list-item"><div class="grow">${esc(baleName(b))}<div class="muted">${b.status === "open" ? "Öppen" : "Slut"} · ${loadTxt(b, load[b.id] || 0)}</div></div>
        <label class="bale-date"><span class="label">Öppnad</span><input type="date" value="${b.opened_date}" max="${today()}" data-bdate="${b.id}"></label>
        ${!load[b.id] ? `<button class="danger small" data-delb="${b.id}">Ta bort</button>` : ""}</div>`).join("") : `<p class="muted">Inga balar öppnade än.</p>`}
      <p class="muted" style="margin:8px 0 0">Ändra datumet om en bal öppnades en annan dag. En bal som öppnats av misstag och inte har något loggat kan tas bort, då blir den oöppnad igen.</p>
    </div>`;

  $("#more")?.addEventListener("click", () => { histDays += 14; render(); });
  $$("[data-editday]").forEach((b) => b.addEventListener("click", () => startEditDay(b.dataset.editday)));
  $$("[data-delday]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    const d = b.dataset.delday;
    const restore = state.feedings.filter((f) => f.date === d).map(stripFeeding);
    run(async () => {
      must(await db.from("feedings").delete().eq("date", d));
      form.lastSaved = { undo: () => undoInsert([], restore), text: `${dateSv(d)} är borttagen.` };
    }, "Dagen är borttagen");
  }));
  bindUndo();
  $("#rebale")?.addEventListener("click", (e) => {
    if (!confirmClick(e.target, "Säker? Tryck igen")) return;
    const back = changes.map((c) => ({ id: c.id, to: c.from }));
    run(async () => {
      await moveFeedings(changes);
      form.lastSaved = { undo: () => moveFeedings(back), text: `${changes.length} loggningar kopplades om efter öppningsdatum.` };
    }, "Omkopplat");
  });
  $$("[data-bdate]").forEach((inp) => inp.addEventListener("change", () => {
    const d = inp.value;
    if (!d || d > today()) { toast("Välj ett datum som inte är i framtiden"); return render(); }
    const b = baleById(inp.dataset.bdate);
    const old = { opened_date: b.opened_date, opened_at: b.opened_at };
    run(async () => {
      must(await db.from("bales").update({ opened_date: d, opened_at: new Date(d + "T12:00:00").toISOString() }).eq("id", b.id));
      await normalizeOpen();
      form.lastSaved = { undo: async () => { must(await db.from("bales").update(old).eq("id", b.id)); await normalizeOpen(); }, text: `Öppningsdatum ändrat till ${dateSv(d)}.` };
    }, "Datum ändrat");
  }));
  $$("[data-delb]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { must(await db.from("bales").delete().eq("id", b.dataset.delb)); await normalizeOpen(); }, "Balen är borttagen");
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
    <div class="card" id="installCard">
      <h2>Installera på datorn eller mobilen</h2>
      ${matchMedia("(display-mode: standalone)").matches
        ? `<p class="muted" style="margin:0">Höboken är installerad och körs som ett eget program.</p>`
        : window.hbInstallPrompt
          ? `<p class="muted" style="margin-top:0">Få Höboken som ett eget program med ikon, utan adressfält.</p><button class="full" id="installBtn">Installera Höboken</button>`
          : `<p class="muted" style="margin:0">I Edge eller Chrome på Windows: klicka på installera-ikonen till höger i adressfältet, eller menyn ⋯ → Appar → Installera Höboken. På iPhone: Dela → Lägg till på hemskärmen.</p>`}
    </div>
    <div class="card danger-card">
      <h2>Radera</h2>
      <p class="muted" style="margin-top:0">Kräver raderingskoden. Går inte att ångra i appen – men en Excel-fil laddas ner först, och databasen sparar också en egen säkerhetskopia.</p>
      <label class="check" style="margin-bottom:8px"><input type="radio" name="wipeWhat" value="log" checked>
        <span><b>Utfodringar, balar och inköp</b><br><span class="muted">Ägare och hästar finns kvar – bra för att börja om på en ny säsong</span></span></label>
      <label class="check"><input type="radio" name="wipeWhat" value="all">
        <span><b>Allt</b><br><span class="muted">Även ägare, hästar och betalningar – appen blir helt tom</span></span></label>
      <label style="display:block;margin-top:10px"><span class="label">Raderingskod</span><input id="wipeConfirm" type="password" inputmode="numeric" autocomplete="off" placeholder="Raderingskod"></label>
      <button class="danger full" id="wipeBtn" style="margin-top:10px" disabled>Radera</button>
    </div>
    <div class="card">
      <h2>Stallkod</h2>
      <p class="muted" style="margin-top:0">Bara de som har stallkoden kan se och ändra. Ge koden bara till stallet.</p>
      <button class="ghost full" id="forget">Glöm koden på den här mobilen</button>
    </div>`;

  $("#installBtn")?.addEventListener("click", async () => {
    const p = window.hbInstallPrompt;
    if (!p) return;
    p.prompt();
    await p.userChoice.catch(() => {});
    window.hbInstallPrompt = null;
    render();
  });
  $("#wipeConfirm").addEventListener("input", (e) => { $("#wipeBtn").disabled = !e.target.value.trim(); });
  $("#wipeBtn").addEventListener("click", async (e) => {
    const code = $("#wipeConfirm").value.trim();
    if (!code) return;
    const all = $("input[name=wipeWhat]:checked").value === "all";
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Sparar säkerhetskopia…";
    try {
      await downloadExcel(state, today(), STOCK_MODE);
    } catch (err) {
      console.error(err);
      toast("Kunde inte spara säkerhetskopian – inget raderades");
      btn.disabled = false;
      btn.textContent = "Radera";
      return;
    }
    btn.textContent = "Raderar…";
    let wrong = false;
    await run(async () => {
      const ok = must(await db.rpc("hb_wipe", { admin_code: code, include_people: all }));
      if (!ok) { wrong = true; return; }
      Object.assign(form, { amounts: {}, bales: [], baleMode: "auto", editDate: null, warn: null, lastSaved: null, showBales: false });
      writeJSON(QUEUE_KEY, []);
    }, null);
    toast(wrong ? "Fel raderingskod – inget raderades" : all ? "Allt är raderat" : "Utfodringar, balar och inköp är raderade");
  });
  $("#forget").addEventListener("click", (e) => {
    if (!confirmClick(e.target, "Säker? Tryck igen")) return;
    try { localStorage.removeItem(CODE_KEY); } catch {}
    db = makeClient("");
    state.loaded = false;
    showCodeScreen();
  });
  $("#oAdd").addEventListener("click", () => {
    const name = $("#oName").value.trim();
    if (!name) return toast("Skriv ett namn");
    run(async () => { must(await db.from("owners").insert({ name, phone: $("#oPhone").value.trim() || null })); }, "Ägare tillagd");
  });
  $("#hAdd").addEventListener("click", () => {
    const name = $("#hName").value.trim();
    const owner_id = $("#hOwner").value;
    if (!name) return toast("Skriv hästens namn");
    if (!owner_id) return toast("Välj ägare");
    run(async () => { must(await db.from("horses").insert({ name, owner_id })); }, "Häst tillagd");
  });
  $$("[data-toggle]").forEach((b) => b.addEventListener("click", () => {
    const h = horseById(b.dataset.toggle);
    run(async () => { must(await db.from("horses").update({ active: h.active === false }).eq("id", h.id)); });
  }));
  $$("[data-delh]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { must(await db.from("horses").delete().eq("id", b.dataset.delh)); }, "Hästen är borttagen");
  }));
  $$("[data-delo]").forEach((b) => b.addEventListener("click", () => {
    if (!confirmClick(b)) return;
    run(async () => { must(await db.from("owners").delete().eq("id", b.dataset.delo)); }, "Ägaren är borttagen");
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
window.addEventListener("hb-installable", () => { if (current() === "installningar") render(); });

// Hämta om när man kommer tillbaka till appen (någon annan kan ha loggat)
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !state.loaded) return;
  if (document.activeElement && /INPUT|SELECT/.test(document.activeElement.tagName)) return;
  try { await load(); render(); } catch {}
});

async function codeOk(client) {
  const { data, error } = await client.rpc("hb_code_ok");
  if (error) throw error;
  return data === true;
}

function showCodeScreen(msg = "") {
  document.getElementById("tabs").style.display = "none";
  app.innerHTML = `
    <div class="card" style="margin-top:40px;text-align:center">
      <div style="font-size:42px">🌾</div>
      <h1 style="margin:6px 0 4px">Höboken</h1>
      <p class="muted">Skriv in stallkoden. Mobilen kommer ihåg den.</p>
      <input id="codeIn" inputmode="numeric" autocomplete="off" placeholder="Stallkod" style="text-align:center;font-size:22px;letter-spacing:.2em;margin-top:8px">
      ${msg ? `<div class="msg err">${esc(msg)}</div>` : ""}
      <button class="full" id="codeBtn" style="margin-top:12px">Öppna</button>
    </div>`;
  const go = async () => {
    const code = $("#codeIn").value.trim();
    if (!code) return;
    $("#codeBtn").disabled = true;
    try {
      const client = makeClient(code);
      if (!(await codeOk(client))) return showCodeScreen("Fel kod, försök igen.");
      try { localStorage.setItem(CODE_KEY, code); } catch {}
      db = client;
      await start();
    } catch (e) {
      showCodeScreen(friendlyError(e));
    }
  };
  $("#codeBtn").addEventListener("click", go);
  $("#codeIn").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  $("#codeIn").focus();
}

async function start() {
  try {
    let ok;
    try { ok = savedCode() && (await codeOk(db)); }
    catch (e) { if (isNetErr(e) && savedCode() && readJSON(CACHE_KEY, null)) ok = true; else throw e; }
    if (!ok) return showCodeScreen(savedCode() ? "Stallkoden har ändrats. Skriv in den nya." : "");
    await load();
    flushQueue();
    document.getElementById("tabs").style.display = "";
    render();
  } catch (e) {
    console.error(e);
    app.innerHTML = `<div class="center"><p>Kunde inte ladda datan.</p><p class="muted">${esc(friendlyError(e))}</p><button onclick="location.reload()">Försök igen</button></div>`;
  }
}

start();
