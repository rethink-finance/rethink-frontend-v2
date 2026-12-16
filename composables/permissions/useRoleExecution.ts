import { ethers } from "ethers";
import RolesFullV1 from "~/assets/contracts/zodiac/RolesFull.json";
import RolesFullV2 from "~/assets/contracts/zodiac/RolesFullV2.json";
import { GovernableFund } from "~/assets/contracts/GovernableFund";
import {
  DEFAULT_ROLE_KEY,
  DEFAULT_ROLE_KEY_V2,
} from "~/composables/nav/generateNAVPermission";
import {
  SAFE_IFACE,
  decodeSafeControl,
} from "~/composables/governance/safeExecution";
import {
  TX_GAS_CAPS,
  TransactionGasCapError,
  bracketRequiredGas,
  planGasLimit,
  type IGasPlan,
} from "~/composables/permissions/gasLimit";
import { fetchExplorerLogs } from "~/services/onchain/explorerLogs";
import { fetchRpcModifierLogs } from "~/services/onchain/rpcLogHistory";
import { fetchBlockscoutRoleLogs } from "~/services/onchain/roleScopes";
import type { ILiveFundSettingsState } from "~/composables/permissions/roleCalldata";
import type { IRolesAllowance } from "~/composables/permissions/roleScopeLogs";
import { useAccountStore } from "~/store/account/account.store";
import { networksMap } from "~/store/web3/networksMap";
import { useWeb3Store } from "~/store/web3/web3.store";
import type { ChainId } from "~/types/enums/chain_id";
import { RolesVersion } from "~/types/enums/roles_version";

// Re-exported so the many existing importers keep working; the enum itself
// lives in types/ so encoders can share it without importing the stores.
export { RolesVersion };
// The calldata builders live in a store-free module so the acceptance tests
// can run the exact bytes the pages send against the deployed contracts.
export {
  buildAssignRolesCalldata,
  buildCuratorUpdateSettingsCalldata,
  type ILiveFundSettingsState,
} from "~/composables/permissions/roleCalldata";

/**
 * Curator-mode execution through the vault's Roles modifier.
 *
 * Where the create flow WRITES permissions, this composable USES them: it
 * wraps a target call into execTransactionWithRole under the caller's role,
 * dry-runs it with eth_call from the connected wallet, and only then sends
 * it. The dry-run matters because a Roles denial happens before any wallet
 * prompt otherwise would — the user gets told which constraint bit them
 * instead of a generic revert after signing.
 *
 * Both modifier generations are supported, because the two differ in the
 * ABI of the very call we make: V1 identifies a role by `uint16`, V2 by
 * `bytes32`. Everything version-dependent is resolved from `RolesVersion`,
 * which is probed on chain (see detectRolesVersion) rather than guessed.
 */

const rolesIfaceV1 = new ethers.Interface((RolesFullV1 as any).abi);
const rolesIface = new ethers.Interface((RolesFullV2 as any).abi);
const fundIface = new ethers.Interface(GovernableFund.abi as any);

const rolesInterface = (version: RolesVersion) =>
  version === RolesVersion.V1 ? rolesIfaceV1 : rolesIface;

/** The role every Rethink vault grants its manager, per modifier generation. */
export const defaultRoleFor = (version: RolesVersion) =>
  version === RolesVersion.V1 ? DEFAULT_ROLE_KEY : DEFAULT_ROLE_KEY_V2;

/**
 * A role id as this module passes it around: a decimal string on V1 ("1"),
 * and either a plain label ("defaulManagerRole") or an already-encoded
 * bytes32 on V2 — role ids read back off chain arrive pre-encoded.
 */
const roleArg = (version: RolesVersion, role: string): string | number => {
  if (version === RolesVersion.V1) return Number(role);
  return ethers.isHexString(role, 32) ? role : ethers.encodeBytes32String(role);
};

// Deployed Roles v2.1 revert selectors (verified against the live modifier,
// not derived from any SDK — see rolesV2Permissions.ts for the same rule on
// the encoding side).
const CONDITION_VIOLATION_SELECTOR = "0xd0a9bf58"; // ConditionViolation(uint8,bytes32)
const MODULE_TRANSACTION_FAILED_SELECTOR = "0xd27b44a9"; // ModuleTransactionFailed()
const NO_MEMBERSHIP_SELECTOR = "0xfd8e9f28"; // NoMembership()
// What the modifier answers a wallet it has never been told about: holding a
// role is what enables an address on it, so a wallet that was never assigned
// one is refused before any role is even looked at. (Verified on a fork: a
// wallet whose role was removed gets NoMembership, one that never had a role
// gets this.)
const NOT_AUTHORIZED_SELECTOR = ethers.id("NotAuthorized(address)").slice(0, 10);
const ERROR_STRING_SELECTOR = "0x08c379a0"; // Error(string)
// OpenZeppelin 5 Ownable — what a Roles V2 modifier answers a sender that is
// not its owner (V1 still uses the "Ownable: caller is not the owner" string).
const OWNABLE_UNAUTHORIZED_SELECTOR = ethers
  .id("OwnableUnauthorizedAccount(address)")
  .slice(0, 10);
