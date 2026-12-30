import { SpotProfileSchema, type SpotId, type SpotProfile } from "@surf/contracts";

export type SourceMappingStatus = "verified" | "absent" | "blocked";

export type SourceEvidence = {
  id: string;
  label: string;
  url: string;
  checkedAt: string;
  notes: string;
};

export type ObservedWaveSourceMapping = {
  sourceId: string;
  provider: "NDBC" | "CDIP";
  capability: "observed_wave";
  stationId: string;
  name: string;
  lat: number;
  lon: number;
  role: "primary" | "secondary" | "validation";
  evidence: SourceEvidence[];
  notes: string;
};

export type CdipMopSourceMapping = {
  sourceId: "cdip:mop-forecast";
  provider: "CDIP/MOP";
  capability: "forecast_wave_nearshore";
  coverageStatus: SourceMappingStatus;
  dataAccessStatus: SourceMappingStatus;
  modelRegion: "sf" | "nocal";
  modelPoint: {
    id: string;
    lat: number;
    lon: number;
    waterDepthM: number;
    shoreNormalDeg: number;
    forecastAsciiUrl: string;
    forecastDasUrl: string;
    forecastFileUrl: string;
    /** 1 until a fitted evaluation supports another factor. Say what is unmeasured in `notes`. */
    nearshoreHeightScale: number;
    relationship: "direct_nearshore_point" | "outside_cove_approach_proxy";
  } | null;
  observedStationIds: string[];
  evidence: SourceEvidence[];
  notes: string;
};

export type CoopsTideSourceMapping = {
  capability: "tide";
  stationId: string;
  name: string;
  lat: number;
  lon: number;
  predictionVerified: boolean;
  localSubordinateStation?: {
    stationId: string;
    name: string;
    lat: number;
    lon: number;
    referenceStationId: string;
    supportedPredictionInterval: "hilo_only";
    evidence: SourceEvidence[];
    notes: string;
  };
  evidence: SourceEvidence[];
  notes: string;
};

export type NwsWaveGridSourceMapping = {
  sourceId: "nws:mtr-grid-wave";
  provider: "NOAA/NWS MTR";
  capability: "forecast_wave_nearshore";
  office: "MTR";
  gridX: number;
  gridY: number;
  lookupPoint: {
    lat: number;
    lon: number;
  };
  forecastZone: "PZZ530" | "PZZ535" | "PZZ545";
  coverageStatus: "verified" | "absent";
  forecastGridData: string;
  /**
   * Multiplies modeled height; it is not a second measurement. 1 until a fitted
   * evaluation supports another factor. Say what is unmeasured in `notes`.
   */
  breakingHeightScale: number;
  evidence: SourceEvidence[];
  notes: string;
};

export type SpotSourceMap = {
  observedWave: ObservedWaveSourceMapping[];
  cdipMop: CdipMopSourceMapping;
  coopsTide: CoopsTideSourceMapping;
  nwsWaveGrid: NwsWaveGridSourceMapping;
};

export type NorcalSpotProfile = SpotProfile & {
  sourceMap: SpotSourceMap;
  localLimit?: string;
};

function localGuidance(localLimit: string) {
  return { localLimit, notes: `${localLimit} Swell, wind and tide preferences are uncalibrated.` };
}

const checkedAt = "2026-07-08";
const expansionCheckedAt = "2026-08-09";
const sanMateoCheckedAt = "2026-12-21";

