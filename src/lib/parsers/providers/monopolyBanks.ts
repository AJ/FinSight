export const SUPPORTED_MONOPOLY_BANKS = [
  { id: "bmo", name: "Bank of Montreal (BMO)", aliases: ["bank of montreal", "bmo"] },
  { id: "canadian_tire", name: "Canadian Tire Bank", aliases: ["canadian tire"] },
  { id: "capitalone", name: "Capital One Canada", aliases: ["capital one", "capital one canada"] },
  {
    id: "cibc",
    name: "Canadian Imperial Bank of Commerce (CIBC)",
    aliases: ["canadian imperial bank of commerce", "cibc"],
  },
  { id: "rbc", name: "Royal Bank of Canada (RBC)", aliases: ["royal bank of canada", "rbc"] },
  { id: "scotiabank", name: "Scotiabank", aliases: ["scotiabank", "scotia"] },
  { id: "td_canada_trust", name: "TD Canada Trust", aliases: ["td canada trust"] },
] as const;

export type MonopolyBank = (typeof SUPPORTED_MONOPOLY_BANKS)[number];

export function findSupportedMonopolyBank(name: string): MonopolyBank | undefined {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SUPPORTED_MONOPOLY_BANKS.find((bank) =>
    [bank.id, bank.name, ...bank.aliases].some(
      (candidate) =>
        candidate.toLowerCase().replace(/[^a-z0-9]/g, "") === normalized,
    ),
  );
}