const PANIC_SELECTOR = "0x4e487b71"; // Panic(uint256)
const PANIC_HINTS: Record<number, string> = {
  0x01: "an assertion failed",
  0x11: "an arithmetic overflow or underflow",
  0x12: "a division by zero",
  0x32: "an array index out of bounds",
};

// Status codes confirmed empirically against the deployed v2.1 checker.
// Do NOT extend this table from an SDK enum — orderings differ.
const CONDITION_STATUS_HINTS: Record<number, string> = {
  1: "Delegate calls are not allowed by this permission.",
  2: "This target address is not allowed for your role.",
  3: "This function is not allowed on this target for your role.",
  4: "Sending value is not allowed by this permission.",
  7: "A parameter does not match the value pinned by the permission.",
};

/**
 * Roles V1 reports the same failures as separate zero-argument custom
 * errors instead of one ConditionViolation carrying a status. Selectors are
 * derived from the signatures at load rather than pasted in: an error name
 * that turns out not to exist simply never matches and falls through to the
 * generic message, where a mistyped hex constant would mislabel a revert.
 */
const V1_ERROR_HINTS: Record<string, string> = Object.fromEntries(
  (
    [
      ["TargetAddressNotAllowed()", "This target address is not allowed for your role."],
      ["FunctionNotAllowed()", "This function is not allowed on this target for your role."],
      ["ParameterNotAllowed()", "A parameter does not match the value pinned by the permission."],
      ["ParameterNotOneOfAllowed()", "A parameter is not one of the values allowed by the permission."],
      ["ParameterLessThanAllowed()", "A parameter is below the minimum allowed by the permission."],
      ["ParameterGreaterThanAllowed()", "A parameter is above the maximum allowed by the permission."],
      ["SendNotAllowed()", "Sending value is not allowed by this permission."],
      ["DelegateCallNotAllowed()", "Delegate calls are not allowed by this permission."],
      ["FunctionSignatureTooShort()", "The calldata is too short to contain a function signature."],
      ["CalldataOutOfBounds()", "The calldata could not be decoded against the permission."],
    ] as [string, string][]
  ).map(([signature, hint]) => [ethers.id(signature).slice(0, 10), hint]),
);

export interface IRoleSimulationResult {
  ok: boolean;
  /** Permission layer passed but the wrapped call itself reverted. */
  innerRevert?: boolean;
  /** Denied because the sender does not hold the role it was tried under. */
  noMembership?: boolean;
  reason?: string;
}

export interface IRoleCall {
  to: string;
  data: string;
  value?: string;
  /**
   * 1 = delegatecall. Only for a target the role is scoped to delegatecall
   * into (today: the CoW order signer on the Scientific Vote Vault). Left
   * out, the call is a plain call, which is what every other permission is.
   */
  operation?: 0 | 1;
}

const encodeExecWithRole = (
  call: IRoleCall,
  role: string,
  version: RolesVersion,
): string =>
  rolesInterface(version).encodeFunctionData("execTransactionWithRole", [
    call.to,
    call.value ?? "0",
    call.data,
    call.operation ?? 0, // Operation.Call unless the caller asked for a delegatecall
    roleArg(version, role),
    true, // shouldRevert: surface inner failures instead of returning false
  ]);

/**
 * Is this JSON-RPC error the chain answering — the call reverted — or the
 * endpoint failing (a rate limit, a spent quota, a method it does not serve)?
 * Only the first is an answer. The second has to fall through to the next
 * RPC: read as a revert it arrives with no payload, the pre-flight reports
 * "the call reverted (no revert data)", and a curator whose transaction is
 * fine is refused over an exhausted API key.
 *
 * Returns the revert payload ("" for a bare revert), or undefined when the
 * error is the endpoint's.
 */
const revertPayload = (error: any): string | undefined => {
  const data =
    typeof error?.data === "string" ? error.data : error?.data?.data;
  if (typeof data === "string") return data;
  if (error?.code === 3 || /revert/i.test(error?.message ?? "")) return "";
  return undefined;
};

/**
 * How long one RPC gets before the next is tried. An endpoint can stop
 * answering heavy calls while still answering light ones (purroofgroup on
 * HyperEVM, eth_estimateGas of a permissions batch, 2026-10-05), and a fetch
 * has no deadline of its own.
 */
const RPC_REQUEST_TIMEOUT_MS = 10_000;

/**
 * One JSON-RPC request over the chain's configured RPCs. Mirrors the fallback
 * pattern in services/onchain/delegates.ts: try each RPC until one answers,
 * and treat an execution revert as the answer.
 */
