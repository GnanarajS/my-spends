"use strict";

// ---------- Saved data ----------
// IndexedDB is separate from the offline file cache in sw.js, so publishing a
// new version never touches it. If a later version needs a new store, raise
// DB_VERSION and ADD to onupgradeneeded. Never delete a store or rename DB_NAME.
const DB_NAME = "my-spends";
const DB_VERSION = 2; // 1: entries, meta. 2: categories, budgets.
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("entries")) db.createObjectStore("entries", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
      if (!db.objectStoreNames.contains("categories")) db.createObjectStore("categories", { keyPath: "id" });
      if (!db.objectStoreNames.contains("budgets")) db.createObjectStore("budgets", { keyPath: "month" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

// Runs work in one transaction and resolves only once it is fully saved.
// iOS can drop the connection while the app is in the background, so a failure
// is retried once on a new connection. Every write here is safe to repeat.
async function transact(stores, mode, work) {
  const attempt = async () => {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const out = {};
      tx.oncomplete = () => resolve(out.value);
      tx.onabort = () => reject(tx.error || new Error("Storage transaction stopped"));
      work(tx, out);
    });
  };
  try {
    return await attempt();
  } catch (error) {
    if (error && error.name === "QuotaExceededError") throw error;
    const old = dbPromise;
    dbPromise = null;
    if (old) old.then((db) => db.close(), () => {});
    return attempt();
  }
}

// Shapes:
//   category  { id, name, parentId, archived, monthly }
//             parentId is null for a main category; monthly marks a
//             subcategory paid once a month, which has no daily pace
//   entry     { id, amountPaise, categoryId, subcategoryId, date, order }
//   budget    { month: "2027-01", limits: { subcategoryId: paise } }
// Entries saved by version 1 have createdAt and note, but no category.
const readAll = () => transact(["entries", "categories", "budgets"], "readonly", (tx, out) => {
  out.value = {};
  for (const name of ["entries", "categories", "budgets"]) {
    const request = tx.objectStore(name).getAll();
    request.onsuccess = () => { out.value[name] = request.result; };
  }
});
const put = (store, record) => transact([store], "readwrite", (tx) => { tx.objectStore(store).put(record); });
const removeRecord = (store, id) => transact([store], "readwrite", (tx) => { tx.objectStore(store).delete(id); });
const putAll = (groups) => transact(Object.keys(groups), "readwrite", (tx) => {
  for (const [store, records] of Object.entries(groups)) {
    for (const record of records) tx.objectStore(store).put(record);
  }
});

// Written once, the first time the app opens, and never changed afterwards.
const getFirstUse = () => transact(["meta"], "readwrite", (tx, out) => {
  const store = tx.objectStore("meta");
  const request = store.get("firstUse");
  request.onsuccess = () => {
    if (request.result) { out.value = request.result.value; return; }
    out.value = new Date().toISOString();
    store.put({ key: "firstUse", value: out.value });
  };
});

// ---------- Money and dates ----------
// Amounts are whole paise, which avoids decimal rounding errors in the total.
const MAX_PAISE = 99999999999; // ₹99,99,99,999.99

function parseAmount(text, allowZero = false) {
  let value = text.replace(/[₹\s]/g, "");
  if (/^\d+,\d{1,2}$/.test(value)) value = value.replace(",", "."); // 12,50 keypad
  else if (/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d{0,2})?$/.test(value)) value = value.replace(/,/g, "");
  const match = /^(\d*)(?:\.(\d{0,2}))?$/.exec(value);
  if (!match || !(match[1] || match[2])) return null;
  const paise = Number(match[1] || 0) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return (paise > 0 || allowZero) && paise <= MAX_PAISE ? paise : null;
}

// Formatters are slow to create and quick to use, so each is made only once.
const rupeeFormat = (digits) => new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", minimumFractionDigits: digits, maximumFractionDigits: digits,
});
const wholeRupees = rupeeFormat(0);
const rupeesAndPaise = rupeeFormat(2);
const monthFormat = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" });
const dateFormat = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });
const nameOrder = new Intl.Collator("en-IN", { sensitivity: "base", numeric: true });

const formatMoney = (paise) => (paise % 100 ? rupeesAndPaise : wholeRupees).format(paise / 100);

const pad = (n) => String(n).padStart(2, "0");
// The phone's own calendar day, such as "2027-01-31".
const dayOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const thisMonth = () => dayOf(new Date()).slice(0, 7);
function shiftMonth(month, by) {
  const [year, number] = month.split("-").map(Number);
  return dayOf(new Date(year, number - 1 + by, 1)).slice(0, 7);
}
function monthName(month) {
  const [year, number] = month.split("-").map(Number);
  return monthFormat.format(new Date(year, number - 1, 1));
}
const formatDate = (iso) => dateFormat.format(new Date(iso));
const entryDay = (entry) => entry.date || dayOf(new Date(entry.createdAt));

function daysSince(iso) {
  const start = new Date(iso);
  const now = new Date();
  return Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
    Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86400000);
}

// ---------- State and sums ----------
const $ = (id) => document.getElementById(id);
let entries = [];
let categories = [];
let budgets = [];
let firstUse = null;
let view = "add";
let openCategory = null; // the one expanded in the Categories tab
let trackerMonth = thisMonth();
let limitsMonth = thisMonth();
let knownMonth = thisMonth();
let knownDay = dayOf(new Date());

const byName = (a, b) => nameOrder.compare(a.name, b.name);
const childrenOf = (parentId) => categories.filter((c) => c.parentId === parentId).sort(byName);
const activeChildren = (parentId) => childrenOf(parentId).filter((c) => !c.archived);
const findCategory = (id) => categories.find((c) => c.id === id);
const sum = (list) => list.reduce((total, entry) => total + entry.amountPaise, 0);

// Expenses grouped by month, newest first, so that showing one month costs the
// same however many years are saved. Change entries only through these three.
let entriesByMonth = new Map();
let lastOrder = 0;
const newestFirst = (a, b) => {
  const [dayA, dayB] = [entryDay(a), entryDay(b)];
  return dayA === dayB ? (b.order || 0) - (a.order || 0) : dayA < dayB ? 1 : -1;
};
const entriesIn = (month) => entriesByMonth.get(month) || [];

