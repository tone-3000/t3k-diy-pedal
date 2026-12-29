// Preview of the whole preset in the browser: one play button that runs the DI
// input through block 1 then block 2, on the same A2-Lite submodel the pedal
// runs.
import { useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { Chain, IrNode, NamEngine } from 'neural-amp-modeler-wasm';
import type { Stage } from 'neural-amp-modeler-wasm';
import { inputs } from 'neural-amp-modeler-wasm/library';
import type { Preset } from '../lib/flash';
import { t3kClient } from '../client';
import { cabBuffer, pedalLevels } from '../lib/audition';
import { Spinner } from './Spinner';

// The pedal converts the smallest submodel (`convertNamToNamb` slim factor 0),
// so the preview runs the same one.
const PEDAL_SLIM_SIZE = 0;

/** Remount key: the chain's models, and whether their .nam files are in. */
export const previewKey = (preset: Preset, index: number) =>
  [index, preset.nam?.model.id, preset.nam2?.model.id, preset.ir?.model.id, pending(preset) ? 'p' : 'r'].join(':');

export const hasBlocks = (p: Preset) => !!(p.nam || p.nam2 || p.ir);
/** A NAM block is still downloading or failed validation. */
const pending = (p: Preset) => [p.nam, p.nam2].some((b) => b && b.namJson == null);

// One AudioContext for the app, created on the first play (a user gesture).
let sharedContext: AudioContext | null = null;
const audioContext = () => (sharedContext ??= new AudioContext({ sampleRate: 48000 }));

/** A preset's chain, wired from a looping DI input to the speakers. */
interface Rig {
  play(inputUrl: string): Promise<void>;
  pause(): void;
  dispose(): void;
}

async function buildRig(preset: Preset): Promise<Rig> {
  const context = audioContext();
  const engine = await NamEngine.attach(context);
  const stages: Stage[] = [];
  const disposers: (() => void)[] = [];
  try {
    // The validated .nam is already parsed on the block: no second download.
    for (const block of [preset.nam, preset.nam2]) {
      if (!block) continue;
      const node = await engine.createNode();
      disposers.push(() => node.dispose());
      await node.loadModel(JSON.stringify(block.namJson), { slimSize: PEDAL_SLIM_SIZE });
      if (preset.nam?.local || preset.nam2?.local) {
        await pedalLevels(node, block.namJson, block === preset.nam && !!preset.nam2);
      }
      stages.push(node);
    }
    if (preset.ir) {
      const cab = new IrNode(context);
      if (preset.ir.samples) cab.load(cabBuffer(context, preset.ir.samples));
      else {
        const res = await t3kClient.fetchFile(preset.ir.model.model_url);
        if (!res.ok) throw new Error(`IR download failed: ${res.status}`);
        cab.load(await context.decodeAudioData(await res.arrayBuffer()));
      }
      stages.push(cab);
    }
  } catch (e) {
    disposers.forEach((d) => d());
    throw e;
  }

  const chain = new Chain(context, stages);
  chain.output.connect(context.destination);
  const audio = new Audio();
  audio.crossOrigin = 'anonymous';
  audio.loop = true;
  const source = context.createMediaElementSource(audio);
  source.connect(chain.input);

  let current = '';
  return {
    async play(inputUrl) {
      if (inputUrl !== current) {
        audio.src = inputUrl;
        current = inputUrl;
      }
      await context.resume();
      await audio.play();
    },
    pause: () => audio.pause(),
    dispose() {
      audio.pause();
      source.disconnect();
      chain.output.disconnect();
      chain.dispose();
      disposers.forEach((d) => d());
    },
  };
}

type PlayState = 'idle' | 'loading' | 'playing';

interface Props {
  index: number;
  preset: Preset;
  checking: boolean;
  /** URL of the DI input to play, from the player library's inputs. */
  input: string | null;
  onInput: (url: string) => void;
}

export function PresetPreview({ index, preset, checking, input, onInput }: Props) {
  const inputUrl = inputs.some((i) => i.url === input) ? input! : inputs[0].url;
  const isPending = pending(preset);

  const [state, setState] = useState<PlayState>('idle');
  const [error, setError] = useState<string | null>(null);

  // Built on the first play and kept for the life of the mount: the component
  // remounts when the chain changes (see previewKey).
  const rig = useRef<Promise<Rig> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      rig.current?.then((r) => r.dispose(), () => {});
      rig.current = null;
    };
  }, []);

  const play = async (url: string) => {
    setState('loading');
    setError(null);
    try {
      rig.current ??= buildRig(preset);
      const r = await rig.current;
      if (!mounted.current) return;
      await r.play(url);
      if (mounted.current) setState('playing');
    } catch (e) {
      rig.current = null;
      if (!mounted.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setState('idle');
    }
  };

  const toggle = async () => {
    if (state === 'playing') {
      (await rig.current)?.pause();
      setState('idle');
    } else if (state === 'idle') {
      await play(inputUrl);
    }
  };

  // Changing the input while playing carries on with the new track.
  const selectInput = (url: string) => {
    onInput(url);
    if (state === 'playing') void play(url);
  };

  const status = isPending
    ? checking
      ? 'Checking models…'
      : 'A block failed validation; swap it to preview.'
    : error
      ? `Preview failed: ${error}`
      : 'Plays the whole chain';

  return (
    <div className="preview">
      <button
        type="button"
        className="preview-play"
        onClick={toggle}
        disabled={isPending || state === 'loading'}
        aria-label={state === 'playing' ? `Pause preset ${index + 1}` : `Play preset ${index + 1}`}
      >
        {state === 'loading' ? <Spinner /> : state === 'playing' ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
      </button>
      <div className="preview-text">
        <span className="label">Preview preset {index + 1}</span>
        <span className="preview-chain">{status}</span>
      </div>
      <label className="preview-input">
        <span className="label">Input</span>
        <select value={inputUrl} onChange={(e) => selectInput(e.target.value)}>
          {inputs.map((i) => (
            <option key={i.url} value={i.url}>{i.name}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
