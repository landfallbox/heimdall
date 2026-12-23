import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { NdjsonLineBuffer } from "./router-control.ts";

export interface NativeHelperEvent {
  event: string;
  data: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface NativeHelperClient {
  start(): void;
  stop(): Promise<void>;
  request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  onEvent(listener: (event: NativeHelperEvent) => void): () => void;
}

export function createNativeHelperClient(helperPath: string): NativeHelperClient {
  let child: ChildProcess | null = null;
  const pending = new Map<string, PendingRequest>();
  const listeners = new Set<(event: NativeHelperEvent) => void>();

  function rejectPending(error: Error) {
    for (const [id, request] of pending) {
      pending.delete(id);
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  function handleLine(line: string) {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && typeof message === "object" && typeof message.event === "string") {
      for (const listener of listeners) {
        try {
          listener({ event: message.event, data: message.data });
        } catch {
          // A listener must not break helper message handling.
        }
      }
      return;
    }
    if (message && typeof message === "object" && typeof message.id === "string") {
      const request = pending.get(message.id);
      if (!request) {
        return;
      }
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        request.reject(new Error(String(message.error.message || "Native helper request failed.")));
      } else {
        request.resolve(message.result);
      }
    }
  }

  return {
    start() {
      if (child && child.exitCode === null) {
        return;
      }
      child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const lineBuffer = new NdjsonLineBuffer();
      child.stdout?.on("data", (chunk: Buffer | string) => {
        for (const line of lineBuffer.push(chunk.toString())) {
          handleLine(line);
        }
      });
      child.once("exit", () => {
        rejectPending(new Error("Native helper exited."));
      });
      child.once("error", (error) => {
        rejectPending(error);
      });
    },

    async stop() {
      const current = child;
      child = null;
      rejectPending(new Error("Native helper stopped."));
      if (!current || current.exitCode !== null) {
        return;
      }
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(() => {
          try {
            current.kill("SIGKILL");
          } catch {
            // Already gone.
          }
          resolveStop();
        }, 1500);
        current.once("exit", () => {
          clearTimeout(timer);
          resolveStop();
        });
        try {
          current.stdin?.end();
        } catch {
          // Ignore write errors on a closing pipe.
        }
      });
    },

    request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 3000): Promise<T> {
      if (!child || child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
        this.start();
      }
      const active = child;
      if (!active?.stdin) {
        return Promise.reject(new Error("Native helper is not running."));
      }
      const id = randomUUID();
      return new Promise<T>((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRequest(new Error(`Native helper request timed out: ${method}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => resolveRequest(value as T),
          reject: rejectRequest,
          timer,
        });
        try {
          active.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          rejectRequest(error as Error);
        }
      });
    },

    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
