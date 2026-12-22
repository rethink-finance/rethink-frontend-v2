import { beforeEach, describe, expect, it, vi } from "vitest";
import { BEACON_UPGRADED_TOPIC } from "../services/onchain/rpcLogHistory";

const explorer = vi.hoisted(() => vi.fn());
vi.mock("~/services/onchain/explorerLogs", () => ({ fetchExplorerLogs: explorer }));
vi.mock("../services/onchain/explorerLogs", () => ({ fetchExplorerLogs: explorer }));
vi.mock("~/store/web3/web3.store", () => ({
  useWeb3Store: () => ({ networkRpcUrls: () => ["https://rpc-a.test/"] }),
}));

const { fetchVaultContractLogs } = await import("../services/onchain/vaultContractLogs");

const GOVERNOR = "0xd913be8235017b6fab53722295335d4070aea059";
const PROPOSAL_TOPIC = "0x7d84a6263ae0d98d3329bd7b46bb4e8d6f98cd35a7adb45c274c8b7fd5ebd5e0";

const rpcLog = (topic: string, block: number, blockTimestamp?: string) => ({
  address: GOVERNOR,
  topics: [topic],
  data: "0x",
  blockNumber: `0x${block.toString(16)}`,
  logIndex: "0x0",
  transactionHash: `0x${block}`,
  blockTimestamp,
});

beforeEach(() => {
  explorer.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init: any) => {
      const { method } = JSON.parse(init.body);
      const result = {
        eth_blockNumber: "0x3e8",
        eth_getLogs: [
          rpcLog(BEACON_UPGRADED_TOPIC, 100, "0x64"),
          rpcLog(PROPOSAL_TOPIC, 200),
        ],
        eth_getBlockByNumber: { timestamp: "0xc8" },
      }[method as string];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ result }) });
    }),
  );
});

describe("fetchVaultContractLogs", () => {
  it("takes the explorer's answer where there is one", async () => {
    explorer.mockResolvedValue([]);
    expect(await fetchVaultContractLogs("0x1" as any, GOVERNOR)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads HyperEVM over RPC when no explorer answers, in the same shape", async () => {
    explorer.mockRejectedValue(new Error("not supported"));
    expect(await fetchVaultContractLogs("0x3e7" as any, GOVERNOR, PROPOSAL_TOPIC)).toEqual([
      {
        address: GOVERNOR,
        topics: [PROPOSAL_TOPIC],
        data: "0x",
        blockNumber: 200,
        // Off the block, the log having carried none.
        timestamp: 200,
        logIndex: 0,
        transactionHash: "0x200",
      },
    ]);
  });

  it("passes the failure on for other chains rather than call it empty", async () => {
    explorer.mockRejectedValue(new Error("down"));
    await expect(fetchVaultContractLogs("0x1" as any, GOVERNOR)).rejects.toThrow("down");
  });
});
