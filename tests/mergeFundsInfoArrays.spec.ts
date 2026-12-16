import { describe, expect, it } from "vitest";
import { mergeFundsInfoArrays } from "../store/funds/mergeFundsInfoArrays";
import { externalFundAddresses } from "../store/funds/config/externalFundAddresses.config";

describe("mergeFundsInfoArrays", () => {
  it("appends external vaults after the factory vaults, keeping data aligned", () => {
    const base: [string[], any[]] = [["0xA1", "0xB2"], [{ fundName: "A" }, { fundName: "B" }]];
    const extra: [string[], any[]] = [["0xC3"], [{ fundName: "C" }]];

    const [addresses, data] = mergeFundsInfoArrays(base, extra);

    expect(addresses).toEqual(["0xA1", "0xB2", "0xC3"]);
    expect(data.map((d) => d.fundName)).toEqual(["A", "B", "C"]);
  });

  it("skips a vault the factories already return, whatever its case", () => {
    const base: [string[], any[]] = [["0xAbCd"], [{ fundName: "from factory" }]];
    const extra: [string[], any[]] = [["0xabcd", "0xEf01"], [{ fundName: "dup" }, { fundName: "new" }]];

    const [addresses, data] = mergeFundsInfoArrays(base, extra);

    expect(addresses).toEqual(["0xAbCd", "0xEf01"]);
    expect(data.map((d) => d.fundName)).toEqual(["from factory", "new"]);
  });

  it("does not change its inputs", () => {
    const base: [string[], any[]] = [["0xA1"], [{}]];
    mergeFundsInfoArrays(base, [["0xB2"], [{}]]);
    expect(base[0]).toEqual(["0xA1"]);
  });
});

describe("externalFundAddresses", () => {
  it("lists Smart Bitcoin 01 High on HyperEVM", () => {
    expect(externalFundAddresses["0x3e7"]).toContain("0x97F375cC8Ab85B0E286340003aa79dcA076fCD80");
  });

  it("holds only well-formed, unique addresses", () => {
    for (const addresses of Object.values(externalFundAddresses)) {
      for (const address of addresses) expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
      const lower = addresses.map((a) => a.toLowerCase());
      expect(new Set(lower).size).toBe(lower.length);
    }
  });
});