function setEntries(list) {
  entries = list;
  entriesByMonth = new Map();
  lastOrder = 0;
  for (const entry of list) {
    const month = entryDay(entry).slice(0, 7);
    if (!entriesByMonth.has(month)) entriesByMonth.set(month, []);
    entriesByMonth.get(month).push(entry);
    lastOrder = Math.max(lastOrder, entry.order || 0);
  }
  for (const group of entriesByMonth.values()) group.sort(newestFirst);
}
function includeEntry(entry) {
  const month = entryDay(entry).slice(0, 7);
  entries.push(entry);
  entriesByMonth.set(month, [...entriesIn(month), entry].sort(newestFirst));
  lastOrder = Math.max(lastOrder, entry.order || 0);
}
function dropEntry(entry) {
  const month = entryDay(entry).slice(0, 7);
  const rest = entriesIn(month).filter((e) => e.id !== entry.id);
  entries = entries.filter((e) => e.id !== entry.id);
  if (rest.length) entriesByMonth.set(month, rest);
  else entriesByMonth.delete(month);
}

// A month without its own limits uses those of the latest month before it.
function budgetFor(month) {
  return budgets.filter((b) => b.month <= month).sort((a, b) => b.month.localeCompare(a.month))[0] || null;
}
const limitsFor = (month) => (budgetFor(month) || { limits: {} }).limits;

// Limits are set on subcategories only; a category's limit is always their sum.
// (Version 2.0.0 also allowed a limit on the category itself. It is ignored.)
function subLimitSum(subs, limits) {
  const set = subs.filter((s) => limits[s.id] !== undefined);
  return set.length ? set.reduce((total, s) => total + limits[s.id], 0) : undefined;
}

// The share of a monthly limit that may be used by today: on 3 January, 3/31.
// Only the current month has a daily pace.
function shareByToday(month) {
  if (month !== thisMonth()) return undefined;
  const now = new Date();
  return now.getDate() / new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
}

// Adds up lines that have a limit. Something paid once a month may use its
// whole limit from day 1; if every line is like that, there is no daily pace.
function combine(lines, spent) {
  const limited = lines.filter((l) => l.limit !== undefined);
  if (!limited.length) return { spent, limit: undefined };
  const total = (pick) => limited.reduce((t, l) => t + pick(l), 0);
  return {
    spent,
    limit: total((l) => l.limit),
    allowed: limited.some((l) => l.allowed !== undefined) ? total((l) => (l.allowed === undefined ? l.limit : l.allowed)) : undefined,
    monthly: limited.every((l) => l.monthly),
  };
}

// Tracker order: over the month's limit, then ahead of the daily pace, then
// fine overall but with a subcategory in trouble, then on track, and last
// anything without a limit. Within each group the biggest overspend is first.
function urgency({ spent, limit, allowed, subs = [] }) {
  if (limit === undefined) return 0;
  if (spent > limit) return 4;
  if (allowed !== undefined && spent - allowed >= 100) return 3;
  return subs.some((sub) => urgency(sub) >= 3) ? 2 : 1;
}
function excess({ spent, limit, allowed }) {
  if (limit === undefined) return spent;
  return spent - (spent > limit || allowed === undefined ? limit : allowed);
}
const mostUrgentFirst = (a, b) => urgency(b) - urgency(a) || excess(b) - excess(a);

// Everything the tracker shows for one month. Deleted categories stay visible
// in the months where money was spent on them.
function summarise(month) {
  const limits = limitsFor(month);
  const share = shareByToday(month);
  const all = entriesIn(month);
  const rows = [];
  for (const category of childrenOf(null)) {
    const mine = all.filter((e) => e.categoryId === category.id);
    if (category.archived && !mine.length) continue;
    const subs = childrenOf(category.id).map((sub) => {
      const list = mine.filter((e) => e.subcategoryId === sub.id);
      const limit = limits[sub.id];
      const monthly = Boolean(sub.monthly);
      const allowed = limit === undefined || share === undefined || monthly ? undefined : Math.round(limit * share);
      return { id: sub.id, name: sub.name, archived: sub.archived, list, spent: sum(list), limit, allowed, monthly };
    }).filter((sub) => !sub.archived || sub.list.length);
    const total = combine(subs, sum(mine));
    const loose = mine.filter((e) => !subs.some((s) => s.id === e.subcategoryId));
    if (loose.length) subs.push({ name: subs.length ? "No subcategory" : "Expenses", list: loose, spent: sum(loose) });
    rows.push({ id: category.id, name: category.name, subs, ...total });
  }
  const unknown = all.filter((e) => !findCategory(e.categoryId));
  if (unknown.length) {
    const spent = sum(unknown);
    rows.push({ name: "Uncategorised", spent, subs: [{ name: "Expenses", list: unknown, spent }] });
  }
  for (const row of rows) row.subs.sort(mostUrgentFirst);
  rows.sort(mostUrgentFirst);
  return { rows, total: combine(rows, sum(all)) };
}

// ---------- Screen ----------
function say(text, isError = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", isError);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, onClick, label) {
  const node = element("button", className, text);
  node.type = "button";
  if (label) node.setAttribute("aria-label", label);
  node.addEventListener("click", onClick);
  return node;
}

const percent = (part, whole) => {
  const value = whole ? (part / whole) * 100 : part ? 100 : 0;
  return value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;
};

// What one tracked line says, for both the screen and the shared picture.
// allowed is the amount that may be spent by today. It is undefined where a
// daily pace makes no sense: past months, and things paid once a month.
function describe({ spent, limit, allowed, monthly }) {
  if (limit === undefined) return { amount: formatMoney(spent), level: "none", status: "No limit set" };
  const result = {
    amount: `${formatMoney(spent)} of ${formatMoney(limit)}`,
    level: "ok",
    used: `${percent(spent, limit)} used`,
    fill: limit ? Math.min(1, spent / limit) : spent ? 1 : 0,
    pace: monthly ? "Paid once a month" : "",
  };
  if (allowed !== undefined) {
    result.mark = limit ? allowed / limit : 1;
    result.pace = `${percent(allowed, limit)} allowed by today`;
  }
  // Whole rupees are enough for the comparison with the daily allowance.
  const rupees = (paise) => formatMoney(Math.floor(paise / 100) * 100);
  if (spent > limit) {
    result.level = "over";
    result.status = `${formatMoney(spent - limit)} over the month's limit`;
  } else if (allowed === undefined) result.status = `${formatMoney(limit - spent)} left`;
  else if (spent - allowed >= 100) {
    result.level = "near";
    result.status = `${rupees(spent - allowed)} more than planned by today`;
  } else result.status = `On track: ${rupees(Math.max(0, allowed - spent))} available today`;
  return result;
}

