import { fetchSurf } from "../telemetry";
import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronsLeftRight, RotateCw } from "lucide-react";
import { frameTime, paired } from "./camera";
import { imageDataUrl } from "./image";
import "./cam.css";

const project =
  "https://www.usgs.gov/centers/pcmsc/science/using-video-imagery-study-coastal-change-santa-cruz-beaches";
const originals = "https://www.usgs.gov/media/webcams/santa-cruz-cowells-beach";
const date = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
type Photo = { src: string; time: number };
function useView(view: "snapshot" | "exposure") {
  const [image, set] = useState<Photo | null>();
  useEffect(() => {
    const request = new AbortController();
    let active = true;
    const timer = setTimeout(() => request.abort(), 12000);
    // WebKit can reuse an old <img> for a reopened sheet even after the
    // provider replaced it. Each user-initiated check needs a fresh pair.
    async function load() {
      const result = await fetchSurf("camera", "/api/cowells/" + view, {
        cache: "no-store",
        signal: request.signal,
      });
      if (!result.ok || result.headers.get("content-type") !== "image/jpeg")
        throw Error("Camera unavailable");
      const img = new Image();
      img.src = await imageDataUrl(await result.blob());
      await img.decode();
      if (!active) return;
      const time = frameTime(img);
      set(time === null || time > Date.now() + 60000 ? null : { src: img.src, time });
    }
    void load()
      .catch(() => {
        if (active) set(null);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      active = false;
      request.abort();
      clearTimeout(timer);
    };
  }, [view]);
  return image;
}

function Pair() {
  const snap = useView("snapshot");
  const exposure = useView("exposure");
  const snapshot = snap?.time;
  const [split, set] = useState(50);
  const readable = snap != null && snapshot != null;
  const available = readable && exposure != null && paired(snapshot, exposure.time);
  const divider = available ? split : 100;
  return (
    <>
      <p className="captured" role="status">
        {readable ? (
          <>
            Captured{" "}
            <time dateTime={new Date(snapshot).toISOString()}>{date.format(snapshot)}</time>
          </>
        ) : snap === undefined ? (
          "Checking the USGS camera…"
        ) : (
          "No verified photo available"
        )}
      </p>
      {readable && (
        <div className="camstage">
          <div className="camphoto">
            {available && (
              <img
                alt="Ten-minute exposure looking south from the Dream Inn over Cowell’s Beach"
                hidden={divider === 100}
                src={exposure.src}
              />
            )}
            <img
              alt="USGS snapshot of the waves and beach at Cowell’s"
              hidden={divider === 0}
              style={{ clipPath: "inset(0 " + (100 - divider) + "% 0 0)" }}
              src={snap.src}
            />
            {available && (
              <>
                <div
                  aria-hidden="true"
                  className="wipe"
                  style={{ left: divider + "%" }}
                  hidden={divider === 0 || divider === 100}
                >
                  <ChevronsLeftRight size={20} />
                </div>
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={divider}
                  onChange={(e) => set(+e.target.value)}
                  aria-label="Show more of the snapshot"
                  aria-valuetext={
                    divider + "% snapshot, " + (100 - divider) + "% ten-minute average"
                  }
                />
              </>
            )}
          </div>
          {available && (
            <div className="camswitch">
              <button aria-pressed={divider === 100} onClick={() => set(100)}>
                Snapshot
              </button>
              <button aria-pressed={divider > 0 && divider < 100} onClick={() => set(50)}>
                Split
              </button>
              <button aria-pressed={divider === 0} onClick={() => set(0)}>
                10 min avg
              </button>
            </div>
          )}
        </div>
      )}
      {available ? (
        <>
          <h3>Where waves break</h3>
          <p>
            {divider === 100
              ? "The first frame catches a single moment. Try the average to see which lines persist."
              : divider === 0
                ? "Ten minutes of waves in one image."
                : "Drag across the photo. The left side shows one instant and the right averages ten minutes."}{" "}
            {divider !== 100 && "Look for white bands in the average where waves keep breaking."}
          </p>
        </>
      ) : readable ? (
        <p role="status">
          {exposure === undefined
            ? "Checking the exposure…"
            : "The matching exposure is unavailable. Showing the snapshot only."}
        </p>
      ) : snap !== undefined ? (
        <p>
          The camera may be offline or its clock could not be verified. Check the timestamp on the{" "}
          <a href={originals} target="_blank" rel="noreferrer">
            USGS original
          </a>
          .
        </p>
      ) : null}
      <div className="camcredit">
        <a href={project} rel="noreferrer" target="_blank">
          USGS CoastCam <ArrowUpRight size={15} />
        </a>
        <span>Public domain</span>
      </div>
      <p className="camnote">
        USGS samples during daylight. Photos can lag or stay up overnight, regardless of your
        forecast hour. They don’t measure wave height.
      </p>
    </>
  );
}
export default function Cam() {
  const [check, run] = useState(0);
  return (
    <div className="camroom">
      <div className="camtitle">
        <div>
          <div className="eyebrow">Dream Inn · Looking south</div>
          <h2>Cowell’s Beach</h2>
        </div>
        <button aria-label="Check camera again" onClick={() => run((n) => n + 1)}>
          <RotateCw size={18} />
        </button>
      </div>
      <Pair key={check} />
    </div>
  );
}
