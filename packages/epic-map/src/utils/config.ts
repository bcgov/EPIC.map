import type { StyleSpecification } from "maplibre-gl";
import type { MapBasemapStyles, MapExtent } from "@/types";

/**
 * Map configuration: the numbers and URLs the map surface is built from.
 */

/**
 * British Columbia, as `[west, south, east, north]`. The same box as
 * BC_EXTENT in map-api, which refuses an imported layer with nothing inside it.
 */
export const BC_EXTENT: MapExtent = [-139.1, 48.2, -114.0, 60.1];

/**
 * The default view: the whole province, and deliberately an extent rather than a center/zoom pair: a
 * fixed zoom shows a different amount of the province in a full-page host than
 * in a sidebar. Fitting bounds puts the whole province on screen at whatever
 * size the host gives the widget. `initialExtent` overrides it.
 */
export const DEFAULT_EXTENT: MapExtent = BC_EXTENT;

/**
 * Where the camera's centre may go, as `[west, south, east, north]`: BC_EXTENT
 * padded by a few degrees so border and offshore projects can still be framed.
 * It bounds the centre only, not the viewport - MapLibre's `maxBounds` would
 * zoom in until the box filled the screen, cropping BC on any viewport whose
 * shape differs from the box's.
 */
export const CENTER_BOUNDS: MapExtent = [-143, 47, -110, 61];

/** Low enough to fit BC in the import preview, the smallest map (~z3.2). */
export const MIN_ZOOM = 3;
export const MAX_ZOOM = 18;

/**
 * Provisional floor for a catalogue layer, until its real one is known.
 *
 * Every BCGW layer publishes the coarsest scale its style draws at, and past
 * that scale openmaps answers a tile request with a blank image rather than an
 * error. Those limits are nothing alike - across the catalogue they run from
 * 1:50,000 to 1:12,000,000, which is zoom 13 down to zoom 5 - so this is only
 * what a layer is gated on for the moment it takes `useLayerMinZooms` to fetch
 * the published figure, which then replaces it.
 *
 * It sits in the middle of that range deliberately: too low and a layer flashes
 * tiles it cannot draw, too high and one that draws at zoom 5 is held back.
 */
export const WMS_MIN_ZOOM = 8;

/**
 * The zoom a layer is really gated on, from what is known of its floor.
 *
 * Three states, and they do not collapse into one another: a number is the
 * layer's published floor, `null` is a layer that declares no limit and so has
 * none, and `undefined` is one whose floor has not arrived yet - which is what
 * the raster is gated on meanwhile, so it is what the rest of the UI has to
 * agree with or it will contradict the map.
 */
export const effectiveMinZoom = (
  minZoom: number | null | undefined,
): number => (minZoom === null ? MIN_ZOOM : (minZoom ?? WMS_MIN_ZOOM));

/**
 * Upper bound handed to `setLayerZoomRange`, which takes both ends at once.
 *
 * A layer is hidden at zooms at or *above* its maxzoom, so this has to sit
 * above the map's MAX_ZOOM rather than on it - otherwise the layer would
 * disappear exactly when fully zoomed in. 24 is MapLibre's own ceiling.
 */
export const WMS_MAX_LAYER_ZOOM = 24;

/**
 * Prefix for every source and layer this widget adds to a style.
 */
export const WIDGET_ID_PREFIX = "epic-";

export type BasemapId = "standard" | "satellite";

export interface Basemap {
  label: string;
  style: string | StyleSpecification;
  thumbnail: string;
}

/**
 * BC Basemap, the provincial basemap: the "without hillshade" item of the BC
 * Data Catalogue's `bc-basemap` dataset. A public ArcGIS Online vector tile
 * service in EPSG:3857, published as a Style Spec v8 document with absolute
 * source, sprite and glyph URLs. No API key. Carries BC Sans and the Aboriginal
 * Sans/Serif faces, so provincial typography and Indigenous place names render
 * as the province publishes them.
 *
 * Licensed "Access Only" - B.C. Crown copyright, consumed live. Do not mirror,
 * proxy or cache the tiles. Attribution is declared in the style itself.
 *
 * The catalogue warns these URLs will change, with the old ones kept for three
 * months. `basemapStyles` is the way out: a host can pass the new URL without
 * waiting for a release of this package.
 */
