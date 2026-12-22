import { ethers } from "ethers";
import { ChainId } from "~/types/enums/chain_id";
import {
  BEACON_UPGRADED_TOPIC,
  fetchRpcContractLogs,
  rpcCall,
} from "~/services/onchain/rpcLogHistory";
import type { VaultFlow } from "~/services/vaultFlows";
import type { SharePriceObservation } from "~/composables/monthlyReturns";

/**
 * A vault's deposits and redemptions, read from its share token's own events.
 *
 * On HyperEVM neither of the other two sources can be relied on. Etherscan
 * stopped serving the chain on the free plan, and the subgraph only follows
 * vaults from Rethink's own factory and only calls sent straight to the vault.
 * Smart Bitcoin 01 High is from a third-party factory and takes most of its
 * deposits from a Safe, so it showed none of them.
 *
 * Every deposit mints shares and every redemption burns them, whoever sent the
 * transaction and whichever factory made the vault. Fees mint shares too; what
 * tells a deposit apart is that its recipient paid the vault in the same
 * transaction, which the receipt shows, along with how much.
 *
 * Requests (requestDeposit, requestWithdraw, revokes) emit nothing, so they
 * cannot be seen here.
 */

const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)").toLowerCase();
const ZERO = ethers.ZeroAddress;

/** Receipts read side by side; the public RPC refuses many more at once. */
const RECEIPT_CONCURRENCY = 6;

const ONCHAIN_FLOW_CHAINS = new Set<string>([ChainId.HYPEREVM]);

/** Whether a chain's vault flows have to be read from the chain itself. */
export const readsFlowsOnchain = (chainId: ChainId): boolean =>
  ONCHAIN_FLOW_CHAINS.has(chainId);

interface Transfer {
  token: string;
  from: string;
  to: string;
  value: bigint;
}

/** An ERC-20 Transfer, or undefined for any other log (an NFT's included). */
const parseTransfer = (log: any): Transfer | undefined => {
  const topics: string[] = log?.topics ?? [];
  if (topics.length !== 3 || topics[0].toLowerCase() !== TRANSFER_TOPIC) {
    return undefined;
  }
  return {
    token: String(log.address).toLowerCase(),
    from: `0x${topics[1].slice(-40)}`.toLowerCase(),
    to: `0x${topics[2].slice(-40)}`.toLowerCase(),
    value: BigInt(log.data),
  };
};

/** The vault's share mints and burns; plain transfers of shares are not flows. */
export const isShareMintOrBurn = (log: any): boolean => {
  const transfer = parseTransfer(log);
  return Boolean(transfer) && (transfer!.from === ZERO) !== (transfer!.to === ZERO);
};

/**
 * The deposits and redemptions in one transaction, from its receipt's logs.
 * A deposit's amount is the base token paid in, a redemption's the shares
 * burned, which is what the history table expects of each.
 */
export const flowsFromTransaction = (
  vaultAddress: string,
  txHash: string,
  timestamp: number,
  receiptLogs: any[],
): VaultFlow[] => {
  const vault = vaultAddress.toLowerCase();
  const transfers = receiptLogs
    .map(parseTransfer)
    .filter((transfer): transfer is Transfer => Boolean(transfer));

  const flows = new Map<string, VaultFlow>();
  for (const { token, from, to, value } of transfers) {
    if (token !== vault || (from === ZERO) === (to === ZERO)) continue;

    const isDeposit = from === ZERO;
    const account = isDeposit ? to : from;
    const name = isDeposit ? "deposit()" : "withdraw()";
    const id = `${txHash}:${name}:${account}`;
    if (isDeposit && flows.has(id)) continue; // a fee minted alongside it

    let amount = value;
    if (isDeposit) {
      const paid = transfers.filter(
        (transfer) =>
          transfer.token !== vault &&
          transfer.from === account &&
          transfer.to === vault,
      );
      if (!paid.length) continue; // minted for nothing: a fee
      amount = paid.reduce((sum, transfer) => sum + transfer.value, 0n);
    } else {
      amount += BigInt(flows.get(id)?.amount ?? 0);
    }
    flows.set(id, {
      id,
      name,
      amount: amount.toString(),
      ...(isDeposit ? { shares: value.toString() } : {}),
      timestamp,
      from: account,
      txHash,
    });
  }
  return [...flows.values()];
};

/**
 * What a share cost at each deposit: base token paid over shares minted, both
 * raw, which is the scale the backend reports share prices on (NAV over
 * supply, undivided by decimals).
 */
export const depositSharePrices = (flows: VaultFlow[]): SharePriceObservation[] =>
  flows
    .filter((flow) => Number(flow.amount) > 0 && Number(flow.shares) > 0)
    .map((flow) => ({
      timestamp: flow.timestamp * 1000,
      sharePrice: Number(flow.amount) / Number(flow.shares),
    }));

/** Tries each RPC in turn, since one of them refuses block lookups. */
const callAnyRpc = async (rpcUrls: string[], method: string, params: unknown[]) => {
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

// A mined transaction does not change, so each is read once per session.
const transactionFlows = new Map<string, VaultFlow[]>();
// The history table and the monthly returns ask at the same moment.
const flowsInFlight = new Map<string, Promise<VaultFlow[]>>();

const readVaultFlows = async (
  chainId: ChainId,
  vaultAddress: string,
  rpcUrls: string[],
): Promise<VaultFlow[]> => {
  const logs = await fetchRpcContractLogs(
    chainId,
    vaultAddress,
    rpcUrls,
    BEACON_UPGRADED_TOPIC,
  );
  const byTransaction = new Map<string, any>();
  for (const log of logs) {
    if (isShareMintOrBurn(log)) byTransaction.set(log.transactionHash, log);
  }

  const transactions = [...byTransaction.values()];
  const flows: VaultFlow[] = [];
  for (let i = 0; i < transactions.length; i += RECEIPT_CONCURRENCY) {
    const batch = await Promise.all(
      transactions.slice(i, i + RECEIPT_CONCURRENCY).map(async (log) => {
        const key = `${chainId}:${vaultAddress.toLowerCase()}:${log.transactionHash}`;
        const known = transactionFlows.get(key);
        if (known) return known;
        const receipt = await callAnyRpc(rpcUrls, "eth_getTransactionReceipt", [
          log.transactionHash,
        ]);
        // Not every RPC puts the time on the log itself.
        const timestamp =
          log.blockTimestamp ??
          (await callAnyRpc(rpcUrls, "eth_getBlockByNumber", [log.blockNumber, false]))
            .timestamp;
        const read = flowsFromTransaction(
          vaultAddress,
          log.transactionHash,
          Number(timestamp),
          receipt.logs ?? [],
        );
        transactionFlows.set(key, read);
        return read;
      }),
    );
    flows.push(...batch.flat());
  }
  return flows;
};

/**
 * Every deposit into and redemption from a vault, oldest first. Throws when
 * the chain could not be read in full, so a failed read is never mistaken for
 * a vault without history.
 */
export const fetchOnchainVaultFlows = (
  chainId: ChainId,
  vaultAddress: string,
  rpcUrls: string[],
): Promise<VaultFlow[]> => {
  const key = `${chainId}:${vaultAddress.toLowerCase()}`;
  const pending = flowsInFlight.get(key);
  if (pending) return pending;

  const request = readVaultFlows(chainId, vaultAddress, rpcUrls).finally(() =>
    flowsInFlight.delete(key),
  );
  flowsInFlight.set(key, request);
  return request;
};
