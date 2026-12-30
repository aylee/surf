import { fetchSurf } from "../telemetry";
import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink } from "lucide-react";
import type { ApiSpot } from "@surf/contracts";
import {
  matchedMornings,
  morningDate,
  morningPath,
  readMornings,
  tolerances,
  surfSizeRange,
  type MorningAnchor,
  type MorningSeries,
} from "@surf/forecast-core";
import { cardinalDirection } from "../forecast-view";
import { artFor } from "./field";
import { area, short, stamp } from "./model";
import { catalogPoint } from "./point";
import "./similar.css";

let archive: Promise<MorningSeries> | undefined;
function readArchive() {
  return (archive ??= fetchSurf("archive", morningPath, { signal: AbortSignal.timeout(12000) })
    .then(async (r) => {
      if (!r.ok) throw new Error("Archive unavailable");
      const bytes = await r.arrayBuffer();
      return readMornings(bytes, await crypto.subtle.digest("SHA-256", bytes));
    })
    .catch((e) => {
      archive = undefined;
      throw e;
    }));
}

type Props = {
  anchor: MorningAnchor;
  estimate: number | null;
  at: number;
  spot: ApiSpot;
  catalog: ApiSpot[];
  select: (id: string) => void;
};
const dayLabel = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const asFt = (cm: number) => cm / 30.48;

export function Similar(props: Props) {
  const [series, store] = useState<MorningSeries | null>();
  const [retry, again] = useState(0);
  useEffect(() => {
    let active = true;
    void readArchive()
      .then((value) => {
        if (active) store(() => value);
      })
      .catch(() => {
        if (active) store(null);
      });
    return () => {
      active = false;
    };
  }, [retry]);
  if (series === undefined) return <p role="status">Checking the 7am archive…</p>;
  if (series === null)
    return (
      <button
        className="textlink"
        onClick={() => {
          store(undefined);
          again(retry + 1);
        }}
      >
        Wave history unavailable · Retry
      </button>
    );
  return (
    <Comparison
      {...props}
      series={series}
      key={props.spot.id + "-" + props.at + "-" + props.anchor.sourceUpdatedAt}
    />
  );
}