const overLimitNote = (row) => {
  const over = row.subs.filter((s) => s.limit !== undefined && s.spent > s.limit);
  return over.length ? `Over limit: ${over.map((s) => s.name).join(", ")}` : "";
};

function trackLine(name, data, tag = "div", nameTag = "span") {
  const info = describe(data);
  const line = element(tag, info.level);
  const head = element("div", "track-head");
  head.append(element(nameTag, "", name), element("span", "", info.amount));
  line.append(head);
  if (info.level === "none") {
    line.append(element("div", "left", info.status));
    return line;
  }
  const bar = element("div", "bar");
  const fill = element("div", "fill");
  fill.style.width = `${info.fill * 100}%`;
  bar.append(fill);
  if (info.mark !== undefined) {
    const mark = element("div", "mark");
    mark.style.left = `${info.mark * 100}%`;
    bar.append(mark);
  }
  const scale = element("div", "scale");
  scale.append(element("span", "", info.used), element("span", "", info.pace));
  const note = element("div", "status");
  note.append(element("span", "", info.status));
  line.append(bar, scale, note);
  return line;
}

function renderMonthPicker(holder, month, min, max, onPick) {
  const back = button("‹", "", () => onPick(shiftMonth(month, -1)), "Previous month");
  const next = button("›", "", () => onPick(shiftMonth(month, 1)), "Next month");
  back.disabled = month <= min;
  next.disabled = month >= max;
  holder.replaceChildren(back, element("strong", "", monthName(month)), next);
}

function firstMonth() {
  return [thisMonth(), ...entriesByMonth.keys(), ...budgets.map((b) => b.month)].sort()[0];
}

function fillSelect(select, items, prompt) {
  const old = select.value;
  const first = element("option", "", prompt);
  first.value = "";
  select.replaceChildren(first, ...items.map((item) => {
    const option = element("option", "", item.name);
    option.value = item.id;
    return option;
  }));
  select.value = items.some((item) => item.id === old) ? old : "";
}

function renderAdd() {
  const mains = activeChildren(null);
  $("add-empty").hidden = mains.length > 0;
  $("add-form").hidden = mains.length === 0;
  fillSelect($("category"), mains, "Choose a category");
  renderSubcategories();
}

function renderSubcategories() {
  const categoryId = $("category").value;
  const subs = categoryId ? activeChildren(categoryId) : [];
  fillSelect($("subcategory"), subs, !categoryId ? "Choose a category first" : subs.length ? "Choose a subcategory" : "No subcategories");
  $("subcategory").disabled = subs.length === 0;
  if (subs.length === 1) $("subcategory").value = subs[0].id;
  renderAddStatus();
}

// The chosen subcategory's progress this month, shown under the Add button.
function renderAddStatus() {
  $("add-status").replaceChildren();
  const row = summarise(thisMonth()).rows.find((r) => r.id && r.id === $("category").value);
  if (!row) return;
  const sub = row.subs.find((s) => s.id && s.id === $("subcategory").value);
  const card = element("div", "card");
  if (sub) card.append(trackLine(`${sub.name} this month`, sub));
  else card.append(trackLine(`${row.name} this month`, row));
  $("add-status").append(card);
}

function renderTracker() {
  renderMonthPicker($("tracker-month"), trackerMonth, firstMonth(), thisMonth(), (m) => { trackerMonth = m; renderTracker(); });
  const open = new Set([...$("tracker").querySelectorAll("details[open]")].map((d) => d.dataset.key));
  const { rows, total } = summarise(trackerMonth);
  $("share").disabled = rows.length === 0;
  const overall = trackLine("Total spent", total);
  overall.classList.add("overall");
  $("tracker").replaceChildren(overall);
  if (!rows.length) $("tracker").append(element("p", "muted", "Create categories and they will be tracked here."));
  // Categories start closed. Tapping one shows its subcategories, and tapping
  // a subcategory shows its expenses. What is open stays open after a change.
  const expandable = (key, className, line) => {
    const details = element("details", className);
    details.dataset.key = key;
    details.open = open.has(key);
    details.append(line);
    return details;
  };
  for (const row of rows) {
    const line = trackLine(row.name, row, "summary", "h2");
    const over = overLimitNote(row);
    if (over) line.append(element("div", "over-note", over));
    const card = expandable(`category/${row.id || ""}`, "card", line);
    for (const sub of row.subs) {
      if (!sub.id && row.subs.length === 1) {
        // With no real subcategories there is nothing to choose: list the expenses.
        const holder = element("div", "sub");
        holder.append(...expenseRows(sub.list));
        card.append(holder);
        continue;
      }
      const holder = expandable(`sub/${row.id || ""}/${sub.id || ""}`, "sub", trackLine(sub.name, sub, "summary"));
      // The expenses are built only once they are looked at.
      let filled = false;
      const fill = () => {
        if (filled || !holder.open) return;
        filled = true;
        holder.append(...expenseRows(sub.list));
      };
      fill();
      holder.addEventListener("toggle", fill);
      card.append(holder);
    }
    if (!row.subs.length) card.append(element("p", "sub muted", "Nothing spent this month."));
    $("tracker").append(card);
  }
}

// Lists everything spent today. Earlier expenses are only counted, which keeps
// the screen short; they stay saved and are part of every total.
function expenseRows(list) {
  if (!list.length) return [element("p", "muted", "Nothing spent this month.")];
  const today = dayOf(new Date());
  const fromToday = list.filter((entry) => entryDay(entry) === today);
  const rows = fromToday.map((entry) => {
    const line = element("div", "expense");
    line.append(element("span", "", entry.note ? `Today · ${entry.note}` : "Today"),
      element("span", "", formatMoney(entry.amountPaise)),
      button("Edit", "edit-expense", () => openExpenseDialog(entry), `Edit ${formatMoney(entry.amountPaise)} from today`));
    return line;
  });
  const earlier = list.length - fromToday.length;
  const expenses = `expense${earlier === 1 ? "" : "s"}`;
  if (trackerMonth !== thisMonth()) rows.push(element("p", "shown", `${earlier} ${expenses} in ${monthName(trackerMonth)}`));
  else {
    if (!fromToday.length) rows.push(element("p", "shown", "No expenses today"));
    if (earlier) rows.push(element("p", "shown", `${earlier} earlier ${expenses} this month`));
  }
  return rows;
}

