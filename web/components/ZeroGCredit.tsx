import React from "react";
import { RESOURCES } from "@/lib/design-resources";

/**
 * "LLM Gateway by Bankr": the credit for the inference the LLM brain runs on
 * (Bankr LLM Gateway since 2026-12-02, in place of 0G), sitting under the
 * tile's "LLM model: …" line. bankr.png is a square icon with no wordtype, so
 * the name is set beside it.
 *
 * It is a row of its own under the note. The execution-model tile shares a
 * grid row with tiles that carry no credit, so this makes it the tallest and
 * grows the whole row by ~25px (trade) / ~23px (LP) — accepted deliberately
 * over squeezing it into the tile's bottom padding band, which read as
 * cramped. The label is sans, not the tile's mono, so the credit stays 95px
 * wide and fits the narrowest tile (LP, 168px) on one line.
 */
export function ZeroGCredit() {
  return <span className="fl-0g-credit">
    <span className="fl-0g-credit__label">LLM Gateway by</span>
    <img src={RESOURCES.bankrLlm} alt="" />
    <span className="fl-0g-credit__name">Bankr</span>
  </span>;
}
