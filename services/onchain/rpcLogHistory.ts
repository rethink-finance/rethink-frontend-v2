import { ethers } from "ethers";
import type { ChainId } from "~/types/enums/chain_id";

/**
 * A Roles modifier's whole event log, read over plain RPC in block windows,
 * for chains where no explorer serves it and every RPC caps eth_getLogs.
 *
 * HyperEVM is why this exists. Etherscan's V2 API stopped answering chain 999
 * (and Base) on the free plan ("Free API access is not supported for this
 * chain", seen 2026-12-16), HyperEVM has no Blockscout instance, and its RPCs
 * cap one eth_getLogs at 1,000 blocks (official, hypurrscan) or 100,000
 * (purroofgroup). Every HyperEVM permissions page went empty with it.
 *
 * A modifier's history has a known start, though: setUp emits RolesModSetup
 * once, in the block the modifier is set up (both Roles generations, same
 * signature). So the read walks back from the head in windows as large as the
 * RPC allows and stops at the window that holds that event. Smart Bitcoin 01
 * High's modifier (set up 1.5M blocks back) is 16 windows; CRT V1's (July
 * 2026) is 126, about 16 s. Within a session the next read only covers the
 * blocks since the last one.
 */

export const ROLES_MOD_SETUP_TOPIC = ethers
  .id("RolesModSetup(address,address,address,address)")
  .toLowerCase();

/**
 * A vault is a BeaconProxy, whose constructor emits this: the vault's first
 * log, and the only one of its kind (an upgrade is emitted by the beacon).
 */
export const BEACON_UPGRADED_TOPIC = ethers
  .id("BeaconUpgraded(address)")
  .toLowerCase();

/** What to ask for per request; an RPC that caps lower says so and is met. */
const PREFERRED_WINDOW = 100_000;
/** Below this a whole history costs too many requests: try the next RPC. */
const MIN_WINDOW = 10_000;
/**
 * 30M blocks, about eleven months of HyperEVM. A modifier older than that
 * fails the read rather than show part of its history as all of it.
 */
const MAX_WINDOWS = 300;
/**
 * Windows read side by side. purroofgroup answers 429 "Too many connections"
 * under load; those are retried with a backoff. Measured 2026-12-16 on the
 * CRT V1 modifier (126 windows): 4 at once 30 s, 8 at once 16 s with no more
 * retries, 12 and 16 no steadier and twice the retries.
 */
const CONCURRENCY = 8;

const REQUEST_TIMEOUT_MS = 15_000;
/** The public endpoints answer 429 "Too many connections" under load. */
const RETRY_ATTEMPTS = 4;
const RETRY_BACKOFF_MS = 1_200;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An RPC answered with a JSON-RPC error: retrying will not change it. */
class RpcAnswerError extends Error {}

/** "query exceeds max block range 1000" → 1000; null for any other error. */
export const rangeCapOf = (error: unknown): number | null => {
  const match = /block range[^\d]{0,20}(\d+)/i.exec(
    String((error as any)?.message ?? error ?? ""),
  );
  return match ? Number(match[1]) : null;
};

const toNumber = (value: unknown): number => {
  const text = String(value ?? "");
  if (!text || text === "0x") return 0;
  return text.startsWith("0x") ? parseInt(text, 16) : Number(text);
};

const topic0 = (log: any): string => String(log?.topics?.[0] ?? "").toLowerCase();

export type GetLogsInRange = (fromBlock: number, toBlock: number) => Promise<any[]>;

export interface IReadBackwardOptions {
  /** The newest block to read, inclusive. */
  head: number;
  /**
   * The oldest block to read, inclusive. Without one the walk stops at the
   * window holding `setupTopic`, or at block 0.
   */
  floor?: number;
  setupTopic: string;
  window?: number;
  maxWindows?: number;
  /** Windows read at once. A batch can overshoot the setup by a few. */
  concurrency?: number;
}

/**
 * The walk itself, with the reads injected. Returns every log from `floor`
 * (or the setup event's window) up to `head`, oldest first.
 */
