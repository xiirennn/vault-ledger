# Vault Ledger — encrypted expense tracker

A private expense tracker you log into with a **username + password**. Your
data is end-to-end encrypted and syncs between your phone and laptop through
**your own GitHub repository** — no third-party services, no accounts
anywhere else. The site itself can be hosted on GitHub Pages or Netlify
(both free).

## How it works

- You sign in with a **username + password**. The username locates your
  encrypted vault file in your repo (`vault/<hash-of-username>.json`); the
  password decrypts it. A username that already has a vault can never be
  re-registered by anyone else.
- Your data is encrypted with a random 256-bit **AES-GCM** key. That key is
  wrapped twice — once with your password, once with a **recovery key** shown
  once at signup — so either one unlocks your data.
- **Only ciphertext is ever stored in the repo.** Anyone could download the
  vault file from the public repo; nobody can read it without your password.
- Writing to the repo needs a **GitHub token** (a long password for apps).
  You create it once, and paste it into the app's Settings **on each device
  you use** — phone, laptop. It's stored only in that browser. This is the
  one piece of setup that makes sync work.
- Forgot your password? Username + recovery key lets you set a new one.

## Features

- Username + password login from any device — phone and laptop sync through your GitHub repo
- **Scan receipt**: pick a screenshot of an online receipt, the amount is
  read and filled in for you. The image is used in memory only and **deleted
  immediately** — never uploaded, never stored.
- **Recurring expenses**: rent, subscriptions, etc. are added automatically
  every month on the day you choose.
- **PDF backup**: downloads your full data (budget, category summary,
  complete history) as a PDF, generated on your device.
- **Encrypted backup file**: download a restore-capable encrypted copy of
  your vault — restore it later from Settings if anything ever goes wrong.
- Add / edit / delete expenses with categories, notes, and dates
- Monthly budget with remaining balance, progress meter, overspend alerts
- Donut chart by category + daily pace chart, month navigation
- Auto-locks after 5 minutes idle

## One-time setup (about 15 minutes)

You only do this once. After that, the app just works.

### 1 · Create the GitHub repository

1. Go to [github.com](https://github.com) → sign in → click the **+** (top
   right) → **New repository**.
2. Name it e.g. `vault-ledger`. Set it to **Public** (the app reads the
   encrypted vault through the public repo — only ciphertext is ever there).
3. Click **Create repository**.

### 2 · Upload the app files

1. On the repo page, click **uploading an existing file**.
2. Upload **all 11 files** from this folder (no folders inside — select
   them all at once and drag them onto the upload area together). Commit
   the changes.

### 3 · Fill in config.js

1. In the repo, open `config.js`, click the **pencil (edit)** icon.
2. Replace `YOUR_GITHUB_USERNAME` with your GitHub username and
   `YOUR_REPO_NAME` with the repo name (e.g. `vault-ledger`). Commit.

### 4 · Publish the site on Netlify

1. Go to [app.netlify.com](https://app.netlify.com) → sign up free (you can
   sign up **with your GitHub account**).
2. Click **Add new site** → **Import an existing project** → **GitHub** →
   pick your `vault-ledger` repo.
3. Leave all build settings **empty** (no build command; publish directory
   = the default). Click **Deploy**.
4. Netlify gives you a URL like `random-name.netlify.app`. You can rename it
   under **Site configuration → Change site name**. That's your app — open
   it on phone and laptop.

### 5 · Create your GitHub token (the sync key)

This is what lets the app *save* your encrypted data to the repo. Do it once,
then paste the token into the app on each device.

1. On GitHub: click your profile photo (top right) → **Settings** →
   **Developer settings** (bottom of the left sidebar) →
   **Personal access tokens** → **Fine-grained tokens** →
   **Generate new token**.
2. Name it e.g. `vault-ledger-sync`.
3. Expiration: pick **Custom** → a date about a year from now (fine-grained
   tokens can't be never-expiring; when it expires, just make a new one and
   paste it again).
4. **Repository access** → **Only select repositories** → pick your
   `vault-ledger` repo.
5. **Permissions** → **Repository permissions** → find **Contents** → set it
   to **Read and write**. (Nothing else is needed.)
6. **Generate token** → **copy it immediately** (it starts with
   `github_pat_…` and is shown only once).

### 6 · Create your account and connect your devices

1. Open your Netlify URL.
2. Type a **username** and a **password** (at least 10 characters). Since
   this username has no vault yet, the app asks you to confirm the password
   and creates your account.
3. **Write down the recovery key** it shows you. It's the only way back in
   if you forget the password.
4. In the app, open **Settings** (gear icon) → **SYNC THIS DEVICE** → paste
   the token → **SAVE TOKEN & SYNC**. The light at the top turns green
   (SYNCED).
5. On your other device: open the same URL, sign in with the same
   username + password — your data appears. Open Settings there too and
   paste the same token. Done — both devices now stay in sync.

A device without the token still works (data is kept on that device) and
shows "THIS DEVICE ONLY"; it starts syncing the moment you paste the token.

## Daily use

- **Add an expense**: type amount, pick category, describe it → ADD EXPENSE.
- **Scan a receipt screenshot** instead: tap **SCAN RECEIPT**, choose the
  screenshot. The amount fills in; the image is discarded immediately.
- **Recurring**: in the left panel, add rent/subscriptions with a day of the
  month. They deduct themselves automatically each month on that date.
- **Backup**: Settings → DOWNLOAD PDF BACKUP (readable) or DOWNLOAD
  ENCRYPTED BACKUP (restore-capable).
- **Change devices**: just sign in and paste the token once.

## File map

```
index.html                    app shell (all screens)
config.js                     ← your GitHub username + repo go here (step 3)
crypto.js                     AES-GCM / PBKDF2 vault encryption
sync.js                       GitHub storage (public-read ciphertext, token-write)
ocr.js                        receipt screenshot → amount (Tesseract.js)
pdf.js                        PDF backup export (jsPDF)
app.js                        app logic
style.css                     theme
jspdf.umd.min.js              PDF library
jspdf.plugin.autotable.min.js PDF tables
tesseract.min.js              receipt OCR library
```

## Privacy summary

- Stored in your GitHub repo: one encrypted file per account. No expense
  data, amounts, notes, or passwords are ever readable there.
- Stored on your device: the encrypted vault cache and your GitHub token,
  both in the browser's local storage; decrypted data lives only in memory
  while unlocked (cleared on lock / after 5 idle minutes).
- Receipt images: read in memory for OCR, then discarded. Never uploaded,
  never written to storage.
- Passwords are never stored anywhere — only used to derive encryption keys
  in your browser (PBKDF2-SHA256).
