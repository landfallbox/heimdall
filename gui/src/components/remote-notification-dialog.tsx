import { AlertTriangle, ExternalLink, Megaphone, ShieldAlert } from "lucide-react";

import { cn } from "../lib/utils.ts";
import type { RemoteNotification, RemoteNotificationSeverity } from "../types.ts";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";

interface RemoteNotificationDialogProps {
  open: boolean;
  notification: RemoteNotification | null;
  totalCount: number;
  busy: boolean;
  onDismiss: (id: string) => Promise<void>;
  onSnooze: (id: string) => Promise<void>;
  onOpenAction: (id: string) => Promise<void>;
}

const SEVERITY_META: Record<
  RemoteNotificationSeverity,
  {
    label: string;
    stripClass: string;
    iconBoxClass: string;
    badgeClass: string;
    Icon: typeof Megaphone;
  }
> = {
  info: {
    label: "Announcement",
    stripClass: "bg-primary",
    iconBoxClass: "bg-primary/12 text-primary",
    badgeClass: "border-primary/25 bg-primary/10 text-primary",
    Icon: Megaphone,
  },
  warning: {
    label: "Notice",
    stripClass: "bg-warning",
    iconBoxClass: "bg-warning-soft text-warning",
    badgeClass: "border-warning/30 bg-warning-soft text-warning",
    Icon: AlertTriangle,
  },
  critical: {
    label: "Important Notice",
    stripClass: "bg-destructive",
    iconBoxClass: "bg-destructive/12 text-destructive",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
    Icon: ShieldAlert,
  },
};

function formatPublishedDate(value?: string): string {
  if (!value) {
    return "";
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return "";
  }
  return new Date(parsed).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function RemoteNotificationDialog({
  open,
  notification,
  totalCount,
  busy,
  onDismiss,
  onSnooze,
  onOpenAction,
}: RemoteNotificationDialogProps) {
  if (!notification) {
    return null;
  }

  const meta = SEVERITY_META[notification.severity] ?? SEVERITY_META.info;
  const Icon = meta.Icon;
  const publishedDate = formatPublishedDate(notification.publishedAt);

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
        showCloseButton={notification.dismissible}
        className="gap-0 overflow-hidden p-0 sm:max-w-[520px]"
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
        <div className={cn("h-1.5 w-full", meta.stripClass)} aria-hidden="true" />

        <div className="flex flex-col gap-4 p-6">
          <DialogHeader className="text-left">
            <div className="flex items-start gap-3.5 pr-6">
              <div className={cn("flex size-10 shrink-0 items-center justify-center rounded-xl", meta.iconBoxClass)}>
                <Icon size={20} aria-hidden="true" />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-wide",
                      meta.badgeClass,
                    )}
                  >
                    {meta.label}
                  </span>
                  {totalCount > 1 && (
                    <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                      1 of {totalCount}
                    </span>
                  )}
                  {publishedDate && (
                    <span className="text-[11px] text-muted-foreground">
                      {publishedDate}
                    </span>
                  )}
                </div>
                <DialogTitle className="text-[17px] leading-snug font-semibold text-foreground">
                  {notification.title}
                </DialogTitle>
              </div>
            </div>
            <DialogDescription className="sr-only">
              Remote announcement from Heimdall
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[45vh] overflow-y-auto rounded-xl border border-border/70 bg-muted/30 px-4 py-3.5 text-[13.5px] leading-relaxed whitespace-pre-line break-words text-foreground">
            {notification.body}
          </div>

          <DialogFooter className="flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
            <div>
              {notification.dismissible && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void onSnooze(notification.id)}
                >
                  Remind me later
                </Button>
              )}
            </div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
              {notification.action && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void onOpenAction(notification.id)}
                >
                  <ExternalLink size={14} />
                  {notification.action.label}
                </Button>
              )}
              <Button
                type="button"
                autoFocus
                disabled={busy}
                onClick={() => void onDismiss(notification.id)}
              >
                Got it
              </Button>
            </div>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
