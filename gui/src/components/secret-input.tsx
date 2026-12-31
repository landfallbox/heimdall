import { Check, Clipboard, Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { cn } from "../lib/utils.ts";

interface SecretInputProps {
  value: string;
  onChange: (value: string) => void;
  show: boolean;
  onToggleShow: () => void;
  onCopy: () => void;
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
}

export function SecretInput({
  value,
  onChange,
  show,
  onToggleShow,
  onCopy,
  ariaLabel,
  placeholder,
  className,
}: SecretInputProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  function handleCopy() {
    onCopy();
    if (!value) {
      return;
    }
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <div className={cn("relative", className)}>
      <Input
        value={value}
        type={show ? "text" : "password"}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="pr-[66px] font-mono text-[12.5px]"
        aria-label={ariaLabel}
      />
      <div className="absolute inset-y-0 right-1 flex items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleCopy}
          title="Copy API key"
          aria-label="Copy API key"
        >
          {copied ? <Check size={13} className="text-success animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" /> : <Clipboard size={13} />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onToggleShow}
          title={show ? "Hide key" : "Show key"}
          aria-label={show ? "Hide key" : "Show key"}
        >
          {show ? <EyeOff size={13} /> : <Eye size={13} />}
        </Button>
      </div>
    </div>
  );
}
