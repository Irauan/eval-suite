// Pricing of token usage. The package ships no prices: they change, and a
// wrong built-in price would silently skew every cost reference. Pass the
// table of the models you run, in dollars per million tokens.

import type { ModelTokens } from "./adapter.js";

export type ModelPrice = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreation: number;
};

export type PriceTable = Readonly<Record<string, ModelPrice>>;

// The dollars of `calls`, and the models the table does not price.
export function priceOf(calls: readonly ModelTokens[], table: PriceTable | undefined): { dollars: number; unpriced: string[] } {
  let dollars = 0;
  const unpriced = new Set<string>();
  for (const { model, tokens } of calls) {
    const price = table?.[model];
    if (price === undefined) {
      unpriced.add(model);
      continue;
    }
    dollars +=
      (tokens.input * price.input + tokens.output * price.output + tokens.cacheRead * price.cacheRead + tokens.cacheCreation * price.cacheCreation) /
      1_000_000;
  }
  return { dollars, unpriced: [...unpriced].sort() };
}
