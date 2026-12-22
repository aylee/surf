import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { ForecastResponseSchema, ageForecastResponse, type ForecastResponse } from "@surf/contracts";
import { clock, number, stamp, checkDelayed, type Break, type Notice } from "./model";

export function Sheet({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="sheet-title"
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="modalhead">
        <h2 id="sheet-title">{title}</h2>
        <button onClick={close} aria-label="Close">
          <X />
        </button>
      </div>
      <article>{children}</article>
    </dialog>
  );
}
export function Alerts({ items, list }: { items: Notice[]; list: Break[] }) {
  const late = list.filter(checkDelayed);
  return (
    <>
      {late.length > 0 && (
        <p className="late">
          Alert check delayed or unavailable for {late.map((s) => s.spot.name).join(", ")}. Additional
          alerts may apply.
        </p>
      )}
      {items.map(({ notice: n, spots }, i) => (
        <section className="alert" key={i}>
          <strong>{n.headline}</strong>
          <p>{spots.join(" · ")}</p>
          <small>
            {n.startsAt ? "From " + stamp(n.startsAt) : "Start unknown"} ·{" "}
            {n.endsAt ? "Until " + stamp(n.endsAt) : "End unknown"}
          </small>
        </section>
      ))}
      <p>Last successful check or attempt</p>
      {list.map(({ spot, day }) => (
        <div key={spot.id} className="datum">
          <span>{spot.name}</span>
          <span>
            {stamp(day?.alertCheck?.checkedAt)} · {day?.alertCheck?.status ?? "unknown"}
          </span>
        </div>
      ))}
      <p>
        <a href="https://www.weather.gov/mtr/" target="_blank" rel="noopener noreferrer">
          National Weather Service · Bay Area
        </a>
      </p>
    </>
  );
}
export function Evidence({
  current,
  at,
  now,
  reload,
}: {
  current: Break;
  at: number;
  now: Date;
  reload: () => void;
}) {
  const { spot, day, window: w } = current;
  const [detail, setDetail] = useState<ForecastResponse | null>();
  useEffect(() => {
    const request = new AbortController();
    setDetail(undefined);
    async function read() {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(`/api/forecast/${encodeURIComponent(spot.id)}?interval=1h`, {
          signal: request.signal,
          cache: "no-store",
        });
        if (!response.ok) continue;
        const result = ForecastResponseSchema.parse(await response.json());
        const generation = response.headers.get("ETag")?.replace(/^W\//, "");
        if (
          generation === JSON.stringify(day?.generationId) &&
          result.spot.id === spot.id &&
          result.generatedAt === day?.generatedAt
        ) {
          if (!request.signal.aborted) setDetail(result);
          return;
        }
      }
      if (!request.signal.aborted) setDetail(null);
    }
    if (day?.generatedAt)
      void read().catch(() => {
        if (!request.signal.aborted) setDetail(null);
      });
    else setDetail(null);
    return () => request.abort();
  }, [spot.id, day?.generatedAt, day?.generationId]);
  const payload =
    detail && detail.generatedAt === day?.generatedAt && detail.spot.id === spot.id
      ? ageForecastResponse(detail, now)
      : null;
  const full = payload?.windows.find((item) => Date.parse(item.forecastAt) === at);
  const waves = w?.waveState,
    prov = full?.waveProvenance,
    swell = w?.regionalSwell,
    sun = day?.sunPhases;
  const rows = (items: [string, ReactNode][]) =>
    items.map(([name, value]) => (
      <div key={name} className="datum">
        <span>{name}</span>
        <strong>{value}</strong>
      </div>
    ));
  const observations = payload?.observations?.length
    ? payload.observations
    : payload?.observation
      ? [payload.observation]
      : [];
  return (
    <>
      <div className="eyebrow">{stamp(new Date(at).toISOString())}</div>
      <h2>{spot.name}</h2>
      <p>
        Forecast generated {stamp(day?.generatedAt)}. {w ? "" : "No forecast at this hour."}
      </p>
      {detail === undefined ? (
        <p role="status">Checking sources…</p>
      ) : !payload ? (
        <p role="status">
          Matching issue unavailable. <button onClick={reload}>Refresh forecast</button>
        </p>
      ) : null}
      {waves && (
        <>
          <h3>Wave model · {waves.semantics.replaceAll("_", " ")}</h3>
          {rows([
            ["Provider", prov?.provider ?? "—"],
            ["Model updated", stamp(prov?.sourceUpdatedAt)],
            ["Valid", stamp(waves.validFrom) + " – " + clock(Date.parse(waves.validTo), true)],
            ["Resolution", waves.sourceResolutionHours + "h"],
            ["Raw significant height", number(prov?.rawSignificantHeightFt, 1) + " ft"],
            [
              waves.semantics === "nws_fallback"
                ? "Grid-based surf estimate"
                : "Adjusted nearshore height",
              number(w?.waveHeightFt, 1) + " ft",
            ],
            ["Calibration", waves.calibrationStatus.replaceAll("_", " ")],
            ["Exposure factor", number(prov?.exposureScale ?? prov?.breakingHeightScale, 2)],
            ["Model cycle", stamp(prov?.modelCycleAt)],
            ["Confidence (heuristic)", w?.confidence + " / 100"],
          ])}
          <p>
            {waves.semantics === "nws_fallback"
              ? "Surf bands use a scaled grid estimate."
              : "Surf bands use modeled significant height at a nearby point. Breaking face height is unmeasured."}{" "}
            Values hold for the model interval. Arrows point in the direction of travel.
          </p>
        </>
      )}
      <h3>NWS regional swell</h3>
      {swell ? (
        <>
          {rows([
            ["Grid updated", stamp(swell.sourceUpdatedAt) + " · " + swell.freshness],
            ["Valid", stamp(swell.validFrom) + " – " + stamp(swell.validTo)],
            ...[swell.primary, swell.secondary].map((s, i): [string, string] => [
              "Component " + (i + 1),
              s
                ? number(s.heightFt, 1) +
                  " ft · " +
                  number(s.periodSec, 1) +
                  " s · from " +
                  number(s.directionDeg) +
                  "°"
                : "Unavailable",
            ]),
          ])}
          <p>Offshore grid components. They are independent of the breaking estimate.</p>
        </>
      ) : (
        <p>Unavailable for this hour.</p>
      )}
      <h3>Tides & daylight</h3>
      {rows([
        [
          "NOAA CO-OPS · MLLW",
          spot.sourceMap.coopsTide.name + " · " + spot.sourceMap.coopsTide.stationId,
        ],
        ...(day?.tideEvents ?? []).map((event): [string, string] => [
          stamp(event.eventAt),
          event.type + " · " + number(event.heightFtMllw, 1) + " ft",
        ]),
        ["Sunrise", stamp(sun?.sunrise)],
        ["Sunset", stamp(sun?.sunset)],
      ])}
      <h3>Observations · latest at publication</h3>
      {observations.length ? (
        observations.map((o) => (
          <div key={o.stationId} className="datum">
            <span>
              {o.stationId}
              <br />
              {stamp(o.observedAt)}
            </span>
            <strong>
              {number(o.waveHeightFt, 1)} ft · {number(o.dominantPeriodSec, 1)} s<br />
              {number(o.waterTempF)} °F water
            </strong>
          </div>
        ))
      ) : (
        <p>Buoy observations unavailable.</p>
      )}
      <h3>Source updates</h3>
      {full?.sourceFreshness?.map((s, i) => (
        <div key={i} className="datum">
          <span>
            {s.capability.replaceAll("_", " ")}
            <br />
            {s.sourceId}
          </span>
          <span>
            {stamp(s.updatedAt)}
            <br />
            {s.status}
          </span>
        </div>
      ))}
      <div className="datum">
        <span>NWS alerts</span>
        <span>
          {stamp(day?.alertCheck?.checkedAt)} · {checkDelayed(current) ? "delayed" : "checked"}
        </span>
      </div>
      {full?.caveats
        .filter((c) => !c.startsWith("Active NWS hazard:"))
        .map((c) => (
          <p key={c}>{c}</p>
        ))}
      <p>
        Personal surf planning only. Check local conditions and official advisories. Photos are
        illustrative.
      </p>
      <p>
        <a href="/surf/credits.txt">Data, map & photo credits</a> ·{" "}
        <a href="https://www.weather.gov/mtr/" target="_blank" rel="noopener noreferrer">
          NWS
        </a>
      </p>
    </>
  );
}