const BC_BASEMAP_ITEM = "b1624fea73bd46c681fab55be53d96ae";
const BC_BASEMAP_STYLE = `https://www.arcgis.com/sharing/rest/content/items/${BC_BASEMAP_ITEM}/resources/styles/root.json`;
/** The item's own preview image: a real BC Basemap render, not a stand-in. */
const BC_BASEMAP_THUMBNAIL = `https://www.arcgis.com/sharing/rest/content/items/${BC_BASEMAP_ITEM}/info/thumbnail/ago_downloaded.png`;

const ESRI_WORLD_IMAGERY =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

/** z8/84/39 — a single imagery tile over central BC. */
const ESRI_IMAGERY_THUMBNAIL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/8/84/39";

export const BASEMAPS: Record<BasemapId, Basemap> = {
  standard: {
    label: "Standard",
    style: BC_BASEMAP_STYLE,
    thumbnail: BC_BASEMAP_THUMBNAIL,
  },
  satellite: {
    label: "Satellite",
    style: {
      version: 8,
      sources: {
        "esri-world-imagery": {
          type: "raster",
          tiles: [ESRI_WORLD_IMAGERY],
          tileSize: 256,
          maxzoom: 19,
          attribution: "© Esri, Maxar, Earthstar Geographics",
        },
      },
      layers: [
        {
          id: "esri-world-imagery",
          type: "raster",
          source: "esri-world-imagery",
        },
      ],
    },
    thumbnail: ESRI_IMAGERY_THUMBNAIL,
  },
};

export const DEFAULT_BASEMAP: BasemapId = "standard";

export const otherBasemap = (current: BasemapId): BasemapId =>
  current === "standard" ? "satellite" : "standard";

/**
 * A basemap with the host's style substituted, when the host supplied one.
 *
 * Only the style is a host's to replace: the label and thumbnail describe the
 * slot, not the particular service filling it. Returns the original object when
 * there is no override, so callers can compare styles by identity.
 */
export const resolveBasemap = (
  id: BasemapId,
  overrides?: MapBasemapStyles,
): Basemap => {
  const basemap = BASEMAPS[id];
  const style = overrides?.[id];
  return style ? { ...basemap, style } : basemap;
};

/**
 * BC Data Catalogue — the CKAN instance behind catalogue.data.gov.bc.ca.
 *
 * Searched straight from the browser: the endpoint sends
 * `access-control-allow-origin: *` and takes no credentials, so routing it
 * through map-api would add a hop and buy nothing. Note that the WMS
 * GetCapabilities documents on openmaps.gov.bc.ca are NOT CORS-enabled, so a
 * layer's real minimum zoom cannot be read from the browser; reaching it needs
 * a proxy endpoint on map-api.
 */
export const CATALOGUE_SEARCH_URL =
  "https://catalogue.data.gov.bc.ca/api/3/action/package_search";

export const CATALOGUE_DATASET_URL = "https://catalogue.data.gov.bc.ca/dataset";

/** Matching the prototype: enough to fill the panel, few enough to stay fast. */
export const CATALOGUE_SEARCH_ROWS = 15;

/**
 * Two characters before anything is fetched: shorter prefixes match most of the
 * catalogue, so the request costs a round trip to say nothing useful.
 */
export const MIN_CATALOGUE_QUERY_LENGTH = 2;

/** Long enough to skip the keystrokes in the middle of a typed word. */
export const CATALOGUE_SEARCH_DEBOUNCE_MS = 400;

/**
 * Edge, in pixels, of one WMS tile. Also the source's `tileSize`, which is what
 * keeps the ground each tile covers matched to the pixels asked for.
 *
 * 512 rather than the conventional 256 because openmaps speaks HTTP/1.1, so the
 * browser will hold about six connections to it and everything else queues. A
 * 512px tile covers four 256px tiles at the same resolution, which takes a
 * viewport of one layer from ~30 requests to ~12 - measured at 1.13s against
 * 0.43s, and this widget draws up to MAX_VISIBLE_LAYERS of them at once. The
 * bytes go up slightly; the waiting, which is what is felt, does not.
 */
export const WMS_TILE_SIZE_PX = 512;

/**
 * GetMap tiles for one layer at one WMS endpoint, as a MapLibre raster template.
 *
 * EPSG:3857 with a `{bbox-epsg-3857}` placeholder is what MapLibre substitutes
 * per tile; WMS 1.1.1 is used because it takes `SRS`, which openmaps honours.
 */