const evidence = {
  ndbc46026: {
    id: "ndbc-46026",
    label: "NDBC 46026 San Francisco",
    url: "https://www.ndbc.noaa.gov/station_page.php?station=46026",
    checkedAt,
    notes: "San Francisco buoy, 18 NM west of San Francisco, reporting wave observations."
  },
  ndbc46013: {
    id: "ndbc-46013",
    label: "NDBC 46013 Bodega Bay",
    url: "https://www.ndbc.noaa.gov/station_page.php?station=46013",
    checkedAt,
    notes: "Bodega Bay buoy, 48 NM northwest of San Francisco, useful north-of-region reference."
  },
  ndbc46012: {
    id: "ndbc-46012",
    label: "NDBC 46012 Half Moon Bay",
    url: "https://www.ndbc.noaa.gov/station_page.php?station=46012",
    checkedAt,
    notes: "Half Moon Bay buoy, 24 NM south-southwest of San Francisco, useful Pacifica/HMB reference."
  },
  ndbc46042: {
    id: "ndbc-46042",
    label: "NDBC 46042 Monterey",
    url: "https://www.ndbc.noaa.gov/station_page.php?station=46042",
    checkedAt: expansionCheckedAt,
    notes: "Active deep-water Monterey buoy, 27 NM west-northwest of Monterey, used as regional offshore context for Santa Cruz."
  },
  ndbc46236: {
    id: "ndbc-46236",
    label: "NDBC 46236 Monterey Canyon Outer",
    url: "https://www.ndbc.noaa.gov/station_page.php?station=46236",
    checkedAt: expansionCheckedAt,
    notes: "Active CDIP 156 / NDBC 46236 wave buoy in outer Monterey Canyon, used as regional Monterey Bay context."
  },
  ndbc46269: {
    id: "ndbc-46269",
    label: "NDBC 46269 Point Santa Cruz",
    url: "https://www.ndbc.noaa.gov/station_page.php?station=46269",
    checkedAt: expansionCheckedAt,
    notes: "CDIP 254 / NDBC 46269 is the closest named Point Santa Cruz buoy, but NDBC reports no current observations; it is validation evidence only."
  },
  cdip142: {
    id: "cdip-142",
    label: "CDIP 142 San Francisco Bar",
    url: "https://cdip.ucsd.edu/m/products/?stn=142p1",
    checkedAt,
    notes: "San Francisco Bar station, CDIP station 142 / NDBC WMO 46237."
  },
  cdip029: {
    id: "cdip-029",
    label: "CDIP 029 Point Reyes",
    url: "https://cdip.ucsd.edu/m/products/?stn=029p1",
    checkedAt,
    notes: "Point Reyes station, CDIP station 029 / NDBC WMO 46214."
  },
  cdipSfModel: {
    id: "cdip-sf-model",
    label: "CDIP San Francisco swell model",
    url: "https://cdip.ucsd.edu/m/nowcast/?lat=38&lon=-123&wave_model=sf&z=9",
    checkedAt,
    notes: "Public model page shows San Francisco regional coverage, but live run listings were stale when checked."
  },
  cdipMopIntro: {
    id: "cdip-mop-intro",
    label: "CDIP MOP introduction",
    url: "https://cdip.ucsd.edu/documents/index/product_docs/mops/mop_intro.html",
    checkedAt,
    notes: "Public MOP docs describe alongshore sea and swell predictions north of Point Conception and say to contact CDIP for model predictions."
  },
  cdipMopForecast: {
    id: "cdip-mop-public-forecast",
    label: "CDIP MOP public per-point forecast",
    url: "https://thredds.cdip.ucsd.edu/thredds/catalog/cdip/model/MOP_alongshore/catalog.html",
    checkedAt: "2026-07-09",
    notes: "Public THREDDS exposes per-point forecast NetCDF files and constrained OPeNDAP ASCII responses. Exact point metadata and five bulk forecast variables were verified live."
  },
  cdipMopMarin: {
    id: "cdip-mop-marin",
    label: "CDIP MOP Marin County transects",
    url: "https://cdip.ucsd.edu/mops/?xitem=countymap&moplist=Marin_County",
    checkedAt: expansionCheckedAt,
    notes: "Official transect map places MA048's shoreline endpoint at Rodeo Beach; the public forecast file reports a 15 m modeled point and 223.72 degree shore normal."
  },
  cdipMopSantaCruz: {
    id: "cdip-mop-santa-cruz",
    label: "CDIP MOP Santa Cruz County locations",
    url: "https://cdip.ucsd.edu/mops/?xitem=mlmap&moplist=Santa_Cruz_County",
    checkedAt: expansionCheckedAt,
    notes: "Official location map names SC117 as Pleasure Point and SC149 as Steamer Lane; no distinct Cowell's or Jack's/38th named output point is published."
  },
  cdipFortPoint: {
    id: "cdip-fort-point",
    label: "CDIP MOP at the Golden Gate",
    url: "https://cdip.ucsd.edu/mops/?xitem=info&mop=SF070",
    checkedAt: "2026-12-29",
    notes: "The 9.98 m point lies on the short transect at the bridge. SF071 sits farther inside the bay."
  },
  surfersBeach: {
    id: "surfers-beach-monitoring",
    label: "San Mateo County Harbor District Surfers Beach monitoring plan",
    url: "https://www.smharbor.com/files/2156be7b8/2025_05_22_Item_G2_Att_2_Surfers%2BBeach%2BMonitoring%2BPlan.pdf#page=13",
    checkedAt: "2026-12-29",
    notes: "The east breakwater reflects waves along Surfers Beach."
  },
  mavericksReef: {
    id: "usgs-mavericks",
    label: "USGS California State Waters Map Series, offshore of Half Moon Bay",
    url: "https://pubs.usgs.gov/of/2014/1214/",
    checkedAt: "2026-12-29",
    notes: "The submerged bedrock off Pillar Point focuses waves at Mavericks."
  },
  cdipMopSanMateo: {
    id: "cdip-mop-san-mateo",
    label: "CDIP MOP San Mateo County transects",
    url: "https://cdip.ucsd.edu/mops/?xitem=countymap&moplist=San_Mateo_County",
    checkedAt: sanMateoCheckedAt,
    notes: "Official transects and named locations identify SM337 at Montara, SM265 at Poplar, and SM141 at Pescadero. Per-point forecast metadata confirms the modeled coordinates, depths, and shore normals."
  },
  cdipPacificaAndPillarPoint: {
    id: "cdip-pacifica-pillar-point",
    label: "CDIP MOP points off Pacifica and Pillar Point",
    url: "https://cdip.ucsd.edu/mops/?xitem=mlmap&moplist=San_Mateo_County",
    checkedAt: "2026-12-29",
    notes: "SM406 and SM391 lie off Sharp Park and Rockaway. SM305 is off the reef at Mavericks and SM290 samples the approach south of the jetty."
  },
  montaraStateBeach: {
    id: "montara-state-beach",
    label: "California State Parks Montara State Beach",
    url: "https://www.parks.ca.gov/?page_id=532",
    checkedAt: sanMateoCheckedAt,
    notes: "Identifies the sandy, west-facing beach and its two bluff access points on Highway 1."
  },
  poplarBeach: {
    id: "half-moon-bay-poplar-beach",
    label: "Half Moon Bay Poplar Beach",
    url: "https://www.halfmoonbay.gov/1115/Beaches",
    checkedAt: sanMateoCheckedAt,
    notes: "The City identifies Poplar Beach at the western end of Poplar Street. The reference pin represents its north beach segment, near the SM265 shore transect."
  },
  pescaderoStateBeach: {
    id: "pescadero-state-beach",
    label: "California State Parks Pescadero State Beach",
    url: "https://www.parks.ca.gov/?page_id=522",
    checkedAt: sanMateoCheckedAt,
    notes: "Identifies the sandy ocean beach north of the rocky tidal zone. The reference pin is on the ocean side of the marsh at the SM141 shore transect."
  },
  coops9414290: {
    id: "coops-9414290",
    label: "CO-OPS 9414290 San Francisco",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9414290.json",
    checkedAt,
    notes: "San Francisco tide station; public prediction endpoint returned hilo tide predictions."
  },
  coops9414275: {
    id: "coops-9414275",
    label: "CO-OPS 9414275 Ocean Beach, outer coast",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9414275.json",
    checkedAt: "2026-12-28",
    notes: "NOAA lists San Francisco as the reference. Only high and low predictions are available."
  },
  coops9414131: {
    id: "coops-9414131",
    label: "CO-OPS 9414131 Pillar Point Harbor",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9414131.json",
    checkedAt: sanMateoCheckedAt,
    notes: "Pillar Point Harbor harmonic tide station; the public prediction endpoint returned both hourly and official high/low MLLW predictions."
  },
  coops9414958: {
    id: "coops-9414958",
    label: "CO-OPS 9414958 Bolinas, Bolinas Lagoon",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9414958.json",
    checkedAt,
    notes: "Bolinas Lagoon tide station; public prediction endpoint returned hilo tide predictions."
  },
  coops9413450: {
    id: "coops-9413450",
    label: "CO-OPS 9413450 Monterey",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9413450.json",
    checkedAt: expansionCheckedAt,
    notes: "Monterey is the CO-OPS reference station for Santa Cruz subordinate station 9413745 and returns both hourly and high/low MLLW predictions."
  },
  coops9413745: {
    id: "coops-9413745",
    label: "CO-OPS 9413745 Santa Cruz, Monterey Bay",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9413745.json",
    checkedAt: expansionCheckedAt,
    notes: "Official metadata identifies 9413745 as a subordinate station referenced to 9413450; the Data API returned high/low but not hourly MLLW predictions."
  },
  npsRodeoBeach: {
    id: "nps-rodeo-beach",
    label: "NPS Rodeo Beach",
    url: "https://www.nps.gov/places/000/rodeo-beach.htm",
    checkedAt: expansionCheckedAt,
    notes: "Golden Gate National Recreation Area identifies Rodeo Beach beside Fort Cronkhite and describes it as popular with surfers."
  },
  nwsMtrMarineZones: {
    id: "nws-mtr-marine-zones",
    label: "NWS MTR coastal marine zones",
    url: "https://www.weather.gov/marine/mtrmz",
    checkedAt: expansionCheckedAt,
    notes: "MTR defines PZZ545 from Point Reyes to Pigeon Point and PZZ535 for Monterey Bay."
  },
  nwsPoints: {
    id: "nws-points-api",
    label: "NWS points API",
    url: "https://api.weather.gov/points/{lat},{lon}",
    checkedAt: expansionCheckedAt,
    notes: "NWS point metadata was queried for each spot with a surf-v1 user agent."
  }
} satisfies Record<string, SourceEvidence>;

