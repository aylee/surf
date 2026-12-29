"""Build the offline 2000–2024 power reference from public CDIP MOP reconstructions."""

import hashlib
import json
import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import netCDF4
import numpy as np

from .cdip import CDIP_OPENDAP_ROOT

WEB = Path(__file__).resolve().parents[4] / "apps/web"
PACIFIC = ZoneInfo("America/Los_Angeles")
FIRST = int(datetime(2000, 1, 1, tzinfo=PACIFIC).timestamp())
STOP = int(datetime(2025, 1, 1, tzinfo=PACIFIC).timestamp())
HOURS = np.arange(FIRST, STOP, 3600)
G = 9.80665
CENTERS = [.04, .045, .05, .055, .06, .065, .07, .075, .0813, .09, .1, .11,
           .1225, .14, .16, .18, .2075, .25, .3125, .4]
WIDTHS = [.005] * 8 + [.0075, .01, .01, .01, .015, .02, .02, .02, .0325, .05, .075, .1]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def hourly_power(data, depth):
    """Use full-grid Hs for QC, then integrate only the forecast frequency range."""
    f = data["waveFrequency"]
    widths = data["waveBandwidth"]
    edges = data["waveFrequencyBounds"]
    require(
        f.shape == widths.shape == (20,) and edges.shape == (20, 2)
        and np.allclose(f, CENTERS, rtol=0, atol=1e-7)
        and np.allclose(widths, WIDTHS, rtol=0, atol=1e-7)
        and np.allclose(edges[:, 1] - edges[:, 0], widths, rtol=0, atol=1e-7)
        and np.allclose(edges.mean(axis=1), f, rtol=0, atol=1e-7)
        and np.all(data["waveFrequencyFlagPrimary"] == 1)
        and np.all(data["waveFrequencyFlagSecondary"] == 0), "unexpected hindcast grid",
    )
    density = data["waveEnergyDensity"]
    coverage = data["waveModelBinInputCoverage"]
    hs = data["waveHs"]
    valid = (
        (data["waveFlagPrimary"] == 1) & (data["waveFlagSecondary"] == 0)
        & np.all((coverage > 0) & (coverage <= 1), axis=1)
        & np.all(np.isfinite(density) & (density >= 0), axis=1) & (hs > 0)
        & (abs(4 * np.sqrt(np.maximum(0, density @ widths)) - hs) <= 1e-4)
    )
    # Same finite-depth dispersion relation and group speed as wavePowerCalculator.
    omega = 2 * np.pi * f
    k = omega**2 / G
    for _ in range(12):
        tanh = np.tanh(k * depth)
        k -= (G * k * tanh - omega**2) / (G * (tanh + k * depth * (1 - tanh**2)))
    require(np.allclose(G * k * np.tanh(k * depth), omega**2, atol=1e-12, rtol=0), "dispersion")
    group_speed = .5 * omega / k * (1 + 2 * k * depth / np.sinh(2 * k * depth))
    # Keep the measured width of the overlap, never fill gaps between CDIP bands.
    overlap = np.maximum(0, np.minimum(edges[:, 1], .255) - np.maximum(edges[:, 0], .0375))
    power = density @ (overlap * group_speed * (1025 * G / 1000))
    return np.where(valid & np.isfinite(power) & (power > 0), power, np.nan)


def cutoffs(power, year):
    valid = np.isfinite(power)
    n = int(valid.sum())
    expected = np.bincount(year, minlength=25)
    counts = np.bincount(year[valid], minlength=25)
    if n < len(power) * .9 or np.count_nonzero((expected > 0) & (counts >= expected * .9)) < 20:
        return None
    # P is round-half-up(100 * count(history <= P_live) / n). The first
    # order statistic reaching each half-percent boundary suffices, even for ties.
    indexes = (np.arange(1, 200, 2) * n - 1) // 200
    cuts = np.sort(power[valid])[indexes]
    # Live kW/m has six significant digits. Round UP so a cutoff just above
    # a possible forecast never gets counted as a tie at that forecast.
    scale = 10.0 ** (5 - np.floor(np.log10(cuts)))
    return {"samples": n, "limits": (np.ceil(cuts * scale) / scale).tolist()}


