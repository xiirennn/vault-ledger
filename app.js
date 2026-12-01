/* ============================================================
   app.js — Vault Ledger UI logic
   ------------------------------------------------------------
   Accounts: username + password, stored in your own GitHub repo.
   The vault file is located by a hash of the username; its
   contents are AES-256-GCM ciphertext. Reads are public (the
   file is ciphertext); writes use a fine-grained GitHub token
   stored per device. Only ciphertext ever leaves the device.
   ============================================================ */
import {
  vaultIdForUsername,
  buildVault, unwrapVault, rewrapVault, encryptJSON, decryptJSON,
} from "./crypto.js";
import {
  loadVault, pushVault, testToken,
  hasToken, setToken, clearToken,
  SyncError, TokenError,
} from "./sync.js";
import { scanReceipt } from "./ocr.js";
import { exportPDF } from "./pdf.js";
import { CONFIGURED, GITHUB } from "./config.js";

/* ---------------- constants ---------------- */
const CATEGORIES = [
  { id: "food",          name: "FOOD",          color: "#34d399" },
  { id: "transport",     name: "TRANSPORT",     color: "#22d3ee" },
  { id: "housing",       name: "HOUSING",       color: "#6c85ec" },
  { id: "utilities",     name: "UTILITIES",     color: "#e879f9" },
  { id: "shopping",      name: "SHOPPING",      color: "#fbbf24" },
  { id: "health",        name: "HEALTH",        color: "#f87171" },
  { id: "entertainment", name: "ENTERTAINMENT", color: "#a3e635" },
  { id: "other",         name: "OTHER",         color: "#8b9bb8" },
];
const AUTO_LOCK_MS = 5 * 60 * 1000;
const MIN_PASSWORD = 10;
const USERNAME_RE = /^[a-z0-9_.-]{3,20}$/i;

/* ---------------- state ---------------- */
let dek = null;            // CryptoKey while unlocked
let dekRaw = null;         // raw bytes (needed for rewrap)
let record = null;         // full vault record (ciphertext fields)
let data = null;           // decrypted { budget, currency, expenses, recurring }
let username = null;
let vaultId = null;
let mode = "sync";         // "sync" (token present) | "local" (no token / no network)
let monthCursor = currentMonth();
let idleTimer = null;
let pendingAuth = null;    // { username, password } during account creation

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

const $ = (id) => document.getElementById(id);

