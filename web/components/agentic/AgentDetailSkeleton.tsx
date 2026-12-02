import { Skeleton } from "@/design-system";

export function AgentDetailSkeleton() {
  return <div role="status" aria-label="Loading agent details" aria-busy="true">
    <div aria-hidden="true" style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 160px), 1fr))", gap: 12 }}>
        {[0, 1, 2, 3, 4].map(i => <div className="fl-metric" key={i}>
          <Skeleton w="45%" h={10} />
          <Skeleton w="70%" h={22} />
        </div>)}
      </div>
      <div style={{ display: "flex", gap: 8 }}><Skeleton w={72} h={30} /><Skeleton w={72} h={30} /></div>
      <div className="fl-metric" style={{ gap: 20 }}>
        {[0, 1, 2].map(i => <div key={i} style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 16 }}>
          <Skeleton w="65%" h={14} /><Skeleton w="60%" h={14} /><Skeleton w="50%" h={14} />
        </div>)}
      </div>
    </div>
  </div>;
}