export const readLogsBackward = async (
  getLogs: GetLogsInRange,
  {
    head,
    floor,
    setupTopic,
    window = PREFERRED_WINDOW,
    maxWindows = MAX_WINDOWS,
    concurrency = CONCURRENCY,
  }: IReadBackwardOptions,
): Promise<any[]> => {
  const lowest = Math.max(0, floor ?? 0);
  const stopAtSetup = floor === undefined;
  const wantedTopic = setupTopic.toLowerCase();
  const windows: any[][] = [];
  let to = head;
  while (to >= lowest) {
    if (windows.length >= maxWindows) {
      throw new Error(
        `No ${setupTopic} event within ${maxWindows} windows of ${window} ` +
        `blocks below block ${head}`,
      );
    }
    // The next few windows below `to`, newest first.
    const ranges: [number, number][] = [];
    for (let end = to; end >= lowest && ranges.length < concurrency; ) {
      const start = Math.max(lowest, end - window + 1);
      ranges.push([start, end]);
      end = start - 1;
    }
    let batch: any[][];
    try {
      batch = await Promise.all(
        ranges.map(async ([start, end]) => (await getLogs(start, end)) ?? []),
      );
    } catch (error) {
      const cap = rangeCapOf(error);
      if (cap !== null && cap < window && cap >= MIN_WINDOW) {
        window = cap;
        continue;
      }
      throw error;
    }
    let reachedSetup = false;
    for (const logs of batch) {
      windows.push(logs);
      if (stopAtSetup && logs.some((log) => topic0(log) === wantedTopic)) {
        reachedSetup = true;
        break;
      }
    }
    if (reachedSetup) break;
    to = ranges[ranges.length - 1][0] - 1;
  }
  return windows
    .reverse()
    .flat()
    .sort(
      (a, b) =>
        toNumber(a.blockNumber) - toNumber(b.blockNumber) ||
        toNumber(a.logIndex) - toNumber(b.logIndex),
    );
};

export const rpcCall = async (rpcUrl: string, method: string, params: unknown[]) => {
  let lastError: unknown;
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
    if (attempt) await sleep(RETRY_BACKOFF_MS * attempt);
    let response: Response;
    try {
      response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = error;
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      lastError = new Error(`${rpcUrl} answered ${response.status}`);
      continue;
    }
    let json: any;
    try {
      json = await response.json();
    } catch (error) {
      lastError = error;
      continue;
    }
    if (json?.error) {
      throw new RpcAnswerError(String(json.error.message ?? json.error));
    }
    return json?.result;
  }
  throw lastError ?? new Error(`${rpcUrl} did not answer ${method}`);
};

/** Tries each RPC in turn, since one of them refuses block lookups. */
export const callAnyRpc = async (rpcUrls: string[], method: string, params: unknown[]) => {
  let lastError: unknown;
  for (const rpcUrl of rpcUrls) {
    try {
      const result = await rpcCall(rpcUrl, method, params);
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`No RPC answered ${method}`);
};

interface ICachedHistory {
  /** The head the logs were read up to. */
  toBlock: number;
  logs: any[];
}

// Read once per session per modifier; later reads only add the new blocks.
const historyCache = new Map<string, ICachedHistory>();
// The permissions page and its members list ask at the same moment.
const historyInFlight = new Map<string, Promise<any[]>>();

const readFromRpc = async (
  rpcUrl: string,
  key: string,
  address: string,
  setupTopic: string,
): Promise<any[]> => {
  const head = toNumber(await rpcCall(rpcUrl, "eth_blockNumber", []));
  if (!Number.isFinite(head) || head <= 0) {
    throw new Error(`${rpcUrl} returned no block number`);
  }
  const cached = historyCache.get(key);
  if (cached && head <= cached.toBlock) return cached.logs;

  const logs = await readLogsBackward(
    (fromBlock, toBlock) =>
      rpcCall(rpcUrl, "eth_getLogs", [
        {
          address,
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
        },
      ]),
    {
      head,
      floor: cached ? cached.toBlock + 1 : undefined,
      setupTopic,
    },
  );
  const all = cached ? [...cached.logs, ...logs] : logs;
  historyCache.set(key, { toBlock: head, logs: all });
  return all;
};

/**
 * Every log the contract at `address` has emitted, oldest first, as the RPC
 * returns them. `setupTopic` is the event it emitted once, when it was set up,
 * which is where the walk stops. Tries each RPC in turn; one that caps the
 * range below MIN_WINDOW is skipped. Throws when none could read the whole
 * history.
 */
export const fetchRpcContractLogs = (
  chainId: ChainId,
  address: string,
  rpcUrls: string[],
  setupTopic: string,
): Promise<any[]> => {
  const key = `${chainId}:${address.toLowerCase()}`;
  const pending = historyInFlight.get(key);
  if (pending) return pending;

  const request = (async () => {
    let lastError: unknown;
    for (const rpcUrl of rpcUrls) {
      try {
        return await readFromRpc(rpcUrl, key, address, setupTopic);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error(`No RPC configured for chain ${chainId}`);
  })().finally(() => historyInFlight.delete(key));
  historyInFlight.set(key, request);
  return request;
};

/** The same for a Roles modifier, whose history starts at its RolesModSetup. */
export const fetchRpcModifierLogs = (
  chainId: ChainId,
  address: string,
  rpcUrls: string[],
): Promise<any[]> =>
  fetchRpcContractLogs(chainId, address, rpcUrls, ROLES_MOD_SETUP_TOPIC);