function fmt(amount) {
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency", currency: data?.currency || "USD",
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)}`;
  }
}
function uid() {
  return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2);
}
function ordinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/* ---------------- local cache (ciphertext only) ---------------- */
const cacheKey = (id) => `vl:cache:${id}`;
function cacheRecord() { localStorage.setItem(cacheKey(vaultId), JSON.stringify(record)); }
function readCache(id) {
  const raw = localStorage.getItem(cacheKey(id));
  return raw ? JSON.parse(raw) : null;
}

/* ============================================================
   AUTH SCREEN FLOWS
   ============================================================ */
const lockViews = ["view-unlock", "view-recovery", "view-setup", "view-reveal", "view-reset"];
function showLockView(id) {
  lockViews.forEach((v) => { $(v).hidden = v !== id; });
  $("lock-screen").style.display = "flex";
  $("app").hidden = true;
  const first = $(id).querySelector("input, button");
  if (first) first.focus();
}
function lockError(el, msg) {
  el.textContent = msg;
  el.hidden = false;
  const panel = el.closest(".lock-panel");
  panel.classList.remove("shake");
  void panel.offsetWidth;
  panel.classList.add("shake");
}
function setBusy(btn, busy, label) {
  btn.disabled = busy;
  btn.textContent = busy ? label : btn.dataset.label;
}
for (const b of document.querySelectorAll(".btn")) b.dataset.label = b.textContent;

/* ---------- sign in / create account ---------- */
$("unlock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const user = $("unlock-username").value.trim();
  const password = $("unlock-password").value;
  $("unlock-password").value = "";
  $("unlock-error").hidden = true;

  if (!CONFIGURED) return lockError($("unlock-error"), "App not configured — config.js is missing the GitHub owner/repo.");
  if (!USERNAME_RE.test(user)) return lockError($("unlock-error"), "Usernames are 3–20 letters, numbers, dots, dashes or underscores.");

  const btn = $("unlock-btn");
  setBusy(btn, true, "DECRYPTING…");
  try {
    await loginOrCreate(user, password);
  } catch (err) {
    lockError($("unlock-error"), friendlyError(err));
  } finally {
    setBusy(btn, false);
  }
});

async function loginOrCreate(user, password) {
  const id = await vaultIdForUsername(user);

  // anyone may READ the ciphertext file (it's useless without the password)
  let remote = null, fetchFailed = false;
  try {
    remote = await loadVault(id);
  } catch {
    fetchFailed = true;
  }

  if (fetchFailed) {
    // no network → this device's cached copy, if any
    const cached = readCache(id);
    if (!cached) return lockError($("unlock-error"), "Can't reach GitHub and no cached vault on this device.");
    return finishLogin(cached, id, user, password, "password", null);
  }

  if (remote) {
    // existing account: password must unwrap the vault
    const un = await unwrapVault(remote.record, password, "password");
    if (!un) return lockError($("unlock-error"), "Wrong password.");
    return finishLogin(remote.record, id, user, password, "password", un);
  }

  // no vault file → maybe created on this device but never pushed
  const cached = readCache(id);
  if (cached) {
    const un = await unwrapVault(cached, password, "password");
    if (!un) return lockError($("unlock-error"), "Wrong password.");
    return finishLogin(cached, id, user, password, "password", un);
  }

  // truly new username → create account
  if (password.length < MIN_PASSWORD) {
    return lockError($("unlock-error"), `New accounts need at least ${MIN_PASSWORD} characters.`);
  }
  pendingAuth = { username: user, password, vaultId: id };
  $("setup-username-display").textContent = `"${user}"`;
  $("setup-password2").value = "";
  $("setup-error").hidden = true;
  showLockView("view-setup");
}

async function finishLogin(rec, id, user, secret, kind, unwrapped) {
  const un = unwrapped || await unwrapVault(rec, secret, kind);
  if (!un) {
    const el = kind === "recovery" ? $("recovery-error") : $("unlock-error");
    return lockError(el, kind === "recovery" ? "Recovery key not recognized." : "Wrong password.");
  }
  dek = un.dek;
  dekRaw = un.dekRaw;
  record = rec;
  vaultId = id;
  username = user;
  data = await decryptJSON(dek, record.data);
  if (!data.recurring) data.recurring = [];
  mode = hasToken() ? "sync" : "local";
  cacheRecord();

  // apply any due recurring expenses
  if (applyRecurring()) await persist();
  enterApp();
}

/* ---------- new account: confirm password → create ---------- */
$("setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingAuth) return;
  const p2 = $("setup-password2").value;
  if (p2 !== pendingAuth.password) {
    return lockError($("setup-error"), "Passwords do not match.");
  }

  const initial = { budget: 0, currency: "USD", expenses: [], recurring: [] };
  const built = await buildVault(pendingAuth.password, initial);

  dek = built.dek;
  dekRaw = built.dekRaw;
  record = built.record;
  vaultId = pendingAuth.vaultId;
  username = pendingAuth.username;
  data = initial;
  mode = hasToken() ? "sync" : "local";
  try {
    if (mode === "sync") await pushVault(vaultId, record);
    cacheRecord();
  } catch (err) {
    return lockError($("setup-error"), friendlyError(err));
  }

  $("recovery-display").textContent = built.recoveryKey;
  $("reveal-confirm").checked = false;
  $("reveal-done").disabled = true;
  showLockView("view-reveal");
});
$("setup-back").addEventListener("click", () => { pendingAuth = null; showLockView("view-unlock"); });

/* ---------- recovery: username + recovery key → reset password ---------- */
$("recovery-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const user = $("recovery-username").value.trim();
  const key = $("recovery-key").value;
  $("recovery-key").value = "";
  if (!CONFIGURED) return lockError($("recovery-error"), "App not configured.");

  const id = await vaultIdForUsername(user);
  let rec = null;
  try {
    const remote = await loadVault(id);
    rec = remote ? remote.record : null;
  } catch { rec = readCache(id); }
  if (!rec) return lockError($("recovery-error"), "No account found for that username.");

  const un = await unwrapVault(rec, key, "recovery");
  if (!un) return lockError($("recovery-error"), "Recovery key not recognized.");

  // recovery key unwraps the data key → that unlocks the account too
  pendingRecovery = { user, id, rec, un };
  $("rp-password").value = "";
  $("rp-password2").value = "";
  $("reset-error").hidden = true;
  showLockView("view-reset");
});

let pendingRecovery = null;
$("reset-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingRecovery) return;
  const p1 = $("rp-password").value;
  const p2 = $("rp-password2").value;
  if (p1.length < MIN_PASSWORD) return lockError($("reset-error"), `Password must be at least ${MIN_PASSWORD} characters.`);
  if (p1 !== p2) return lockError($("reset-error"), "Passwords do not match.");

  const { user, id, rec: oldRec, un } = pendingRecovery;
  const rec = await rewrapVault(oldRec, un.dekRaw, p1);
  dek = un.dek;
  dekRaw = un.dekRaw;
  record = rec;
  vaultId = id;
  username = user;
  data = await decryptJSON(dek, rec.data);
  if (!data.recurring) data.recurring = [];
  mode = hasToken() ? "sync" : "local";
  try {
    if (mode === "sync") await pushVault(id, rec);
    cacheRecord();
  } catch (err) {
    return lockError($("reset-error"), friendlyError(err));
  }
  pendingRecovery = null;
  if (applyRecurring()) await persist();
  enterApp();
});

$("back-to-password").addEventListener("click", () => showLockView("view-unlock"));
$("show-recovery").addEventListener("click", () => showLockView("view-recovery"));

/* ---------- recovery-key reveal ---------- */
$("copy-recovery").addEventListener("click", async () => {
  const text = $("recovery-display").textContent;
  try {
    await navigator.clipboard.writeText(text);
    $("copy-recovery").textContent = "COPIED";
    setTimeout(() => { $("copy-recovery").textContent = "COPY"; }, 1500);
  } catch {
    const range = document.createRange();
    range.selectNodeContents($("recovery-display"));
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
});
$("download-recovery").addEventListener("click", () => {
  const text = [
    "VAULT LEDGER — RECOVERY KEY",
    "Keep this file safe. Anyone with this key and your username can reset your password and read your data.",
    "",
    $("recovery-display").textContent,
  ].join("\n");
  const blob = new Blob([text], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "vault-ledger-recovery-key.txt";
  a.click();
  URL.revokeObjectURL(a.href);
});
$("reveal-confirm").addEventListener("change", (e) => {
  $("reveal-done").disabled = !e.target.checked;
});
$("reveal-done").addEventListener("click", () => enterApp());

function friendlyError(err) {
  if (err instanceof TokenError) return "Token problem: " + err.message;
  if (err instanceof SyncError) return "GitHub sync failed: " + err.message;
  return err?.message || "Something went wrong. Try again.";
}

/* ============================================================
   APP SHELL
   ============================================================ */
function enterApp() {
  $("lock-screen").style.display = "none";
  $("app").hidden = false;
  monthCursor = currentMonth();
  fillCategorySelects();
  $("f-date").valueAsDate = new Date();
  applyMode();
  render();
  resetIdleTimer();
}

function applyMode() {
  // editing always works — without a token, changes stay on this
  // device (cached) until a token is added and they can be pushed
  const led = $("sync-dot"), text = $("sync-text"), banner = $("sync-banner");
  if (mode === "sync") {
    led.className = "led led-on";
    text.textContent = "SYNCED";
    $("sync-led").style.color = "var(--mint)";
    banner.hidden = true;
  } else {
    led.className = "led led-warn";
    text.textContent = "THIS DEVICE ONLY";
    $("sync-led").style.color = "var(--amber)";
    banner.textContent = "NOT SYNCING — add your GitHub token in Settings to sync this device with your other devices.";
    banner.hidden = false;
  }
}

async function lock() {
  dek = null; dekRaw = null; record = null; data = null;
  vaultId = null; username = null; pendingAuth = null; pendingRecovery = null;
  clearTimeout(idleTimer);
  ["unlock-username", "unlock-password", "recovery-username", "recovery-key"].forEach((id) => { $(id).value = ""; });
  $("unlock-error").hidden = true;
  $("recovery-error").hidden = true;
  showLockView("view-unlock");
}
$("btn-lock").addEventListener("click", lock);

function resetIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(lock, AUTO_LOCK_MS);
}
["pointerdown", "keydown"].forEach((evt) =>
  document.addEventListener(evt, () => { if (dek) resetIdleTimer(); }, { passive: true })
);

/* ---------------- persistence ---------------- */
async function persist() {
  record.data = await encryptJSON(dek, data);
  cacheRecord();
  const led = $("sync-dot"), text = $("sync-text"), banner = $("sync-banner");
  if (mode !== "sync") return; // cached on this device; pushes once a token is added
  led.className = "led led-warn";
  text.textContent = "SYNCING";
  try {
    await pushVault(vaultId, record);
    led.className = "led led-on";
    text.textContent = "SYNCED";
    $("sync-led").style.color = "var(--mint)";
    banner.hidden = true;
  } catch {
    led.className = "led led-err";
    text.textContent = "SYNC ERROR";
    $("sync-led").style.color = "var(--red)";
    banner.textContent = "SYNC ERROR — changes are saved on this device and will retry on your next save. Check your token in Settings.";
    banner.hidden = false;
  }
}

/* ============================================================
   RECURRING EXPENSES
   ============================================================ */
function applyRecurring() {
  const ym = currentMonth();
  const now = new Date();
  const [y, m] = ym.split("-").map(Number);
  const dim = new Date(y, m, 0).getDate();
  let changed = false;
  for (const r of data.recurring) {
    if (!r.active || r.lastApplied === ym) continue;
    const day = Math.min(r.day, dim);
    const occurs = new Date(y, m - 1, day);
    if (now >= occurs) {
      data.expenses.push({
        id: uid(),
        amount: r.amount,
        category: r.category,
        note: (r.note || "Recurring") + " (recurring)",
        date: `${ym}-${String(day).padStart(2, "0")}`,
        ts: Date.now(),
      });
      r.lastApplied = ym;
      changed = true;
    }
  }
  return changed;
}

$("recurring-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const amount = parseFloat($("r-amount").value);
  const day = parseInt($("r-day").value, 10);
  if (!Number.isFinite(amount) || amount <= 0) return;
  if (!Number.isInteger(day) || day < 1 || day > 31) return;
  data.recurring.push({
    id: uid(),
    amount: Math.round(amount * 100) / 100,
    category: $("r-category").value,
    day,
    note: $("r-note").value.trim(),
    active: true,
    lastApplied: null,
  });
  $("r-amount").value = "";
  $("r-day").value = "";
  $("r-note").value = "";
  await persist();
  render();
});

async function toggleRecurring(id) {
  const r = data.recurring.find((x) => x.id === id);
  if (!r) return;
  r.active = !r.active;
  await persist();
  render();
}
async function deleteRecurring(id) {
  data.recurring = data.recurring.filter((x) => x.id !== id);
  await persist();
  render();
}

function renderRecurring() {
  const list = $("recurring-list");
  list.innerHTML = "";
  const writable = mode === "sync";
  for (const r of data.recurring) {
    const cat = CATEGORIES.find((c) => c.id === r.category) || CATEGORIES.at(-1);
    const li = document.createElement("li");
    li.className = "recurring-item" + (r.active ? "" : " paused");

    const dot = document.createElement("i");
    dot.className = "rec-dot";
    dot.style.background = cat.color;
    dot.style.color = cat.color;

    const main = document.createElement("div");
    main.className = "rec-main";
    const name = document.createElement("div");
    name.className = "rec-name";
    name.textContent = r.note || cat.name;
    const sub = document.createElement("div");
    sub.className = "rec-sub";
    sub.textContent = `${fmt(r.amount)} · EVERY ${ordinal(r.day).toUpperCase()}${r.active ? "" : " · PAUSED"}`;
    main.append(name, sub);

    const actions = document.createElement("div");
    actions.className = "exp-actions";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "icon-btn";
    toggleBtn.disabled = !writable;
    toggleBtn.setAttribute("aria-label", r.active ? `Pause ${name.textContent}` : `Resume ${name.textContent}`);
    toggleBtn.innerHTML = r.active
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
    toggleBtn.addEventListener("click", () => toggleRecurring(r.id));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn danger";
    delBtn.disabled = !writable;
    delBtn.setAttribute("aria-label", `Delete ${name.textContent}`);
    delBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>`;
    let armed = false, disarm;
    delBtn.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        delBtn.classList.add("confirm");
        disarm = setTimeout(() => { armed = false; delBtn.classList.remove("confirm"); }, 3000);
        return;
      }
      clearTimeout(disarm);
      await deleteRecurring(r.id);
    });

    actions.append(toggleBtn, delBtn);
    li.append(dot, main, actions);
    list.append(li);
  }
}

