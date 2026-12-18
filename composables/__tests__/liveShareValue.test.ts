import { describe, expect, it } from "vitest";
import { LIVE_VALUATION_MAX_AGE_MS, liveShareValue } from "../liveShareValue";

/**
 * BULLRUN CORE (Ethereum, USDC) as it stood on 2026-12-18: NAV update #7 on the
 * 14th recorded 987.93, 100 USDC went into SKY on the 15th, and the contract
 * then priced the only investor at 887.93.
 */
const SHARES = 1_000_087_937n;
const LAST_NAV_UPDATE = 1_797_251_279_000;
const CALCULATED_AT = "2026-12-18T13:30:31.607Z";
const NOW = Date.parse(CALCULATED_AT) + 5 * 60 * 1000;
const VALUATION = {
  totalSimulatedNav: 993_663_374n,
  totalSimulatedNavTotalSupply: 1_000_087_937n,
  totalSimulatedNavCalculatedAtISO: CALCULATED_AT,
};

describe("liveShareValue", () => {
  it("counts an asset bought since the last NAV update", () => {
    expect(liveShareValue(SHARES, VALUATION, LAST_NAV_UPDATE, NOW)).toBe(993_663_374n);
  });

  it("gives a holder their part of the vault", () => {
    expect(liveShareValue(SHARES / 4n, VALUATION, LAST_NAV_UPDATE, NOW)).toBe(248_415_843n);
  });

  it("falls back to the contract when the valuation is missing or incomplete", () => {
    expect(liveShareValue(SHARES, undefined, LAST_NAV_UPDATE, NOW)).toBeUndefined();
    for (const gap of [
      { totalSimulatedNav: undefined },
      { totalSimulatedNav: 0n },
      { totalSimulatedNavTotalSupply: undefined },
      { totalSimulatedNavTotalSupply: 0n },
      { totalSimulatedNavCalculatedAtISO: undefined },
      { totalSimulatedNavCalculatedAtISO: "not a date" },
    ]) {
      expect(
        liveShareValue(SHARES, { ...VALUATION, ...gap }, LAST_NAV_UPDATE, NOW),
      ).toBeUndefined();
    }
  });

  it("falls back when the backend has stopped valuing the vault", () => {
    const at = Date.parse(CALCULATED_AT);
    expect(
      liveShareValue(SHARES, VALUATION, LAST_NAV_UPDATE, at + LIVE_VALUATION_MAX_AGE_MS),
    ).toBeDefined();
    expect(
      liveShareValue(SHARES, VALUATION, LAST_NAV_UPDATE, at + LIVE_VALUATION_MAX_AGE_MS + 1),
    ).toBeUndefined();
  });

  it("falls back right after a NAV update, when the contract is the newer one", () => {
    expect(
      liveShareValue(SHARES, VALUATION, Date.parse(CALCULATED_AT) + 1000, NOW),
    ).toBeUndefined();
  });

  it("leaves a vault that never had a NAV update alone", () => {
    expect(liveShareValue(SHARES, VALUATION, 0, NOW)).toBeUndefined();
    expect(liveShareValue(SHARES, VALUATION, undefined, NOW)).toBeUndefined();
  });

  it("has nothing to say about a wallet with no shares", () => {
    expect(liveShareValue(0n, VALUATION, LAST_NAV_UPDATE, NOW)).toBeUndefined();
  });
});
