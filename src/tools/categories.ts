/** Category and category group tools, including month assignments and moving money. */
import { InputError, SafetyError, describeError } from "../core/errors.ts";
import { formatMilliunits, toMilliunits } from "../core/money.ts";
import { boundedText, exactId, isoDate, readBudgetId, readMonth, serverKnowledge, strictBoolean, writeBudgetId, writeMonth } from "../core/validate.ts";
import type { JournalInput } from "../store/journal.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { describeAmount, formatCategory, formatCategoryGroup } from "../ynab/format.ts";
import type { Category, CategoryGroup } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { amount, boolean, budgetIdRead, budgetIdWrite, enumOf, id, lastKnowledge, month, nullableText, object, string, text, typed, writeInput } from "./schemas.ts";
import { runWrite, send, type PlannedRequest, type Recovery, type StepFailure } from "./write.ts";

export const listCategories = defineQuery({
  name: "list_categories",
  title: "List categories (grouped)",
  description:
    "Category groups with their categories, exact IDs, and the current month's assigned (budgeted), activity and available (balance) amounts plus goal fields. Hidden and deleted are omitted unless include_hidden. Supports delta sync.",
  input: object({
    budget_id: budgetIdRead(),
    include_hidden: boolean({ description: "Include hidden and deleted groups and categories." }).optional(),
    last_knowledge_of_server: lastKnowledge().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const [{ category_groups, server_knowledge }, currency] = await Promise.all([api.listCategories(s.ynab, budgetId, knowledge), s.currency(budgetId)]);
    const includeHidden = input.include_hidden === true || knowledge !== undefined;
    return {
      category_groups: category_groups
        .filter((g) => includeHidden || (!g.hidden && !g.deleted))
        .map((g) => formatCategoryGroup(g, currency.decimal_digits, includeHidden)),
      server_knowledge,
      currency: currency.iso_code,
    };
  },
});

export const getCategory = defineQuery({
  name: "get_category",
  title: "Get category",
  description: "One category by exact ID, with the current month's amounts and goal fields.",
  input: object({ budget_id: budgetIdRead(), category_id: id("Exact category UUID.") }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const categoryId = exactId("category", input.category_id);
    const [category, currency] = await Promise.all([api.getCategory(s.ynab, budgetId, categoryId), s.currency(budgetId)]);
    return { category: formatCategory(category, currency.decimal_digits) };
  },
});

export const getMonthCategory = defineQuery({
  name: "get_month_category",
  title: "Get category for a month",
  description: 'One category\'s assigned, activity and available amounts for a specific month ("current" allowed for reads).',
  input: object({ budget_id: budgetIdRead(), month: month('Plan month, or "current".'), category_id: id("Exact category UUID.") }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthValue = readMonth(input.month);
    const categoryId = exactId("category", input.category_id);
    const [category, currency] = await Promise.all([api.getMonthCategory(s.ynab, budgetId, monthValue, categoryId), s.currency(budgetId)]);
    return { month: monthValue, category: formatCategory(category, currency.decimal_digits) };
  },
});

export const searchCategories = defineQuery({
  name: "search_categories",
  title: "Search categories by name",
  description:
    "Find categories whose name or group name contains the text (case-insensitive). Read-only helper for finding exact IDs; writes never accept names.",
  input: object({ budget_id: budgetIdRead(), query: string({ description: "Text to find.", minLength: 1 }), include_hidden: boolean({ description: "Include hidden categories." }).optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const needle = input.query.trim().toLowerCase();
    if (!needle) throw new InputError("query must not be blank.");
    const [{ category_groups }, currency] = await Promise.all([api.listCategories(s.ynab, budgetId), s.currency(budgetId)]);
    const matches = category_groups.flatMap((g) =>
      g.categories
        .filter((c) => !c.deleted && (input.include_hidden || !c.hidden))
        .filter((c) => c.name.toLowerCase().includes(needle) || g.name.toLowerCase().includes(needle))
        .map((c) => ({ ...formatCategory({ ...c, category_group_name: g.name }, currency.decimal_digits), exact_name_match: c.name.toLowerCase() === needle })),
    );
    return { matches: matches.slice(0, 50), total: matches.length };
  },
});

function assertAssignable(category: Category, field: string): void {
  if (category.deleted) throw new SafetyError(`${field} ${category.id} is deleted.`);
  if (category.internal || category.category_group_name === "Internal Master Category") {
    throw new SafetyError(`${field} "${category.name}" is an internal YNAB category; money cannot be assigned to it.`);
  }
}

export const updateMonthCategory = defineMutation({
  name: "update_month_category",
  title: "Set a category's assigned amount for a month",
  description:
    "Set the assigned (budgeted) amount of one category in one exact month to an absolute value. Reads the current value first, journals it for undo. Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    month: month("Exact plan month (\"current\" is refused on writes)."),
    category_id: id("Exact category UUID."),
    budgeted: amount("New assigned amount for the month (absolute, not a change)."),
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const monthValue = writeMonth(input.month);
    const categoryId = exactId("category", input.category_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const budgeted = toMilliunits(input.budgeted, digits, { field: "budgeted" });
    const before = await api.getMonthCategory(s.ynab, budgetId, monthValue, categoryId);
    assertAssignable(before, "category_id");
    if (before.budgeted === budgeted) throw new SafetyError(`"${before.name}" already has ${formatMilliunits(budgeted, digits)} assigned for ${monthValue}; nothing to change.`);
    const delta = budgeted - before.budgeted;
    return runWrite(s, input, {
      tool: "update_month_category",
      budget_id: budgetId,
      summary: `Set "${before.name}" assigned for ${monthValue} from ${describeAmount(before.budgeted, digits, currency.iso_code)} to ${describeAmount(budgeted, digits, currency.iso_code)}.`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/months/${monthValue}/categories/${categoryId}`, body: { category: { budgeted } } }],
      state: { category_id: categoryId, month: monthValue, budgeted: before.budgeted, balance: before.balance },
      details: {
        category_name: before.name,
        budgeted_before: formatMilliunits(before.budgeted, digits),
        budgeted_after: formatMilliunits(budgeted, digits),
        available_after: formatMilliunits(before.balance + delta, digits),
      },
      warnings: before.balance + delta < 0 ? [`"${before.name}" will be overspent by ${formatMilliunits(-(before.balance + delta), digits)}.`] : [],
      finish: ([response]) => ({ category: formatCategory((response as { data: { category: Category } }).data.category, digits) }),
      verify: (result) => {
        const after = result.category as { budgeted_milliunits: number };
        const issues: string[] = [];
        if ((result.category as { id: string }).id !== categoryId) issues.push(`category id is ${(result.category as { id: string }).id}, expected ${categoryId}`);
        if (after.budgeted_milliunits !== budgeted) issues.push(`assigned is ${after.budgeted_milliunits}, expected ${budgeted} milliunits`);
        return issues;
      },
      journal: () => ({
        budget_id: budgetId,
        tool: "update_month_category",
        summary: `Assigned for "${before.name}" in ${monthValue}: ${formatMilliunits(before.budgeted, digits)} → ${formatMilliunits(budgeted, digits)}.`,
        undo: { type: "restore_month_categories", month: monthValue, rows: [{ category_id: categoryId, budgeted: before.budgeted, expected_budgeted: budgeted }] },
        before: { category_id: categoryId, budgeted: before.budgeted },
        after: { category_id: categoryId, budgeted },
      }),
    });
  },
});

export const moveCategoryBudget = defineMutation({
  name: "move_category_budget",
  title: "Move money between categories",
  description:
    "Move an assigned amount from one category to another in one exact month: reads both categories, then sets the source lower and the destination higher (two writes). If the second write fails, both categories are read again and the first write is reversed only when that read proves the second did not take effect. Refuses to overspend the source unless allow_overspend: true. Journaled for undo; preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    month: month("Exact plan month (\"current\" is refused on writes)."),
    from_category_id: id("Exact UUID of the category to take money from."),
    to_category_id: id("Exact UUID of the category to give money to."),
    amount: amount("Amount to move (positive)."),
    allow_overspend: boolean({ description: "Allow the source category's available balance to go negative." }).optional(),
  }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const monthValue = writeMonth(input.month);
    const fromId = exactId("category", input.from_category_id, "from_category_id");
    const toId = exactId("category", input.to_category_id, "to_category_id");
    if (fromId === toId) throw new InputError("from_category_id and to_category_id must differ.");
    const allowOverspend = strictBoolean(input.allow_overspend, "allow_overspend") === true;
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const moved = toMilliunits(input.amount, digits, { field: "amount", allowNegative: false, allowZero: false });
    const [from, to] = await Promise.all([
      api.getMonthCategory(s.ynab, budgetId, monthValue, fromId),
      api.getMonthCategory(s.ynab, budgetId, monthValue, toId),
    ]);
    assertAssignable(from, "from_category_id");
    assertAssignable(to, "to_category_id");
    if (from.balance - moved < 0 && !allowOverspend) {
      throw new SafetyError(
        `"${from.name}" has ${formatMilliunits(from.balance, digits)} available; moving ${formatMilliunits(moved, digits)} would overspend it. Pass allow_overspend: true to do it anyway.`,
      );
    }
    const fromAfter = from.budgeted - moved;
    const toAfter = to.budgeted + moved;
    toMilliunits(formatMilliunits(fromAfter, 3), digits, { field: "source assigned after move" });
    toMilliunits(formatMilliunits(toAfter, 3), digits, { field: "destination assigned after move" });
    const fromPath = ynabPath`/plans/${budgetId}/months/${monthValue}/categories/${fromId}`;
    const toPath = ynabPath`/plans/${budgetId}/months/${monthValue}/categories/${toId}`;
    const requests: PlannedRequest[] = [
      { method: "PATCH", path: fromPath, body: { category: { budgeted: fromAfter } } },
      { method: "PATCH", path: toPath, body: { category: { budgeted: toAfter } } },
    ];
    const label = describeAmount(moved, digits, currency.iso_code);
    const before = { from: { id: fromId, budgeted: from.budgeted, balance: from.balance }, to: { id: toId, budgeted: to.budgeted, balance: to.balance } };
    const restoreSource = {
      type: "restore_month_categories" as const,
      month: monthValue,
      rows: [{ category_id: fromId, budgeted: from.budgeted, expected_budgeted: fromAfter }],
    };

    /**
     * A step failed. Read both categories again and decide from what YNAB now shows. The source is
     * put back only when the destination still has exactly its old assigned amount, which proves
     * the second write did not take effect; any other value means someone else changed it, and
     * nothing is touched.
     */
    const recover = async (failure: StepFailure): Promise<Recovery> => {
      const [fromNow, toNow] = await Promise.all([
        api.getMonthCategory(s.ynab, budgetId, monthValue, fromId),
        api.getMonthCategory(s.ynab, budgetId, monthValue, toId),
      ]);
      const observed = {
        from: { id: fromId, budgeted: fromNow.budgeted, balance: fromNow.balance },
        to: { id: toId, budgeted: toNow.budgeted, balance: toNow.balance },
      };
      const sourceState = fromNow.budgeted === fromAfter ? "applied" : fromNow.budgeted === from.budgeted ? "unchanged" : "other";
      const destinationState = toNow.budgeted === toAfter ? "applied" : toNow.budgeted === to.budgeted ? "unchanged" : "other";
      const failed = describeError(failure.error);
      const facts = `Observed after the failure: "${from.name}" assigned ${formatMilliunits(fromNow.budgeted, digits)}, "${to.name}" assigned ${formatMilliunits(toNow.budgeted, digits)}.`;

      // Only a sent second PATCH can explain the destination's new value. If it was never sent
      // (the first PATCH itself failed), a matching destination is someone else's edit: claiming the
      // move, or journaling an undo for it, could later overwrite that edit.
      if (sourceState === "applied" && destinationState === "applied" && failure.completed >= 1) {
        return {
          kind: "applied",
          responses: [{ data: { category: fromNow } }, { data: { category: toNow } }],
          note: `A step reported an error (${failed}), but reading both categories again shows the whole move was applied.`,
        };
      }
      if (sourceState === "unchanged" && destinationState === "unchanged" && failure.completed === 0) {
        return { kind: "failed", uncertain: false, journal: null, message: `The move failed (${failed}). Reading both categories again shows nothing changed.` };
      }
      if (sourceState === "applied" && destinationState === "unchanged") {
        // The destination proves the second write did not take effect: put the source back.
        const journalFor = (outcome: string, undo: typeof restoreSource | null, after: unknown): JournalInput => ({
          budget_id: budgetId,
          tool: "move_category_budget",
          summary: `PARTIAL move: "${from.name}" was lowered by ${label} for ${monthValue} but "${to.name}" was not raised; ${outcome}.`,
          undo,
          before,
          after,
          note: `Second write failed: ${failed}. ${facts}`,
        });
        try {
          const response = await send(s, { method: "PATCH", path: fromPath, body: { category: { budgeted: from.budgeted } } });
          const restored = (response as { data?: { category?: Category } } | null)?.data?.category;
          if (restored?.id === fromId && restored.budgeted === from.budgeted) {
            const after = { from: { id: fromId, budgeted: restored.budgeted, balance: restored.balance }, to: observed.to };
            return {
              kind: "failed",
              uncertain: false,
              journal: journalFor("the source was put back", null, after),
              message: `The move failed: "${from.name}" was lowered but raising "${to.name}" failed (${failed}). Reading both again proved "${to.name}" was unchanged, so "${from.name}" was put back to ${formatMilliunits(from.budgeted, digits)}. Net effect: nothing moved.`,
            };
          }
          return {
            kind: "failed",
            uncertain: true,
            // Undoable: the undo re-reads the source and skips it if it is already back.
            journal: journalFor("putting the source back could not be confirmed; check it, then undo this entry if it is still lowered", restoreSource, observed),
            message: `PARTIAL MOVE: "${from.name}" was lowered by ${label} but "${to.name}" was not raised. Putting "${from.name}" back returned an unexpected result, so it may not have been applied. Check "${from.name}" before doing anything else.`,
          };
        } catch (compensationError) {
          return {
            kind: "failed",
            uncertain: true,
            journal: journalFor("putting the source back failed; undo this entry to restore it", restoreSource, observed),
            message: `PARTIAL MOVE: "${from.name}" was lowered by ${label} for ${monthValue} but "${to.name}" was not raised, and putting "${from.name}" back also failed (${describeError(compensationError)}). Undo the journal entry to restore it, after checking its current value.`,
          };
        }
      }
      // Anything else means YNAB shows values this move did not produce: touch nothing.
      return {
        kind: "failed",
        uncertain: true,
        journal: {
          budget_id: budgetId,
          tool: "move_category_budget",
          summary: `UNCERTAIN move of ${label} from "${from.name}" to "${to.name}" for ${monthValue}.`,
          undo: null,
          uncertain: true,
          before,
          after: observed,
          note: `Step ${failure.completed + 1} failed: ${failed}. ${facts} ${
            failure.completed === 0 ? `The first write's outcome is unknown and the second was never sent, so "${to.name}"'s value was not set by this move.` : "These values were not produced by this move alone."
          } Nothing was reversed.`,
        },
        message: `The move failed part way (${failed}), and the categories now hold values this move did not produce (${facts}). Nothing was reversed. Inspect both categories in YNAB before changing anything.`,
      };
    };

    return runWrite(s, input, {
      tool: "move_category_budget",
      budget_id: budgetId,
      summary: `Move ${label} from "${from.name}" to "${to.name}" for ${monthValue}.`,
      requests,
      state: { month: monthValue, ...before },
      safety: { allow_overspend: allowOverspend },
      details: {
        from: { name: from.name, assigned_before: formatMilliunits(from.budgeted, digits), assigned_after: formatMilliunits(fromAfter, digits), available_after: formatMilliunits(from.balance - moved, digits) },
        to: { name: to.name, assigned_before: formatMilliunits(to.budgeted, digits), assigned_after: formatMilliunits(toAfter, digits), available_after: formatMilliunits(to.balance + moved, digits) },
      },
      warnings: from.balance - moved < 0 ? [`"${from.name}" will be overspent by ${formatMilliunits(-(from.balance - moved), digits)}.`] : [],
      finish: (responses) => {
        const [a, b] = responses.map((r) => (r as { data: { category: Category } }).data.category);
        return { from: formatCategory(a as Category, digits), to: formatCategory(b as Category, digits) };
      },
      verify: (result) => {
        const issues: string[] = [];
        const a = result.from as { id: string; budgeted_milliunits: number };
        const b = result.to as { id: string; budgeted_milliunits: number };
        if (a.id !== fromId) issues.push(`source id is ${a.id}, expected ${fromId}`);
        if (b.id !== toId) issues.push(`destination id is ${b.id}, expected ${toId}`);
        if (a.budgeted_milliunits !== fromAfter) issues.push(`source assigned is ${a.budgeted_milliunits}, expected ${fromAfter}`);
        if (b.budgeted_milliunits !== toAfter) issues.push(`destination assigned is ${b.budgeted_milliunits}, expected ${toAfter}`);
        return issues;
      },
      recover,
      journal: () => ({
        budget_id: budgetId,
        tool: "move_category_budget",
        summary: `Moved ${label} from "${from.name}" to "${to.name}" for ${monthValue}.`,
        undo: {
          type: "restore_month_categories",
          month: monthValue,
          rows: [
            { category_id: fromId, budgeted: from.budgeted, expected_budgeted: fromAfter },
            { category_id: toId, budgeted: to.budgeted, expected_budgeted: toAfter },
          ],
        },
        before,
        after: { from: { id: fromId, budgeted: fromAfter }, to: { id: toId, budgeted: toAfter } },
      }),
    });
  },
});

const GOAL_FREQUENCIES = ["monthly", "weekly", "yearly"] as const;

const goalFields = {
  goal_target: typed<string | number | null>({ type: ["string", "number", "null"], description: "Target amount in currency units (null removes the target)." }).optional(),
  goal_target_date: typed<string | null>({ type: ["string", "null"], description: "Target date YYYY-MM-DD (null removes it)." }).optional(),
  goal_frequency: enumOf(GOAL_FREQUENCIES, "Make a recurring 'NEED' target that repeats at this frequency (needs goal_target).").optional(),
  goal_needs_whole_amount: typed<boolean | null>({ type: ["boolean", "null"], description: "NEED goals: true = 'Set aside another', false = 'Refill up to'." }).optional(),
};

type GoalInput = {
  goal_target?: string | number | null | undefined;
  goal_target_date?: string | null | undefined;
  goal_frequency?: (typeof GOAL_FREQUENCIES)[number] | undefined;
  goal_needs_whole_amount?: boolean | null | undefined;
};

function goalBody(input: GoalInput, digits: number): api.SaveCategoryBody {
  const body: api.SaveCategoryBody = {};
  if (input.goal_target !== undefined) {
    body.goal_target = input.goal_target === null ? null : toMilliunits(input.goal_target, digits, { field: "goal_target", allowNegative: false });
  }
  if (input.goal_target_date !== undefined) body.goal_target_date = input.goal_target_date === null ? null : isoDate(input.goal_target_date, "goal_target_date");
  if (input.goal_frequency !== undefined) {
    if (!(GOAL_FREQUENCIES as readonly string[]).includes(input.goal_frequency)) throw new InputError("goal_frequency must be monthly, weekly or yearly.");
    if (input.goal_target === undefined || input.goal_target === null) throw new InputError("goal_frequency needs goal_target.");
    body.goal_frequency = input.goal_frequency;
  }
  if (input.goal_needs_whole_amount !== undefined) body.goal_needs_whole_amount = input.goal_needs_whole_amount;
  return body;
}

export const createCategory = defineMutation({
  name: "create_category",
  title: "Create category",
  description: "Create a category in an exact category group, optionally with a target (goal). Journaled for audit (the API cannot delete categories). Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    category_group_id: id("Exact category group UUID (not an internal group)."),
    name: text(100, "Category name."),
    note: nullableText(500, "Note.").optional(),
    ...goalFields,
  }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const groupId = exactId("category_group", input.category_group_id);
    const name = boundedText(input.name, "name", 100);
    if (!name || !name.trim()) throw new InputError("name must not be blank.");
    const currency = await s.currency(budgetId);
    const note = boundedText(input.note, "note", 500);
    const body: api.SaveCategoryBody = { name, category_group_id: groupId, ...(note !== undefined ? { note } : {}), ...goalBody(input, currency.decimal_digits) };
    return runWrite(s, input, {
      tool: "create_category",
      budget_id: budgetId,
      summary: `Create category "${name}" in group ${groupId}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/categories`, body: { category: body } }],
      finish: ([response]) => ({ category: formatCategory((response as { data: { category: Category } }).data.category, currency.decimal_digits) }),
      verify: (result) => ((result.category as { name: string }).name === name ? [] : ["category name differs from the request"]),
      journal: (result) => ({ budget_id: budgetId, tool: "create_category", summary: `Created category "${name}".`, undo: null, after: result.category, note: "YNAB's API cannot delete categories; hide or delete it in YNAB if needed." }),
    });
  },
});

export const updateCategory = defineMutation({
  name: "update_category",
  title: "Update category",
  description:
    "Rename a category, change its note, move it to another exact group, or change its target. Name/note/group changes are journaled for undo (target changes are recorded but not reversible). Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    category_id: id("Exact category UUID."),
    name: text(100, "New name.").optional(),
    note: nullableText(500, "New note (null clears it).").optional(),
    category_group_id: id("Exact UUID of the group to move the category to.").optional(),
    ...goalFields,
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const categoryId = exactId("category", input.category_id);
    const currency = await s.currency(budgetId);
    const body: api.SaveCategoryBody = goalBody(input, currency.decimal_digits);
    if (input.name !== undefined) {
      const name = boundedText(input.name, "name", 100);
      if (!name || !name.trim()) throw new InputError("name must not be blank.");
      body.name = name;
    }
    if (input.note !== undefined) body.note = boundedText(input.note, "note", 500) ?? null;
    if (input.category_group_id !== undefined) body.category_group_id = exactId("category_group", input.category_group_id);
    if (Object.keys(body).length === 0) throw new InputError("Give at least one field to change.");
    const before = await api.getCategory(s.ynab, budgetId, categoryId);
    if (before.deleted) throw new SafetyError(`Category ${categoryId} is deleted.`);
    const restore: { name?: string; note?: string | null; category_group_id?: string } = {};
    const expected: { name?: string; note?: string | null; category_group_id?: string } = {};
    if (body.name !== undefined) {
      restore.name = before.name;
      expected.name = body.name ?? before.name;
    }
    if (body.note !== undefined) {
      restore.note = before.note ?? null;
      expected.note = body.note;
    }
    if (body.category_group_id !== undefined) {
      restore.category_group_id = before.category_group_id;
      expected.category_group_id = body.category_group_id;
    }
    const goalChanged = ["goal_target", "goal_target_date", "goal_frequency", "goal_needs_whole_amount"].some((k) => k in body);
    return runWrite(s, input, {
      tool: "update_category",
      budget_id: budgetId,
      summary: `Update category "${before.name}" (${Object.keys(body).join(", ")}).`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/categories/${categoryId}`, body: { category: body } }],
      state: { name: before.name, note: before.note ?? null, category_group_id: before.category_group_id, goal_target: before.goal_target ?? null },
      finish: ([response]) => ({ category: formatCategory((response as { data: { category: Category } }).data.category, currency.decimal_digits) }),
      journal: (result) => ({
        budget_id: budgetId,
        tool: "update_category",
        summary: `Updated category "${before.name}" (${Object.keys(body).join(", ")}).`,
        undo: Object.keys(restore).length > 0 ? { type: "restore_category", id: categoryId, restore, expected } : null,
        before: formatCategory(before, currency.decimal_digits),
        after: result.category,
        ...(goalChanged ? { note: "Target (goal) changes are recorded here but cannot be reversed automatically." } : {}),
      }),
    });
  },
});

