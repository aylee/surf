import { ChevronDown, ChevronRight, Info, Sunrise, Sunset } from "lucide-react";
import type { ForecastResponse } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import { Charts } from "./Charts";
import { Buoys } from "./Buoys";
import { Arrow } from "./Controls";
import { clock, number, source, stamp, tides, type Break } from "./model";
import { modelAt, noteFor } from "./field";
import { exact, floored, replayNote, waveSpan, windRelation } from "./timetable";
import { catalogPoint, samplePoint } from "./point";
import { CoastView } from "./CoastView";

type Props = {
  expanded: boolean;
  expand: (show: boolean) => void;
  current: Break;
  detail?: ForecastResponse | null;
  slots: number[];
  at: number;
  now: Date;
  setAt: (at: number) => void;
  evidence: () => void;
  history: () => void;
};
export function Forecast({ current, detail, slots, at, now, setAt, evidence, history, expanded, expand }: Props) {
  const { spot, window: w, day } = current;
  const power = w?.waveState?.pointPower;
  const powerSource = power ? w.waveState : day?.windows.find((r) => r.waveState?.pointPower)?.waveState;
  const sun = day?.sunPhases;
  const { ref, local, referenceTurns, localTurns } = tides(current);
  const station = local ?? ref;
  const turns = local ? localTurns : referenceTurns;
  const nextTurn = turns.find((e) => Date.parse(e.eventAt) >= at);
  const swell = w?.regionalSwell;
  const model = modelAt(detail, at);
  const point = samplePoint(spot, model);
  const held = waveSpan(w?.waveState);
  const note = noteFor(spot);
  return (
    <>
      <div className="signals">
        <Charts {...{ current, slots, at, expanded }} onSelect={setAt} />
        <div className="legendrow">
          <span>
            <i className="clean" />
            Clean
          </span>
          <span>
            <i className="fair" />
            Fair
          </span>
          <span>
            <i className="choppy" />
            Choppy
          </span>
          {(!day ||
            day.windows.length < slots.length ||
            day.windows.some((w) => w.surfaceCondition === "unknown")) && (
            <span>
              <i className="unknown" />
              Unknown
            </span>
          )}
          <button onClick={() => expand(!expanded)} aria-expanded={expanded} title="Swell components and wave power">
            Swell lines <ChevronDown size={16} />
          </button>
        </div>
        {expanded && (
          <p className="power-note">
            {powerSource?.pointPower && (
              <>
                <b>CDIP {powerSource.pointPower.modelPointId}</b>
                {powerSource.semantics === "cove_proxy" ? " modeled outside the cove" : " nearshore model"}
                {power && held && " · " + held}
                <span>Darker fill shows power from waves with periods of 12 seconds or longer.</span>
              </>
            )}
            {!power && (
              <span>
                Wave power unavailable.{" "}
                {!catalogPoint(spot) ? "This break has no CDIP model point."
                  : w?.sourceStatus.wave === "stale" ? "The wave forecast is out of date."
                  : "No verified CDIP spectrum for this hour."}
              </span>
            )}
          </p>
        )}
        {at < floored(now) && <p className="caption">{replayNote}</p>}
        <div className="turnhead">
          <h2>
            {station.name.split(",")[0]} {local ? "highs & lows" : "tides"}
          </h2>
          <span>NOAA · ft MLLW</span>
        </div>
        <div className="events">
          {turns.length ? (
            turns.map((e) => (
              <button
                key={e.eventAt}
                data-next={e === nextTurn}
                title="Show nearest forecast hour"
                aria-label={
                  station.name +
                  " " +
                  e.type +
                  " tide at " +
                  exact(e.eventAt) +
                  ", show nearest forecast hour"
                }
                onClick={() => {
                  const t = Date.parse(e.eventAt);
                  setAt(slots.reduce((a, b) => (Math.abs(a - t) <= Math.abs(b - t) ? a : b)));
                  const hour = document.querySelector<HTMLElement>(".scrubber");
                  hour?.focus({ preventScroll: true });
                  document.querySelector(".overview .when")?.scrollIntoView({
                    block: "start",
                    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
                      ? "instant"
                      : "smooth",
                  });
                }}
              >
                <span>
                  {e.type === "high" ? "High" : "Low"} · {number(e.heightFtMllw, 1)} ft
                </span>
                <b>{exact(e.eventAt)}</b>
              </button>
            ))
          ) : (
            <span>No {local ? "local " : ""}turns available for this day.</span>
          )}
        </div>
        <button className="provenance" onClick={evidence}>
          <Info size={16} />
          <span>
            {source(w)}
            {w?.confidence != null && " · Confidence " + w.confidence + "/100"}
            {held && " · Waves " + held}
          </span>
          <ChevronRight size={16} />
        </button>
        <div className="splitfacts">
          <div>
            <h2>Wave peak</h2>
            <p className="fact">
              <Arrow from={w?.primaryDirectionDeg} />
              {w?.peakPeriodSec != null ? number(w.peakPeriodSec, 1) + " s" : "—"}{" "}
              <span>
                {cardinalDirection(w?.primaryDirectionDeg ?? null)}{" "}
                {w?.primaryDirectionDeg != null && number(w.primaryDirectionDeg) + "°"}
              </span>
            </p>
          </div>
          <div>
            <h2>Wind</h2>
            <p className="fact">
              {windRelation(current, w)}{" "}
              {w?.windGustKt != null && <span>Gust {number(w.windGustKt)} kt</span>}
            </p>
          </div>
        </div>
        <div className="heading">
          <h2>Regional swell</h2>
          <span>NWS · {swell?.freshness ?? "unavailable"}</span>
        </div>
        <div className="components">
          {[swell?.primary, swell?.secondary].map((s, i) => (
            <div key={i}>
              <div className="direction">
                <Arrow from={s?.directionDeg} />
              </div>
              <div>
                <b>{s ? number(s.heightFt, 1) + " ft @ " + number(s.periodSec, 1) + " s" : "—"}</b>
                <span>
                  {s?.directionDeg != null
                    ? "From " +
                      cardinalDirection(s.directionDeg) +
                      " " +
                      number(s.directionDeg) +
                      "°"
                    : "Unavailable"}
                </span>
              </div>
            </div>
          ))}
        </div>
        <div className="sunrow">
          <div>
            <Sunrise />
            <div>
              <span>First light {exact(sun?.firstLight)}</span>
              <b>Sunrise {exact(sun?.sunrise)}</b>
            </div>
          </div>
          <div>
            <Sunset />
            <div>
              <span>Last light {exact(sun?.lastLight)}</span>
              <b>Sunset {exact(sun?.sunset)}</b>
            </div>
          </div>
        </div>
      </div>
      <aside className="context" aria-label="About this break">
        <CoastView {...{ point, current, at, setAt }} />
        {note && (
          <div className="localnote">
            <div className="heading">
              <h2>{note.landmark}</h2>
            </div>
            <p>{note.story}</p>
            {catalogPoint(spot) && (
              <button className="textlink" onClick={history}>
                25 years of 7am waves <ChevronRight size={16} />
              </button>
            )}
          </div>
        )}
        <div className="modelnote">
          <div className="heading">
            <h2>What’s measured?</h2>
          </div>
          <p>
            {!w || w.waveHeightFt == null
              ? "No height for this hour."
              : w.waveState?.semantics === "nws_fallback"
                ? catalogPoint(spot)
                  ? "The CDIP reading is unavailable for this hour. Surf uses the NWS coastal grid."
                  : "Surf uses the NWS coastal grid. No CDIP point is mapped here."
                : w.waveState?.semantics === "cove_proxy"
                  ? "Shelter here is hard to resolve. The height is a proxy from a nearby approach."
                  : w.waveState?.semantics === "direct_nearshore"
                    ? "The surf estimate uses modeled significant wave height" +
                      (model?.modelPointWaterDepthM != null
                        ? " at a model depth of " + number(model.modelPointWaterDepthM, 1) + " m"
                        : "") +
                      "."
                    : "Height source unavailable."}{" "}
            Breaking faces are unmeasured.
          </p>
          {w?.weatherSummary && (
            <div className="datum">
              <span>Weather · {clock(at)} PT</span>
              <strong>{w.weatherSummary}</strong>
            </div>
          )}
          <div className="datum">
            <span>Forecast issued</span>
            <strong>{stamp(day?.generatedAt)}</strong>
          </div>
          {model?.modelPointId && (
            <div className="datum">
              <span>{model.modelPointId} · file updated</span>
              <strong>{stamp(model.sourceUpdatedAt)}</strong>
            </div>
          )}
          {model?.sourceIssuedAt && (
            <div className="datum">
              <span>CDIP published</span>
              <strong>{stamp(model.sourceIssuedAt)}</strong>
            </div>
          )}
        </div>
        <Buoys {...{ detail, spot, now }} />
      </aside>
    </>
  );
}
