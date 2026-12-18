// A spreadsheet stores 1 March 2027 as 46447 and 6% as 0.06. What a person sees, and what
// Atlas must read, depends on the cell's number format (ADR-061).
const BUILT_IN: Record<number, string> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%",
  5: '"$"#,##0', 6: '"$"#,##0', 7: '"$"#,##0.00', 8: '"$"#,##0.00',
  14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm", 19: "h:mm:ss", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm",
  37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00", 41: "#,##0", 42: "#,##0", 43: "#,##0.00", 44: "#,##0.00",
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss",
};

export type NumberFormat = ((value: number) => string) & { date?: true; code?: string };

const plain: NumberFormat = (value) => String(Number(value.toPrecision(15))); // 0.1 + 0.2 is 0.3

export function numberFormat(id: number, custom: string | undefined, date1904: boolean): NumberFormat {
  const code = (custom ?? BUILT_IN[id] ?? "General").split(";")[0]!; // the rest: negatives, zero, text
  if (/^\s*(?:General|@)?\s*$/i.test(code)) return plain;

  // "[>=1000]0.0,\"K\";0": the format depends on the value. The plain number is always right.
  if (/\[[<>=]/.test(custom ?? "")) return plain;

  // Quoted words, escapes and [colours] aren't part of the pattern.
  const pattern = code.replace(/"[^"]*"|\\.|[_*]./g, "").replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "");
  if (/[ymdhs]/i.test(pattern) && !/[0#?]/.test(pattern.replace(/\.0+/g, ""))) return Object.assign(dateFormat(pattern, date1904), { date: true as const });
  const amount = amountFormat(code);
  return amount ? Object.assign(amount, { code }) : plain;
}

// Always written one way, whatever the sheet's style: 03/04/2027 means two different days.
function dateFormat(pattern: string, date1904: boolean): NumberFormat {
  if (/\[h+\]/i.test(pattern)) {
    return (value) => {
      const minutes = Math.round(value * 24 * 60); // a duration: 36:30 hours
      return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
    };
  }
  const hasDay = /[yd]/i.test(pattern) || (/m/i.test(pattern) && !/[hs]/i.test(pattern));
  const hasTime = /[hs]/i.test(pattern);
  return (value) => {
    const days = value + (date1904 ? 1462 : 0);
    // Day 60 is 29 February 1900, which never was: Excel counts it, so earlier days are one off.
    const time = Math.round((days - 25_569 + (days < 60 && hasDay ? 1 : 0)) * 86_400) * 1000;
    if (days < 0 || days > 2_958_466) return plain(value); // past the year 9999
    const iso = new Date(time).toISOString();
    return [hasDay ? iso.slice(0, 10) : "", hasTime ? iso.slice(11, 16) : ""].filter(Boolean).join(" ");
  };
}

// Currency, percent, units and rounding, as the cell shows them: "$48,000", "6%", "40 kg".
function amountFormat(code: string): NumberFormat | null {
  let before = "";
  let after = "";
  let digits = "";
  const parts = /"([^"]*)"|\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]|\\(.)|[_*].|([0#?][0#?,.]*)|([^])/g;
  for (const [, quoted, currency, escaped, number, other] of code.matchAll(parts)) {
    if (number !== undefined) {
      if (digits) return null; // a fraction, or something stranger
      digits = number;
      continue;
    }
    if (other && /[/Ee]/.test(other)) return null;
    const literal = quoted ?? currency ?? escaped ?? (other && !/[()]/.test(other) ? other : "");
    if (digits) after += literal;
    else before += literal;
  }
  if (!digits) return null;
  const percent = (before + after).includes("%");
  const thousands = /,*$/.exec(digits)![0].length; // "#,##0,": shown in thousands
  const [whole = "", decimals = ""] = digits.replace(/,+$/, "").split(".");
  const places = Math.min(decimals.replace(/,/g, "").length, 10);
  const minWhole = Math.min(whole.replace(/[^0]/g, "").length, 20);
  return (value) => {
    const shown = (Math.abs(value) * (percent ? 100 : 1)) / 1000 ** thousands;
    if (shown >= 1e15) return plain(value);
    let [int = "0", fraction = ""] = Number(shown.toPrecision(15)).toFixed(places).split(".");
    if (!decimals.includes("0")) fraction = fraction.replace(/0+$/, "");
    int = int.padStart(minWhole, "0");
    if (whole.includes(",")) int = int.replace(/\B(?=(\d{3})+$)/g, ",");
    const zero = !/[1-9]/.test(int + fraction);
    return `${value < 0 && !zero ? "-" : ""}${before.trimStart()}${int}${fraction ? `.${fraction}` : ""}${after.trimEnd()}`;
  };
}