const rpcRequest = async (
  chainId: ChainId,
  method: string,
  params: unknown[],
): Promise<{ result?: any; revertData?: string }> => {
  const web3Store = useWeb3Store();
  const rpcUrls = web3Store.networkRpcUrls(chainId);
  let lastError: unknown;

  for (const rpcUrl of rpcUrls) {
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(RPC_REQUEST_TIMEOUT_MS),
      });
      const json = await response.json();
      if (!json.error) return { result: json.result };
      const revertData = revertPayload(json.error);
      if (revertData !== undefined) return { revertData };
      lastError = new Error(json.error.message ?? `${method} failed`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`No RPC available for chain ${chainId}`);
};

/**
 * Raw eth_call from a spoofed sender. `gas` caps the call the way a
 * transaction's gas limit would; without it the node runs the call with its
 * own (large) default, which is how an action that can never fit a real
 * transaction still "succeeds" in simulation.
 */
export const ethCallFrom = async (
  chainId: ChainId,
  from: string,
  to: string,
  data: string,
  value?: string,
  gas?: number,
): Promise<{ reverted: boolean; returnData: string }> => {
  // A zero value is simply left out, the way a wallet would send it.
  const callValue =
    value && BigInt(value) > 0n ? ethers.toQuantity(BigInt(value)) : undefined;
  const { result, revertData } = await rpcRequest(chainId, "eth_call", [
    {
      from,
      to,
      data,
      ...(callValue ? { value: callValue } : {}),
      ...(gas ? { gas: ethers.toQuantity(gas) } : {}),
    },
    "latest",
  ]);
  if (revertData !== undefined) return { reverted: true, returnData: revertData };
  return { reverted: false, returnData: result ?? "0x" };
};

const describeRevert = (
  returnData: string,
  version: RolesVersion = RolesVersion.V2,
): IRoleSimulationResult => {
  const selector = returnData?.slice(0, 10) ?? "";

  if (version === RolesVersion.V1 && V1_ERROR_HINTS[selector]) {
    return { ok: false, reason: V1_ERROR_HINTS[selector] };
  }
  if (selector === ERROR_STRING_SELECTOR) {
    try {
      const [message] = ethers.AbiCoder.defaultAbiCoder().decode(
        ["string"],
        "0x" + returnData.slice(10),
      );
      return { ok: false, reason: `The call reverted: ${message}` };
    } catch {
      /* fall through to the generic message */
    }
  }
  if (selector === CONDITION_VIOLATION_SELECTOR) {
    let status = -1;
    try {
      status = Number(
        ethers.AbiCoder.defaultAbiCoder().decode(
          ["uint8", "bytes32"],
          "0x" + returnData.slice(10),
        )[0],
      );
    } catch {
      /* keep the generic message */
    }
    return {
      ok: false,
      reason:
        CONDITION_STATUS_HINTS[status] ??
        `The Roles modifier denied this call (status ${status}).`,
    };
  }
  if (selector === NO_MEMBERSHIP_SELECTOR || selector === NOT_AUTHORIZED_SELECTOR) {
    return {
      ok: false,
      noMembership: true,
      reason:
        "The connected wallet does not hold the role this action needs on this vault.",
    };
  }
  if (selector === OWNABLE_UNAUTHORIZED_SELECTOR) {
    return {
      ok: false,
      reason:
        "The sender does not own the target contract (OwnableUnauthorizedAccount).",
    };
  }
  if (selector === PANIC_SELECTOR) {
    let code = -1;
    try {
      code = Number(
        ethers.AbiCoder.defaultAbiCoder().decode(
          ["uint256"],
          "0x" + returnData.slice(10),
        )[0],
      );
    } catch {
      /* keep the generic message */
    }
    return {
      ok: false,
      reason: `The call hit a Solidity panic: ${PANIC_HINTS[code] ?? `code 0x${code.toString(16)}`}.`,
    };
  }
  if (selector === MODULE_TRANSACTION_FAILED_SELECTOR) {
    // The permission itself PASSED — the wrapped call reverted inside the
    // Safe. For updateSettings/assignRoles this is what a not-yet-activated
    // permission looks like (see the activation card on the Permissions
    // page); the caller decides how to phrase that.
    return {
      ok: false,
      innerRevert: true,
      reason:
        "The permission allows this call, but it reverted on the target contract.",
    };
  }
  return {
    ok: false,
    reason: `The call reverted (${selector || "no revert data"}).`,
  };
};

export const simulateRoleExecution = async (
  chainId: ChainId,
  rolesModAddress: string,
  call: IRoleCall,
  roleKey: string = DEFAULT_ROLE_KEY_V2,
  version: RolesVersion = RolesVersion.V2,
): Promise<IRoleSimulationResult> => {
  const accountStore = useAccountStore();
  const from = accountStore.activeAccountAddress;
  if (!from) return { ok: false, reason: "Connect your wallet first." };

  const { reverted, returnData } = await ethCallFrom(
    chainId,
    from,
    rolesModAddress,
    encodeExecWithRole(call, roleKey, version),
  );
  if (!reverted) return { ok: true };
  return describeRevert(returnData, version);
};