function renderLimits() {
  renderMonthPicker($("limits-month"), limitsMonth, firstMonth(), shiftMonth(thisMonth(), 12), (m) => { limitsMonth = m; renderLimits(); });
  const limits = limitsFor(limitsMonth);
  const mains = activeChildren(null);
  const totals = [];
  const open = new Set([...$("limits").querySelectorAll("details[open]")].map((d) => d.dataset.key));

  // Refreshes the category totals while typing, without rebuilding the boxes.
  const refreshNotes = () => {
    const now = limitsFor(limitsMonth);
    const source = budgetFor(limitsMonth);
    $("limits-note").textContent = !mains.length ? "Create categories first, then set their limits here."
      : source && source.month !== limitsMonth ? `Copied from ${monthName(source.month)}. Changes here apply from ${monthName(limitsMonth)}.`
      : "Tap a category to set limits on its subcategories. Saved as you type.";
    for (const { subs, output } of totals) {
      const total = subLimitSum(subs, now);
      output.textContent = total === undefined ? "No limit" : formatMoney(total);
    }
  };

  const limitLine = (item) => {
    const line = element("div", "line");
    const label = element("label", "", item.name);
    const box = element("div", "limit");
    const input = element("input");
    input.type = "text";
    input.inputMode = "decimal";
    input.maxLength = 16;
    input.placeholder = "None";
    input.id = `limit-${item.id}`;
    label.htmlFor = input.id;
    if (limits[item.id] !== undefined) input.value = formatMoney(limits[item.id]).replace("₹", "");
    const month = limitsMonth;
    input.addEventListener("input", () => {
      const text = input.value.trim();
      const paise = text ? parseAmount(text, true) : undefined;
      box.classList.toggle("invalid", paise === null);
      if (paise === null) { say("Enter a limit such as 5000. The last valid amount is kept.", true); return; }
      say("");
      saveLimit(month, item.id, paise);
      refreshNotes();
    });
    box.append(element("span", "", "₹"), input);
    line.append(label, box);
    return line;
  };

  $("limits").replaceChildren(...mains.map((category) => {
    const card = element("details", "card");
    card.dataset.key = category.id;
    card.open = open.has(category.id);
    const subs = activeChildren(category.id);
    const head = element("summary", "limit-head");
    const output = element("output", "category-total");
    head.append(element("h2", "", category.name), output);
    card.append(head, ...subs.map(limitLine));
    if (!subs.length) card.append(element("p", "left", "Add a subcategory to set a limit."));
    totals.push({ subs, output });
    return card;
  }));
  refreshNotes();
}

// A short list of categories. Tapping one shows its subcategories and closes
// the one that was open.
function renderCategories() {
  const mains = activeChildren(null);
  $("categories").hidden = mains.length === 0;
  $("categories-note").textContent = mains.length ? "Tap a category to see or edit what is inside."
    : "No categories yet. Tap Add to create one.";
  $("categories").replaceChildren(...mains.map((category) => {
    const subs = activeChildren(category.id);
    const group = element("details", "group");
    group.open = openCategory === category.id;
    const summary = element("summary");
    summary.append(element("span", "group-name", category.name), element("span", "count", String(subs.length)));
    group.append(summary);
    const row = (item, text) => {
      const edit = button("", "edit-row", () => openNameDialog({ item }), `Edit ${item.name}`);
      edit.append(element("span", "", text));
      if (item.monthly) edit.append(element("span", "count", "Once a month"));
      edit.append(element("span", "edit-word", "Edit"));
      return edit;
    };
    group.append(...subs.map((sub) => row(sub, sub.name)), row(category, `${category.name} (category)`));
    group.addEventListener("toggle", () => {
      if (group.open) {
        openCategory = category.id;
        for (const other of $("categories").children) if (other !== group) other.open = false;
      } else if (openCategory === category.id) openCategory = null;
    });
    return group;
  }));
}

