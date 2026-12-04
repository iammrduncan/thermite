import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { CameraIcon, LogOutIcon, PaletteIcon, Trash2Icon } from "lucide-react";
import { type ChangeEvent, type FormEvent, useId, useRef, useState } from "react";
import * as Api from "./api.ts";
import { useAsync, useForm } from "./ui.tsx";

type ColorMode = "system" | "light" | "dark";

const COLOR_MODE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

const MAX_AVATAR_FILE_BYTES = 10 * 1024 * 1024;
const AVATAR_SIZE = 160;
const MAX_AVATAR_DATA_URL_LEN = 340_000;
const ALLOWED_AVATAR_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const AVATAR_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const USERNAME_RE = /^[A-Za-z0-9._-]+$/;

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

async function decodeImage(
  file: File,
): Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image file."));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

async function encodeAvatarDataUrl(file: File): Promise<string> {
  if (file.type && !ALLOWED_AVATAR_TYPES.has(file.type)) {
    throw new Error("Choose a PNG, JPEG, or WebP image.");
  }
  if (file.size > MAX_AVATAR_FILE_BYTES) {
    throw new Error("Photo must be 10 MiB or smaller.");
  }
  const decoded = await decodeImage(file);
  try {
    if (decoded.width <= 0 || decoded.height <= 0) {
      throw new Error("Image has invalid dimensions.");
    }
    const side = Math.min(decoded.width, decoded.height);
    const sx = Math.floor((decoded.width - side) / 2);
    const sy = Math.floor((decoded.height - side) / 2);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not initialize image canvas.");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(decoded.source, sx, sy, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE);

    let dataUrl = canvas.toDataURL("image/webp", 0.85);
    if (!dataUrl.startsWith("data:image/webp;base64,")) {
      dataUrl = canvas.toDataURL("image/png");
    }
    if (dataUrl.length > MAX_AVATAR_DATA_URL_LEN) {
      const jpeg = canvas.toDataURL("image/jpeg", 0.85);
      if (jpeg.startsWith("data:image/jpeg;base64,")) dataUrl = jpeg;
    }
    if (dataUrl.length > MAX_AVATAR_DATA_URL_LEN || !AVATAR_DATA_URL_RE.test(dataUrl)) {
      throw new Error("Encoded photo exceeds the size limit. Try another image.");
    }
    return dataUrl;
  } finally {
    decoded.release();
  }
}

