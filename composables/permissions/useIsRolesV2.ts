import { detectRolesVersion } from "~/composables/permissions/useRoleExecution";
import { useFundStore } from "~/store/fund/fund.store";
import { RolesVersion } from "~/types/enums/roles_version";
import type IFund from "~/types/fund";

/**
 * Whether a vault's permissions run on Roles V2, for pages that only work
 * there. The factory flag says how the vault was created, not which modifier
 * sits behind its Safe: Smart Bitcoin 01 High on HyperEVM comes from another
 * factory, so it is listed as V1 while its modifier is V2. A vault the flag
 * does not call V2 therefore has its modifier probed on chain.
 *
 * `isProbing` is true until that answer is in, so a page does not claim V1
 * first.
 */
export const useIsRolesV2 = (getFund: () => IFund | undefined) => {
  const fundStore = useFundStore();
  const probedV2 = ref(false);
  const isProbing = ref(false);
  const isRolesV2 = computed(
    () => !!getFund()?.fundFactoryContractV2Used || probedV2.value,
  );

  let latestRun = 0;
  watch(
    // The flag arrives after the fund itself.
    () => [
      getFund()?.chainId,
      getFund()?.address,
      getFund()?.fundFactoryContractV2Used,
    ],
    async () => {
      const run = ++latestRun;
      const fund = getFund();
      probedV2.value = false;
      isProbing.value = false;
      if (!fund?.address || fund.fundFactoryContractV2Used) return;

      isProbing.value = true;
      let isV2 = false;
      try {
        const modifier = await fundStore.fetchRoleModAddress(fund.address);
        // Without an RPC to ask, the factory's answer stands.
        isV2 =
          !!modifier &&
          (await detectRolesVersion(fund.chainId, modifier, RolesVersion.V1)) ===
            RolesVersion.V2;
      } catch (error) {
        console.error("Failed reading the vault's Roles version", error);
      }
      // A later run, for another vault or flag, owns the answer.
      if (run !== latestRun) return;
      probedV2.value = isV2;
      isProbing.value = false;
    },
    { immediate: true },
  );

  return { isRolesV2, isProbing };
};
