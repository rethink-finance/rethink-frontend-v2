import { useGovernanceProposalsStore } from "../governance_proposals.store";
import {
  fetchProposalsFromChain,
  fetchRoleModAddressOrEmpty,
} from "./fetchGovernanceProposals.action";

import { fetchBackendProposals } from "~/services/backend/governance";
import { fetchSubgraphGovernorProposal } from "~/services/subgraph";
import { useFundStore } from "~/store/fund/fund.store";
import { ClockMode } from "~/types/enums/clock_mode";
import { _mapSubgraphProposalToProposal } from "~/types/helpers/mappers";
import { useWeb3Store } from "~/store/web3/web3.store";
import { useBlockTimeStore } from "~/store/web3/blockTime.store";

export const fetchGovernanceProposalAction = async (
  proposalId: string,
): Promise<any> => {
  const governanceProposalStore = useGovernanceProposalsStore();
  const web3Store = useWeb3Store();
  const fundStore = useFundStore();
  const blockTimeStore = useBlockTimeStore();

  const fund = unref(fundStore.fund);
  if (!fund) {
    return;
  }
  if (!fund?.governorAddress)
    throw new Error("Governor address not found");
  if (!proposalId) throw new Error("Proposal ID not found");

  // Tier 1: the backend snapshot embeds the quorum inputs, so the three RPC
  // reads below are skipped entirely. Soft-fails to null, never throws.
  const backendSnapshot = await fetchBackendProposals(fund.chainId, fund.address);
  const backendProposal = backendSnapshot?.proposals?.find(
    (p: any) => String(p.proposalId) === String(proposalId),
  );
  if (backendSnapshot && backendProposal) {
    const blockTimeContext = await blockTimeStore.initializeBlockTimeContext(fund.chainId);
    const roleModAddress = await fetchRoleModAddressOrEmpty(fund.address);
    const mappedProposal = await _mapSubgraphProposalToProposal(
      backendProposal,
      BigInt(backendProposal.totalSupply || "0") as unknown as number,
      blockTimeContext,
      fund?.governanceToken.decimals ?? 0,
      BigInt(backendProposal.quorumNumerator || "0"),
      BigInt(backendSnapshot.quorumDenominator || "1"),
      blockTimeStore.getTimestampForBlock,
      fund?.clockMode?.mode as ClockMode,
      roleModAddress ?? "",
      fund?.safeAddress ?? "",
      fund?.address ?? "",
    );
    governanceProposalStore.storeProposal(fund.chainId, fund.address, mappedProposal);
    return mappedProposal;
  }

  const proposal = await fetchSubgraphGovernorProposal(
    fund?.chainId,
    {
      governorAddress: fund?.governorAddress,
      proposalId,
    }).catch(() => undefined);
  console.log("indexer raw fetched proposal", proposal);
  const blockTimeContext = await blockTimeStore.initializeBlockTimeContext(fund.chainId);
  const roleModAddress = await fetchRoleModAddressOrEmpty(fund.address);

  // The subgraph is down or does not index this vault: read the governor itself.
  if (!proposal) {
    const onChainProposal = (
      await fetchProposalsFromChain(fund, blockTimeContext, roleModAddress)
    ).find((p) => String(p.proposalId) === String(proposalId));
    if (!onChainProposal) throw new Error(`Proposal ${proposalId} not found`);
    governanceProposalStore.storeProposal(fund.chainId, fund.address, onChainProposal);
    return onChainProposal;
  }

  const timepoint =
    fund?.clockMode?.mode === ClockMode.BlockNumber
      ? proposal.proposalCreated?.[0]?.transaction?.blockNumber
      : proposal.proposalCreated?.[0]?.timestamp;

  const blockNumber = fund?.clockMode?.mode === ClockMode.BlockNumber ? await web3Store.callWithRetry(
    fund?.chainId,
    () =>
      fundStore.fundGovernorContract.methods
        .proposalSnapshot(proposal.proposalId)
        .call(),
  ) :  proposal.proposalCreated?.[0]?.transaction?.blockNumber;

  const [quorumNumerator, quorumDenominator, totalSupply] = await Promise.all([
    web3Store.callWithRetry(
      fund?.chainId,
      () =>
        fundStore.fundGovernorContract.methods.quorumNumerator(timepoint).call(),
    ),
    web3Store.callWithRetry(
      fund?.chainId,
      () =>
        // TODO why are we not passing timepoint here?
        fundStore.fundGovernorContract.methods.quorumDenominator().call(),
    ),
    web3Store.callWithRetry(
      fund?.chainId,
      () =>
        fundStore.fundGovernanceTokenContract.methods
          .getPastTotalSupply(blockNumber)
          .call(),
    ),
  ]);

  const mappedProposal = await _mapSubgraphProposalToProposal(
    proposal,
    totalSupply,
    blockTimeContext,
    fund?.governanceToken.decimals ?? 0,
    quorumNumerator,
    quorumDenominator,
    blockTimeStore.getTimestampForBlock,
    fund?.clockMode?.mode as ClockMode,
    roleModAddress ?? "",
    fund?.safeAddress ?? "",
    fund?.address ?? "",
  );

  governanceProposalStore.storeProposal(
    fund?.chainId,
    fund?.address,
    mappedProposal,
  );

  return mappedProposal;
};
