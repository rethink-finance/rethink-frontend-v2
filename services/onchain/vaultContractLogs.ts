import { fetchExplorerLogs, type ExplorerLog } from "./explorerLogs";
import {
  BEACON_UPGRADED_TOPIC,
  callAnyRpc,
  fetchRpcContractLogs,
} from "./rpcLogHistory";
import { useWeb3Store } from "~/store/web3/web3.store";
import { ChainId } from "~/types/enums/chain_id";

/**
 * Every log one of a vault's own contracts (the vault, its governor) has
 * emitted, oldest first: from the block explorer, or over RPC where no explorer
 * answers.
 *
 * That is HyperEVM, which Etherscan stopped serving on the free plan. Those
 * contracts are beacon proxies, so their history has a known first event to
 * walk back to. Other chains keep the explorer's answer, failure included:
 * their histories are too many blocks to walk.
 *
 * @throws when the history could not be read in full
 */
export const fetchVaultContractLogs = async (
  chainId: ChainId,
  address: string,
  topic0?: string,
): Promise<ExplorerLog[]> => {
  try {
    return await fetchExplorerLogs(chainId, address, topic0);
  } catch (error) {
    if (chainId !== ChainId.HYPEREVM) throw error;
  }

  const rpcUrls = useWeb3Store().networkRpcUrls(chainId);
  const logs = await fetchRpcContractLogs(
    chainId,
    address,
    rpcUrls,
    BEACON_UPGRADED_TOPIC,
  );
  return Promise.all(
    logs
      .filter((log) => !topic0 || log.topics?.[0]?.toLowerCase() === topic0.toLowerCase())
      .map(async (log) => ({
        address: String(log.address).toLowerCase(),
        topics: log.topics,
        data: log.data,
        blockNumber: Number(log.blockNumber),
        // Not every RPC puts the time on the log itself.
        timestamp: Number(
          log.blockTimestamp ??
            (await callAnyRpc(rpcUrls, "eth_getBlockByNumber", [log.blockNumber, false]))
              .timestamp,
        ),
        logIndex: Number(log.logIndex),
        transactionHash: log.transactionHash,
      })),
  );
};
