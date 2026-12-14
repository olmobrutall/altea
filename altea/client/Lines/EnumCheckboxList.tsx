// Ported from Signum.React/Lines/EnumCheckboxList.tsx — copy-and-fix. altea divergences:
//  - Signum's MList<V> is either a plain `V[]` (each element IS the value) or `@part` rows carrying the
//    enum on their `@valueField` (the row is created / removed per checkbox); the Signum.Entities MList
//    imports are dropped.
//  - the element VALUE is the enum's ordinal, not its member name (EnumSerializer: name on the wire,
//    ordinal in memory), so the options are resolved off `ctx.memberType.getEnum()` exactly as EnumLine
//    does, and the label goes through `Enum.niceName`. Signum read `TypeInfo.members`, whose keys are
//    NAMES — comparing those against the stored ordinals matched nothing.
//  - only the used getTimeMachineCheckboxIcon is imported (Signum also imported an unused
//    getTimeMachineIcon).
import * as React from 'react'
import { classes } from '../../data/globals'
import { Enum } from '../../data/enum'
import type { FieldInfo } from '../../data/reflection'
import { mlistItemContext, TypeContext } from '../TypeContext'
import { genericMemo, LineBaseController, useController } from '../Lines/LineBase'
import type { LineBaseProps } from '../Lines/LineBase'
import { getTimeMachineCheckboxIcon } from './TimeMachineIcon'
import { GroupHeader } from './GroupHeader'
import type { HeaderType } from './GroupHeader'
import type { JSX } from 'react'

// The collection is either a plain `V[]` (a model's field) or an entity's `@part` rows wrapping the enum
// on their `@valueField` (a persisted Signum MList<enum>); `ctx.value` holds whichever it is.
/** What the line binds to: a plain `V[]`, or `@part` rows carrying the value on `element`. */
export type EnumCheckboxListValue<V extends string | number> = V[] | { element: V }[];

export interface EnumCheckboxListProps<V extends string | number> extends LineBaseProps<EnumCheckboxListValue<V>> {
  data?: V[];
  columnCount?: number;
  columnWidth?: number;
  avoidFieldSet?: boolean | HeaderType;
  elementsHtmlAttributes?: React.HTMLAttributes<HTMLDivElement>;
  /** Rendered under an option while it is checked, outside its label. */
  onRenderFollowUp?: (val: V) => React.ReactNode;
  ref?: React.Ref<EnumCheckboxListController<V>>
}

export class EnumCheckboxListController<V extends string | number> extends LineBaseController<EnumCheckboxListProps<V>, EnumCheckboxListValue<V>> {

  override getDefaultProps(p: EnumCheckboxListProps<V>): void {
    super.getDefaultProps(p);
    p.columnWidth = 200;
    // ALTEA: the type facet comes from ctx.memberType (Signum's line `p.type`); for a collection line
    // that's the element (enum) type.
    const enumObj = this.getEnumObject(p);
    if (enumObj != null)
      p.data = Enum.values(enumObj as Record<string, string | number>).map(n => (enumObj as any)[n] as V);
  }

  getValueField(p: EnumCheckboxListProps<V> = this.props): FieldInfo | undefined {
    const mt = p.ctx.memberType;
    if (mt == null || mt.getEnum() != null)
      return undefined;
    return mt.typeInfo().valueField ?? undefined;
  }

  getEnumObject(p: EnumCheckboxListProps<V> = this.props): Record<string, string | number> | undefined {
    return (p.ctx.memberType?.getEnum() ?? this.getValueField(p)?.getEnum()) as Record<string, string | number> | undefined;
  }

  getElementValue(element: unknown): V {
    const vf = this.getValueField();
    return (vf ? (element as any)[vf.name] : element) as V;
  }

  handleOnChange = (event: React.ChangeEvent<HTMLInputElement>, val: V): void => {

    var list = this.props.ctx.value as unknown[];
    var toRemove = list.filter(e => this.getElementValue(e) == val)

    if (toRemove.length) {
      toRemove.forEach(e => list.remove(e));
      this.setValue(list as EnumCheckboxListValue<V>);
    }
    else {
      const vf = this.getValueField();
      if (vf == null)
        list.push(val);
      else {
        const ctor = this.props.ctx.memberType!.getFunction() as unknown as { create(v: object): unknown };
        list.push(ctor.create({ [vf.name]: val }));
      }
      this.setValue(list as EnumCheckboxListValue<V>);
    }
  }

}

