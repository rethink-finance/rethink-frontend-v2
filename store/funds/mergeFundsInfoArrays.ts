/** `[addresses[], fundData[]]`, the shape the factory reads return. */
export type FundsInfoArrays = [string[], any[]];

/**
 * Appends `extra` to `base`, skipping any vault `base` already has. Addresses
 * are compared lowercased: factories return checksummed addresses, while the
 * config may hold any case.
 */
export function mergeFundsInfoArrays(
  base: FundsInfoArrays,
  extra: FundsInfoArrays,
): FundsInfoArrays {
  const addresses = [...base[0]];
  const data = [...base[1]];
  const seen = new Set(addresses.map((address) => address.toLowerCase()));

  extra[0].forEach((address, i) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    addresses.push(address);
    data.push(extra[1][i]);
  });

  return [addresses, data];
}