function Comparison({
  spot,
  at,
  anchor,
  estimate,
  catalog,
  series,
  select,
}: Props & { series: MorningSeries }) {
  const { days, years, points } = useMemo(() => matchedMornings(series, anchor), [series, anchor]);
  const [picked, pick] = useState<number | null>(null);
  const [all, expand] = useState(false);
  const date = picked === null ? null : (days[picked] ?? null);
  const peerRows = points
    .flatMap((p) => {
      const aliases = catalog.filter((s) => catalogPoint(s)?.id === p.id);
      const first = aliases[0];
      return first
        ? [{ ...p, first, aliases, read: series(p.id), local: area(first) === area(spot) }]
        : [];
    })
    .sort((a, b) => b.first.lat - a.first.lat);
  const nearby = peerRows.filter((r) => r.local);
  const active = peerRows.find((r) => r.id === anchor.id);
  const other = nearby
    .filter((r) => r.id !== anchor.id && r.stats)
    .sort((a, b) => Math.abs(b.first.lat - spot.lat) - Math.abs(a.first.lat - spot.lat))[0];
  const rows = all ? peerRows : nearby;
  const max = Math.max(
    1,
    ...rows.map((r) => (date === null ? (r.stats?.p90Ft ?? 0) : (r.stats?.maxFt ?? 0))),
  );
  const higher = other?.stats && other.stats.higher >= other.stats.lower;
  const count = other?.stats ? Math.max(other.stats.higher, other.stats.lower) : 0;
  const peer = other?.aliases.map((s) => short(s.name)).join(" / ");
  const percent = (ft: number) => (100 * ft) / max + "%";
  const stampDay = date === null ? "" : dayLabel.format(new Date(morningDate(date)));
  const h = asFt(anchor.cm).toFixed(1);
  const scale = catalogPoint(spot)?.nearshoreHeightScale;
  const range = tolerances.heightPercent / 100;
  const day = date === null ? null : active?.read(date);
  return (
    <div className="matches">
      <div className="matchhero">
        <img src={artFor(spot)} alt="" />
        <span>
          {anchor.proxy && "Outside "}
          {spot.name} · {stamp(new Date(at).toISOString())}
        </span>
        <h2>
          {h} ft <small>at</small> {(anchor.tenths / 10).toFixed(1)} s <small>from</small>{" "}
          {cardinalDirection(anchor.from)}
        </h2>
        <span>
          CDIP {anchor.id}
          {anchor.proxy ? " · Unscaled" : ""} · {anchor.depthM} m depth
        </span>
      </div>
      {anchor.proxy && (
        <p>
          <b>
            {surfSizeRange(estimate)} {scale === 1 ? "on the approach to" : "at"} {spot.name}.
          </b>{" "}
          {scale != null && scale !== 1 && "Surf applies a local adjustment here. "}
          Historical matches use the unscaled height at the model point.
        </p>
      )}
      <h3>
        {days.length.toLocaleString("en-US")} similar {days.length === 1 ? "morning" : "mornings"}
      </h3>
      {active?.stats ? (
        <p>
          {other?.stats && count ? (
            <>
              Modeled wave heights{" "}
              {other.aliases.some(
                (s) => catalogPoint(s)?.relationship === "outside_cove_approach_proxy",
              )
                ? "at the point serving"
                : "at"}{" "}
              <b>{peer}</b> were {higher ? "higher" : "lower"} on{" "}
              {count === other.count ? "all " + count : count + " of " + other.count} paired
              mornings.
            </>
          ) : (
            <>Similar height, period and direction on record in {years} of 25 years.</>
          )}{" "}
          Compare CDIP estimates from 2000–2024.
        </p>
      ) : (
        <p>
          Fewer than {tolerances.minimumDates} mornings meet all three criteria. We need more
          matches for a useful comparison.
        </p>
      )}
      {active?.stats && (
        <>
          <div className="matchcontrols">
            <b>7am Pacific</b>
            <div className="seg">
              <button aria-pressed={date === null} onClick={() => pick(null)}>
                Typical
              </button>
              <button aria-pressed={date !== null} onClick={() => pick(picked ?? days.length - 1)}>
                By date
              </button>
            </div>
          </div>
          {date !== null && picked != null && day ? (
            <div className="matchdate">
              <div>
                <button
                  onClick={() => pick(picked - 1)}
                  disabled={picked === 0}
                  aria-label="Previous matching morning"
                >
                  <ChevronLeft />
                </button>
                <b aria-live="polite">{stampDay}</b>
                <button
                  onClick={() => pick(picked + 1)}
                  disabled={picked === days.length - 1}
                  aria-label="Next matching morning"
                >
                  <ChevronRight />
                </button>
              </div>
              <input
                type="range"
                min="0"
                max={days.length - 1}
                value={picked}
                aria-label="Matching morning"
                aria-valuetext={stampDay}
                onChange={(e) => pick(Number(e.currentTarget.value))}
              />
              <small>
                {anchor.id} · {asFt(day.cm).toFixed(1)} ft at {(day.tenths / 10).toFixed(1)} s from{" "}
                {cardinalDirection(day.from)} · {picked + 1} of {days.length}
              </small>
            </div>
          ) : (
            <div className="matchkey">
              <i />
              Modeled median & middle 80%
            </div>
          )}
          <div className="matchrows">
            {rows.map((r) => {
              const { id, stats, aliases } = r;
              const base = id === anchor.id;
              const height = !stats
                ? null
                : date === null
                  ? stats.medianFt
                  : asFt(r.read(date).cm) || null;
              return (
                <div key={id} className="matchrow" data-base={base}>
                  <div>
                    <b>{aliases.map((s) => short(s.name)).join(" / ")}</b>
                    <span>{id}</span>
                    <strong>{height == null ? "—" : height.toFixed(1) + " ft"}</strong>
                  </div>
                  {stats && height != null && (
                    <div
                      className="matchrail"
                      aria-label={
                        date === null
                          ? "Middle 80% from " +
                            stats.p10Ft.toFixed(1) +
                            " to " +
                            stats.p90Ft.toFixed(1) +
                            " feet"
                          : undefined
                      }
                      role={date === null ? "img" : undefined}
                    >
                      {date === null && (
                        <i
                          style={{
                            left: percent(stats.p10Ft),
                            width: percent(stats.p90Ft - stats.p10Ft),
                          }}
                        />
                      )}
                      {date !== null && <i style={{ left: 0, width: percent(height) }} />}
                      <b style={{ left: percent(height) }} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {nearby.length < peerRows.length && (
            <button className="textlink" aria-expanded={all} onClick={() => expand(!all)}>
              {all ? "Show nearby points" : "Compare all " + peerRows.length + " points"}{" "}
              <ChevronRight size={16} />
            </button>
          )}
          {other?.stats && date === null && (
            <div className="matchnote">
              <button className="textlink" onClick={() => select(other.first.id)}>
                Switch to {short(other.first.name)} <ChevronRight size={16} />
              </button>
            </div>
          )}
        </>
      )}
      <p className="matchfine">
        CDIP reconstructed the waves at each model point, including shared proxies. Breaking wave
        heights can differ. Each storm can contribute several mornings.
      </p>
      <details>
        <summary>How mornings are matched</summary>
        <p>
          We use the raw model height at {anchor.id} before any spot adjustment. This sample starts{" "}
          {stamp(anchor.validFrom)}. A wave sample can cover several forecast hours.
        </p>
        <p>
          We search 7am Pacific, 2000–2024, across all seasons. Height must be within{" "}
          {tolerances.heightPercent}% ({(asFt(anchor.cm) * (1 - range)).toFixed(1)}–
          {(asFt(anchor.cm) * (1 + range)).toFixed(1)} ft here), peak period within{" "}
          {tolerances.peakPeriodSec} s and direction within {tolerances.directionDeg}° of{" "}
          {anchor.from}°. Values are rounded to cm, tenths of a second and degrees before matching.
        </p>
        <p>
          There are qualifying dates in {years} of 25 years. Only quality-checked pairs count. A
          dash means a missing reading or fewer than {tolerances.minimumDates} pairs. The reference
          hour stays at 7am even when you select another forecast hour.
        </p>
        <a
          href="https://cdip.ucsd.edu/documents/index/product_docs/mops/mop_intro.html"
          target="_blank"
          rel="noreferrer"
        >
          CDIP nearshore models <ExternalLink size={14} />
        </a>
      </details>
    </div>
  );
}
