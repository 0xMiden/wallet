import type { Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

interface RecordedBeat {
  framePath: string;
  holdSeconds: number;
}

export interface DualPaneDemoRecorder {
  readonly enabled: boolean;
  prepare(): Promise<void>;
  capture(label: string, holdSeconds: number): Promise<void>;
  finish(): Promise<void>;
  cleanup(): void;
}

const NOOP_RECORDER: DualPaneDemoRecorder = {
  enabled: false,
  async prepare() {},
  async capture() {},
  async finish() {},
  cleanup() {}
};

function findBinary(name: 'ffmpeg' | 'ffprobe'): string {
  const candidates = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, name];
  for (const candidate of candidates) {
    if (!candidate.startsWith('/') || fs.existsSync(candidate)) return candidate;
  }
  return name;
}

/**
 * Opt-in headless dual-pane MP4 recorder driven by `SHIELD_DEMO_MP4_OUT`.
 * Captures synchronized screenshots of the live Ethereum dApp (`898x720`) and
 * live Chrome Side Panel (`380x720`) separated by a 2px slate border to output
 * a crisp 1280x720 libx264 yuv420p video with zero overhead when env is unset.
 */
export function createDualPaneDemoRecorder(
  dappPage: Page,
  sidePanelPage: Page,
  outputPath: string | undefined = process.env.SHIELD_DEMO_MP4_OUT
): DualPaneDemoRecorder {
  const trimmed = outputPath?.trim();
  if (!trimmed) return NOOP_RECORDER;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-demo-frames-'));
  const beats: RecordedBeat[] = [];
  const ffmpegBin = findBinary('ffmpeg');
  let frameIndex = 0;

  return {
    enabled: true,
    async prepare() {
      await dappPage.setViewportSize({ width: 898, height: 720 });
      await sidePanelPage.setViewportSize({ width: 380, height: 720 });
    },
    async capture(label: string, holdSeconds: number) {
      await new Promise(resolve => setTimeout(resolve, 180));
      const idx = String(frameIndex).padStart(4, '0');
      frameIndex += 1;

      const dappShot = path.join(tempDir, `dapp-${idx}.png`);
      const panelShot = path.join(tempDir, `panel-${idx}.png`);
      const compositePath = path.join(tempDir, `frame-${idx}.png`);

      await dappPage.screenshot({ path: dappShot });
      await sidePanelPage.screenshot({ path: panelShot });

      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-v',
          'error',
          '-i',
          dappShot,
          '-i',
          panelShot,
          '-filter_complex',
          '[0:v]scale=898:720:force_original_aspect_ratio=decrease,pad=900:720:0:0:color=#1e293b[left];[1:v]scale=380:720:force_original_aspect_ratio=decrease,pad=380:720:0:0:color=#0f172a[right];[left][right]hstack=inputs=2',
          '-frames:v',
          '1',
          compositePath
        ],
        { stdio: 'inherit' }
      );

      beats.push({ framePath: compositePath, holdSeconds: Math.max(0.5, holdSeconds) });
      console.log(`[shield-demo] captured beat ${idx} (${holdSeconds}s): ${label}`);
    },
    async finish() {
      try {
        if (beats.length === 0) {
          throw new Error('Shield demo recorder captured zero frames');
        }
        fs.mkdirSync(path.dirname(trimmed), { recursive: true });
        const concatPath = path.join(tempDir, 'concat.txt');
        const lines: string[] = [];
        for (const beat of beats) {
          lines.push(`file '${beat.framePath.replace(/'/g, "'\\''")}'`);
          lines.push(`duration ${beat.holdSeconds.toFixed(2)}`);
        }
        const last = beats[beats.length - 1]!;
        lines.push(`file '${last.framePath.replace(/'/g, "'\\''")}'`);
        fs.writeFileSync(concatPath, `${lines.join('\n')}\n`);

        execFileSync(
          ffmpegBin,
          [
            '-y',
            '-v',
            'error',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            concatPath,
            '-vf',
            'fps=30,format=yuv420p',
            '-c:v',
            'libx264',
            '-preset',
            'medium',
            '-crf',
            '18',
            '-movflags',
            '+faststart',
            trimmed
          ],
          { stdio: 'inherit' }
        );
        console.log(`[shield-demo] encoded ${beats.length} scenes to ${trimmed}`);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
    cleanup() {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };
}
