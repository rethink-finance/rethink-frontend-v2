import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, reactive } from "vue";

const mocks = vi.hoisted(() => ({ fetchRoleModAddress: vi.fn(), detect: vi.fn() }));
vi.mock("~/store/fund/fund.store", () => ({
  useFundStore: () => ({ fetchRoleModAddress: mocks.fetchRoleModAddress }),
}));
vi.mock("~/composables/permissions/useRoleExecution", () => ({
  detectRolesVersion: mocks.detect,
}));

const { useIsRolesV2 } = await import("../composables/permissions/useIsRolesV2");

const vault = (fundFactoryContractV2Used: boolean) =>
  reactive({ chainId: "0x3e7", address: "0xvault", fundFactoryContractV2Used }) as any;

beforeEach(() => {
  mocks.fetchRoleModAddress.mockReset().mockResolvedValue("0xmodifier");
  mocks.detect.mockReset();
});

describe("useIsRolesV2", () => {
  it("trusts the factory flag without a probe", () => {
    const { isRolesV2, isProbing } = useIsRolesV2(() => vault(true));
    expect([isRolesV2.value, isProbing.value]).toEqual([true, false]);
    expect(mocks.detect).not.toHaveBeenCalled();
  });

  it("finds V2 behind a vault from another factory", async () => {
    mocks.detect.mockResolvedValue("V2");
    const { isRolesV2, isProbing } = useIsRolesV2(() => vault(false));
    expect(isProbing.value).toBe(true);
    await vi.waitFor(() => expect(isProbing.value).toBe(false));
    expect(isRolesV2.value).toBe(true);
  });

  it("keeps a real V1 vault as V1", async () => {
    mocks.detect.mockResolvedValue("V1");
    const { isRolesV2, isProbing } = useIsRolesV2(() => vault(false));
    await vi.waitFor(() => expect(isProbing.value).toBe(false));
    expect(isRolesV2.value).toBe(false);
  });

  it("is not V2 when the modifier could not be read", async () => {
    mocks.fetchRoleModAddress.mockRejectedValue(new Error("rpc down"));
    const { isRolesV2, isProbing } = useIsRolesV2(() => vault(false));
    await vi.waitFor(() => expect(isProbing.value).toBe(false));
    expect(isRolesV2.value).toBe(false);
  });

  it("follows the flag when it lands during the probe", async () => {
    let answer: (version: string) => void = () => {};
    mocks.detect.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const fund = vault(false);
    const { isRolesV2, isProbing } = useIsRolesV2(() => fund);
    fund.fundFactoryContractV2Used = true;
    await nextTick();
    expect([isRolesV2.value, isProbing.value]).toEqual([true, false]);
    answer("V1");
    await nextTick();
    expect(isRolesV2.value).toBe(true);
  });
});
