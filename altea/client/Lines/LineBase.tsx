// Ported from Signum.React/Lines/LineBase.tsx — copy-paste + fix. altea-required fixes only:
//   - imports retargeted: ../Globals → ../../entities/globals; ../Signum.Entities.Validation →
//     ../../entities/validators; ../TypeContext / ../Reflection / ../Hooks are altea react siblings.
//   - verbatimModuleSyntax: type-only imports marked.
import * as React from 'react'
import { classes, Dic } from '../../data/globals'
import { TypeContext, type StyleOptions } from '../TypeContext'
import type { FieldInfo } from '../../data/reflection'
import { ValidationMessage } from '../../data/validators'
import { PropertyRouteType } from '../../data/propertyRoute'
import { useForceUpdate } from '../Hooks'
import * as AppContext from '../AppContext'

export interface ChangeEvent {
  newValue: any;
  oldValue: any;
  originalEvent?: React.SyntheticEvent;
}

export interface LineBaseProps<V = unknown> extends StyleOptions {
  ctx: TypeContext<V>;
  unit?: string;
  format?: string;
  label?: React.ReactNode;
  labelIcon?: React.ReactNode;
  visible?: boolean;
  hideIfNull?: boolean;
  onChange?: (e: ChangeEvent) => void;
  error?: string | null;
  resetValidationError?: (val: any) => string | undefined;
  extraButtons?: (c: LineBaseController<any, V>) => React.ReactNode;
  extraButtonsBefore?: (c: LineBaseController<any, V>) => React.ReactNode;
  labelHtmlAttributes?: React.LabelHTMLAttributes<HTMLLabelElement>;
  formGroupHtmlAttributes?: React.HTMLAttributes<any>;
  helpText?: React.ReactNode | null | ((c: LineBaseController<any, V>) => React.ReactNode | null);
  helpTextOnTop?: React.ReactNode | null | ((c: LineBaseController<any, V>) => React.ReactNode | null);
  mandatory?: boolean | "warning";
}

export function useController<C extends LineBaseController<P, V>, P extends LineBaseProps<V> & { ref?: React.Ref<C> }, V>(controllerType: new () => C, props: P): C {
  var controller = React.useMemo<C>(() => new controllerType(), []);
  controller.init(props);
  React.useImperativeHandle(props.ref, () => controller, []);
  return controller;
}

export class LineBaseController<P extends LineBaseProps<V>, V> {

  static propEquals<V>(prev: LineBaseProps<V>, next: LineBaseProps<V>): boolean {
    if (next.extraButtons || prev.extraButtons)
      return false;

    if (next.extraButtonsBefore || prev.extraButtonsBefore)
      return false;

    if (typeof next.helpText == "function" || typeof prev.helpText == "function")
      return false;

    if (typeof next.helpTextOnTop == "function" || typeof prev.helpTextOnTop == "function")
      return false;

    if (next.labelIcon || prev.labelIcon)
      return false;

    // The context is compared by what the line can see (TypeContext.equals), never by walking the entity
    // it points to; the remaining props (label elements, style options, …) are small and stay deep.
    const { ctx: prevCtx, ...prevRest } = prev;
    const { ctx: nextCtx, ...nextRest } = next;

    if (!TypeContext.equals(prevCtx, nextCtx))
      return false;

    if (Dic.equals(prevRest, nextRest, true))
      return true; //For Debugging

    return false;
  }

  props!: P;
  forceUpdate!: () => void;
  changes!: number;
  setChanges!: (changes: React.SetStateAction<number>) => void;

  init(p: P): void {
    this.props = this.expandProps(p);
    this.forceUpdate = useForceUpdate();
    [this.changes, this.setChanges] = React.useState(0);
  }

  setValue(val: V, event?: React.SyntheticEvent): void {
    var oldValue = this.props.ctx.value;
    this.props.ctx.value = val;
    this.setChanges(c => c + 1);
    this.validate();
    this.forceUpdate();
    if (this.props.onChange)
      this.props.onChange({ oldValue: oldValue, newValue: val, originalEvent: event });
  }

