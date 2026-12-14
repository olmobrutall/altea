import * as React from 'react'
import type { Quoted } from 'quote-transformer/quoted'
import { classes } from '../../data/globals'
import { OperationMessage } from '../../data/uiMessages'
import { errorSeparator } from '../../data/validation'
import { getLambdaMembers } from '../../data/lambdaMembers'
import { GraphExplorer } from '../Reflection'
import type { TypeContext } from '../TypeContext'

/**
 * A property whose errors (its own and everything under it) an ErrorCount counts: a property lambda, or — in a
 * JSX attribute, where the transformer does not stamp lambdas — its path relative to ctx (`"bankDetails"`,
 * `"files[0].file"`).
 *
 * The object form is for a property that several places share (one array of files shown as an upload per file
 * type): its message holds one error per place, joined by `errorSeparator`, and `filter` is the text the
 * errors of this place contain. The line must carry the same text in `data-error-filter`, next to its
 * `data-error-path`, for the validation summary to tell the places apart.
 */
export type ErrorCountProperty<T> =
  string | Quoted<(val: T) => unknown> |
  { property: string | Quoted<(val: T) => unknown>, filter: string };

export interface ErrorCountProps<T> {
  ctx: TypeContext<T>;
  /** Left out, every error under ctx counts. */
  props?: ErrorCountProperty<T>[];
  className?: string;
}

/**
 * The number of validation errors under some properties, for the header of the tab or accordion item that
 * holds their lines. Renders nothing while there are none.
 *
 * The validation summary clicks the badge of an error whose line is not on screen, so the badge must sit
 * inside the element that opens on click, and that element should expose `aria-selected` / `aria-expanded`,
 * or an open accordion item is closed by the click meant to open it.
 */
export function ErrorCount<T>(p: ErrorCountProps<T>): React.ReactElement | null {

  const errors = ErrorCount.getErrors(p.ctx, p.props);

  if (errors.count == 0)
    return null;

  const title = OperationMessage._0Errors.niceToString(errors.count);

  return (
    <span className={classes("badge bg-danger sf-error-count", p.className)}
      data-error-keys={JSON.stringify(errors.keys)}
      title={title}
      aria-label={title}>
      {errors.count}
    </span>
  );
}

export namespace ErrorCount {

  /** A ModelState key an ErrorCount counts, as ValidationErrors and data-error-path write it. */
  export interface ErrorKey {
    key: string;
    filter?: string;
  }

  export const separator: string = errorSeparator;

  export function getErrors<T>(ctx: TypeContext<T>, props?: ErrorCountProperty<T>[]): { count: number, keys: ErrorKey[] } {

    const root = ctx.rootEntity();
    if (root == null)
      return { count: 0, keys: [] };

    if (props == undefined) {
      const errors = GraphExplorer.collectModelState(root, ctx.prefix);
      const keys = Object.keys(errors);
      return { count: keys.sum(key => getLines([errors[key]]).length), keys: keys.map(key => ({ key })) };
    }

    const keys: ErrorKey[] = [];
    let count = 0;

    props.forEach(prop => {
      const property = typeof prop == "object" ? prop.property : prop;
      const filter = typeof prop == "object" ? prop.filter : undefined;

      const errors = GraphExplorer.collectModelState(root, ctx.prefix + suffix(property));

      for (const key in errors) {
        if (keys.some(k => k.key == key && k.filter == filter))
          continue;

        const lines = getLines([errors[key]]).filter(line => matches(line, filter)).length;
        if (lines > 0) {
          count += lines;
          keys.push(filter == undefined ? { key } : { key, filter });
        }
      }
    });

    return { count, keys };
  }

  /** The independent errors in some ModelState messages, see `errorSeparator`. */
  export function getLines(messages: string[]): string[] {
    return messages.flatMap(m => m.split(separator)).filter(line => line.length > 0);
  }

  /** Whether an error line belongs to something that only takes the lines containing `filter`. */
  export function matches(line: string, filter: string | null | undefined): boolean {
    return filter == null || line.includes(filter);
  }

  /** The visible ErrorCount, in a header that is not open yet, that counts this error line. */
  export function findClosed(key: string, line: string, except?: Set<Element>): HTMLElement | undefined {
    return Array.from(document.querySelectorAll<HTMLElement>("[data-error-keys]"))
      .filter(e => !except?.has(e) && e.checkVisibility() && !isOpen(e))
      .firstOrNull(e => (JSON.parse(e.dataset.errorKeys!) as ErrorKey[]).some(k => k.key == key && matches(line, k.filter))) ?? undefined;
  }

  function isOpen(badge: HTMLElement): boolean {
    const header = badge.closest("[aria-selected], [aria-expanded]");
    return header != null && (header.getAttribute("aria-selected") == "true" || header.getAttribute("aria-expanded") == "true");
  }

  function suffix(property: string | Function): string {
    if (typeof property == "string")
      return "." + property;

    return getLambdaMembers(property).map(m => m.type == "Member" ? "." + m.name : "[" + m.name + "]").join("");
  }
}
