// Download release images -> find the Seed -> get it into DFU mode -> WebUSB install
// (bootloader first on a new Seed). The dialog follows the Seed over USB and
// shows only the next thing to do for the state it is in.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import type { FirmwareImages, FirmwareManifest, InstallTarget } from '../lib/firmware';
import { identifyBootloader, installWith, isDfu, loadFirmwareImages, permittedSeeds, requestSeed } from '../lib/firmware';
import { NotPedalFirmwareError, PEDAL_PID, triggerDfuOverSerial, isWebSerialSupported } from '../lib/serial';
import { DfuDevice, isWebUsbSupported } from '../lib/webdfu';
import { Spinner } from './Spinner';

type Phase =
  | { step: 'loading' }
  // No usable device in hand. `reason` is how we got here: nothing connected yet,
  // the Seed just dropped off USB, or the bootloader pass just finished.
  | { step: 'find'; reason: 'start' | 'restarted' | 'bootloader'; dismissed?: boolean; systemAgain?: boolean }
  // The Seed is connected but running a program, not a bootloader.
  | { step: 'running'; device: USBDevice; note?: 'back' | 'noresponse'; triggering?: boolean }
  | { step: 'installing'; target: InstallTarget | null; percent: number; phase: 'erase' | 'write' }
  | { step: 'done' }
  | { step: 'error'; message: string };

const isDismiss = (err: unknown) => (err as DOMException)?.name === 'NotFoundError';
const message = (err: unknown) => String((err as Error)?.message ?? err);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isWindows = () => /Windows/i.test(navigator.userAgent);

interface Props {
  manifest: FirmwareManifest;
  onClose: () => void;
}

const zadig = (
  <a className="link" href="https://zadig.akeo.ie/" target="_blank" rel="noreferrer">
    Zadig
  </a>
);

// Windows has no driver Chrome can use for a Seed in update mode until WinUSB
// is assigned to it, once per computer. Zadig only lists the device while the
// Seed is in update mode, so the steps are shown at that point.
const windowsDriverSteps = (
  <div className="notice">
    <strong>Windows, first time on this computer: install the USB driver</strong>
    <p>
      1. Download and open {zadig}.
      <br />
      2. In its list pick DFU in FS Mode (it may be named STM32 BOOTLOADER). Not listed? Options, List All Devices.
      <br />
      3. Set the driver to WinUSB and click Install Driver, then come back here and continue.
    </p>
  </div>
);

function Step({ n, title, children }: { n: number; title: string; children?: ReactNode }) {
  return (
    <div className="step">
      <span className="step-num">{n}</span>
      <div className="step-body">
        <strong>{title}</strong>
        {children}
      </div>
    </div>
  );
}

