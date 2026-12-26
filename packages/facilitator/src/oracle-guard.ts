import { REFLECTOR_CEX, ReflectorFiatOracle, type FiatRate, type FiatRateSource } from "@local402/pricing";

export type FxPause = "exact_fx_paused_oracle_stale" | "exact_fx_paused_oracle_disagreement" | "exact_fx_paused_oracle_unavailable";

export interface OracleState {
  /** Why `exact-fx` is paused; absent while it settles. */
  paused?: FxPause;
  /** Age of the rate furthest from now, in seconds; negative when it is dated in the future. */
  ageSeconds?: number;
  /** Distance between the two feeds' euro, in basis points of the fiat feed's. */
  disagreementBps?: number;
  error?: string;
}

export interface OracleGuardOptions {
  /** The feed sellers price on. Defaults to Reflector's fiat feed. */
  fiat?: FiatRateSource;
  /** The feed payers value what they send on. Defaults to Reflector's exchange feed. */
  exchange?: FiatRateSource;
  now?: () => number;
}

/** The age at which `quoteLocalPrice` already refuses a rate. */
export const MAX_ORACLE_AGE_SECONDS = 900;
/** The client's default `maxOverchargeBps`: how far above its own oracle rate it refuses a price. */
export const MAX_DISAGREEMENT_BPS = 200;
const CACHE_MS = 30_000;

const SCALE = 10n ** 18n;
const scaled = (rate: FiatRate) => (rate.usdPerUnit * SCALE) / 10n ** BigInt(rate.decimals);

/**
 * Pauses `exact-fx` while its prices cannot be trusted, and lets it resume by itself. A seller prices on Reflector's
 * fiat feed and a payer's client values the XLM or EURC it sends on Reflector's exchange feed. The euro is the one
 * price both publish (EUR on one, EURC on the other), so that is where they are compared.
 */
export class OracleGuard {
  private readonly fiat: FiatRateSource;
  private readonly exchange: FiatRateSource;
  private readonly now: () => number;
  private last?: { at: number; state: Promise<OracleState> };

  constructor(options: OracleGuardOptions = {}) {
    this.fiat = options.fiat ?? new ReflectorFiatOracle();
    this.exchange = options.exchange ?? new ReflectorFiatOracle(REFLECTOR_CEX);
    this.now = options.now ?? Date.now;
  }

  /** The current state, read at most once every 30 seconds. */
  state(): Promise<OracleState> {
    if (!this.last || this.now() - this.last.at >= CACHE_MS) this.last = { at: this.now(), state: this.read() };
    return this.last.state;
  }

  private async read(): Promise<OracleState> {
    let rates: FiatRate[];
    try {
      rates = await Promise.all([this.fiat.getRate("EUR"), this.exchange.getRate("EURC"), this.exchange.getRate("XLM")]);
    } catch (error) {
      return { paused: "exact_fx_paused_oracle_unavailable", error: (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200) };
    }
    const seconds = Math.floor(this.now() / 1000);
    // The worst of the three. A date in the future is as wrong as an old one, so it counts by its distance.
    const ageSeconds = rates.map((rate) => seconds - rate.timestamp).reduce((worst, age) => (Math.abs(age) > Math.abs(worst) ? age : worst));
    const [eur, eurc] = rates.map(scaled);
    const gap = eur > eurc ? eur - eurc : eurc - eur;
    const disagreementBps = eur > 0n ? Number((gap * 10_000n) / eur) : 10_000;
    const paused =
      Math.abs(ageSeconds) > MAX_ORACLE_AGE_SECONDS ? "exact_fx_paused_oracle_stale" : disagreementBps > MAX_DISAGREEMENT_BPS ? "exact_fx_paused_oracle_disagreement" : undefined;
    return { paused, ageSeconds, disagreementBps };
  }
}
