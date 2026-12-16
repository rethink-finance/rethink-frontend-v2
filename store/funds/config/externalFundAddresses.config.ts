// Vaults listed in Discover that are not registered in Rethink's own fund
// factories, so the factory reads in fetchFundsInfoArraysAction never return
// them. Each one is read straight from the vault (getFundSettings) and listed
// as a V1 vault. Keys are hex chain ids, as in excludedFundAddresses.config.ts.
export const externalFundAddresses: Record<string, string[]> = {
  // Hyper EVM
  "0x3e7": [
    // Smart Bitcoin 01 High (SBTC-01H), added 2026-12-16. It comes from the
    // third-party factory 0x62a6e7a7ba253a95ed0446e96dde0c5104166a99, a copy of
    // Rethink's V1 factory whose beacons have no owner: Rethink cannot upgrade
    // or patch this vault.
    "0x97F375cC8Ab85B0E286340003aa79dcA076fCD80",
  ],
};