  getError(): string | null | undefined {
    return this.props.error == undefined ? this.props.ctx.error : this.props.error;
  }

  getErrorClass(extraClasses?: "border"): string | undefined {

    return this.getError() ? classes("has-error", extraClasses) : undefined;
  }

  errorAttributes(): React.HTMLAttributes<any> | undefined {

    const error = this.getError();

    if (!error)
      return undefined;

    return {
      title: error,
      "data-error-path": this.props.ctx.prefix
    } as any;
  }

  validate(): void {
    const error = this.props.resetValidationError ? this.props.resetValidationError(this.props.ctx.value) : this.defaultResetValidationError(this.props.ctx.value);
    this.props.ctx.error = error;
    if (this.props.ctx.frame)
      this.props.ctx.frame.revalidate();
  }

  defaultResetValidationError(val: V): string | undefined {
    // Match NotNullValidator: a non-nullable field is "not set" when null/undefined OR an empty string
    // (`=== ""` is a strict compare — never coerces a Temporal, unlike `== ""`; see the AutoLine note).
    if (!this.props.ctx.memberType!.isNullable && (val == undefined || (val as unknown) === ""))
      return ValidationMessage._0IsNotSet.niceToString(typeof this.props.label == "string" ? this.props.label : this.props.ctx.niceName());

    return undefined;
  }

  expandProps(props: P): P {

    const { ctx,
      readonlyAsPlainText, formSize, formGroupStyle, labelColumns, placeholderLabels, readOnly, valueColumns,
      ...otherProps
    } = props as LineBaseProps;

    const so: StyleOptions = { readonlyAsPlainText, formSize, formGroupStyle, labelColumns, placeholderLabels, readOnly, valueColumns };

    // ALTEA: the line has NO `type` prop — its type facet comes from the ctx (ctx.memberType: the
    // PropertyRoute's FieldInfo, or a bare TypeReference for FilterBuilder value editors).
    const p = { ctx: ctx.subCtx(so) } as LineBaseProps as P;

    this.getDefaultProps(p);
    this.overrideProps(p, otherProps as P);
    runTasks(this as any, p as any, props as any);

    return p;
  }

  overrideProps(p: P, overridenProps: P): void {
    const labelHtmlAttributes = { ...p.labelHtmlAttributes, ...Dic.simplify(overridenProps.labelHtmlAttributes) };
    Dic.assign(p, Dic.simplify(overridenProps))
    p.labelHtmlAttributes = labelHtmlAttributes;
  }

  getDefaultProps(p: P): void {
  }


  baseHtmlAttributes(): React.HTMLAttributes<any> {
    return {
      'data-property-path': this.props.ctx.propertyPath,
      'data-property-route': this.props.ctx.propertyRoutePath,
      'data-changes': this.changes,
    } as any;
  }

  baseAriaAttributes(): React.AriaAttributes {
    const p = this.props;

    const ids: string[] = [];
    if (p.helpText) ids.push(this.props.ctx.getUniqueId("help"));
    if (this.getError()) ids.push(this.props.ctx.getUniqueId("error"));

    // formGroupStyle "None" renders no <label> element at all, so a line using it left its control with no
    // name unless the call site remembered to spell one out. The label the line WAS given is the name it
    // would have had, so it becomes the control's own. Only for "None": every other style renders a real
    // label, and "SrOnly" renders one that is merely hidden.
    // Never over an aria-label the call site spelled out: the lines disagree about whether they spread
    // valueHtmlAttributes before or after these, so the order cannot be relied on to settle it.
    const explicit = (p as { valueHtmlAttributes?: React.HTMLAttributes<any> }).valueHtmlAttributes?.["aria-label"];
    const label = explicit ?? (typeof p.label == "string" ? p.label : p.ctx.propertyRoute?.fieldInfo?.niceToString());

    return {
      "aria-readonly": p.ctx.readOnly || undefined,
      "aria-describedby": ids.length ? ids.join(" ") : undefined,
      "aria-label": p.ctx.formGroupStyle == "None" ? label : undefined
    };
  }

