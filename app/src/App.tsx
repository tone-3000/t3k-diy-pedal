import { useState, useEffect } from 'react';
import { FileInput, X } from 'lucide-react';
import { PUBLISHABLE_KEY, REDIRECT_URI } from './config';
import { startOAuthRedirect, consumeOAuthCallback, hasOAuthCallback } from './tone3000-client';
import type { OAuthOptions } from './tone3000-client';
import { t3kClient } from './client';
import type { Model, EmbeddedUser } from './types';
import type { Preset, BlockKind, NamKind, Slot } from './lib/flash';
import { analyzeNamFile, isPedalCompatible, emptyPresets, isNamFile, isIrFile, isNamKind } from './lib/flash';
import { PEDAL_WEIGHT_COUNT } from './lib/namb';
import { readBankDirectory } from './lib/serial';
import { resolvePedalBank } from './lib/sync';
import { loadPresets, savePresets } from './lib/store';
import { loadFirmwareManifest } from './lib/firmware';
import type { FirmwareManifest } from './lib/firmware';
import { Header } from './components/Header';
import { Splash } from './components/Splash';
import { Chain } from './components/Chain';
import { BlockDetail } from './components/BlockDetail';
import { PresetPreview, previewKey, hasBlocks } from './components/PresetPreview';
import { Pedal } from './components/Pedal';
import { FlashDialog } from './components/FlashDialog';
import { FirmwareDialog } from './components/FirmwareDialog';
import { Spinner } from './components/Spinner';
import { RigDialog } from './components/RigDialog';

// This load may be TONE3000 redirecting back from login or the tone browser.
// Consume it once at module load (StrictMode runs effects twice).
const returning = hasOAuthCallback();
const oauthResult = consumeOAuthCallback(PUBLISHABLE_KEY, REDIRECT_URI);

const KINDS = ['nam', 'nam2', 'ir'] as const;
const LOGIN_OPTIONS: OAuthOptions = { menubar: true };
// Slot 1 is an A2 capture. Slot 2 takes a second capture or a cab IR, so its
// picker is open to both formats and every gear but spaces (room/reverb IRs);
// IR tones pass through the architecture filter untouched.
const SELECT_OPTIONS: Record<Slot, OAuthOptions> = {
  1: { prompt: 'select_tone', format: 'nam', architecture: 2, menubar: true, preview: true },
  2: { prompt: 'select_tone', architecture: 2, gears: 'amp_amp-cab_pedal_outboard_cab_experimental', menubar: true, preview: true },
};

// The last session's presets come back from localStorage (without the parsed
// .nam, which is re-downloaded once signed in).
const restored = loadPresets();

