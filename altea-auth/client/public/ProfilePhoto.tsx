import * as React from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { classes } from "@altea/altea/data/globals";
import { useAPI } from "@altea/altea/client/Hooks";
import { Lite } from "@altea/altea/data/lite";
import { UserEntity } from "../../data/User";
import * as AppContext from "@altea/altea/client/AppContext";
import UserCircle, * as UserCircles from "./UserCircle";
import "./ProfilePhoto.css";

// Port of Signum.Authorization's Templates/ProfilePhoto.tsx — the user avatar, and
// more importantly the REGISTRY a directory module plugs into: `urlProviders`. Each provider is asked, in
// registration order, for a URL for this user at this size; the first non-null wins, and if none answers
// the avatar degrades to a UserCircle (small) or a person glyph (large).
//
// It lives here (not in a directory module) because it is the shared host both @altea/altea-auth-azuread
// and @altea/altea-auth-windowsad register into.
//
// A user's default lite is a UserLite (Signum's UserLiteModel), which carries the external id (Azure AD's
// object id) a provider may need; a provider returns null for a lite without it, which the UserCircle
// fallback then covers. A provider keyed on the user NAME (Windows AD's
// thumbnailPhoto route) works for both, since a UserEntity's toString IS its userName.

export type ProfilePhotoUrlProvider =
    (u: UserEntity | Lite<UserEntity>, size: number) => string | Promise<string | null> | null;

// In `AppContext.clientState`, not a module-level array — see the note on Navigator's entitySettings.
// altea-auth-azuread and altea-auth-windowsad each push a provider from their `start()`.
declare module "@altea/altea/client/AppContext" {
    interface IClientState {
        profilePhotoUrlProviders?: ProfilePhotoUrlProvider[];
    }
}

export function urlProviders(): ProfilePhotoUrlProvider[] {
    return AppContext.clientState.profilePhotoUrlProviders ??= [];
}

const urlCache = new Map<string, Promise<string | null> | string | null>();

export function clearCache(): void {
    urlCache.clear();
}

export default function ProfilePhoto(p: { user: UserEntity; size: number }): React.JSX.Element {
    const [imageError, setImageError] = React.useState(false);
    let url = useCachedUrl(p.user, p.size);

    React.useEffect(() => { setImageError(false); }, [url]);

    if (imageError)
        url = null;

    const color = p.user.isNew ? "gray" : UserCircles.Options.getUserColor(p.user.toLite());
    const iconSize = p.size >= 250 ? "10x" : `${Math.ceil(p.size / 25)}x`;
    const name = p.user.toString();

    return (
        <div className="user-profile-photo align-items-center d-flex justify-content-center"
            style={{ width: `${p.size}px`, height: `${p.size}px`, borderColor: !url ? color : undefined }}>
            {!url
                ? <FontAwesomeIcon role="img" icon="user" size={iconSize as never} color={color} />
                : <img src={url} style={{ maxWidth: `${p.size - 3}px`, maxHeight: `${p.size - 3}px` }}
                    alt={name} title={name} onError={() => setImageError(true)} />}
        </div>
    );
}

/** `decorative`: the user's name is shown next to the photo, so the photo is hidden from assistive
 * technology instead of naming the same user a second time. */
export function SmallProfilePhoto(p: {
    user: Lite<UserEntity>; size?: number; className?: string; fallback?: React.ReactNode; decorative?: boolean;
}): React.JSX.Element {
    // The url that loaded / failed, not a boolean: comparing against the current url resets both by itself when the
    // user changes, with no frame showing the previous user's state.
    const [loadedUrl, setLoadedUrl] = React.useState<string | null>(null);
    const [errorUrl, setErrorUrl] = React.useState<string | null>(null);
    const size = p.size ?? 22;
    const url = useCachedUrl(p.user, size);
    const name = p.user.toString();

    const hasImage = url != null && errorUrl !== url;
    const loaded = hasImage && loadedUrl === url;

    // A <span>, not a <div>: this sits beside the user's name inside the inline <span> that renderLite
    // returns, and a div is not allowed there. The class makes it an inline-flex box, so it keeps the
    // layout it had both as a flex item and inline next to text.
    // Fixed box and fixed image size: the space is reserved before the url resolves and while the image downloads, so the
    // neighbours do not move when the initials are swapped for the photo.
    return (
        <span className={classes("small-user-profile-photo", p.className)} style={{ width: `${size}px`, height: `${size}px` }}
            aria-hidden={p.decorative ? true : undefined}>
            {/* The initials stay until the photo has really loaded; meanwhile the image downloads hidden. */}
            {!loaded && (p.fallback ?? <UserCircle user={p.user} />)}
            {hasImage && <img key={url} src={url} width={size} height={size} alt={name} title={name}
                style={loaded ? undefined : { display: "none" }}
                onLoad={() => setLoadedUrl(url)} onError={() => setErrorUrl(url)} />}
        </span>
    );
}

function useCachedUrl(user: UserEntity | Lite<UserEntity>, size: number): string | null | undefined {
    // A new (unsaved) user has no identity to cache under, so ask the providers directly.
    return useAPI(() => user.id == null ? getFirstUrl(user, size) : getCachedFirstUrl(user, size), [user.id, size]);
}

function getCachedFirstUrl(user: UserEntity | Lite<UserEntity>, size: number): Promise<string | null> | string | null {
    const lite = user instanceof Lite ? user : user.toLite();
    const key = lite.key() + ":" + size;
    if (!urlCache.has(key))
        urlCache.set(key, getFirstUrl(user, size));
    return urlCache.get(key)!;
}

function getFirstUrl(user: UserEntity | Lite<UserEntity>, size: number): Promise<string | null> | string | null {
    for (const f of urlProviders()) {
        const result = f(user, size);
        if (result != null)
            return result;
    }
    return null;
}