  extendedAriaAttributes(): React.AriaAttributes {
    return {
      ...this.baseAriaAttributes(),
      // The visible asterisk comes from the field being non-nullable (see FormGroup's requiredIndicator),
      // and it is aria-hidden, so this attribute is the only thing that tells a screen reader a field is
      // required. Reading it from `mandatory` alone meant every field required by the SCHEMA but not
      // marked at the call site showed the asterisk and reported aria-required="false" — the opposite of
      // the truth. Same source as the indicator, and omitted rather than false so it is stated once.
      "aria-required": this.mandatoryClass || this.props.mandatory
        || (this.props.ctx.propertyRoute?.fieldInfo && !this.props.ctx.propertyRoute.fieldInfo.isNullable) ? true : undefined,
      "aria-invalid": !!this.getError() || undefined
    };
  }


  get mandatoryClass(): "sf-mandatory-warning" | "sf-mandatory" | null {

    if (this.props.mandatory) {
      const val = this.props.ctx.value;
      if (val == null || val === "" || Array.isArray(val) && val.length == 0) {
        if (this.props.mandatory == "warning")
          return "sf-mandatory-warning";
        else
          return "sf-mandatory";
      }
    }

    return null;
  }

  get isHidden(): boolean | undefined {
    // ALTEA DIVERGENCE: strict `=== ""` (not Signum's loose `== ""`). altea dates are Temporal.PlainDate
    // OBJECTS (luxon→Temporal), and `object == ""` forces ToPrimitive → Temporal.PlainDate.valueOf(), which
    // throws "Cannot use valueOf" by design. `== undefined` still catches null/undefined without coercing.
    return this.props.ctx.memberType == null || this.props.visible == false || this.props.ctx.binding.getIsHidden() || this.props.hideIfNull && (this.props.ctx.value == undefined || this.props.ctx.value === "");
  }
}

export function setRefProp(propRef: React.Ref<HTMLElement> | undefined, node: HTMLElement | null): void {
  if (propRef) {
    if (typeof propRef == "function")
      propRef(node);
    else
      (propRef as React.MutableRefObject<HTMLElement | null>).current = node;
  }
}

export function useInitiallyFocused(initiallyFocused: boolean | number | undefined, inputElement: React.RefObject<HTMLElement | null>): void {
  React.useEffect(() => {
    if (initiallyFocused) {
      window.setTimeout(() => {
        let element = inputElement?.current;
        if (element) {
          if (element instanceof HTMLInputElement)
            element.setSelectionRange(0, element.value.length);
          else if (element instanceof HTMLTextAreaElement)
            element.setSelectionRange(0, element.value.length);
          element.focus();
        }
      }, initiallyFocused == true ? 0 : initiallyFocused as number);
    }

  }, []);
}

export function genericMemo<T, P = {}>(render: (props: P) => React.ReactNode | null, propsAreEqual?: (prevProps: P, nextProps: P) => boolean): (props: P) => React.ReactNode | null {
  return React.memo(render, propsAreEqual) as any;
}

export type LineTask = (lineBase: LineBaseController<LineBaseProps, unknown>, state: LineBaseProps, originalProps: LineBaseProps) => void;

declare module "../AppContext" {
  interface IClientState {
    lineTasks?: LineTask[];
  }
}

/**
 * The line tasks are the one registry in the workspace with TWO kinds of contributor, and that is why they
 * are split in two:
 *  - the FRAMEWORK's own tasks are pushed onto {@link defaultTasks} at module-EVALUATION time, right below
 *    each task's definition and in the sibling Line files. Nothing re-imports a module, so those can never
 *    duplicate — but they also cannot be re-registered, so they must not live in a resettable slice.
 *  - a MODULE's tasks (altea-auth's property authorization, altea-help's help icon) are pushed from its
 *    `start()`, which a host re-runs on a credential change.
 * So the two lists are kept SEPARATE and run in sequence — framework first, then module, which is the
 * order they were already registered in. `defaultTasks` is never reset; the module slice is dropped with
 * every other registration and comes back with the next run. Concatenating at RUN time (rather than seeding
 * the slice from `defaultTasks`) also means a framework module imported late — the admin bundle is a
 * dynamic import — cannot miss the window in which the slice was first created.
 */
