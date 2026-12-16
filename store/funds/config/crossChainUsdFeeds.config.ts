import { ChainId } from "~/types/enums/chain_id";

export interface ICrossChainUsdFeed {
  /** The chain the Chainlink feed lives on. */
  feedChainId: ChainId;
  /** The Chainlink aggregator (proxy) address. */
  feed: string;
  /** The feed's own description, for reading the config. */
  pair: string;
}

/**
 * Base tokens the backend sends no USD value for, because their chain has no
 * Chainlink feed it uses, priced in the browser from a Chainlink feed on another
 * chain instead. Only for tokens redeemable 1:1 for the feed's asset.
 *
 * Keyed by vault chain id (hex), then base token address (lowercase).
 */
export const crossChainUsdFeeds: Record<string, Record<string, ICrossChainUsdFeed>> = {
  // HyperEVM
  "0x3e7": {
    // UBTC, Unit's 1:1 bridged BTC (8 decimals)
    "0x9fdbda0a5e284c32744d2f17ee5c74b284993463": {
      feedChainId: ChainId.ETHEREUM,
      feed: "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c",
      pair: "BTC / USD",
    },
  },
};
