/** Daily spending limits, checked before a settlement spends any fee. Zero means no limit. */
export interface SpendLimits {
  /** Kill switch: while true, nothing settles. */
  paused: boolean;
  /** Settlements per seller (payTo) per UTC day. */
  sellerPayments: number;
  /** Fees per seller per UTC day, in stroops. */
  sellerFeeStroops: bigint;
  /** Fees across all sellers per UTC day, in stroops. */
  dailyFeeStroops: bigint;
  /**
   * What each settlement counts against the fee limits, in stroops. A settle response does not say what it cost,
   * so every settlement is charged the most it may spend, and a budget is never exceeded, only reached early.
   */
  feePerSettlementStroops: bigint;
}

const DAY_MS = 86_400_000;

/**
 * Counts each seller's settlements and fees for the current UTC day, in this process's memory. Several instances
 * each keep their own counts, so the limits hold per instance (docs/threat-model.md).
 */
export class SpendGuard {
  private day = -1;
  private feesToday = 0n;
  private readonly sellers = new Map<string, { payments: number; fees: bigint }>();

  constructor(
    private readonly limits: SpendLimits,
    private readonly now = Date.now,
  ) {}

  /** Reserves one settlement for `payTo`, or says why it is refused. A refusal reserves nothing. */
  reserve(payTo: string): string | undefined {
    const { paused, sellerPayments, sellerFeeStroops, dailyFeeStroops, feePerSettlementStroops: fee } = this.limits;
    if (paused) return "settlement_paused";
    this.roll();
    const seller = this.sellers.get(payTo) ?? { payments: 0, fees: 0n };
    if (sellerPayments && seller.payments + 1 > sellerPayments) return "seller_payment_quota_exceeded";
    if (sellerFeeStroops && seller.fees + fee > sellerFeeStroops) return "seller_fee_quota_exceeded";
    if (dailyFeeStroops && this.feesToday + fee > dailyFeeStroops) return "daily_fee_budget_exceeded";
    this.sellers.set(payTo, { payments: seller.payments + 1, fees: seller.fees + fee });
    this.feesToday += fee;
    return undefined;
  }

  /** Gives back a reservation whose settlement never reached the ledger, so it spent nothing. */
  release(payTo: string): void {
    this.roll();
    const seller = this.sellers.get(payTo);
    if (!seller) return;
    const fee = this.limits.feePerSettlementStroops;
    this.sellers.set(payTo, { payments: Math.max(0, seller.payments - 1), fees: seller.fees > fee ? seller.fees - fee : 0n });
    this.feesToday = this.feesToday > fee ? this.feesToday - fee : 0n;
  }

  private roll(): void {
    const day = Math.floor(this.now() / DAY_MS);
    if (day === this.day) return;
    this.day = day;
    this.feesToday = 0n;
    this.sellers.clear();
  }
}