/**
 * Dry-run `call` exactly as it would be sent from `from`, with no modifier in
 * between — the pre-flight for a session connected as the Safe itself (see
 * useCuratorExecution). A revert here is the target's own answer, which is
 * what an inner revert means on the wrapped path, so it is reported the same
 * way: callers keep phrasing it as the target refusing, not as a permission
 * denial, because on this path there is no permission to deny.
 */
export const simulateDirectCall = async (
  chainId: ChainId,
  from: string,
  call: IRoleCall,
  gas?: number,
): Promise<IRoleSimulationResult> => {
  const { reverted, returnData } = await ethCallFrom(
    chainId,
    from,
    call.to,
    call.data,
    call.value,
    gas,
  );
  if (!reverted) return { ok: true };
  return { ok: false, innerRevert: true, reason: describeRevert(returnData).reason };
};

/**
 * The gas limit of an ordinary block. HyperEVM interleaves 30M "big" blocks,
 * about one in forty, with its 3M standard ones, and only a sender who has
 * opted in is ever routed to a big one — so the smaller of the last two
 * blocks is the limit that applies. Two big blocks are never adjacent.
 */
export const standardBlockGasLimit = async (
  chainId: ChainId,
): Promise<number | undefined> => {
  try {
    const latest = (
      await rpcRequest(chainId, "eth_getBlockByNumber", ["latest", false])
    ).result;
    if (!latest?.gasLimit) return undefined;
    const limits = [Number(BigInt(latest.gasLimit))];
    const previous = (
      await rpcRequest(chainId, "eth_getBlockByNumber", [
        ethers.toQuantity(BigInt(latest.number) - 1n),
        false,
      ])
    ).result;
    if (previous?.gasLimit) limits.push(Number(BigInt(previous.gasLimit)));
    return Math.min(...limits);
  } catch (error) {
    console.warn("Could not read the block gas limit", error);
    return undefined;
  }
};

/**
 * The estimate failed. Find out whether that is because the call needs more
 * gas than the chain lets one transaction carry, and say so if it is.
 *
 * On a chain with a per-transaction cap the estimator searches no higher
 * than the cap, so a call that needs more comes back as a plain revert —
 * indistinguishable, by itself, from a call that fails for a real reason.
 * Two dry runs tell them apart: it passes with no limit and fails at the cap.
 * Anything else (it fails regardless, or it fits) is not a cap problem and is
 * left for the caller to treat as before.
 */
const throwIfOverTxGasCap = async (
  chainId: ChainId,
  transaction: { from: string; to: string; data: string },
) => {
  const cap = TX_GAS_CAPS[chainId];
  if (!cap) return;

  const succeedsAt = async (gas?: number) => {
    const { revertData } = await rpcRequest(chainId, "eth_call", [
      { ...transaction, ...(gas ? { gas: ethers.toQuantity(gas) } : {}) },
      "latest",
    ]);
    return revertData === undefined;
  };

  if (!(await succeedsAt())) return;
  if (await succeedsAt(cap)) return;

  throw new TransactionGasCapError(
    cap,
    await bracketRequiredGas(cap, succeedsAt),
    networksMap[chainId]?.chainName ?? "this network",
  );
};

/**
 * What the wrapped call needs, asked of the app's own RPCs rather than left
 * to the wallet (see gasLimit.ts for why). Undefined when it cannot be
 * estimated — an inner revert the pre-flight let through on purpose, or no
 * RPC answering — and the wallet is then left to choose, as it always was.
 *
 * Throws TransactionGasCapError when the call cannot fit in one transaction
 * on this chain: that is not something to hand to a wallet at all.
 */
export const estimateRoleExecutionGas = async (
  chainId: ChainId,
  rolesModAddress: string,
  call: IRoleCall,
  roleKey: string = DEFAULT_ROLE_KEY_V2,
  version: RolesVersion = RolesVersion.V2,
): Promise<IGasPlan | undefined> => {
  const from = useAccountStore().activeAccountAddress;
  if (!from) return undefined;
  try {
    const transaction = {
      from,
      to: rolesModAddress,
      data: encodeExecWithRole(call, roleKey, version),
    };
    const { result, revertData } = await rpcRequest(chainId, "eth_estimateGas", [
      { ...transaction, value: "0x0" },
    ]);
    if (revertData !== undefined || !result) {
      await throwIfOverTxGasCap(chainId, transaction);
      return undefined;
    }
    return planGasLimit(
      Number(BigInt(result)),
      await standardBlockGasLimit(chainId),
      TX_GAS_CAPS[chainId],
    );
  } catch (error) {
    if (error instanceof TransactionGasCapError) throw error;
    console.warn("Could not estimate gas for the role execution", error);
    return undefined;
  }
};

/**
 * eth_estimateGas for `call` sent by `from`, with no modifier in between —
 * what a governance proposal's action costs when the governor executes it.
 * Undefined when the call reverts or no RPC answers; the caller decides how
 * to phrase either.
 */