export const wmsGetMapUrl = (endpoint: string, layerName: string): string =>
  `${endpoint}?` +
  "SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1" +
  `&LAYERS=${layerName}` +
  "&FORMAT=image/png&TRANSPARENT=TRUE" +
  `&WIDTH=${WMS_TILE_SIZE_PX}&HEIGHT=${WMS_TILE_SIZE_PX}&SRS=EPSG:3857` +
  "&BBOX={bbox-epsg-3857}";

/** WMS tiles for a public BCGW object, from its openmaps endpoint. */
export const wmsTileUrl = (objectName: string): string =>
  wmsGetMapUrl(
    `https://openmaps.gov.bc.ca/geo/pub/${objectName}/ows`,
    `pub:${objectName}`,
  );

/**
 * Deepest zoom map-api generates a vector tile for.
 *
 * Above it MapLibre overzooms the tile it already has rather than asking for a
 * deeper one, which is invisible at these stroke widths and is the single
 * biggest lever on how much work a pan costs the server: every zoom past this
 * would otherwise quadruple the tiles in a viewport.
 */
export const LOCAL_TILE_MAX_ZOOM = 12;

/**
 * Tile template for a layer map-api hosts itself.
 *
 * `{z}/{x}/{y}` are MapLibre's own placeholders and are filled in by the
 * renderer, so they must survive unencoded. Unlike `wmsTileUrl` this addresses
 * our own API rather than openmaps, which is why it needs the base URL: the
 * request carries the user's token, added by the map's `transformRequest`.
 */
export const localTileUrl = (
  apiBaseUrl: string,
  objectName: string,
): string =>
  `${apiBaseUrl.replace(/\/$/, "")}/local/layers/${objectName}/tiles/{z}/{x}/{y}`;

/**
 * Characters of a dataset description shown in the panel. The panel is 300px
 * wide and the full record is one link away, so a long description costs more
 * scrolling than it repays.
 */
export const CATALOGUE_DESCRIPTION_LIMIT = 220;

/** Layers arrive fully opaque; the opacity slider starts here. */
export const DEFAULT_LAYER_OPACITY = 100;

/**
 * The line-width slider's bounds. Floored above zero, which draws nothing, and
 * on the step grid below, off which MUI rounds the floor out of reach.
 */
export const MIN_LAYER_LINE_WIDTH = 0.3;
export const MAX_LAYER_LINE_WIDTH = 6;

/** Where the slider starts: the 3pt at 96dpi the .lyrx already strokes. */
export const DEFAULT_LAYER_LINE_WIDTH = 4;

/** One decimal, matching the px the label shows. */
export const LAYER_LINE_WIDTH_STEP = 0.1;

/**
 * How many layers may draw at once. Each one is a raster source refetching
 * tiles on every pan and zoom, so the panel stops well short of the row limit
 * the API enforces on stored layers.
 */
export const MAX_VISIBLE_LAYERS = 15;

/** Mirrors map-api's folder cap, so the panel can stop at it. map-api enforces it. */
export const MAX_FAVOURITE_FOLDERS = 50;

/**
 * Breathing room, in pixels, left around a layer's features when the map is
 * flown to them. Without it a feature lands hard against the panel and the
 * edges of the widget.
 */
export const FOCUS_PADDING_PX = 48;

/**
 * How far in "Zoom in to view" is willing to go. A single point comes back as a
 * zero-width box, which would otherwise resolve to the maximum zoom and leave
 * the user staring at a rooftop with no context.
 */
export const FOCUS_MAX_ZOOM = 14;

/** Long enough to read as travel rather than a cut, short enough not to wait. */
export const FOCUS_FLY_MS = 800;

/**
 * How long to wait before asking again for a layer's floor that would not come.
 */
export const MIN_ZOOM_RETRY_MS = 30_000;

/**
 * Whether a layer's floor sits past the furthest this map will ever zoom.
 *
 * A published scale converts to a zoom of its own, and a handful of the
 * catalogue's finest layers convert past MAX_ZOOM. Such a layer cannot be
 * reached by zooming, so offering "Zoom in to view" for it is offering a button
 * that cannot do what it says - the map travels as far as it goes and the layer
 * still draws nothing.
 */
export const isBeyondMapZoom = (floor: number): boolean => floor > MAX_ZOOM;

/**
 * Blue for the outline a layer is drawn as while it cannot draw itself.
 *
 * `themeBlue70` of the BC design tokens rather than the theme's primary
 * `#013366`: the outline has to read against satellite imagery as well as
 * against the provincial basemap, and the primary navy disappears into both.
 * A constant rather than a theme lookup because it is spent on a WMS request,
 * outside React's tree.
 */
export const OUTLINE_COLOR = "#5595D9";

