/**
 * Fee periods as GovernableFund stores them: in SECONDS, with 0 standing for
 * the contract's default year (`feePeriodDefault = 365 * 86400` in
 * GovernableFundStorage.sol). The management fee accrues its rate over this
 * period (`calculateAccruedManagementFees` divides by it); the performance fee
 * period is how often that fee is taken.
 *
 * The app used to read these as days, which held only while every vault
 * stored 0. Vaults deployed by other tooling store real seconds, and one year
 * (31536000) then read as "31536000 days".
 */
export const SECONDS_PER_DAY = 86_400;
export const DEFAULT_FEE_PERIOD_DAYS = 365;
export const DEFAULT_FEE_PERIOD_SECONDS = DEFAULT_FEE_PERIOD_DAYS * SECONDS_PER_DAY;

/** The on-chain value in seconds; 0, empty or unreadable means the default year. */
export const feePeriodSeconds = (raw: unknown): number => {
  let value: number;
  try {
    value = Number(raw ?? 0);
  } catch {
    return DEFAULT_FEE_PERIOD_SECONDS;
  }
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_FEE_PERIOD_SECONDS;
};

/** True when the period is the year the contract falls back to (0 or 365 days). */
export const isDefaultFeePeriod = (raw: unknown): boolean =>
  feePeriodSeconds(raw) === DEFAULT_FEE_PERIOD_SECONDS;

/** The period in days, as plain text for a days input ("365", "182.5", "7"). */
export const feePeriodDaysText = (raw: unknown): string =>
  String(Number((feePeriodSeconds(raw) / SECONDS_PER_DAY).toFixed(4)));

/**
 * A days figure typed into a form, as the seconds the contract expects.
 * 365 days is sent as 0, the contract's own default, as the form always has.
 */
export const feePeriodDaysToSeconds = (days: unknown): number => {
  const value = Number(days);
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value === DEFAULT_FEE_PERIOD_DAYS) return 0;
  return Math.round(value * SECONDS_PER_DAY);
};

const UNITS: [label: string, seconds: number][] = [
  ["day", SECONDS_PER_DAY],
  ["hour", 3_600],
  ["minute", 60],
  ["second", 1],
];

/** A period as one readable figure: "365 days", "182.5 days", "1 day", "6.1 minutes". */
export const formatFeePeriod = (raw: unknown): string => {
  const seconds = feePeriodSeconds(raw);
  const [label, size] = UNITS.find(([, unitSeconds]) => seconds >= unitSeconds) ?? UNITS[UNITS.length - 1];
  const value = Number((seconds / size).toFixed(1));
  return `${value} ${value === 1 ? label : `${label}s`}`;
};
