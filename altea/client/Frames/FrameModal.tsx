// Ported from Signum.React/Frames/FrameModal.tsx — copy-and-fix (faithful, replaces the earlier
// reconstruction). altea fixes: import paths (ViewPromise←EntitySettings, ReadonlyBinding←entities/
// binding, entityInfo/GraphExplorer←Reflection); ModifiableEntity→BaseEntity; the local getTypeName
// (Signum read `.EntityType`/`.Type`) delegates to Reflection.getTypeName + isEntityPack; `.Type`→
// getTypeName/tryGetTypeInfo(entity); entity `.modified`→isGraphModified; `.isNew` cast to Entity;
// isTypeModel(name) has no altea equivalent → `validate` defaults false (validation is save-path).
import * as React from 'react'
import { openModal, FunctionalAdapter } from '../Modals'
import type { IModalProps, IHandleKeyboard, IGetUIState, UIState } from '../Modals'
import MessageModal from '../Modals/MessageModal'
import { Navigator } from '../Navigator'
import { ViewPromise } from '../EntitySettings'
import * as AppContext from '../AppContext';
import { ButtonBar } from './ButtonBar'
import type { ButtonBarHandle } from './ButtonBar'
import { ValidationError } from '../Services'
import { classes, ifError } from '../../data/globals'
import { TypeContext } from '../TypeContext'
import type { StyleOptions, EntityFrame, IHasChanges, ButtonsContext } from '../TypeContext'
import { Entity, BaseEntity, EmbeddedEntity } from '../../data/entity'
import type { Lite } from '../../data/lite'
import type { EntityPack } from '../../data/entityPack'
import { JavascriptMessage, FrameMessage, SaveChangesMessage } from '../../data/uiMessages'
import { isEntityPack } from '../../data/entityPack'
import { isGraphModified } from '../../data/changes'
import { Serializer } from '../../data/serializer'
import { GraphExplorer, tryGetTypeInfo, getTypeName as reflectGetTypeName, entityInfo } from '../Reflection'
import { PropertyRoute, isOwnedPart } from '../../data/propertyRoute'
import { ReadonlyBinding } from '../binding'
import { ValidationErrors } from './ValidationErrors'
import type { ValidationErrorsHandle } from './ValidationErrors'
import { renderWidgets } from './Widgets'
import type { WidgetContext } from './Widgets'
import { Operations, EntityOperationContext } from '../Operations'
import { ErrorBoundary } from '../Components';
import type { BsSize } from '../Components';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import "./Frames.css"
import { AutoFocus } from '../Components/AutoFocus';
import { useStateWithPromise, useForceUpdate } from '../Hooks'
import { Modal } from 'react-bootstrap'
import { ModalFooterButtons, ModalHeaderButtons } from '../Components/ModalHeaderButtons'
import WidgetEmbedded from './WidgetEmbedded'
import SaveChangesModal from '../Modals/SaveChangesModal';
import { LinkButton } from '../Basics/LinkButton';

interface FrameModalProps<T extends BaseEntity> extends IModalProps<T | undefined> {
  title?: React.ReactNode | null;
  subTitle?: React.ReactNode | null;
  entityOrPack: Lite<T & Entity> | T | EntityPack<T>;
  propertyRoute?: PropertyRoute;
  isOperationVisible?: (eoc: EntityOperationContext<T & Entity>) => boolean;
  validate?: boolean;
  requiresSaveOperation?: boolean;
  avoidPromptLoseChange?: boolean;
  extraProps?: {}
  getViewPromise?: (e: T) => (undefined | string | ViewPromise<T>);
  buttons?: Navigator.ViewButtons;
  allowExchangeEntity?: boolean;
  readOnly?: boolean;
  modalSize?: BsSize;
  createNew?: () => Promise<EntityPack<T> | undefined>;
  ref?: React.Ref<IHandleKeyboard & IGetUIState>
}

let modalCount = 0;

interface FrameModalState<T extends BaseEntity> {
  pack: EntityPack<T>;
  lastEntity: string;
  refreshCount: number;
  getComponent: (ctx: TypeContext<T>) => React.ReactElement;
  executing?: boolean;
}

