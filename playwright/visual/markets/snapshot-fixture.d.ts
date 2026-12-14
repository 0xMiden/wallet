type SnapshotPhase = 'pending' | 'resolved';

declare global {
  interface Window {
    __marketsVisual?: {
      setPerpsPhase: (phase: SnapshotPhase) => void;
      setPredictionsPhase: (phase: SnapshotPhase) => void;
    };
  }
}

export {};