export const estimateGasFrom = async (
  chainId: ChainId,
  from: string,
  call: IRoleCall,
): Promise<number | undefined> => {
  try {
    const value =
      call.value && BigInt(call.value) > 0n
        ? ethers.toQuantity(BigInt(call.value))
        : "0x0";
    const { result, revertData } = await rpcRequest(chainId, "eth_estimateGas", [
      { from, to: call.to, data: call.data, value },
    ]);
    if (revertData !== undefined || !result) return undefined;
    return Number(BigInt(result));
  } catch (error) {
    console.warn("Could not estimate gas for the call", error);
    return undefined;
  }
};

/**
 * The gas limit for `from` sending `call` straight to a contract, worked out
 * from the app's RPCs with the same headroom and block ceiling as a role
 * execution (see gasLimit.ts). Undefined when it cannot be estimated, and the
 * wallet then chooses, as it always did.
 */
export const planCallGas = async (
  chainId: ChainId,
  from: string,
  call: IRoleCall,
): Promise<IGasPlan | undefined> => {
  const required = await estimateGasFrom(chainId, from, call);
  if (required === undefined) return undefined;
  return planGasLimit(required, await standardBlockGasLimit(chainId), TX_GAS_CAPS[chainId]);
};

const OWNER_SELECTOR = rolesIface.getFunction("owner")!.selector;
const AVATAR_SELECTOR = rolesIface.getFunction("avatar")!.selector;
const SAFE_GET_OWNERS = SAFE_IFACE.getFunction("getOwners")!.selector;
const SAFE_GET_THRESHOLD = SAFE_IFACE.getFunction("getThreshold")!.selector;
const FUND_GET_SETTINGS = fundIface.getFunction("getFundSettings")!.selector;

/**
 * Can `governor` drive `safe` from a proposal action — is it an owner, with
 * threshold 1? Null when the Safe could not be read.
 */
export const fetchSafeControl = async (
  chainId: ChainId,
  safe: string,
  governor: string,
): Promise<boolean | null> => {
  try {
    const owners = await ethCallFrom(chainId, ethers.ZeroAddress, safe, SAFE_GET_OWNERS);
    const threshold = await ethCallFrom(chainId, ethers.ZeroAddress, safe, SAFE_GET_THRESHOLD);
    if (owners.reverted || threshold.reverted) return null;
    const ownerList = SAFE_IFACE.decodeFunctionResult("getOwners", owners.returnData)[0] as string[];
    const t = SAFE_IFACE.decodeFunctionResult("getThreshold", threshold.returnData)[0] as bigint;
    return decodeSafeControl([...ownerList], t, governor);
  } catch (error) {
    console.warn("Could not read the Safe's owners", error);
    return null;
  }
};

/**
 * The governor the VAULT checks on updateNav & co. (`settings.governor`),
 * which is the Safe after a V2 activation, and the Safe itself. Read live.
 */
export const fetchSettingsGovernorAndSafe = async (
  chainId: ChainId,
  fundAddress: string,
): Promise<{ governor: string; safe: string } | null> => {
  try {
    const { reverted, returnData } = await ethCallFrom(
      chainId,
      ethers.ZeroAddress,
      fundAddress,
      FUND_GET_SETTINGS,
    );
    if (reverted) return null;
    const settings = fundIface.decodeFunctionResult("getFundSettings", returnData)[0];
    return { governor: String(settings.governor), safe: String(settings.safe) };
  } catch (error) {
    console.warn("Could not read the fund settings", error);
    return null;
  }
};
const DEFAULT_ROLES_SELECTOR = rolesIface.getFunction("defaultRoles")!.selector;

/**
 * avatar() of a Safe module: the Safe a Roles modifier (either generation)
 * executes for, or null when the module has no such getter — the vault
 * contract itself is enabled as a module on every Rethink Safe and reverts
 * here. A revert is an answer, not a retry: this goes through the same
 * revert-aware RPC call the simulations use, never callWithRetry.
 */
export const fetchModuleAvatar = async (
  chainId: ChainId,
  module: string,
): Promise<string | null> => {
  const { reverted, returnData } = await ethCallFrom(
    chainId,
    ethers.ZeroAddress,
    module,
    AVATAR_SELECTOR,
  );
  if (reverted || (returnData?.length ?? 0) < 66) return null;
  return ethers.getAddress("0x" + returnData.slice(-40));
};

/**
 * The role the modifier itself files `member` under — defaultRoles(address),
 * set by setDefaultRole alongside the membership on every Rethink vault.
 * One eth_call, so it works where the AssignRoles log replay does not (Base's
 * public RPCs refuse unbounded eth_getLogs). Returns the id in the same
 * encoding fetchMemberRoles uses (decimal string on V1, bytes32 on V2), or
 * null when unset or unreadable.
 */
