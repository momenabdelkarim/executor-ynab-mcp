/**
 * An in-memory fake of the YNAB API v1 endpoints this app uses, served through a `fetch`
 * function. No test ever reaches the network. It mirrors the YNAB behaviors the app's safety
 * rules depend on: transfer counterparts, split lines, import_id duplicates, ignored changes to
 * split parents, deleted rows in delta reads, and error bodies. Failures can be injected per
 * request, and every request is logged.
 */
import type {
  Account,
  Category,
  CategoryGroupWithCategories,
  MonthSummary,
  Payee,
  ScheduledTransaction,
  SubTransaction,
  Transaction,
} from "../../src/ynab/types.ts";

export const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const IDS = {
  user: uid(1),
  plan: uid(10),
  planJpy: uid(11),
  planKwd: uid(12),
  checking: uid(100),
  savings: uid(101),
  visa: uid(102),
  brokerage: uid(103),
  closed: uid(104),
  jpyCash: uid(110),
  kwdCash: uid(120),
  groupInternal: uid(200),
  groupCc: uid(201),
  groupBills: uid(202),
  groupEveryday: uid(203),
  rta: uid(300),
  ccVisa: uid(301),
  rent: uid(302),
  utilities: uid(303),
  groceries: uid(304),
  dining: uid(305),
  jpyFood: uid(310),
  kwdFood: uid(320),
  grocer: uid(400),
  landlord: uid(401),
  employer: uid(402),
  streaming: uid(403),
  startingBalance: uid(404),
  tpChecking: uid(410),
  tpSavings: uid(411),
  tpVisa: uid(412),
  tpBrokerage: uid(413),
  tpClosed: uid(414),
  tpJpy: uid(415),
  tpKwd: uid(416),
  schedRent: uid(500),
  schedPay: uid(501),
  schedTransfer: uid(502),
  schedSplit: uid(503),
};

export interface InjectedFailure {
  method: string;
  path: RegExp;
  /** An HTTP status, or "network" for a fetch that throws before a response. */
  status: number | "network";
  times: number;
  body?: unknown;
  /** A raw response body (not JSON-encoded), for malformed responses. */
  raw?: string;
  /** Apply the request first, then answer with the failure (an ambiguous outcome). */
  apply?: boolean;
}

export interface LoggedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  authorization: string | null;
  redirect: RequestRedirect | undefined;
}

interface Plan {
  id: string;
  name: string;
  digits: number;
  iso: string;
  accounts: Account[];
  groups: CategoryGroupWithCategories[];
  payees: Payee[];
  transactions: Transaction[];
  scheduled: ScheduledTransaction[];
  months: MonthSummary[];
  /** Per-month category amounts: month -> category -> {budgeted, activity, balance}. */
  monthCategories: Map<string, Map<string, { budgeted: number; activity: number; balance: number }>>;
}

const CURRENT_MONTH = "2026-12-01";

function account(id: string, name: string, type: Account["type"], onBudget: boolean, balance: number, transferPayee: string, extra: Partial<Account> = {}): Account {
  return { id, name, type, on_budget: onBudget, closed: false, note: null, balance, cleared_balance: balance, uncleared_balance: 0, transfer_payee_id: transferPayee, deleted: false, last_reconciled_at: "2026-12-01T00:00:00Z", ...extra };
}

function category(id: string, groupId: string, groupName: string, name: string, budgeted: number, activity: number, extra: Partial<Category> = {}): Category {
  return { id, category_group_id: groupId, category_group_name: groupName, name, hidden: false, note: null, budgeted, activity, balance: budgeted + activity, deleted: false, ...extra };
}