export const defaultTasks: LineTask[] = [];

/** The tasks a MODULE registers from its `start()`. Framework tasks go on {@link defaultTasks}. */
export function tasks(): LineTask[] {
  return AppContext.clientState.lineTasks ??= [];
}

export function runTasks(lineBase: LineBaseController<LineBaseProps, unknown>, state: LineBaseProps, originalProps: LineBaseProps): void {
  defaultTasks.forEach(t => t(lineBase, state, originalProps));
  tasks().forEach(t => t(lineBase, state, originalProps));
}

defaultTasks.push(taskSetNiceName);
export function taskSetNiceName(lineBase: LineBaseController<LineBaseProps, unknown>, state: LineBaseProps): void {
  if (state.label === undefined &&
    state.ctx.propertyRoute &&
    state.ctx.propertyRoute.propertyRouteType == PropertyRouteType.FieldOrProperty) {
    // ALTEA: member is the name string; its metadata (Signum's MemberInfo) lives on fieldInfo.
    state.label = state.ctx.propertyRoute.fieldInfo!.niceToString();
  }
}

// Signum's `taskSetReadOnlyProperty` — the STATIC half of the field's own declaration
// (`@isReadOnly(true)`), which needs no instance and so applies even in a route-only context. The
// PREDICATE form and the entity-level rule are the next task's business, since both need the entity the
// line is bound to; `FieldInfo.isReadOnlyFor` covers all three, so this is a short-circuit of it rather
// than a separate source.
defaultTasks.push(taskSetReadOnlyProperty);
export function taskSetReadOnlyProperty(lineBase: LineBaseController<LineBaseProps, unknown>, state: LineBaseProps): void {
  if (state.ctx.styleOptions.readOnly === undefined && !state.ctx.readOnly &&
    state.ctx.propertyRoute &&
    state.ctx.propertyRoute.propertyRouteType == PropertyRouteType.FieldOrProperty &&
    state.ctx.propertyRoute.fieldInfo!.isReadOnly === true) {
    state.ctx.readOnly = true;
  }
}

defaultTasks.push(taskSetReadOnly);
export function taskSetReadOnly(lineBase: LineBaseController<LineBaseProps, unknown>, state: LineBaseProps): void {
  if (state.ctx.styleOptions.readOnly === undefined && !state.ctx.readOnly &&
    state.ctx.bindingIsReadonly) {
    state.ctx.readOnly = true;
  }
}

defaultTasks.push(taskSetMandatory);
export function taskSetMandatory(lineBase: LineBaseController<LineBaseProps, unknown>, state: LineBaseProps): void {
  if (state.mandatory != undefined ||
    !state.ctx.propertyRoute ||
    state.ctx.propertyRoute.propertyRouteType != PropertyRouteType.FieldOrProperty)
    return;

  const fieldInfo = state.ctx.propertyRoute.fieldInfo!;

  if (fieldInfo.array) {
    // A non-null COLLECTION means "not null", not "non-empty" — mirroring the server's implicit-NotNull,
    // which exempts arrays (computeNeedsImplicitNotNull). What DOES make a collection mandatory is an
    // explicit "at least one" count rule: Signum computes MemberInfo.Required for an MList from exactly
    // `CountIsValidator.IsGreaterThanZero` (@countIsValidator(ComparisonType.GreaterThan, 0)).
    if (fieldInfo.validators.some(v => v.isGreaterThanZero))
      state.mandatory = true;
    return;
  }

  if (fieldInfo.isRequired)
    state.mandatory = true;
}
