/** Payee and payee location tools. */
import { LIMITS } from "../config.ts";
import { InputError, SafetyError } from "../core/errors.ts";
import { boundedInt, boundedText, exactId, oneOf, optionalExactId, readBudgetId, serverKnowledge, strictBoolean, writeBudgetId } from "../core/validate.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { formatPayee, page } from "../ynab/format.ts";
import type { Payee } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { boolean, budgetIdRead, budgetIdWrite, enumOf, id, lastKnowledge, limit, nullableId, object, offset, string, text, writeInput } from "./schemas.ts";
import { runWrite } from "./write.ts";

const CATEGORIZATIONS = ["history", "fixed", "none"] as const;
const RESERVED_PAYEE_PREFIXES = [/^transfer\s*:/i, /^starting balance/i, /^manual balance adjustment/i, /^reconciliation balance adjustment/i];

function payeeNameForSave(value: unknown): string {
  const name = boundedText(value, "name", 500);
  if (!name || !name.trim()) throw new InputError("name must not be blank.");
  if (RESERVED_PAYEE_PREFIXES.some((re) => re.test(name.trim()))) {
    throw new SafetyError('Payee names may not start with "Transfer :", "Starting Balance" or a balance adjustment name.');
  }
  return name;
}

export const listPayees = defineQuery({
  name: "list_payees",
  title: "List payees",
  description: "Payees with exact IDs (transfer payees show transfer_account_id). Deleted payees are omitted except in delta responses. Supports delta sync and paging.",
  input: object({
    budget_id: budgetIdRead(),
    include_hidden: boolean({ description: "Include hidden payees." }).optional(),
    last_knowledge_of_server: lastKnowledge().optional(),
    limit: limit().optional(),
    offset: offset().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const rows = boundedInt(input.limit, "limit", 1, LIMITS.maxRows, LIMITS.maxRows);
    const skip = boundedInt(input.offset, "offset", 0, 1_000_000, 0);
    const { payees, server_knowledge } = await api.listPayees(s.ynab, budgetId, knowledge);
    const visible = knowledge !== undefined ? payees : payees.filter((p) => !p.deleted && (input.include_hidden || !p.hidden));
    const sorted = [...visible].sort((a, b) => a.name.localeCompare(b.name));
    const p = page(sorted, rows, skip);
    return { payees: p.rows.map(formatPayee), total: p.total, returned: p.returned, has_more: p.has_more, next_offset: p.next_offset, server_knowledge };
  },
});

export const getPayee = defineQuery({
  name: "get_payee",
  title: "Get payee",
  description: "One payee by exact ID.",
  input: object({ budget_id: budgetIdRead(), payee_id: id("Exact payee UUID.") }),
  run: async (s, input) => ({ payee: formatPayee(await api.getPayee(s.ynab, readBudgetId(input.budget_id), exactId("payee", input.payee_id))) }),
});

export const searchPayees = defineQuery({
  name: "search_payees",
  title: "Search payees by name",
  description: "Find payees whose name contains the text (case-insensitive). Read-only helper for finding exact IDs; writes never accept names.",
  input: object({ budget_id: budgetIdRead(), query: string({ description: "Text to find.", minLength: 1 }) }),
  run: async (s, input) => {
    const needle = input.query.trim().toLowerCase();
    if (!needle) throw new InputError("query must not be blank.");
    const { payees } = await api.listPayees(s.ynab, readBudgetId(input.budget_id));
    const matches = payees
      .filter((p) => !p.deleted && p.name.toLowerCase().includes(needle))
      .map((p) => ({ ...formatPayee(p), exact_name_match: p.name.toLowerCase() === needle }));
    return { matches: matches.slice(0, 50), total: matches.length };
  },
});

/** YNAB compares payee names without regard to case or surrounding space. */
function samePayeeName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export const createPayee = defineMutation({
  name: "create_payee",
  title: "Create payee",
  description: "Create a payee. The name must not match another payee's (YNAB ignores case). Journaled for audit. Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({ budget_id: budgetIdWrite(), name: text(500, "Payee name.") }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const name = payeeNameForSave(input.name);
    const { payees } = await api.listPayees(s.ynab, budgetId);
    const clash = payees.filter((p) => !p.deleted && samePayeeName(p.name, name));
    if (clash.length > 0) {
      throw new SafetyError(
        `A payee named "${clash[0]?.name}" already exists (${clash[0]?.id}); YNAB ignores case, so another would be ambiguous. Use its payee_id instead.`,
      );
    }
    return runWrite(s, input, {
      tool: "create_payee",
      budget_id: budgetId,
      summary: `Create payee "${name}".`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/payees`, body: { payee: { name } } }],
      state: { name_collisions: clash.map((p) => p.id), payee_count: payees.filter((p) => !p.deleted).length },
      finish: ([response]) => ({ payee: formatPayee((response as { data: { payee: Payee } }).data.payee) }),
      verify: (result) => (samePayeeName((result.payee as { name: string }).name, name) ? [] : ["payee name differs from the request"]),
      journal: (result) => ({ budget_id: budgetId, tool: "create_payee", summary: `Created payee "${name}".`, undo: null, after: result.payee }),
    });
  },
});

export const updatePayee = defineMutation({
  name: "update_payee",
  title: "Update payee",
  description:
    "Rename a payee, hide it, or set how its new transactions are categorized (history, fixed with default_category_id, none). Transfer payees cannot be changed. Journaled for undo; preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    payee_id: id("Exact payee UUID."),
    name: text(500, "New name.").optional(),
    hidden: boolean({ description: "Hide the payee from suggestions." }).optional(),
    categorization: enumOf(CATEGORIZATIONS, "history, fixed or none.").optional(),
    default_category_id: nullableId("Exact category UUID used when categorization is fixed (null clears it).").optional(),
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const payeeId = exactId("payee", input.payee_id);
    const body: api.SavePayeeBody = {};
    if (input.name !== undefined) body.name = payeeNameForSave(input.name);
    const hidden = strictBoolean(input.hidden, "hidden");
    if (hidden !== undefined) body.hidden = hidden;
    if (input.categorization !== undefined) body.categorization = oneOf(CATEGORIZATIONS, input.categorization, "categorization");
    if (input.default_category_id !== undefined) body.default_category_id = optionalExactId("category", input.default_category_id, "default_category_id") ?? null;
    if (Object.keys(body).length === 0) throw new InputError("Give at least one field to change.");
    const before = await api.getPayee(s.ynab, budgetId, payeeId);
    if (before.deleted) throw new SafetyError(`Payee ${payeeId} is deleted.`);
    if (before.transfer_account_id) throw new SafetyError("Transfer payees cannot be renamed or hidden.");
    let nameCollisions: string[] = [];
    if (body.name !== undefined && !samePayeeName(body.name, before.name)) {
      const { payees } = await api.listPayees(s.ynab, budgetId);
      nameCollisions = payees.filter((p) => !p.deleted && p.id !== payeeId && samePayeeName(p.name, body.name as string)).map((p) => p.id);
      if (nameCollisions.length > 0) throw new SafetyError(`Another payee (${nameCollisions[0]}) already has the name "${body.name}"; YNAB ignores case. Choose a different name.`);
    }
    const restore: api.SavePayeeBody = {};
    const expected: api.SavePayeeBody = {};
    for (const key of Object.keys(body) as Array<keyof api.SavePayeeBody>) {
      (restore as Record<string, unknown>)[key] = (before as unknown as Record<string, unknown>)[key] ?? null;
      (expected as Record<string, unknown>)[key] = body[key];
    }
    return runWrite(s, input, {
      tool: "update_payee",
      budget_id: budgetId,
      summary: `Update payee "${before.name}"${body.name ? ` → "${body.name}"` : ""} (${Object.keys(body).join(", ")}).`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/payees/${payeeId}`, body: { payee: body } }],
      state: { payee: formatPayee(before), name_collisions: nameCollisions },
      finish: ([response]) => ({ payee: formatPayee((response as { data: { payee: Payee } }).data.payee) }),
      verify: (result) => {
        const after = result.payee as Record<string, unknown>;
        return Object.entries(body)
          .filter(([key, value]) => (after[key] ?? null) !== (value ?? null))
          .map(([key]) => `${key} differs from the request`);
      },
      journal: (result) => ({
        budget_id: budgetId,
        tool: "update_payee",
        summary: `Updated payee "${before.name}" (${Object.keys(body).join(", ")}).`,
        undo: { type: "restore_payee", id: payeeId, restore, expected },
        before: formatPayee(before),
        after: result.payee,
      }),
    });
  },
});

