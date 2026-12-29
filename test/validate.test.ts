import { describe, expect, it } from "vitest";
import { InputError, SafetyError, sanitize } from "../src/core/errors.ts";
import {
  exactId,
  exactIdList,
  flagColor,
  isDatedTransactionId,
  importId,
  refusePayeeName,
  strictBoolean,
  writeMode,
  readBudgetId,
  readMonth,
  readTransactionId,
  scheduledDate,
  transactionDate,
  writeBudgetId,
  writeMonth,
  writeTransactionId,
  writeTransactionIdList,
} from "../src/core/validate.ts";
import { START } from "./helpers/harness.ts";
import { uid } from "./helpers/fake-ynab.ts";

const ID = uid(42);

describe("exact IDs", () => {
  it("writes refuse plan aliases and anything that is not a UUID", () => {
    expect(() => writeBudgetId("last-used")).toThrow(SafetyError);
    expect(() => writeBudgetId("default")).toThrow(SafetyError);
    expect(() => writeBudgetId(" Last-Used ")).toThrow(SafetyError);
    expect(() => writeBudgetId("My Budget")).toThrow(InputError);
    expect(() => writeBudgetId(undefined)).toThrow(InputError);
    expect(writeBudgetId(ID.toUpperCase())).toBe(ID);
  });

  it("reads accept the aliases", () => {
    expect(readBudgetId("last-used")).toBe("last-used");
    expect(readBudgetId("default")).toBe("default");
    expect(() => readBudgetId("Household")).toThrow(InputError);
  });

  it("never accepts names in place of IDs", () => {
    expect(() => exactId("category", "Groceries")).toThrow(/Names are not accepted/);
    expect(() => exactId("payee", `${ID} `)).toThrow(InputError);
    expect(() => exactId("account", `${ID}x`)).toThrow(InputError);
    expect(() => exactId("account", 42)).toThrow(InputError);
    expect(exactId("account", ID)).toBe(ID);
  });

  it("validates ID lists: non-empty, bounded, no duplicates", () => {
    expect(() => exactIdList("transaction", [], "ids")).toThrow(InputError);
    expect(() => exactIdList("transaction", [ID, ID], "ids")).toThrow(/duplicate/);
    expect(() => exactIdList("transaction", Array.from({ length: 26 }, (_, i) => uid(i + 1)), "ids")).toThrow(SafetyError);
    expect(exactIdList("transaction", [uid(1), uid(2)], "ids")).toHaveLength(2);
  });

});

describe("transaction IDs (plain or dated)", () => {
  const DATED = `${ID}_2026-12-24`;

  it("writes accept plain UUIDs (lowercased) and dated IDs with a real date (preserved verbatim)", () => {
    const MIXED_DATED = `${uid(0xabcdef).toUpperCase()}_2026-12-24`;
    expect(writeTransactionId(ID)).toBe(ID);
    expect(writeTransactionId(ID.toUpperCase())).toBe(ID);
    expect(writeTransactionId(DATED)).toBe(DATED);
    expect(writeTransactionId(MIXED_DATED)).toBe(MIXED_DATED);
    expect(readTransactionId(MIXED_DATED)).toBe(MIXED_DATED);
    expect(writeTransactionId(`${ID}_2024-02-29`)).toBe(`${ID}_2024-02-29`);
  });

  it("refuses impossible calendar dates for reads and writes", () => {
    for (const bad of [`${ID}_2026-02-30`, `${ID}_2026-13-01`, `${ID}_2026-00-10`, `${ID}_2025-02-29`, `${ID}_2026-12-32`]) {
      expect(isDatedTransactionId(bad)).toBe(false);
      expect(() => writeTransactionId(bad)).toThrow(/real date/);
      expect(() => readTransactionId(bad)).toThrow(/real date/);
    }
    expect(readTransactionId(DATED)).toBe(DATED);
  });

  it("refuses names and malformed IDs", () => {
    for (const bad of ["Groceries", `${ID}_`, `${ID}_20261224`, `${ID}-2026-12-24`, `${ID}_2026-12-24 `, `x${ID}_2026-12-24`, `${ID}_2026-12-24_2026-12-25`, 42, null, undefined]) {
      expect(() => writeTransactionId(bad)).toThrow(InputError);
    }
    expect(() => writeTransactionId("Paycheck")).toThrow(/Names are not accepted/);
  });

  it("lists: non-empty, bounded, no duplicates even when they differ only in case", () => {
    expect(writeTransactionIdList([ID, DATED], "ids")).toEqual([ID, DATED]);
    expect(() => writeTransactionIdList([], "ids")).toThrow(InputError);
    expect(() => writeTransactionIdList([DATED, DATED.toUpperCase()], "ids")).toThrow(/duplicate/);
    expect(() => writeTransactionIdList([ID, ID.toUpperCase()], "ids")).toThrow(/duplicate/);
    expect(() => writeTransactionIdList(Array.from({ length: 26 }, (_, i) => `${uid(i + 1)}_2026-12-01`), "ids")).toThrow(SafetyError);
    expect(() => writeTransactionIdList([ID, `${ID}_2026-02-30`], "ids")).toThrow(/ids\[1\]/);
  });

  it("every other entity kind stays a strict UUID", () => {
    const kinds = ["account", "category", "category_group", "payee", "payee_location", "scheduled_transaction", "transfer account", "transaction"] as const;
    for (const kind of kinds) {
      expect(() => exactId(kind, DATED)).toThrow(InputError);
      expect(() => exactIdList(kind, [DATED], "ids")).toThrow(InputError);
    }
    expect(() => writeBudgetId(DATED)).toThrow(InputError);
    expect(() => readBudgetId(DATED)).toThrow(InputError);
  });
});

