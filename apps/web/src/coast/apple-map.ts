import { useEffect, useEffectEvent, useRef, useState } from "react";
import config from "./mapkit-config.json";
import { mapPin } from "./point";

declare const __SURF_MAPKIT_DOMAIN__: string | undefined;
declare const __SURF_MAPKIT_TOKEN__: string | undefined;

function mapkitConfig() {
  const domain =
    (typeof __SURF_MAPKIT_DOMAIN__ === "string" && __SURF_MAPKIT_DOMAIN__.trim()) ||
    config.domain.trim();
  const token =
    (typeof __SURF_MAPKIT_TOKEN__ === "string" && __SURF_MAPKIT_TOKEN__.trim()) ||
    config.token.trim();
  return { domain, token };
}

type Coordinate = { latitude: number; longitude: number };
type Region = {
  center: Coordinate;
  span: { latitudeDelta: number; longitudeDelta: number };
};
type AppleMap = EventTarget & {
  mapType: "standard" | "satellite";
  region: Region;
  center: Coordinate;
  cameraDistance: number;
  convertCoordinateToPointOnPage(coordinate: Coordinate): DOMPoint;
  convertPointOnPageToCoordinate(point: DOMPoint): Coordinate;
  destroy(): void;
};
type MapKit = EventTarget & {
  init(options: { authorizationCallback: (done: (token: string) => void) => void }): void;
  Map: new (
    host: HTMLElement,
    options: {
      region: Region;
      isRotationEnabled: boolean;
      showsZoomControl: boolean;
      showsMapTypeControl: boolean;
      isScrollEnabled: boolean;
      isZoomEnabled: boolean;
    },
  ) => AppleMap;
};

declare global {
  interface Window {
    mapkit?: MapKit;
    surfMapKitLoaded?: () => void;
  }
}

// Initialization belongs to the page. Strict Mode and switching views can mount many atlases.
let loading: Promise<MapKit> | undefined;
let unavailable = false;
function disable() {
  unavailable = true;
}

function loadMapKit(token: string) {
  if (loading) return loading;
  loading = new Promise<MapKit>((resolve, reject) => {
    const script = document.createElement("script");
    const timeout = window.setTimeout(fail, 10000);
    const init = new AbortController();
    function finish() {
      clearTimeout(timeout);
      delete window.surfMapKitLoaded;
      script.remove();
      init.abort();
    }
    function fail() {
      disable();
      finish();
      reject(new Error("MapKit unavailable"));
    }
    window.surfMapKitLoaded = () => {
      const kit = window.mapkit;
      try {
        if (!kit?.Map) return fail();
        const ready = () => {
          finish();
          // A failed refresh invalidates the SDK even between Atlas mounts.
          kit.addEventListener("error", disable, { once: true });
          resolve(kit);
        };
        kit.addEventListener("error", fail, { signal: init.signal });
        kit.addEventListener("configuration-change", ready, { signal: init.signal });
        kit.init({ authorizationCallback: (done) => done(token) });
      } catch {
        fail();
      }
    };
    script.async = true;
    script.crossOrigin = "anonymous";
    script.dataset.callback = "surfMapKitLoaded";
    script.dataset.libraries = "map";
    script.onerror = fail;
    script.src = "https://cdn.apple-mapkit.com/mk/6/mapkit.core.js";
    document.head.appendChild(script);
  });
  return loading;
}

type Point = { x: number; y: number };
type Camera = {
  toggleSatellite: () => void;
  zoom: (factor: number) => void;
  pan: (dx: number, dy: number) => void;
  reset: () => void;
  refresh: () => void;
};

export function useAppleMap(
  list: { spot: { id: string; lat: number; lon: number } }[],
  region: Region,
  width: number,
  height: number,
  inset = false,
  enabled = true,
) {
  const host = useRef<HTMLDivElement>(null);
  const camera = useRef<Camera | null>(null);
  const [view, setView] = useState<{ points: Map<string, Point>; satellite: boolean }>();
  const initialRegion = useEffectEvent(() => region);
  const project = useEffectEvent((map: AppleMap, element: HTMLElement) => {
    // MapKit returns document coordinates, including scroll. Pins live inside #canvas.
    const { left, top } = element.getBoundingClientRect();
    const projected = new Map<string, Point>();
    for (const { spot } of list) {
      const { lat, lon } = mapPin(spot);
      const point = map.convertCoordinateToPointOnPage({ latitude: lat, longitude: lon });
      const x = point.x - left - window.scrollX;
      const y = point.y - top - window.scrollY;
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid map position");
      projected.set(spot.id, { x, y });
    }
    setView({ points: projected, satellite: map.mapType === "satellite" });
  });

  useEffect(() => {
    const element = host.current;
    const { domain, token } = mapkitConfig();
    if (
      !enabled ||
      unavailable ||
      !element ||
      !token ||
      domain !== location.hostname
    )
      return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let map: AppleMap | undefined;
    let frame = 0;
    function dispose() {
      if (signal.aborted) return;
      lifetime.abort();
      camera.current = null;
      cancelAnimationFrame(frame);
      try {
        map?.destroy();
      } catch {
        // A broken renderer must not prevent the local atlas from returning.
      }
      element?.replaceChildren();
    }
    function fallback() {
      disable();
      setView(undefined);
      dispose();
    }
    function update(change?: (map: AppleMap) => void) {
      if (!map || signal.aborted || !element) return;
      try {
        change?.(map);
        if (!signal.aborted) project(map, element);
      } catch {
        fallback();
      }
    }
    // MapKit reports the edges of a gesture. Track the intervening frames, including inertia.
    function start() {
      if (frame || signal.aborted) return;
      function tick() {
        frame = requestAnimationFrame(tick);
        update();
      }
      frame = requestAnimationFrame(tick);
    }
    function end() {
      cancelAnimationFrame(frame);
      frame = 0;
      update();
    }
    loadMapKit(token)
      .then((kit) => {
        if (signal.aborted || unavailable) return;
        kit.addEventListener("error", fallback, { signal });
        map = new kit.Map(element, {
          region: initialRegion(),
          isRotationEnabled: false,
          showsZoomControl: false,
          showsMapTypeControl: false,
          isScrollEnabled: !inset,
          isZoomEnabled: !inset,
        });
        if (inset) map.mapType = "satellite";
        map.addEventListener("error", fallback, { signal });
        map.addEventListener("region-change-start", start, { signal });
        map.addEventListener("region-change-end", end, { signal });
        camera.current = {
          toggleSatellite: () =>
            update((m) => {
              m.mapType = m.mapType === "satellite" ? "standard" : "satellite";
            }),
          refresh: () => update(),
          reset: () =>
            update((m) => {
              m.region = initialRegion();
            }),
          zoom: (factor) =>
            update((m) => {
              m.cameraDistance /= factor;
            }),
          pan: (dx, dy) =>
            update((m) => {
              const center = m.convertCoordinateToPointOnPage(m.center);
              center.x -= dx;
              center.y -= dy;
              m.center = m.convertPointOnPageToCoordinate(center);
            }),
        };
        update();
      })
      .catch(() => {
        if (!signal.aborted) fallback();
      });
    return dispose;
  }, []);
  useEffect(() => {
    camera.current?.refresh();
  }, [list, width, height]);
  return { host, points: view?.points, satellite: view?.satellite, camera };
}
