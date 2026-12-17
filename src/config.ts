/**
 * Safety limits for the whole app. This is a single-user app, so the limits are plain constants:
 * change them here and redeploy.
 */
export const LIMITS = {
  /** Base URL of the YNAB API. Every request goes here and nowhere else. */
  apiBase: "https://api.ynab.com/v1",
  /** The only host the YNAB credential may reach (also declared on the provider). */
  apiHost: "api.ynab.com",

  /** Most transactions one bulk create or bulk update may touch. */
  maxBatchSize: 25,
  /** Most subtransactions in one split. */
  maxSubtransactions: 50,

  /**
   * Largest absolute amount, in currency units, that one transaction, scheduled transaction,
   * category assignment or account opening balance may carry. It scales with the currency's
   * decimal digits so it means roughly the same value for 0-, 2- and 3-decimal currencies:
   * 1,000,000,000 JPY, 10,000,000 USD, 1,000,000 KWD.
   */
  maxAbsUnits: (decimalDigits: number): bigint => 10n ** BigInt(9 - decimalDigits),
  /** A batch's summed absolute amount may be at most this many times the single-item cap. */
  maxBatchTotalFactor: 5n,

  /** Preview tokens expire this long after they are issued. */
  previewTtlMs: 10 * 60 * 1000,
  /** Expired or used preview tokens are deleted after this long. */
  previewRetentionMs: 24 * 60 * 60 * 1000,
  /** Most live preview tokens kept per account. */
  maxPreviewsPerOwner: 100,

  /** Undo journal entries kept per account; older entries are pruned on every write. */
  undoMaxEntries: 200,
  /**
   * Largest undo journal row, counting every stored column (IDs, summary, note, undo plan,
   * snapshots, progress) in UTF-8 bytes. Far below SQLite's 2 MB row limit.
   */
  undoMaxEntryBytes: 256 * 1024,
  /** Longest journal note, in characters (notes grow when an undo fails). */
  undoMaxNoteChars: 4000,

  /** A create identical to one made this recently is refused unless `allow_duplicate` is set. */
  duplicateWindowMs: 15 * 60 * 1000,
  /**
   * Most duplicate-protection receipts kept per account, whatever their age. When full, the oldest
   * completed receipts go first; pending and uncertain ones are kept longest.
   */
  maxReceiptsPerOwner: 500,

  /** Default and maximum rows a list tool returns. */
  defaultRows: 100,
  maxRows: 500,

  /** Most YNAB requests one tool call may make (YNAB allows 200 per rolling hour). */
  maxRequestsPerCall: 40,
  /** Timeout for one YNAB request. */
  requestTimeoutMs: 30_000,
  /** Largest YNAB response body this app will read. */
  maxResponseBytes: 16 * 1024 * 1024,

  /** How long the plan currency format stays cached. */
  settingsFreshFor: "1 hour",
  settingsStaleFor: "1 day",
} as const;
