from __future__ import annotations

import pytest

np = pytest.importorskip("numpy")
pytest.importorskip("netCDF4")
from surf_extractor.power_climate import cutoffs, hourly_power


def spectra():
    centers = np.array([.04, .045, .05, .055, .06, .065, .07, .075, .0813, .09, .1, .11,
                        .1225, .14, .16, .18, .2075, .25, .3125, .4])
    widths = np.array([.005] * 8 + [.0075, .01, .01, .01, .015, .02, .02, .02, .0325, .05, .075, .1])
    bins = np.zeros((6, 20))
    bins[:, 17] = 5.0  # .25 variance in a 0.05 Hz cell, of which 0.03 Hz overlaps
    bins[1, 19] = 1.0  # a short wave outside the forecast range still contributes to Hs
    return {
        "waveFrequency": centers,
        "waveBandwidth": widths,
        "waveFrequencyBounds": np.column_stack([centers - widths / 2, centers + widths / 2]),
        "waveFrequencyFlagPrimary": np.ones(20),
        "waveFrequencyFlagSecondary": np.zeros(20),
        "waveFlagPrimary": np.array([1, 1, 4, 1, 1, 1]),
        "waveFlagSecondary": np.array([0, 0, 0, 1, 0, 0]),
        "waveEnergyDensity": bins,
        "waveModelBinInputCoverage": np.ones_like(bins),
        "waveHs": 4 * np.sqrt(bins @ widths),
    }


def test_full_spectrum_quality_before_clipping_to_forecast_support():
    data = spectra()
    data["waveModelBinInputCoverage"][4, 19] = 0
    data["waveHs"][5] = 1
    power = hourly_power(data, 10)
    # 4 s period in 10 m. Approximate d(omega)/dk from an independent dispersion root.
    k = .254714
    omega = lambda x: np.sqrt(9.80665 * x * np.tanh(10 * x))
    speed = (omega(k + 1e-6) - omega(k - 1e-6)) / 2e-6
    assert power[0] == pytest.approx(.03 * 5 * 1025 * 9.80665 * speed / 1000, rel=1e-4)
    assert power[0] == pytest.approx(power[1])
    assert np.isnan(power[2:]).all()
    data["waveFrequencyFlagPrimary"][0] = 9
    with pytest.raises(ValueError, match="grid"):
        hourly_power(data, 10)


def test_rejects_an_internally_consistent_but_shifted_hindcast_band():
    data = spectra()
    data["waveFrequency"][9] += .001
    data["waveFrequencyBounds"][9] += .001
    with pytest.raises(ValueError, match="grid"):
        hourly_power(data, 10)


def test_cutoffs_agree_with_inclusive_empirical_ranks_at_wire_precision():
    values = np.linspace(.101, 42.9909, 4625)
    values[:100] = 1.234564
    years = np.arange(len(values)) % 25
    result = cutoffs(values, years)
    assert result["samples"] == len(values)
    for kw in [.001, 1.23456, 1.23457, 12.15, 90, *result["limits"]]:
        expected = int(100 * np.count_nonzero(values <= kw) / len(values) + .5)
        assert np.searchsorted(result["limits"], kw, side="right") == expected
    values[years < 6] = np.nan
    assert cutoffs(values, years) is None
    assert cutoffs(np.ones(100), np.zeros(100, dtype=int)) is None
