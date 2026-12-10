// Ported from Signum.React/Frames/ValidationErrors.tsx — copy-and-fix. altea fixes: import paths
// (Globals→entities/globals); ModifiableEntity→BaseEntity; altea ModelState values are single strings
// (not string[]).
import * as React from 'react'
import { Dic } from '../../data/globals'
import type { BaseEntity } from '../../data/entity'
import { GraphExplorer } from '../Reflection'
import { useForceUpdate } from '../Hooks';
import { ErrorCount } from './ErrorCount';
import "./Frames.css"


export interface ValidationErrorsHandle {
  forceUpdate(): void;
}

export function ValidationErrors(p: { entity: BaseEntity, prefix: string, ref?: React.Ref<ValidationErrorsHandle> }): React.JSX.Element | null {

  const forceUpdate = useForceUpdate();

  React.useImperativeHandle(p.ref, () => ({ forceUpdate }), []);

  const modelState = GraphExplorer.collectModelState(p.entity, p.prefix);

  if (!modelState || Dic.getKeys(modelState).length == 0)
    return null;

  // role="alert" so the summary is announced when it appears after a failed save. Until now it was
  // inserted silently, which is why a screen reader reported a field as invalid but never said why.
  // "alert" rather than "status": this interrupts, which is right for an error blocking the save.
  // The role goes on a WRAPPER, not on the <ul>: a role replaces the element's own, so role="alert" on the
  // list made it stop being a list and left every <li> an orphan. A plain div announces just the same and
  // the list stays a list.
  return (
    <div role="alert">
    <ul className="validaton-summary alert alert-danger">
      {/* A button INSIDE each entry, because the click on the <li> that jumps to the field could not be
          reached from the keyboard. Inside, not role="button" on the <li>: that would end the list, as the
          role="alert" note above explains. It looks like the text it replaces until hovered or focused
          (.sf-validation-entry). One entry per ERROR, not per property: a property may report several
          independent ones (ErrorCount.separator), and each entry leads to one place. */}
      {Dic.map(modelState, (key, value) => ErrorCount.getLines([value]).map((line, i) => <li
        key={key + "|" + i}
        // `tryAfter`, not `after`: `after` THROWS when the separator is absent, which happens for an
        // entity-level error (the key IS the prefix) and on a frameless page (prefix "").
        title={key.tryAfter(p.prefix + ".") ?? key}>
        <button type="button" className="sf-validation-entry" onClick={() => handleOnClick(key, line)}>
          {line}
        </button>
      </li>))}
    </ul>
    </div>
  );

  function handleOnClick(key: string, line: string, clicked: Set<Element> = new Set()) {

    // Several lines may stand for one property: the ones whose data-error-filter this line contains go first.
    var result = Array.from(document.querySelectorAll<HTMLElement>(`[data-error-path='${key}']`))
      .filter(e => ErrorCount.matches(line, e.dataset.errorFilter) && e.checkVisibility())
      .orderBy(e => e.dataset.errorFilter == null ? 1 : 0)
      .firstOrNull();

    if (result != null) {
      result.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'nearest'
      });
      var input = result.querySelector("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])");
      if (input)
        (input as HTMLInputElement).focus();
    } else {
      var subKey = key.tryBeforeLast(".");
      while (subKey) {
        var container = document.querySelector(`[data-error-container='${subKey}']`);
        if (container) {
          (container as HTMLElement).dispatchEvent(new Event("openError"));
          setTimeout(() => handleOnClick(key, line, clicked), 200);

          return;
        }

        subKey = subKey.tryBeforeLast(".");
      }

      // The line is in a closed tab or accordion item: click the ErrorCount badge in its header, outermost
      // first, never the same one twice — so an error with no line of its own cannot toggle a header forever.
      var badge = ErrorCount.findClosed(key, line, clicked);
      if (badge) {
        clicked.add(badge);
        badge.click();
        setTimeout(() => handleOnClick(key, line, clicked), 200);
      }
    }
  }
}