const observedSources = {
  ndbc46237: {
    sourceId: "ndbc-46237",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46237",
    name: "San Francisco Bar",
    lat: 37.788,
    lon: -122.6318,
    role: "primary",
    evidence: [evidence.cdip142],
    notes: "Nearshore San Francisco Bar reference, operated as CDIP 142 and published as NDBC 46237."
  },
  ndbc46026: {
    sourceId: "ndbc-46026",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46026",
    name: "San Francisco",
    lat: 37.75,
    lon: -122.838,
    role: "primary",
    evidence: [evidence.ndbc46026],
    notes: "Closest deep-water NDBC buoy for the San Francisco bar and Ocean Beach."
  },
  ndbc46013: {
    sourceId: "ndbc-46013",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46013",
    name: "Bodega Bay",
    lat: 38.235,
    lon: -123.317,
    role: "secondary",
    evidence: [evidence.ndbc46013],
    notes: "Northwest offshore reference for regional swell validation."
  },
  ndbc46012: {
    sourceId: "ndbc-46012",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46012",
    name: "Half Moon Bay",
    lat: 37.356,
    lon: -122.881,
    role: "secondary",
    evidence: [evidence.ndbc46012],
    notes: "South-of-SF offshore reference, especially useful for Pacifica."
  },
  cdip029: {
    sourceId: "cdip-029",
    provider: "CDIP",
    capability: "observed_wave",
    stationId: "029",
    name: "Point Reyes",
    lat: 37.9415,
    lon: -123.4645,
    role: "validation",
    evidence: [evidence.cdip029],
    notes: "Deep offshore Point Reyes reference for Marin and north swell validation."
  },
  ndbc46042: {
    sourceId: "ndbc-46042",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46042",
    name: "Monterey",
    lat: 36.787,
    lon: -122.408,
    role: "secondary",
    evidence: [evidence.ndbc46042],
    notes: "Active deep-water regional buoy west-northwest of Monterey; not a Santa Cruz break measurement."
  },
  ndbc46236: {
    sourceId: "ndbc-46236",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46236",
    name: "Monterey Canyon Outer",
    lat: 36.759,
    lon: -121.95,
    role: "primary",
    evidence: [evidence.ndbc46236],
    notes: "Active Monterey Bay regional wave context; it does not observe conditions at any Santa Cruz break."
  },
  ndbc46269: {
    sourceId: "ndbc-46269",
    provider: "NDBC",
    capability: "observed_wave",
    stationId: "46269",
    name: "Point Santa Cruz",
    lat: 36.934,
    lon: -122.034,
    role: "validation",
    evidence: [evidence.ndbc46269],
    notes: "Closest named Point Santa Cruz buoy, retained only as historical/validation context because no current reports are available."
  }
} satisfies Record<string, ObservedWaveSourceMapping>;

const CDIP_MOP_BASE = "https://thredds.cdip.ucsd.edu/thredds";

const pacificaObservedSources: ObservedWaveSourceMapping[] = [
  { ...observedSources.ndbc46012, role: "primary" },
  observedSources.ndbc46237,
  observedSources.ndbc46026
];

const sanMateoObservedSources: ObservedWaveSourceMapping[] = [
  {
    ...observedSources.ndbc46012,
    role: "primary",
    notes: "Half Moon Bay offshore buoy is the preferred regional context when fresh."
  },
  {
    ...observedSources.ndbc46026,
    role: "secondary",
    notes: "San Francisco offshore buoy supplies regional backup when 46012 is unavailable or stale."
  }
];

function cdipMop(
  modelRegion: "sf" | "nocal",
  observedStationIds: string[],
  modelPoint: Omit<
    NonNullable<CdipMopSourceMapping["modelPoint"]>,
    "forecastAsciiUrl" | "forecastDasUrl" | "forecastFileUrl"
  > | null,
  notes: string,
  pointEvidence: SourceEvidence[] = []
): CdipMopSourceMapping {
  const pointWithUrls = modelPoint
    ? {
        ...modelPoint,
        forecastAsciiUrl: `${CDIP_MOP_BASE}/dodsC/cdip/model/MOP_alongshore/${modelPoint.id}_forecast.nc.ascii?waveTime,waveHs,waveTp,waveDp,waveDm`,
        forecastDasUrl: `${CDIP_MOP_BASE}/dodsC/cdip/model/MOP_alongshore/${modelPoint.id}_forecast.nc.das`,
        forecastFileUrl: `${CDIP_MOP_BASE}/fileServer/cdip/model/MOP_alongshore/${modelPoint.id}_forecast.nc`
      }
    : null;
  return {
    sourceId: "cdip:mop-forecast",
    provider: "CDIP/MOP",
    capability: "forecast_wave_nearshore",
    coverageStatus: pointWithUrls ? "verified" : "absent",
    dataAccessStatus: "verified",
    modelRegion,
    modelPoint: pointWithUrls,
    observedStationIds,
    evidence: [
      ...(modelRegion === "sf" ? [evidence.cdipSfModel] : []),
      evidence.cdipMopIntro,
      evidence.cdipMopForecast,
      ...pointEvidence
    ],
    notes
  };
}

const coopsTideStations = {
  sanFrancisco: {
    capability: "tide",
    stationId: "9414290",
    name: "San Francisco",
    lat: 37.806305,
    lon: -122.46589,
    predictionVerified: true,
    evidence: [evidence.coops9414290],
    notes: "San Francisco reference for the hourly curve and its high and low predictions."
  },
  pillarPoint: {
    capability: "tide",
    stationId: "9414131",
    name: "Pillar Point Harbor",
    lat: 37.5025,
    lon: -122.48217,
    predictionVerified: true,
    evidence: [evidence.coops9414131],
    notes: "Shared regional tide reference for Linda Mar and the San Mateo pilot; heights and extrema are predictions for Pillar Point Harbor."
  },
  bolinasLagoon: {
    capability: "tide",
    stationId: "9414958",
    name: "Bolinas, Bolinas Lagoon",
    lat: 37.908,
    lon: -122.6785,
    predictionVerified: true,
    evidence: [evidence.coops9414958],
    notes: "Closest verified public tide-prediction station for Stinson and Bolinas."
  },
  monterey: {
    capability: "tide",
    stationId: "9413450",
    name: "Monterey",
    lat: 36.60889,
    lon: -121.89139,
    predictionVerified: true,
    localSubordinateStation: {
      stationId: "9413745",
      name: "Santa Cruz, Monterey Bay",
      lat: 36.9583,
      lon: -122.017,
      referenceStationId: "9413450",
      supportedPredictionInterval: "hilo_only",
      evidence: [evidence.coops9413745],
      notes: "The closer Santa Cruz subordinate station publishes official extrema but not the hourly MLLW series required by the current curve adapter."
    },
    evidence: [evidence.coops9413450, evidence.coops9413745],
    notes: "Monterey supplies the hourly curve. Santa Cruz supplies separate high and low predictions."
  }
} satisfies Record<string, CoopsTideSourceMapping>;