/* ============================================================
   RECEIPT SCANNING (image is read in memory, never stored)
   ============================================================ */
$("btn-receipt").addEventListener("click", () => $("receipt-input").click());
let scanSeq = 0;
$("scan-cancel").addEventListener("click", () => {
  scanSeq++; // invalidate in-flight result
  $("scan-status").hidden = true;
});
$("receipt-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const seq = ++scanSeq;
  const status = $("scan-status"), text = $("scan-text");
  status.hidden = false;
  text.textContent = "READING RECEIPT…";
  try {
    const phase = (s, p) => {
      if (s === "recognizing text") return `READING RECEIPT… ${Math.round(p * 100)}%`;
      if (s && s.includes("core")) return "STARTING READER (FIRST SCAN IS SLOW)…";
      if (s && s.includes("traineddata")) return "LOADING LANGUAGE DATA…";
      return "STARTING READER…";
    };
    const { amount } = await scanReceipt(file, (s, p) => {
      if (seq === scanSeq) text.textContent = phase(s, p);
    });
    if (seq !== scanSeq) return;
    if (amount != null) {
      $("f-amount").value = amount.toFixed(2);
      text.textContent = `READ ${fmt(amount)} — PICK CATEGORY, DESCRIBE IT, ADD. IMAGE DISCARDED.`;
      $("f-category").focus();
    } else {
      text.textContent = "COULDN'T READ AN AMOUNT — TYPE IT MANUALLY. IMAGE DISCARDED.";
      $("f-amount").focus();
    }
  } catch {
    if (seq === scanSeq) text.textContent = "SCAN FAILED — TYPE THE AMOUNT MANUALLY. IMAGE DISCARDED.";
  }
  setTimeout(() => { if (seq === scanSeq) status.hidden = true; }, 6000);
});

