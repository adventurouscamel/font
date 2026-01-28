const d = (typeof inputData !== "undefined") ? inputData : {};

// ---------- helpers
function splitList(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.flat().map(String).map(s => s.trim()).filter(Boolean);
  return String(v).split(/[\n,]+/g).map(s => s.trim()).filter(Boolean);
}
function toNum(v, def=0) {
  if (v == null || v === "") return def;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : def;
}
function asKey(k){
  const parts = String(k).trim().split("|").map(x=>x.trim()).filter(Boolean);
  if (parts.length !== 3) return null;
  return parts.join("|");
}
function normaliseKey3(a,b,c){ return [a,b,c].map(x=>String(x).trim()).join("|"); }
function isIntStr(x){ return /^-?\d+$/.test(String(x).trim()); }

// Bokun composite -> 3-way cartesian keys
function parseBokunComposite(v) {
  const s = String(v || "").trim();
  if (!s) return [];
  const parts = s.split("|");
  if (parts.length !== 3) return [];
  const prodPart = parts[0].trim();
  const ratePart = parts[1].trim();
  const pcPart   = parts[2].trim();

  const products = prodPart.split(",").map(x=>x.trim()).filter(Boolean).filter(isIntStr);
  const rates    = ratePart.split(",").map(x=>x.trim()).filter(Boolean).filter(isIntStr);

  let cats = [];
  const pcClean = pcPart.replace(/None|null/gi, "").trim();
  let jsonish = pcClean;
  if (!jsonish.startsWith("[")) return [];
  if (/^\[.*\],\s*\[.*\]$/.test(jsonish)) jsonish = `[${jsonish}]`;

  try {
    const parsed = JSON.parse(jsonish.replace(/'/g,'"').replace(/\bNone\b/gi,"null"));
    if (Array.isArray(parsed)) {
      if (parsed.length && Array.isArray(parsed[0])) for (const arr of parsed) cats.push(...arr);
      else cats = parsed;
    }
  } catch (_) {
    const nums = pcClean.match(/\d+/g);
    if (nums) cats = nums.map(n=>Number(n));
  }

  cats = cats.map(String).map(x=>x.trim()).filter(Boolean).filter(isIntStr);

  const out = [];
  for (const p of products) for (const r of rates) for (const c of cats) out.push(normaliseKey3(p,r,c));
  return out;
}

// if list lengths don't match keys length, try:
// - if list length === 1 -> replicate
// - else pad with defaults
function alignList(list, n, defVal) {
  const out = Array.isArray(list) ? list.slice() : [];
  if (out.length === n) return out;
  if (out.length === 1 && n > 1) return Array.from({length:n}, () => out[0]);
  if (out.length > n) return out.slice(0, n);
  while (out.length < n) out.push(defVal);
  return out;
}

// ---------- mapping from Sheet A/B (tolerant)
const rawKeys = splitList(d.keys);
const rawIds  = splitList(d.zoho_ids);

const map = new Map();
for (let i = 0; i < Math.max(rawKeys.length, rawIds.length); i++) {
  const k = asKey(rawKeys[i]);
  const id = rawIds[i] == null ? "" : String(rawIds[i]).trim();
  if (k && id) map.set(k, id);
}
if (map.size === 0) throw new Error("No valid key→item_id pairs built from Sheet inputs.");

// ---------- current keys
const currentRaw = d.current_keys ?? d.current_key ?? "";
let currentKeys = splitList(currentRaw).map(asKey).filter(Boolean);

// Track whether keys came from cartesian product (parseBokunComposite).
// Cartesian products generate all possible combinations, but only some may
// exist in the sheet mapping – that is expected, not an error.
let keysFromCartesian = false;

if (currentKeys.length === 0) {
  currentKeys = parseBokunComposite(currentRaw);
  keysFromCartesian = true;
}

// For cartesian-derived keys, filter to only those present in the map.
// The cartesian product produces candidate keys; not every combination is
// guaranteed to have a corresponding Zoho item in the sheet.
if (keysFromCartesian && currentKeys.length > 0) {
  currentKeys = currentKeys.filter(k => map.has(k));
}

if (currentKeys.length === 0) throw new Error("No current keys parsed from Bokun.");

// ---------- quantities/rates/discounts (auto-align)
let qtyList  = splitList(d.quantities ?? d.quantity ?? "").map(v => toNum(v, 1));
let rateList = splitList(d.rates ?? d.rate ?? "").map(v => toNum(v, 0));
let discList = splitList(d.discounts ?? d.discount ?? "").map(v => toNum(v, 0));

qtyList  = alignList(qtyList,  currentKeys.length, 1);
rateList = alignList(rateList, currentKeys.length, 0);
discList = alignList(discList, currentKeys.length, 0);

// ---------- extras (product|extra|00000), auto-align too
const extraKeys = splitList(d.extra_keys || "").map(asKey).filter(Boolean);
let extraQty  = splitList(d.extra_quantities ?? "").map(v => toNum(v, 1));
let extraRate = splitList(d.extra_rates ?? "").map(v => toNum(v, 0));
if (extraKeys.length) {
  extraQty  = alignList(extraQty,  extraKeys.length, 1);
  extraRate = alignList(extraRate, extraKeys.length, 0);
}

// ---------- build line items
const missing = [];
const line_items = [];

for (let i = 0; i < currentKeys.length; i++) {
  const k = currentKeys[i];
  const item_id = map.get(k);
  if (!item_id) { missing.push(k); continue; }
  line_items.push({ item_id, quantity: qtyList[i], rate: rateList[i], discount: discList[i] });
}

for (let i = 0; i < extraKeys.length; i++) {
  const k = extraKeys[i];
  const item_id = map.get(k);
  if (!item_id) { missing.push(k); continue; }
  line_items.push({ item_id, quantity: extraQty[i], rate: extraRate[i], discount: 0 });
}

if (missing.length) throw new Error(`No mapping found for bokun key(s): ${missing.join(", ")}`);

// ---------- invoice date
const invoice_date = String(d.invoice_date || "").trim();
if (!/^\d{4}-\d{2}-\d{2}$/.test(invoice_date)) {
  throw new Error(`Invalid invoice_date (must be YYYY-MM-DD). Got: "${invoice_date}"`);
}

const invoice_body = {
  customer_id: String(d.customer_id),
  date: invoice_date,
  line_items,
  ...(d.invoice_no ? { reference_number: String(d.invoice_no) } : {})
};

return {
  invoice_date_used: invoice_date,
  current_keys_count: currentKeys.length,
  qty_count_in: splitList(d.quantities ?? d.quantity ?? "").length,
  rate_count_in: splitList(d.rates ?? d.rate ?? "").length,
  discount_count_in: splitList(d.discounts ?? d.discount ?? "").length,
  qty_count_used: qtyList.length,
  rate_count_used: rateList.length,
  discount_count_used: discList.length,
  extra_keys_count: extraKeys.length,
  line_items_count: line_items.length,
  invoice_body: JSON.stringify(invoice_body)
};