const oceanBeachTide = {
  ...coopsTideStations.sanFrancisco,
  localSubordinateStation: {
    stationId: "9414275",
    name: "Ocean Beach, outer coast",
    lat: 37.775,
    lon: -122.513,
    referenceStationId: "9414290",
    supportedPredictionInterval: "hilo_only",
    evidence: [evidence.coops9414275],
    notes: "High and low predictions for the outer coast, without a continuous series."
  },
  evidence: [evidence.coops9414290, evidence.coops9414275],
  notes: "San Francisco supplies the hourly curve. Ocean Beach supplies separate high and low predictions."
} satisfies CoopsTideSourceMapping;

function nwsWaveGrid(
  input: Omit<
    NwsWaveGridSourceMapping,
    "sourceId" | "provider" | "capability" | "office" | "forecastZone" | "forecastGridData" | "coverageStatus" | "evidence"
  > & Partial<Pick<NwsWaveGridSourceMapping, "forecastZone" | "coverageStatus" | "evidence">>
): NwsWaveGridSourceMapping {
  const { evidence: pointEvidence = [], forecastZone = "PZZ545", ...mapping } = input;
  return {
    sourceId: "nws:mtr-grid-wave",
    provider: "NOAA/NWS MTR",
    capability: "forecast_wave_nearshore",
    office: "MTR",
    forecastZone,
    coverageStatus: "verified",
    forecastGridData: `https://api.weather.gov/gridpoints/MTR/${mapping.gridX},${mapping.gridY}`,
    evidence: [evidence.nwsPoints, evidence.nwsMtrMarineZones, ...pointEvidence],
    ...mapping
  };
}