/* ============================================================
   RENDER
   ============================================================ */
function monthExpenses() {
  return data.expenses
    .filter((e) => e.date.startsWith(monthCursor))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.ts - a.ts));
}

function render() {
  renderBudgetPanel();
  renderList();
  renderChart();
  renderPace();
  renderRecurring();
}

function renderBudgetPanel() {
  const [y, m] = monthCursor.split("-").map(Number);
  $("month-label").textContent = new Date(y, m - 1, 1)
    .toLocaleDateString(undefined, { month: "short", year: "numeric" })
    .toUpperCase();

  const spent = monthExpenses().reduce((s, e) => s + e.amount, 0);
  const budget = data.budget || 0;
  const remaining = budget - spent;

  $("stat-spent").textContent = fmt(spent);
  $("stat-budget").textContent = fmt(budget);

  const remEl = $("stat-remaining");
  remEl.textContent = fmt(remaining);
  remEl.classList.toggle("over", remaining < 0);

  const fill = $("meter-fill");
  const caption = $("meter-caption");
  if (budget > 0) {
    const pct = (spent / budget) * 100;
    fill.style.width = `${Math.min(pct, 100)}%`;
    fill.className = "meter-fill" + (pct > 100 ? " over" : pct > 80 ? " warn" : "");
    $("meter").setAttribute("aria-valuenow", Math.round(Math.min(pct, 100)));
    caption.textContent = `${pct.toFixed(0)}% OF BUDGET USED`;
  } else {
    fill.style.width = "0%";
    fill.className = "meter-fill";
    caption.textContent = "SET A MONTHLY BUDGET IN SETTINGS";
  }
}

