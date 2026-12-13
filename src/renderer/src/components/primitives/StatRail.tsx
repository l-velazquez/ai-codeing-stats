export interface Stat {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}

export function StatRail({ stats }: { stats: readonly Stat[] }) {
  return (
    <section className="stat-rail">
      {stats.map((stat) => (
        <div key={stat.label}>
          <span>{stat.label}</span>
          <strong>{stat.value}</strong>
          <small>{stat.detail}</small>
        </div>
      ))}
    </section>
  );
}