/** Thin enough not to swallow a small feature, thick enough to see at z4. */
export const OUTLINE_WIDTH_PX = 2;

/** How big a point is drawn, which has no outline of its own to trace. */
export const OUTLINE_POINT_SIZE_PX = 7;

/**
 * A style that draws the layer as its own shapes, stroked and unfilled, at any
 * zoom at all.
 *
 * The scale limit that stops a layer drawing is published in its *style*, not
 * in the data, so handing openmaps a style of our own is what lifts it - and
 * because it is still the warehouse rendering its own geometry, what comes back
 * is the real shape of the thing rather than a box approximating where it is.
 * Verified against openmaps: a GetMap over the whole province returns a fully
 * transparent tile under the published style and the layer's actual outlines
 * under this one.
 *
 * Two rules rather than one because a PointSymbolizer alongside the others
 * would put a circle on every polygon's centroid as well. `ElseFilter` catches
 * everything the first rule did not, which is every geometry that is not a
 * point - and is shorter than spelling out the negation, which matters in
 * something that has to survive being a query parameter.
 */
const shapesSld = (objectName: string, rules: string): string =>
  '<StyledLayerDescriptor xmlns="http://www.opengis.net/sld"' +
  ' xmlns:ogc="http://www.opengis.net/ogc" version="1.0.0">' +
  `<NamedLayer><Name>pub:${objectName}</Name>` +
  `<UserStyle><FeatureTypeStyle>${rules}</FeatureTypeStyle></UserStyle>` +
  "</NamedLayer></StyledLayerDescriptor>";

/** A rule for the geometries whose type matches `pattern`, e.g. `*Point*`. */
const geometryRule = (pattern: string, symbolizers: string): string =>
  '<Rule><ogc:Filter>' +
  '<ogc:PropertyIsLike wildCard="*" singleChar="." escapeChar="!">' +
  '<ogc:Function name="geometryType"><ogc:Function name="geometry"/>' +
  `</ogc:Function><ogc:Literal>${pattern}</ogc:Literal>` +
  "</ogc:PropertyIsLike></ogc:Filter>" +
  `${symbolizers}</Rule>`;

const elseRule = (symbolizers: string): string =>
  `<Rule><ElseFilter/>${symbolizers}</Rule>`;

const sldStroke = (color: string, width: number): string =>
  "<Stroke>" +
  `<CssParameter name="stroke">${color}</CssParameter>` +
  `<CssParameter name="stroke-width">${width}</CssParameter>` +
  "</Stroke>";

const sldFill = (color: string, opacity: number): string =>
  "<Fill>" +
  `<CssParameter name="fill">${color}</CssParameter>` +
  `<CssParameter name="fill-opacity">${opacity}</CssParameter>` +
  "</Fill>";

const sldCircle = (inner: string, size: number): string =>
  "<PointSymbolizer><Graphic><Mark>" +
  `<WellKnownName>circle</WellKnownName>${inner}</Mark>` +
  `<Size>${size}</Size></Graphic></PointSymbolizer>`;

const outlineSld = (objectName: string): string => {
  const stroke = sldStroke(OUTLINE_COLOR, OUTLINE_WIDTH_PX);
  return shapesSld(
    objectName,
    geometryRule("*Point*", sldCircle(stroke, OUTLINE_POINT_SIZE_PX)) +
      elseRule(
        `<PolygonSymbolizer>${stroke}</PolygonSymbolizer>` +
          `<LineSymbolizer>${stroke}</LineSymbolizer>`,
      ),
  );
};

/**
 * WMS tiles of a layer's outline, as a MapLibre raster template.
 *
 * The same request as `wmsTileUrl` with a style attached, so the two sit on the
 * same tile grid and the outline gives way to the layer itself pixel for pixel.
 * Roughly 1.8kB of URL once encoded, which is well inside what a GET carries.
 */
export const outlineTileUrl = (objectName: string): string =>
  `${wmsTileUrl(objectName)}&SLD_BODY=${encodeURIComponent(
    outlineSld(objectName),
  )}`;

/**
 * How long the opacity slider rests before its value is saved. A drag emits a
 * value per pixel of travel; without this each one would be its own PATCH.
 */
export const OPACITY_SAVE_DEBOUNCE_MS = 400;

/**
 * Pixels either side of a click that still count as on a feature. A point or a
 * line is a few pixels wide on screen and nothing wide in the data, so without
 * this it could only be hit by landing on it exactly.
 */