function renderList() {
  const list = $("expense-list");
  const items = monthExpenses();
  const writable = mode === "sync";
  list.innerHTML = "";
  $("expense-count").textContent = String(items.length);
  $("expense-empty").hidden = items.length > 0;

  for (const e of items) {
    const cat = CATEGORIES.find((c) => c.id === e.category) || CATEGORIES.at(-1);
    const li = document.createElement("li");
    li.className = "expense-item";

    const catEl = document.createElement("span");
    catEl.className = "exp-cat";
    const dot = document.createElement("i");
    dot.style.background = cat.color;
    dot.style.color = cat.color;
    catEl.append(dot, document.createTextNode(cat.name));

    const main = document.createElement("div");
    main.className = "exp-main";
    const note = document.createElement("div");
    note.className = "exp-note";
    note.textContent = e.note || cat.name.charAt(0) + cat.name.slice(1).toLowerCase();
    const date = document.createElement("div");
    date.className = "exp-date";
    date.textContent = e.date;
    main.append(note, date);

    const amt = document.createElement("span");
    amt.className = "exp-amount";
    amt.textContent = fmt(e.amount);

    const actions = document.createElement("div");
    actions.className = "exp-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "icon-btn";
    editBtn.disabled = !writable;
    editBtn.setAttribute("aria-label", `Edit ${note.textContent}`);
    editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>`;
    editBtn.addEventListener("click", () => openEdit(e.id));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn danger";
    delBtn.disabled = !writable;
    delBtn.setAttribute("aria-label", `Delete ${note.textContent}`);
    delBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>`;
    let armed = false, disarm;
    delBtn.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        delBtn.classList.add("confirm");
        delBtn.setAttribute("aria-label", "Tap again to confirm delete");
        disarm = setTimeout(() => { armed = false; delBtn.classList.remove("confirm"); }, 3000);
        return;
      }
      clearTimeout(disarm);
      data.expenses = data.expenses.filter((x) => x.id !== e.id);
      await persist();
      render();
    });

    actions.append(editBtn, delBtn);
    li.append(catEl, main, amt, actions);
    list.append(li);
  }
}

