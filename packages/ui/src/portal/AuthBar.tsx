import { Chip, SecretInput, SecretValue } from "@iammrduncan/magnesium/parts";
import {
  Button,
  Input,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@iammrduncan/magnesium/primitives";
import { KeyRoundIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useState } from "react";
import {
  type AuthMode,
  apiUrl,
  type DevDemoPayload,
  type IdentityState,
  PROFILES,
} from "./types.ts";

export interface AuthBarProps {
  readonly devDemo: DevDemoPayload | null;
  readonly authMode: AuthMode;
  readonly customToken: string;
  readonly activeToken: string;
  readonly identity: IdentityState;
  readonly onSelectAuthMode: (mode: AuthMode) => void;
  readonly onChangeCustomToken: (value: string) => void;
  readonly onVerifyIdentity: () => void;
  readonly onCookieSessionChange: (signedIn: boolean) => void;
}

export function AuthBar({
  devDemo,
  authMode,
  customToken,
  activeToken,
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

  const showBearerValue = Boolean(activeToken) && authMode !== "cookie" && authMode !== "unauth";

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
      ? "good"
      : identity.state === "checking"
        ? "working"
        : identity.state === "error"
          ? "wrong"
          : "none";

  return (
    <section
      aria-label="Authentication and caller profile"
      className="border-b border-border bg-sidebar"
    >
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-quiet">Caller</span>

          {hasDev ? (
            <fieldset
              className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
              aria-label="Auth profile"
            >
              {PROFILES.map((profile) => {
                const active = authMode === profile.key;
                return (
                  <button
                    key={profile.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectAuthMode(profile.key)}
                    className={
                      active
                        ? "inline-flex h-7 items-center rounded-md border border-brand-accent bg-brand-accent-tint px-2.5 text-xs font-semibold text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        : "inline-flex h-7 items-center rounded-md border border-border bg-background px-2.5 text-xs text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    }
                  >
                    {profile.label}
                  </button>
                );
              })}

              {authMode === "cookie" && (
                <button
                  type="button"
                  aria-pressed
                  onClick={() => onSelectAuthMode("cookie")}
                  className="inline-flex h-7 items-center rounded-md border border-brand-accent bg-brand-accent-tint px-2.5 text-xs font-semibold text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Owner Cookie
                </button>
              )}

              <button
                type="button"
                aria-pressed={authMode === "unauth"}
                onClick={() => onSelectAuthMode("unauth")}
                className={
                  authMode === "unauth"
                    ? "inline-flex h-7 items-center rounded-md border border-brand-accent bg-brand-accent-tint px-2.5 text-xs font-semibold text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    : "inline-flex h-7 items-center rounded-md border border-border bg-background px-2.5 text-xs text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                Unauthenticated
              </button>

              <button
                type="button"
                aria-pressed={authMode === "custom"}
                onClick={() => onSelectAuthMode("custom")}
                className={
                  authMode === "custom"
                    ? "inline-flex h-7 items-center rounded-md border border-brand-accent bg-brand-accent-tint px-2.5 text-xs font-semibold text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    : "inline-flex h-7 items-center rounded-md border border-border bg-background px-2.5 text-xs text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                Custom
              </button>
            </fieldset>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {authMode === "cookie" && <Chip tone="good">Owner Cookie</Chip>}
              <div className="w-56 max-w-full sm:w-64">
                <SecretInput
                  value={customToken}
                  onChange={(e) => onChangeCustomToken(e.target.value)}
                  onBlur={onVerifyIdentity}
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
                  size="xs"
                  onClick={() => onChangeCustomToken("")}
                >
                  <XIcon className="size-3" aria-hidden="true" />
                  Clear
                </Button>
              )}
            </div>
          )}

          {hasDev && authMode === "custom" && (
            <div className="w-52 max-w-full sm:w-60">
              <SecretInput
                value={customToken}
                onChange={(e) => onChangeCustomToken(e.target.value)}
                onBlur={onVerifyIdentity}
                placeholder="thm_tok_..."
                label="Custom bearer token"
                aria-label="Custom bearer token"
                className="h-7 text-xs"
              />
            </div>
          )}

          {showBearerValue && (
            <SecretValue
              value={activeToken}
              label="Bearer token"
              allowReveal
              className="bg-background"
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={identityTone} className="max-w-full">
            <span className="truncate font-mono text-[11px] font-medium">
              {identity.principalId
                ? `${identity.principalId} · ${identity.summary}`
                : identity.summary}
            </span>
          </Chip>

          <Button type="button" variant="outline" size="xs" onClick={onVerifyIdentity}>
            <RefreshCwIcon className="size-3" aria-hidden="true" />
            Verify
          </Button>

          <Popover open={loginOpen} onOpenChange={setLoginOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" size="xs">
                <KeyRoundIcon className="size-3" aria-hidden="true" />
                Owner Login
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 border border-border p-4">
              <PopoverHeader>
                <PopoverTitle>Owner Session Login</PopoverTitle>
                <PopoverDescription className="text-xs">
                  Calls <code className="font-mono text-foreground">POST /v1/auth/login</code> and
                  sets an HttpOnly session cookie.
                </PopoverDescription>
              </PopoverHeader>

              <div className="mt-2 flex flex-col gap-3">
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="portal-login-user"
                    className="text-xs font-semibold text-foreground"
                  >
                    Username
                  </label>
                  <Input
                    id="portal-login-user"
                    type="text"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="portal-login-pass"
                    className="text-xs font-semibold text-foreground"
                  >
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

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    disabled={loginBusy}
                    onClick={() => void handleLogin()}
                  >
                    Sign in
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loginBusy}
                    onClick={() => void handleLogout()}
                  >
                    Sign out
                  </Button>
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
        </div>
      </div>
    </section>
  );
}
