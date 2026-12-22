import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import {
  depositSharePrices,
  flowsFromTransaction,
  isShareMintOrBurn,
} from "../services/onchain/vaultShareFlows";

const VAULT = "0x97F375cC8Ab85B0E286340003aa79dcA076fCD80";
const UBTC = "0x9fdbda0a5e284c32744d2f17ee5c74b284993463";
const SAFE = "0x16de11642b179b2e6b132a2ac98998da1f8d95d0";
const CUSTODY = "0x1d302488ce1d5f2e6434deeccadefebe2c9405b8";
const FEE_COLLECTOR = "0xfde4b1d37e3d892992acd78be00f7338fa4a7016";
const TX = "0x" + "11".repeat(32);

const transfer = (token: string, from: string, to: string, value: bigint) => ({
  address: token,
  topics: [
    ethers.id("Transfer(address,address,uint256)"),
    ethers.zeroPadValue(from, 32),
    ethers.zeroPadValue(to, 32),
  ],
  data: ethers.toBeHex(value, 32),
});
const read = (logs: any[]) => flowsFromTransaction(VAULT, TX, 1797629336, logs);

describe("flowsFromTransaction", () => {
  it("reads a Safe's deposit as the base token it paid in", () => {
    // Smart Bitcoin 01 High, 2026-12-18: the vault passes the UBTC on.
    expect(
      read([
        transfer(UBTC, SAFE, VAULT, 1251026346n),
        transfer(VAULT, ethers.ZeroAddress, SAFE, 1128085840n),
        transfer(UBTC, VAULT, CUSTODY, 1251026346n),
      ]),
    ).toEqual([
      {
        id: `${TX}:deposit():${SAFE}`,
        name: "deposit()",
        amount: "1251026346",
        shares: "1128085840",
        timestamp: 1797629336,
        from: SAFE,
        txHash: TX,
      },
    ]);
  });

  it("reads a redemption as the shares it burned", () => {
    const flows = read([
      transfer(UBTC, VAULT, SAFE, 5556927n),
      transfer(VAULT, SAFE, ethers.ZeroAddress, 5009613n),
    ]);
    expect(flows.map(({ name, amount, from }) => [name, amount, from])).toEqual([
      ["withdraw()", "5009613", SAFE],
    ]);
  });

  it("leaves out shares minted as a fee, alone or beside a deposit", () => {
    const fee = transfer(VAULT, ethers.ZeroAddress, FEE_COLLECTOR, 562450n);
    expect(read([fee])).toEqual([]);
    expect(
      read([
        fee,
        transfer(UBTC, SAFE, VAULT, 10n),
        transfer(VAULT, ethers.ZeroAddress, SAFE, 9n),
      ]).map((flow) => flow.from),
    ).toEqual([SAFE]);
  });

  it("ignores shares moved between holders and other tokens' mints", () => {
    expect(
      read([
        transfer(VAULT, SAFE, CUSTODY, 5n),
        transfer(UBTC, ethers.ZeroAddress, SAFE, 5n),
      ]),
    ).toEqual([]);
  });
});

describe("depositSharePrices", () => {
  it("prices a share at what a deposit paid for it, and skips redemptions", () => {
    const prices = depositSharePrices([
      ...read([
        transfer(UBTC, SAFE, VAULT, 111n),
        transfer(VAULT, ethers.ZeroAddress, SAFE, 100n),
      ]),
      ...read([transfer(VAULT, SAFE, ethers.ZeroAddress, 50n)]),
    ]);
    expect(prices).toEqual([{ timestamp: 1797629336000, sharePrice: 1.11 }]);
  });
});

describe("isShareMintOrBurn", () => {
  it("keeps mints and burns only", () => {
    expect(isShareMintOrBurn(transfer(VAULT, ethers.ZeroAddress, SAFE, 1n))).toBe(true);
    expect(isShareMintOrBurn(transfer(VAULT, SAFE, ethers.ZeroAddress, 1n))).toBe(true);
    expect(isShareMintOrBurn(transfer(VAULT, SAFE, CUSTODY, 1n))).toBe(false);
    expect(isShareMintOrBurn({ topics: [ethers.id("Other()")], data: "0x" })).toBe(false);
  });
});