export function ProfileView({
  auth,
  colorMode,
  onColorModeChange,
  onProfileUpdated,
  onSignOut,
}: {
  auth: Api.AuthStatus;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  onProfileUpdated: (profile: Api.OwnerProfile) => void;
  onSignOut: () => void;
}) {
  const idPrefix = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [profile, setProfile] = useState<Api.OwnerProfile | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoErr, setPhotoErr] = useState("");
  const [photoNote, setPhotoNote] = useState("");

  const profileForm = useForm({ displayName: "", username: "" });
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileErr, setProfileErr] = useState("");
  const [profileNote, setProfileNote] = useState("");

  const pwForm = useForm({ current: "", next: "", confirm: "" });
  const [pwBusy, setPwBusy] = useState(false);
  const [pwErr, setPwErr] = useState("");
  const [pwNote, setPwNote] = useState("");

  const view = useAsync(async () => {
    const res = await Api.getOwnerProfile();
    setProfile(res.profile);
    setAvatarPreview(res.profile.avatarUrl);
    profileForm.set({
      displayName: res.profile.displayName ?? "",
      username: res.profile.username,
    });
    return res.profile;
  });

  const isLoopbackWithoutOwner =
    auth.noAuthLoopback && !profile && (!auth.hasOwner || /no owner account/i.test(view.error));

  const displayTitle =
    profile?.displayName || profile?.username || auth.displayName || auth.username || "Account";
  const monogram = (displayTitle.trim().slice(0, 1) || "?").toUpperCase();

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !profile) return;
    const prevAvatar = profile.avatarUrl;
    setPhotoBusy(true);
    setPhotoErr("");
    setPhotoNote("");
    void (async () => {
      try {
        const dataUrl = await encodeAvatarDataUrl(file);
        setAvatarPreview(dataUrl);
        const res = await Api.updateOwnerProfile({ avatarUrl: dataUrl });
        setProfile(res.profile);
        setAvatarPreview(res.profile.avatarUrl);
        onProfileUpdated(res.profile);
        setPhotoNote("Photo updated.");
      } catch (err) {
        setAvatarPreview(prevAvatar);
        setPhotoErr(Api.errMsg(err));
      } finally {
        setPhotoBusy(false);
      }
    })();
  };

  const onRemovePhoto = () => {
    if (!profile || photoBusy) return;
    const prevAvatar = profile.avatarUrl;
    setPhotoBusy(true);
    setPhotoErr("");
    setPhotoNote("");
    setAvatarPreview(null);
    void Api.updateOwnerProfile({ avatarUrl: null })
      .then(
        (res) => {
          setProfile(res.profile);
          setAvatarPreview(res.profile.avatarUrl);
          onProfileUpdated(res.profile);
          setPhotoNote("Photo removed.");
        },
        (err) => {
          setAvatarPreview(prevAvatar);
          setPhotoErr(Api.errMsg(err));
        },
      )
      .finally(() => setPhotoBusy(false));
  };

  const onProfileSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!profile || profileBusy) return;
    setProfileErr("");
    setProfileNote("");

    const nextUsername = profileForm.values.username.trim();
    const nextDisplayName = profileForm.values.displayName.trim();

    if (!nextUsername) {
      setProfileErr("Username is required.");
      return;
    }
    if (nextUsername.length > 64 || !USERNAME_RE.test(nextUsername)) {
      setProfileErr(
        "Username may use letters, numbers, dots, underscores, and hyphens (up to 64 characters).",
      );
      return;
    }
    if (nextDisplayName.length > 80) {
      setProfileErr("Display name must be 80 characters or fewer.");
      return;
    }

    setProfileBusy(true);
    void Api.updateOwnerProfile({
      username: nextUsername,
      displayName: nextDisplayName || null,
    })
      .then(
        (res) => {
          setProfile(res.profile);
          profileForm.set({
            displayName: res.profile.displayName ?? "",
            username: res.profile.username,
          });
          onProfileUpdated(res.profile);
          setProfileNote("Profile saved.");
        },
        (err) => setProfileErr(Api.errMsg(err)),
      )
      .finally(() => setProfileBusy(false));
  };

  const onPasswordSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (pwBusy) return;
    setPwErr("");
    setPwNote("");

    const { current, next, confirm } = pwForm.values;
    if (!current) {
      setPwErr("Enter your current password.");
      return;
    }
    if (next.length < 8) {
      setPwErr("New password must be at least 8 characters.");
      return;
    }
    if (next.length > 1024) {
      setPwErr("New password must be 1024 characters or fewer.");
      return;
    }
    if (next !== confirm) {
      setPwErr("New passwords do not match.");
      return;
    }

    setPwBusy(true);
    void Api.changeOwnerPassword(current, next)
      .then(
        () => {
          pwForm.reset();
          setPwNote("Password updated. Other browser sessions were signed out.");
        },
        (err) => setPwErr(Api.errMsg(err)),
      )
      .finally(() => setPwBusy(false));
  };

  const profileDirty =
    profile !== null &&
    (profileForm.values.username.trim() !== profile.username ||
      (profileForm.values.displayName.trim() || null) !== (profile.displayName ?? null));

  const displayNameId = `${idPrefix}-display-name`;
  const usernameId = `${idPrefix}-username`;
  const currentPwId = `${idPrefix}-current-password`;
  const newPwId = `${idPrefix}-new-password`;
  const confirmPwId = `${idPrefix}-confirm-password`;

  const appearanceSection = (
    <M.Section title="Appearance">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-card px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm font-semibold text-foreground">Color mode</span>
          <span className="text-xs text-quiet">
            Applies to this browser across the app and Docs &amp; API.
          </span>
        </div>
        <M.Segmented
          label="Color mode"
          small
          options={COLOR_MODE_OPTIONS}
          chosen={colorMode}
          onChoose={onColorModeChange}
        />
      </div>
      <M.Acts>
        <M.Act href="#/setup/appearance" icon={PaletteIcon}>
          Manage themes →
        </M.Act>
      </M.Acts>
    </M.Section>
  );

  return (
    <M.Screen
      kind="form"
      title={displayTitle}
      state={<M.Chip tone="none">{isLoopbackWithoutOwner ? "Loopback" : "Account"}</M.Chip>}
      sentence="Update your profile photo, display name, appearance, sign-in username, and password."
    >
      {view.loading && !profile && <M.Loading what="Loading profile" />}

      {!view.loading && isLoopbackWithoutOwner && (
        <>
          <M.Empty
            action={
              <M.Act look="main" href="#/home">
                Back to Home
              </M.Act>
            }
          >
            Control is running in local loopback mode without an owner account configured yet.
            Profile photo, display name, username, and password become available once an owner
            account is created.
          </M.Empty>
          <P.Separator />
          {appearanceSection}
        </>
      )}

      {!view.loading && !isLoopbackWithoutOwner && view.error && !profile && (
        <M.Failure said={view.error} again={() => void view.reload()} />
      )}

      {profile && (
        <>
          <M.Section title="Profile">
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-4">
                {avatarPreview ? (
                  <img
                    src={avatarPreview}
                    alt={`${displayTitle} avatar`}
                    className="size-16 flex-none rounded-lg border border-edge object-cover"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="inline-flex size-16 flex-none items-center justify-center rounded-lg bg-foreground text-xl font-semibold text-background select-none"
                  >
                    {monogram}
                  </span>
                )}
                <div className="flex min-w-0 flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      aria-label="Upload profile photo"
                      className="hidden"
                      onChange={onFileChange}
                    />
                    <P.Button
                      type="button"
                      variant="outline"
                      disabled={photoBusy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <CameraIcon aria-hidden="true" />
                      {photoBusy ? "Saving photo..." : "Upload photo"}
                    </P.Button>
                    {avatarPreview && (
                      <P.Button
                        type="button"
                        variant="ghost"
                        disabled={photoBusy}
                        onClick={onRemovePhoto}
                      >
                        <Trash2Icon aria-hidden="true" />
                        Remove photo
                      </P.Button>
                    )}
                  </div>
                  <p className="text-xs text-quiet">
                    PNG, JPEG, or WebP up to 10 MiB. Center-cropped to 160×160.
                  </p>
                </div>
              </div>
              {photoErr && <M.FormError>{photoErr}</M.FormError>}
              {photoNote && (
                <p role="status" className="text-sm font-semibold text-good">
                  {photoNote}
                </p>
              )}
            </div>

            <M.Form noValidate onSubmit={onProfileSubmit}>
              <M.Field
                label="Display name"
                help="Optional name shown in the sidebar and profile header."
                htmlFor={displayNameId}
              >
                <M.TextInput
                  id={displayNameId}
                  maxLength={80}
                  autoComplete="name"
                  placeholder="How your name appears in the sidebar"
                  value={profileForm.values.displayName}
                  onChange={(e) => {
                    profileForm.set({ displayName: e.target.value });
                    if (profileErr) setProfileErr("");
                    if (profileNote) setProfileNote("");
                  }}
                />
              </M.Field>

              <M.Field
                label="Username"
                help="Used when signing in to Thermite Control."
                htmlFor={usernameId}
              >
                <M.TextInput
                  id={usernameId}
                  required
                  maxLength={64}
                  autoComplete="username"
                  placeholder="owner"
                  value={profileForm.values.username}
                  onChange={(e) => {
                    profileForm.set({ username: e.target.value });
                    if (profileErr) setProfileErr("");
                    if (profileNote) setProfileNote("");
                  }}
                />
                <p className="text-xs text-quiet">Used when signing in.</p>
              </M.Field>

              {profileErr && <M.FormError>{profileErr}</M.FormError>}
              {profileNote && (
                <p role="status" className="text-sm font-semibold text-good">
                  {profileNote}
                </p>
              )}

              <M.Acts>
                <M.Act
                  look="main"
                  type="submit"
                  disabled={profileBusy || !profileDirty || !profileForm.values.username.trim()}
                >
                  {profileBusy ? "Saving..." : "Save profile"}
                </M.Act>
              </M.Acts>
            </M.Form>
          </M.Section>

          <P.Separator />

          {appearanceSection}

          <P.Separator />

          <M.Section title="Password">
            <M.Form noValidate onSubmit={onPasswordSubmit}>
              <M.Field
                label="Current password"
                help="Your existing owner password."
                htmlFor={currentPwId}
              >
                <M.SecretInput
                  id={currentPwId}
                  label="current password"
                  required
                  autoComplete="current-password"
                  className="max-w-[480px]"
                  value={pwForm.values.current}
                  onChange={(e) => {
                    pwForm.set({ current: e.target.value });
                    if (pwErr) setPwErr("");
                    if (pwNote) setPwNote("");
                  }}
                />
              </M.Field>

              <M.Field
                label="New password"
                help="Choose a strong password of at least 8 characters."
                htmlFor={newPwId}
              >
                <M.SecretInput
                  id={newPwId}
                  label="new password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  className="max-w-[480px]"
                  value={pwForm.values.next}
                  onChange={(e) => {
                    pwForm.set({ next: e.target.value });
                    if (pwErr) setPwErr("");
                    if (pwNote) setPwNote("");
                  }}
                />
                <p className="text-xs text-quiet">At least 8 characters.</p>
              </M.Field>

              <M.Field
                label="Confirm new password"
                help="Re-enter your new password to confirm."
                htmlFor={confirmPwId}
              >
                <M.SecretInput
                  id={confirmPwId}
                  label="confirm new password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  className="max-w-[480px]"
                  value={pwForm.values.confirm}
                  onChange={(e) => {
                    pwForm.set({ confirm: e.target.value });
                    if (pwErr) setPwErr("");
                    if (pwNote) setPwNote("");
                  }}
                />
              </M.Field>

              {pwErr && <M.FormError>{pwErr}</M.FormError>}
              {pwNote && (
                <p role="status" className="text-sm font-semibold text-good">
                  {pwNote}
                </p>
              )}

              <M.Acts>
                <M.Act look="main" type="submit" disabled={pwBusy}>
                  {pwBusy ? "Updating password..." : "Update password"}
                </M.Act>
              </M.Acts>
            </M.Form>
          </M.Section>

          <P.Separator />

          <M.Section title="Session">
            <M.Facts
              facts={[
                { label: "Owner ID", value: <M.CopyId id={profile.ownerId} label="owner ID" /> },
                { label: "Username", value: <M.Mono>{profile.username}</M.Mono> },
                { label: "Created", value: formatTimestamp(profile.createdAt) },
                { label: "Updated", value: formatTimestamp(profile.updatedAt) },
              ]}
            />
            <M.Acts>
              <M.Act icon={LogOutIcon} type="button" onClick={onSignOut}>
                Sign out
              </M.Act>
            </M.Acts>
          </M.Section>
        </>
      )}
    </M.Screen>
  );
}
