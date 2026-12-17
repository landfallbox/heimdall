import {
  checkForUpdates,
  disposeUpdater,
  downloadUpdate,
  getUpdateState,
  initializeUpdater,
  installUpdate,
  onUpdateState,
  pauseUpdate,
} from "../gui/electron/updater.ts";

const mode = String(process.env.HEIMDALL_MOCK_UPDATE || "");
const scenario = String(process.env.HEIMDALL_UPDATER_SCENARIO || mode);
const states: string[] = [];
const percents: number[] = [];
onUpdateState((state) => {
  states.push(state.status);
  if (state.progress) {
    percents.push(state.progress.percent);
  }
});

initializeUpdater();
const seq: Record<string, unknown> = { initial: getUpdateState().status };

if (scenario === "available") {
  await checkForUpdates();
  seq.afterCheck = getUpdateState().status;
  await downloadUpdate();
  seq.afterDownload = getUpdateState().status;
  installUpdate();
  seq.afterInstall = getUpdateState().status;
} else if (scenario === "not-available") {
  await checkForUpdates();
  seq.afterCheck = getUpdateState().status;
} else if (scenario === "error") {
  await checkForUpdates({ manual: true }).catch(() => undefined);
  seq.afterCheck = getUpdateState().status;
} else if (scenario === "download-error") {
  await checkForUpdates();
  seq.afterCheck = getUpdateState().status;
  await downloadUpdate().catch(() => undefined);
  seq.afterDownload = getUpdateState().status;
} else if (scenario === "pause-resume") {
  await checkForUpdates();
  seq.afterCheck = getUpdateState().status;

  let pauseTriggered = false;
  const unsubscribe = onUpdateState((state) => {
    if (!pauseTriggered && state.status === "downloading" && (state.progress?.percent ?? 0) >= 24) {
      pauseTriggered = true;
      void pauseUpdate();
    }
  });
  await downloadUpdate();
  unsubscribe();

  const pausedState = getUpdateState();
  seq.afterPause = pausedState.status;
  seq.pausedPercent = pausedState.progress?.percent ?? null;
  seq.pausedBps = pausedState.progress?.bytesPerSecond ?? null;

  await checkForUpdates({ manual: true });
  seq.afterPausedCheck = getUpdateState().status;
  seq.afterPausedCheckPercent = getUpdateState().progress?.percent ?? null;

  await downloadUpdate();
  seq.afterResumeDownload = getUpdateState().status;
  seq.afterResumePercent = getUpdateState().progress?.percent ?? null;
} else if (scenario === "pause-check-newer") {
  await checkForUpdates();
  let pauseTriggered = false;
  const unsubscribe = onUpdateState((state) => {
    if (!pauseTriggered && state.status === "downloading" && (state.progress?.percent ?? 0) >= 24) {
      pauseTriggered = true;
      void pauseUpdate();
    }
  });
  await downloadUpdate();
  unsubscribe();
  seq.afterPause = getUpdateState().status;

  process.env.HEIMDALL_MOCK_UPDATE_NEXT_VERSION = "0.9.0";
  await checkForUpdates({ manual: true });
  seq.afterNewerCheckStatus = getUpdateState().status;
  seq.afterNewerCheckVersion = getUpdateState().availableVersion;
  seq.afterNewerCheckProgress = getUpdateState().progress;
} else if (scenario === "pause-check-error") {
  await checkForUpdates();
  let pauseTriggered = false;
  const unsubscribe = onUpdateState((state) => {
    if (!pauseTriggered && state.status === "downloading" && (state.progress?.percent ?? 0) >= 24) {
      pauseTriggered = true;
      void pauseUpdate();
    }
  });
  await downloadUpdate();
  unsubscribe();
  seq.afterPause = getUpdateState().status;
  seq.pausedPercent = getUpdateState().progress?.percent ?? null;

  process.env.HEIMDALL_MOCK_UPDATE = "check-error";
  await checkForUpdates({ manual: true });
  seq.afterErrorCheckStatus = getUpdateState().status;
  seq.afterErrorCheckPercent = getUpdateState().progress?.percent ?? null;
  seq.afterErrorCheckMessage = getUpdateState().error;
  disposeUpdater();
}

console.log(JSON.stringify({ seq, states, percents }));