function renderAbout() {
  let text = `Version ${self.APP_VERSION}`;
  if (firstUse) {
    const days = daysSince(firstUse);
    text += ` · First used ${formatDate(firstUse)} (${days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`})`;
  }
  $("about").textContent = text;
}

function render() {
  for (const name of ["add", "tracker", "limits", "categories"]) $(`view-${name}`).hidden = name !== view;
  ({ add: renderAdd, tracker: renderTracker, limits: renderLimits, categories: renderCategories })[view]();
}

function show(name) {
  view = name;
  for (const tab of document.querySelectorAll("nav button")) {
    if (tab.dataset.view === name) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  say("");
  catchUpWithToday();
  render();
  scrollTo(0, 0);
}

// Reads everything from storage: when the app opens and after an import. Other
// changes are saved first and then applied to what is already in memory.
async function loadAll() {
  const saved = await readAll();
  setEntries(saved.entries);
  ({ categories, budgets } = saved);
  await keepCurrentLimits();
  render();
}

// Gives the current month its own copy of carried-over limits, so that editing
// an older month later cannot change this one.
async function keepCurrentLimits() {
  const source = budgetFor(thisMonth());
  if (!source || source.month === thisMonth()) return;
  const copy = { month: thisMonth(), limits: { ...source.limits } };
  budgets.push(copy);
  await put("budgets", copy);
}

let storageKept = false;
async function askForPersistentStorage() {
  if (storageKept) return;
  let kept = false;
  try {
    if (navigator.storage && navigator.storage.persist) {
      kept = (await navigator.storage.persisted()) || (await navigator.storage.persist());
    }
  } catch { /* Not supported here: the line below says so. */ }
  storageKept = kept;
  $("storage").textContent = kept
    ? "Storage: protected on this device"
    : "Storage: not marked protected, so export a backup now and then";
}

// ---------- Clean up ----------
// The first day that is always kept: the same date two months ago. Where that
// month is shorter, its last day, so 30 April keeps everything from 28 February.
function firstKeptDay(today = new Date()) {
  const lastDay = new Date(today.getFullYear(), today.getMonth() - 1, 0).getDate();
  return dayOf(new Date(today.getFullYear(), today.getMonth() - 2, Math.min(today.getDate(), lastDay)));
}

// Checks the date of each stored expense again as it deletes, all in one
// transaction, so it either finishes completely or changes nothing.
const removeEntriesBefore = (day) => transact(["entries"], "readwrite", (tx) => {
  const request = tx.objectStore("entries").openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    if (entryDay(cursor.value) < day) cursor.delete();
    cursor.continue();
  };
});

let cleaning = false;
$("clean-up").addEventListener("click", async () => {
  if (cleaning) return;
  const day = firstKeptDay();
  const shownDay = formatDate(`${day}T12:00:00`);
  const old = entries.filter((entry) => entryDay(entry) < day);
  if (!old.length) { say(`Nothing to clean up. There are no expenses before ${shownDay}.`); return; }
  const count = `${old.length} expense${old.length === 1 ? "" : "s"}`;
  if (!confirm(`Delete ${count} from before ${shownDay}, ${formatMoney(sum(old))} in total?\n\n` +
    `Everything from ${shownDay} onwards is kept. This cannot be undone, so export a backup first if you may need them.`)) return;
  cleaning = true;
  try {
    await removeEntriesBefore(day);
    setEntries(entries.filter((entry) => entryDay(entry) >= day));
    render();
    say(`Deleted ${count} from before ${shownDay}.`);
  } catch (error) {
    console.error(error);
    say("The clean-up did not work. Nothing was deleted.", true);
  } finally {
    cleaning = false;
  }
});

// ---------- Tracker picture ----------
// Draws the whole tracker, however long, on one canvas. Always in light
// colours, so it reads well whatever mode the phone is in.
const INK = { page: "#f3f5f1", card: "#ffffff", text: "#17211c", muted: "#59665f", line: "#d9dfd9",
  ok: "#0c6650", near: "#8a5a00", over: "#b3261e", none: "#59665f" };
const PICTURE_WIDTH = 420;

function drawTracker(canvas, month, withSubs) {
  const { rows, total } = summarise(month);
  const ctx = canvas.getContext("2d");
  let painting = false; // the first pass only measures

  const text = (value, x, y, { size = 15, weight = 400, color = INK.text, right = false, max = 1000 } = {}) => {
    ctx.font = `${weight} ${size}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
    let shown = value;
    while (shown.length > 1 && ctx.measureText(shown).width > max) shown = `${shown.replace(/…$/, "").slice(0, -1)}…`;
    const width = ctx.measureText(shown).width;
    if (painting) {
      ctx.fillStyle = color;
      ctx.fillText(shown, right ? x - width : x, y);
    }
    return width;
  };
  const box = (x, y, w, h, radius, color, outline) => {
    if (!painting || w <= 0) return;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.min(radius, w / 2, h / 2));
    ctx.fillStyle = color;
    ctx.fill();
    if (outline) { ctx.strokeStyle = outline; ctx.lineWidth = 1; ctx.stroke(); }
  };

  // One tracked line from (x, y); returns the y below it.
  const drawLine = (name, data, x, y, w, { size, weight, small = false, note = "" }) => {
    const info = describe(data);
    const color = INK[info.level];
    const amount = text(info.amount, x + w, y + size, { size, weight, right: true });
    text(name, x, y + size, { size, weight, max: w - amount - 14 });
    y += size + 9;
    const fine = { size: 13, color: INK.muted };
    if (info.level === "none") {
      text(info.status, x, y + 11, fine);
      return y + 15;
    }
    const height = small ? 7 : 10;
    box(x, y, w, height, height / 2, INK.line);
    box(x, y, w * info.fill, height, height / 2, color);
    if (info.mark !== undefined) box(x + w * info.mark - 1.5, y - 3, 3, height + 6, 1.5, INK.text);
    y += height + 7;
    const status = { size: 13, weight: 600, color };
    if (small) { // percentage and result share one row
      const width = text(info.used, x, y + 11, fine);
      text(info.status, x + w, y + 11, { ...status, right: true, max: w - width - 12 });
      return y + 15;
    }
    text(info.used, x, y + 11, fine);
    text(info.pace, x + w, y + 11, { ...fine, right: true });
    text(info.status, x, y + 30, status);
    y += 34;
    if (note) {
      text(note, x, y + 13, { ...status, color: INK.over, max: w });
      y += 18;
    }
    return y;
  };

  const drawCard = (row, x, y, w) => {
    const pad = 14;
    const subs = withSubs ? row.subs.filter((s) => s.id && (s.spent || s.limit !== undefined)) : [];
    const loose = withSubs && subs.length ? row.subs.filter((s) => !s.id) : [];
    let bottom = drawLine(row.name, row, x + pad, y + pad, w - pad * 2,
      { size: 17, weight: 700, note: subs.length ? "" : overLimitNote(row) });
    for (const sub of [...subs, ...loose]) {
      box(x + pad + 10, bottom + 10, w - pad * 2 - 10, 1, 0, INK.line);
      bottom = drawLine(sub.name, sub, x + pad + 10, bottom + 20, w - pad * 2 - 10, { size: 15, weight: 400, small: true });
    }
    return bottom + pad;
  };

  const draw = () => {
    const x = 18;
    const w = PICTURE_WIDTH - x * 2;
    text(monthName(month), x, 40, { size: 24, weight: 700 });
    text(`My Spends, as of ${formatDate(new Date().toISOString())}`, x, 62, { size: 13, color: INK.muted });
    let y = drawLine("Total spent", total, x, 80, w, { size: 18, weight: 700 }) + 16;
    for (const row of rows) {
      const wasPainting = painting;
      painting = false;
      const bottom = drawCard(row, x, y, w);
      painting = wasPainting;
      box(x, y, w, bottom - y, 14, INK.card, INK.line);
      drawCard(row, x, y, w);
      y = bottom + 10;
    }
    return y + 8;
  };

  const height = Math.ceil(draw());
  // Sharp, but at most 8 million pixels (32 MB) so a long picture stays light.
  const scale = Math.min(3, Math.sqrt(8000000 / (PICTURE_WIDTH * height)));
  canvas.width = Math.floor(PICTURE_WIDTH * scale);
  canvas.height = Math.floor(height * scale);
  ctx.scale(scale, scale);
  painting = true;
  box(0, 0, PICTURE_WIDTH, height + 1, 0, INK.page);
  draw();
}

