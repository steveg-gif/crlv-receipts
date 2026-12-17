/**
 * Generates app icons and two SYNTHETIC, clearly labelled fixture images that
 * mimic the brief's samples for manual demo testing. They are not real receipts.
 */
import fs from "node:fs";
import sharp from "sharp";

fs.mkdirSync("web/public/icons", { recursive: true });
fs.mkdirSync("fixtures/images", { recursive: true });

const icon = (size: number, pad: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
  <rect width="100%" height="100%" fill="#0f172a"/>
  <g transform="translate(${pad},${pad}) scale(${(size - 2 * pad) / 100})">
    <path d="M22 8h56v84l-9-6-9 6-9-6-9 6-9-6-11 6z" fill="#f8fafc"/>
    <rect x="32" y="26" width="36" height="6" rx="3" fill="#0b6e4f"/>
    <rect x="32" y="42" width="28" height="6" rx="3" fill="#94a3b8"/>
    <rect x="32" y="58" width="36" height="6" rx="3" fill="#94a3b8"/>
  </g></svg>`;
for (const [name, size, pad] of [["icon-192", 192, 24], ["icon-512", 512, 64], ["icon-maskable-512", 512, 120]] as const) {
  await sharp(Buffer.from(icon(size, pad))).png().toFile(`web/public/icons/${name}.png`);
}

const slip = (lines: string[]) => {
  const h = 120 + lines.length * 44;
  const text = lines.map((l, i) => `<text x="40" y="${110 + i * 44}" font-size="28" font-family="monospace">${l}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="${h}"><rect width="100%" height="100%" fill="#fffdf7"/>
    <rect x="0" y="0" width="720" height="60" fill="#dc2626"/><text x="20" y="42" font-size="28" fill="white" font-family="sans-serif">SYNTHETIC TEST FIXTURE: NOT A REAL RECEIPT</text>${text}</svg>`;
};
await sharp(Buffer.from(slip([
  "TALLAHASSEE SPUR (FIXTURE)", "SOMERSET MALL", "PRO-FORMA INVOICE", "16/10/2026 11:16", "REF 02086484", "",
  "BILL TOTAL        R228.40", "VAT INCLUDED       R29.79", "TENDERED            R0.00", "",
  "TIP (handwritten)  51.60", "TOTAL (handwritten) 280.00",
]))).jpeg({ quality: 85 }).toFile("fixtures/images/fixture-restaurant-slip.jpg");
await sharp(Buffer.from(slip([
  "PMH GROUP OF COMPANIES (PTY) LTD", "TAX INVOICE  INV-007299", "Bill to: MARBLE HALL CITRUS (PTY) LTD",
  "Date 07/09/2026  Due on receipt", "PO #3376", "",
  "Labour - Marrick Hykes", "0.25 h x R350.00      R87.50", "", "Subtotal              R87.50",
  "VAT                   R13.13", "Total                R100.63", "Balance due          R100.63",
]))).png().toFile("fixtures/images/fixture-supplier-invoice.png");
console.log("Icons and synthetic fixtures written.");
