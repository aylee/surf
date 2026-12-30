import { useLayoutEffect, useRef } from "react";
import type { CoastSpot } from "@surf/contracts";
import { clock, surfaceOf } from "./model";
import { dayLabel, hourMs, timeSpan } from "./timetable";

type Props = {
  day: CoastSpot;
  slots: number[];
  at: number;
  setAt: (time: number) => void;
};

// Walk the actual Pacific hours, including missing samples and both fall-back 1ams.
// Table stride only controls rows. A single clean hour still gets its own target.
function periodsFor(slots: number[], day: CoastSpot) {
  const samples = new Map(day.windows.map((w) => [Date.parse(w.forecastAt), w]));
  const periods: { start: number; end: number; surface: ReturnType<typeof surfaceOf> }[] = [];
  for (const time of slots) {
    const surface = surfaceOf(samples.get(time));
    const last = periods.at(-1);
    if (last?.surface === surface) last.end = time + hourMs;
    else periods.push({ start: time, end: time + hourMs, surface });
  }
  return periods;
}

export function SurfacePeriods({ day, slots, at, setAt }: Props) {
  const periods = periodsFor(slots, day);
  const selectedStart = periods.find(({ start, end }) => at >= start && at < end)?.start;
  const active = useRef<HTMLButtonElement>(null);
  // A new break can reuse the same hour button at a different position.
  // Keep manual scrolling intact when only the freshness clock ticks.
  useLayoutEffect(() => {
    const item = active.current;
    const box = item?.parentElement;
    if (!item || !box) return;
    const reveal = () => {
      const padding = parseFloat(getComputedStyle(box).paddingInlineStart);
      if (
        item.offsetLeft < box.scrollLeft + padding ||
        item.offsetLeft + item.offsetWidth > box.scrollLeft + box.clientWidth - padding
      ) {
        box.scrollLeft = item.offsetLeft - (box.clientWidth - item.offsetWidth) / 2;
      }
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [at, selectedStart, day.spotId, day.generationId, periods.length]);

  const only = periods[0];
  if (!only) return null;
  if (periods.length === 1) {
    return (
      <div className={"surface-day " + only.surface}>
        <b>{only.surface}</b> all day
      </div>
    );
  }
  return (
    <div
      className="surface-periods"
      role="group"
      aria-label={dayLabel(at) + " surface conditions, Pacific time"}
    >
      {periods.map(({ start, end, surface }) => {
        const selected = start === selectedStart;
        return (
          <button
            key={start}
            ref={selected ? active : undefined}
            className={surface}
            style={{ flexGrow: (end - start) / hourMs }}
            aria-pressed={selected}
            aria-description={"Show " + clock(start, true)}
            onClick={() => setAt(start)}
          >
            <b>{surface}</b>{" "}
            <span>{timeSpan(start, end)}</span>
          </button>
        );
      })}
    </div>
  );
}
