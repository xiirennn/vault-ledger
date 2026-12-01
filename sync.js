/* ============================================================
   sync.js — GitHub as encrypted storage
   ------------------------------------------------------------
   The encrypted vault is one JSON file per account at
   vault/<username-hash>.json in your own GitHub repo.

   READ  — public via the GitHub API (repo is public; the file
           is ciphertext, so that's safe).
   WRITE — GitHub Contents API with a fine-grained personal
           access token (repo scope: Contents read+write).
           The token is entered once per device and stored in
           this browser's local storage. It never leaves the
           device except to api.github.com.

   Only ciphertext ever touches the repo.
   ============================================================ */
import { GITHUB } from "./config.js";

export class SyncError extends Error {}
export class TokenError extends SyncError {}

const TOKEN_KEY = "vl:ghtoken";
const branch = () => GITHUB.branch || "main";
const apiBase = () => `https://api.github.com/repos/${GITHUB.owner}/${GITHUB.repo}/contents/vault`;

export function hasToken() { return !!localStorage.getItem(TOKEN_KEY); }
export function getToken() { return localStorage.getItem(TOKEN_KEY) || ""; }
export function setToken(t) { localStorage.setItem(TOKEN_KEY, t.trim()); }
export function clearToken() { localStorage.removeItem(TOKEN_KEY); }

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function ghFetch(url, opts = {}) {
  const headers = { Accept: "application/vnd.github+json", ...(opts.headers || {}) };
  const tok = getToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  let res;
  try {
    res = await fetch(url, { ...opts, headers });
  } catch {
    throw new SyncError("Can't reach GitHub.");
  }
  return res;
}

/* Load a vault file. Returns { record, sha } or null when the
   username has no vault yet. Throws SyncError on network/API
   failure (so callers can fall back to the device cache). */
export async function loadVault(id) {
  const res = await ghFetch(`${apiBase()}/${id}.json?ref=${branch()}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new SyncError(`GitHub read failed (${res.status}).`);
  const body = await res.json();
  return { record: JSON.parse(b64decode(body.content)), sha: body.sha };
}

/* Push the vault. Fetches the current sha first (required for
   updates), retries once on a write conflict — last write wins. */
export async function pushVault(id, record) {
  if (!hasToken()) throw new TokenError("No GitHub token on this device.");
  const content = b64encode(JSON.stringify(record));

  for (let attempt = 0; attempt < 2; attempt++) {
    let sha;
    const cur = await ghFetch(`${apiBase()}/${id}.json?ref=${branch()}`);
    if (cur.ok) sha = (await cur.json()).sha;
    else if (cur.status !== 404) throw new SyncError(`GitHub read failed (${cur.status}).`);

    const res = await ghFetch(`${apiBase()}/${id}.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "vault update",
        content,
        branch: branch(),
        ...(sha ? { sha } : {}),
      }),
    });
    if (res.ok) return;
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new TokenError("GitHub rejected the token. Check it has Contents: Read and write on this repo.");
    }
    if ((res.status === 409 || res.status === 422) && attempt === 0) continue; // sha raced — retry once
    throw new SyncError(`GitHub write failed (${res.status}).`);
  }
  throw new SyncError("GitHub write conflicted twice — try again.");
}

/* Quick token check: read repo metadata with the token. */
export async function testToken(token) {
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB.owner}/${GITHUB.repo}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token.trim()}` },
    });
    if (res.ok) return true;
    if (res.status === 404) throw new TokenError("Token works, but it can't see this repo — check owner/repo in config.js and the token's repository access.");
    throw new TokenError("GitHub rejected that token (" + res.status + ").");
  } catch (e) {
    if (e instanceof TokenError) throw e;
    throw new SyncError("Can't reach GitHub.");
  }
}
