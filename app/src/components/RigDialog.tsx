import { useEffect, useRef, useState } from 'react';
import { Check, FileInput, Play, Square, X } from 'lucide-react';
import { compare } from '../lib/audition';
import { asPreset, readRig } from '../lib/rig';
import type { Rig, RigStage } from '../lib/rig';
import type { Preset } from '../lib/flash';
import { Spinner } from './Spinner';
import './RigDialog.css';

interface Props {
  slot: number;
  current: Preset;
  onClose: () => void;
  onApply: (preset: Preset) => void;
}

type Results = Awaited<ReturnType<typeof compare>>;

function Wave({ audio }: { audio: AudioBuffer }) {
  const x = audio.getChannelData(0);
  const bars = 96;
  const path = Array.from({ length: bars }, (_, i) => {
    let peak = 0;
    for (let j = Math.floor(i * x.length / bars); j < (i + 1) * x.length / bars; j++)
      peak = Math.max(peak, Math.abs(x[j]));
    const height = Math.max(1, Math.sqrt(peak) * 28);
    return 'M' + (i * 3 + 1) + ' ' + (15 - height / 2) + 'v' + height;
  }).join(' ');
  return <svg viewBox="0 0 288 30" aria-hidden="true" preserveAspectRatio="none"><path stroke="currentColor" strokeWidth="2" d={path} /></svg>;
}

