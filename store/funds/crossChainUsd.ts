import { crossChainUsdFeeds, type ICrossChainUsdFeed } from "./config/crossChainUsdFeeds.config";
import type IFund from "~/types/fund";

/** One Chainlink answer: the price, with the decimals it is given in. */
export interface IFeedPrice {
  answer: bigint;
  decimals: number;
  /** Unix seconds of the round's last update. */
  updatedAt: number;
}

/** A price older than this is not shown. Chainlink's BTC / USD heartbeat is 1 hour. */
export const MAX_PRICE_AGE_SECONDS = 24 * 60 * 60;

/** The cross-chain feed for a vault's base token, if it has one. */
export const crossChainUsdFeedFor = (
  fund: Pick<IFund, "chainId" | "baseToken">,
): ICrossChainUsdFeed | undefined =>
  crossChainUsdFeeds[fund.chainId]?.[(fund.baseToken?.address ?? "").toLowerCase()];

/** Whether an answer is usable: positive and recent enough. */
export const isUsablePrice = (
  price: IFeedPrice | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): price is IFeedPrice =>
  !!price &&
  price.answer > 0n &&
  nowSeconds - price.updatedAt <= MAX_PRICE_AGE_SECONDS;

/** A NAV in base-token units, in dollars, at the given price. */
export const navUsdFromPrice = (
  nav: bigint,
  tokenDecimals: number,
  price: IFeedPrice,
): number => {
  // Scale to cents in bigint first, so large NAVs keep their precision.
  const cents =
    (nav * price.answer * 100n) /
    (10n ** BigInt(tokenDecimals) * 10n ** BigInt(price.decimals));
  return Number(cents) / 100;
};

/**
 * The vault with its USD figures filled in from `price`. A vault the backend
 * already priced keeps the backend's figure; so does one without a NAV or a
 * usable price.
 */
export const applyCrossChainUsd = (
  fund: IFund,
  price: IFeedPrice | null | undefined,
): IFund => {
  if (fund.totalSimulatedNavUSD) return fund;
  if (!fund.totalSimulatedNav || !isUsablePrice(price)) return fund;
  const decimals = fund.baseToken?.decimals;
  if (decimals == null) return fund;

  const usd = navUsdFromPrice(BigInt(fund.totalSimulatedNav), decimals, price);
  return {
    ...fund,
    totalSimulatedNavUSD: String(usd),
    totalSimulatedNavUSDFormatted: `$${usd.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`,
  };
};
