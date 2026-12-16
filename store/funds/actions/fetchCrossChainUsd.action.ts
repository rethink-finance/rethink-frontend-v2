import { applyCrossChainUsd, crossChainUsdFeedFor, type IFeedPrice } from "../crossChainUsd";
import type { ICrossChainUsdFeed } from "../config/crossChainUsdFeeds.config";
import { useWeb3Store } from "~/store/web3/web3.store";
import type IFund from "~/types/fund";

const AGGREGATOR_ABI = [
  {
    inputs: [],
    name: "latestRoundData",
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "decimals",
    outputs: [{ name: "", type: "uint8" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

/**
 * One read per feed per few minutes: a discover load asks for the same price
 * once per row. A failed read is not kept, so the next caller tries again.
 */
const PRICE_TTL_MS = 5 * 60 * 1000;
const priceCache = new Map<string, { at: number; promise: Promise<IFeedPrice | null> }>();

const loadFeedPrice = async (source: ICrossChainUsdFeed): Promise<IFeedPrice | null> => {
  const web3Store = useWeb3Store();
  const contract = web3Store.getCustomContract(source.feedChainId, AGGREGATOR_ABI, source.feed);
  const [round, decimals] = await Promise.all([
    web3Store.callWithRetry(source.feedChainId, () => contract.methods.latestRoundData().call()),
    web3Store.callWithRetry(source.feedChainId, () => contract.methods.decimals().call()),
  ]);
  if (!round) return null;
  return {
    answer: BigInt(round.answer ?? round[1]),
    decimals: Number(decimals),
    updatedAt: Number(round.updatedAt ?? round[3]),
  };
};

const feedPrice = (source: ICrossChainUsdFeed): Promise<IFeedPrice | null> => {
  const key = `${source.feedChainId}:${source.feed.toLowerCase()}`;
  const hit = priceCache.get(key);
  if (hit && Date.now() - hit.at < PRICE_TTL_MS) return hit.promise;

  const promise = loadFeedPrice(source).catch((error) => {
    console.error(`Failed reading USD feed ${source.pair} ${source.feed}`, error);
    return null;
  });
  priceCache.set(key, { at: Date.now(), promise });
  promise.then((price) => {
    if (!price) priceCache.delete(key);
  });
  return promise;
};

/**
 * Fills in a vault's USD figures from a Chainlink feed on another chain when
 * the backend sent none (see crossChainUsdFeeds.config.ts). Never throws: a
 * vault whose price cannot be read is returned as it was.
 */
export const withCrossChainUsd = async (fund: IFund): Promise<IFund> => {
  if (fund.totalSimulatedNavUSD) return fund;
  const source = crossChainUsdFeedFor(fund);
  if (!source) return fund;
  try {
    return applyCrossChainUsd(fund, await feedPrice(source));
  } catch (error) {
    console.error(`Failed pricing ${fund.address} in USD`, error);
    return fund;
  }
};