// Opens the Share sheet, or saves the file where sharing is not available.
async function shareFile(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return "shared";
    } catch (error) {
      if (error.name === "AbortError") return "cancelled";
    }
  }
  const link = element("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  return "saved";
}

// The picture is made before the button is tapped, because iPhone opens the
// Share sheet only directly after a tap.
let pictureFile = null;
let pictureJob = 0;
function makePicture() {
  const job = ++pictureJob;
  const withSubs = document.querySelector("input[name=detail]:checked").value === "all";
  const failed = (error) => {
    console.error(error);
    $("share-error").textContent = "The picture could not be made. Please try again.";
  };
  pictureFile = null;
  $("share-send").disabled = true;
  $("share-error").textContent = "";
  try {
    drawTracker($("picture"), trackerMonth, withSubs);
    $("picture").parentElement.scrollTop = 0;
    $("picture").toBlob((blob) => {
      if (job !== pictureJob) return; // a newer choice replaced this one
      if (!blob) { failed(new Error("Empty picture")); return; }
      pictureFile = new File([blob], `my-spends-${trackerMonth}.png`, { type: "image/png" });
      $("share-send").disabled = false;
    }, "image/png");
  } catch (error) { failed(error); }
}

// ---------- Actions ----------
$("share").addEventListener("click", () => { $("share-dialog").showModal(); makePicture(); });
for (const choice of document.querySelectorAll("input[name=detail]")) choice.addEventListener("change", makePicture);
$("share-cancel").addEventListener("click", () => $("share-dialog").close());
$("share-dialog").addEventListener("close", () => { // hand the picture's memory back
  pictureJob += 1;
  pictureFile = null;
  $("picture").width = 0;
  $("picture").height = 0;
});
$("share-send").addEventListener("click", async () => {
  if (!pictureFile) return;
  const result = await shareFile(pictureFile);
  if (result === "cancelled") return; // stay, so another choice can be made
  $("share-dialog").close();
  say(result === "shared" ? "Tracker picture shared." : "Tracker picture saved.");
});
for (const tab of document.querySelectorAll("nav button")) tab.addEventListener("click", () => show(tab.dataset.view));
$("category").addEventListener("change", () => { $("subcategory").value = ""; renderSubcategories(); });
$("subcategory").addEventListener("change", renderAddStatus);
$("go-categories").addEventListener("click", () => { show("categories"); openNameDialog(); });
$("new-category").addEventListener("click", () => openNameDialog());
$("parent").addEventListener("change", () => { $("name-error").textContent = ""; showMonthlyChoice(); });

// Only subcategories have limits, so only they can be "paid once a month".
function showMonthlyChoice() {
  $("monthly-field").hidden = editing.item ? !editing.item.parentId : !$("parent").value;
}

$("add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if ($("add").disabled) return;
  const category = findCategory($("category").value);
  if (!category) { say("Choose a category.", true); return; }
  const subcategory = findCategory($("subcategory").value);
  if (!subcategory && activeChildren(category.id).length) { say("Choose a subcategory.", true); return; }
  const amountPaise = parseAmount($("amount").value);
  if (amountPaise === null) {
    say("Enter an amount above ₹0, such as 250 or 99.50.", true);
    $("amount").focus();
    return;
  }
  $("add").disabled = true;
  try {
    const entry = {
      id: crypto.randomUUID(),
      amountPaise,
      categoryId: category.id,
      subcategoryId: subcategory ? subcategory.id : null,
      date: dayOf(new Date()), // recorded automatically; no time is kept
      order: lastOrder + 1, // keeps same-day entries in sequence
    };
    await put("entries", entry);
    includeEntry(entry);
    $("amount").value = "";
    document.activeElement.blur(); // closes the keypad
    render();
    say(`Added ${formatMoney(amountPaise)} to ${subcategory ? subcategory.name : category.name}.`);
    askForPersistentStorage();
  } catch (error) {
    console.error(error);
    say("That could not be saved. Close the app, open it again and retry.", true);
  } finally {
    $("add").disabled = false;
  }
});

// The edit screen for one saved expense.
let editedEntry = null;
let savingExpense = false;

function openExpenseDialog(entry) {
  editedEntry = entry;
  const current = findCategory(entry.categoryId);
  fillExpenseSelect($("expense-category"), activeChildren(null), current, "Uncategorised");
  fillExpenseSubcategories();
  $("expense-amount").value = formatMoney(entry.amountPaise).replace("₹", "");
  $("expense-date").value = entryDay(entry);
  $("expense-date").max = dayOf(new Date());
  $("expense-error").textContent = "";
  $("expense-dialog").showModal();
}

// Offers the current choices, plus where the expense is now even if that has
// been deleted, so that correcting an amount never forces a move.
function fillExpenseSelect(select, items, current, emptyLabel) {
  const options = items.map((item) => new Option(item.name, item.id));
  if (current && !items.includes(current)) options.unshift(new Option(`${current.name} (deleted)`, current.id));
  if (!current) options.unshift(new Option(emptyLabel, ""));
  select.replaceChildren(...options);
  select.value = current ? current.id : "";
}

function fillExpenseSubcategories() {
  const categoryId = $("expense-category").value;
  const subs = categoryId ? activeChildren(categoryId) : [];
  const unmoved = categoryId === (findCategory(editedEntry.categoryId) ? editedEntry.categoryId : "");
  const current = unmoved ? findCategory(editedEntry.subcategoryId) : undefined;
  const emptyLabel = unmoved || !subs.length ? "No subcategory" : "Choose a subcategory";
  fillExpenseSelect($("expense-subcategory"), subs, current, emptyLabel);
  $("expense-subcategory").disabled = $("expense-subcategory").options.length < 2;
  if (!unmoved && subs.length === 1) $("expense-subcategory").value = subs[0].id;
}

// The edited expense, or a message saying what has to be corrected.
function readExpenseForm() {
  const category = findCategory($("expense-category").value);
  const subcategory = findCategory($("expense-subcategory").value);
  const unmoved = !category || category.id === editedEntry.categoryId;
  if (!unmoved && !subcategory && activeChildren(category.id).length) return "Choose a subcategory.";
  const amountPaise = parseAmount($("expense-amount").value);
  if (amountPaise === null) return "Enter an amount above ₹0, such as 250 or 99.50.";
  const date = $("expense-date").value;
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) return "Choose a date.";
  if (date > dayOf(new Date())) return "The date cannot be in the future.";
  return {
    ...editedEntry,
    amountPaise,
    date,
    categoryId: category ? category.id : editedEntry.categoryId,
    subcategoryId: subcategory ? subcategory.id : unmoved ? editedEntry.subcategoryId : null,
  };
}

