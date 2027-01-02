"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { env } from "@/env";
import { createClient } from "@/lib/supabase/client";
import { flushPendingSaves } from "@/lib/pending-saves";
import { useTranslation } from "@/hooks/use-translation";
import { IconButton } from "@/components/ui/icon-button";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { ThemeToggle } from "@/components/ui/theme-toggle";

interface AppMenuProps {
  onImportEvernote: () => void;
  onImportTickTick: () => void;
  onExportEvernote: () => void;
  isAdmin?: boolean;
}

function EllipsisIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 6.75a.75.75 0 110-1.5.75.75 0 010 1.5zM12 12.75a.75.75 0 110-1.5.75.75 0 010 1.5zM12 18.75a.75.75 0 110-1.5.75.75 0 010 1.5z"
      />
    </svg>
  );
}

export function AppMenu({
  onImportEvernote,
  onImportTickTick,
  onExportEvernote,
  isAdmin = false,
}: AppMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const router = useRouter();

  const handleLogout = async () => {
    // Save edits still waiting on the autosave debounce while the session is valid:
    // signOut() deletes the session cookie before the redirect below, so a flush on
    // page hide would be refused with a 401.
    await flushPendingSaves();
    const supabase = createClient();
    await supabase.auth.signOut();
    window.location.href = "/login";
  };

  return (
    <div ref={containerRef} className="relative" data-testid="app-menu">
      <div className="flex items-center gap-1">
        <ThemeToggle />
        <IconButton
          ref={triggerRef}
          size="sm"
          onClick={() => setOpen((prev) => !prev)}
          aria-label={t("nav.appMenu")}
          data-testid="app-menu-trigger"
        >
          <EllipsisIcon />
        </IconButton>
      </div>

      <DropdownMenu
        open={open}
        onClose={() => setOpen(false)}
        triggerRef={triggerRef}
        align="right"
        className="bottom-full mb-1"
      >
        <DropdownMenuItem
          onClick={() => {
            setOpen(false);
            onImportEvernote();
          }}
          data-testid="import-evernote-button"
        >
          {t("nav.importEvernote")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setOpen(false);
            onImportTickTick();
          }}
          data-testid="import-ticktick-button"
        >
          {t("nav.importTickTick")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setOpen(false);
            onExportEvernote();
          }}
          data-testid="export-evernote-button"
        >
          {t("nav.exportEvernote")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setOpen(false);
            router.push("/settings");
          }}
          data-testid="settings-button"
        >
          {t("settings.title")}
        </DropdownMenuItem>
        {isAdmin && (
          <DropdownMenuItem
            onClick={() => {
              setOpen(false);
              router.push("/admin");
            }}
            data-testid="admin-button"
          >
            {t("nav.admin")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="danger" onClick={handleLogout} data-testid="logout-button">
          {t("auth.logout")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <span className="text-fg-muted block px-3 py-1.5 text-xs" data-testid="app-version">
          v.
          {env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA
            ? env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA.slice(0, 7)
            : "dev"}
        </span>
      </DropdownMenu>
    </div>
  );
}
