const assets = { Aero: "aero.png", AAVE: "aave.svg", B20: "b20.png", Bankr: "bankr.png" };

export function AgentProtocolMarks({ categoryId, includeWallet = false }: { categoryId: string; includeWallet?: boolean }) {
  const marks: (keyof typeof assets)[] = [];
  if (categoryId !== "health") marks.push("Aero");
  if (categoryId === "health") marks.push("AAVE");
  marks.push("B20");
  if (includeWallet) marks.push("Bankr");
  return <>{marks.map(name => <span key={name} className="fl-card__spec-item" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
    <img src={`/design/protocols/${assets[name]}`} alt="" className="fl-card__spec-logo" />{name}
  </span>)}</>;
}
