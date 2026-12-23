import { Currency } from "@/types";

/** Display symbols, monetary aliases and names used only in statement text. */
export const CURRENCY_DB: (Currency & {
  locale: string;
  aliases?: string[];
  names?: string[];
})[] = [
  {
    code: "INR",
    symbol: "₹",
    name: "Indian Rupee",
    locale: "en-IN",
    aliases: ["Rs", "Rs.", "Re", "Re."],
    names: ["Rupee", "Rupees"],
  },
  {
    code: "USD",
    symbol: "$",
    name: "US Dollar",
    locale: "en-US",
    aliases: ["US$"],
    names: ["US Dollar", "USDollar"],
  },
  {
    code: "EUR",
    symbol: "€",
    name: "Euro",
    locale: "de-DE",
    names: ["Euro"],
  },
  {
    code: "GBP",
    symbol: "£",
    name: "British Pound",
    locale: "en-GB",
    names: ["Pound Sterling", "PoundSterling"],
  },
  {
    code: "JPY",
    symbol: "¥",
    name: "Japanese Yen",
    locale: "ja-JP",
    aliases: ["円", "￥"],
    names: ["Yen"],
  },
  {
    code: "CNY",
    symbol: "¥",
    name: "Chinese Yuan",
    locale: "zh-CN",
    aliases: ["RMB", "元", "圆", "￥", "CN¥", "人民币"],
    names: ["Yuan", "Renminbi"],
  },
  {
    code: "AUD",
    symbol: "A$",
    name: "Australian Dollar",
    locale: "en-AU",
  },
  {
    code: "CAD",
    symbol: "C$",
    name: "Canadian Dollar",
    locale: "en-CA",
    aliases: ["CA$", "Can$"],
  },
  {
    code: "CHF",
    symbol: "Fr",
    name: "Swiss Franc",
    locale: "de-CH",
    aliases: ["Fr.", "SFr", "SFr."],
  },
  {
    code: "SEK",
    symbol: "kr",
    name: "Swedish Krona",
    locale: "sv-SE",
  },
  {
    code: "NOK",
    symbol: "kr",
    name: "Norwegian Krone",
    locale: "nb-NO",
  },
  {
    code: "DKK",
    symbol: "kr",
    name: "Danish Krone",
    locale: "da-DK",
  },
  {
    code: "SGD",
    symbol: "S$",
    name: "Singapore Dollar",
    locale: "en-SG",
  },
  {
    code: "HKD",
    symbol: "HK$",
    name: "Hong Kong Dollar",
    locale: "en-HK",
    aliases: ["元", "圓"],
  },
  {
    code: "NZD",
    symbol: "NZ$",
    name: "New Zealand Dollar",
    locale: "en-NZ",
    aliases: ["$NZ"],
  },
  {
    code: "ZAR",
    symbol: "R",
    name: "South African Rand",
    locale: "en-ZA",
    names: ["Rand"],
  },
  {
    code: "BRL",
    symbol: "R$",
    name: "Brazilian Real",
    locale: "pt-BR",
    names: ["Real"],
  },
  {
    code: "MXN",
    symbol: "MX$",
    name: "Mexican Peso",
    locale: "es-MX",
    aliases: ["Mex$"],
  },
  {
    code: "ARS",
    symbol: "AR$",
    name: "Argentine Peso",
    locale: "es-AR",
    aliases: ["Arg$"],
  },
  {
    code: "CLP",
    symbol: "CL$",
    name: "Chilean Peso",
    locale: "es-CL",
    aliases: ["Ch$"],
  },
  {
    code: "COP",
    symbol: "COL$",
    name: "Colombian Peso",
    locale: "es-CO",
  },
  {
    code: "MYR",
    symbol: "RM",
    name: "Malaysian Ringgit",
    locale: "ms-MY",
    names: ["Ringgit"],
  },
  {
    code: "THB",
    symbol: "฿",
    name: "Thai Baht",
    locale: "th-TH",
    names: ["Baht"],
  },
  {
    code: "IDR",
    symbol: "Rp",
    name: "Indonesian Rupiah",
    locale: "id-ID",
    aliases: ["Rp."],
    names: ["Rupiah"],
  },
  {
    code: "PHP",
    symbol: "₱",
    name: "Philippine Peso",
    locale: "en-PH",
  },
  {
    code: "VND",
    symbol: "₫",
    name: "Vietnamese Dong",
    locale: "vi-VN",
    aliases: ["đ"],
  },
  {
    code: "KRW",
    symbol: "₩",
    name: "South Korean Won",
    locale: "ko-KR",
  },
  {
    code: "TWD",
    symbol: "NT$",
    name: "Taiwan Dollar",
    locale: "zh-TW",
    aliases: ["元", "圓"],
  },
  {
    code: "TRY",
    symbol: "₺",
    name: "Turkish Lira",
    locale: "tr-TR",
    aliases: ["TL"],
  },
  {
    code: "RUB",
    symbol: "₽",
    name: "Russian Ruble",
    locale: "ru-RU",
    aliases: ["руб", "руб."],
  },
  {
    code: "PLN",
    symbol: "zł",
    name: "Polish Zloty",
    locale: "pl-PL",
    aliases: ["zl"],
  },
  {
    code: "CZK",
    symbol: "Kč",
    name: "Czech Koruna",
    locale: "cs-CZ",
  },
  {
    code: "HUF",
    symbol: "Ft",
    name: "Hungarian Forint",
    locale: "hu-HU",
  },
  {
    code: "RON",
    symbol: "lei",
    name: "Romanian Leu",
    locale: "ro-RO",
  },
  {
    code: "ILS",
    symbol: "₪",
    name: "Israeli Shekel",
    locale: "he-IL",
    aliases: ["NIS"],
    names: ["Shekel"],
  },
  {
    code: "AED",
    symbol: "د.إ",
    name: "UAE Dirham",
    locale: "ar-AE",
    aliases: ["⃃"],
    names: ["Dirham"],
  },
  {
    code: "SAR",
    symbol: "﷼",
    name: "Saudi Riyal",
    locale: "ar-SA",
    aliases: ["⃁"],
    names: ["Riyal"],
  },
  {
    code: "QAR",
    symbol: "QR",
    name: "Qatari Riyal",
    locale: "ar-QA",
  },
  {
    code: "KWD",
    symbol: "KD",
    name: "Kuwaiti Dinar",
    locale: "ar-KW",
  },
  {
    code: "BHD",
    symbol: "BD",
    name: "Bahraini Dinar",
    locale: "ar-BH",
  },
  {
    code: "OMR",
    symbol: "OMR",
    name: "Omani Rial",
    locale: "ar-OM",
    aliases: ["⃄"],
  },
  {
    code: "EGP",
    symbol: "E£",
    name: "Egyptian Pound",
    locale: "ar-EG",
    aliases: ["£E", "LE"],
  },
  {
    code: "NGN",
    symbol: "₦",
    name: "Nigerian Naira",
    locale: "en-NG",
    names: ["Naira"],
  },
  {
    code: "KES",
    symbol: "KSh",
    name: "Kenyan Shilling",
    locale: "en-KE",
  },
  {
    code: "GHS",
    symbol: "GH₵",
    name: "Ghanaian Cedi",
    locale: "en-GH",
    aliases: ["₵"],
  },
  {
    code: "PKR",
    symbol: "₨",
    name: "Pakistani Rupee",
    locale: "en-PK",
    aliases: ["Rs", "Rs.", "PRs"],
  },
  {
    code: "BDT",
    symbol: "৳",
    name: "Bangladeshi Taka",
    locale: "bn-BD",
    aliases: ["Tk"],
    names: ["Taka"],
  },
  {
    code: "LKR",
    symbol: "Rs",
    name: "Sri Lankan Rupee",
    locale: "si-LK",
    aliases: ["Rs.", "SL Rs", "රු", "₨"],
  },
  {
    code: "NPR",
    symbol: "Rs",
    name: "Nepalese Rupee",
    locale: "ne-NP",
    aliases: ["Rs.", "NRs", "रू", "₨"],
  },
];

