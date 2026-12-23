// Ported from Signum.React/Frames/VersionChangedAlert.tsx. altea fixes: luxon → Temporal + Intl
// (`toRelativeTime`); the build time arrives as a UTC instant and is shown in the browser's zone.
import * as React from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { OverlayTrigger, Tooltip } from "react-bootstrap";
import { Temporal } from "temporal-polyfill";
import { classes } from "../../data/globals/helpers";
import { Clock, TimeZoneMode } from "../../data/utils/clock";
import { ConnectionMessage } from "../../data/uiMessages";
import { VersionFilter } from "../Services";
import { useForceUpdate } from "../Hooks";
import { LinkButton } from "../Basics/LinkButton";
import { toRelativeTime } from "../Basics/RelativeTime";
import "../AppContext";
import "./VersionChangedAlert.css";

/**
 * The banner asking the user to reload once a newer server build has answered. An app renders it in its
 * layout and points `VersionFilter.versionHasChanged` at `VersionChangedAlert.forceUpdateSingletone`.
 */
export const VersionChangedAlert: {
  (p: { blink?: boolean }): React.ReactElement | null;
  forceUpdateSingletone: (() => void) | undefined;
} = function VersionChangedAlert(p: { blink?: boolean }): React.ReactElement | null {

  const forceUpdate = useForceUpdate();

  React.useEffect(() => {
    VersionChangedAlert.forceUpdateSingletone = forceUpdate;
    return () => VersionChangedAlert.forceUpdateSingletone = undefined;
  });

  function handleRefresh(e: React.MouseEvent<any>) {
    e.preventDefault();
    location.reload();
  }

  if (VersionFilter.latestVersion == VersionFilter.initialVersion)
    return null;

  return (
    <div className={classes("alert alert-warning", "version-alert", (p.blink ?? true) && "blink")} style={{ textAlign: "center" }}>
      <FontAwesomeIcon icon="rotate" aria-hidden={true} />&nbsp;
      {ConnectionMessage.ANewVersionHasJustBeenDeployedSaveChangesAnd0.niceToString()
        .formatHtml(<LinkButton title={undefined} onClick={handleRefresh}>{ConnectionMessage.Refresh.niceToString()}</LinkButton>)}
    </div>
  );
};

VersionChangedAlert.forceUpdateSingletone = undefined as (() => void) | undefined;

export function VersionInfo(p: { extraInformation?: string }): React.ReactElement {
  return (
    <div className="nav-link">
      <OverlayTrigger
        placement={"bottom-end"}
        overlay={
          <Tooltip id={`tooltip-buildId`}>
            <VersionInfoTooltip extraInformation={p.extraInformation} />
          </Tooltip>
        }>
        <div>
          <FontAwesomeIcon aria-hidden={true} icon="circle-info" className="sf-version-info" />
          <span className="visually-hidden">{ConnectionMessage.VersionInfo.niceToString()}</span>
        </div>
      </OverlayTrigger>
    </div>
  );
}

export function VersionInfoTooltip(p: { extraInformation?: string }): React.ReactElement {

  const buildTime = VersionFilter.initialBuildTime;
  const instant = buildTime ? Temporal.Instant.from(buildTime) : undefined;
  const date = instant ? new Date(instant.epochMilliseconds) : undefined;

  return (
    <div style={{ whiteSpace: "nowrap" }}>
      Version {VersionFilter.initialVersion}
      {date && <>
        <br />
        {date.toLocaleDateString(undefined, { dateStyle: "full" })}
        <br />
        {date.toLocaleTimeString(undefined, { timeStyle: "medium" })} ({toRelativeTime(instant!.toZonedDateTimeISO(Clock.mode === TimeZoneMode.Utc ? "UTC" : Temporal.Now.timeZoneId()).toPlainDateTime())})
      </>}
      {p.extraInformation && <br />}
      {p.extraInformation?.split("\n").joinHtml(<br />)}
    </div>
  );
}
