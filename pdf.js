/* ============================================================
   pdf.js — one-click PDF backup of all data (client-side)
   ============================================================ */

const CATEGORY_NAMES = {
  food: "Food", transport: "Transport", housing: "Housing",
  utilities: "Utilities", shopping: "Shopping", health: "Health",
  entertainment: "Entertainment", other: "Other",
};

export function exportPDF(data, username, fmt) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  const expenses = [...data.expenses].sort((a, b) => (a.date < b.date ? -1 : 1));
  const total = expenses.reduce((s, e) => s + e.amount, 0);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(18);
  doc.text("Vault Ledger — Backup", 14, 20);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.text(`Account: ${username}`, 14, 28);
  doc.text(`Generated: ${new Date().toLocaleString()}`, 14, 34);
  doc.text(`Monthly budget: ${fmt(data.budget || 0)}`, 14, 40);
  doc.text(`Total recorded expenses: ${fmt(total)}  (${expenses.length} entries)`, 14, 46);

  // category summary
  const totals = new Map();
  for (const e of expenses) totals.set(e.category, (totals.get(e.category) || 0) + e.amount);
  doc.autoTable({
    startY: 52,
    head: [["Category", "Total", "Share"]],
    body: [...totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([cat, amt]) => [
        CATEGORY_NAMES[cat] || cat,
        fmt(amt),
        total > 0 ? `${((amt / total) * 100).toFixed(1)}%` : "—",
      ]),
    theme: "grid",
    headStyles: { fillColor: [17, 26, 43] },
    styles: { fontSize: 9 },
  });

  // full expense history
  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 10,
    head: [["Date", "Category", "Note", "Amount"]],
    body: expenses.map((e) => [
      e.date,
      CATEGORY_NAMES[e.category] || e.category,
      e.note || "",
      fmt(e.amount),
    ]),
    theme: "striped",
    headStyles: { fillColor: [17, 26, 43] },
    styles: { fontSize: 8 },
  });

  // recurring expenses
  if (data.recurring && data.recurring.length) {
    doc.autoTable({
      startY: doc.lastAutoTable.finalY + 10,
      head: [["Recurring", "Category", "Day of month", "Amount", "Active"]],
      body: data.recurring.map((r) => [
        r.note || "",
        CATEGORY_NAMES[r.category] || r.category,
        String(r.day),
        fmt(r.amount),
        r.active ? "yes" : "no",
      ]),
      theme: "grid",
      headStyles: { fillColor: [17, 26, 43] },
      styles: { fontSize: 8 },
    });
  }

  doc.save(`vault-ledger-backup-${new Date().toISOString().slice(0, 10)}.pdf`);
}