/** Keep every possible code until a header or an existing field supplies context. */
export type CurrencyMark = { text: string; codes: readonly string[] };
const candidates = new Map<string, string[]>();
function register(mark: string, code: string) {
  const key = mark.toUpperCase();
  const codes = candidates.get(key) ?? [];
  if (!codes.includes(code)) codes.push(code);
  candidates.set(key, codes);
}

for (const { code, symbol, aliases = [] } of CURRENCY_DB) {
  for (const mark of [code, symbol, ...aliases]) register(mark, code);
  // A domestic statement can print a bare dollar sign even for HKD or AUD.
  if (symbol.endsWith('$')) register('$', code);
}

function alternatives(keys: Iterable<string>) {
  return [...keys].sort((a, b) => b.length - a.length)
    .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}

const tokens = alternatives(candidates.keys());
const prefix = new RegExp('^(?:' + tokens + ')', 'iu');
const suffix = new RegExp('(?:' + tokens + ')$', 'iu');

/** Only the edges of a complete monetary cell may contain a currency. */
export function monetaryMark(text: string): CurrencyMark | undefined {
  const match = prefix.exec(text) ?? suffix.exec(text);
  if (!match) return;
  return { text: match[0], codes: candidates.get(match[0].toUpperCase())! };
}

const words = new Map<string, string>();
for (const { code, names = [] } of CURRENCY_DB) {
  for (const name of names) words.set(name.toUpperCase(), code);
}
// Digits may touch a code (USD500). Letters may not (TRYST is not TRY).
const indicators = new RegExp('(?<!\\p{L})(?:' +
  alternatives([...candidates.keys(), ...words.keys()]) + ')(?!\\p{L})', 'giu');