export function FirmwareDialog({ manifest, onClose }: Props) {
  const [phase, setPhase] = useState<Phase>({ step: 'loading' });
  const [images, setImages] = useState<FirmwareImages | null>(null);
  // A new Seed takes two passes: the Daisy bootloader, then the firmware.
  const bootloaderDone = useRef(false);
  // True while the browser's device prompt is up, so the watcher below does not
  // grab the device the user is in the middle of picking.
  const choosing = useRef(false);

  useEffect(() => {
    let canceled = false;
    loadFirmwareImages(manifest)
      .then((loaded) => {
        if (canceled) return;
        setImages(loaded);
        setPhase({ step: 'find', reason: 'start' });
      })
      .catch((err) => !canceled && setPhase({ step: 'error', message: message(err) }));
    return () => {
      canceled = true;
    };
  }, [manifest]);

  const run = async (dfu: DfuDevice, loaded: FirmwareImages) => {
    // BOOT held during a reset lands in the STM32's own bootloader again. The
    // Daisy bootloader is already written, so say how to reach it instead.
    if (bootloaderDone.current && identifyBootloader(dfu.memorySegments) === 'system') {
      await dfu.close();
      setPhase({ step: 'find', reason: 'bootloader', systemAgain: true });
      return;
    }
    setPhase({ step: 'installing', target: null, percent: 0, phase: 'erase' });
    try {
      const installed = await installWith(dfu, loaded, (target, written, total, p) =>
        setPhase({ step: 'installing', target, percent: Math.round((written / total) * 100), phase: p }),
      );
      if (installed === 'bootloader') {
        bootloaderDone.current = true;
        setPhase({ step: 'find', reason: 'bootloader' });
      } else {
        setPhase({ step: 'done' });
      }
    } catch (err) {
      setPhase({ step: 'error', message: message(err) });
    }
  };

  // While no device is in hand, watch the devices this site may already use. A
  // Seed keeps its permission across restarts when it reports the same serial
  // number, so the next step often needs no prompt at all.
  useEffect(() => {
    if (phase.step !== 'find' || !images || !isWebUsbSupported()) return;
    const { reason } = phase;
    choosing.current = false;
    let stop = false;
    void (async () => {
      while (!stop) {
        await sleep(700);
        if (stop || choosing.current) continue;
        for (const device of await permittedSeeds().catch(() => [])) {
          if (stop || choosing.current) break;
          if (!isDfu(device)) {
            if (reason === 'bootloader') continue;
            stop = true;
            setPhase({ step: 'running', device, note: reason === 'restarted' ? 'back' : undefined });
            break;
          }
          try {
            const dfu = await DfuDevice.open(device);
            // The STM32 bootloader on its way out after the bootloader pass
            const stale = reason === 'bootloader' && identifyBootloader(dfu.memorySegments) === 'system';
            if (stop || choosing.current || stale) {
              await dfu.close();
              continue;
            }
            stop = true;
            void run(dfu, images);
            break;
          } catch {
            // still restarting
          }
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [phase, images]);

  // A running Seed dropping off USB means it was reset (or unplugged).
  useEffect(() => {
    if (phase.step !== 'running') return;
    const { device } = phase;
    const onDisconnect = (e: USBConnectionEvent) => {
      if (e.device === device) setPhase({ step: 'find', reason: 'restarted' });
    };
    navigator.usb.addEventListener('disconnect', onDisconnect);
    return () => navigator.usb.removeEventListener('disconnect', onDisconnect);
  }, [phase]);

  const connect = async () => {
    if (!images) return;
    choosing.current = true;
    try {
      const device = await requestSeed();
      if (isDfu(device)) await run(await DfuDevice.open(device), images);
      else setPhase({ step: 'running', device });
    } catch (err) {
      choosing.current = false;
      if (isDismiss(err)) setPhase((p) => (p.step === 'find' ? { ...p, dismissed: true } : p));
      else setPhase({ step: 'error', message: message(err) });
    }
  };

  const trigger = async (device: USBDevice) => {
    const update = (patch: Partial<Extract<Phase, { step: 'running' }>>) =>
      setPhase((p) => (p.step === 'running' && p.device === device ? { ...p, ...patch } : p));
    update({ triggering: true, note: undefined });
    try {
      await triggerDfuOverSerial();
      await sleep(5000); // a pedal that took the trigger has dropped off USB by now
      update({ triggering: false, note: 'noresponse' });
    } catch (err) {
      if (isDismiss(err)) update({ triggering: false });
      else if (err instanceof NotPedalFirmwareError) update({ triggering: false, note: 'noresponse' });
      else setPhase({ step: 'error', message: `Restart failed: ${message(err)}` });
    }
  };

  const busy = phase.step === 'installing';
  const kb = (manifest.firmware.size / 1024).toFixed(1);
  const usb = isWebUsbSupported();

  const buttonSteps = (
    <>
      <Step n={1} title="Hold BOOT down">
        <p>BOOT and RESET are the two small buttons on the Daisy Seed board, next to its USB port.</p>
      </Step>
      <Step n={2} title="Still holding BOOT, tap RESET" />
      <Step n={3} title="Let go of BOOT">
        <p>The LED on the Seed goes dark.</p>
      </Step>
    </>
  );

  return (
    <div className="backdrop" onClick={busy ? undefined : onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <span className="label">Install firmware</span>
        {!busy && phase.step !== 'done' && (
          <button className="btn-icon plain dialog-close" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        )}

        {phase.step === 'loading' && (
          <div className="status-row">
            <Spinner />
            <span className="muted">Downloading firmware {manifest.version}</span>
          </div>
        )}

        {phase.step === 'find' && (
          <div className="status">
            {phase.reason === 'start' && (
              <>
                <p className="muted">
                  Firmware {manifest.version}, {kb} KB. Presets on the pedal are kept.
                </p>
                <p>
                  Plug the pedal into this computer with a USB cable, then connect. In the browser prompt, pick the
                  device named Daisy Seed, Daisy Bootloader or DFU in FS Mode.
                </p>
                {isWindows() && (
                  <p className="muted">
                    On Windows, update mode needs a USB driver installed once with {zadig}. This dialog shows the steps
                    when the Seed is ready for it.
                  </p>
                )}
              </>
            )}
            {phase.reason === 'restarted' && (
              <>
                <p>The Seed restarted. If its LED is dark, it is in update mode.</p>
                {isWindows() && windowsDriverSteps}
                <p className="muted">Continue, then pick DFU in FS Mode or Daisy Bootloader in the browser prompt.</p>
              </>
            )}
            {phase.reason === 'bootloader' && (
              <>
                <p>Bootloader installed. One more pass writes the firmware.</p>
                {phase.systemAgain && (
                  <p className="error-text">
                    That is the Seed's built-in update mode, which comes up when BOOT is held during a reset. This time
                    do not hold BOOT.
                  </p>
                )}
                <p className="muted">
                  Tap RESET on the Seed. Its LED pulses for about two seconds: tap BOOT while it does, and it keeps
                  pulsing. Then continue and pick Daisy Bootloader.
                </p>
                <div className="status-row">
                  <Spinner />
                  <span className="muted">Looking for the bootloader. The install starts by itself if it is found.</span>
                </div>
              </>
            )}
            {!usb && <p className="error-text">WebUSB is not supported in this browser. Use Chrome or Edge on a computer.</p>}
            {phase.dismissed && (
              <p className="muted">
                Nothing in the list? Use a USB cable that carries data (many only charge), plug it straight into the
                computer, and close other tabs or apps that use the pedal.
                {phase.reason === 'restarted' &&
                  ' If the Seed LED is blinking, it is not in update mode: hold BOOT, tap RESET, then let go of BOOT.'}
              </p>
            )}
            <button className="btn btn-primary btn-block" disabled={!usb} onClick={connect}>
              {phase.reason === 'start' ? 'Connect pedal' : 'Continue'}
            </button>
          </div>
        )}

        {phase.step === 'running' && phase.device.productId === PEDAL_PID && (
          <div className="status">
            <p>Found the pedal. It has to restart in update mode.</p>
            <button
              className="btn btn-primary btn-block"
              disabled={!isWebSerialSupported() || phase.triggering}
              onClick={() => trigger(phase.device)}
            >
              {phase.triggering ? 'Waiting for the pedal' : 'Restart in update mode'}
            </button>
            {phase.note === 'noresponse' && (
              <p className="error-text">The pedal did not restart. Use the buttons on the Daisy Seed inside it instead.</p>
            )}
            <p className="muted">If that does nothing, open the pedal and use the buttons on the Seed:</p>
            {buttonSteps}
          </div>
        )}

        {phase.step === 'running' && phase.device.productId !== PEDAL_PID && (
          <div className="status">
            <p>
              Found the Seed. It is running {phase.device.productName ? `"${phase.device.productName}"` : 'a program'}, not
              update mode. Leave it plugged in and press its buttons:
            </p>
            {phase.note === 'back' && (
              <p className="error-text">
                The Seed restarted into the same program, so BOOT was not down during the reset. Keep BOOT pressed the
                whole time you tap RESET.
              </p>
            )}
            {buttonSteps}
            <div className="status-row">
              <Spinner />
              <span className="muted">Waiting for the Seed to restart. This moves on by itself.</span>
            </div>
          </div>
        )}

        {phase.step === 'installing' && (
          <div className="status">
            <span className="muted">
              {phase.target === null
                ? 'Preparing'
                : `${phase.phase === 'erase' ? 'Erasing' : 'Writing'} ${
                    phase.target === 'bootloader' ? 'bootloader' : `firmware ${manifest.version}`
                  } ${phase.percent}%`}
            </span>
            <div className="progress">
              <div className="progress-bar" style={{ width: `${phase.percent}%` }} />
            </div>
            <span className="muted">Do not unplug the pedal.</span>
          </div>
        )}

        {phase.step === 'done' && (
          <div className="status">
            <p>
              Firmware {manifest.version} installed. The pedal is rebooting. Load its presets with Flash to pedal.
            </p>
            <button className="btn btn-primary" onClick={onClose}>Done</button>
          </div>
        )}

        {phase.step === 'error' && (
          <div className="status">
            <p className="error-text">{phase.message}</p>
            {isWindows() && /access|claim|open/i.test(phase.message) && (
              <p className="muted">
                On Windows the Seed needs the WinUSB driver while it is in update mode: open {zadig}, pick DFU in FS Mode
                or Daisy Bootloader, set the driver to WinUSB and click Install Driver. Then try again.
              </p>
            )}
            <div className="status-row">
              {images && (
                <button className="btn" onClick={() => setPhase({ step: 'find', reason: bootloaderDone.current ? 'bootloader' : 'start' })}>
                  Try again
                </button>
              )}
              <button className="btn" onClick={onClose}>Close</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
