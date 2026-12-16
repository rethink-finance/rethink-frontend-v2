import { describe, expect, it } from "vitest";
import {
  DEFAULT_FEE_PERIOD_SECONDS,
  feePeriodDaysText,
  feePeriodDaysToSeconds,
  feePeriodSeconds,
  formatFeePeriod,
  isDefaultFeePeriod,
} from "~/composables/feePeriod";

// Values below are what vaults store on-chain today (scan of 2026-12-16):
// 0 (app-made vaults), 31536000 (Smart Bitcoin 01 High), 15768000 (most
// OpenAlpha vaults), 1209600 / 604800 (Stealth Alpha), 86400, and 365 (two
// Carrot gTrade vaults hit by the old period-swap bug: 365 SECONDS).
describe("fee periods are seconds, 0 meaning a year", () => {
  it("treats 0, empty and missing as the contract's default year", () => {
    expect(DEFAULT_FEE_PERIOD_SECONDS).toBe(31_536_000);
    for (const raw of [0, "0", "", undefined, null, 0n]) {
      expect(feePeriodSeconds(raw)).toBe(DEFAULT_FEE_PERIOD_SECONDS);
      expect(isDefaultFeePeriod(raw)).toBe(true);
    }
  });

  it("knows a year stored in seconds is the default too", () => {
    expect(isDefaultFeePeriod("31536000")).toBe(true);
    expect(isDefaultFeePeriod(31_536_000n)).toBe(true);
    expect(isDefaultFeePeriod("15768000")).toBe(false);
  });

  it("never reads seconds as days", () => {
    expect(formatFeePeriod("31536000")).toBe("365 days");
    expect(formatFeePeriod("15768000")).toBe("182.5 days");
    expect(formatFeePeriod("1209600")).toBe("14 days");
    expect(formatFeePeriod("86400")).toBe("1 day");
    expect(formatFeePeriod("0")).toBe("365 days");
  });

  it("shows sub-day periods in a unit that fits", () => {
    expect(formatFeePeriod("365")).toBe("6.1 minutes");
    expect(formatFeePeriod("3600")).toBe("1 hour");
    expect(formatFeePeriod("1")).toBe("1 second");
  });

  it("round-trips the settings form's days field", () => {
    expect(feePeriodDaysText("0")).toBe("365");
    expect(feePeriodDaysText("31536000")).toBe("365");
    expect(feePeriodDaysText("15768000")).toBe("182.5");
    expect(feePeriodDaysToSeconds("182.5")).toBe(15_768_000);
    expect(feePeriodDaysToSeconds("30")).toBe(2_592_000);
    expect(feePeriodDaysToSeconds("365")).toBe(0);
    expect(feePeriodDaysToSeconds("")).toBe(0);
    expect(feePeriodDaysToSeconds("-3")).toBe(0);
  });
});