export function FrameModal<T extends BaseEntity>(p: FrameModalProps<T>): React.JSX.Element {

  const [state, setState] = useStateWithPromise<FrameModalState<T> | undefined>(undefined);
  const [show, setShow] = React.useState(true);
  const prefix = React.useMemo(() => "modal" + (modalCount++), []);

  const okClicked = React.useRef(false);
  const buttonBar = React.useRef<ButtonBarHandle>(null);
  const entityComponent = React.useRef<React.Component>(null);
  const validationErrors = React.useRef<ValidationErrorsHandle>(null);
  const frameRef = React.useRef<EntityFrame<T> | undefined>(undefined);
  // Names the dialog through aria-labelledby on the <Modal> below. Unique per instance because search,
  // selector and frame dialogs are opened nested here, so a fixed id would be ambiguous.
  const titleId = React.useId();

  const forceUpdate = useForceUpdate();

  React.useImperativeHandle(p.ref, () => ({
    handleKeyDown(e: KeyboardEvent) {
      buttonBar.current && buttonBar.current.handleKeyDown(e);
    },
    getUIState(): UIState {
      return { name: "FrameModal", context: state?.pack ?? null };
    }
  }), [state]);
  const typeName = getTypeName(p.entityOrPack);
  const typeInfo = tryGetTypeInfo(typeName);


  React.useEffect(() => {
    Navigator.toEntityPack(p.entityOrPack)
      .then(pack => loadComponent(pack).promise.then(getComponent => setPack(pack, getComponent)));
  }, [p.entityOrPack]);

  function loadComponent(pack: EntityPack<T>, forceViewName?: string | ViewPromise<T>) {

    if (forceViewName) {
      if (forceViewName instanceof ViewPromise)
        return forceViewName;

      return Navigator.getViewPromise(pack.entity, forceViewName);
    }

    const result = p.getViewPromise && p.getViewPromise(pack.entity);

    var viewPromise = result instanceof ViewPromise ? result : Navigator.getViewPromise(pack.entity, result);

    if (p.extraProps)
      viewPromise = viewPromise.withProps(p.extraProps);

    return viewPromise;
  }

  function setPack(pack: EntityPack<T>, getComponent: (ctx: TypeContext<T>) => React.ReactElement, callback?: () => void) {
    // From the previous state, not the rendered one: a frame captured before an earlier reload (e.g. by an operation that reloads twice) would repeat the same refreshCount
    setState(prev => ({
      pack,
      lastEntity: pack == prev?.pack ? prev!.lastEntity : Serializer.dump(pack.entity),
      getComponent,
      refreshCount: prev ? prev.refreshCount + 1 : 0
    })).then(callback);
  }

  function getSaveChangesOperations() {

    const frame = frameRef.current;

    if (frame == null)
      return [];

    const ti = tryGetTypeInfo(frame.pack.entity)

    const pack = frame.pack;

    const buttonContext: ButtonsContext = {
      frame: frame as unknown as EntityFrame<BaseEntity>,
      pack: pack,
      isOperationVisible: p.isOperationVisible,
      tag: "SaveChangesModal"
    };

    return ti == null ? [] : Operations.operationInfos(ti)
      .filter(oi => oi.canBeNew || !(pack.entity as unknown as Entity).isNew)
      .filter(oi => oi.operationType == "Execute" && oi.canBeModified)
      .map(oi => EntityOperationContext.fromEntityPack<T & Entity>(frame, pack as EntityPack<T & Entity>, oi.key)!)
      .filter(eoc => (eoc.settings?.showOnSaveChangesModal ?? Operations.Defaults.isSave(eoc.operationInfo)))
      .filter(eoc => eoc.isVisibleInButtonBar(buttonContext));
  }

  function handleOkClicked(): void {
    const pack = state?.pack;
    if (hasChanges() &&
      (p.requiresSaveOperation != undefined ? p.requiresSaveOperation : Navigator.typeRequiresSaveOperation(getTypeName(pack!.entity)))) {
      MessageModal.show({
        title: SaveChangesMessage.ThereAreChanges.niceToString(),
        message: JavascriptMessage.saveChangesBeforeOrPressCancel.niceToString(),
        buttons: "ok",
        style: "warning",
        icon: "warning"
      });
    }
    else {

      if (!p.validate) {

        okClicked.current = true;
        setShow(false)

        return;
      }

      Navigator.API.validateEntity(pack!.entity as unknown as Entity)
        .then(() => {
          okClicked.current = true;
          setShow(false);
        }, ifError(ValidationError, e => {
          GraphExplorer.setModelState(pack!.entity, e.modelState, "");
          forceUpdate();
        }));
    }
  }

  function hasChanges() {
    return state != null && computeHasChanges(state, entityComponent);
  }

  function handleCancelClicked() {

    if (hasChanges() && !p.avoidPromptLoseChange) {
      SaveChangesModal.show({ eocs: getSaveChangesOperations() })
        .then(result => {
          if (result == "loseChanges")
            setShow(false);

          if (result instanceof EntityOperationContext) {

            frame.execute(() => {
              result.onExecuteSuccess = pack => {
                Operations.notifySuccess();
                frameRef.current!.onClose?.(pack);
                return Promise.resolve();
              };

              return result.defaultClick();
            });
          }
        });
    }
    else {
      setShow(false);
    }
  }

  function handleOnExited() {
    if (okClicked.current)
      p.onExited!(state!.pack.entity);
    else if (state == null)
      p.onExited!(undefined);
    else {
      if (p.buttons == "close") { //Even if you cancel, maybe you have executed an operation
        p.onExited!(isGraphModified(state.pack.entity) ? undefined : state.pack.entity);
      }
      else {
        p.onExited!(undefined);
      }
    }
  }

  var settings = state && Navigator.getSettings(getTypeName(state.pack.entity));

  let frame: EntityFrame<T>;
  let wc: WidgetContext<BaseEntity> | undefined = undefined;
  let styleOptions: StyleOptions;
  let ctx: TypeContext<any>;

  // A `@part` continues the route it was opened FROM rather than re-rooting (PropertyRoute.isOwnedPart),
  // so its lines keep looking their rules up under the owner — the one spelling they are stored under.
  const partCtor = typeInfo?.ctor;
  const pr = typeInfo && !isOwnedPart(partCtor) ? PropertyRoute.root(typeInfo.ctor!) :
    isOwnedPart(partCtor) ? p.propertyRoute?.continueAsPart(partCtor) : p.propertyRoute;
  if (!pr)
    throw new Error(typeInfo
      ? `"${typeName}" is an embedded entity or a @part: it can only be opened from its owner, with the owner's propertyRoute`
      : `No TypeInfo for "${typeName}" found`);

  if (state) {
    frame = {
      tabs: undefined,
      frameComponent: { forceUpdate: forceUpdate, type: FrameModalEx },
      entityComponent: entityComponent.current,
      onReload: (pack, reloadComponent, callback) => {
        const newPack = pack || state!.pack;
        if (reloadComponent) {
          setState(undefined)
            .then(() => loadComponent(newPack, reloadComponent == true ? undefined : reloadComponent).promise)
            .then(getComponent => setPack(newPack, getComponent, callback));
        }
        else {
          setPack(newPack, state!.getComponent, callback);
        }
      },
      pack: state.pack,
      onClose: (newPack?: EntityPack<T>) => p.onExited!(newPack?.entity),
      revalidate: () => validationErrors.current && validationErrors.current.forceUpdate(),
      setError: (modelState, initialPrefix = "") => {
        GraphExplorer.setModelState(state.pack.entity, modelState, initialPrefix!);
        forceUpdate();
      },
      refreshCount: state.refreshCount,
      createNew: p.createNew,
      allowExchangeEntity: p.buttons == "close" && (p.allowExchangeEntity ?? true),
      prefix: prefix,
      isExecuting: () => state.executing == true,
      execute: async action => {
        if (state.executing)
          return;

        state.executing = true;
        forceUpdate();
        try {
          await action();

        } finally {
          state.executing = undefined;
          forceUpdate();
        }
      }
    };
    styleOptions = {
      readOnly: p.readOnly != undefined ? p.readOnly : Navigator.isReadOnly(state.pack, { isEmbedded: p.propertyRoute?.type.is(EmbeddedEntity) }),
      frame: frame as unknown as EntityFrame<BaseEntity>,
    };

    ctx = new TypeContext(undefined, styleOptions, pr, new ReadonlyBinding(state.pack.entity, ""), prefix!);

    wc = { ctx: ctx, frame: frame as unknown as EntityFrame<BaseEntity> };
  }

  return (
    <Modal
      size={p.modalSize ?? settings?.modalSize ?? "lg" as any}
      show={show}
      onExited={handleOnExited}
      onHide={handleCancelClicked}
      className="sf-frame-modal"
      dialogClassName={classes(settings?.modalDialogClass, settings?.modalMaxWidth ? "modal-max-width" : undefined)}
      enforceFocus={settings?.enforceFocusInModal ?? true}
      fullscreen={settings?.modalFullScreen ? true : undefined}
      // A screen reader names a dialog ONCE, when the focus enters it — before the pack has loaded, while the
      // title still reads "Loading...". Until then it is named from what is already known (a lite's toStr,
      // else the type); once loaded, from the title as before.
      {...(state?.pack ? { "aria-labelledby": titleId } : { "aria-label": initialName(p.entityOrPack, p.title) })}
    >
      <ModalHeaderButtons headingInChildren onClose={p.buttons == "close" ? handleCancelClicked : undefined} stickyHeader={settings?.stickyHeader}>
        <FrameModalTitle titleId={titleId} pack={state?.pack} pr={p.propertyRoute} title={p.title} subTitle={p.subTitle} getViewPromise={p.getViewPromise as any} widgets={wc && renderWidgets(wc, settings?.stickyHeader)} />
      </ModalHeaderButtons>
      {state && renderBody(state)}
      {p.buttons == "ok_cancel" && <ModalFooterButtons
        onOk={handleOkClicked}
        onCancel={handleCancelClicked}
        okDisabled={!state}>
      </ModalFooterButtons>
      }
    </Modal>
  );

  function renderBody(pc: FrameModalState<T>) {

    frameRef.current = frame;

    return (
      <div className="modal-body" style={pc.executing == true ? { opacity: ".6" } : undefined}>
        {wc && <WidgetEmbedded widgetContext={wc} >
          <div className="sf-button-widget-container">
            {entityComponent.current && <ButtonBar ref={buttonBar} frame={frame as unknown as EntityFrame<BaseEntity>} pack={pc.pack} isOperationVisible={p.isOperationVisible as any} />}
          </div>
          <ValidationErrors ref={validationErrors} entity={pc.pack.entity} prefix={prefix} />
          <div className="sf-main-control" data-refresh-count={pc.refreshCount} data-main-entity={entityInfo(ctx.value)}>
            <ErrorBoundary>
              {pc.getComponent && <AutoFocus>{FunctionalAdapter.withRef(pc.getComponent(ctx), c => setComponent(c))}</AutoFocus>}
            </ErrorBoundary>
          </div>
        </WidgetEmbedded>}
      </div>
    );
  }

  function setComponent(c: React.Component | null) {
    if (c && entityComponent.current != c) {
      (entityComponent as React.RefObject<React.Component | null>).current = c;
      forceUpdate();
    }
  }
}

