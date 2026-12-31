import { X } from "lucide-react";

import { cn } from "../lib/utils.ts";
import type { RemoteNotification, RemoteNotificationSeverity } from "../types.ts";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./ui/dialog.tsx";

interface RemoteNotificationDialogProps {
  open: boolean;
  notification: RemoteNotification | null;
  totalCount: number;
  busy: boolean;
  onDismiss: (id: string) => Promise<void>;
  onSnooze: (id: string) => Promise<void>;
}

const SEVERITY_ACCENT: Record<RemoteNotificationSeverity, string> = {
  info: "bg-primary",
  warning: "bg-warning",
  critical: "bg-destructive",
};

export function RemoteNotificationDialog({
  open,
  notification,
  totalCount,
  busy,
  onDismiss,
  onSnooze,
}: RemoteNotificationDialogProps) {
  if (!notification) {
    return null;
  }

  const accentClass = SEVERITY_ACCENT[notification.severity] ?? SEVERITY_ACCENT.info;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && notification.dismissible && !busy) {
          void onSnooze(notification.id);
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden px-9 pt-[34px] pb-7 sm:max-w-[492px]"
        onEscapeKeyDown={(event) => {
          if (!notification.dismissible) {
            event.preventDefault();
          }
        }}
        onPointerDownOutside={(event) => {
          if (!notification.dismissible) {
            event.preventDefault();
          }
        }}
      >
        {notification.dismissible && (
          <button
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={() => void onSnooze(notification.id)}
            className="absolute top-[18px] right-[18px] inline-flex size-[30px] cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-muted/70 hover:text-foreground active:scale-[0.92] active:duration-[var(--motion-instant)] focus:ring-2 focus:ring-ring/50 focus:outline-none disabled:pointer-events-none disabled:opacity-50"
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}

        <div
          className={cn("mb-4 h-[3px] w-7 rounded-full", accentClass)}
          aria-hidden="true"
        />

        <div className="flex items-baseline gap-2 pr-8 text-left">
          <DialogTitle className="text-[21px] leading-[1.28] font-semibold tracking-[-0.025em] text-foreground">
            {notification.title}
          </DialogTitle>
          {totalCount > 1 && (
            <span className="shrink-0 text-xs font-medium text-muted-foreground tabular-nums">
              1 / {totalCount}
            </span>
          )}
        </div>

        <DialogDescription className="sr-only">
          Remote announcement from Heimdall
        </DialogDescription>

        <div className="mt-3.5 max-h-[45vh] overflow-y-auto text-[14.5px] leading-[1.72] whitespace-pre-line break-words text-foreground/80">
          {notification.body}
        </div>

        <div className="mt-[34px] flex items-center justify-end gap-[18px]">
          {notification.dismissible && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onSnooze(notification.id)}
              className="cursor-pointer whitespace-nowrap px-1 py-1.5 text-[13px] font-medium text-muted-foreground transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:text-foreground active:scale-[0.97] active:duration-[var(--motion-instant)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
            >
              Remind me later
            </button>
          )}
          <Button
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => void onDismiss(notification.id)}
            className="h-auto rounded-lg px-[18px] py-[9px] text-[13.5px] font-semibold"
          >
            Got it
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
