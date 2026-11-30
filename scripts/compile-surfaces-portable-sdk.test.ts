/**
 * @jest-environment node
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const workflow = readFileSync(resolve(__dirname, '../.github/workflows/pr-compile-surfaces.yml'), 'utf8');

it('builds a linked SDK once on Linux and binds each compile job to the same artifact', () => {
  expect(workflow).toMatch(/  prepare-linked-sdk:\n[\s\S]+?runs-on: ubuntu-latest/);
  expect(workflow.match(/uses: \.\/\.github\/actions\/inject-linked-web-sdk-pr/g)).toHaveLength(1);
  expect(workflow.match(/needs: prepare-linked-sdk/g)).toHaveLength(3);
  expect(workflow.match(/artifact-id: \$\{\{ needs\.prepare-linked-sdk\.outputs\.artifact-id \}\}/g)).toHaveLength(3);
});
