import React from 'react';
import { createRoot } from 'react-dom/client';
import { useTranslation } from 'react-i18next';

import '../../../src/i18n';
import '../../../src/main.css';
import { AnswerCardShell } from '../../../src/screens/command/CommandAiAnswerCard';
import { PerformanceAnswer, performanceTitle } from '../../../src/screens/command/CommandAiPerformance';
import { PERFORMANCE_CASES } from './fixture';

const params = new URLSearchParams(location.search);
if (params.has('dark')) document.documentElement.classList.add('dark');
const result = PERFORMANCE_CASES[params.get('case') ?? 'prev_month']!;

const VisualCheck = () => {
  const { t } = useTranslation();
  return (
    <main className="min-h-screen bg-page px-4 py-2">
      <AnswerCardShell
        testId="command-ai-performance-result"
        role="status"
        mood="happy"
        eyebrow={t('commandAiAssistantName')}
        title={performanceTitle(result, t)}
        onDismiss={() => undefined}
      >
        <PerformanceAnswer result={result} hidden={params.has('hidden')} />
      </AnswerCardShell>
    </main>
  );
};

createRoot(document.getElementById('root')!).render(<VisualCheck />);