const FrameModalEx = FrameModal;

function initialName(entityOrPack: Lite<Entity> | BaseEntity | EntityPack<BaseEntity>, title: React.ReactNode | undefined): string {
  if (typeof title == "string" && title)
    return title;

  const known = (isEntityPack(entityOrPack) ? entityOrPack.entity : entityOrPack).toString();

  return known || tryGetTypeInfo(getTypeName(entityOrPack))?.getNiceName() || JavascriptMessage.loading.niceToString();
}

function getTypeName(entityOrPack: Lite<Entity> | BaseEntity | EntityPack<BaseEntity>): string {
  return isEntityPack(entityOrPack) ? reflectGetTypeName(entityOrPack.entity) : reflectGetTypeName(entityOrPack);
}

export namespace FrameModalManager {
  export function openView<T extends BaseEntity>(entityOrPack: Lite<T & Entity> | T | EntityPack<T>, options: Navigator.ViewOptions<T>): Promise<T | undefined> {

    return openModal<T>(<FrameModal
      entityOrPack={entityOrPack}
      readOnly={options.readOnly}
      modalSize={options.modalSize}
      propertyRoute={options.propertyRoute}
      getViewPromise={options.getViewPromise}
      isOperationVisible={options.isOperationVisible as any}
      requiresSaveOperation={options.requiresSaveOperation}
      avoidPromptLoseChange={options.avoidPromptLoseChange}
      extraProps={options.extraProps}
      validate={options.validate ?? false}
      title={options.title}
      subTitle={options.subTitle}
      createNew={options.createNew}
      allowExchangeEntity={options.allowExchangeEntity}
      buttons={options.buttons ?? Navigator.typeDefaultButtons(getTypeName(entityOrPack), options.propertyRoute?.type.is(EmbeddedEntity))} />);
  }
}