export const EnumCheckboxList: <V extends string | number>(props: EnumCheckboxListProps<V>) => React.ReactNode | null =
  genericMemo(function EnumCheckboxList<V extends string | number>(props: EnumCheckboxListProps<V>) {
    const c = useController<EnumCheckboxListController<V>, EnumCheckboxListProps<V>, EnumCheckboxListValue<V>>(EnumCheckboxListController, props);
    const p = c.props;
    const baseId = React.useId();

    if (c.isHidden)
      return null;

    return (
      <GroupHeader className={classes("sf-checkbox-list", c.getErrorClass("border"))}
        ctx={p.ctx}
        label={p.label}
        labelIcon={p.labelIcon}
        avoidFieldSet={p.avoidFieldSet}
        role="group"
        ariaAttributes={p.ctx.readOnly ? c.baseAriaAttributes() : c.extendedAriaAttributes()}
        buttons={undefined}
        htmlAttributes={{ ...c.baseHtmlAttributes(), ...p.formGroupHtmlAttributes, ...c.errorAttributes() }} >
        {renderContent()}
      </GroupHeader >
    );

    function renderContent() {
      if (p.data == null)
        return null;

      var data = [...p.data];

      const values = (p.ctx.value as unknown[]).map(e => c.getElementValue(e));

      values.forEach(val => {
        if (!data.some(d => d == val))
          data.insertAt(0, val)
      });

      var ariaAtts = p.ctx.readOnly ? c.baseAriaAttributes() : c.extendedAriaAttributes();
      const fi = p.ctx.propertyRoute?.fieldInfo;
      const requiredIndicator = fi != null && !fi.isNullable && !ariaAtts['aria-readonly'];

      const enumObj = c.getEnumObject()!;

      var listCtx = mlistItemContext(p.ctx as TypeContext<unknown[]>);

      return (
        <div {...p.elementsHtmlAttributes}
          className={classes("sf-checkbox-elements", c.mandatoryClass, p.elementsHtmlAttributes?.className)}
          style={{ ...p.elementsHtmlAttributes?.style, ...getColumnStyle() }}>
          {data.map((val, i) => {
            // Not useId: the number of options changes when a value outside of data is unchecked.
            var controlId = baseId + "-" + String(val);
            var ectx = listCtx.firstOrNull(ec => c.getElementValue(ec.value) == val);
            var oldCtx = p.ctx.previousVersion == null || p.ctx.previousVersion.value == null ? null :
              listCtx.firstOrNull(el => el.previousVersion != null && c.getElementValue(el.previousVersion.value) == val);

            var checked = values.some(val2 => val2 == val);

            var label = (
              <label className={p.onRenderFollowUp ? undefined : "sf-checkbox-element"} key={String(val)} htmlFor={controlId}>
                {getTimeMachineCheckboxIcon({ newCtx: ectx, oldCtx: oldCtx, type: enumObj })}
                <input type="checkbox"
                  id={controlId}
                  className="form-check-input"
                  checked={checked}
                  disabled={p.ctx.readOnly}
                  name={String(val)}
                  onChange={e => c.handleOnChange(e, val)} />
                &nbsp;
                <span>{Enum.niceName(enumObj, val)}{requiredIndicator && <span aria-hidden="true" className="required-indicator">*</span>}</span>
              </label>
            );

            if (!p.onRenderFollowUp)
              return label;

            // The follow-up has controls of its own, so it cannot go inside the label. The div is there for
            // every option, checked or not, so checking one does not remount its checkbox.
            return (
              <div className="sf-checkbox-element" key={String(val)}>
                {label}
                {checked ? p.onRenderFollowUp(val) : undefined}
              </div>
            );
          })}
        </div>
      );
    }

    function getColumnStyle(): React.CSSProperties | undefined {

      if (p.columnCount && p.columnWidth)
        return {
          columns: `${p.columnCount} ${p.columnWidth}px`,
        };

      if (p.columnCount)
        return {
          columnCount: p.columnCount,
        };

      if (p.columnWidth)
        return {
          columnWidth: p.columnWidth,
        };

      return undefined;
    }
  });