/* ---------------- donut chart ---------------- */
function polar(cx, cy, r, angleDeg) {
  const a = ((angleDeg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
function donutSegment(cx, cy, rOuter, rInner, start, end) {
  const [x1, y1] = polar(cx, cy, rOuter, start);
  const [x2, y2] = polar(cx, cy, rOuter, end);
  const [x3, y3] = polar(cx, cy, rInner, end);
  const [x4, y4] = polar(cx, cy, rInner, start);
  const large = end - start > 180 ? 1 : 0;
  return [
    `M ${x1} ${y1}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${x2} ${y2}`,
    `L ${x3} ${y3}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${x4} ${y4}`,
    "Z",
  ].join(" ");
}

function renderChart() {
  const svg = $("donut");
  const legend = $("legend");
  svg.innerHTML = "";
  legend.innerHTML = "";

  const totals = new Map();
  for (const e of monthExpenses()) totals.set(e.category, (totals.get(e.category) || 0) + e.amount);
  const total = [...totals.values()].reduce((s, v) => s + v, 0);

  $("chart-empty").hidden = total > 0;
  $("donut-total").textContent = fmt(total);
  if (total <= 0) return;

  const rows = [...totals.entries()]
    .map(([id, amount]) => ({ cat: CATEGORIES.find((c) => c.id === id) || CATEGORIES.at(-1), amount }))
    .sort((a, b) => b.amount - a.amount);

  const GAP = 1.5;
  let angle = 0;
  const paths = [];
  for (const { cat, amount } of rows) {
    const span = (amount / total) * 360;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    if (rows.length === 1) {
      path.setAttribute("d", donutSegment(100, 100, 92, 62, 0, 359.99));
    } else {
      path.setAttribute("d", donutSegment(100, 100, 92, 62, angle + GAP / 2, angle + span - GAP / 2));
    }
    path.setAttribute("fill", cat.color);
    path.dataset.cat = cat.id;
    const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
    title.textContent = `${cat.name}: ${fmt(amount)}`;
    path.append(title);
    svg.append(path);
    paths.push(path);
    angle += span;
  }

  for (const { cat, amount } of rows) {
    const li = document.createElement("li");
    li.dataset.cat = cat.id;
    const dot = document.createElement("i");
    dot.style.background = cat.color;
    dot.style.color = cat.color;
    const name = document.createElement("span");
    name.className = "lg-name";
    name.textContent = cat.name;
    const amt = document.createElement("span");
    amt.className = "lg-amt";
    amt.textContent = fmt(amount);
    const pct = document.createElement("span");
    pct.className = "lg-pct";
    pct.textContent = `${((amount / total) * 100).toFixed(0)}%`;
    li.append(dot, name, amt, pct);
    legend.append(li);
  }

  function highlight(catId) {
    svg.classList.toggle("dim", !!catId);
    for (const p of paths) p.classList.toggle("active", p.dataset.cat === catId);
    for (const li of legend.children) li.classList.toggle("dimmed", !!catId && li.dataset.cat !== catId);
  }
  for (const li of legend.children) {
    li.addEventListener("pointerenter", () => highlight(li.dataset.cat));
    li.addEventListener("pointerleave", () => highlight(null));
    li.addEventListener("click", () => highlight(li.dataset.cat));
  }
  for (const p of paths) {
    p.addEventListener("pointerenter", () => highlight(p.dataset.cat));
    p.addEventListener("pointerleave", () => highlight(null));
  }
}

/* ---------------- daily pace chart ---------------- */
function renderPace() {
  const wrap = $("pace-chart");
  wrap.innerHTML = "";
  const [y, m] = monthCursor.split("-").map(Number);
  const days = new Date(y, m, 0).getDate();
  const byDay = new Array(days).fill(0);
  for (const e of monthExpenses()) byDay[Number(e.date.slice(8, 10)) - 1] += e.amount;
  const max = Math.max(...byDay, 0);
  const today = new Date();
  const isCurrent = monthCursor === currentMonth();

  byDay.forEach((v, i) => {
    const bar = document.createElement("div");
    bar.className = "pace-bar" + (v > 0 ? " has" : "") + (isCurrent && i + 1 === today.getDate() ? " today" : "");
    bar.style.height = `${v > 0 ? Math.max((v / max) * 100, 8) : 6}%`;
    bar.title = `${monthCursor}-${String(i + 1).padStart(2, "0")}: ${fmt(v)}`;
    wrap.append(bar);
  });
}

/* ============================================================
   CRUD
   ============================================================ */
function fillCategorySelects() {
  for (const id of ["f-category", "e-category", "r-category"]) {
    const sel = $(id);
    sel.innerHTML = "";
    for (const c of CATEGORIES) {
      const opt = document.createElement("option");
      opt.value = c.id;
      opt.textContent = c.name;
      sel.append(opt);
    }
  }
}

$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const amount = parseFloat($("f-amount").value);
  if (!Number.isFinite(amount) || amount <= 0) return;
  const entry = {
    id: uid(),
    amount: Math.round(amount * 100) / 100,
    category: $("f-category").value,
    date: $("f-date").value,
    note: $("f-note").value.trim(),
    ts: Date.now(),
  };
  data.expenses.push(entry);
  monthCursor = entry.date.slice(0, 7);
  $("f-amount").value = "";
  $("f-note").value = "";
  $("f-amount").focus();
  render();
  await persist();
});

function openEdit(id) {
  const e = data.expenses.find((x) => x.id === id);
  if (!e) return;
  $("e-id").value = e.id;
  $("e-amount").value = e.amount;
  $("e-category").value = e.category;
  $("e-date").value = e.date;
  $("e-note").value = e.note || "";
  $("edit-dialog").showModal();
  $("e-amount").focus();
}

$("edit-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const item = data.expenses.find((x) => x.id === $("e-id").value);
  if (!item) return;
  const amount = parseFloat($("e-amount").value);
  if (!Number.isFinite(amount) || amount <= 0) return;
  item.amount = Math.round(amount * 100) / 100;
  item.category = $("e-category").value;
  item.date = $("e-date").value;
  item.note = $("e-note").value.trim();
  await persist();
  $("edit-dialog").close();
  monthCursor = item.date.slice(0, 7);
  render();
});
$("edit-close").addEventListener("click", () => $("edit-dialog").close());