export const fetchDefaultRole = async (
  chainId: ChainId,
  rolesModAddress: string,
  member: string,
  version: RolesVersion,
): Promise<string | null> => {
  try {
    const { reverted, returnData } = await ethCallFrom(
      chainId,
      ethers.ZeroAddress,
      rolesModAddress,
      DEFAULT_ROLES_SELECTOR +
        ethers.zeroPadValue(ethers.getAddress(member), 32).slice(2),
    );
    if (reverted || (returnData?.length ?? 0) < 66) return null;
    const word = returnData.slice(0, 66);
    if (BigInt(word) === 0n) return null;
    return version === RolesVersion.V1 ? String(BigInt(word)) : word;
  } catch (error) {
    console.warn("Could not read the member's default role", error);
    return null;
  }
};

/**
 * Who administers the modifier — the governor until the one-time V2
 * activation hands it to the Safe. Null when it cannot be read (no code at
 * the address, every RPC refusing). Both generations expose owner().
 */
export const fetchRolesModifierOwner = async (
  chainId: ChainId,
  rolesModAddress: string,
): Promise<string | null> => {
  try {
    const { reverted, returnData } = await ethCallFrom(
      chainId,
      ethers.ZeroAddress,
      rolesModAddress,
      OWNER_SELECTOR,
    );
    if (reverted || (returnData?.length ?? 0) < 66) return null;
    return ethers.getAddress("0x" + returnData.slice(-40));
  } catch (error) {
    console.warn("Could not read the Roles modifier owner", error);
    return null;
  }
};

/**
 * An allowance as a Roles V2 modifier stores it (`allowances(key)`), before
 * the refill its next use would add (see accrueAllowance). Throws when no
 * RPC answers or the modifier rejects the call.
 */
export const fetchRolesAllowance = async (
  chainId: ChainId,
  rolesModAddress: string,
  allowanceKey: string,
): Promise<IRolesAllowance> => {
  const { reverted, returnData } = await ethCallFrom(
    chainId,
    ethers.ZeroAddress,
    rolesModAddress,
    rolesIface.encodeFunctionData("allowances", [allowanceKey]),
  );
  if (reverted) throw new Error(`allowances(${allowanceKey}) reverted`);
  const [refill, maxRefill, period, balance, timestamp] = rolesIface.decodeFunctionResult(
    "allowances",
    returnData,
  );
  return {
    refill: BigInt(refill),
    maxRefill: BigInt(maxRefill),
    period: BigInt(period),
    balance: BigInt(balance),
    timestamp: BigInt(timestamp),
  };
};

/**
 * Send the wrapped call with the connected wallet. Callers are expected to
 * have simulated first; this returns the CustomContract PromiEvent so pages
 * keep their usual .on("transactionHash"/"receipt"/"error") flow. `gas` is
 * the explicit limit from estimateRoleExecutionGas; without it the wallet
 * picks its own.
 */
export const sendRoleExecution = (
  chainId: ChainId,
  rolesModAddress: string,
  call: IRoleCall,
  roleKey: string = DEFAULT_ROLE_KEY_V2,
  version: RolesVersion = RolesVersion.V2,
  gas?: number,
) => {
  const web3Store = useWeb3Store();
  const abi =
    version === RolesVersion.V1
      ? (RolesFullV1 as any).abi
      : (RolesFullV2 as any).abi;
  const rolesContract = web3Store.getCustomContract(chainId, abi, rolesModAddress);
  return rolesContract.send(
    "execTransactionWithRole",
    gas ? { gas: String(gas) } : {},
    call.to,
    call.value ?? "0",
    call.data,
    call.operation ?? 0,
    roleArg(version, roleKey),
    true,
  );
};

/**
 * Which modifier generation is deployed behind `rolesModAddress`, probed on
 * chain instead of inferred from the vault's factory version — the factory
 * flag arrives asynchronously and only describes how the vault was created,
 * while this is a property of the contract we are about to encode a call
 * for. `multisend()` is a V1-only public getter: on a V2 modifier (which
 * has no fallback function) the call reverts.
 */
const rolesVersionCache = new Map<string, RolesVersion>();
const MULTISEND_SELECTOR = rolesIfaceV1.getFunction("multisend")!.selector;

export const detectRolesVersion = async (
  chainId: ChainId,
  rolesModAddress: string,
  fallback: RolesVersion = RolesVersion.V2,
): Promise<RolesVersion> => {
  const cacheKey = `${chainId}:${rolesModAddress.toLowerCase()}`;
  const cached = rolesVersionCache.get(cacheKey);
  if (cached) return cached;

  try {
    const { reverted, returnData } = await ethCallFrom(
      chainId,
      ethers.ZeroAddress,
      rolesModAddress,
      MULTISEND_SELECTOR,
    );
    const version =
      !reverted && (returnData?.length ?? 0) >= 66
        ? RolesVersion.V1
        : RolesVersion.V2;
    rolesVersionCache.set(cacheKey, version);
    return version;
  } catch (error) {
    // Every RPC refused — don't cache a guess, just answer this once.
    console.warn("Roles version probe failed, falling back", error);
    return fallback;
  }
};