export default function App() {
  const [user, setUser] = useState<EmbeddedUser | null>(null);
  // Coming back from the tone browser (already signed in): skip the splash.
  const [entered, setEntered] = useState(() => returning && t3kClient.isConnected());
  const [presets, setPresets] = useState<Preset[]>(() => restored?.presets ?? emptyPresets());
  const [selected, setSelected] = useState(restored?.selected ?? 0);
  const [previewInput, setPreviewInput] = useState<string | null>(restored?.previewInput ?? null);
  const [block, setBlock] = useState<BlockKind>('nam');
  const [loading, setLoading] = useState(false);
  // Number of .nam downloads in flight (restore and sync check several at once).
  const [checkCount, setCheckCount] = useState(0);
  const checking = checkCount > 0;
  // Waiting on TONE3000: navigating away, or exchanging the code on return.
  const [browsing, setBrowsing] = useState(returning);
  const [syncing, setSyncing] = useState(false);
  const [flashOpen, setFlashOpen] = useState(false);
  const [rigOpen, setRigOpen] = useState(false);
  // The prebuilt firmware this build ships (public/firmware/), if any.
  const [firmware, setFirmware] = useState<FirmwareManifest | null>(null);
  const [firmwareOpen, setFirmwareOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const updatePreset = (i: number, fn: (p: Preset) => Preset) =>
    setPresets((prev) => prev.map((p, j) => (j === i ? fn(p) : p)));

  // Remember the session for next time.
  useEffect(() => savePresets(presets, selected, previewInput), [presets, selected, previewInput]);

  // Download and validate a .nam; store the parsed JSON on the block or report why not.
  const checkNam = async (i: number, kind: NamKind, model: Model) => {
    setCheckCount((c) => c + 1);
    setError(null);
    try {
      const res = await t3kClient.fetchFile(model.model_url);
      if (!res.ok) throw new Error(`Download failed: ${res.status}`);
      const { namJson, numWeights, architecture } = analyzeNamFile(await res.text());
      if (!isPedalCompatible(numWeights)) {
        throw new Error(`${architecture} model with ${numWeights} weights. The pedal runs A2-Lite models only (${PEDAL_WEIGHT_COUNT} weights).`);
      }
      updatePreset(i, (p) => (p[kind]?.model.id === model.id ? { ...p, [kind]: { ...p[kind]!, namJson } } : p));
    } catch (err) {
      setError(`${model.name}: ${(err as Error).message}`);
    } finally {
      setCheckCount((c) => c - 1);
    }
  };

  // Re-validate every NAM block that has no parsed .nam yet (restored or synced).
  const checkPending = (list: Preset[]) => {
    list.forEach((p, i) => {
      for (const kind of ['nam', 'nam2'] as const) {
        const b = p[kind];
        if (b && b.namJson == null) checkNam(i, kind, b.model);
      }
    });
  };

  // Read the bank directory off the plugged-in pedal and rebuild the presets from it.
  const syncFromPedal = async () => {
    if (presets.some(p => p.nam?.local || p.nam2?.local || p.ir?.local) &&
        !window.confirm('Sync replaces all four presets. Local files cannot be recovered from the pedal. Continue?')) return;
    setError(null);
    setNotice(null);
    setSyncing(true);
    try {
      const bank = await readBankDirectory();
      const { presets: synced, selected: current, warnings } = await resolvePedalBank(bank, t3kClient);
      setPresets(synced);
      setSelected(current);
      setBlock('nam');
      checkPending(synced);
      if (warnings.length) setNotice(`Synced from pedal. ${warnings.join(' ')}`);
    } catch (err) {
      if ((err as DOMException)?.name !== 'NotFoundError') setError(`Sync failed: ${(err as Error).message}`);
    } finally {
      setSyncing(false);
    }
  };

  const setModel = (model: Model) => {
    const i = selected;
    if (isNamKind(block)) {
      updatePreset(i, (p) => (p[block] ? { ...p, [block]: { ...p[block]!, model, namJson: null } } : p));
      checkNam(i, block, model);
    } else {
      updatePreset(i, (p) => (p.ir ? { ...p, ir: { ...p.ir, model } } : p));
    }
  };

  // Restore a stored session.
  useEffect(() => {
    if (!t3kClient.isConnected()) return;
    t3kClient.getUser().then(setUser).catch(() => t3kClient.clearTokens());
  }, []);

  useEffect(() => {
    loadFirmwareManifest().then(setFirmware);
  }, []);

  // Once in, fetch the .nam files for the presets restored from localStorage.
  useEffect(() => {
    if (entered) checkPending(presets);
  }, [entered]);

  // Finish a login or tone selection that redirected back to this page.
  useEffect(() => {
    let live = true;
    oauthResult.then(async (result) => {
      if (!live || !result) return;
      setBrowsing(false);
      if (!result.ok) {
        if (result.error !== 'canceled') setError('Sign in failed. Try again.');
        return;
      }
      t3kClient.setTokens(result.tokens);
      setEntered(true);
      t3kClient.getUser().then(setUser).catch(() => {});
      const target = result.returnData as { preset: number; slot: Slot } | undefined;
      if (result.canceled || !result.toneId || !target) return;

      const { preset: i, slot } = target;
      setSelected(i);
      setLoading(true);
      try {
        const [tone, list] = await Promise.all([
          t3kClient.getTone(result.toneId),
          t3kClient.listModels(result.toneId),
        ]);
        // Slot 2 accepts either format; the tone's files decide which block it becomes.
        const nams = list.data.filter(isNamFile);
        const irs = slot === 2 ? list.data.filter(isIrFile) : [];
        const kind: BlockKind = nams.length ? (slot === 1 ? 'nam' : 'nam2') : 'ir';
        const models = kind === 'ir' ? irs : nams;
        if (models.length === 0) throw new Error(slot === 1 ? 'No A2 models in this tone.' : 'No A2 models or IR files in this tone.');
        const blk = { tone, models, model: models[0] };
        if (isNamKind(kind)) {
          // Slot 2 holds one block: a new NAM replaces any IR, and vice versa.
          updatePreset(i, (p) => ({ ...p, ir: kind === 'nam2' ? null : p.ir, [kind]: { ...blk, namJson: null } }));
          setLoading(false);
          await checkNam(i, kind, models[0]);
        } else {
          updatePreset(i, (p) => ({ ...p, nam2: null, ir: blk }));
        }
        setBlock(kind);
      } catch (err) {
        setError((err as Error).message || 'Could not load the tone. Try again.');
      } finally {
        setLoading(false);
      }
    });
    return () => {
      live = false;
    };
  }, []);

  // Back from TONE3000 via the back button (page restored from bfcache): not waiting anymore.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => e.persisted && setBrowsing(false);
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const open = (options: OAuthOptions, returnData?: { preset: number; slot: Slot }) => {
    setError(null);
    setBrowsing(true);
    startOAuthRedirect(PUBLISHABLE_KEY, REDIRECT_URI, options, returnData);
  };
  const signedIn = !!user || t3kClient.isConnected();
  const enter = () => (signedIn ? setEntered(true) : open(LOGIN_OPTIONS));
  const select = (slot: Slot) => open(SELECT_OPTIONS[slot], { preset: selected, slot });
  const remove = (kind: BlockKind) => updatePreset(selected, (p) => ({ ...p, [kind]: null }));

  const preset = presets[selected];
  // Show the chosen block, else fall back to whatever is assigned (block 1 first).
  const detailKind: BlockKind = (preset[block] ? block : KINDS.find((k) => preset[k])) ?? 'nam';
  const detail = preset[detailKind];

  return (
    <>
      <Header user={user} />

      {error && (
        <div className="banner banner-error banner-top">
          <span>{error}</span>
          <button className="btn-icon plain" onClick={() => setError(null)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}
      {notice && (
        <div className="banner banner-top">
          <span>{notice}</span>
          <button className="btn-icon plain" onClick={() => setNotice(null)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}

      {!entered && <Splash signedIn={signedIn} busy={browsing} onContinue={enter} />}

      {entered && (
        <main className="main">
          <section className="card">
            <div className="section-title">
              <span className="label">Preset {selected + 1}</span>
              {(loading || browsing) && <Spinner />}
              <button className="btn" disabled={loading || browsing || checking || syncing} onClick={() => setRigOpen(true)}>
                <FileInput size={16} />Rig to Pedal
              </button>
            </div>
            <Chain
              preset={preset}
              active={detailKind}
              checking={checking}
              onOpen={setBlock}
              onSwap={select}
              onRemove={remove}
            />
            {hasBlocks(preset) && !rigOpen && (
              <PresetPreview
                key={previewKey(preset, selected)}
                index={selected}
                preset={preset}
                checking={checking}
                input={previewInput}
                onInput={setPreviewInput}
              />
            )}
            {detail && <BlockDetail kind={detailKind} block={detail} checking={checking} onModel={setModel} />}
          </section>
          <Pedal
            presets={presets}
            selected={selected}
            syncing={syncing}
            firmwareVersion={firmware?.version ?? null}
            onSelect={(i) => {
              setSelected(i);
              setBlock('nam');
            }}
            onFlash={() => setFlashOpen(true)}
            onSync={syncFromPedal}
            onFirmware={() => setFirmwareOpen(true)}
          />
        </main>
      )}

      {rigOpen && <RigDialog slot={selected + 1} current={preset} onClose={() => setRigOpen(false)}
        onApply={next => {
          updatePreset(selected, () => next);
          setBlock('nam');
          setRigOpen(false);
          setError(null);
          setNotice('Preset ' + (selected + 1) + ' updated locally. Flash to pedal writes all four presets.');
        }} />}
      {flashOpen && <FlashDialog presets={presets} onClose={() => setFlashOpen(false)} />}
      {firmwareOpen && firmware && <FirmwareDialog manifest={firmware} onClose={() => setFirmwareOpen(false)} />}
    </>
  );
}