const norcalSpots: NorcalSpotProfile[] = [
  {
    id: "obsf-north",
    name: "Ocean Beach North",
    aliases: ["OBSF North", "OB North"],
    region: "norcal",
    lat: 37.782,
    lon: -122.514,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 270,
    bestSwellDeg: { minDeg: 280, maxDeg: 310 },
    workableSwellDeg: { minDeg: 240, maxDeg: 330 },
    bestPeriodSec: { min: 11, max: 18 },
    bestTideFt: { min: 0.5, max: 4.5 },
    offshoreWindFromDeg: { minDeg: 45, maxDeg: 140 },
    maxGoodWindKt: 8,
    maxOkWindKt: 15,
    notes: "Exposed SF beachbreak. Cold-start prior favors clean wind and moderate tides.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46237,
        observedSources.ndbc46026,
        observedSources.ndbc46013,
        { ...observedSources.ndbc46012, role: "validation" }
      ],
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SF043",
          lat: 37.7839,
          lon: -122.51468,
          waterDepthM: 10,
          shoreNormalDeg: 305.41,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SF043 is the verified public 10 m MOP point at Ocean Beach North. Its Hs is modeled nearshore significant wave height, not breaking-wave face height."
      ),
      coopsTide: oceanBeachTide,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 81,
        gridY: 106,
        lookupPoint: { lat: 37.782, lon: -122.514 },
        breakingHeightScale: 1,
        notes: "Verified coastal-marine grid at the Ocean Beach North point; raw significant height is used without a spot reduction."
      })
    }
  },
  {
    id: "obsf-central",
    name: "Ocean Beach Central",
    aliases: ["OBSF Central", "OB Central"],
    region: "norcal",
    lat: 37.759,
    lon: -122.51,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 270,
    bestSwellDeg: { minDeg: 275, maxDeg: 310 },
    workableSwellDeg: { minDeg: 235, maxDeg: 330 },
    bestPeriodSec: { min: 10, max: 17 },
    bestTideFt: { min: 1.0, max: 5.0 },
    offshoreWindFromDeg: { minDeg: 45, maxDeg: 140 },
    maxGoodWindKt: 8,
    maxOkWindKt: 15,
    notes: "Primary v1 OBSF reference spot.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46237,
        observedSources.ndbc46026,
        observedSources.ndbc46013,
        { ...observedSources.ndbc46012, role: "validation" }
      ],
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SF029",
          lat: 37.75892,
          lon: -122.52074,
          waterDepthM: 10.01,
          shoreNormalDeg: 265,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SF029 is the verified public 10.01 m MOP point at Ocean Beach Central. Its Hs is modeled nearshore significant wave height, not breaking-wave face height."
      ),
      coopsTide: oceanBeachTide,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 81,
        gridY: 105,
        lookupPoint: { lat: 37.759, lon: -122.53 },
        breakingHeightScale: 1,
        notes: "Verified by an adjacent coastal-marine lookup point on PZZ545; raw significant height is used without a spot reduction."
      })
    }
  },
  {
    id: "obsf-south",
    name: "Ocean Beach South",
    aliases: ["OBSF South", "OB South"],
    region: "norcal",
    lat: 37.735,
    lon: -122.506,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 270,
    bestSwellDeg: { minDeg: 275, maxDeg: 315 },
    workableSwellDeg: { minDeg: 235, maxDeg: 335 },
    bestPeriodSec: { min: 10, max: 17 },
    bestTideFt: { min: 1.0, max: 5.0 },
    offshoreWindFromDeg: { minDeg: 45, maxDeg: 145 },
    maxGoodWindKt: 8,
    maxOkWindKt: 15,
    notes: "Exposed beachbreak; needs local calibration for bars and tide sensitivity.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46237,
        observedSources.ndbc46026,
        observedSources.ndbc46013,
        { ...observedSources.ndbc46012, role: "validation" }
      ],
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SF015",
          lat: 37.73442,
          lon: -122.51637,
          waterDepthM: 10.01,
          shoreNormalDeg: 268.53,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SF015 is the verified public 10.01 m MOP point at Ocean Beach South. Its Hs is modeled nearshore significant wave height, not breaking-wave face height."
      ),
      coopsTide: oceanBeachTide,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 80,
        gridY: 104,
        lookupPoint: { lat: 37.735, lon: -122.53 },
        breakingHeightScale: 1,
        notes: "Verified adjacent PZZ545 marine cell for Ocean Beach South; raw significant height is used without a spot reduction."
      })
    }
  },
  {
    id: "linda-mar",
    name: "Linda Mar / Pacifica",
    aliases: ["Linda Mar", "Pacifica State Beach"],
    region: "norcal",
    lat: 37.594,
    lon: -122.506,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 250,
    bestSwellDeg: { minDeg: 250, maxDeg: 295 },
    workableSwellDeg: { minDeg: 210, maxDeg: 320 },
    bestPeriodSec: { min: 8, max: 15 },
    bestTideFt: { min: 0.5, max: 4.0 },
    offshoreWindFromDeg: { minDeg: 45, maxDeg: 145 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "Protected beginner-friendly beach; smaller swell windows matter.",
    sourceMap: {
      observedWave: pacificaObservedSources,
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SM371",
          lat: 37.59555,
          lon: -122.52342,
          waterDepthM: 15.01,
          shoreNormalDeg: 295.98,
          nearshoreHeightScale: 0.6,
          relationship: "outside_cove_approach_proxy"
        },
        "SM371 is a verified public 15.01 m approach point outside Linda Mar's cove. The explicit 0.60 final cove scale remains a cold-start proxy and must stay visible."
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 79,
        gridY: 98,
        lookupPoint: { lat: 37.594, lon: -122.53 },
        breakingHeightScale: 0.6,
        notes: "Verified adjacent PZZ545 marine cell; cold-start 0.60 scale estimates Linda Mar breaking height from raw coastal-grid height."
      })
    }
  },
  {
    id: "stinson",
    name: "Stinson",
    aliases: ["Stinson Beach"],
    region: "norcal",
    lat: 37.899,
    lon: -122.644,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 225,
    bestSwellDeg: { minDeg: 210, maxDeg: 285 },
    workableSwellDeg: { minDeg: 190, maxDeg: 310 },
    bestPeriodSec: { min: 8, max: 15 },
    bestTideFt: { min: 1.0, max: 5.0 },
    offshoreWindFromDeg: { minDeg: 45, maxDeg: 135 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "More sheltered than OBSF; local transform and tide calibration needed.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46237,
        observedSources.ndbc46013,
        observedSources.ndbc46026,
        observedSources.cdip029
      ],
      cdipMop: cdipMop(
        "sf",
        ["142", "029"],
        {
          id: "MA122",
          lat: 37.88907,
          lon: -122.64715,
          waterDepthM: 15,
          shoreNormalDeg: 221.52,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "MA122 is the verified public 15 m MOP point nearest Stinson. Its Hs is modeled nearshore significant wave height, not breaking-wave face height."
      ),
      coopsTide: coopsTideStations.bolinasLagoon,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 78,
        gridY: 112,
        lookupPoint: { lat: 37.899, lon: -122.644 },
        breakingHeightScale: 0.55,
        notes: "Verified PZZ545 coastal-marine grid; cold-start 0.55 scale represents Stinson sheltering."
      })
    }
  },
  {
    id: "bolinas",
    name: "Bolinas — Wharf/Brighton",
    aliases: ["Bolinas Wharf", "Brighton Beach"],
    region: "norcal",
    lat: 37.909,
    lon: -122.687,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 215,
    bestSwellDeg: { minDeg: 210, maxDeg: 285 },
    workableSwellDeg: { minDeg: 190, maxDeg: 310 },
    bestPeriodSec: { min: 8, max: 15 },
    bestTideFt: { min: 0.5, max: 4.5 },
    offshoreWindFromDeg: { minDeg: 270, maxDeg: 20 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "Regional Wharf/Brighton-facing Bolinas report. NW/WNW is offshore for the southeast-facing beach; keep wave-height confidence low until a direct nearshore source is resolved.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46237,
        observedSources.ndbc46013,
        observedSources.ndbc46026,
        observedSources.cdip029
      ],
      cdipMop: cdipMop(
        "sf",
        ["142", "029"],
        null,
        "No safe direct MOP point is mapped for Bolinas. Keep the spot uncalibrated on the NWS coastal-grid fallback rather than borrowing Stinson or an offshore Marin point."
      ),
      coopsTide: coopsTideStations.bolinasLagoon,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 75,
        gridY: 113,
        lookupPoint: { lat: 37.909, lon: -122.73 },
        breakingHeightScale: 0.65,
        notes: "First verified PZZ545 marine cell west of Bolinas; land cells 77,113 and 76,113 returned all-zero wave layers. Cold-start scale is 0.65."
      })
    }
  },
  {
    id: "rodeo-beach",
    name: "Rodeo Beach",
    aliases: ["Fort Cronkhite", "Fort Cronkite", "Rodeo Beach — Fort Cronkhite"],
    region: "norcal",
    lat: 37.8305,
    lon: -122.5376,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 224,
    bestSwellDeg: { minDeg: 220, maxDeg: 300 },
    workableSwellDeg: { minDeg: 190, maxDeg: 330 },
    bestPeriodSec: { min: 9, max: 17 },
    bestTideFt: { min: 1, max: 5 },
    offshoreWindFromDeg: { minDeg: 20, maxDeg: 120 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "Exposed Marin Headlands beach at Fort Cronkhite. Geometry and tide preferences are uncalibrated cold-start priors; regional buoys are context, not break measurements.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46237,
        { ...observedSources.ndbc46026, role: "secondary" },
        observedSources.ndbc46013,
        observedSources.cdip029
      ],
      cdipMop: cdipMop(
        "nocal",
        ["142", "029"],
        {
          id: "MA048",
          lat: 37.82574,
          lon: -122.54282,
          waterDepthM: 15,
          shoreNormalDeg: 223.72,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "MA048 is the verified public 15 m MOP transect whose shoreline endpoint lands at Rodeo Beach. Its Hs is modeled nearshore significant wave height, not an observation or breaking-wave face height.",
        [evidence.cdipMopMarin, evidence.npsRodeoBeach]
      ),
      coopsTide: coopsTideStations.sanFrancisco,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 81,
        gridY: 108,
        lookupPoint: { lat: 37.826, lon: -122.543 },
        forecastZone: "PZZ545",
        breakingHeightScale: 1,
        notes: "Verified nonzero MTR marine wave cell in PZZ545 at the MA048 approach point; raw significant height is retained without a spot reduction."
      })
    }
  },
  {
    id: "steamer-lane",
    name: "Steamer Lane",
    aliases: ["The Lane"],
    region: "norcal",
    lat: 36.9511,
    lon: -122.0264,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 128,
    bestSwellDeg: { minDeg: 190, maxDeg: 300 },
    workableSwellDeg: { minDeg: 170, maxDeg: 320 },
    bestPeriodSec: { min: 10, max: 18 },
    bestTideFt: { min: 0.5, max: 5.5 },
    offshoreWindFromDeg: { minDeg: 285, maxDeg: 60 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "Santa Cruz point/reef report. Break geometry and preferences are uncalibrated cold-start priors; CDIP and buoys remain modeled/regional inputs.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46236,
        observedSources.ndbc46042,
        observedSources.ndbc46269
      ],
      cdipMop: cdipMop(
        "nocal",
        ["254", "156"],
        {
          id: "SC149",
          lat: 36.94873,
          lon: -122.02122,
          waterDepthM: 15,
          shoreNormalDeg: 127.5,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SC149 is CDIP's named public 15 m Steamer Lane MOP point. Its Hs is modeled nearshore significant wave height, not a reef-wave or breaking-face measurement.",
        [evidence.cdipMopSantaCruz]
      ),
      coopsTide: coopsTideStations.monterey,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 91,
        gridY: 66,
        lookupPoint: { lat: 36.949, lon: -122.021 },
        forecastZone: "PZZ535",
        breakingHeightScale: 1,
        notes: "Verified nonzero MTR Monterey Bay marine wave cell at SC149; raw significant height is retained without a spot reduction."
      })
    }
  },
  {
    id: "pleasure-point",
    name: "Pleasure Point",
    aliases: ["The Point"],
    region: "norcal",
    lat: 36.9545,
    lon: -121.9725,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 158,
    bestSwellDeg: { minDeg: 180, maxDeg: 280 },
    workableSwellDeg: { minDeg: 160, maxDeg: 310 },
    bestPeriodSec: { min: 9, max: 18 },
    bestTideFt: { min: 0.5, max: 5 },
    offshoreWindFromDeg: { minDeg: 300, maxDeg: 70 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "Santa Cruz east-side point report. Break geometry and preferences are uncalibrated cold-start priors; regional sources do not resolve individual peaks.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46236,
        observedSources.ndbc46042,
        observedSources.ndbc46269
      ],
      cdipMop: cdipMop(
        "nocal",
        ["254", "156"],
        {
          id: "SC117",
          lat: 36.94633,
          lon: -121.96892,
          waterDepthM: 15,
          shoreNormalDeg: 158,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SC117 is CDIP's named public 15 m Pleasure Point MOP point. Its Hs is modeled nearshore significant wave height, not a peak-specific or breaking-face measurement.",
        [evidence.cdipMopSantaCruz]
      ),
      coopsTide: coopsTideStations.monterey,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 93,
        gridY: 66,
        lookupPoint: { lat: 36.946, lon: -121.969 },
        forecastZone: "PZZ535",
        breakingHeightScale: 1,
        notes: "Verified nonzero MTR Monterey Bay marine wave cell at SC117; raw significant height is retained without a spot reduction."
      })
    }
  },
  {
    id: "cowells",
    name: "Cowell's",
    aliases: ["Cowell Beach", "Cowell's Beach"],
    region: "norcal",
    lat: 36.9624,
    lon: -122.0238,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 140,
    bestSwellDeg: { minDeg: 190, maxDeg: 280 },
    workableSwellDeg: { minDeg: 170, maxDeg: 310 },
    bestPeriodSec: { min: 10, max: 18 },
    bestTideFt: { min: 0.5, max: 4.5 },
    offshoreWindFromDeg: { minDeg: 290, maxDeg: 70 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "Protected Santa Cruz cove report. SC149 and the 0.50 cove scale are an explicit uncalibrated approach proxy, never a Cowell's measurement.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46236,
        observedSources.ndbc46042,
        observedSources.ndbc46269
      ],
      cdipMop: cdipMop(
        "nocal",
        ["254", "156"],
        {
          id: "SC149",
          lat: 36.94873,
          lon: -122.02122,
          waterDepthM: 15,
          shoreNormalDeg: 127.5,
          nearshoreHeightScale: 0.5,
          relationship: "outside_cove_approach_proxy"
        },
        "CDIP publishes no distinct Cowell's MOP output. Cowell's transparently shares the named SC149 Steamer Lane 15 m approach Hs with a visible, uncalibrated 0.50 cove scale.",
        [evidence.cdipMopSantaCruz]
      ),
      coopsTide: coopsTideStations.monterey,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 91,
        gridY: 66,
        lookupPoint: { lat: 36.949, lon: -122.021 },
        forecastZone: "PZZ535",
        breakingHeightScale: 0.5,
        notes: "Shared verified SC149-area MTR Monterey Bay cell; the visible 0.50 scale is a cold-start cove proxy, not calibrated Cowell's surf."
      })
    }
  },
  {
    id: "jacks",
    name: "Jack's",
    aliases: ["38th Ave", "38th Avenue", "Jack's / 38th Ave", "Jacks"],
    region: "norcal",
    lat: 36.9616,
    lon: -121.9662,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 165,
    bestSwellDeg: { minDeg: 180, maxDeg: 280 },
    workableSwellDeg: { minDeg: 160, maxDeg: 310 },
    bestPeriodSec: { min: 9, max: 17 },
    bestTideFt: { min: 0.5, max: 5 },
    offshoreWindFromDeg: { minDeg: 300, maxDeg: 70 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    notes: "38th Avenue area report within the broader Pleasure Point coastline. SC117 is a shared uncalibrated approach proxy and does not resolve Jack's from neighboring peaks.",
    sourceMap: {
      observedWave: [
        observedSources.ndbc46236,
        observedSources.ndbc46042,
        observedSources.ndbc46269
      ],
      cdipMop: cdipMop(
        "nocal",
        ["254", "156"],
        {
          id: "SC117",
          lat: 36.94633,
          lon: -121.96892,
          waterDepthM: 15,
          shoreNormalDeg: 158,
          nearshoreHeightScale: 1,
          relationship: "outside_cove_approach_proxy"
        },
        "CDIP publishes no distinct Jack's/38th MOP output. Jack's transparently shares the named SC117 Pleasure Point 15 m approach Hs without an unsupported attenuation factor.",
        [evidence.cdipMopSantaCruz]
      ),
      coopsTide: coopsTideStations.monterey,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 93,
        gridY: 66,
        lookupPoint: { lat: 36.946, lon: -121.969 },
        forecastZone: "PZZ535",
        breakingHeightScale: 1,
        notes: "Shared verified SC117-area MTR Monterey Bay cell; no distinct NWS grid or break-scale precision is claimed for Jack's."
      })
    }
  },
  {
    id: "montara",
    name: "Montara State Beach",
    aliases: ["Montara", "Montara Beach"],
    region: "norcal",
    lat: 37.5442,
    lon: -122.5168,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 299,
    bestSwellDeg: { minDeg: 269, maxDeg: 329 },
    workableSwellDeg: { minDeg: 239, maxDeg: 359 },
    bestPeriodSec: { min: 10, max: 18 },
    bestTideFt: { min: 1, max: 5 },
    offshoreWindFromDeg: { minDeg: 74, maxDeg: 164 },
    maxGoodWindKt: 8,
    maxOkWindKt: 15,
    notes: "Uncalibrated exposed beach reference. Shore facing follows the CDIP transect. Tide and wind preferences are cold-start priors.",
    sourceMap: {
      observedWave: sanMateoObservedSources,
      cdipMop: cdipMop(
        "nocal",
        [],
        {
          id: "SM337",
          lat: 37.54602,
          lon: -122.52094,
          waterDepthM: 15.02,
          shoreNormalDeg: 299.01,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SM337 is CDIP's named Montara transect, with modeled Hs at 15.02 m depth. Unity exposure is an uncalibrated baseline.",
        [evidence.cdipMopSanMateo, evidence.montaraStateBeach]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 79,
        gridY: 96,
        lookupPoint: { lat: 37.546, lon: -122.5209 },
        breakingHeightScale: 1,
        notes: "PZZ545 marine cell at SM337 carries nonzero wave guidance. Unity scale is the uncalibrated fallback."
      })
    }
  },
  {
    id: "poplar-beach",
    name: "Poplar Beach",
    aliases: ["Poplar", "Poplar Beach Half Moon Bay"],
    region: "norcal",
    lat: 37.4596,
    lon: -122.4457,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 260,
    bestSwellDeg: { minDeg: 230, maxDeg: 290 },
    workableSwellDeg: { minDeg: 200, maxDeg: 320 },
    bestPeriodSec: { min: 10, max: 18 },
    bestTideFt: { min: 1, max: 5 },
    offshoreWindFromDeg: { minDeg: 35, maxDeg: 125 },
    maxGoodWindKt: 8,
    maxOkWindKt: 15,
    notes: "Uncalibrated north beach reference. The named 15 m model point is offshore in Half Moon Bay and represents this stretch of coast. Tide and wind preferences are cold-start priors.",
    sourceMap: {
      observedWave: sanMateoObservedSources,
      cdipMop: cdipMop(
        "nocal",
        [],
        {
          id: "SM265",
          lat: 37.4604,
          lon: -122.46095,
          waterDepthM: 15,
          shoreNormalDeg: 260.03,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SM265 is CDIP's named Poplar transect. Its 15 m point sits about 1.35 km seaward of the north beach pin. Unity exposure is an uncalibrated baseline.",
        [evidence.cdipMopSanMateo, evidence.poplarBeach]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 80,
        gridY: 92,
        lookupPoint: { lat: 37.4604, lon: -122.461 },
        breakingHeightScale: 1,
        notes: "PZZ545 marine cell at SM265 carries nonzero wave guidance. Wind and alerts use the separate shoreline point."
      })
    }
  },
  {
    id: "pescadero",
    name: "Pescadero State Beach",
    aliases: ["Pescadero", "Pescadero Beach"],
    region: "norcal",
    lat: 37.2657,
    lon: -122.413,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 282.5,
    bestSwellDeg: { minDeg: 252.5, maxDeg: 312.5 },
    workableSwellDeg: { minDeg: 222.5, maxDeg: 342.5 },
    bestPeriodSec: { min: 10, max: 18 },
    bestTideFt: { min: 1, max: 5 },
    offshoreWindFromDeg: { minDeg: 57.5, maxDeg: 147.5 },
    maxGoodWindKt: 8,
    maxOkWindKt: 15,
    notes: "Uncalibrated open beach reference at the SM141 transect. Tide and wind preferences are cold-start priors.",
    sourceMap: {
      observedWave: sanMateoObservedSources,
      cdipMop: cdipMop(
        "nocal",
        [],
        {
          id: "SM141",
          lat: 37.26681,
          lon: -122.41929,
          waterDepthM: 15.02,
          shoreNormalDeg: 282.5,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SM141 is CDIP's named Pescadero transect, with modeled Hs at 15.02 m depth. Unity exposure is an uncalibrated baseline.",
        [evidence.cdipMopSanMateo, evidence.pescaderoStateBeach]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 80,
        gridY: 83,
        lookupPoint: { lat: 37.2668, lon: -122.4193 },
        breakingHeightScale: 1,
        notes: "PZZ545 marine cell at SM141 carries nonzero wave guidance. Pillar Point tides are regional context for this reach."
      })
    }
  },
  // Initial preferences use directions at the modeled point. They are uncalibrated.
  {
    id: "fort-point",
    name: "Fort Point",
    aliases: ["Ft Point", "Ft. Point", "Fort Point San Francisco", "Golden Gate Bridge"],
    region: "norcal",
    lat: 37.8111,
    lon: -122.4777,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 344,
    bestSwellDeg: { minDeg: 270, maxDeg: 320 },
    workableSwellDeg: { minDeg: 230, maxDeg: 355 },
    bestPeriodSec: { min: 9, max: 17 },
    bestTideFt: { min: 0, max: 3.5 },
    offshoreWindFromDeg: { minDeg: 135, maxDeg: 210 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    ...localGuidance("Tide height alone cannot predict the current under the bridge."),
    sourceMap: {
      observedWave: [observedSources.ndbc46237, observedSources.ndbc46026, observedSources.ndbc46013],
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SF070",
          lat: 37.81147,
          lon: -122.47805,
          waterDepthM: 9.98,
          shoreNormalDeg: 344.09,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SF070 samples the approach at the bridge. The inner SF071 site has no valid shore normal. The final wrap and current are unmeasured.",
        [evidence.cdipFortPoint]
      ),
      coopsTide: coopsTideStations.sanFrancisco,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 83,
        gridY: 107,
        lookupPoint: { lat: 37.8115, lon: -122.478 },
        forecastZone: "PZZ530",
        coverageStatus: "absent",
        breakingHeightScale: 1,
        notes: "The bay grid returns all-zero wave heights here. No NWS wave fallback is available. Wind and alerts use the local NWS point."
      })
    }
  },
  {
    id: "rockaway",
    name: "Rockaway Beach",
    aliases: ["Rockaway", "Rockaway Pacifica", "Rockaway Beach Pacifica"],
    region: "norcal",
    lat: 37.6111,
    lon: -122.4978,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 287,
    bestSwellDeg: { minDeg: 260, maxDeg: 305 },
    workableSwellDeg: { minDeg: 215, maxDeg: 330 },
    bestPeriodSec: { min: 9, max: 17 },
    bestTideFt: { min: 0, max: 3.5 },
    offshoreWindFromDeg: { minDeg: 75, maxDeg: 150 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    ...localGuidance("The model samples the approach outside the cove. The headlands can shelter the beach."),
    sourceMap: {
      observedWave: pacificaObservedSources,
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SM391",
          lat: 37.61498,
          lon: -122.5129,
          waterDepthM: 15,
          shoreNormalDeg: 287.22,
          nearshoreHeightScale: 1,
          relationship: "outside_cove_approach_proxy"
        },
        "SM391 samples the approach about 1.4 km from the beach. Shelter in the cove is unmeasured.",
        [evidence.cdipPacificaAndPillarPoint]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 80,
        gridY: 99,
        lookupPoint: { lat: 37.615, lon: -122.5129 },
        breakingHeightScale: 1,
        notes: "The marine grid samples the approach. There is no fitted adjustment for cove shelter."
      })
    }
  },
  {
    id: "sharp-park",
    name: "Sharp Park",
    aliases: ["Sharp Park Beach", "Pacifica Pier", "Sharp Park Pacifica"],
    region: "norcal",
    lat: 37.6331,
    lon: -122.4955,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 270,
    bestSwellDeg: { minDeg: 260, maxDeg: 310 },
    workableSwellDeg: { minDeg: 225, maxDeg: 350 },
    bestPeriodSec: { min: 9, max: 18 },
    bestTideFt: { min: 0, max: 5.5 },
    offshoreWindFromDeg: { minDeg: 45, maxDeg: 135 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    ...localGuidance("Shifting sandbars at Pacifica Pier can change where waves break."),
    sourceMap: {
      observedWave: pacificaObservedSources,
      cdipMop: cdipMop(
        "sf",
        ["142"],
        {
          id: "SM406",
          lat: 37.6356,
          lon: -122.5099,
          waterDepthM: 15,
          shoreNormalDeg: 270,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SM406 is the Pacifica transect off Sharp Park. The effect of moving sandbars on breaking waves is unmeasured.",
        [evidence.cdipPacificaAndPillarPoint]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 80,
        gridY: 100,
        lookupPoint: { lat: 37.6356, lon: -122.5099 },
        breakingHeightScale: 1,
        notes: "The marine grid at SM406 carries wave guidance. Wind comes from a separate point by the pier."
      })
    }
  },
  {
    id: "princeton-jetty",
    name: "Princeton Jetty",
    aliases: ["Surfers Beach", "Surfer's Beach", "Surfer’s Beach", "The Jetty", "Pillar Point Jetty"],
    region: "norcal",
    lat: 37.4998,
    lon: -122.4712,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 240,
    bestSwellDeg: { minDeg: 230, maxDeg: 275 },
    workableSwellDeg: { minDeg: 190, maxDeg: 305 },
    bestPeriodSec: { min: 8, max: 17 },
    bestTideFt: { min: 2, max: 5.5 },
    offshoreWindFromDeg: { minDeg: 20, maxDeg: 110 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    ...localGuidance("The model samples waves 2.3 km from the jetty. Shelter and reflections are unresolved."),
    sourceMap: {
      observedWave: sanMateoObservedSources,
      cdipMop: cdipMop(
        "nocal",
        [],
        {
          id: "SM290",
          lat: 37.47911,
          lon: -122.4735,
          waterDepthM: 15,
          shoreNormalDeg: 184.83,
          nearshoreHeightScale: 1,
          relationship: "outside_cove_approach_proxy"
        },
        "SM290 is an approach proxy south of the harbor. Shelter and reflections at Surfers Beach are unmeasured.",
        [evidence.cdipPacificaAndPillarPoint, evidence.surfersBeach]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 80,
        gridY: 93,
        lookupPoint: { lat: 37.4791, lon: -122.4735 },
        breakingHeightScale: 1,
        notes: "The marine grid covers the approach. No adjustment is fitted for breakwater effects."
      })
    }
  },
  {
    id: "mavericks",
    name: "Mavericks",
    aliases: ["Maverick's", "Maverick’s", "Mavs", "Pillar Point"],
    region: "norcal",
    lat: 37.4915,
    lon: -122.505,
    timezone: "America/Los_Angeles",
    shoreNormalDeg: 221,
    bestSwellDeg: { minDeg: 235, maxDeg: 295 },
    workableSwellDeg: { minDeg: 215, maxDeg: 325 },
    bestPeriodSec: { min: 16, max: 22 },
    bestTideFt: { min: 0, max: 3.5 },
    offshoreWindFromDeg: { minDeg: 30, maxDeg: 105 },
    maxGoodWindKt: 8,
    maxOkWindKt: 14,
    ...localGuidance("The model cannot tell whether Mavericks will break or how large the faces will be."),
    sourceMap: {
      observedWave: sanMateoObservedSources,
      cdipMop: cdipMop(
        "nocal",
        [],
        {
          id: "SM305",
          lat: 37.48944,
          lon: -122.50636,
          waterDepthM: 15.01,
          shoreNormalDeg: 221.01,
          nearshoreHeightScale: 1,
          relationship: "direct_nearshore_point"
        },
        "SM305 is the Mavericks point off the reef. Directions are local to the model point. Reef amplification is unmeasured.",
        [evidence.cdipPacificaAndPillarPoint, evidence.mavericksReef]
      ),
      coopsTide: coopsTideStations.pillarPoint,
      nwsWaveGrid: nwsWaveGrid({
        gridX: 79,
        gridY: 93,
        lookupPoint: { lat: 37.4894, lon: -122.5064 },
        breakingHeightScale: 1,
        notes: "The marine grid cannot resolve the reef. The forecast applies no amplification."
      })
    }
  }
];

