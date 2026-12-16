import { describe, expect, it } from "vitest";
import {
  applyCrossChainUsd,
  crossChainUsdFeedFor,
  isUsablePrice,
  MAX_PRICE_AGE_SECONDS,
  navUsdFromPrice,
  type IFeedPrice,
} from "../store/funds/crossChainUsd";
import { hardcodedCurator } from "../store/funds/config/fundMetadata.config";
import type IFund from "../types/fund";

const UBTC = "0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463";
const NOW = 1_800_000_000;
const btc: IFeedPrice = { answer: 43_780_24173035n, decimals: 8, updatedAt: NOW - 600 };

/** A discover row with only what the helpers look at. */
const ubtcVault = (overrides: Partial<IFund> = {}): IFund =>
  ({
    address: "0x97F375cC8Ab85B0E286340003aa79dcA076fCD80",
    chainId: "0x3e7",
    baseToken: { address: UBTC, symbol: "UBTC", decimals: 8 },
    totalSimulatedNav: 431348862n, // 4.31348862 UBTC
    ...overrides,
  }) as IFund;

describe("crossChainUsdFeedFor", () => {
  it("finds the BTC / USD feed for UBTC on HyperEVM, whatever the address case", () => {
    expect(crossChainUsdFeedFor(ubtcVault())?.pair).toBe("BTC / USD");
    const lower = ubtcVault({ baseToken: { address: UBTC.toLowerCase(), symbol: "UBTC", decimals: 8 } });
    expect(crossChainUsdFeedFor(lower)?.pair).toBe("BTC / USD");
  });

  it("has no feed for UBTC's address on another chain, or for other tokens", () => {
    expect(crossChainUsdFeedFor(ubtcVault({ chainId: "0x1" } as Partial<IFund>))).toBeUndefined();
    const usdc = ubtcVault({ baseToken: { address: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", symbol: "USDC", decimals: 6 } });
    expect(crossChainUsdFeedFor(usdc)).toBeUndefined();
  });
});

describe("isUsablePrice", () => {
  it("accepts a recent positive answer", () => {
    expect(isUsablePrice(btc, NOW)).toBe(true);
  });

  it("rejects a missing, zero, negative or stale answer", () => {
    expect(isUsablePrice(null, NOW)).toBe(false);
    expect(isUsablePrice({ ...btc, answer: 0n }, NOW)).toBe(false);
    expect(isUsablePrice({ ...btc, answer: -1n }, NOW)).toBe(false);
    expect(isUsablePrice({ ...btc, updatedAt: NOW - MAX_PRICE_AGE_SECONDS - 1 }, NOW)).toBe(false);
  });
});

describe("navUsdFromPrice", () => {
  it("values 4.31348862 UBTC at $43,780.24 a coin", () => {
    // 4.31348862 * 43780.24173035 = 188,845.57...
    expect(navUsdFromPrice(431348862n, 8, btc)).toBeCloseTo(188845.57, 2);
  });

  it("handles a NAV far above 2^53 base units without losing cents", () => {
    const usd = navUsdFromPrice(10n ** 30n, 18, { ...btc, answer: 100_000_000n }); // 1e12 tokens at $1
    expect(usd).toBe(1e12);
  });
});

describe("applyCrossChainUsd", () => {
  it("fills in the USD figures when the backend sent none", () => {
    const out = applyCrossChainUsd(ubtcVault(), { ...btc, updatedAt: Math.floor(Date.now() / 1000) });
    expect(Number(out.totalSimulatedNavUSD)).toBeCloseTo(188845.57, 2);
    expect(out.totalSimulatedNavUSDFormatted).toBe("$188,845.57");
  });

  it("keeps the backend's own USD figure", () => {
    const vault = ubtcVault({ totalSimulatedNavUSD: "123.45" });
    expect(applyCrossChainUsd(vault, btc)).toBe(vault);
  });

  it("leaves a vault without NAV or without a usable price unchanged", () => {
    const noNav = ubtcVault({ totalSimulatedNav: 0n });
    expect(applyCrossChainUsd(noNav, btc)).toBe(noNav);
    const vault = ubtcVault();
    expect(applyCrossChainUsd(vault, { ...btc, updatedAt: 0 })).toBe(vault);
    expect(applyCrossChainUsd(vault, null)).toBe(vault);
  });
});

describe("hardcodedCurator", () => {
  it("names OpenAlpha as curator of Smart Bitcoin 01 High, whatever the address case", () => {
    const expected = { strategistName: "OpenAlpha", strategistUrl: "https://openalpha.io/", oivChatUrl: "" };
    expect(hardcodedCurator("0x3e7", "0x97F375cC8Ab85B0E286340003aa79dcA076fCD80")).toEqual(expected);
    expect(hardcodedCurator("0x3e7", "0x97f375cc8ab85b0e286340003aa79dca076fcd80")).toEqual(expected);
  });

  it("returns empty strings for a vault with no entry", () => {
    expect(hardcodedCurator("0x3e7", "0x0000000000000000000000000000000000000001")).toEqual({
      strategistName: "",
      strategistUrl: "",
      oivChatUrl: "",
    });
  });
});
