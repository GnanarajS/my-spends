"use strict";

// ---------- Saved data ----------
// IndexedDB is separate from the offline file cache in sw.js, so publishing a
// new version never touches it. If a later version needs a new store, raise
// DB_VERSION and ADD to onupgradeneeded. Never delete a store or rename DB_NAME.
const DB_NAME = "my-spends";
const DB_VERSION = 1;
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("entries")) db.createObjectStore("entries", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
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

const readEntries = () => transact(["entries"], "readonly", (tx, out) => {
  const request = tx.objectStore("entries").getAll();
  request.onsuccess = () => { out.value = request.result; };
});

const saveEntry = (entry) => transact(["entries"], "readwrite", (tx) => {
  tx.objectStore("entries").put(entry);
});

const removeEntry = (id) => transact(["entries"], "readwrite", (tx) => {
  tx.objectStore("entries").delete(id);
});

// Adds entries whose id is not already saved; existing entries stay untouched.
const mergeEntries = (incoming) => transact(["entries"], "readwrite", (tx, out) => {
  const store = tx.objectStore("entries");
  const request = store.getAllKeys();
  request.onsuccess = () => {
    const known = new Set(request.result);
    out.value = 0;
    for (const entry of incoming) {
      if (known.has(entry.id)) continue;
      known.add(entry.id);
      store.put(entry);
      out.value += 1;
    }
  };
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

function parseAmount(text) {
  let value = text.replace(/[₹\s]/g, "");
  if (/^\d+,\d{1,2}$/.test(value)) value = value.replace(",", "."); // 12,50 keypad
  else if (/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d{0,2})?$/.test(value)) value = value.replace(/,/g, "");
  const match = /^(\d*)(?:\.(\d{0,2}))?$/.exec(value);
  if (!match || !(match[1] || match[2])) return null;
  const paise = Number(match[1] || 0) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return paise > 0 && paise <= MAX_PAISE ? paise : null;
}

function formatMoney(paise) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: paise % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(paise / 100);
}

const formatDate = (iso) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const formatTime = (iso) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

function daysSince(iso) {
  const start = new Date(iso);
  const now = new Date();
  return Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
    Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86400000);
}

// ---------- Screen ----------
const $ = (id) => document.getElementById(id);
let entries = [];
let firstUse = null;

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

function render() {
  $("total").textContent = formatMoney(entries.reduce((sum, e) => sum + e.amountPaise, 0));
  $("empty").hidden = entries.length > 0;
  $("entries").replaceChildren(...entries.map((entry) => {
    const row = element("li");
    const detail = element("div", "detail");
    if (entry.note) detail.append(element("span", "", entry.note));
    const time = element("time", "", `${formatDate(entry.createdAt)}, ${formatTime(entry.createdAt)}`);
    time.dateTime = entry.createdAt;
    detail.append(time);
    const remove = element("button", "delete", "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete ${formatMoney(entry.amountPaise)} ${entry.note}`.trim());
    remove.addEventListener("click", () => onDelete(entry));
    row.append(detail, element("span", "value", formatMoney(entry.amountPaise)), remove);
    return row;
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

async function refresh() {
  const saved = await readEntries();
  entries = saved.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  render();
}

async function askForPersistentStorage() {
  let kept = false;
  try {
    if (navigator.storage && navigator.storage.persist) {
      kept = (await navigator.storage.persisted()) || (await navigator.storage.persist());
    }
  } catch { /* Not supported here: the line below says so. */ }
  $("storage").textContent = kept
    ? "Storage: protected on this device"
    : "Storage: not marked protected, so export a backup now and then";
}

// ---------- Actions ----------
$("add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if ($("add").disabled) return;
  const amountPaise = parseAmount($("amount").value);
  if (amountPaise === null) {
    say("Enter an amount above ₹0, such as 250 or 99.50.", true);
    $("amount").focus();
    return;
  }
  $("add").disabled = true;
  try {
    await saveEntry({
      id: crypto.randomUUID(),
      amountPaise,
      note: $("note").value.trim(),
      createdAt: new Date().toISOString(),
    });
    $("add-form").reset();
    document.activeElement.blur(); // closes the keypad so the list is visible
    await refresh();
    say(`Added ${formatMoney(amountPaise)}.`);
    askForPersistentStorage();
  } catch (error) {
    console.error(error);
    say("That could not be saved. Close the app, open it again and retry.", true);
  } finally {
    $("add").disabled = false;
  }
});

async function onDelete(entry) {
  const label = formatMoney(entry.amountPaise) + (entry.note ? ` (${entry.note})` : "");
  if (!confirm(`Delete ${label}?`)) return;
  try {
    await removeEntry(entry.id);
    await refresh();
    say(`Deleted ${label}.`);
  } catch (error) {
    console.error(error);
    say("That could not be deleted. Please try again.", true);
  }
}

$("export").addEventListener("click", async () => {
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  const backup = { app: "my-spends", format: 1, appVersion: self.APP_VERSION, exportedAt: now.toISOString(), firstUse, entries };
  const file = new File([JSON.stringify(backup, null, 2)], `my-spends-backup-${day}.json`, { type: "application/json" });

  // On iPhone this opens the Share sheet, where "Save to Files" keeps the backup.
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      say("Backup shared.");
      return;
    } catch (error) {
      if (error.name === "AbortError") { say("Export cancelled."); return; }
    }
  }
  const link = element("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  say("Backup file created.");
});

// Checks the whole file before anything is saved.
function readBackup(text) {
  const data = JSON.parse(text);
  if (!data || data.app !== "my-spends" || data.format !== 1 || !Array.isArray(data.entries)) throw new Error("Not a My Spends backup");
  return data.entries.map((e) => {
    const valid = e && typeof e.id === "string" && e.id &&
      Number.isSafeInteger(e.amountPaise) && e.amountPaise > 0 && e.amountPaise <= MAX_PAISE &&
      typeof e.createdAt === "string" && !Number.isNaN(Date.parse(e.createdAt));
    if (!valid) throw new Error("Backup has a damaged entry");
    return { ...e, note: typeof e.note === "string" ? e.note : "" };
  });
}

$("import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", async () => {
  const file = $("import-file").files[0];
  if (!file) return;
  let incoming;
  try {
    incoming = readBackup(await file.text());
  } catch (error) {
    console.warn(error);
    say("That file is not a valid My Spends backup. Nothing was changed.", true);
    return;
  } finally {
    $("import-file").value = ""; // lets the same file be chosen again
  }
  try {
    const added = await mergeEntries(incoming);
    await refresh();
    say(`Import done: ${added} added, ${incoming.length - added} already here.`);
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
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) registration.update().catch(() => {}); // fails quietly offline
    });
  } catch (error) {
    console.error("Offline setup failed", error);
  }
}

async function start() {
  const installed = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  $("install-hint").hidden = installed || !("standalone" in navigator);
  renderAbout();
  startOffline();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) renderAbout(); });
  $("export").disabled = true; // never export before the saved data is loaded
  try {
    await refresh();
    firstUse = await getFirstUse();
    renderAbout();
    $("export").disabled = false;
  } catch (error) {
    console.error(error);
    say("Saved data could not be opened. Close the app and open it again.", true);
  }
  askForPersistentStorage();
}
start();