export const METADATA_TOLERANCE_PX = 5;

/**
 * How small a feature may be drawn before "Zoom in to view" is worth offering.
 *
 * A sub-hectare tenure at province scale is a feature the map is technically
 * showing and the user cannot see. Measured on the longer side, so a long thin
 * line is not treated as invisible for being narrow.
 */
export const MIN_FEATURE_PIXELS = 24;

/** A clicked point's answer is worth keeping this long, should it be clicked again. */
export const METADATA_STALE_MS = 60_000;

/**
 * The selected feature: BC gold on a navy casing.
 *
 * Gold is the province's own accent and is nothing like the light blue a
 * layer's outline is drawn in, so the one selected feature cannot be mistaken
 * for the layer around it. The navy casing is what carries it over the pale
 * basemap, where gold alone would wash out; over satellite imagery the gold
 * carries itself.
 */
export const HIGHLIGHT_COLOR = "#FCBA19";
export const HIGHLIGHT_CASING_COLOR = "#013366";
export const HIGHLIGHT_WIDTH_PX = 3;
export const HIGHLIGHT_CASING_WIDTH_PX = 6;
export const HIGHLIGHT_FILL_OPACITY = 0.2;
export const HIGHLIGHT_POINT_SIZE_PX = 12;

/** The measured line or area, gold like every other selected shape. */
export const MEASURE_COLOR = HIGHLIGHT_COLOR;
export const MEASURE_WIDTH_PX = 2;
export const MEASURE_POINT_RADIUS_PX = 5;
/** The segment out to the cursor, dimmer than the placed ones. */
export const MEASURE_PREVIEW_OPACITY = 0.6;
export const MEASURE_FILL_OPACITY = 0.3;
/** The dashed edge back to Point 1 while the shape can close. */
export const MEASURE_CLOSING_COLOR = "rgba(0, 0, 0, 0.5)";

/**
 * Casing first, so the navy stroke is drawn over it. Polygons get a rule of
 * their own because a PolygonSymbolizer closes and fills a line it is handed.
 */
const highlightSld = (objectName: string, color: string): string => {
  // Only gold needs the casing to carry over a pale basemap.
  const casing =
    color === HIGHLIGHT_COLOR
      ? sldStroke(HIGHLIGHT_CASING_COLOR, HIGHLIGHT_CASING_WIDTH_PX)
      : null;
  const stroke = sldStroke(color, HIGHLIGHT_WIDTH_PX);
  const fill = sldFill(color, HIGHLIGHT_FILL_OPACITY);
  const line = (casing ? `<LineSymbolizer>${casing}</LineSymbolizer>` : "") +
    `<LineSymbolizer>${stroke}</LineSymbolizer>`;
  return shapesSld(
    objectName,
    geometryRule(
      "*Point*",
      (casing ? sldCircle(casing, HIGHLIGHT_POINT_SIZE_PX) : "") +
        sldCircle(fill + stroke, HIGHLIGHT_POINT_SIZE_PX),
    ) +
      geometryRule("*Polygon*", `<PolygonSymbolizer>${fill}</PolygonSymbolizer>${line}`) +
      elseRule(line),
  );
};

/**
 * WMS tiles of one feature, drawn in the highlight style.
 *
 * For a feature too heavy for map-api to carry its geometry back: the warehouse
 * draws it by id instead, and the style lifts the layer's scale limit the same
 * way the outline's does.
 */
export const highlightTileUrl = (
  objectName: string,
  featureId: string,
  color: string = HIGHLIGHT_COLOR,
): string =>
  `${wmsTileUrl(objectName)}&FEATUREID=${encodeURIComponent(featureId)}` +
  `&SLD_BODY=${encodeURIComponent(highlightSld(objectName, color))}`;

/**
 * Largest file the panel will take in, in megabytes. The check is client-side
 * so an oversized file is refused before anything reads it.
 */
export const MAX_IMPORT_FILE_MB = 50;

/** The most features an imported layer may hold; map-api refuses more. */
export const MAX_IMPORT_FEATURES = 50_000;

/** The longest an imported layer's name and description may be, as map-api stores them. */
export const MAX_LAYER_NAME_LENGTH = 100;
export const MAX_LAYER_DESCRIPTION_LENGTH = 1000;

/**
 * How long an upload may go without sending a byte before its row says it has
 * stalled. Progress events arrive many times a second while bytes are moving,
 * so this is long enough to ride out a blip and short enough to be honest.
 */
export const UPLOAD_STALL_AFTER_MS = 5000;

