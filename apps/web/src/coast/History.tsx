import { ChevronRight, ExternalLink } from "lucide-react";
import type { ApiSpot } from "@surf/contracts";
import { area, number, short } from "./model";
import { catalogPoint } from "./point";
import archive from "./climate.json";
import "./history.css";

const names = Array.from({ length: 12 }, (_, i) =>
  new Date(2000, i, 15).toLocaleDateString("en-US", { month: "long" }),
);
const feet = (m: number) => m / 0.3048;
const ft = (m: number) => feet(m).toFixed(1);
const points = new Map(Object.entries(archive.points));

function survey(spot: ApiSpot) {
  const ref = catalogPoint(spot);
  const point = ref && points.get(ref.id);
  if (
    ref &&
    point &&
    ref.lat === point.lat &&
    ref.lon === point.lon &&
    ref.waterDepthM === point.waterDepthM
  )
    return { ...point, id: ref.id, proxy: ref.relationship === "outside_cove_approach_proxy" };
}

function Bearing({ counts }: { counts: number[] }) {
  const peak = Math.max(...counts);
  const mode = archive.sectors[counts.indexOf(peak)];
  return (
    <div className="peakrose">
      <svg
        viewBox="-56 -56 112 112"
        aria-label={"Most frequent peak direction from " + mode}
        role="img"
      >
        {[20, 40].map((r) => (
          <circle key={r} r={r} fill="none" stroke="#cbd8e7" />
        ))}
        <path d="M0 -40V40M-40 0H40" stroke="#cbd8e7" />
        {counts.map(
          (n, i) =>
            n > 0 && (
              <path
                key={i}
                d="M0 0L-7 -39Q0 -41 7 -39Z"
                transform={`rotate(${i * 22.5}) scale(${Math.sqrt(n / peak)})`}
                fill="#1065e1"
              />
            ),
        )}
        <circle r="3" fill="#183653" />
        <g fontSize="10" fontWeight="700" textAnchor="middle" fill="#415d73">
          <text y="-44">N</text>
          <text y="53">S</text>
          <text x="-49" y="3">
            W
          </text>
          <text x="49" y="3">
            E
          </text>
        </g>
      </svg>
      <div>
        Most often from <b>{mode}</b>
      </div>
    </div>
  );
}