export function RigDialog({ slot, current, onClose, onApply }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const single = useRef<HTMLInputElement>(null);
  const job = useRef<AbortController | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const source = useRef<AudioBufferSourceNode | null>(null);
  const [playing, setPlaying] = useState<AudioBuffer | null>(null);
  const [rig, setRig] = useState<Rig>();
  const [results, setResults] = useState<Results>();
  const [pairs, setPairs] = useState<Results>();
  const [choice, setChoice] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const fit = results?.fits[choice];

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      job.current?.abort();
      void audio.current?.close();
      element.close();
    };
  }, []);

  function stop() {
    source.current?.stop();
    source.current = null;
    setPlaying(null);
  }

  async function audition(buffer: AudioBuffer) {
    stop();
    if (playing === buffer) return;
    try {
      const context = (audio.current ??= new AudioContext());
      const player = context.createBufferSource();
      source.current = player;
      player.buffer = buffer;
      player.connect(context.destination);
      player.onended = () => {
        if (source.current === player) {
          source.current = null;
          setPlaying(null);
        }
      };
      player.start();
      setPlaying(buffer);
      await context.resume();
    } catch {
      setError('Could not play audio in this browser.');
    }
  }

  async function load(file: File, replaceWithSingle = false) {
    stop();
    setError('');
    setConfirm(false);
    setBusy(true);
    const run = new AbortController();
    job.current = run;
    try {
      const input = await readRig(file);
      if (run.signal.aborted) return;
      const reference = replaceWithSingle && rig ? rig : input;
      if (replaceWithSingle && (!/\.nam$/i.test(file.name) || input.stages.length !== 1))
        throw new Error('Select one distilled .nam file.');
      const comparison = await compare(reference.stages, run.signal, replaceWithSingle ? input.stages[0] : undefined);
      if (!run.signal.aborted) {
        setRig(reference);
        setResults(comparison);
        setChoice(0);
        if (!replaceWithSingle) setPairs(comparison);
      }
    } catch (e) {
      if (!run.signal.aborted) {
        setError(e instanceof Error ? e.message : 'Could not load this rig.');
      }
    } finally {
      if (!run.signal.aborted) setBusy(false);
    }
  }

  const slotNames = [current.nam, current.nam2, current.ir].filter(b => b).map(b => b!.model.name);
  const number = (stage: RigStage) => (rig?.stages.indexOf(stage) ?? -1) + 1;
  const isSingle = fit && !number(fit.stages[0]);
  const listen = (buffer: AudioBuffer, title: string) => (
    <button className="fit-listen" aria-pressed={playing === buffer} onClick={() => audition(buffer)}>
      {playing === buffer ? <Square size={13} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
      <strong>{title}</strong><Wave audio={buffer} />
    </button>
  );

  return (
    <dialog ref={dialog} className="fit" aria-labelledby="fit-title" onCancel={event => {
      // Cancel from either file picker bubbles to the dialog.
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="fit-head">
        <h2 id="fit-title">Rig to Pedal</h2>
        <span className="badge">Preset {slot}</span>
        <button className="btn-icon plain" aria-label="Close" onClick={onClose}><X size={18} /></button>
      </div>
      <input hidden ref={picker} type="file" accept=".t3kpreset,.json,.nam" onChange={event => {
        const file = event.target.files?.[0];
        if (file) void load(file);
        event.target.value = '';
      }} />
      <input hidden ref={single} type="file" accept=".nam" onChange={event => {
        const file = event.target.files?.[0];
        if (file) void load(file, true);
        event.target.value = '';
      }} />
      {busy ? <div className="fit-loading" role="status"><Spinner />Rendering the same phrase through each chain…</div>
      : !rig || !fit || !results ? (
        <div className="fit-intro">
          <div className="fit-slots"><span>A2-Lite</span><span>A2-Lite or cab IR</span></div>
          <p>Find a two-slot version of your sound. Open a serial desktop preset, a Mix export or a single distilled A2-Lite capture.</p>
          <button className="btn btn-primary" onClick={() => picker.current?.click()}><FileInput size={16} />Choose rig</button>
          <p className="muted">.t3kpreset · .mix.json · .nam</p>
          <p className="muted">Files stay in this browser. Nothing is written to the pedal.</p>
        </div>
      ) : (
        <>
          <div className="fit-file">
            <span>{rig.name}</span>
            <button type="button" onClick={() => picker.current?.click()}>Change file</button>
          </div>
          <ol className="fit-chain">
            {rig.stages.map((s, i) => {
              const slotIndex = fit.stages.indexOf(s);
              const included = slotIndex !== -1;
              return (
                <li key={i}>
                  <span className="badge">{i + 1}</span>
                  <span><strong>{s.name}</strong>
                    <small>{s.type.toUpperCase()}{included && s.changes.length > 0 && ' · ' + s.changes.join(' · ')}</small>
                  </span>
                  <span className={included ? 'fit-keep' : 'muted'}>{included ? 'Slot ' + (slotIndex + 1) : isSingle ? 'Source' : 'Omitted'}</span>
                </li>
              );
            })}
          </ol>
          {isSingle && <p className="fit-keep">Slot 1 · {fit.stages[0].name} · Slot 2 empty</p>}
          {results.fits.length > 1 && <div className="fit-options" role="group" aria-label="Available pairs">
            {results.fits.map((f, index) => (
              <button key={index} aria-pressed={index === choice} onClick={() => { stop(); setChoice(index); setConfirm(false); }}>
                {index === 0 && <span>Closest · </span>}{f.stages.map(number).join(' → ')}
              </button>
            ))}
          </div>}
          <div className="fit-compare">
            {listen(results.reference, 'A · Source')}
            {listen(fit.audio, 'B · Pedal')}
          </div>
          <p className="muted">Matched volume · {fit.delta.toFixed(2)} dB average difference across eight bands on this phrase. Lower is closer.</p>
          {rig.warnings.map(text => <p key={text} className="muted">{text}</p>)}
          {rig.stages.length > 1 && (isSingle ?
            <button className="fit-link" onClick={() => {
              stop(); setResults(pairs); setChoice(0); setConfirm(false); setError('');
            }}>Return to two slots</button>
            : <button className="fit-link" onClick={() => single.current?.click()}>Compare a distilled .nam instead</button>)}
          {confirm ? (
            <div role="group" aria-label="Confirm replacement" className="fit-confirm">
              <p>{slotNames.length ? 'Replace ' + slotNames.join(' → ') : 'Use this sound'} in preset {slot}? Both slots will be updated locally. Keep your files, as USB sync cannot recover them.</p>
              <div className="fit-actions">
                <button className="btn" onClick={() => setConfirm(false)}>Back</button>
                <button className="btn btn-primary" onClick={() => onApply(asPreset(fit.stages))}><Check size={16} />Confirm preset {slot}</button>
              </div>
            </div>
          ) : (
            <div className="fit-actions">
              <button className="btn" onClick={onClose}>Cancel</button>
              <button className="btn btn-primary" onClick={() => { stop(); setConfirm(true); }}>Use in preset {slot}</button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="fit-error">{error}</p>}
    </dialog>
  );
}