/* ---------------- month navigation ---------------- */
$("month-prev").addEventListener("click", () => { shiftMonth(-1); });
$("month-next").addEventListener("click", () => { shiftMonth(1); });
function shiftMonth(delta) {
  const [y, m] = monthCursor.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  monthCursor = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  render();
}

/* ---------------- settings + backup ---------------- */
$("btn-settings").addEventListener("click", () => {
  $("s-budget").value = data.budget || "";
  $("s-currency").value = data.currency || "USD";
  $("settings-account").textContent = `Signed in as "${username}". Vault syncs to github.com/${GITHUB.owner}/${GITHUB.repo}.`;
  $("token-status").textContent = hasToken()
    ? "A GitHub token is saved on this device — syncing is on."
    : "No token on this device — data stays here until you add one.";
  $("token-error").hidden = true;
  $("gh-token").value = "";
  $("settings-dialog").showModal();
  $("s-budget").focus();
});
$("settings-close").addEventListener("click", () => $("settings-dialog").close());
$("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const b = parseFloat($("s-budget").value);
  data.budget = Number.isFinite(b) && b >= 0 ? Math.round(b * 100) / 100 : 0;
  data.currency = $("s-currency").value;
  await persist();
  $("settings-dialog").close();
  render();
});
$("btn-backup").addEventListener("click", () => {
  exportPDF(data, username, fmt);
});