function resolveMark(key: string, preferred?: string): string | undefined {
  const codes = candidates.get(key);
  if (!codes) return words.get(key);
  if (codes.length === 1) return codes[0];
  if (preferred && codes.includes(preferred)) return preferred;
  if (key === '$') return 'USD';
  if (key === '¥' || key === '￥') return 'JPY';
  return undefined;
}

/** Explicit codes outrank symbols. An ambiguous mark cannot override a code. */
export function detectCurrencyFromText(text: string, preferred?: string): Currency | null {
  const marks = Array.from(text.matchAll(indicators), match => match[0].toUpperCase());
  const explicit = marks.find(mark => CURRENCY_DB.some(c => c.code === mark));
  if (explicit) return getCurrencyByCode(explicit) ?? null;

  const scores = new Map<string, number>();
  for (const key of marks) {
    const code = resolveMark(key, preferred?.toUpperCase());
    if (!code) continue;
    const weight = words.has(key) ? 1 : (candidates.get(key)?.length === 1 ? 3 : 2);
    scores.set(code, (scores.get(code) ?? 0) + weight);
  }
  let best: Currency | null = null;
  let highest = 0;
  for (const { code, symbol, name } of CURRENCY_DB) {
    const score = scores.get(code) ?? 0;
    if (score > highest) {
      highest = score;
      best = { code, symbol, name };
    }
  }
  return best;
}

/**
 * Get the locale string for a currency code.
 */
export function getLocaleForCurrency(code: string): string {
  const entry = CURRENCY_DB.find((c) => c.code === code.toUpperCase());
  return entry?.locale || "en-US";
}

/** Read only a mapped monetary heading, cell format or currency field.
 * Keep shared signs unresolved until all billed fields have been checked. */
export function tabularCurrencyMarks(text: string): CurrencyMark[] {
  return Array.from(text.matchAll(indicators), ([token]) => {
    const key = token.toUpperCase();
    return { text: token, codes: candidates.get(key) ?? [words.get(key)!] };
  });
}

/**
 * Get Currency object from ISO currency code.
 * Returns the Currency object or undefined if not found.
 */
export function getCurrencyByCode(code: string): Currency | undefined {
  const entry = CURRENCY_DB.find((c) => c.code === code.toUpperCase());
  if (entry) {
    return { code: entry.code, symbol: entry.symbol, name: entry.name };
  }
  return undefined;
}
