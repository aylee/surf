import { useEffect, useRef, useState } from "react";
import { Minus, Pause, Play, Plus, RotateCcw } from "lucide-react";
import { mountScene, type Layer, type Pose } from "./scene";
import { number } from "./model";
import type { SamplePoint } from "./point";
import { crest, project, terrainAspect } from "./terrain";

type Props = {
  grid: Float32Array;
  layer: Layer;
  initial: number;
  floor: boolean;
  area?: Pick<SamplePoint, "east" | "north">;
  point?: SamplePoint;
  fallback: () => void;
};

export function TerrainView({ grid, area, layer, initial, floor, point, fallback }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [paused, pause] = useState(
    () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true,
  );
  const home = { bearing: initial, tilt: 36, zoom: 1 };
  const [pose, setPose] = useState<Pose>(home);
  const [selection, mark] = useState<"area" | "sample" | null>("area");
  const [vertical, setVertical] = useState(1);
  const drag = useRef<{ id: number; x: number; y: number; start: Pose } | null>(null);
  const args = useRef({ layer, pose, floor, paused });
  const redraw = useRef<() => void>(null);
  const wave = crest(layer.from, layer.period);
  useEffect(() => {
    args.current = { layer, pose, floor, paused };
    redraw.current?.();
  }, [layer, pose, floor, paused]);
  useEffect(() => {
    const el = canvas.current!;
    let scene: ReturnType<typeof mountScene>;
    try {
      scene = mountScene(el, grid);
    } catch {
      fallback();
      return;
    }
    setVertical(scene.exaggeration);
    let frame = 0,
      previous = 0,
      visible = true,
      time = 0;
    let covered = false;
    function syncDialog() {
      const dialog = document.querySelector("dialog[open]");
      covered = !!dialog && !dialog.contains(el);
      if (!covered) schedule();
    }
    let bottom = Number(args.current.floor);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    function paint(ms: number) {
      frame = 0;
      if (!visible || covered || document.hidden) {
        previous = 0;
        return;
      }
      const { layer, pose, floor, paused } = args.current;
      const dt = Math.max(0, Math.min(0.1, (ms - previous) / 1000));
      if (ms && previous && dt < 1 / 32) {
        schedule();
        return;
      }
      previous = ms;
      const playing = !floor && !paused && !!layer.height && !!crest(layer.from, layer.period);
      if (playing) time += dt;
      const target = Number(floor);
      bottom = reduced
        ? target
        : bottom + Math.sign(target - bottom) * Math.min(dt * 3, Math.abs(target - bottom));
      scene.draw(pose, layer, time, bottom);
      if (playing || bottom !== target) schedule();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function resize() {
      scene.resize();
      schedule();
    }
    const dimensions = new ResizeObserver(resize);
    dimensions.observe(el);
    const viewport = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      if (visible) schedule();
    });
    viewport.observe(el);
    document.addEventListener("surf:dialogchange", syncDialog);
    syncDialog();
    redraw.current = schedule;
    resize();
    document.addEventListener("visibilitychange", schedule);
    el.addEventListener("webglcontextlost", fallback);
    return () => {
      document.removeEventListener("surf:dialogchange", syncDialog);
      el.removeEventListener("webglcontextlost", fallback);
      document.removeEventListener("visibilitychange", schedule);
      viewport.disconnect();
      dimensions.disconnect();
      cancelAnimationFrame(frame);
      redraw.current = null;
      scene.destroy();
    };
  }, [grid, fallback]);
  function adjust(p: Pose) {
    setPose({
      bearing: ((p.bearing % 360) + 360) % 360,
      tilt: Math.max(17, Math.min(86, p.tilt)),
      zoom: Math.max(0.85, Math.min(2.4, p.zoom)),
    });
  }
  function endDrag(e: { pointerId: number }) {
    if (drag.current?.id === e.pointerId) drag.current = null;
  }
  const pin = selection === "sample" && !point ? null : selection;
  const target = pin === "sample" ? point : undefined;
  const location = target ?? area;
  const place = pin && project(grid, pose, vertical, floor, location?.east, location?.north);
  const outside = place && (place.left < 0 || place.left > 100 || place.top < 0 || place.top > 100);
  const rad = (pose.bearing * Math.PI) / 180;
  const north =
    (Math.atan2(Math.sin(rad), -Math.cos(rad) * Math.sin((pose.tilt * Math.PI) / 180)) * 180) /
    Math.PI;
  return (
    <>
      <div className="modelscene">
        <canvas
          ref={canvas}
          style={{ aspectRatio: terrainAspect }}
          aria-label="3D coastal relief. Drag to turn or tilt. Arrow keys rotate and tilt. Home resets."
          tabIndex={0}
          onKeyDown={(e) => {
            const delta: Record<string, [number, number]> = {
              ArrowRight: [10, 0],
              ArrowLeft: [-10, 0],
              ArrowUp: [0, 6],
              ArrowDown: [0, -6],
            };
            if (e.key === "Home") {
              e.preventDefault();
              setPose(home);
            }
            const change = delta[e.key];
            if (change) {
              e.preventDefault();
              adjust({ ...pose, bearing: pose.bearing + change[0], tilt: pose.tilt + change[1] });
            }
          }}
          onPointerDown={(e) => {
            if (drag.current || !e.isPrimary || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start: pose };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId || !e.currentTarget.hasPointerCapture(e.pointerId))
              return;
            adjust({
              ...d.start,
              bearing: d.start.bearing + (e.clientX - d.x) * 0.54,
              tilt: d.start.tilt + (e.clientY - d.y) * 0.27,
            });
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        />
        {place && !outside && (
          <div
            className={"landpin" + (target ? " sample" : "")}
            aria-hidden="true"
            style={{ left: place.left + "%", top: place.top + "%" }}
          >
            <span>{target ? target.id : "Area"}</span>
          </div>
        )}
        <button
          className="north"
          title="Face north"
          aria-label="Face north"
          onClick={() => adjust({ ...pose, bearing: 180 })}
        >
          N
          <svg
            viewBox="0 0 28 28"
            width="24"
            height="24"
            style={{ transform: "rotate(" + north + "deg)" }}
          >
            <path fill="#df5a43" d="M14 0L9 14L14 12L19 14Z" />
            <path fill="currentColor" d="M14 28L9 14L14 12L19 14Z" />
          </svg>
        </button>
        <div className="modelzoom">
          <button
            aria-label="Zoom in on terrain"
            onClick={() => adjust({ ...pose, zoom: pose.zoom * 1.2 })}
          >
            <Plus size={18} />
          </button>
          <button
            aria-label="Zoom out on terrain"
            onClick={() => adjust({ ...pose, zoom: pose.zoom / 1.2 })}
          >
            <Minus size={18} />
          </button>
          <button aria-label="Reset terrain" onClick={() => setPose(home)}>
            <RotateCcw size={16} />
          </button>
        </div>
        {wave && !!layer.height && !floor && (
          <button
            className="motion"
            aria-label={paused ? "Play swell" : "Pause swell"}
            onClick={() => pause(!paused)}
          >
            {paused ? <Play size={17} /> : <Pause size={17} />}
          </button>
        )}
        {outside ? (
          <button
            className="findpin"
            onClick={() => {
              setPose(home);
              canvas.current?.focus({ preventScroll: true });
            }}
          >
            <RotateCcw size={15} />
            Show {target?.id ?? "area"}
          </button>
        ) : (
          <div className="meshread">Drag to rotate · 5.12 km</div>
        )}
      </div>
      <div className="pinselect" role="group" aria-label="Terrain markers">
        <button aria-pressed={pin === "area"} onClick={() => mark(pin === "area" ? null : "area")}>
          Forecast area
        </button>
        {point && (
          <button
            aria-pressed={pin === "sample"}
            onClick={() => mark(pin === "sample" ? null : "sample")}
          >
            CDIP {point.id}
          </button>
        )}
      </div>
      <div className="mapcredit">
        Vertical scale · land ×{number(vertical, 1)}
        {floor && " · seabed ×10"}
      </div>
    </>
  );
}