$("expense-category").addEventListener("change", fillExpenseSubcategories);
$("expense-cancel").addEventListener("click", () => $("expense-dialog").close());
$("expense-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (savingExpense) return;
  const updated = readExpenseForm();
  if (typeof updated === "string") { $("expense-error").textContent = updated; return; }
  savingExpense = true;
  try {
    await put("entries", updated);
    dropEntry(editedEntry);
    includeEntry(updated);
    $("expense-dialog").close();
    render();
    const place = findCategory(updated.subcategoryId) || findCategory(updated.categoryId);
    say(`Saved ${formatMoney(updated.amountPaise)}${place ? ` in ${place.name}` : ""}, ${formatDate(`${updated.date}T12:00:00`)}.`);
  } catch (error) {
    console.error(error);
    $("expense-error").textContent = "That could not be saved. Please try again.";
  } finally {
    savingExpense = false;
  }
});

$("expense-delete").addEventListener("click", async () => {
  if (savingExpense) return;
  const entry = editedEntry;
  if (!confirm(`Delete this ${formatMoney(entry.amountPaise)} expense?`)) return;
  savingExpense = true;
  try {
    await removeRecord("entries", entry.id);
    dropEntry(entry);
    $("expense-dialog").close();
    render();
    say(`Deleted ${formatMoney(entry.amountPaise)}.`);
  } catch (error) {
    console.error(error);
    $("expense-error").textContent = "That could not be deleted. Please try again.";
  } finally {
    savingExpense = false;
  }
});

function saveLimit(month, id, paise) {
  let budget = budgets.find((b) => b.month === month);
  if (!budget) {
    budget = { month, limits: { ...limitsFor(month) } };
    budgets.push(budget);
  }
  if (paise === undefined) delete budget.limits[id];
  else budget.limits[id] = paise;
  put("budgets", budget).catch((error) => {
    console.error(error);
    say("That limit could not be saved. Please try again.", true);
  });
}

// One dialog creates, renames and deletes categories and subcategories.
let editing = {};
let savingName = false; // stops a double tap from saving twice
function openNameDialog({ item = null } = {}) {
  editing = { item };
  $("name-title").textContent = item ? `Edit ${item.name}` : "Add";
  $("parent-field").hidden = Boolean(item);
  $("parent").replaceChildren(new Option("New category", ""),
    ...activeChildren(null).map((c) => new Option(`Subcategory in ${c.name}`, c.id)));
  // Starts on the category that is expanded, since that is the likely target.
  $("parent").value = activeChildren(null).some((c) => c.id === openCategory) ? openCategory : "";
  $("name").value = item ? item.name : "";
  $("name-error").textContent = "";
  $("name-delete").hidden = !item;
  $("monthly").checked = Boolean(item && item.monthly);
  showMonthlyChoice();
  $("name-dialog").showModal();
  if (item || !$("parent").options[1]) $("name").focus();
}
$("name-cancel").addEventListener("click", () => $("name-dialog").close());

$("name-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (savingName) return;
  const name = $("name").value.trim().replace(/\s+/g, " ");
  const { item } = editing;
  const parentId = item ? item.parentId : $("parent").value || null;
  const same = childrenOf(parentId).find((c) => c.name.toLowerCase() === name.toLowerCase() && c !== item);
  if (!name) { $("name-error").textContent = "Enter a name."; return; }
  if (same && !same.archived) { $("name-error").textContent = `${same.name} already exists.`; return; }
  if (same && item) { $("name-error").textContent = `A deleted ${same.name} still has expenses. Choose another name.`; return; }
  savingName = true;
  try {
    // Creating a deleted name again brings it back with its past expenses.
    const monthly = Boolean(parentId) && $("monthly").checked;
    const record = item ? { ...item, name, monthly } : same ? { ...same, name, monthly, archived: false }
      : { id: crypto.randomUUID(), name, parentId, archived: false, monthly };
    await put("categories", record);
    categories = [...categories.filter((c) => c.id !== record.id), record];
    openCategory = parentId || record.id; // show the result
    $("name-dialog").close();
    render();
    say(`Saved ${name}.`);
  } catch (error) {
    console.error(error);
    $("name-error").textContent = "That could not be saved. Please try again.";
  } finally {
    savingName = false;
  }
});

// Unused ones are removed. Ones with expenses are only hidden, so that past
// months and later reports stay correct.
$("name-delete").addEventListener("click", async () => {
  if (savingName) return;
  const { item } = editing;
  const group = [item, ...childrenOf(item.id)];
  const usedIds = new Set(entries.flatMap((e) => [e.categoryId, e.subcategoryId]));
  const used = (c) => usedIds.has(c.id);
  const extra = group.length > 1 ? " and its subcategories" : "";
  const kept = group.some(used) ? " Past expenses stay in the tracker." : "";
  if (!confirm(`Delete ${item.name}${extra}?${kept}`)) return;
  savingName = true;
  const hidden = group.filter(used).map((c) => ({ ...c, archived: true }));
  try {
    await transact(["categories"], "readwrite", (tx) => {
      const store = tx.objectStore("categories");
      for (const c of group) if (!used(c)) store.delete(c.id);
      for (const c of hidden) store.put(c);
    });
    categories = [...categories.filter((c) => !group.some((g) => g.id === c.id)), ...hidden];
    $("name-dialog").close();
    render();
    say(`Deleted ${item.name}.`);
  } catch (error) {
    console.error(error);
    $("name-error").textContent = "That could not be deleted. Please try again.";
  } finally {
    savingName = false;
  }
});

$("export").addEventListener("click", async () => {
  const now = new Date();
  const day = dayOf(now);
  const backup = { app: "my-spends", format: 2, appVersion: self.APP_VERSION, exportedAt: now.toISOString(), firstUse, categories, budgets, entries };
  const file = new File([JSON.stringify(backup)], `my-spends-backup-${day}.json`, { type: "application/json" });

  // On iPhone this opens the Share sheet, where "Save to Files" keeps the backup.
  say({ shared: "Backup shared.", cancelled: "Export cancelled.", saved: "Backup file created." }[await shareFile(file)]);
});

