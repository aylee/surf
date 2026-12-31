import { lazy, Suspense, useRef, useState } from "react";
import { morningAnchor } from "@surf/forecast-core";
import { catalogPoint, mapPin, samplePoint } from "./point";
import type { ApiSpot, ForecastResponse } from "@surf/contracts";
import { CoastView } from "./CoastView";
import { ExternalLink } from "lucide-react";
import { cardinalDirection } from "../forecast-view";
import { appleURL, artFor, modelAt, noteFor, sector } from "./field";
import { area, number, stamp, zone, type Break } from "./model";
import { windRelation } from "./timetable";

const Similar = lazy(() => import("./Similar").then((m) => ({ default: m.Similar })));
const History = lazy(() => import("./History").then((m) => ({ default: m.History })));

export function Guide({
  current,
  detail,
  at,
  atlas,
  setAt,
  catalog,
  history,
  select,
}: {
  catalog: ApiSpot[];
  history: boolean;
  select: (id: string) => void;
  current: Break;
  detail?: ForecastResponse | null;
  at: number;
  atlas: () => void;
  setAt: (t: number) => void;
}) {
  const { spot, window: w } = current;
  const [section, open] = useState<"guide" | "archive" | "similar">(history ? "archive" : "guide");
  const wrapper = useRef<HTMLDivElement>(null);
  const [month, choose] = useState(
    () =>
      Number(new Intl.DateTimeFormat("en-US", { month: "numeric", timeZone: zone }).format(at)) - 1,
  );
  const note = noteFor(spot);
  const pin = mapPin(spot);
  const model = detail?.spot.id === spot.id ? modelAt(detail, at) : undefined;
  const canExplore = Boolean(catalogPoint(spot));
  const anchor = section === "similar" && canExplore ? morningAnchor(spot.id, at, w, model) : null;
  function change(id: string) {
    select(id);
    wrapper.current?.closest("dialog")?.scrollTo({ top: 0 });
  }
  return (
    <div
      ref={wrapper}
      className="guide field-book"
      data-reading={section === "guide" || !canExplore}
    >
      {canExplore && (
        <div className="guide-switch">
          <button aria-pressed={section === "guide"} onClick={() => open("guide")}>
            Break guide
          </button>
          <button aria-pressed={section === "similar"} onClick={() => open("similar")}>
            This swell
          </button>
          <button
            aria-label="25 years at 7am"
            aria-pressed={section === "archive"}
            onClick={() => open("archive")}
          >
            25 years<span> at 7am</span>
          </button>
        </div>
      )}
      <div className="field-story">
        <img src={artFor(spot)} alt={spot.name + " coastal illustration"} />
        <div className="eyebrow">{area(spot)} · California</div>
        <h2>{spot.name}</h2>
        {note && <p>{note.story}</p>}
        {note && (
          <>
            <h3>{note.shore.landmark}</h3>
            <p>{note.shore.orientation}</p>
            <a href={note.shore.source.url} target="_blank" rel="noreferrer">
              {note.shore.source.title} <ExternalLink size={15} />
            </a>
          </>
        )}
      </div>
      <div className="field-view">
        {canExplore && section === "similar" ? (
          <Suspense fallback={<p role="status">Loading similar mornings…</p>}>
            {anchor && w ? (
              <Similar
                {...{ spot, catalog, at, anchor }}
                estimate={w.waveHeightFt}
                select={change}
              />
            ) : detail === undefined ? (
              <p role="status">Checking the forecast…</p>
            ) : (
              <>
                <h2>{spot.name}</h2>
                <p>
                  We need a fresh CDIP wave height, peak period and direction for this hour. Try
                  another hour or browse the monthly history.
                </p>
                <button className="textlink" onClick={() => open("archive")}>
                  See monthly history
                </button>
              </>
            )}
          </Suspense>
        ) : canExplore && section === "archive" ? (
          <Suspense fallback={<p role="status">Loading wave history…</p>}>
            <History {...{ spot, catalog, month, choose }} select={change} />
          </Suspense>
        ) : (
          <>
            <CoastView
              point={samplePoint(spot, model)}
              {...{ current, at, atlas, setAt }}
              explore
            />
            <div className="mapactions">
              <a href={appleURL(spot)} target="_blank" rel="noreferrer">
                Apple Maps <ExternalLink size={14} />
              </a>
            </div>
            <p>
              Forecast area · {pin.lat.toFixed(4)}° N, {Math.abs(pin.lon).toFixed(4)}° W. The area
              pin is approximate. Surf peaks and entry points vary.
            </p>
          </>
        )}
      </div>
      <div className="field-notes">
        <h3>Reading the break</h3>
        <p>
          At {stamp(new Date(at).toISOString())}, the peak is{" "}
          {w?.primaryDirectionDeg != null
            ? "from " +
              cardinalDirection(w.primaryDirectionDeg) +
              " (" +
              number(w.primaryDirectionDeg) +
              "°)"
            : "unavailable"}
          . Wind is {windRelation(current, w).toLowerCase()}.
        </p>
        <div className="datum">
          <span>Shore faces</span>
          <strong>
            {cardinalDirection(spot.shoreNormalDeg)} · {spot.shoreNormalDeg}°
          </strong>
        </div>
        <div className="datum">
          <span>Offshore wind from</span>
          <strong>{sector(spot.offshoreWindFromDeg)}</strong>
        </div>
        <div className="datum">
          <span>Favored swell from</span>
          <strong>
            {sector(spot.bestSwellDeg)} · {spot.bestPeriodSec.min}–{spot.bestPeriodSec.max} s
          </strong>
        </div>
        <div className="datum">
          <span>Modeled tide preference</span>
          <strong>
            {spot.bestTideFt.min}–{spot.bestTideFt.max} ft
          </strong>
        </div>
        <p>
          These are starting assumptions used by Surf. Local observations are needed to calibrate
          them.{" "}
          {model?.modelPointId &&
            "Model point " +
              model.modelPointId +
              " · " +
              number(model.modelPointWaterDepthM, 1) +
              " m depth."}
        </p>
      </div>
      <div className="field-sources">
        <h3>Local sources</h3>
        {note?.sources
          .filter((s) => s.url !== note.shore.source.url)
          .map((s) => (
            <a key={s.url} href={s.url} target="_blank" rel="noreferrer">
              {s.title} <ExternalLink size={15} />
            </a>
          ))}
        <a href="https://doi.org/10.25921/ds9v-ky35" target="_blank" rel="noreferrer">
          NOAA coastal elevation data <ExternalLink size={15} />
        </a>
        <p>Illustration inspired by the local coast. For planning only.</p>
      </div>
    </div>
  );
}
