import { useState } from "react";
import { Camera, Flag } from "lucide-react";
import { artFor } from "./field";
import { Favorite, Size } from "./Controls";
import { windBearing } from "./point";
import { area, checkDelayed, clock, notices, number, source, type Break } from "./model";
import { dayLabel, hourMs } from "./timetable";

export function BreakList({
  list,
  active,
  favorites,
  at,
  select,
  toggle,
}: {
  list: Break[];
  active: string;
  at: number;
  favorites: string[];
  select: (id: string) => void;
  toggle: (id: string) => void;
}) {
  // Avoid rearranging rows while starring several breaks.
  const [entry] = useState(favorites);
  const group = (b: Break) => (entry.includes(b.spot.id) ? "Favorites" : area(b.spot));
  const rows = [...list].sort(
    (a, b) => Number(entry.includes(b.spot.id)) - Number(entry.includes(a.spot.id)),
  );
  return (
    <div className="directory">
      <div className="dirlegend">
        {dayLabel(at)} · {clock(at, true)} <span>Surf &amp; wind</span>
      </div>
      {rows.map((item, i) => {
        const { spot, window: w } = item,
          warnings = notices([item], at, at + hourMs);
        const late = checkDelayed(item);
        const stale = w && [w.sourceStatus.wave, w.sourceStatus.wind].some((s) => s !== "fresh");
        return (
          <div key={spot.id}>
            {(!i || group(item) !== group(rows[i - 1]!)) && <h3>{group(item)}</h3>}
            <div className="dirrow">
              <button
                className="dirpick"
                aria-current={active === spot.id ? "true" : undefined}
                data-spot={spot.id}
                onClick={() => select(spot.id)}
              >
                <img src={artFor(spot, true)} alt="" loading="lazy" />
                <span>
                  <b>
                    {spot.name}
                    {spot.id === "cowells" && (
                      <>
                        {" "}
                        <Camera size={15} aria-label="Beach camera available" />
                      </>
                    )}
                  </b>
                  <small>
                    {w ? source(w) : "No reading"}
                    {stale && " · Check inputs"}
                    {!!warnings.length && (
                      <>
                        <Flag size={12} />
                        {warnings.length}
                        <span className="sr"> NWS notices</span>
                      </>
                    )}
                    {late && " · NWS late"}
                  </small>
                </span>
                <span>
                  <b>
                    <Size row={w} />
                  </b>
                  <small>
                    {w?.windSpeedKt != null
                      ? number(w.windSpeedKt) + " kt " + windBearing(item).label
                      : "—"}
                  </small>
                </span>
              </button>
              <Favorite spot={spot} saved={favorites.includes(spot.id)} toggle={toggle} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