export const createCategoryGroup = defineMutation({
  name: "create_category_group",
  title: "Create category group",
  description: "Create a category group (name up to 50 characters). Journaled for audit. Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({ budget_id: budgetIdWrite(), name: text(50, "Group name (max 50 characters).") }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const name = boundedText(input.name, "name", 50);
    if (!name || !name.trim()) throw new InputError("name must not be blank.");
    return runWrite(s, input, {
      tool: "create_category_group",
      budget_id: budgetId,
      summary: `Create category group "${name}".`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/category_groups`, body: { category_group: { name } } }],
      finish: ([response]) => {
        const group = (response as { data?: { category_group?: CategoryGroup } } | null)?.data?.category_group;
        // A 2xx without the new group cannot prove what was created: handle it as an uncertain outcome.
        if (!group || typeof group !== "object" || typeof group.id !== "string") throw new Error("YNAB returned no category group in a successful response.");
        return { category_group: group };
      },
      verify: (result) => (result.category_group.name === name ? [] : [`name: requested "${name}", YNAB has "${result.category_group.name}"`]),
      journal: (result) => ({ budget_id: budgetId, tool: "create_category_group", summary: `Created category group "${name}".`, undo: null, after: result.category_group }),
    });
  },
});

export const updateCategoryGroup = defineMutation({
  name: "update_category_group",
  title: "Rename category group",
  description: "Rename a category group by exact ID. Journaled for undo; preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({ budget_id: budgetIdWrite(), category_group_id: id("Exact category group UUID."), name: text(50, "New name (max 50 characters).") }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const groupId = exactId("category_group", input.category_group_id);
    const name = boundedText(input.name, "name", 50);
    if (!name || !name.trim()) throw new InputError("name must not be blank.");
    const { category_groups } = await api.listCategories(s.ynab, budgetId);
    const before = category_groups.find((g) => g.id === groupId);
    if (!before || before.deleted) throw new InputError(`No category group ${groupId} in this plan.`);
    if (before.internal) throw new SafetyError("Internal YNAB category groups cannot be renamed.");
    if (before.name === name) throw new SafetyError(`The group is already named "${name}".`);
    return runWrite(s, input, {
      tool: "update_category_group",
      budget_id: budgetId,
      summary: `Rename category group "${before.name}" to "${name}".`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/category_groups/${groupId}`, body: { category_group: { name } } }],
      state: { name: before.name },
      finish: ([response]) => ({ category_group: (response as { data: { category_group: CategoryGroup } }).data.category_group }),
      verify: (result) => ((result.category_group as CategoryGroup).name === name ? [] : ["group name differs from the request"]),
      journal: () => ({
        budget_id: budgetId,
        tool: "update_category_group",
        summary: `Renamed category group "${before.name}" to "${name}".`,
        undo: { type: "restore_category_group", id: groupId, restore: { name: before.name }, expected: { name } },
        before: { name: before.name },
        after: { name },
      }),
    });
  },
});

export const categoryGroup: ToolGroup = {
  key: "categories",
  title: "Categories",
  description: "Read categories and month amounts, set assigned amounts, move money between categories, and manage categories and groups.",
  tools: [listCategories, getCategory, getMonthCategory, searchCategories, updateMonthCategory, moveCategoryBudget, createCategory, updateCategory, createCategoryGroup, updateCategoryGroup],
};
