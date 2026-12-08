import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function* specs(suites) {
  for (const suite of suites) {
    yield* suite.specs;
    yield* specs(suite.suites ?? []);
  }
}

export function requirePlaywrightCase(report, { file, title, projectName }) {
  const matches = [...specs(report.suites)].filter(spec => spec.file === file && spec.title === title);
  const [spec] = matches;
  const [test] = spec?.tests ?? [];
  if (
    matches.length !== 1 ||
    !spec.ok ||
    spec.tests.length !== 1 ||
    test.projectName !== projectName ||
    test.expectedStatus !== 'passed' ||
    test.status !== 'expected' ||
    test.results.length !== 1 ||
    test.results[0].status !== 'passed'
  ) {
    throw new Error(
      `Required Playwright case ${file} / ${title} must pass exactly once in project ${JSON.stringify(projectName)}`
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [reportPath, file, title, projectName] = process.argv.slice(2);
  requirePlaywrightCase(JSON.parse(readFileSync(reportPath, 'utf8')), { file, title, projectName });
  console.log(`Passed required Playwright case ${file} / ${title}`);
}
