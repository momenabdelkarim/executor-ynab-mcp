/** Scheduled transaction helpers: full PUT bodies, comparison, and expanding future occurrences. */
import type { SaveScheduledTransactionBody, ScheduledTransaction } from "./types.ts";

/** The full body YNAB needs to PUT a scheduled transaction back as it is now. */
export function scheduledBody(st: ScheduledTransaction): SaveScheduledTransactionBody {
  return {
    account_id: st.account_id,
    date: st.date_next,
    amount: st.amount,
    payee_id: st.payee_id ?? null,
    category_id: st.category_id ?? null,
    memo: st.memo ?? null,
    flag_color: st.flag_color ? st.flag_color : null,
    frequency: st.frequency,
  };
}

const COMPARED: Array<keyof SaveScheduledTransactionBody> = ["account_id", "date", "amount", "payee_id", "category_id", "memo", "flag_color", "frequency"];

/** Fields where a scheduled transaction differs from an expected body. */
export function scheduledMismatches(expected: SaveScheduledTransactionBody, actual: ScheduledTransaction): string[] {
  const have = scheduledBody(actual);
  const issues: string[] = [];
  for (const key of COMPARED) {
    const want = expected[key];
    if (want === undefined) continue;
    if ((want ?? null) !== (have[key] ?? null)) issues.push(`${actual.id}: ${key} is ${JSON.stringify(have[key] ?? null)}, expected ${JSON.stringify(want ?? null)}`);
  }
  return issues;
}

function parts(date: string): [number, number, number] {
  return date.split("-").map(Number) as [number, number, number];
}

function iso(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The date `months` after `date`'s month, on `anchorDay` (clamped to the month's length). */
export function addMonthsClamped(date: string, months: number, anchorDay: number): string {
  const [y, m] = parts(date);
  const index = y * 12 + (m - 1) + months;
  const ny = Math.floor(index / 12);
  const nm = (index % 12) + 1;
  return iso(ny, nm, Math.min(anchorDay, daysInMonth(ny, nm)));
}

const DAY_STEPS: Record<string, number> = { daily: 1, weekly: 7, everyOtherWeek: 14, every4Weeks: 28 };
const MONTH_STEPS: Record<string, number> = { monthly: 1, everyOtherMonth: 2, every3Months: 3, every4Months: 4, twiceAYear: 6, yearly: 12, everyOtherYear: 24 };

export interface Occurrence {
  date: string;
  /** True for frequencies whose exact days YNAB does not document (twiceAMonth). */
  approximate: boolean;
}

/**
 * Dates a scheduled transaction falls on from `date_next` through `until`, at most `max` of them.
 * Monthly-style frequencies keep the day of `date_first` (clamped to short months).
 */
export function occurrences(st: ScheduledTransaction, until: string, max = 400): Occurrence[] {
  const out: Occurrence[] = [];
  let current = st.date_next;
  if (!current || current > until) return out;
  const anchorDay = parts(st.date_first || st.date_next)[2];
  if (st.frequency === "never") return [{ date: current, approximate: false }];
  const dayStep = DAY_STEPS[st.frequency];
  const monthStep = MONTH_STEPS[st.frequency];
  if (dayStep !== undefined) {
    while (current <= until && out.length < max) {
      out.push({ date: current, approximate: false });
      const [y, m, d] = parts(current);
      current = iso(y, m, d + dayStep);
    }
    return out;
  }
  if (monthStep !== undefined) {
    while (current <= until && out.length < max) {
      out.push({ date: current, approximate: false });
      current = addMonthsClamped(current, monthStep, anchorDay);
    }
    return out;
  }
  if (st.frequency === "twiceAMonth") {
    const first = Math.min(anchorDay, 28);
    const days = [first, first <= 15 ? first + 15 : first - 15].sort((a, b) => a - b) as [number, number];
    let [y, m] = parts(current);
    while (out.length < max) {
      for (const day of days) {
        const date = iso(y, m, Math.min(day, daysInMonth(y, m)));
        if (date >= current && date <= until && out.length < max) out.push({ date, approximate: true });
      }
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
      if (iso(y, m, 1) > until) break;
    }
    return out;
  }
  // Unknown frequency: only the next date is known.
  return [{ date: current, approximate: true }];
}
