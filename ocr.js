/* ============================================================
   ocr.js — receipt screenshot reading (Tesseract.js)
   ------------------------------------------------------------
   The image never leaves the device and is never stored: it is
   read in memory, the amount is extracted, and the object URL
   is revoked. Tesseract's worker/wasm/language data load from
   CDN on first use only (first scan is slow; later scans are
   instant because the worker stays alive).
   ============================================================ */

const TESS_OPTS = {
  workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/worker.min.js",
};

let workerPromise = null;

async function getWorker(onProgress) {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await Tesseract.createWorker("eng", Tesseract.OEM.LSTM, {
        ...TESS_OPTS,
        logger: (m) => {
          if (onProgress) onProgress(m.status, m.progress ?? 0);
        },
      });
      return worker;
    })();
  }
  return workerPromise;
}

/* pull the most likely total out of receipt text.
   OCR frequently drops decimal points ("$48.22" → "$4822"), so on
   lines that mention a total we also accept a currency-prefixed
   bare integer and treat the last two digits as cents. */
export function extractAmount(text) {
  const lines = text.split("\n");
  // number tokens: last separator group of exactly 2 digits = decimals;
  // all earlier separator groups = thousands (handles 1,234.56 and 1.234,56)
  const tokenRe = /\d[\d.,]*\d/g;
  const moneyRe = /[$€£₹]\s*(\d{3,7})(?![.,\d])/g; // $4822 → 48.22 (OCR dropped the dot)

  const amountsIn = (line) => {
    const out = [];
    let m;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(line))) {
      const groups = m[0].split(/[.,]/);
      if (groups.length < 2 || groups[0].length > 6) continue;
      const dec = groups[groups.length - 1];
      if (dec.length !== 2) continue; // no decimals → not a strict amount
      const intPart = groups.slice(0, -1).join("");
      if (intPart.length > 6) continue;
      out.push(parseInt(intPart, 10) + parseInt(dec, 10) / 100);
    }
    return out;
  };
  const moneyIn = (line) => {
    const out = [];
    let m;
    moneyRe.lastIndex = 0;
    while ((m = moneyRe.exec(line))) {
      const cents = parseInt(m[1], 10);
      if (cents >= 100) out.push(cents / 100);
    }
    return out;
  };

  // 1) lines mentioning a total (but not a subtotal) — take the biggest
  const isTotal = (l) => /grand\s*total|total\s*due|amount\s*due|balance\s*due|total/i.test(l) && !/sub\s*-?\s*total/i.test(l);
  const totalLines = lines.filter(isTotal);
  const strictTotals = totalLines.flatMap(amountsIn);
  if (strictTotals.length) return Math.max(...strictTotals);
  // 2) same lines — accept currency amounts with a dropped decimal point
  const moneyTotals = totalLines.flatMap(moneyIn);
  if (moneyTotals.length) return Math.max(...moneyTotals);
  // 3) largest strict amount anywhere (totals are usually the biggest number)
  const all = lines.flatMap(amountsIn).filter((n) => n > 0 && n < 100000);
  if (all.length) return Math.max(...all);
  // 4) last resort: biggest currency-prefixed integer
  const money = lines.flatMap(moneyIn).filter((n) => n > 0 && n < 100000);
  return money.length ? Math.max(...money) : null;
}

export async function scanReceipt(file, onProgress) {
  const worker = await getWorker(onProgress);
  const url = URL.createObjectURL(file);
  try {
    const { data } = await worker.recognize(url);
    return { amount: extractAmount(data.text), text: data.text };
  } finally {
    URL.revokeObjectURL(url); // image is discarded — never stored
  }
}