/** How often project dots are refreshed; matches map-api's cache of EPIC.Track. */
export const PROJECTS_REFRESH_MS = 5 * 60_000;

/** Width of the project card docked on the map's right edge. */
export const PROJECT_CARD_WIDTH_PX = 360;

/**
 * How long the Type and Region code tables are worth holding. Track caches them
 * for a day at its own end, so asking more often than this cannot return
 * anything newer.
 */
export const FILTER_OPTIONS_STALE_MS = 60 * 60 * 1000;

/**
 * How long the over-map "no matches" message takes to fade. Long enough to read
 * as an appearance rather than a flash, short enough not to lag the filter that
 * caused it. No slide: it sits beside the Layers button, and movement there
 * reads as the button doing something.
 */
export const MAP_MESSAGE_FADE_MS = 150;

/**
 * Width of the Layers button, which is also what the over-map message starts
 * after.
 *
 * Shared rather than measured because the two are in different parts of the
 * tree, and shared rather than estimated because an estimate that ran short
 * would put the message over the button. Applied to the button as a `minWidth`,
 * so it is the real width whenever the label fits inside it - which is what
 * makes the offset exact rather than approximate.
 */
export const LAYERS_BUTTON_WIDTH = "6.25rem";

/** Width of the Select area / Measure bar, which the over-map message stops short of. */
export const MAP_TOOLS_WIDTH = "16.625rem";

/**
 * BC Address Geocoder — the province's public address and place lookup.
 *
 * Queried straight from the browser for the same reason as the catalogue: the
 * endpoint is public, takes no key and no credentials, and sends permissive
 * CORS headers, so routing it through map-api would add a hop and buy nothing.
 *
 * `interpolation=adaptive` is what lets a civic number that is not itself in the
 * address table still resolve, by interpolating along the block it falls in. It
 * is why a search for "1012 Douglas St" comes back for four cities rather than
 * only the one that happens to hold that exact address.
 */
export const GEOCODER_SEARCH_URL =
  "https://geocoder.api.gov.bc.ca/addresses.json";

/** Matching the design: six places fill the dropdown without burying projects. */
export const PLACE_SEARCH_MAX_RESULTS = 6;

/** The same cap on the project half, so neither group crowds out the other. */
export const PROJECT_SEARCH_MAX_RESULTS = 6;

/**
 * Two characters before the geocoder is asked anything. A single letter matches
 * a large share of the province, so the request costs a round trip to say
 * nothing the user can choose between.
 */
export const MIN_PLACE_QUERY_LENGTH = 2;

/** Long enough to skip the keystrokes in the middle of a typed word. */
export const PLACE_SEARCH_DEBOUNCE_MS = 400;

/** Place names do not move. A query typed again within the session is free. */
export const PLACE_SEARCH_STALE_MS = 5 * 60 * 1000;

/**
 * How far the map zooms when a place is chosen, by how precisely it matched.
 *
 * A single zoom for every place cannot work: the same number that frames a
 * building leaves a municipality off the edges of the viewport, and the number
 * that frames a municipality puts a civic address somewhere in the middle
 * distance. `matchPrecision` is the geocoder's own statement of how big the
 * thing it found is, so it is what the camera is driven from.
 */
export const PLACE_ZOOM: Record<string, number> = {
  CIVIC_NUMBER: 16,
  BLOCK: 15,
  STREET: 14,
  LOCALITY: 11,
};

/** Where a place of unstated precision lands: a neighbourhood, with context. */
export const DEFAULT_PLACE_ZOOM = 12;

/**
 * A chosen project is framed at the locality zoom. Track holds one coordinate
 * per project rather than a boundary, so there is no extent to fit - this is
 * close enough to place the project in its region and no closer than the single
 * point can honestly support.
 */
export const PROJECT_ZOOM = 11;

/**
 * How long a check of what the user may read on SGW is trusted. Grants change
 * rarely; an expired session is caught by failing tiles, not by this.
 */
export const SGW_ACCESS_STALE_MS = 30 * 60 * 1000;

/** How soon a failing secured tile may ask SGW again about the same layer. */
export const SGW_RECHECK_MS = 60_000;

/** How often a sign-in window is checked for the session coming back. */
export const SGW_SIGN_IN_POLL_MS = 2_000;

/** How long a sign-in window is waited on before the notice offers it again. */
export const SGW_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

/** Most features one secured layer answers a click with; consultation areas stack deep. */
export const SGW_IDENTIFY_COUNT = 100;