export function History({
  spot,
  catalog,
  month,
  choose,
  select,
}: {
  spot: ApiSpot;
  catalog: ApiSpot[];
  month: number;
  choose: (m: number) => void;
  select: (id: string) => void;
}) {
  const active = survey(spot);
  if (!active) return <p>No CDIP history is assigned to {spot.name}.</p>;
  const group = new Map<string, { spots: ApiSpot[]; point: typeof active }>();
  for (const s of [...catalog].sort((a, b) => b.lat - a.lat)) {
    if (area(s) !== area(spot)) continue;
    const point = survey(s);
    if (!point) continue;
    const row = group.get(point.id) ?? { point, spots: [] };
    row.spots.push(s);
    group.set(point.id, row);
  }
  const region = Array.from(group.values());
  const shared = group.get(active.id)?.spots.filter((s) => s.id !== spot.id);
  const top = 2 * Math.ceil(Math.max(...active.months.map((m) => feet(m.hsP90M))) / 2);
  const scale = (m: number) => (feet(m) / top) * 100 + "%";
  const largest = Math.max(...region.map((r) => r.point.months[month]!.hsMedianM));
  const m = active.months[month]!;
  const name = names[month]!;
  return (
    <section className="seasons">
      <div className="eyebrow">7am Pacific · 2000–2024</div>
      <h2>{spot.name}</h2>
      <p>
        CDIP reconstructed these waves from buoy data at {active.id}, at a model depth of{" "}
        {number(active.waterDepthM, 1)} m. {active.proxy && "This point is outside the cove. "}
        Heights describe the sea at that point. Breaking faces can differ.
      </p>
      <div className="seasonstats" aria-live="polite" aria-atomic="true">
        <div>
          <span>{name} median</span>
          <b>
            {ft(m.hsMedianM)} <small>ft</small>
          </b>
        </div>
        <div>
          <span>Middle 80%</span>
          <b>
            {ft(m.hsP10M)}–{ft(m.hsP90M)} <small>ft</small>
          </b>
        </div>
      </div>
      <div className="seasongraph" role="group" aria-label="Monthly significant wave height">
        {[0, top / 2, top].map((h) => (
          <span key={h} style={{ bottom: (h / top) * 100 + "%" }}>
            <b>{h}</b>
          </span>
        ))}
        {active.months.map((row, i) => (
          <button
            key={i}
            onClick={() => choose(i)}
            aria-label={`${names[i]} median ${ft(row.hsMedianM)} ft`}
            aria-pressed={i === month}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              e.preventDefault();
              const target = (i + (e.key === "ArrowLeft" ? 11 : 1)) % 12;
              choose(target);
              e.currentTarget.parentElement?.querySelectorAll("button")[target]?.focus();
            }}
          >
            <i style={{ bottom: scale(row.hsP10M), height: scale(row.hsP90M - row.hsP10M) }} />
            <b style={{ bottom: scale(row.hsMedianM) }} />
            <span>{names[i]![0]}</span>
          </button>
        ))}
      </div>
      <div className="seasoncaption">
        Significant height in feet · {m.n} mornings
        {m.n < m.expected && " · " + (m.expected - m.n) + " missing"}
      </div>
      <div className="periodstats">
        <Bearing counts={m.directionFromCounts} />
        <div>
          <span>Median peak period</span>
          <b>{m.tpMedianS.toFixed(1)} s</b>
          <span>12 seconds or longer</span>
          <b>
            {Math.round((100 * m.tpAtLeast12Count) / m.n)}% <small>of mornings</small>
          </b>
        </div>
      </div>
      <h3>
        {area(spot) === "San Francisco" ? "One beach, three points" : area(spot) + " · " + name}
      </h3>
      <p>
        {name} medians at nearby model points. Choose a break to switch.{" "}
        {shared?.length
          ? "This point is shared with " + shared.map((s) => short(s.name)).join(", ") + "."
          : ""}
      </p>
      <div className="seasonrows">
        {region.map(({ point, spots }) => {
          const selected = point.id === active.id;
          const x = point.months[month]!.hsMedianM;
          if (spots.length > 1)
            return (
              <section
                key={point.id}
                className="seasonshared"
                aria-label={point.id + " shared model point"}
              >
                <div data-selected={selected}>
                  <span>
                    <b>
                      {point.id} · {number(point.waterDepthM, 1)} m model depth
                    </b>
                    <i style={{ width: (x / largest) * 100 + "%" }} />
                  </span>
                  <strong>{ft(x)} ft</strong>
                </div>
                <div>
                  {spots.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => select(s.id)}
                      disabled={s.id === spot.id}
                      aria-pressed={s.id === spot.id}
                    >
                      {short(s.name)}
                      <ChevronRight aria-hidden size={15} />
                    </button>
                  ))}
                </div>
              </section>
            );
          return (
            <button
              key={point.id}
              aria-pressed={selected}
              onClick={() => select(spots[0]!.id)}
              disabled={selected}
            >
              <span>
                <b>{spots.map((s) => short(s.name)).join(" / ")}</b>
                <small>
                  {point.id} · {number(point.waterDepthM, 1)} m model depth
                </small>
                <i style={{ width: (x / largest) * 100 + "%" }} />
              </span>
              <strong>{ft(x)} ft</strong>
              <ChevronRight aria-hidden size={16} />
            </button>
          );
        })}
      </div>
      <p>
        Each month includes one 7am sample per day that passed CDIP quality checks. The bar spans
        the 10th to 90th percentiles. The dot is the median. Direction shows where the wave peak
        came from.
      </p>
      <a href={active.sourceUrl} target="_blank" rel="noreferrer">
        CDIP · {active.id} · {active.sourceIssuedAt.slice(0, 10)} <ExternalLink size={15} />
      </a>
      <a
        href="https://cdip.ucsd.edu/documents/index/product_docs/mops/mop_intro.html"
        target="_blank"
        rel="noreferrer"
      >
        How CDIP models nearshore waves <ExternalLink size={15} />
      </a>
    </section>
  );
}
