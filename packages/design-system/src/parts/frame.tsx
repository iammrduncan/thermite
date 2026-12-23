import {
  ArrowUpRightIcon,
  LogOutIcon,
  type LucideIcon,
  MenuIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { cn, formatModShortcut } from "../lib/utils.ts";
import { ContextMenu, ContextMenuTrigger } from "../primitives/context-menu.tsx";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarProvider,
  useOptionalSidebar,
  useSidebar,
} from "../primitives/sidebar.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../primitives/tooltip.tsx";
import { Dot } from "./chip.tsx";
import { type Tone, toneText } from "./tone.ts";

/**
 * The frame every screen of an app sits in: a collapsible sidebar on desktop (icon rail when
 * collapsed, menu drawer under a top bar on mobile) and a scrolling screen beside it.
 *
 * Brand assets are injected via the optional `brand` prop so the design system stays product-neutral.
 */
export function Frame({
  brand,
  name,
  home,
  onHome,
  nav,
  foot,
  notice,
  collapsible = "icon",
  defaultOpen,
  children,
}: {
  /** Optional product mark rendered beside the app's name in the sidebar and mobile bar. */
  brand?: ReactNode;
  /** The app's name beside the mark. */
  name: string;
  /** Where the mark and name link to. */
  home: string;
  onHome?: (event: MouseEvent<HTMLAnchorElement>) => void;
  /** The sidebar navigation lines. */
  nav: ReactNode;
  /** Optional footer slot at the bottom of the sidebar. */
  foot?: ReactNode;
  /** Optional status banner above the screen. */
  notice?: string;
  /** Desktop sidebar collapse behavior: `"icon"` collapses to an icon rail; `"none"` locks it open. */
  collapsible?: "icon" | "none";
  /** Initial desktop sidebar open state when no persisted preference exists. */
  defaultOpen?: boolean;
  children?: ReactNode;
}) {
  return (
    <TooltipProvider>
      <SidebarProvider defaultOpen={defaultOpen}>
        <Sidebar collapsible={collapsible}>
          <FrameSidebarHeader
            brand={brand}
            name={name}
            home={home}
            onHome={onHome}
            collapsible={collapsible}
          />
          <SidebarContent className="px-2 py-2">
            <nav
              aria-label="Main"
              className="flex flex-col gap-0.5 group-data-[collapsible=icon]:items-center"
            >
              {nav}
            </nav>
          </SidebarContent>
          {foot && (
            <SidebarFooter className="gap-0.5 border-t border-sidebar-border p-2 group-data-[collapsible=icon]:items-center">
              {foot}
            </SidebarFooter>
          )}
        </Sidebar>
        <SidebarInset
          data-mg-surface="canvas"
          className="h-dvh min-w-0 overflow-hidden pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] md:peer-data-[state=expanded]:pl-0 md:peer-data-[collapsible=icon]:pl-0"
        >
          <PhoneBar brand={brand} name={name} home={home} onHome={onHome} />
          {notice && (
            <p role="status" className="bg-needs-tint px-4 py-2 text-xs font-semibold text-needs">
              {notice}
            </p>
          )}
          {children}
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}

/** Sidebar header with brand link and desktop collapse/expand toggle. */
function FrameSidebarHeader({
  brand,
  name,
  home,
  onHome,
  collapsible,
}: {
  brand?: ReactNode;
  name: string;
  home: string;
  onHome?: (event: MouseEvent<HTMLAnchorElement>) => void;
  collapsible: "icon" | "none";
}) {
  const { state, isMobile, toggleSidebar } = useSidebar();
  const collapsed = collapsible === "icon" && !isMobile && state === "collapsed";
  const sidebarShortcut = formatModShortcut("B");

  if (collapsed) {
    return (
      <SidebarHeader className="flex flex-col items-center gap-1.5 border-b border-sidebar-border px-2 py-2.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <a
              href={home}
              onClick={onHome}
              aria-label={name}
              className="inline-flex size-8.5 items-center justify-center rounded-sm outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
            >
              {brand ?? (
                <span className="font-mono text-xs font-semibold text-foreground">
                  {(name.trim().slice(0, 1) || "?").toUpperCase()}
                </span>
              )}
            </a>
          </TooltipTrigger>
          <TooltipContent side="right">{name}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              data-sidebar="trigger"
              data-testid="sidebar-collapse-toggle"
              aria-label="Expand sidebar"
              aria-expanded={false}
              onClick={toggleSidebar}
              className="inline-flex size-8 items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PanelLeftOpenIcon className="size-4" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">{`Expand sidebar (${sidebarShortcut})`}</TooltipContent>
        </Tooltip>
      </SidebarHeader>
    );
  }

  return (
    <SidebarHeader className="border-b border-sidebar-border px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <Closing>
          <a
            href={home}
            onClick={onHome}
            className="flex min-w-0 items-center gap-2.5 rounded-sm px-1 py-0.5 text-[15.5px] font-semibold tracking-[-0.015em] outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="inline-flex shrink-0 items-center justify-center">{brand}</span>
            <span className="truncate">{name}</span>
          </a>
        </Closing>
        {collapsible === "icon" && !isMobile && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                data-sidebar="trigger"
                data-testid="sidebar-collapse-toggle"
                aria-label="Collapse sidebar"
                aria-expanded={true}
                onClick={toggleSidebar}
                className="hidden size-7 shrink-0 items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:inline-flex"
              >
                <PanelLeftCloseIcon className="size-4" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">{`Collapse sidebar (${sidebarShortcut})`}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </SidebarHeader>
  );
}

/** A click inside closes the mobile drawer so the destination screen is immediately visible. */
function Closing({ children }: { children: ReactNode }) {
  const sidebar = useOptionalSidebar();
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: listens only to clicks bubbling from links inside
    // biome-ignore lint/a11y/useKeyWithClickEvents: link key presses fire click events
    <div className="contents" onClick={() => sidebar?.setOpenMobile(false)}>
      {children}
    </div>
  );
}

/** On mobile the sidebar collapses into a menu drawer under a top bar. */
function PhoneBar({
  brand,
  name,
  home,
  onHome,
}: {
  brand?: ReactNode;
  name: string;
  home: string;
  onHome?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const { toggleSidebar } = useSidebar();
  return (
    <div
      data-mg-surface="bar"
      className="box-content flex h-13 flex-none items-center gap-2 border-b bg-sidebar px-3 pt-[env(safe-area-inset-top)] md:hidden"
    >
      <button
        type="button"
        data-sidebar="trigger"
        aria-label="Menu"
        onClick={toggleSidebar}
        className="inline-flex size-8 items-center justify-center rounded-sm outline-none hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MenuIcon className="size-4" />
      </button>
      <a
        href={home}
        onClick={onHome}
        className="flex min-w-0 items-center gap-2 rounded-sm px-1 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {brand}
        <span className="truncate text-[15px] font-semibold tracking-[-0.015em]">{name}</span>
      </a>
    </div>
  );
}

/** Standard sidebar line styling: tight 34 px row with muted active surface and flame icon. */
const LINE =
  "flex h-8.5 w-full items-center gap-2.5 rounded-sm px-2.5 text-left text-[13.5px] text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
const CHOSEN = "bg-chosen font-semibold text-foreground hover:bg-chosen";

/** Hairline divider separating sidebar navigation groups. */
export function NavDivider({ className }: { className?: string }) {
  return <hr className={cn("my-2 w-full border-0 border-t border-sidebar-border", className)} />;
}

interface Leads {
  href: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  title?: string;
}

type NavLineTarget =
  | Leads
  | {
      href?: undefined;
      onClick: (event: MouseEvent<HTMLButtonElement>) => void;
      title?: string;
    };

type NavLineIcon = { icon: LucideIcon; iconNode?: never } | { icon?: never; iconNode: ReactNode };

/** A primary navigation item in the sidebar, with optional trailing badge or secondary icon link. */
export function NavLine({
  icon: Icon,
  iconNode,
  label,
  chosen = false,
  out = false,
  divider = false,
  end,
  beside,
  ...target
}: NavLineTarget &
  NavLineIcon & {
    label: string;
    chosen?: boolean;
    out?: boolean;
    /** Renders a hairline divider immediately above this item to start a new nav section. */
    divider?: boolean;
    end?: ReactNode;
    beside?: Leads & { icon: LucideIcon; label: string };
  }) {
  const sidebar = useOptionalSidebar();
  const collapsed = Boolean(sidebar && !sidebar.isMobile && sidebar.state === "collapsed");

  const iconEl = (
    <span className="inline-flex w-4 flex-none justify-center">
      {Icon ? (
        <Icon className={cn("size-4", chosen ? "text-brand-accent" : "text-quiet")} />
      ) : (
        iconNode
      )}
    </span>
  );

  if (collapsed) {
    const collapsedControl =
      target.href !== undefined ? (
        <a
          href={target.href}
          onClick={target.onClick}
          aria-label={label}
          aria-current={chosen ? "page" : undefined}
          className={cn(LINE, "size-8.5 justify-center gap-0 px-0", chosen && CHOSEN)}
        >
          {iconEl}
        </a>
      ) : (
        <button
          type="button"
          onClick={target.onClick}
          aria-label={label}
          aria-current={chosen ? "page" : undefined}
          className={cn(LINE, "size-8.5 justify-center gap-0 px-0", chosen && CHOSEN)}
        >
          {iconEl}
        </button>
      );
    const collapsedRow = (
      <Closing>
        <Tooltip>
          <TooltipTrigger asChild>{collapsedControl}</TooltipTrigger>
          <TooltipContent side="right">{label}</TooltipContent>
        </Tooltip>
      </Closing>
    );
    if (!divider) return collapsedRow;
    return (
      <>
        <NavDivider />
        {collapsedRow}
      </>
    );
  }

  const content = (
    <>
      {iconEl}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {end}
      {out && <ArrowUpRightIcon className="size-3.5 flex-none text-quiet" />}
    </>
  );
  const line = (
    <Closing>
      {target.href !== undefined ? (
        <a
          href={target.href}
          onClick={target.onClick}
          title={target.title}
          aria-current={chosen ? "page" : undefined}
          className={cn(LINE, chosen && CHOSEN)}
        >
          {content}
        </a>
      ) : (
        <button
          type="button"
          onClick={target.onClick}
          title={target.title}
          aria-current={chosen ? "page" : undefined}
          className={cn(LINE, chosen && CHOSEN)}
        >
          {content}
        </button>
      )}
    </Closing>
  );
  const row = !beside ? (
    line
  ) : (
    <div className="flex items-center gap-1">
      <span className="min-w-0 flex-1">{line}</span>
      <Closing>
        <a
          href={beside.href}
          onClick={beside.onClick}
          title={beside.title}
          aria-label={beside.label}
          className="inline-flex size-8 flex-none items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <beside.icon className="size-4" />
        </a>
      </Closing>
    </div>
  );
  if (!divider) return row;
  return (
    <>
      <NavDivider />
      {row}
    </>
  );
}

/** Nested list under a sidebar section (hidden while desktop sidebar is collapsed to icons). */
export function NavList({ children }: { children: ReactNode }) {
  const sidebar = useOptionalSidebar();
  if (sidebar && !sidebar.isMobile && sidebar.state === "collapsed") {
    return null;
  }
  return <ul className="mt-0.5 ml-3.5 flex flex-col gap-0.5 border-l pl-2">{children}</ul>;
}

/** One item in a sidebar list: a status dot, its label, and an optional trailing word. */
export function NavItem({
  tone,
  label,
  word,
  chosen = false,
  contextMenu,
  ...leads
}: Leads & {
  tone: Tone;
  label: string;
  word?: string;
  chosen?: boolean;
  contextMenu?: ReactNode;
}) {
  const link = (
    <a
      {...leads}
      aria-current={chosen ? "page" : undefined}
      className={cn(
        "flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-[13px] text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        chosen && CHOSEN,
      )}
    >
      <Dot tone={tone} className="size-1.5" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {word && (
        <span
          className={cn(
            "flex-none font-mono text-[11.5px] font-medium tabular-nums",
            toneText[tone],
          )}
        >
          {word}
        </span>
      )}
    </a>
  );
  return (
    <li>
      {contextMenu ? (
        <ContextMenu>
          <Closing>
            <ContextMenuTrigger asChild>{link}</ContextMenuTrigger>
          </Closing>
          {contextMenu}
        </ContextMenu>
      ) : (
        <Closing>{link}</Closing>
      )}
    </li>
  );
}

/** Signed-in account row at the bottom of the sidebar with optional version and sign-out button. */
export function NavAccount({
  name,
  avatarUrl,
  version,
  href,
  onProfile,
  chosen = false,
  onSignOut,
}: {
  name: string;
  avatarUrl?: string | null;
  /** Optional app version label rendered in muted monospace (e.g. `v1.0`). */
  version?: string;
  href?: string;
  onProfile?: (event: MouseEvent<HTMLAnchorElement | HTMLButtonElement>) => void;
  chosen?: boolean;
  onSignOut: () => void;
}) {
  const sidebar = useOptionalSidebar();
  const collapsed = Boolean(sidebar && !sidebar.isMobile && sidebar.state === "collapsed");
  const avatar = avatarUrl?.trim() || "";
  const initial = (name.trim().slice(0, 1) || "?").toUpperCase();
  const avatarEl = (
    <span className="inline-flex w-5 flex-none justify-center">
      {avatar ? (
        <img src={avatar} alt="" className="size-5 rounded-full object-cover" />
      ) : (
        <span className="inline-flex size-5 items-center justify-center rounded-full bg-foreground font-mono text-[11px] font-semibold text-background">
          {initial}
        </span>
      )}
    </span>
  );

  if (collapsed) {
    const profileLabel = version ? `${name} · ${version}` : name;
    const collapsedAccount =
      href !== undefined ? (
        <a
          href={href}
          onClick={onProfile}
          aria-label={`Account & profile (${name})`}
          aria-current={chosen ? "page" : undefined}
          className={cn(LINE, "size-8.5 justify-center gap-0 px-0", chosen && CHOSEN)}
        >
          {avatarEl}
        </a>
      ) : onProfile !== undefined ? (
        <button
          type="button"
          onClick={onProfile}
          aria-label={`Account & profile (${name})`}
          aria-current={chosen ? "page" : undefined}
          className={cn(LINE, "size-8.5 justify-center gap-0 px-0", chosen && CHOSEN)}
        >
          {avatarEl}
        </button>
      ) : (
        <div
          className={cn(
            "flex size-8.5 items-center justify-center rounded-sm text-soft",
            chosen && CHOSEN,
          )}
        >
          {avatarEl}
        </div>
      );

    return (
      <div className="flex flex-col items-center gap-1">
        <Closing>
          <Tooltip>
            <TooltipTrigger asChild>{collapsedAccount}</TooltipTrigger>
            <TooltipContent side="right">{profileLabel}</TooltipContent>
          </Tooltip>
        </Closing>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={onSignOut}
              aria-label="Sign out"
              className="inline-flex size-8 flex-none items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <LogOutIcon className="size-4" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">Sign out</TooltipContent>
        </Tooltip>
      </div>
    );
  }

  const content = (
    <>
      {avatarEl}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {version && (
        <span className="flex-none font-mono text-[11px] font-normal text-quiet tabular-nums">
          {version}
        </span>
      )}
    </>
  );

  const account =
    href !== undefined ? (
      <a
        href={href}
        onClick={onProfile}
        aria-current={chosen ? "page" : undefined}
        title="Account & profile"
        className={cn(LINE, chosen && CHOSEN)}
      >
        {content}
      </a>
    ) : onProfile !== undefined ? (
      <button
        type="button"
        onClick={onProfile}
        aria-current={chosen ? "page" : undefined}
        title="Account & profile"
        className={cn(LINE, chosen && CHOSEN)}
      >
        {content}
      </button>
    ) : (
      <div
        className={cn(
          "flex h-8.5 w-full items-center gap-2.5 rounded-sm px-2.5 text-left text-[13.5px] text-soft",
          chosen && CHOSEN,
        )}
      >
        {content}
      </div>
    );

  return (
    <div className="flex items-center gap-1">
      <div className="min-w-0 flex-1">
        <Closing>{account}</Closing>
      </div>
      <button
        type="button"
        onClick={onSignOut}
        title="Sign out"
        aria-label="Sign out"
        className="inline-flex size-8 flex-none items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <LogOutIcon className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}