def read_point(key, point):
    url = f"{CDIP_OPENDAP_ROOT}cdip/model/MOP_alongshore/{key}_hindcast.nc"
    require(re.fullmatch(r"[A-Z]{2}\d{3}", key) and point["sourceUrl"] == url + ".das", "source")
    with netCDF4.Dataset(url) as ds:
        require(ds.MOP_output_site_definitions == key
                and ds.MOP_initialization_file == "norcal_alongshore_hindcast.INPUT"
                and ds.date_modified == point["sourceIssuedAt"].replace(".000Z", "Z"), "source revision")
        for field, value in [("metaLatitude", "lat"), ("metaLongitude", "lon"), ("metaWaterDepth", "waterDepthM")]:
            require(ds[field].shape == () and abs(float(ds[field][...]) - point[value]) < 1e-5, field)
        for field, unit in {
            "waveTime": "seconds since 1970-01-01 00:00:00 UTC", "waveHs": "meter",
            "waveFrequency": "hertz", "waveBandwidth": "hertz", "metaWaterDepth": "meter",
            "waveEnergyDensity": "meter^2 second",
        }.items():
            require(ds[field].units == unit, field)
        require(ds["waveEnergyDensity"].standard_name == "sea_surface_wave_variance_spectral_density"
                and ds["waveModelBinInputCoverage"].long_name == "weighted frequency bin input data coverage",
                "spectral metadata")
        for name in ("wave", "waveFrequency"):
            for suffix, flag, label in [("Primary", 1, "good"), ("Secondary", 0, "unspecified")]:
                v = ds[name + "Flag" + suffix]
                require(v.flag_values[0] == flag and v.flag_meanings.split()[0] == label, name + suffix)
        ds.set_auto_maskandscale(False)
        time = ds["waveTime"]
        require(time.dimensions == ("waveTime",) and len(HOURS) <= time.size <= 30 * 366 * 24
                and not ({"scale_factor", "add_offset"} & set(time.ncattrs())), "time axis")
        times = time[:]
        rows = slice(np.searchsorted(times, FIRST), np.searchsorted(times, STOP))
        require(np.array_equal(times[rows], HOURS), "missing or shifted hour")
        data = {}
        digest = hashlib.sha256()
        frequency = ("waveFrequency",)
        hourly = ("waveTime",)
        require(len(ds.dimensions["waveFrequency"]) == len(CENTERS)
                and len(ds.dimensions["metaBoundsCount"]) == 2, "frequency axes")
        for name, axes in {
            "waveFrequency": frequency, "waveFrequencyBounds": frequency + ("metaBoundsCount",),
            "waveBandwidth": frequency, "waveFrequencyFlagPrimary": frequency,
            "waveFrequencyFlagSecondary": frequency, "waveFlagPrimary": hourly,
            "waveFlagSecondary": hourly, "waveHs": hourly,
            "waveEnergyDensity": hourly + frequency, "waveModelBinInputCoverage": hourly + frequency,
        }.items():
            v = ds[name]
            require(v.dimensions == axes and not ({"scale_factor", "add_offset"} & set(v.ncattrs()))
                    and all(v.getncattr(k) < 0 for k in ("missing_value", "_FillValue") if k in v.ncattrs()), name)
            arr = v[rows if axes[0] == "waveTime" else slice(None)].astype("<f8")
            data[name] = arr
            digest.update(arr.tobytes())
        print(key, ds.uuid, digest.hexdigest())
        return hourly_power(data, point["waterDepthM"])


def main():
    archive = json.loads((WEB / "src/coast/climate.json").read_text())
    local = [datetime.fromtimestamp(int(t), PACIFIC) for t in HOURS]
    years = np.array([t.year - 2000 for t in local])
    block = np.array([(t.month - 1) * 4 + t.hour // 6 for t in local])
    groups = [np.flatnonzero(block == i) for i in range(48)]
    result = {}
    for key, point in sorted(archive["points"].items()):
        power = read_point(key, point)
        result[key] = {
            **{k: point[k] for k in ("lat", "lon", "waterDepthM")},
            "blocks": [cutoffs(power[g], years[g]) for g in groups],
        }
    output = WEB / "worker/power-climate.json"
    output.write_text(json.dumps(result, allow_nan=False, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