// Checks the whole file before anything is saved. Format 1 is from version 1.
function readBackup(text) {
  const data = JSON.parse(text);
  const check = (ok, what) => { if (!ok) throw new Error(`Backup problem: ${what}`); };
  check(data && data.app === "my-spends" && [1, 2].includes(data.format) && Array.isArray(data.entries), "not a My Spends backup");
  const isId = (v) => typeof v === "string" && v !== "";
  const isIdOrNone = (v) => v === undefined || v === null || isId(v);
  const isMoney = (v, min) => Number.isSafeInteger(v) && v >= min && v <= MAX_PAISE;
  const backup = { entries: data.entries, categories: data.categories || [], budgets: data.budgets || [] };
  check(Array.isArray(backup.categories) && Array.isArray(backup.budgets), "lists");
  const parents = new Set();
  for (const c of backup.categories) {
    check(c && isId(c.id) && typeof c.name === "string" && c.name.trim() && (c.parentId === null || isId(c.parentId)), "category");
    if (c.parentId === null) parents.add(c.id);
  }
  for (const c of backup.categories) check(c.parentId === null || parents.has(c.parentId), "subcategory");
  for (const b of backup.budgets) {
    check(b && /^\d{4}-(0[1-9]|1[0-2])$/.test(b.month) && b.limits && typeof b.limits === "object" &&
      Object.values(b.limits).every((v) => isMoney(v, 0)), "limits");
  }
  for (const e of backup.entries) {
    check(e && isId(e.id) && isMoney(e.amountPaise, 1) && isIdOrNone(e.categoryId) && isIdOrNone(e.subcategoryId), "expense");
    check(e.date === undefined ? !Number.isNaN(Date.parse(e.createdAt))
      : /^\d{4}-\d\d-\d\d$/.test(e.date) && !Number.isNaN(Date.parse(e.date)), "expense date");
  }
  return backup;
}

// Adds what is missing and never overwrites what is here. A category with the
// same name as an existing one is joined to it instead of duplicated.
async function mergeBackup(backup) {
  const sameId = new Map();
  const newCategories = [];
  const ordered = [...backup.categories].sort((a, b) => (a.parentId ? 1 : 0) - (b.parentId ? 1 : 0));
  for (const c of ordered) {
    const parentId = c.parentId && sameId.get(c.parentId);
    const match = findCategory(c.id) || [...categories, ...newCategories]
      .find((x) => x.parentId === parentId && x.name.toLowerCase() === c.name.toLowerCase());
    sameId.set(c.id, match ? match.id : c.id);
    if (!match) newCategories.push({ id: c.id, name: c.name, parentId, archived: Boolean(c.archived), monthly: Boolean(c.monthly) });
  }
  const mapped = (id) => (id ? sameId.get(id) || id : null);
  const known = new Set(entries.map((e) => e.id));
  const newEntries = [];
  for (const e of backup.entries) {
    if (known.has(e.id)) continue;
    known.add(e.id);
    newEntries.push({ ...e, categoryId: mapped(e.categoryId), subcategoryId: mapped(e.subcategoryId) });
  }
  const newBudgets = backup.budgets.filter((b) => !budgets.some((x) => x.month === b.month))
    .map((b) => ({ month: b.month, limits: Object.fromEntries(Object.entries(b.limits).map(([id, v]) => [mapped(id), v])) }));
  await putAll({ categories: newCategories, budgets: newBudgets, entries: newEntries });
  return newEntries.length;
}

$("import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", async () => {
  const file = $("import-file").files[0];
  if (!file) return;
  let backup;
  try {
    backup = readBackup(await file.text());
  } catch (error) {
    console.warn(error);
    say("That file is not a valid My Spends backup. Nothing was changed.", true);
    return;
  } finally {
    $("import-file").value = ""; // lets the same file be chosen again
  }
  try {
    const added = await mergeBackup(backup);
    await loadAll();
    say(`Import done: ${added} expenses added, ${backup.entries.length - added} already here.`);
  } catch (error) {
    console.error(error);
    say("The import could not be saved. Please try again.", true);
  }
});

// ---------- Offline use and updates ----------
async function startOffline() {
  if (!("serviceWorker" in navigator)) return;
  let reloading = false;
  const offerUpdate = (worker) => {
    $("update").hidden = false;
    $("update").onclick = () => {
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!reloading) { reloading = true; location.reload(); }
      });
      worker.postMessage("use-new-version");
    };
  };
  try {
    const registration = await navigator.serviceWorker.register("sw.js", { updateViaCache: "none" });
    if (registration.waiting && navigator.serviceWorker.controller) offerUpdate(registration.waiting);
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) offerUpdate(worker);
      });
    });
    // Opening the app checks for an update. If it then stays open in the
    // background, check again on return, but at most once an hour.
    let checkedAt = Date.now();
    document.addEventListener("visibilitychange", () => {
      if (document.hidden || Date.now() - checkedAt < 3600000) return;
      checkedAt = Date.now();
      registration.update().catch(() => {}); // fails quietly offline
    });
  } catch (error) {
    console.error("Offline setup failed", error);
  }
}

// On a new day the daily allowance has grown, and a new month may have begun.
function catchUpWithToday() {
  if (dayOf(new Date()) === knownDay) return false;
  knownDay = dayOf(new Date());
  if (trackerMonth === knownMonth) trackerMonth = thisMonth();
  if (limitsMonth < thisMonth()) limitsMonth = thisMonth();
  knownMonth = thisMonth();
  keepCurrentLimits().catch(console.error);
  return true;
}

function onReturn() {
  if (document.hidden) return;
  renderAbout();
  if (catchUpWithToday()) render();
}

async function start() {
  const installed = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  $("install-hint").hidden = installed || !("standalone" in navigator);
  renderAbout();
  startOffline();
  for (const id of ["export", "import", "clean-up", "new-category"]) $(id).disabled = true; // until the saved data is loaded
  $("add-form").hidden = true;
  try {
    await loadAll();
    firstUse = await getFirstUse();
    renderAbout();
    for (const id of ["export", "import", "clean-up", "new-category"]) $(id).disabled = false;
    document.addEventListener("visibilitychange", onReturn);
  } catch (error) {
    console.error(error);
    say("Saved data could not be opened. Close the app and open it again.", true);
  }
  askForPersistentStorage();
}
start();
