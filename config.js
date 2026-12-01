/* ============================================================
   config.js — GitHub storage connection
   ------------------------------------------------------------
   One-time setup: paste your GitHub username and the repo name
   below. Your encrypted vault files live in that repo under
   vault/. Nothing secret goes here — the vault contents are
   ciphertext.
   ============================================================ */
export const GITHUB = {
  owner: "YOUR_GITHUB_USERNAME",   // e.g. janedoe
  repo: "YOUR_REPO_NAME",          // e.g. vault-ledger
  branch: "main",
};

export const CONFIGURED =
  !GITHUB.owner.includes("YOUR_") && !GITHUB.repo.includes("YOUR_");