/* ----- sync token (per device) ----- */
$("btn-save-token").addEventListener("click", async () => {
  const t = $("gh-token").value.trim();
  const errEl = $("token-error");
  errEl.hidden = true;
  if (!t) return;
  const btn = $("btn-save-token");
  setBusy(btn, true, "CHECKING…");
  try {
    await testToken(t);
    setToken(t);
    mode = "sync";
    await persist();          // push everything cached on this device
    applyMode();
    $("token-status").textContent = "Token saved — this device now syncs.";
    $("gh-token").value = "";
  } catch (err) {
    errEl.textContent = friendlyError(err);
    errEl.hidden = false;
  } finally {
    setBusy(btn, false);
  }
});
$("btn-clear-token").addEventListener("click", () => {
  clearToken();
  mode = "local";
  applyMode();
  $("token-status").textContent = "Token removed — data stays on this device only.";
});

/* ----- encrypted backup file (restore-capable) ----- */
$("btn-file-backup").addEventListener("click", () => {
  // the record itself IS the encrypted vault — safe to store anywhere
  const blob = new Blob([JSON.stringify(record, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `vault-ledger-encrypted-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});
$("restore-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const errEl = $("token-error");
  errEl.hidden = true;
  try {
    const rec = JSON.parse(await file.text());
    if (!rec || !rec.pw || !rec.data) throw new Error("bad file");
    // belongs to this account only if the current data key decrypts it
    let restored;
    try { restored = await decryptJSON(dek, rec.data); }
    catch {
      errEl.textContent = "That backup doesn't belong to this account (or it's corrupted).";
      errEl.hidden = false;
      return;
    }
    if (!confirm("Replace ALL current data with this backup? This cannot be undone.")) return;
    record = rec;
    data = restored;
    if (!data.recurring) data.recurring = [];
    await persist();
    render();
    $("settings-dialog").close();
  } catch {
    errEl.textContent = "Couldn't read that file — pick the encrypted backup .json downloaded from this app.";
    errEl.hidden = false;
  }
});

/* close dialogs on backdrop click */
for (const dlg of document.querySelectorAll("dialog")) {
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) dlg.close();
  });
}

/* ---------------- boot ---------------- */
showLockView("view-unlock");
