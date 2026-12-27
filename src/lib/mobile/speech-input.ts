import { useCallback, useEffect, useRef, useState } from 'react';

import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

import { getCurrentLocale } from 'lib/i18n/core';
import { isIOS } from 'lib/platform';

interface SpeechInputPlugin {
  start(options: { language: string }): Promise<void>;
  /** Ends the request with what was heard so far. */
  stop(): Promise<void>;
  /** Drops the request: no `end` event follows. */
  cancel(): Promise<void>;
  addListener(event: 'transcript' | 'end', listener: (data: { text: string }) => void): Promise<PluginListenerHandle>;
}

const SpeechInput = registerPlugin<SpeechInputPlugin>('SpeechInput');

export type SpeechInputError = 'denied' | 'failed';

function isDenied(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'DENIED';
}

/**
 * Speaking instead of typing (`SpeechInputPlugin.swift`). iOS only: `supported` is false elsewhere, where the
 * keyboard's own dictation key does the job. It asks iOS nothing: every language of the wallet is supported, and the
 * first question about speech stops the whole app for a quarter of a second. `onEnd` gets the words once the user pauses, or '' when none were heard.
 */
export function useSpeechInput(active: boolean, onEnd: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [error, setError] = useState<SpeechInputError | null>(null);
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  useEffect(() => {
    if (!active || !isIOS()) return undefined;
    let current = true;
    const handles: PluginListenerHandle[] = [];
    const keep = (handle: PluginListenerHandle) => {
      if (current) handles.push(handle);
      else void handle.remove();
    };
    const drop = () => {};
    SpeechInput.addListener('transcript', ({ text }) => {
      if (current) setTranscript(text);
    }).then(keep, drop);
    SpeechInput.addListener('end', ({ text }) => {
      if (!current) return;
      setListening(false);
      setTranscript('');
      onEndRef.current(text);
    }).then(keep, drop);
    return () => {
      current = false;
      handles.forEach(handle => void handle.remove());
      setListening(false);
      setTranscript('');
      setError(null);
      SpeechInput.cancel().catch(drop);
    };
  }, [active]);

  const start = useCallback(async () => {
    setError(null);
    setTranscript('');
    try {
      // Resolves once the microphone is on, so nothing says it listens while iOS still asks for permission.
      await SpeechInput.start({ language: getCurrentLocale() });
      setListening(true);
    } catch (cause) {
      setListening(false);
      setError(isDenied(cause) ? 'denied' : 'failed');
    }
  }, []);

  const stop = useCallback(() => {
    SpeechInput.stop().catch(() => setListening(false));
  }, []);

  return { supported: isIOS(), listening, transcript, error, start, stop, clearError: () => setError(null) };
}