function txn(id: string, accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction {
  return { id, date, amount, memo: null, cleared: "cleared", approved: true, flag_color: null, account_id: accountId, payee_id: null, category_id: null, transfer_account_id: null, import_id: null, deleted: false, subtransactions: [], ...extra };
}

function seedUsd(): Plan {
  const accounts = [
    account(IDS.checking, "Checking", "checking", true, 2_500_000, IDS.tpChecking),
    account(IDS.savings, "Savings", "savings", true, 10_000_000, IDS.tpSavings),
    account(IDS.visa, "Visa", "creditCard", true, -450_000, IDS.tpVisa),
    account(IDS.brokerage, "Brokerage", "otherAsset", false, 50_000_000, IDS.tpBrokerage),
    account(IDS.closed, "Old Checking", "checking", true, 0, IDS.tpClosed, { closed: true }),
  ];
  const groups: CategoryGroupWithCategories[] = [
    { id: IDS.groupInternal, name: "Internal Master Category", hidden: false, internal: true, deleted: false, categories: [category(IDS.rta, IDS.groupInternal, "Internal Master Category", "Inflow: Ready to Assign", 0, 0, { internal: true })] },
    { id: IDS.groupCc, name: "Credit Card Payments", hidden: false, deleted: false, categories: [category(IDS.ccVisa, IDS.groupCc, "Credit Card Payments", "Visa", 0, 0, { balance: 450_000 })] },
    {
      id: IDS.groupBills,
      name: "Bills",
      hidden: false,
      deleted: false,
      categories: [category(IDS.rent, IDS.groupBills, "Bills", "Rent", 1_500_000, -1_500_000), category(IDS.utilities, IDS.groupBills, "Bills", "Utilities", 200_000, -80_000)],
    },
    {
      id: IDS.groupEveryday,
      name: "Everyday",
      hidden: false,
      deleted: false,
      categories: [category(IDS.groceries, IDS.groupEveryday, "Everyday", "Groceries", 600_000, -450_000), category(IDS.dining, IDS.groupEveryday, "Everyday", "Dining", 100_000, -150_000)],
    },
  ];
  const payees: Payee[] = [
    { id: IDS.grocer, name: "Grocer", deleted: false },
    { id: IDS.landlord, name: "Landlord", deleted: false },
    { id: IDS.employer, name: "Employer", deleted: false },
    { id: IDS.streaming, name: "StreamCo", deleted: false },
    { id: IDS.startingBalance, name: "Starting Balance", deleted: false },
    { id: IDS.tpChecking, name: "Transfer : Checking", transfer_account_id: IDS.checking, deleted: false },
    { id: IDS.tpSavings, name: "Transfer : Savings", transfer_account_id: IDS.savings, deleted: false },
    { id: IDS.tpVisa, name: "Transfer : Visa", transfer_account_id: IDS.visa, deleted: false },
    { id: IDS.tpBrokerage, name: "Transfer : Brokerage", transfer_account_id: IDS.brokerage, deleted: false },
    { id: IDS.tpClosed, name: "Transfer : Old Checking", transfer_account_id: IDS.closed, deleted: false },
  ];
  const transactions: Transaction[] = [
    txn(uid(600), IDS.checking, "2026-12-01", -1_500_000, { payee_id: IDS.landlord, category_id: IDS.rent, memo: "December rent" }),
    txn(uid(601), IDS.checking, "2026-12-03", -45_670, { payee_id: IDS.grocer, category_id: IDS.groceries, cleared: "uncleared", approved: false }),
    txn(uid(602), IDS.visa, "2026-12-05", -120_000, {
      payee_id: IDS.grocer,
      category_id: null,
      memo: "Big shop",
      subtransactions: [
        { id: uid(650), transaction_id: uid(602), amount: -100_000, category_id: IDS.groceries, deleted: false },
        { id: uid(651), transaction_id: uid(602), amount: -20_000, category_id: IDS.dining, memo: "Coffee", deleted: false },
      ],
    }),
    txn(uid(603), IDS.checking, "2026-12-10", 3_000_000, { payee_id: IDS.employer, category_id: IDS.rta, memo: "Paycheck" }),
    txn(uid(604), IDS.checking, "2026-12-11", -500_000, { payee_id: IDS.tpSavings, transfer_account_id: IDS.savings, transfer_transaction_id: uid(605) }),
    txn(uid(605), IDS.savings, "2026-12-11", 500_000, { payee_id: IDS.tpChecking, transfer_account_id: IDS.checking, transfer_transaction_id: uid(604) }),
    txn(uid(606), IDS.checking, "2026-12-12", -15_990, { payee_id: IDS.streaming, category_id: IDS.dining, cleared: "uncleared" }),
    txn(uid(607), IDS.checking, "2026-12-14", -25_000, { payee_id: IDS.grocer, category_id: IDS.groceries, cleared: "uncleared", flag_color: "red" }),
    txn(uid(608), IDS.checking, "2026-12-15", -9_990, { payee_id: null, category_id: null, cleared: "uncleared", approved: false }),
    txn(uid(609), IDS.checking, "2026-10-12", -15_990, { payee_id: IDS.streaming, category_id: IDS.dining }),
    txn(uid(610), IDS.checking, "2026-11-12", -15_990, { payee_id: IDS.streaming, category_id: IDS.dining }),
    txn(uid(611), IDS.checking, "2026-09-12", -15_990, { payee_id: IDS.streaming, category_id: IDS.dining }),
    txn(uid(612), IDS.brokerage, "2026-12-02", 250_000, { payee_id: null, memo: "Market gain" }),
  ];
  const scheduled: ScheduledTransaction[] = [
    { id: IDS.schedRent, date_first: "2026-01-01", date_next: "2027-01-01", frequency: "monthly", amount: -1_500_000, account_id: IDS.checking, payee_id: IDS.landlord, category_id: IDS.rent, memo: null, flag_color: null, transfer_account_id: null, deleted: false, subtransactions: [] },
    { id: IDS.schedPay, date_first: "2026-01-02", date_next: "2026-12-24", frequency: "everyOtherWeek", amount: 1_500_000, account_id: IDS.checking, payee_id: IDS.employer, category_id: IDS.rta, memo: null, flag_color: null, transfer_account_id: null, deleted: false, subtransactions: [] },
    { id: IDS.schedTransfer, date_first: "2026-06-20", date_next: "2026-12-20", frequency: "monthly", amount: -200_000, account_id: IDS.checking, payee_id: IDS.tpSavings, category_id: null, memo: null, flag_color: null, transfer_account_id: IDS.savings, deleted: false, subtransactions: [] },
    {
      id: IDS.schedSplit,
      date_first: "2026-01-28",
      date_next: "2026-12-28",
      frequency: "monthly",
      amount: -100_000,
      account_id: IDS.checking,
      payee_id: IDS.grocer,
      category_id: null,
      memo: null,
      flag_color: null,
      transfer_account_id: null,
      deleted: false,
      subtransactions: [
        { id: uid(550), scheduled_transaction_id: IDS.schedSplit, amount: -60_000, category_id: IDS.groceries, deleted: false },
        { id: uid(551), scheduled_transaction_id: IDS.schedSplit, amount: -40_000, category_id: IDS.dining, deleted: false },
      ],
    },
  ];
  const months: MonthSummary[] = [
    { month: "2026-10-01", income: 6_000_000, budgeted: 4_000_000, activity: -3_800_000, to_be_budgeted: 0, age_of_money: 40, deleted: false },
    { month: "2026-11-01", income: 6_000_000, budgeted: 4_200_000, activity: -4_500_000, to_be_budgeted: 0, age_of_money: 42, deleted: false },
    { month: "2026-12-01", income: 3_000_000, budgeted: 2_400_000, activity: -2_230_000, to_be_budgeted: 250_000, age_of_money: 45, deleted: false },
  ];
  const monthCategories = new Map<string, Map<string, { budgeted: number; activity: number; balance: number }>>();
  const current = new Map<string, { budgeted: number; activity: number; balance: number }>();
  for (const g of groups) for (const c of g.categories) current.set(c.id, { budgeted: c.budgeted, activity: c.activity, balance: c.balance });
  monthCategories.set(CURRENT_MONTH, current);
  return { id: IDS.plan, name: "Household", digits: 2, iso: "USD", accounts, groups, payees, transactions, scheduled, months, monthCategories };
}

function seedSmall(id: string, name: string, digits: number, iso: string, accountId: string, tp: string, catId: string): Plan {
  const groups: CategoryGroupWithCategories[] = [{ id: uid(Number.parseInt(catId.slice(-4), 16) + 1000), name: "Food", hidden: false, deleted: false, categories: [category(catId, "g", "Food", "Food", 0, 0)] }];
  const monthCategories = new Map([[CURRENT_MONTH, new Map([[catId, { budgeted: 0, activity: 0, balance: 0 }]])]]);
  return {
    id,
    name,
    digits,
    iso,
    accounts: [account(accountId, "Cash", "cash", true, 0, tp)],
    groups,
    payees: [{ id: tp, name: "Transfer : Cash", transfer_account_id: accountId, deleted: false }],
    transactions: [],
    scheduled: [],
    months: [{ month: CURRENT_MONTH, income: 0, budgeted: 0, activity: 0, to_be_budgeted: 0, age_of_money: null, deleted: false }],
    monthCategories,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-rate-limit": "12/200", ...headers } });
}

function notFound(): Response {
  return json(404, { error: { id: "404.2", name: "resource_not_found", detail: "Resource not found" } });
}

function badRequest(detail: string): Response {
  return json(400, { error: { id: "400", name: "bad_request", detail } });
}

export class FakeYnab {
  readonly plans = new Map<string, Plan>();
  readonly log: LoggedRequest[] = [];
  readonly failures: InjectedFailure[] = [];
  knowledge = 100;
  private counter = 10_000;

  constructor() {
    const usd = seedUsd();
    this.plans.set(usd.id, usd);
    const jpy = seedSmall(IDS.planJpy, "Yen", 0, "JPY", IDS.jpyCash, IDS.tpJpy, IDS.jpyFood);
    this.plans.set(jpy.id, jpy);
    const kwd = seedSmall(IDS.planKwd, "Dinar", 3, "KWD", IDS.kwdCash, IDS.tpKwd, IDS.kwdFood);
    this.plans.set(kwd.id, kwd);
  }

  plan(id = IDS.plan): Plan {
    return this.plans.get(id) as Plan;
  }

  newId(): string {
    this.counter += 1;
    return uid(this.counter);
  }

  /** Fail the next `times` requests matching method and path. */
  fail(method: string, path: RegExp, status: number | "network", times = 1, body?: unknown): void {
    this.failures.push({ method, path, status, times, ...(body === undefined ? {} : { body }) });
  }

  /** Answer the next matching request with this exact text and status, without applying it. */
  respondRaw(method: string, path: RegExp, status: number, raw: string, options: { apply?: boolean; times?: number } = {}): void {
    this.failures.push({ method, path, status, times: options.times ?? 1, raw, apply: options.apply ?? false });
  }

  /** Apply the next matching request, then fail it: YNAB made the change but the answer was lost. */
  applyThenFail(method: string, path: RegExp, status: number | "network", times = 1): void {
    this.failures.push({ method, path, status, times, apply: true });
  }

  /** Per-plan currency_format overrides (null removes it), for precision tests. */
  readonly currencyOverrides = new Map<string, unknown>();

  writes(): LoggedRequest[] {
    return this.log.filter((r) => r.method !== "GET");
  }

  transaction(id: string, planId = IDS.plan): Transaction | undefined {
    return this.plan(planId).transactions.find((t) => t.id === id);
  }

  readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.host !== "api.ynab.com" || url.protocol !== "https:") throw new Error(`Fake YNAB refused a request to ${url.host}`);
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/v1/, "");
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    this.log.push({ method, path, query: Object.fromEntries(url.searchParams), body, authorization: headers.get("authorization"), redirect: init.redirect });
    const failure = this.failures.find((f) => f.method === method && f.path.test(path) && f.times > 0);
    if (failure) {
      failure.times -= 1;
      if (failure.apply) this.route(method, path, url.searchParams, body);
      if (failure.status === "network") throw new TypeError("network connection lost");
      if (failure.raw !== undefined) return new Response(failure.raw, { status: failure.status, headers: { "content-type": "application/json" } });
      return json(failure.status, failure.body ?? { error: { id: String(failure.status), name: "injected", detail: "Injected failure" } });
    }
    return this.route(method, path, url.searchParams, body);
  };

  private resolvePlan(id: string): Plan | undefined {
    if (id === "last-used" || id === "default") return this.plan(IDS.plan);
    return this.plans.get(id);
  }

  private month(value: string): string {
    return value === "current" ? CURRENT_MONTH : value;
  }

  private route(method: string, path: string, query: URLSearchParams, body: any): Response {
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    if (method === "GET" && path === "/user") return json(200, { data: { user: { id: IDS.user } } });
    if (parts[0] !== "plans") return notFound();
    if (parts.length === 1 && method === "GET") {
      const include = query.get("include_accounts") === "true";
      const plans = [...this.plans.values()].map((p) => ({ id: p.id, name: p.name, last_modified_on: "2026-12-16T00:00:00Z", first_month: "2026-01-01", last_month: CURRENT_MONTH, currency_format: this.currencyFormat(p), ...(include ? { accounts: p.accounts } : {}) }));
      return json(200, { data: { plans, default_plan: plans[0] } });
    }
    const plan = this.resolvePlan(parts[1] as string);
    if (!plan) return notFound();
    const rest = parts.slice(2);
    const key = `${method} ${rest.map((p, i) => (i % 2 === 1 ? ":id" : p)).join("/")}`;
    const k = this.knowledge;
    switch (key) {
      case "GET ":
        return json(200, { data: { plan: { id: plan.id, name: plan.name, currency_format: this.currencyFormat(plan), accounts: plan.accounts, payees: plan.payees, category_groups: plan.groups.map(({ categories: _c, ...g }) => g), categories: plan.groups.flatMap((g) => g.categories), months: plan.months, transactions: plan.transactions, subtransactions: [], scheduled_transactions: plan.scheduled, scheduled_subtransactions: [] }, server_knowledge: k } });
      case "GET settings":
        return json(200, { data: { settings: { date_format: { format: "YYYY-MM-DD" }, currency_format: this.currencyFormat(plan) } } });
      case "GET accounts":
        return json(200, { data: { accounts: plan.accounts, server_knowledge: k } });
      case "GET accounts/:id": {
        const a = plan.accounts.find((x) => x.id === rest[1]);
        return a ? json(200, { data: { account: a } }) : notFound();
      }
      case "POST accounts": {
        const a = account(this.newId(), body.account.name, body.account.type, !["otherAsset", "otherLiability"].includes(body.account.type), body.account.balance, this.newId());
        plan.accounts.push(a);
        plan.payees.push({ id: a.transfer_payee_id as string, name: `Transfer : ${a.name}`, transfer_account_id: a.id, deleted: false });
        this.knowledge += 1;
        return json(201, { data: { account: a } });
      }
      case "GET categories":
        return json(200, { data: { category_groups: plan.groups, server_knowledge: k } });
      case "GET categories/:id": {
        const c = this.findCategory(plan, rest[1] as string);
        return c ? json(200, { data: { category: c } }) : notFound();
      }
      case "PATCH categories/:id": {
        const c = this.findCategory(plan, rest[1] as string);
        if (!c) return notFound();
        Object.assign(c, body.category);
        if (body.category.category_group_id) this.moveCategory(plan, c);
        this.knowledge += 1;
        return json(200, { data: { category: c, server_knowledge: this.knowledge } });
      }
      case "POST categories": {
        const group = plan.groups.find((g) => g.id === body.category.category_group_id);
        if (!group) return notFound();
        const c = category(this.newId(), group.id, group.name, body.category.name, 0, 0, { note: body.category.note ?? null });
        group.categories.push(c);
        this.knowledge += 1;
        return json(201, { data: { category: c, server_knowledge: this.knowledge } });
      }
      case "POST category_groups": {
        const g: CategoryGroupWithCategories = { id: this.newId(), name: body.category_group.name, hidden: false, deleted: false, categories: [] };
        plan.groups.push(g);
        this.knowledge += 1;
        const { categories: _c, ...out } = g;
        return json(201, { data: { category_group: out, server_knowledge: this.knowledge } });
      }
      case "PATCH category_groups/:id": {
        const g = plan.groups.find((x) => x.id === rest[1]);
        if (!g) return notFound();
        g.name = body.category_group.name;
        this.knowledge += 1;
        const { categories: _c, ...out } = g;
        return json(200, { data: { category_group: out, server_knowledge: this.knowledge } });
      }
      case "GET months/:id/categories/:id": {
        const c = this.monthCategory(plan, this.month(rest[1] as string), rest[3] as string);
        return c ? json(200, { data: { category: c } }) : notFound();
      }
      case "PATCH months/:id/categories/:id": {
        const monthKey = this.month(rest[1] as string);
        const c = this.monthCategory(plan, monthKey, rest[3] as string);
        if (!c) return notFound();
        const amounts = this.monthAmounts(plan, monthKey, c.id);
        const delta = body.category.budgeted - amounts.budgeted;
        amounts.budgeted = body.category.budgeted;
        amounts.balance += delta;
        this.knowledge += 1;
        return json(200, { data: { category: this.monthCategory(plan, monthKey, c.id), server_knowledge: this.knowledge } });
      }
      case "GET payees":
        return json(200, { data: { payees: plan.payees, server_knowledge: k } });
      case "GET payees/:id": {
        const p = plan.payees.find((x) => x.id === rest[1]);
        return p ? json(200, { data: { payee: p } }) : notFound();
      }
      case "PATCH payees/:id": {
        const p = plan.payees.find((x) => x.id === rest[1]);
        if (!p) return notFound();
        Object.assign(p, body.payee);
        this.knowledge += 1;
        return json(200, { data: { payee: p, server_knowledge: this.knowledge } });
      }
      case "POST payees": {
        const p: Payee = { id: this.newId(), name: body.payee.name, deleted: false };
        plan.payees.push(p);
        return json(201, { data: { payee: p, server_knowledge: this.knowledge } });
      }
      case "GET payee_locations":
        return json(200, { data: { payee_locations: [{ id: uid(700), payee_id: IDS.grocer, latitude: "1.0", longitude: "2.0", deleted: false }] } });
      case "GET payees/:id/payee_locations":
        return json(200, { data: { payee_locations: [] } });
      case "GET months":
        return json(200, { data: { months: plan.months, server_knowledge: k } });
      case "GET months/:id": {
        const monthKey = this.month(rest[1] as string);
        const m = plan.months.find((x) => x.month === monthKey);
        if (!m) return notFound();
        const categories = plan.groups.flatMap((g) => g.categories.map((c) => this.monthCategory(plan, monthKey, c.id) as Category));
        return json(200, { data: { month: { ...m, categories } } });
      }
      case "GET money_movements":
      case "GET months/:id/money_movements":
        return json(200, { data: { money_movements: [], server_knowledge: k } });
      case "GET money_movement_groups":
      case "GET months/:id/money_movement_groups":
        return json(200, { data: { money_movement_groups: [], server_knowledge: k } });
      case "GET transactions":
        return json(200, { data: { transactions: this.listTransactions(plan, query, () => true), server_knowledge: k } });
      case "GET accounts/:id/transactions":
        return json(200, { data: { transactions: this.listTransactions(plan, query, (t) => t.account_id === rest[1]), server_knowledge: k } });
      case "GET categories/:id/transactions":
        return json(200, { data: { transactions: this.listTransactions(plan, query, (t) => t.category_id === rest[1] || (t.subtransactions ?? []).some((s) => s.category_id === rest[1])), server_knowledge: k } });
      case "GET payees/:id/transactions":
        return json(200, { data: { transactions: this.listTransactions(plan, query, (t) => t.payee_id === rest[1]), server_knowledge: k } });
      case "GET months/:id/transactions": {
        const prefix = this.month(rest[1] as string).slice(0, 7);
        return json(200, { data: { transactions: this.listTransactions(plan, query, (t) => t.date.startsWith(prefix)), server_knowledge: k } });
      }
      case "GET transactions/:id": {
        const t = plan.transactions.find((x) => x.id === rest[1]);
        return t ? json(200, { data: { transaction: this.decorate(plan, t), server_knowledge: k } }) : notFound();
      }
      case "POST transactions":
        return this.createTransactions(plan, body);
      case "PATCH transactions":
        return this.updateTransactions(plan, body);
      case "DELETE transactions/:id": {
        const t = plan.transactions.find((x) => x.id === rest[1] && !x.deleted);
        if (!t) return notFound();
        this.removeTransaction(plan, t);
        this.knowledge += 1;
        return json(200, { data: { transaction: this.decorate(plan, t), server_knowledge: this.knowledge } });
      }
      case "GET scheduled_transactions":
        return json(200, { data: { scheduled_transactions: plan.scheduled.filter((s) => query.has("last_knowledge_of_server") || !s.deleted), server_knowledge: k } });
      case "GET scheduled_transactions/:id": {
        const s = plan.scheduled.find((x) => x.id === rest[1]);
        return s ? json(200, { data: { scheduled_transaction: s } }) : notFound();
      }
      case "POST scheduled_transactions": {
        const s = this.scheduledFromBody(plan, this.newId(), body.scheduled_transaction);
        if (s instanceof Response) return s;
        plan.scheduled.push(s);
        this.knowledge += 1;
        return json(201, { data: { scheduled_transaction: s } });
      }
      case "PUT scheduled_transactions/:id": {
        const index = plan.scheduled.findIndex((x) => x.id === rest[1] && !x.deleted);
        if (index < 0) return notFound();
        const previous = plan.scheduled[index] as ScheduledTransaction;
        const s = this.scheduledFromBody(plan, previous.id, body.scheduled_transaction, previous.date_first);
        if (s instanceof Response) return s;
        plan.scheduled[index] = s;
        this.knowledge += 1;
        return json(200, { data: { scheduled_transaction: s } });
      }
      case "DELETE scheduled_transactions/:id": {
        const s = plan.scheduled.find((x) => x.id === rest[1] && !x.deleted);
        if (!s) return notFound();
        s.deleted = true;
        this.knowledge += 1;
        return json(200, { data: { scheduled_transaction: s } });
      }
      default:
        return notFound();
    }
  }

  private currencyFormat(plan: Plan) {
    if (this.currencyOverrides.has(plan.id)) return this.currencyOverrides.get(plan.id);
    return { iso_code: plan.iso, decimal_digits: plan.digits, currency_symbol: plan.iso === "USD" ? "$" : plan.iso, decimal_separator: ".", group_separator: ",", symbol_first: true, display_symbol: true, example_format: "123,456.78" };
  }

  findCategory(plan: Plan, id: string): Category | undefined {
    for (const g of plan.groups) for (const c of g.categories) if (c.id === id) return c;
    return undefined;
  }

  private moveCategory(plan: Plan, c: Category): void {
    for (const g of plan.groups) g.categories = g.categories.filter((x) => x.id !== c.id);
    const target = plan.groups.find((g) => g.id === c.category_group_id);
    if (target) {
      c.category_group_name = target.name;
      target.categories.push(c);
    }
  }

  monthAmounts(plan: Plan, month: string, id: string) {
    let map = plan.monthCategories.get(month);
    if (!map) {
      map = new Map();
      plan.monthCategories.set(month, map);
    }
    let amounts = map.get(id);
    if (!amounts) {
      amounts = { budgeted: 0, activity: 0, balance: 0 };
      map.set(id, amounts);
    }
    return amounts;
  }

  monthCategory(plan: Plan, month: string, id: string): Category | undefined {
    const base = this.findCategory(plan, id);
    if (!base) return undefined;
    return { ...base, ...this.monthAmounts(plan, month, id) };
  }

  private payeeName(plan: Plan, id: string | null | undefined): string | null {
    return id ? (plan.payees.find((p) => p.id === id)?.name ?? null) : null;
  }

  private decorate(plan: Plan, t: Transaction): Transaction {
    return {
      ...t,
      account_name: plan.accounts.find((a) => a.id === t.account_id)?.name ?? "",
      payee_name: this.payeeName(plan, t.payee_id),
      category_name: t.category_id ? (this.findCategory(plan, t.category_id)?.name ?? null) : null,
      subtransactions: (t.subtransactions ?? []).map((s) => ({ ...s, category_name: s.category_id ? (this.findCategory(plan, s.category_id)?.name ?? null) : null, payee_name: s.payee_name ?? this.payeeName(plan, s.payee_id) })),
    };
  }

  private listTransactions(plan: Plan, query: URLSearchParams, keep: (t: Transaction) => boolean): Transaction[] {
    const delta = query.has("last_knowledge_of_server");
    const since = query.get("since_date");
    const type = query.get("type");
    return plan.transactions
      .filter((t) => (delta || !t.deleted) && keep(t))
      .filter((t) => !since || t.date >= since)
      .filter((t) => type !== "unapproved" || !t.approved)
      .filter((t) => type !== "uncategorized" || (!t.category_id && !t.transfer_account_id && (t.subtransactions ?? []).length === 0 && plan.accounts.some((a) => a.id === t.account_id && a.on_budget)))
      .map((t) => this.decorate(plan, t));
  }

  private adjustBalance(plan: Plan, accountId: string, amount: number, cleared: string): void {
    const a = plan.accounts.find((x) => x.id === accountId);
    if (!a) return;
    a.balance += amount;
    if (cleared === "uncleared") a.uncleared_balance += amount;
    else a.cleared_balance += amount;
  }

  private resolvePayee(plan: Plan, payload: { payee_id?: string | null; payee_name?: string | null }): string | null {
    if (payload.payee_id) return payload.payee_id;
    if (payload.payee_name) {
      const existing = plan.payees.find((p) => p.name === payload.payee_name && !p.deleted);
      if (existing) return existing.id;
      const created: Payee = { id: this.newId(), name: payload.payee_name, deleted: false };
      plan.payees.push(created);
      return created.id;
    }
    return null;
  }

  private createTransactions(plan: Plan, body: any): Response {
    const single = body.transaction !== undefined;
    const items: any[] = single ? [body.transaction] : (body.transactions ?? []);
    const created: Transaction[] = [];
    const duplicates: string[] = [];
    for (const item of items) {
      if (!item.account_id || !item.date || typeof item.amount !== "number") return badRequest("account_id, date and amount are required");
      if (!plan.accounts.some((a) => a.id === item.account_id)) return notFound();
      if (item.import_id && plan.transactions.some((t) => t.account_id === item.account_id && t.import_id === item.import_id)) {
        duplicates.push(item.import_id);
        continue;
      }
      const id = this.newId();
      const payeeId = this.resolvePayee(plan, item);
      const transferTo = plan.payees.find((p) => p.id === payeeId)?.transfer_account_id ?? null;
      const t = txn(id, item.account_id, item.date, item.amount, {
        payee_id: payeeId,
        category_id: item.subtransactions ? null : (item.category_id ?? null),
        memo: item.memo ?? null,
        cleared: item.cleared ?? "uncleared",
        approved: item.approved ?? false,
        flag_color: item.flag_color ?? null,
        import_id: item.import_id ?? null,
        transfer_account_id: transferTo,
        subtransactions: (item.subtransactions ?? []).map((s: SubTransaction) => ({ id: this.newId(), transaction_id: id, amount: s.amount, category_id: s.category_id ?? null, payee_id: s.payee_id ?? null, memo: s.memo ?? null, deleted: false })),
      });
      plan.transactions.push(t);
      this.adjustBalance(plan, t.account_id, t.amount, t.cleared);
      if (transferTo) {
        const source = plan.accounts.find((a) => a.id === item.account_id) as Account;
        const other = txn(this.newId(), transferTo, item.date, -item.amount, { payee_id: source.transfer_payee_id, transfer_account_id: source.id, transfer_transaction_id: id, cleared: "uncleared", approved: false });
        t.transfer_transaction_id = other.id;
        plan.transactions.push(other);
        this.adjustBalance(plan, other.account_id, other.amount, other.cleared);
      }
      created.push(t);
    }
    this.knowledge += 1;
    const out = created.map((t) => this.decorate(plan, t));
    const data: Record<string, unknown> = { transaction_ids: created.map((t) => t.id), duplicate_import_ids: duplicates, server_knowledge: this.knowledge };
    if (single) data["transaction"] = out[0];
    else data["transactions"] = out;
    return json(201, { data });
  }

  private updateTransactions(plan: Plan, body: any): Response {
    const updated: Transaction[] = [];
    for (const item of body.transactions ?? []) {
      const t = plan.transactions.find((x) => x.id === item.id && !x.deleted);
      if (!t) return badRequest(`transaction ${item.id} not found`);
      const isSplit = (t.subtransactions ?? []).some((s) => !s.deleted);
      this.adjustBalance(plan, t.account_id, -t.amount, t.cleared);
      for (const [field, value] of Object.entries(item)) {
        if (field === "id" || field === "payee_name") continue;
        // YNAB silently ignores these on split parents.
        if (isSplit && ["amount", "date", "category_id", "subtransactions"].includes(field)) continue;
        if (field === "subtransactions") {
          t.subtransactions = (value as SubTransaction[]).map((s) => ({ id: this.newId(), transaction_id: t.id, amount: s.amount, category_id: s.category_id ?? null, payee_id: s.payee_id ?? null, memo: s.memo ?? null, deleted: false }));
          continue;
        }
        (t as unknown as Record<string, unknown>)[field] = value;
      }
      if (item.payee_id === null && item.payee_name) t.payee_id = this.resolvePayee(plan, item);
      const transferTo = plan.payees.find((p) => p.id === t.payee_id)?.transfer_account_id ?? null;
      t.transfer_account_id = transferTo;
      this.adjustBalance(plan, t.account_id, t.amount, t.cleared);
      updated.push(t);
    }
    this.knowledge += 1;
    return json(200, { data: { transaction_ids: updated.map((t) => t.id), transactions: updated.map((t) => this.decorate(plan, t)), server_knowledge: this.knowledge } });
  }

  private removeTransaction(plan: Plan, t: Transaction): void {
    t.deleted = true;
    this.adjustBalance(plan, t.account_id, -t.amount, t.cleared);
    if (t.transfer_transaction_id) {
      const other = plan.transactions.find((x) => x.id === t.transfer_transaction_id && !x.deleted);
      if (other) {
        other.deleted = true;
        this.adjustBalance(plan, other.account_id, -other.amount, other.cleared);
      }
    }
  }

  private scheduledFromBody(plan: Plan, id: string, body: any, dateFirst?: string): ScheduledTransaction | Response {
    if (!body.account_id || !body.date) return badRequest("account_id and date are required");
    const payeeId = this.resolvePayee(plan, body);
    return {
      id,
      date_first: dateFirst ?? body.date,
      date_next: body.date,
      frequency: body.frequency ?? "never",
      amount: body.amount ?? 0,
      account_id: body.account_id,
      account_name: plan.accounts.find((a) => a.id === body.account_id)?.name ?? "",
      payee_id: payeeId,
      payee_name: this.payeeName(plan, payeeId),
      category_id: body.category_id ?? null,
      memo: body.memo ?? null,
      flag_color: body.flag_color ?? null,
      transfer_account_id: plan.payees.find((p) => p.id === payeeId)?.transfer_account_id ?? null,
      deleted: false,
      subtransactions: [],
    };
  }
}
