import * as React from "react";
import { useState } from "react";
import type { Entity } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import { cleanTypeName } from "@altea/altea/data/registration";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import { Finder } from "@altea/altea/client/Finder";
import MessageModal from "@altea/altea/client/Modals/MessageModal";
import { UserAssetClient } from "./UserAssetClient";
import { UserAssetMessage, UserAssetPreviewModel, EntityAction, type LiteConflictEmbedded } from "../data/UserAssets";

// Upload an exported XML, preview what it would create / override (New / Different per asset, matched by
// uuid), tick the ones to override, choose what each lite conflict becomes, then import.
export default function ImportAssetsPage(): React.JSX.Element {
    const [file, setFile] = useState<UserAssetClient.API.FileUpload | null>(null);
    const [model, setModel] = useState<UserAssetPreviewModel | null>(null);
    const [done, setDone] = useState(false);
    const forceUpdate = useForceUpdate();

    function handleFile(e: React.ChangeEvent<HTMLInputElement>): void {
        const f = e.currentTarget.files?.[0];
        if (f == null)
            return;
        const reader = new FileReader();
        reader.onload = () => {
            const fu: UserAssetClient.API.FileUpload = { fileName: f.name, content: reader.result as string };
            setFile(fu);
            setDone(false);
            UserAssetClient.API.importPreview(fu).then(m => setModel(m));
        };
        reader.readAsText(f);
    }

    function handleImport(): void {
        if (file != null && model != null)
            UserAssetClient.API.importAssets({ file, model }).then(() => setDone(true));
    }

    // Signum's handleChangeConflict: offer the same answer to every other conflict over the same entity.
    async function changeConflict(conflict: LiteConflictEmbedded, to: Lite<Entity> | null): Promise<void> {
        conflict.to = to;
        forceUpdate();
        if (to == null)
            return;
        const same = model!.lines.flatMap(l => l.liteConflicts ?? []).filter(c => c !== conflict && c.from.is(conflict.from));
        if (same.length === 0)
            return;
        const result = await MessageModal.show({
            title: "",
            message: UserAssetMessage.SameSelectionForAllConflictsOf0.niceToString(conflict.from.toString()),
            buttons: "yes_no",
        });
        if (result === "yes") {
            same.forEach(c => c.to = to);
            forceUpdate();
        }
    }

    async function findConflict(conflict: LiteConflictEmbedded): Promise<void> {
        const lite = await Finder.find(conflict.from.entityType);
        if (lite != null)
            await changeConflict(conflict, lite);
    }

    return (
        <div>
            <h2 className="display-6">{UserAssetMessage.ImportUserAssets.niceToString()}</h2>
            <p className="text-muted">{UserAssetMessage.SelectTheXmlFileWithTheUserAssetsThatYouWantToImport.niceToString()}</p>
            <input type="file" accept=".xml" className="form-control mb-3" style={{ maxWidth: "30rem" }} onChange={handleFile} />

            {model != null &&
                <table className="table table-sm">
                    <thead>
                        <tr><th>Type</th><th>{UserAssetMessage.ImportPreview.niceToString()}</th><th>Action</th><th>{UserAssetMessage.Import.niceToString()}</th></tr>
                    </thead>
                    <tbody>
                        {model.lines.flatMap((l, i) => [
                            <tr key={i}>
                                <td>{l.type}</td>
                                <td>{l.text}</td>
                                <td>{EntityAction[l.action]}</td>
                                <td>
                                    {l.action !== EntityAction.New &&
                                        <input type="checkbox" checked={l.overrideEntity}
                                            onChange={() => { l.overrideEntity = !l.overrideEntity; forceUpdate(); }} />}
                                </td>
                            </tr>,
                            ...(l.liteConflicts ?? []).length === 0 ? [] : [
                                <tr key={i + "-conflicts"}>
                                    <td></td>
                                    <td colSpan={3}>
                                        <div className="mb-1">
                                            {UserAssetMessage.LooksLikeSomeEntitiesIn0DoNotExistsOrHaveADifferentMeaningInThisDatabase.niceToString(l.text)}
                                        </div>
                                        <table className="table table-sm table-borderless mb-0">
                                            <tbody>
                                                {l.liteConflicts.map((c, j) =>
                                                    <tr key={j}>
                                                        <td><code>{c.propertyRoute}</code></td>
                                                        <td><code>{keyLong(c.from)}</code></td>
                                                        <td>
                                                            {c.to == null ? "—" : c.to.toString()}{" "}
                                                            <button type="button" className="btn btn-sm btn-link p-0 ms-2" onClick={() => findConflict(c)}>…</button>
                                                            {c.to != null &&
                                                                <button type="button" className="btn btn-sm btn-link p-0 ms-2" onClick={() => changeConflict(c, null)}>×</button>}
                                                        </td>
                                                    </tr>)}
                                            </tbody>
                                        </table>
                                    </td>
                                </tr>],
                        ])}
                    </tbody>
                </table>}

            {model != null && !done &&
                <button className="btn btn-primary" onClick={handleImport}>{UserAssetMessage.Import.niceToString()}</button>}
            {done && <p className="alert alert-success">{UserAssetMessage.SucessfullyImported.niceToString()}</p>}
        </div>
    );
}

function keyLong(lite: Lite<Entity>): string {
    return `${cleanTypeName(lite.entityType)};${String(lite.id)};${lite.toString()}`;
}