/**
 * The live values updateSettings must echo. Read fresh from the fund right
 * before building calldata — never from cached frontend state — because the
 * Roles permission pins these values EXACTLY: an echo built from a stale
 * cache doesn't fail loudly, it fails as an opaque permission denial.
 */
/**
 * Just the metadata JSON, in one call rather than the four
 * fetchLiveFundSettingsState makes.
 *
 * For rendering only. Anything building updateSettings calldata still needs the
 * full live state — and re-reads it at submit time regardless, since a struct
 * fetched when a form was opened is exactly the stale echo the pinning above
 * rejects.
 */
export const fetchLiveFundMetadata = async (
  chainId: ChainId,
  fundAddress: string,
): Promise<string> => {
  const web3Store = useWeb3Store();
  const fundContract = web3Store.getCustomContract(
    chainId,
    GovernableFund.abi as any,
    fundAddress,
  );
  return (await web3Store.callWithRetry(chainId, () =>
    fundContract.methods.fundMetadata().call(),
  )) as string;
};

export const fetchLiveFundSettingsState = async (
  chainId: ChainId,
  fundAddress: string,
): Promise<ILiveFundSettingsState> => {
  const web3Store = useWeb3Store();
  const fundContract = web3Store.getCustomContract(
    chainId,
    GovernableFund.abi as any,
    fundAddress,
  );
  const [settings, fundMetadata, feePerformancePeriod, feeManagePeriod] =
    await Promise.all([
      web3Store.callWithRetry(chainId, () =>
        fundContract.methods.getFundSettings().call(),
      ) as Promise<Record<string, any>>,
      web3Store.callWithRetry(chainId, () =>
        fundContract.methods.fundMetadata().call(),
      ) as Promise<string>,
      web3Store.callWithRetry(chainId, () =>
        fundContract.methods.feePerformancePeriod().call(),
      ),
      web3Store.callWithRetry(chainId, () =>
        fundContract.methods.feeManagePeriod().call(),
      ),
    ]);
  if (!settings?.safe || settings.safe === ethers.ZeroAddress) {
    throw new Error(
      "Fund settings are not initialized yet — finalize the vault first.",
    );
  }
  return {
    settings,
    fundMetadata,
    feePerformancePeriod: String(feePerformancePeriod),
    feeManagePeriod: String(feeManagePeriod),
  };
};

// keccak256 topic of AssignRoles — the role array type differs per
// generation, so the two events hash differently. V2's is the constant that
// was verified against the live modifier; V1's is derived from its ABI.
const ASSIGN_ROLES_TOPIC =
  "0x9f8368fa4ddcbd561efd7ad2a2174235bf5b840a73fb18f20db9705c11462498";
const ASSIGN_ROLES_TOPIC_V1 = rolesIfaceV1.getEvent("AssignRoles")!.topicHash;

/** The raw log fields the membership replay needs, however the log was fetched. */
interface IAssignRolesLog {
  topics: readonly string[];
  data: string;
  blockNumber: number;
  logIndex: number;
}

/** Block numbers and log indexes arrive as hex strings from an RPC, as numbers from the explorers. */
const toLogNumber = (value: unknown): number => {
  const text = String(value ?? "");
  if (!text) return 0;
  return text.startsWith("0x") ? parseInt(text, 16) : Number(text);
};

const toAssignRolesLog = (log: any): IAssignRolesLog => ({
  topics: log?.topics ?? [],
  data: log?.data ?? "0x",
  blockNumber: toLogNumber(log?.blockNumber),
  logIndex: toLogNumber(log?.logIndex),
});

/** One RPC's answer to an unbounded, topic-filtered eth_getLogs on the modifier. */
const fetchRpcAssignRolesLogs = async (
  rpcUrl: string,
  rolesModAddress: string,
  topic: string,
): Promise<any[]> => {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [
        {
          address: rolesModAddress,
          topics: [topic],
          fromBlock: "0x0",
          toBlock: "latest",
        },
      ],
    }),
  });
  const json = await response.json();
  if (json.error) throw new Error(json.error.message);
  return json.result ?? [];
};

/**
 * The modifier's full AssignRoles history, oldest first, from the first
 * source with data: the block explorer (unbounded history, topic-filtered),
 * then Blockscout (no key, and the only tier that serves Base, whose RPCs
 * all cap the eth_getLogs range), then each configured RPC. The same tiering
 * as services/onchain/rolesV1.ts, which the permissions page reads with.
 *
 * A tier that answers empty is remembered but not trusted over a later tier
 * with data (an explorer can lag or know nothing of a fresh modifier); when
 * every tier fails the error propagates, so a failed read never turns into
 * "no membership".
 */
