import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  Box,
  Collapse,
  IconButton,
  Switch,
  Tooltip,
  Typography,
} from "@mui/material";
import DragIndicatorIcon from "@mui/icons-material/DragIndicator";
import CircularProgress from "@mui/material/CircularProgress";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import LoginIcon from "@mui/icons-material/Login";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import RefreshIcon from "@mui/icons-material/Refresh";
import StarIcon from "@mui/icons-material/Star";
import StarBorderIcon from "@mui/icons-material/StarBorder";
import ZoomInIcon from "@mui/icons-material/ZoomIn";
import { useTheme, type Theme } from "@mui/material/styles";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";
import { UNREACHABLE_MESSAGE } from "@/api/useLayerFocus";
import { LINK } from "@/components/Filters/filterTokens";
import HighlightedName from "@/components/Layers/HighlightedName";
import { setLiftedDragImage } from "@/components/Layers/Favourites/dragImage";
import { startFavouriteDrag } from "@/components/Layers/Favourites/favouriteDrag";
import LayerInfo from "@/components/Layers/LayerInfo";
import { useLayers } from "@/components/Layers/LayersContext";
import { useSecuredSession } from "@/components/Layers/SecuredSessionContext";
import { MAX_VISIBLE_LAYERS } from "@/utils/config";
import { isSecuredLayerId } from "@/utils/securedLayers";

const ZOOM_HINT_COLOR = "#8A6A01";

/** Every control in the row shows the same ring, so tabbing is easy to follow. */
export const focusRing = (theme: Theme) => ({
  "&:focus-visible": {
    outline: `2px solid ${theme.palette.primary.main}`,
    outlineOffset: "-2px",
  },
});

/** Star, kebab and chevron: one size and one rounded-square hover in every section. */
export const rowIconButtonSx = (theme: Theme) =>
  ({
    flexShrink: 0,
    padding: "0.25rem",
    borderRadius: `${theme.shape.borderRadius}px`,
    color: theme.palette.text.primary,
    ...focusRing(theme),
  }) as const;

/** A row's kebab menu, so every section's menu looks the same. */
export const rowMenuPaperSx = (theme: Theme) => ({
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: "4px",
  boxShadow: theme.shadows[2],
  backgroundColor: theme.palette.common.white,
});

export const rowMenuItemSx = (theme: Theme) =>
  ({
    gap: "0.375rem",
    minHeight: "auto",
    padding: "0.625rem 1rem",
    fontSize: theme.typography.body2.fontSize,
    "&.Mui-focusVisible": {
      outline: `2px solid ${theme.palette.primary.main}`,
      outlineOffset: "-2px",
    },
  }) as const;

export const rowMenuIconSx = { minWidth: 0, color: "inherit" } as const;

export const toggleSx = (theme: Theme) => ({
  width: "2.5rem",
  height: "1.25rem",
  padding: 0,
  flexShrink: 0,
  overflow: "visible",
  marginLeft: 0.5,
  "& .MuiSwitch-switchBase": {
    padding: 0,
    // Centres the oversized thumb on the track's end.
    margin: "-0.125rem",
    transitionDuration: "200ms",
    "&.Mui-checked": {
      transform: "translateX(1.25rem)",
      "& + .MuiSwitch-track": {
        backgroundColor: theme.palette.primary.main,
        opacity: 1,
      },
      "& .MuiSwitch-thumb": { borderColor: theme.palette.primary.main },
    },
    "&.Mui-focusVisible .MuiSwitch-thumb": {
      boxShadow: `0 0 0 2px ${theme.palette.primary.main}`,
    },
  },
  "& .MuiSwitch-thumb": {
    boxSizing: "border-box",
    width: "1.5rem",
    height: "1.5rem",
    boxShadow: "none",
    backgroundColor: theme.palette.common.white,
    border: `2px solid ${theme.palette.grey[600]}`,
  },
  "& .MuiSwitch-track": {
    borderRadius: "0.625rem",
    backgroundColor: theme.palette.grey[300],
    opacity: 1,
  },
});