// Only the entity title is the heading, and so the dialog's name (aria-labelledby titleId): the whole header
// used to be one <h1>, so every widget button in it was part of the heading and of the name. The expand link,
// the type sub-title and the widgets sit next to it; h1.sf-modal-heading keeps the old size.
export function FrameModalTitle({ titleId, pack, pr, title, subTitle, widgets, getViewPromise }: {
  titleId?: string, pack?: EntityPack<BaseEntity>, pr?: PropertyRoute, title: React.ReactNode, subTitle?: React.ReactNode | null, widgets: React.ReactNode, getViewPromise?: (e: BaseEntity) => (undefined | string | ViewPromise<BaseEntity>);
}): React.ReactElement {

  if (!pack)
    return <h1 className="sf-modal-heading" id={titleId}><span className="sf-entity-title">{JavascriptMessage.loading.niceToString()}</span></h1>;

  const entity = pack.entity;

  if (title === undefined) {
    title = Navigator.renderEntity(entity) ?? "";
  }

  if (subTitle === undefined) {
    subTitle = Navigator.getTypeSubTitle(entity, pr);
  }

  return (
    // With no title the sub-title block is what names the dialog, as the whole header did before.
    <div id={title == null ? titleId : undefined}>
      {title != null && <>
        <h1 className="sf-modal-heading" id={titleId}><span className="sf-entity-title">{title}</span></h1>&nbsp;
        {renderExpandLink(pack.entity)}
      </>
      }
      {(subTitle || widgets) &&
        <div className="sf-entity-sub-title">
          {subTitle && <small className="sf-type-nice-name text-muted"> {subTitle}</small>}
          {widgets}
        </div>
      }
    </div>
  );

  function renderExpandLink(entity: BaseEntity) {

    if (entity == undefined || (entity as Entity).isNew)
      return undefined;

    const ti = tryGetTypeInfo(entity);

    // The link opens the entity's own page, so it asks what a search does: an embedded or a `@part`
    // ("IsLine") is only ever viewed from its owner.
    if (ti == undefined || !Navigator.isViewable(ti.ctor! as any, { isSearch: "main" }))
      return undefined;

    return (
      <LinkButton className="sf-popup-fullscreen sf-pointer" tabIndex={0} onClick={handlePopupFullScreen} onAuxClick={handlePopupFullScreen} title={FrameMessage.Fullscreen.niceToString()}>
        <FontAwesomeIcon aria-hidden={true} icon="up-right-from-square" />
      </LinkButton>
    );
  }


  function handlePopupFullScreen(e: React.MouseEvent<any>) {
    e.preventDefault();

    var entity = pack!.entity;

    var vp = getViewPromise && getViewPromise(entity);
    AppContext.pushOrOpenInTab(Navigator.navigateRoute(entity as Entity, typeof vp == "string" ? vp : undefined), e);
  }
}

/** The state `computeHasChanges` needs — the two frames keep different shapes around it. */
export interface HasChangesState {
  executing?: boolean;
  lastEntity: string;
  pack: EntityPack<BaseEntity>;
}

/**
 * Whether the entity behind a frame differs from what was loaded — the question the unsaved-changes
 * prompt and the beforeunload guard both ask. ONE implementation for both frames: the page's copy had
 * drifted from the modal's, which is how the modal came to ignore `executing` (so an operation running on
 * the entity counted as an unsaved change) and the page came to ignore a component's own
 * `entityHasChanges` (so a view that answers for itself was not consulted at all).
 */
export function computeHasChanges(state: HasChangesState, entityComponent: React.RefObject<React.Component | null>): boolean {

  if (state.executing)
    return false;

  const hc = FunctionalAdapter.innerRef(entityComponent.current) as IHasChanges | null;
  if (hc?.entityHasChanges) {
    var result = hc.entityHasChanges();
    if (result != null)
      return result;
  }

  const entity = state.pack.entity;

  return isGraphModified(entity) && Serializer.dump(entity) != state.lastEntity;
}