const readAssignRolesLogs = async (
  chainId: ChainId,
  rolesModAddress: string,
  version: RolesVersion,
): Promise<IAssignRolesLog[]> => {
  const web3Store = useWeb3Store();
  const topic = (
    version === RolesVersion.V1 ? ASSIGN_ROLES_TOPIC_V1 : ASSIGN_ROLES_TOPIC
  ).toLowerCase();
  const sources: (() => Promise<any[]>)[] = [
    () => fetchExplorerLogs(chainId, rolesModAddress, topic),
    () => fetchBlockscoutRoleLogs(chainId, rolesModAddress),
    ...web3Store
      .networkRpcUrls(chainId)
      .map(
        (rpcUrl: string) => () =>
          fetchRpcAssignRolesLogs(rpcUrl, rolesModAddress, topic),
      ),
    // Last, as the slowest: the whole history read in block windows
    // (HyperEVM, where no explorer answers and every RPC caps the range).
    // Shared with the permissions view's read of the same modifier.
    () =>
      fetchRpcModifierLogs(
        chainId,
        rolesModAddress,
        web3Store.networkRpcUrls(chainId),
      ),
  ];

  let answered = false;
  let lastError: unknown;
  for (const source of sources) {
    try {
      const logs = (await source())
        .map(toAssignRolesLog)
        .filter((log) => String(log.topics[0] ?? "").toLowerCase() === topic);
      answered = true;
      if (logs.length) {
        return logs.sort(
          (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex,
        );
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (answered) return [];
  throw lastError ?? new Error(`No log source available for chain ${chainId}`);
};

// Several readers ask for the same history at once — the Permissions step
// lists the members of two roles side by side — and each read is a full log
// scan. Share the one in flight; nothing is kept once it settles, so a
// refresh still goes back to the chain.
const assignRolesLogsInFlight = new Map<string, Promise<IAssignRolesLog[]>>();

const fetchAssignRolesLogs = (
  chainId: ChainId,
  rolesModAddress: string,
  version: RolesVersion,
): Promise<IAssignRolesLog[]> => {
  const key = `${chainId}:${rolesModAddress.toLowerCase()}:${version}`;
  const pending = assignRolesLogsInFlight.get(key);
  if (pending) return pending;
  const request = readAssignRolesLogs(chainId, rolesModAddress, version).finally(
    () => assignRolesLogsInFlight.delete(key),
  );
  assignRolesLogsInFlight.set(key, request);
  return request;
};

/**
 * Role id as a stable string key. Both generations stringify unambiguously:
 * V1's uint16 comes back as a bigint ("1"), V2's bytes32 as lowercase hex —
 * matching what roleArg() produces for the same role.
 */
const roleIdKey = (roleId: any): string => String(roleId);

/**
 * Current members of a role, reconstructed by replaying the modifier's
 * AssignRoles history — the last assignment per member wins.
 */
export const fetchRoleMembers = async (
  chainId: ChainId,
  rolesModAddress: string,
  roleKey: string = DEFAULT_ROLE_KEY_V2,
  version: RolesVersion = RolesVersion.V2,
): Promise<string[]> => {
  const logs = await fetchAssignRolesLogs(chainId, rolesModAddress, version);
  const wanted = String(roleArg(version, roleKey));

  const members = new Map<string, boolean>();
  for (const log of logs) {
    const parsed = rolesInterface(version).parseLog({
      topics: log.topics,
      data: log.data,
    });
    if (!parsed) continue;
    const [module, roleKeys, memberOf] = parsed.args;
    for (let i = 0; i < roleKeys.length; i++) {
      if (roleIdKey(roleKeys[i]) !== wanted) continue;
      members.set(ethers.getAddress(module), Boolean(memberOf[i]));
    }
  }
  return [...members.entries()]
    .filter(([, isMember]) => isMember)
    .map(([address]) => address);
};

/**
 * Every role `member` currently holds on this modifier — the inverse view of
 * fetchRoleMembers, and the check that decides whether a connected wallet is
 * a curator at all. Holding ANY role is what makes an address one; which
 * role actually permits a given call is settled by simulating against each.
 *
 * Returned ids are ready to hand back to simulate/sendRoleExecution: bytes32
 * hex on V2, decimal strings on V1.
 */
export const fetchMemberRoles = async (
  chainId: ChainId,
  rolesModAddress: string,
  member: string,
  version: RolesVersion = RolesVersion.V2,
): Promise<string[]> => {
  const logs = await fetchAssignRolesLogs(chainId, rolesModAddress, version);
  const wantedMember = member.toLowerCase();

  // Replay in order; the last assignment per (member, role) pair wins.
  const held = new Map<string, boolean>();
  for (const log of logs) {
    const parsed = rolesInterface(version).parseLog({
      topics: log.topics,
      data: log.data,
    });
    if (!parsed) continue;
    const [module, roleKeys, memberOf] = parsed.args;
    if (String(module).toLowerCase() !== wantedMember) continue;
    for (let i = 0; i < roleKeys.length; i++) {
      held.set(roleIdKey(roleKeys[i]), Boolean(memberOf[i]));
    }
  }
  return [...held.entries()]
    .filter(([, isMember]) => isMember)
    .map(([roleId]) => roleId);
};