type LayerRowProps = {
  layer: CatalogueLayer;
  /** Highlighted within the name. Pass "" outside a search context. */
  query?: string;
  /** Favourites only: a catalogue result is filed nowhere, so it has no grip. */
  draggable?: boolean;
  /**
   * A favourite the user was given rather than starred.
   *
   * It is flagged as restricted and its star is held, since there is no
   * starring of theirs to undo. Everything else on the row is theirs as usual.
   */
  restricted?: boolean;
  /** The kebab's menu. Without one the kebab opens nothing yet. */
  menu?: (controls: {
    id: string;
    anchorEl: HTMLElement | null;
    onClose: () => void;
  }) => ReactNode;
  /** Focus the kebab on mount: the row was just moved from its menu. */
  focusMenuButton?: boolean;
  onMenuButtonFocused?: () => void;
};

/**
 * One layer in the panel: visibility toggle, name, star, actions menu, expand
 * chevron.
 *
 * Shared by the catalogue results and Favourites. Only a Favourites row drags:
 * a catalogue result belongs to no list, so there is nowhere to drop it.
 */
export default function LayerRow({
  layer,
  query = "",
  draggable = false,
  restricted = false,
  menu,
  focusMenuButton = false,
  onMenuButtonFocused,
}: LayerRowProps) {
  const theme = useTheme();
  const {
    visibleIds,
    favourites,
    favouritePendingIds,
    expandedId,
    pendingIds,
    focusPendingIds,
    focusErrors,
    focusLayer,
    belowFloorIds,
    layerFloors,
    beyondReachIds,
    atVisibleLimit,
    toggleVisible,
    toggleFavourite,
    toggleExpanded,
  } = useLayers();
  const securedSession = useSecuredSession();

  // Expansion is shared state: opening this row closes whichever was open,
  // including one in another section.
  const expanded = expandedId === layer.id;
  const infoId = `${layer.id}-info`;

  const visible = visibleIds.has(layer.id);
  const starred = favourites.some((favourite) => favourite.id === layer.id);

  const unmappable = !layer.objectName;

  const saving = pendingIds.has(layer.id);

  const focusing = focusPendingIds.has(layer.id);

  // Only worth offering while the layer genuinely cannot draw: past its own
  // published scale openmaps returns a blank tile, and each layer's scale is
  // different, so this is per layer rather than one shared zoom.
  const belowFloor = belowFloorIds.has(layer.id);

  // A floor past the map's own ceiling is one no amount of zooming reaches, so
  // the row says so instead of offering a button that cannot keep its word.
  const beyondReach = beyondReachIds.has(layer.id);

  const focusError = focusErrors[layer.id];

  const floor = layerFloors[layer.id];

  // Star is pending while the API request is out.
  const starSaving = favouritePendingIds.has(layer.id);

  // The API stores an object name, so a dataset with none cannot be starred.
  const starNote = unmappable
    ? "This dataset publishes no mappable layer"
    : restricted
      ? "This layer is always in your favourites"
      : starred
        ? "Remove from favourites"
        : "Add to favourites";

  const blockedByLimit = !visible && !unmappable && atVisibleLimit;
  const toggleNote = unmappable
    ? "This dataset publishes no mappable layer"
    : blockedByLimit
      ? `Switch a layer off first: up to ${MAX_VISIBLE_LAYERS} can be shown at once`
      : "";

  const toggle = (
    <Switch
      checked={visible}
      onChange={() => toggleVisible(layer)}
      disabled={unmappable || blockedByLimit || saving}
      inputProps={{ "aria-label": `Show ${layer.name} on the map` }}
      sx={toggleSx(theme)}
    />
  );

  // The tooltip is only useful where the clamp actually cut the name off.
  const nameRef = useRef<HTMLSpanElement | null>(null);
  const [clamped, setClamped] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = `${layer.id}-menu`;

  // A move remounts the row in its new list, dropping focus on the body.
  useEffect(() => {
    if (!focusMenuButton) return;
    menuButtonRef.current?.focus();
    onMenuButtonFocused?.();
  }, [focusMenuButton, onMenuButtonFocused]);
  useEffect(() => {
    const element = nameRef.current;
    if (element) setClamped(element.scrollHeight > element.clientHeight + 1);
  }, [layer.name, query]);

  const name = (
    <Box
      component="button"
      type="button"
      onClick={() => toggleExpanded(layer.id)}
      aria-expanded={expanded}
      aria-controls={infoId}
      sx={{
        display: "block",
        width: "100%",
        padding: 0,
        border: "none",
        background: "none",
        font: "inherit",
        textAlign: "left",
        cursor: "pointer",
        ...focusRing(theme),
      }}
    >
      <Typography
        ref={nameRef}
        component="span"
        sx={{
          display: "-webkit-box",
          WebkitLineClamp: 3,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
          fontSize: theme.typography.body2.fontSize,
          lineHeight: 1.4,
          color: theme.palette.primary.dark,
        }}
      >
        <HighlightedName text={layer.name} query={query} />
      </Typography>
    </Box>
  );

  // The whole row is the drag surface; the grip is the cue, not the handle.
  const dragProps = draggable
    ? {
        draggable: true,
        onDragStart: (event: DragEvent<HTMLDivElement>) => {
          startFavouriteDrag(event.dataTransfer, layer.id);
          setLiftedDragImage(event, {
            background: theme.palette.background.paper,
            boxShadow: theme.shadows[3],
            borderRadius: `${theme.shape.borderRadius}px`,
          });
          // Deferred a frame: restyling the source inside dragstart aborts
          // the drag in some browsers.
          requestAnimationFrame(() => setDragging(true));
        },
        onDragEnd: () => setDragging(false),
      }
    : {};

  const hintSx = {
    display: "flex",
    alignItems: "center",
    gap: "0.25rem",
    marginTop: "0.25rem",
    width: "100%",
    textAlign: "left",
    fontSize: theme.typography.caption.fontSize,
    lineHeight: 1.4,
  } as const;

  // The icon is a flex item like any other, so without this it is the thing
  // that gives way when the column is narrow: it squashes to a sliver and the
  // label wraps around where it used to be.
  const hintIconSx = { flexShrink: 0, fontSize: "0.875rem" } as const;

  // The prompt says which way to zoom, not how far, and the zoom cannot be read
  // off the map. A failure to move is more urgent, so it wins the tooltip.
  const zoomNote =
    focusError ??
    (floor === undefined
      ? ""
      : `This layer draws at zoom ${floor} and closer in`);

  // Pressing again can fix this one, so the label says so, not just the tooltip.
  const unreachable = focusError === UNREACHABLE_MESSAGE;
  const zoomLabel = unreachable ? "Refresh" : "Zoom in to view";
  const zoomName = unreachable
    ? `Refresh zoom to ${layer.name}`
    : `Zoom in to view ${layer.name}`;

  const zoomInButton = (
    <Box
      component="button"
      type="button"
      onClick={() => focusLayer(layer)}
      disabled={focusing}
      aria-label={zoomNote ? `${zoomName}. ${zoomNote}` : zoomName}
      sx={{
        ...hintSx,
        padding: 0,
        border: "none",
        background: "none",
        font: "inherit",
        fontSize: theme.typography.caption.fontSize,
        color: unreachable
          ? LINK
          : focusError
            ? theme.palette.error.main
            : ZOOM_HINT_COLOR,
        cursor: focusing ? "default" : "pointer",
        "&:hover": {
          textDecoration: focusing ? "none" : "underline",
          ...(unreachable && { color: theme.palette.primary.main }),
        },
        ...focusRing(theme),
      }}
    >
      {focusing ? (
        <CircularProgress size="0.875rem" sx={hintIconSx} aria-hidden />
      ) : unreachable ? (
        <RefreshIcon aria-hidden sx={hintIconSx} />
      ) : (
        <ZoomInIcon aria-hidden sx={hintIconSx} />
      )}
      <Typography
        variant="caption"
        component="span"
        sx={{ minWidth: 0, color: "inherit" }}
      >
        {zoomLabel}
      </Typography>
    </Box>
  );

  // The button stays pressable after a failure: the warehouse being slow or
  // busy is the usual reason, and a second press is what fixes it.
  const zoomIn = zoomNote ? (
    <Tooltip title={zoomNote}>{zoomInButton}</Tooltip>
  ) : (
    zoomInButton
  );

  /**
   * The flag under a restricted layer's name.
   *
   * A statement about the data rather than a state of the row, so it reads as
   * text with an icon and not as a badge: it is true whatever the user does
   * here, and nothing about it is actionable.
   */
  const restrictedNote = (
    <Typography
      component="span"
      sx={{
        ...hintSx,
        color: theme.palette.text.secondary,
        cursor: "default",
      }}
    >
      <LockOutlinedIcon aria-hidden sx={{ ...hintIconSx, fontSize: "1rem" }} />
      <Box component="span" sx={{ minWidth: 0 }}>
        Restricted
      </Box>
    </Typography>
  );

  // A secured row SGW could not vouch for: the session lapsed, or the gateway did not answer.
  const securedState = isSecuredLayerId(layer.id)
    ? securedSession.access[layer.id]
    : undefined;
  const securedAction =
    securedState === "expired"
      ? {
          label: "Sign in again",
          name: `Sign in again to show ${layer.name}`,
          icon: <LoginIcon aria-hidden sx={hintIconSx} />,
          onClick: securedSession.signIn,
        }
      : securedState === "unreachable"
        ? {
            label: "Try again",
            name: `Try ${layer.name} again`,
            icon: <RefreshIcon aria-hidden sx={hintIconSx} />,
            onClick: securedSession.recheck,
          }
        : null;

  const securedHint = securedAction && (
    <Box
      component="button"
      type="button"
      onClick={securedAction.onClick}
      disabled={securedSession.signingIn}
      aria-label={securedAction.name}
      sx={{
        ...hintSx,
        padding: 0,
        border: "none",
        background: "none",
        font: "inherit",
        fontSize: theme.typography.caption.fontSize,
        color: LINK,
        cursor: securedSession.signingIn ? "default" : "pointer",
        "&:hover": {
          textDecoration: securedSession.signingIn ? "none" : "underline",
          color: theme.palette.primary.main,
        },
        ...focusRing(theme),
      }}
    >
      {securedSession.signingIn ? (
        <CircularProgress size="0.875rem" sx={hintIconSx} aria-hidden />
      ) : (
        securedAction.icon
      )}
      <Typography
        variant="caption"
        component="span"
        sx={{ minWidth: 0, color: "inherit" }}
      >
        {securedAction.label}
      </Typography>
    </Box>
  );

  const unreachableNote = (
    <Tooltip title="This layer only draws closer in than this map can zoom">
      <Typography
        component="span"
        sx={{ ...hintSx, color: ZOOM_HINT_COLOR, cursor: "default" }}
      >
        <ZoomInIcon aria-hidden sx={hintIconSx} />
        <Box component="span" sx={{ minWidth: 0 }}>
          Not visible at any zoom
        </Box>
      </Typography>
    </Tooltip>
  );

  return (
    <Box component="li" sx={{ listStyle: "none" }}>
      <Box
        {...dragProps}
        sx={{
          display: "flex",
          alignItems: "center",
          gap: "0.5rem",
          padding: "0.25rem 1rem",
          cursor: draggable ? "grab" : "default",
          // Lifts off the panel rather than fading: this is the row in hand.
          borderRadius: `${theme.shape.borderRadius}px`,
          ...(dragging && {
            backgroundColor: theme.palette.background.paper,
            boxShadow: theme.shadows[3],
          }),
          "&:hover": { backgroundColor: theme.palette.grey[50] },
          "&:hover .epic-map-grip, &:focus-within .epic-map-grip": {
            opacity: 1,
          },
        }}
      >
        {draggable && (
          <DragIndicatorIcon
            aria-hidden
            className="epic-map-grip"
            sx={{
              flexShrink: 0,
              marginLeft: "-0.5rem",
              fontSize: "1.125rem",
              color: theme.palette.text.disabled,
              // Space is held either way, so the row does not jump on hover.
              opacity: dragging ? 1 : 0,
              transition: theme.transitions.create("opacity"),
            }}
          />
        )}

        {toggleNote ? (
          <Tooltip title={toggleNote}>
            <Box component="span" sx={{ display: "inline-flex" }}>
              {toggle}
            </Box>
          </Tooltip>
        ) : (
          toggle
        )}

        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
          {clamped ? <Tooltip title={layer.name}>{name}</Tooltip> : name}

          {restricted && restrictedNote}

          {securedHint}

          {visible && belowFloor && (beyondReach ? unreachableNote : zoomIn)}
        </Box>

        <Box sx={{ display: "flex", alignItems: "center", gap: "0.25rem" }}>
          <Tooltip title={starNote}>
            <Box component="span" sx={{ display: "inline-flex" }}>
              <IconButton
                size="small"
                onClick={() => toggleFavourite(layer)}
                disabled={unmappable || starSaving || restricted}
                aria-pressed={starred}
                aria-label={
                  restricted
                    ? `${layer.name} is always in your favourites`
                    : starred
                      ? `Remove ${layer.name} from favourites`
                      : `Add ${layer.name} to favourites`
                }
                sx={{
                  ...rowIconButtonSx(theme),
                  color: theme.palette.secondary.main,
                  "&.Mui-disabled": { color: theme.palette.text.disabled },
                }}
              >
                {starred ? (
                  <StarIcon sx={{ fontSize: "1.25rem" }} />
                ) : (
                  <StarBorderIcon sx={{ fontSize: "1.25rem" }} />
                )}
              </IconButton>
            </Box>
          </Tooltip>

          <IconButton
            ref={menuButtonRef}
            size="small"
            aria-label={`Actions for ${layer.name}`}
            onClick={
              menu
                ? (event) => {
                    const button = event.currentTarget;
                    setMenuAnchor((current) => (current ? null : button));
                  }
                : undefined
            }
            aria-haspopup={menu ? "menu" : undefined}
            aria-expanded={menu ? Boolean(menuAnchor) : undefined}
            aria-controls={menuAnchor ? menuId : undefined}
            sx={{
              ...rowIconButtonSx(theme),
              ...(menuAnchor && { backgroundColor: theme.palette.grey[50] }),
            }}
          >
            <MoreVertIcon sx={{ fontSize: "1.25rem" }} />
          </IconButton>

          {menu?.({
            id: menuId,
            anchorEl: menuAnchor,
            onClose: () => setMenuAnchor(null),
          })}

          <IconButton
            size="small"
            onClick={() => toggleExpanded(layer.id)}
            aria-expanded={expanded}
            aria-controls={infoId}
            aria-label={`Layer details for ${layer.name}`}
            sx={{
              ...rowIconButtonSx(theme),
              transition: theme.transitions.create("transform"),
              transform: expanded ? "rotate(180deg)" : "none",
            }}
          >
            <KeyboardArrowDownIcon sx={{ fontSize: "1.25rem" }} />
          </IconButton>
        </Box>
      </Box>

      <Collapse in={expanded} id={infoId}>
        <LayerInfo layer={layer} />
      </Collapse>
    </Box>
  );
}
