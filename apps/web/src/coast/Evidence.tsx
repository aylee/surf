import { fetchSurf } from "../telemetry";
import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { stations } from "./Buoys";
import { X } from "lucide-react";
import {
  ForecastResponseSchema,
  ageForecastResponse,
  type ForecastResponse,
} from "@surf/contracts";
import { number, stamp, checkDelayed, tides, type Break, type Notice } from "./model";

// Optional panels load on demand. A failed import must leave the forecast and Close intact.
class PanelBody extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <p role="alert">
        This view couldn’t load. Close it to keep your forecast, or{" "}
        <button className="textlink" onClick={() => location.reload()}>
          reload Surf
        </button>
        .
      </p>
    );
  }
}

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
    document.dispatchEvent(new Event("surf:dialogchange"));
    return () => {
      modal?.close();
      document.dispatchEvent(new Event("surf:dialogchange"));
    };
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
      <article>
        <PanelBody key={title}>{children}</PanelBody>
      </article>
    </dialog>
  );
}
export function Alerts({ items, list }: { items: Notice[]; list: Break[] }) {
  const late = list.filter(checkDelayed);
  return (
    <>
      {late.length > 0 && (
        <p className="late">
          Alert check delayed or unavailable for {late.map((s) => s.spot.name).join(", ")}.
          Additional alerts may apply.
        </p>
      )}
      {items.map(({ notice: n, spots, zones }, i) => (
        <section className="alert" key={i}>
          <strong>{n.eventType || n.headline}</strong>
          <p>{spots.join(" · ")}</p>
          <small>
            {n.startsAt ? "From " + stamp(n.startsAt) : "Start unknown"} ·{" "}
            {n.endsAt ? "Until " + stamp(n.endsAt) : "End unknown"}
          </small>
          {zones.map((zone) => (
            <a
              key={zone}
              className="shore-link"
              href={"https://forecast.weather.gov/MapClick.php?zoneid=" + zone}
              target="_blank"
              rel="noopener noreferrer"
            >
              NWS near shore · {zone} ↗
            </a>
          ))}
          {n.eventType && n.eventType !== n.headline && (
            <details>
              <summary>NWS headline</summary>
              <p>{n.headline}</p>
            </details>
          )}
        </section>
      ))}
      <h3>Alert coverage</h3>
      {list.map(({ spot, day }) => (
        <div key={spot.id} className="datum">
          <span>
            {spot.name}
            <small className="zone-note">
              {!day?.alertCheck || day.alertCheck.status === "unknown"
                ? "Coverage unknown"
                : day.alertCheck.shoreZone
                  ? "Marine point + " + day.alertCheck.shoreZone
                  : "Forecast point only"}
            </small>
          </span>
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
type Matched = { key: string; refresh: number; previous: boolean; detail: ForecastResponse | null };
export function useDetail(current: Break | undefined, enabled: boolean, refresh: number) {
  const spotId = current?.spot.id;
  const generation = current?.day?.generationId;
  const issued = current?.day?.generatedAt;
  const key = JSON.stringify([spotId, generation, issued]);
  const [match, setMatch] = useState<Matched>();
  useEffect(() => {
    if (!enabled || !spotId || !generation || !issued) return;
    if (match?.key === key && match.detail) return;
    const request = new AbortController();
    const timer = setTimeout(() => request.abort("timeout"), 15000);
    async function read() {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetchSurf("forecast", `/api/forecast/${encodeURIComponent(spotId!)}?interval=1h`, {
          signal: request.signal,
          cache: attempt > 0 ? "reload" : "default",
        });
        if (!response.ok) continue;
        const result = ForecastResponseSchema.parse(await response.json());
        const etag = response.headers.get("ETag")?.replace(/^W\//, "");
        if (
          etag === JSON.stringify(generation) &&
          result.spot.id === spotId &&
          result.generatedAt === issued
        )
          return result;
      }
      return null;
    }
    void read()
      .catch(() => null)
      .then((detail) => {
        if (!request.signal.aborted || request.signal.reason === "timeout")
          setMatch((last) => {
            if (!detail && last?.key === key && last.detail)
              return { ...last, refresh, previous: true };
            return { key, refresh, detail, previous: false };
          });
        clearTimeout(timer);
      });
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [enabled, key, refresh, spotId, generation, issued]);
  return {
    detail: !issued || !generation ? null : match?.key === key ? match.detail : undefined,
    previous: match?.key === key && match.previous,
    // Only the outlook can carry across a date change. Evidence still needs a matching issue.
    lastOutlook: !current?.day && match?.detail?.spot.id === spotId ? match?.detail : null,
  };
}

export function Evidence({
  current,
  at,
  now,
  reload,
  detail,
}: {
  current: Break;
  at: number;
  now: Date;
  reload: () => void;
  detail: ForecastResponse | undefined | null;
}) {
  const { spot, day, window: w } = current;
  const { ref, local, referenceTurns, localTurns } = tides(current);
  const payload = detail && ageForecastResponse(detail, now);
  const full = payload?.windows.find((item) => Date.parse(item.forecastAt) === at);
  const waves = w?.waveState,
    prov = full?.waveProvenance,
    swell = w?.regionalSwell,
    sun = day?.sunPhases;
  const cdip = waves?.semantics !== "nws_fallback";
  const rows = (items: (readonly [string, ReactNode])[]) =>
    items.map(([name, value]) => (
      <div key={name} className="datum">
        <span>{name}</span>
        <strong>{value}</strong>
      </div>
    ));
  const observations = stations(payload);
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
      <h3>Hourly surface</h3>
      <div className="surface-hours">12–8am · 8am–4pm · 4pm–12am PT</div>
      <div className="surface-key">
        {["clean", "fair", "choppy", "unknown"].map((name) => (
          <span key={name}><i className={name} />{name}</span>
        ))}
      </div>
      {waves && (
        <>
          <h3>Wave model · {waves.semantics.replaceAll("_", " ")}</h3>
          {rows([
            ["Provider", prov?.provider ?? "—"],
            [cdip ? "File updated" : "Model updated", stamp(prov?.sourceUpdatedAt)],
            ...(cdip
              ? ([
                  ["CDIP publication", stamp(prov?.sourceIssuedAt)],
                  ["Series start", stamp(prov?.seriesStartAt ?? prov?.modelCycleAt)],
                ] as const)
              : []),
            [
              cdip ? "Sample shown" : "Height valid",
              stamp(waves.validFrom) + " – " + stamp(waves.validTo),
            ],
            [cdip ? "Sample interval" : "Height interval", waves.sourceResolutionHours + "h"],
            ["Raw significant height", number(prov?.rawSignificantHeightFt, 1) + " ft"],
            [
              waves.semantics === "nws_fallback"
                ? "Grid-based surf estimate"
                : "Adjusted nearshore height",
              number(w?.waveHeightFt, 1) + " ft",
            ],
            ["Calibration", waves.calibrationStatus.replaceAll("_", " ")],
            ["Exposure factor", number(prov?.exposureScale ?? prov?.breakingHeightScale, 2)],
            ...(!cdip && prov?.modelCycleAt
              ? ([["Model cycle", stamp(prov.modelCycleAt)]] as const)
              : []),
            ["Confidence (heuristic)", w?.confidence + " / 100"],
          ])}
          {cdip && prov && (
            <p>
              {prov.sourceIssuedAt
                ? "Confidence uses the time from CDIP publication to this hour."
                : prov.seriesStartAt
                  ? "CDIP publication time is missing. Confidence uses the time from Surf’s forecast to this hour."
                  : "This forecast counts lead time from the start of CDIP’s series. That can include days before the file was published."}{" "}
              The confidence score is a guide, not an observed probability.
            </p>
          )}
          <p>
            {waves.semantics === "nws_fallback"
              ? "Surf bands use a scaled grid estimate."
              : "Surf bands use modeled significant height at a nearby point. Breaking face height is unmeasured."}{" "}
            {cdip
              ? "Surf repeats the sample at the start of each slot until the next slot. The display interval is not a measurement duration."
              : "NWS groups hours with the same height. Period and direction can change during that interval."}{" "}
            Arrows point in the direction of travel.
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
        ["Hourly curve · NOAA MLLW", ref.name + " · " + ref.stationId],
        ...referenceTurns.map((event): [string, string] => [
          stamp(event.eventAt),
          event.type + " · " + number(event.heightFtMllw, 1) + " ft",
        ]),
        ...(local
          ? [
              ["Local high & low · MLLW", local.name + " · " + local.stationId] as [string, string],
              ...(localTurns.length
                ? localTurns.map((event): [string, string] => [
                    stamp(event.eventAt),
                    event.type + " · " + number(event.heightFtMllw, 1) + " ft",
                  ])
                : [["Local predictions", "Unavailable"] as [string, string]]),
            ]
          : []),
        ["Sunrise", stamp(sun?.sunrise)],
        ["Sunset", stamp(sun?.sunset)],
      ])}
      <h3>Observations · latest at publication</h3>
      {observations.length ? (
        observations.map((history) => (
          <details key={history[0]!.stationId}>
            <summary>
              {history[0]!.stationId} · {stamp(history[0]!.observedAt)} · {history.length} readings
            </summary>
            {history.map((o) => (
              <div key={o.observedAt} className="datum">
                <span>{stamp(o.observedAt)}</span>
                <strong>
                  {number(o.waveHeightFt, 1)} ft · {number(o.dominantPeriodSec, 1)} s<br />
                  {number(o.waterTempF)} °F water
                </strong>
              </div>
            ))}
          </details>
        ))
      ) : (
        <p>Station observations unavailable.</p>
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
        <span>
          NWS alerts
          {day?.alertCheck?.shoreZone && (
            <small className="zone-note">Marine point + {day.alertCheck.shoreZone}</small>
          )}
        </span>
        <span>
          {stamp(day?.alertCheck?.checkedAt)} · {checkDelayed(current) ? "delayed" : "checked"}
        </span>
      </div>
      {full?.caveats
        .filter(
          (c) =>
            !c.startsWith("Active NWS hazard:") &&
            !(cdip && c.startsWith("Direct CDIP confidence uses the source model cycle")),
        )
        .map((c) => (
          <p key={c}>{c}</p>
        ))}
      <p>
        Personal surf planning only. Check local conditions and official advisories. Coastal art is
        illustrative.
      </p>
      <p>
        <a href="/surf/credits.txt">Data, map & art credits</a> ·{" "}
        <a href="https://www.weather.gov/mtr/" target="_blank" rel="noopener noreferrer">
          NWS
        </a>
      </p>
    </>
  );
}
