import { powerBlockAt, type PointPower } from "@surf/contracts";
import { powerReading } from "./Charts";
import { clock, zone, type Break } from "./model";
import { catalogPoint } from "./point";
import { waveSpan } from "./timetable";

const monthName = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: zone });
const parts = {
  overnight: "midnight–6am",
  morning: "6am–noon",
  afternoon: "noon–6pm",
  evening: "6pm–midnight",
};
const rankLabel = (rank: number) => (rank === 0 ? "<1%" : rank === 100 ? ">99%" : rank + "%");

// A held spectrum can cross into another month or six-hour block. A
// mismatched comparison must not follow it into the newly selected hour.
function comparison(power: PointPower, at: number) {
  const s = power.seasonal;
  const block = s && powerBlockAt(at);
  if (!s || block?.month !== s.month || block.part !== s.part) return;
  return {
    ...s,
    block: parts[s.part] + " PT",
    monthName: monthName.format(at),
    rank: rankLabel(s.percentile),
  };
}

type Props = { current: Break; at: number };

export function PowerPreview({ current, at }: Props) {
  const state = current.window?.waveState;
  const power = state?.pointPower;
  if (!power) return null;
  const season = comparison(power, at);
  return (
    <span className="power-preview">
      {powerReading(power.kwPerM)} kW/m
      {season && (
        <span>
          {" "}
          · {state.semantics === "cove_proxy" ? season.monthName.slice(0, 3) + " proxy" : "Seasonal"} rank {season.rank}
        </span>
      )}
    </span>
  );
}

export function PowerNote({ current, at }: Props) {
  const { spot, window: w, day } = current;
  const power = w?.waveState?.pointPower;
  const source = power ? w.waveState : day?.windows.find((r) => r.waveState?.pointPower)?.waveState;
  const held = waveSpan(w?.waveState);
  const season = power && comparison(power, at);
  const energy = power?.energy;
  const definition = (
    <p>
      Wave power (kW/m) measures modeled energy flow per metre of wave crest. Darker fill shows the
      share from periods of 12 seconds or longer.
    </p>
  );
  return (
    <section className="power-note" aria-label="Wave power at the model point">
      {source?.pointPower && (
        <p>
          <b>CDIP {source.pointPower.modelPointId}</b>
          {source.semantics === "cove_proxy"
            ? " proxy modeled on the approach to the break"
            : " nearshore model"}
          {power && held && <span className="power-span"> · {held}</span>}
        </p>
      )}
      {season || energy ? (
        <>
          <div className="power-context">
            <span className="sr">Wave power at {clock(at, true)}. </span>
            {season && (
              <p>
                <strong className="power-rank">
                  {season.rank}{" "}
                  <span aria-hidden="true">
                    <i style={{ left: season.percentile + "%" }} />
                  </span>
                </strong>
                <span>
                  of modeled {season.monthName} {season.part} hours had this much power or less.{" "}
                  <small>{season.block} · 2000–2024</small>
                </span>
              </p>
            )}
            {energy && (
              <p>
                <b>{powerReading(energy.kj)} kJ</b>{" "}
                <span>across 1 m of crest over {powerReading(energy.periodSec)}&nbsp;s.</span>
              </p>
            )}
            {!season && <p>Seasonal comparison unavailable for this hour.</p>}
          </div>
          <details>
            <summary>How to read wave power</summary>
            {definition}
            {season && (
              <p>
                The rank compares the forecast with {season.samples.toLocaleString("en-US")}{" "}
                reconstructed hours at this point, using the frequencies both models share
                (0.0375–0.255 Hz). Differences between the forecast and historical models can shift
                the rank. It doesn’t measure how waves break here.
              </p>
            )}
            {energy && (
              <p>
                Kilojoules (kJ) estimate energy transferred over one representative energy period
                (Te). They don’t predict the impact of an individual wave.
              </p>
            )}
          </details>
        </>
      ) : (
        source?.pointPower && definition
      )}
      {!power && (
        <p>
          Wave power unavailable.{" "}
          {!catalogPoint(spot)
            ? "This break has no CDIP model point."
            : w?.sourceStatus.wave === "stale"
              ? "The wave forecast is out of date."
              : "No verified CDIP spectrum for this hour."}
        </p>
      )}
    </section>
  );
}
