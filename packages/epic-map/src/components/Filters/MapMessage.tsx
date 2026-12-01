import { useRef, type ReactNode } from "react";
import { Box, Fade, Typography } from "@mui/material";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import { useTheme } from "@mui/material/styles";
import TertiaryLink from "@/components/Filters/TertiaryLink";
import { useFilters } from "@/components/Filters/FiltersContext";
import {
  useSecuredSession,
  type SecuredSessionValue,
} from "@/components/Layers/SecuredSessionContext";
import {
  BORDER_DEFAULT,
  INFO_ICON,
  MENU_SHADOW,
} from "@/components/Filters/filterTokens";
import {
  LAYERS_BUTTON_WIDTH,
  MAP_MESSAGE_FADE_MS,
  MAP_TOOLS_WIDTH,
} from "@/utils/config";

/** What a secured layer on the map needs said, and the one thing to do about it. */
export interface SecuredNotice {
  message: string;
  action: "signIn" | "recheck" | null;
}

/** The notice for the secured layers' state, or null when there is nothing to say. */
export const securedNotice = ({
  problem,
  signingIn,
  popupBlocked,
}: Pick<
  SecuredSessionValue,
  "problem" | "signingIn" | "popupBlocked"
>): SecuredNotice | null => {
  // Still offered while waiting: a closed or lost window is reopened by it.
  if (signingIn) {
    return { message: "Sign in in the window that opened", action: "signIn" };
  }
  if (problem === "expired") {
    return popupBlocked
      ? { message: "Allow pop-ups to sign in again", action: "signIn" }
      : { message: "Your IDIR session has ended", action: "signIn" };
  }
  if (problem === "unreachable") {
    return {
      message: "Restricted layers could not be reached",
      action: "recheck",
    };
  }
  return null;
};

/**
 * The message that explains an empty map, for either reason it can be empty.
 *
 * A combination that matches nothing is deliberately a single rule rather than a
 * state on each control: any empty combination is the same situation to the
 * user, and saying so once beats dimming four controls and leaving them to work
 * out which one did it.
 *
 * A project list that could not be loaded is the other reason, and it gets its
 * own words and a retry rather than the filter message or silence. It takes
 * precedence: the filters cannot be said to match nothing when there is nothing
 * for them to have matched. The context's rules already make the two exclusive,
 * but the precedence is stated here too - two cards in one live region would
 * announce twice and give contradictory reasons for the same empty map.
 *
 * A restricted layer that stopped drawing outranks both: it needs the user to
 * act, and the projects are still there.
 *
 * Sits in the Layers button's row and is centred between it and the tool bar, so
 * none of them collide. Above the map and its markers, and below an open
 * dropdown - which a portalled MUI menu is by default.
 *
 * The live region is the element that stays mounted while the card inside it
 * comes and goes. That order matters: an aria-live region announces a change to
 * its *contents*, so a card that was always present and merely made visible
 * would fade in silently. `unmountOnExit` is what makes its arrival a change,
 * and it still leaves the fade out to run first.
 */
export default function MapMessage({
  insetRight = 0,
}: {
  /** Pixels covered on the map's right edge, e.g. by the project card. */
  insetRight?: number;
}) {
  const theme = useTheme();
  const { noMatches, loadFailed, clearFilters, retryProjects } = useFilters();
  const session = useSecuredSession();
  const notice = securedNotice(session);

  // The last notice shown, so the card can fade out with its words still in it.
  const lastNotice = useRef<SecuredNotice | null>(notice);
  if (notice) lastNotice.current = notice;
  const shownNotice = lastNotice.current;

  // Both cards are the same card but for their contents, and they sit inside
  // one live region so that either arriving is announced as a change to it.
  const card = (message: string, action: ReactNode) => (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        height: "2.75rem",
        // Bounded by the row it sits in, so a long message is clipped at
        // the gutter instead of spilling back over the Layers button.
        maxWidth: "100%",
        minWidth: 0,
        overflow: "hidden",
        padding: "0.25rem 0.25rem 0.25rem 1rem",
        backgroundColor: theme.palette.common.white,
        border: `1px solid ${BORDER_DEFAULT}`,
        borderRadius: `${theme.shape.borderRadius}px`,
        boxShadow: MENU_SHADOW,
        pointerEvents: "auto",
      }}
    >
      <InfoOutlinedIcon
        sx={{ flexShrink: 0, fontSize: "1.25rem", color: INFO_ICON }}
      />
      <Typography
        sx={{
          fontSize: theme.typography.body2.fontSize,
          lineHeight: "1.313rem",
          color: theme.palette.text.primary,
          whiteSpace: "nowrap",
        }}
      >
        {message}
      </Typography>
      {action}
    </Box>
  );

  return (
    <Box
      role="status"
      sx={{
        position: "absolute",
        top: "1rem",
        // Begins after the Layers button, with the 8px minimum gap. Centred in
        // what is left; on a map too narrow to centre in, the card fills the
        // row and so sits flush after Layers rather than over it.
        left: `calc(1rem + ${LAYERS_BUTTON_WIDTH} + 0.5rem)`,
        // Ends 8px short of the tool bar, which moves left with the card.
        right: `calc(1rem + ${insetRight}px + ${MAP_TOOLS_WIDTH} + 0.5rem)`,
        zIndex: 3,
        display: "flex",
        justifyContent: "center",
        minWidth: 0,
        // Never swallows a click meant for the map behind it; the card inside
        // takes its own back.
        pointerEvents: "none",
      }}
    >
      <Fade in={Boolean(notice)} timeout={MAP_MESSAGE_FADE_MS} unmountOnExit>
        {card(
          shownNotice?.message ?? "",
          shownNotice?.action === "signIn" ? (
            <TertiaryLink onClick={session.signIn}>Sign in again</TertiaryLink>
          ) : shownNotice?.action === "recheck" ? (
            <TertiaryLink onClick={session.recheck}>Try again</TertiaryLink>
          ) : null,
        )}
      </Fade>

      <Fade
        in={noMatches && !loadFailed && !notice}
        timeout={MAP_MESSAGE_FADE_MS}
        unmountOnExit
      >
        {card(
          "No projects match these filters",
          <TertiaryLink onClick={clearFilters}>Clear filters</TertiaryLink>,
        )}
      </Fade>

      <Fade
        in={loadFailed && !notice}
        timeout={MAP_MESSAGE_FADE_MS}
        unmountOnExit
      >
        {card(
          "Projects could not be loaded",
          <TertiaryLink onClick={retryProjects}>Try again</TertiaryLink>,
        )}
      </Fade>
    </Box>
  );
}