export const listPayeeLocations = defineQuery({
  name: "list_payee_locations",
  title: "List payee locations",
  description: "GPS locations YNAB's mobile apps stored for payees: all of them, or one payee's when payee_id is given.",
  input: object({ budget_id: budgetIdRead(), payee_id: id("Exact payee UUID to filter by.").optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const payeeId = input.payee_id === undefined ? undefined : exactId("payee", input.payee_id);
    const locations = await api.listPayeeLocations(s.ynab, budgetId, payeeId);
    return { payee_locations: locations.filter((l) => !l.deleted) };
  },
});

export const getPayeeLocation = defineQuery({
  name: "get_payee_location",
  title: "Get payee location",
  description: "One payee location by exact ID.",
  input: object({ budget_id: budgetIdRead(), payee_location_id: id("Exact payee location UUID.") }),
  run: async (s, input) => ({
    payee_location: await api.getPayeeLocation(s.ynab, readBudgetId(input.budget_id), exactId("payee_location", input.payee_location_id)),
  }),
});

export const payeeGroup: ToolGroup = {
  key: "payees",
  title: "Payees",
  description: "Read, search, create and update payees, and read payee locations.",
  tools: [listPayees, getPayee, searchPayees, createPayee, updatePayee, listPayeeLocations, getPayeeLocation],
};
