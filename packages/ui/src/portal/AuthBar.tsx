import { Act, SecretInput, Segmented, Select, TextInput } from "@iammrduncan/magnesium/parts";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@iammrduncan/magnesium/primitives";
import { KeyRoundIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";
import {
  type AuthMode,
  apiUrl,
  type CoverageKey,
  type DevDemoPayload,
  type IdentityState,
  PROFILES,
} from "./types.ts";

export interface AuthBarProps {
  readonly devDemo: DevDemoPayload | null;
  readonly byProfile?: Readonly<Record<CoverageKey, number>>;
  readonly authMode: AuthMode;
  readonly customToken: string;
  readonly identity: IdentityState;
  readonly onSelectAuthMode: (mode: AuthMode) => void;
  readonly onChangeCustomToken: (value: string) => void;
  readonly onVerifyIdentity: () => void;
  readonly onCookieSessionChange: (signedIn: boolean) => void;
}

export function AuthBar({
  devDemo,
  byProfile,
  authMode,
  customToken,
  identity,
  onSelectAuthMode,
  onChangeCustomToken,
  onVerifyIdentity,
  onCookieSessionChange,
}: AuthBarProps) {
  const hasDev = Boolean(devDemo?.tokens);
  const [loginOpen, setLoginOpen] = useState(false);
  const [username, setUsername] = useState(devDemo?.ownerLogin?.username ?? "owner");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginMsg, setLoginMsg] = useState<{ tone: "good" | "wrong" | "quiet"; text: string }>({
    tone: "quiet",
    text: "",
  });

  const segmentOptions = useMemo(() => {
    const opts: { value: AuthMode; label: string }[] = PROFILES.map((p) => ({
      value: p.key,
      label: p.label,
    }));
    if (authMode === "cookie") {
      opts.push({ value: "cookie", label: "Owner Cookie" });
    }
    opts.push({ value: "unauth", label: "Unauthenticated" });
    opts.push({ value: "custom", label: "Custom" });
    return opts;
  }, [authMode]);

  async function handleLogin() {
    setLoginBusy(true);
    setLoginMsg({ tone: "quiet", text: "Signing in..." });
    try {
      const res = await fetch(apiUrl("/v1/auth/login"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        username?: string;
        error?: { message?: string };
      };
      if (res.ok) {
        setLoginMsg({
          tone: "good",
          text: `Signed in as ${data.username ?? username} (HttpOnly cookie active).`,
        });
        onCookieSessionChange(true);
      } else {
        setLoginMsg({
          tone: "wrong",
          text: data.error?.message ?? `Login failed (HTTP ${res.status}).`,
        });
      }
    } catch (err) {
      setLoginMsg({
        tone: "wrong",
        text: err instanceof Error ? err.message : "Network error.",
      });
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLogout() {
    setLoginBusy(true);
    try {
      await fetch(apiUrl("/v1/auth/logout"), { method: "POST", credentials: "same-origin" });
      setLoginMsg({ tone: "quiet", text: "Session cookie cleared." });
      onCookieSessionChange(false);
    } catch {
      setLoginMsg({ tone: "wrong", text: "Could not clear session cookie." });
    } finally {
      setLoginBusy(false);
    }
  }

  const identityTone =
    identity.state === "ok"
      ? { dot: "bg-good", text: "text-good" }
      : identity.state === "checking"
        ? { dot: "bg-working", text: "text-working" }
        : identity.state === "error"
          ? { dot: "bg-wrong", text: "text-wrong" }
          : { dot: "bg-idle-dot", text: "text-quiet" };

  const identityLabel = identity.label
    ? `${identity.label} · ${identity.summary}`
    : identity.summary;

  const loginPopover = (
    <Popover open={loginOpen} onOpenChange={setLoginOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" aria-label="Owner Login">
          <KeyRoundIcon className="size-3.5" aria-hidden="true" />
          <span className="sm:hidden">Login</span>
          <span className="hidden sm:inline">Owner Login</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 rounded-md border border-border p-4">
        <PopoverHeader>
          <PopoverTitle>Owner Session Login</PopoverTitle>
          <PopoverDescription className="text-xs">
            Calls <code className="font-mono text-foreground">POST /v1/auth/login</code> and sets an
            HttpOnly session cookie.
          </PopoverDescription>
        </PopoverHeader>

        <div className="mt-3 flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="portal-login-user" className="text-xs font-semibold text-foreground">
              Username
            </label>
            <TextInput
              id="portal-login-user"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="portal-login-pass" className="text-xs font-semibold text-foreground">
              Password
            </label>
            <SecretInput
              id="portal-login-pass"
              autoComplete="current-password"
              label="Owner password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleLogin();
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {devDemo?.ownerLogin && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setUsername(devDemo.ownerLogin?.username ?? "owner");
                  setPassword(devDemo.ownerLogin?.password ?? "");
                }}
              >
                Fill dev creds
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loginBusy}
              onClick={() => void handleLogout()}
            >
              Sign out
            </Button>
            <Act look="main" disabled={loginBusy} onClick={() => void handleLogin()}>
              Sign in
            </Act>
          </div>

          {loginMsg.text && (
            <p
              className={
                loginMsg.tone === "good"
                  ? "text-xs text-good"
                  : loginMsg.tone === "wrong"
                    ? "text-xs text-wrong"
                    : "text-xs text-quiet"
              }
            >
              {loginMsg.text}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );

  return (
    <section
      aria-label="Authentication and caller profile"
      className="border-b border-border bg-sidebar"
    >
      {/* Compact mobile Caller bar (< md): Select + actions in 2 tight rows */}
      <div className="mx-auto flex max-w-[1600px] flex-col gap-1.5 px-3 py-2 md:hidden">
        <div className="flex items-center gap-1.5">
          {hasDev ? (
            <>
              <span className="shrink-0 text-xs font-semibold text-quiet">Caller</span>
              <Select
                aria-label="Auth profile"
                value={authMode}
                onChange={(e) => onSelectAuthMode(e.target.value as AuthMode)}
                className="min-w-0 flex-1 max-w-none [&_select]:h-7 [&_select]:text-xs"
              >
                {PROFILES.map((profile) => {
                  const shortLabel =
                    profile.key === "autonomous_delegate" ? "Delegate" : profile.label;
                  const count = byProfile?.[profile.key];
                  return (
                    <option key={profile.key} value={profile.key}>
                      {count !== undefined ? `${shortLabel} · ${count}` : shortLabel}
                    </option>
                  );
                })}
                {authMode === "cookie" && <option value="cookie">Owner Cookie</option>}
                <option value="unauth">Unauthenticated</option>
                <option value="custom">Custom token</option>
              </Select>
            </>
          ) : (
            <div className="min-w-0 flex-1">
              <SecretInput
                value={customToken}
                onChange={(e) => onChangeCustomToken(e.target.value)}
                onBlur={onVerifyIdentity}
                onKeyDown={(e) => {
                  if (e.key === "Enter") onVerifyIdentity();
                }}
                placeholder="Bearer token (thm_tok_...)"
                label="Bearer token"
                aria-label="Bearer token"
                className="h-7 text-xs"
              />
            </div>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Verify caller identity"
            onClick={onVerifyIdentity}
          >
            <RefreshCwIcon className="size-3.5" aria-hidden="true" />
            <span>Verify</span>
          </Button>
          {loginPopover}
        </div>

        {hasDev && authMode === "custom" && (
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <SecretInput
                value={customToken}
                onChange={(e) => onChangeCustomToken(e.target.value)}
                onBlur={onVerifyIdentity}
                onKeyDown={(e) => {
                  if (e.key === "Enter") onVerifyIdentity();
                }}
                placeholder="thm_tok_..."
                label="Custom bearer token"
                aria-label="Custom bearer token"
                className="h-7 text-xs"
              />
            </div>
            {customToken && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onChangeCustomToken("")}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
                Clear
              </Button>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <span
            role="status"
            className={`inline-flex max-w-full items-center gap-1.5 rounded-sm px-0.5 text-xs font-medium ${identityTone.text}`}
          >
            <span
              className={`size-1.5 shrink-0 rounded-full ${identityTone.dot}`}
              aria-hidden="true"
            />
            <span className="truncate">{identityLabel}</span>
          </span>
          {!hasDev && customToken && (
            <Button type="button" variant="ghost" size="sm" onClick={() => onChangeCustomToken("")}>
              <XIcon className="size-3.5" aria-hidden="true" />
              Clear
            </Button>
          )}
        </div>
      </div>

      {/* Desktop Caller bar (>= md): neutral Magnesium Segmented + inline identity */}
      <div className="mx-auto hidden min-h-11 max-w-[1600px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-1.5 md:flex">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-quiet">Caller</span>

          {hasDev ? (
            <Segmented
              label="Auth profile"
              options={segmentOptions}
              chosen={authMode}
              onChoose={onSelectAuthMode}
              small
            />
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {authMode === "cookie" && (
                <span className="inline-flex items-center gap-1.5 rounded-sm px-1 text-xs font-semibold text-good">
                  <span className="size-1.5 shrink-0 rounded-full bg-good" aria-hidden="true" />
                  <span>Owner Cookie</span>
                </span>
              )}
              <div className="w-60 max-w-full">
                <SecretInput
                  value={customToken}
                  onChange={(e) => onChangeCustomToken(e.target.value)}
                  onBlur={onVerifyIdentity}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") onVerifyIdentity();
                  }}
                  placeholder="Bearer token (thm_tok_...)"
                  label="Bearer token"
                  aria-label="Bearer token"
                  className="h-7 text-xs"
                />
              </div>
              {customToken && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onChangeCustomToken("")}
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                  Clear
                </Button>
              )}
            </div>
          )}

          {hasDev && authMode === "custom" && (
            <div className="flex items-center gap-1.5">
              <div className="w-52 max-w-full">
                <SecretInput
                  value={customToken}
                  onChange={(e) => onChangeCustomToken(e.target.value)}
                  onBlur={onVerifyIdentity}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") onVerifyIdentity();
                  }}
                  placeholder="thm_tok_..."
                  label="Custom bearer token"
                  aria-label="Custom bearer token"
                  className="h-7 text-xs"
                />
              </div>
              {customToken && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onChangeCustomToken("")}
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                  Clear
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <span
            role="status"
            className={`inline-flex max-w-full items-center gap-1.5 rounded-sm px-1 text-xs font-medium ${identityTone.text}`}
          >
            <span
              className={`size-1.5 shrink-0 rounded-full ${identityTone.dot}`}
              aria-hidden="true"
            />
            <span className="truncate">{identityLabel}</span>
          </span>

          <Button type="button" variant="outline" size="sm" onClick={onVerifyIdentity}>
            <RefreshCwIcon className="size-3.5" aria-hidden="true" />
            <span>Verify</span>
          </Button>

          {loginPopover}
        </div>
      </div>
    </section>
  );
}