describe("import_id", () => {
  it("is optional and never generated", () => {
    expect(importId(undefined)).toBeUndefined();
    expect(importId(null)).toBeUndefined();
  });

  it("allows YNAB's format up to 36 characters", () => {
    expect(importId("YNAB:-12340:2026-12-01:1")).toBe("YNAB:-12340:2026-12-01:1");
    expect(importId("a".repeat(36))).toHaveLength(36);
  });

  it("refuses long, empty or unusual values", () => {
    expect(() => importId("a".repeat(37))).toThrow(/at most 36/);
    expect(() => importId("")).toThrow(InputError);
    expect(() => importId("has space")).toThrow(InputError);
    expect(() => importId("emoji🙂")).toThrow(InputError);
    expect(() => importId(123)).toThrow(InputError);
  });
});

describe("dates and months", () => {
  it("refuses future transaction dates (one day of time-zone slack)", () => {
    expect(transactionDate("2026-12-17", START)).toBe("2026-12-17");
    expect(transactionDate("2026-12-18", START)).toBe("2026-12-18");
    expect(() => transactionDate("2026-12-19", START)).toThrow(/scheduled/);
    expect(() => transactionDate("2026-02-30", START)).toThrow(InputError);
    expect(() => transactionDate("12/01/2026", START)).toThrow(InputError);
  });

  it("bounds scheduled dates to the next five years", () => {
    expect(scheduledDate("2027-01-01", START)).toBe("2027-01-01");
    expect(() => scheduledDate("2026-12-01", START)).toThrow(InputError);
    expect(() => scheduledDate("2032-12-31", START)).toThrow(/five years/);
  });

  it('refuses "current" for write months', () => {
    expect(readMonth("current")).toBe("current");
    expect(() => writeMonth("current")).toThrow(SafetyError);
    expect(() => writeMonth("2026-12-15")).toThrow(/first day/);
    expect(writeMonth("2026-12-01")).toBe("2026-12-01");
  });
});

describe("other inputs", () => {
  it("refuses payee names on writes: exact payee_id only", () => {
    expect(() => refusePayeeName({ payee_name: "Grocer" }, "transaction")).toThrow(/payee_id/);
    expect(() => refusePayeeName({ payee_id: ID }, "transaction")).not.toThrow();
  });

  it("accepts only JSON booleans for flags", () => {
    expect(strictBoolean(true, "approved")).toBe(true);
    expect(strictBoolean(undefined, "approved")).toBeUndefined();
    expect(() => strictBoolean("false", "approved")).toThrow(/JSON boolean/);
    expect(() => strictBoolean(0, "approved")).toThrow(InputError);
  });

  it("clears flags with null or empty string", () => {
    expect(flagColor(null)).toBeNull();
    expect(flagColor("")).toBeNull();
    expect(flagColor("red")).toBe("red");
    expect(() => flagColor("pink")).toThrow(InputError);
  });

  it("requires an explicit write mode", () => {
    expect(() => writeMode({})).toThrow(/mode/);
    expect(() => writeMode({ dry_run: true } as never)).toThrow(/mode/);
    expect(writeMode({ mode: "preview" })).toBe("preview");
    expect(writeMode({ mode: "execute", preview_token: "a".repeat(64) })).toBe("execute");
    expect(() => writeMode({ mode: "execute" })).toThrow(/preview_token/);
    expect(() => writeMode({ mode: "preview", preview_token: "a".repeat(64) })).toThrow(InputError);
    expect(() => writeMode({ mode: "execute", preview_token: "short" })).toThrow(InputError);
    expect(() => writeMode({ mode: "direct" })).toThrow(InputError);
  });
});

describe("sanitize", () => {
  it("removes credentials but keeps YNAB IDs", () => {
    const message = sanitize(`Bearer abc.def-123 authorization: secret exsec2_abcdef token ${"x".repeat(40)} id ${ID} ${ID}_2026-12-24`);
    expect(message).not.toContain("abc.def-123");
    expect(message).not.toContain("exsec2_abcdef");
    expect(message).not.toContain("x".repeat(40));
    expect(message).toContain(ID);
    expect(message).toContain(`${ID}_2026-12-24`);
  });
});
