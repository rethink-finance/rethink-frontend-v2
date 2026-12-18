/**
 * What a holder's shares are worth at the vault's current valuation.
 *
 * The vault contract's own `valueOf(holder)` is not that figure. It prices
 * shares against `totalNAV()`, which adds the *live* base-asset balance to the
 * position values the last executed NAV update *stored*. The two halves move
 * apart the moment the curator trades: buying an asset with USDC takes the USDC
 * out at once, while the asset bought counts for nothing until the next update.
 * BULLRUN CORE spent 100 USDC on SKY on 2026-12-15 and its investor's position
 * dropped from 987.93 to 887.93 with nothing lost. Selling does the reverse and
 * overstates the position.
 *
 * The backend re-values every vault every ten minutes and stores the supply it
 * priced against, so the same arithmetic is done on that pair instead:
 *
 *   value = simulatedNav x holderShares / totalSupplyAtThatValuation
 *
 * The supply has to be the valuation's own, never the current one: a deposit
 * settled since then is in the current supply but not in that NAV.
 */

/**
 * The backend keeps serving the last valuation that succeeded, so one that has
 * been failing for a vault goes stale silently. Six missed rounds is the limit.
 */
export const LIVE_VALUATION_MAX_AGE_MS = 60 * 60 * 1000;

export interface ILiveValuation {
  totalSimulatedNav?: bigint;
  totalSimulatedNavTotalSupply?: bigint;
  totalSimulatedNavCalculatedAtISO?: string;
}

/**
 * Returns undefined where the valuation cannot be trusted over the contract,
 * and the caller keeps the contract's figure:
 *  - it is missing, empty or too old;
 *  - a NAV update has executed since, which makes the contract the newer one;
 *  - the vault has never had a NAV update. Those issue shares at par, so the
 *    valuation does not describe what a share is worth there yet.
 */
export const liveShareValue = (
  shares: bigint | undefined,
  valuation: ILiveValuation | undefined,
  lastNavUpdateTimestamp: number | undefined,
  now: number = Date.now(),
): bigint | undefined => {
  if (!shares || !valuation || !lastNavUpdateTimestamp) return undefined;

  const {
    totalSimulatedNav: nav,
    totalSimulatedNavTotalSupply: supply,
    totalSimulatedNavCalculatedAtISO: calculatedAtISO,
  } = valuation;
  if (!nav || nav < 0n || !supply || !calculatedAtISO) return undefined;

  const calculatedAt = Date.parse(calculatedAtISO);
  if (Number.isNaN(calculatedAt)) return undefined;
  if (now - calculatedAt > LIVE_VALUATION_MAX_AGE_MS) return undefined;
  if (calculatedAt < lastNavUpdateTimestamp) return undefined;

  return (nav * shares) / supply;
};
