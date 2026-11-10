import * as React from 'react'
import { NavDropdown } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import type { IconName } from '@fortawesome/fontawesome-svg-core';
import { CultureInfoEntity } from '../data/cultureInfoEntity';
import { useAPI } from './Hooks';
import { CultureClient } from './CultureClient';
import { dropdownActive } from './Components/DropdownActive';

// Port of Signum's CultureDropdown (React/Basics/CultureDropdown.tsx) — the navbar language picker.
// A culture is a plain locale TAG here rather than a `Lite<CultureInfoEntity>` (see CultureClient for why),
// so the `is(c, current)` comparison becomes a string compare and the label comes from Intl.DisplayNames.
//
// Renders nothing when only ONE culture is available: a picker with a single choice is noise, and it keeps
// the navbar clean for an app that ships no translations at all.
export default function CultureDropdown(p: { fullName?: boolean; isMobile?: boolean }): React.ReactElement | null {

  const catalogue = useAPI(() => CultureClient.getCultures(), []);

  useCultureChanged();

  if (catalogue == null || catalogue.cultures.length <= 1)
    return null;

  const current = CultureClient.getCurrentCulture();
  const label = (c: string): string => p.fullName ? CultureClient.nativeName(c) : c.split("-")[0].toUpperCase();
  const currentLabel = CultureClient.nativeName(current);

  const title = p.isMobile
    ? <FontAwesomeIcon icon="globe" title={currentLabel} aria-label={currentLabel} />
    : label(current);

  return (
    <NavDropdown data-culture={current} title={title} className="sf-culture-dropdown"
      aria-label={currentLabel}>
      {catalogue.cultures.map(c =>
        <NavDropdown.Item key={c} data-culture={c} {...dropdownActive(c === current)}
          onClick={() => CultureClient.changeCurrentCulture(c)}>
          {CultureClient.nativeName(c)}
        </NavDropdown.Item>
      )}
    </NavDropdown>
  );
}

// Re-render on a culture change: the label reads the CURRENT culture, and the component can be mounted
// outside the subtree resetUI remounts.
function useCultureChanged(): void {
  const [, setN] = React.useState(0);
  React.useEffect(() => {
    const fn = (): void => setN(n => n + 1);
    CultureClient.onCultureChanged.push(fn);
    return () => { CultureClient.onCultureChanged.remove(fn); };
  }, []);
}

/** The culture choice as an expandable entry INSIDE another dropdown (the LoginDropdown's user menu). */
export function CultureDropdownMenuItem(props: {
  fullName?: boolean;
  label?: string;
  iconProps?: {
    chevronIcon?: {
      open: IconName;
      close: IconName;
    }
  }
}): React.ReactElement | null {
  const [show, setShow] = React.useState(false);

  const catalogue = useAPI(() => CultureClient.getCultures(), []);
  useCultureChanged();

  if (catalogue == null)
    return null;

  const current = CultureClient.getCurrentCulture();

  function getChevronIcon(): IconName {
    const chevronIcon = props.iconProps?.chevronIcon;
    if (chevronIcon)
      return show ? chevronIcon.close : chevronIcon.open;

    return show ? "caret-down" : "caret-up";
  }

  return (
    <div>
      <button
        type="button"
        data-culture={current}
        className="dropdown-item d-flex align-items-center sf-culture-menu-item"
        onClick={() => setShow(!show)}
        aria-expanded={show}
        aria-haspopup="true"
        style={{ userSelect: "none", width: "100%" }}>
        <FontAwesomeIcon icon="globe" aria-hidden={true} className="me-2" /><span className="flex-grow-1">{props.label || CultureInfoEntity.niceName()}</span><FontAwesomeIcon aria-hidden={true} icon={getChevronIcon()} />
      </button>
      <div style={{ display: show ? "block" : "none" }}>
        {catalogue.cultures.map(c =>
          <NavDropdown.Item key={c} data-culture={c} {...dropdownActive(c === current)} onClick={() => CultureClient.changeCurrentCulture(c)}>
            <FontAwesomeIcon icon="chevron-right" aria-hidden={true} className="me-2" /> {props.fullName ? CultureClient.nativeName(c) : simplifyName(CultureClient.nativeName(c))}
          </NavDropdown.Item>
        )}
      </div>
    </div>
  );
}

function simplifyName(name: string): string {
  const i = name.indexOf("(");
  return i >= 0 ? name.slice(0, i).trim() : name;
}