export const NORCAL_REFERENCE_CONFIG_VERSION = 2 as const;

function validateNorcalReferenceConfig(spots: NorcalSpotProfile[]): void {
  const seenIds = new Set<string>();

  for (const spot of spots) {
    SpotProfileSchema.parse(spot);

    if (seenIds.has(spot.id)) {
      throw new Error(`Duplicate spot ID in NorCal reference config: ${spot.id}`);
    }
    seenIds.add(spot.id);

    if (spot.region !== "norcal") {
      throw new Error(`NorCal reference spot ${spot.id} has unexpected region ${spot.region}`);
    }
    if (new Set(spot.aliases).size !== spot.aliases.length) {
      throw new Error(`Aliases for ${spot.id} must be unique`);
    }
    const observedStationIds = spot.sourceMap.observedWave.map((source) => source.stationId);
    if (observedStationIds.length === 0 || new Set(observedStationIds).size !== observedStationIds.length) {
      throw new Error(`Observed-wave source order for ${spot.id} must be nonempty and unique`);
    }
  }
}

validateNorcalReferenceConfig(norcalSpots);

/**
 * Versioned reference deployment. It intentionally describes one curated
 * NorCal configuration; it is not a runtime multi-region registry.
 */
export const NORCAL_REFERENCE_CONFIG = Object.freeze({
  schemaVersion: NORCAL_REFERENCE_CONFIG_VERSION,
  id: "norcal-reference-v2",
  region: "norcal" as const,
  spots: norcalSpots
});

export const NORCAL_SPOTS: NorcalSpotProfile[] = NORCAL_REFERENCE_CONFIG.spots;

export function getOperationalObservedWaveSources(
  spot: NorcalSpotProfile
): ObservedWaveSourceMapping[] {
  return spot.sourceMap.observedWave.filter(
    (source) => source.provider === "NDBC" && source.role !== "validation"
  );
}

export function isNorcalSpotId(id: string): id is SpotId {
  return NORCAL_SPOTS.some((spot) => spot.id === id);
}

export function getSpotProfile(id: SpotId): NorcalSpotProfile {
  const spot = NORCAL_SPOTS.find((candidate) => candidate.id === id);
  if (!spot) {
    throw new Error(`Unknown spot: ${id}`);
  }
  return spot;
}

export function getSpotSourceMap(id: SpotId): SpotSourceMap {
  return getSpotProfile(id).sourceMap;
}
