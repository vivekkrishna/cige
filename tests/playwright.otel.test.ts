/**
 * The OpenTelemetry reporter: the `test.*` attributes it puts on a span per
 * test attempt, `test.case.intent.id` read from the `intent` annotation and
 * never made up. First on result shapes with no browser, then on real
 * Playwright Test through the built package: a plain test, a test that
 * declares no intent, the same intent under a new name, a retry, and a
 * `cigeTest` case, which declares its case id.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import type { FullResult, TestCase, TestResult } from '@playwright/test/reporter';

import CigeOtelReporter, { caseNameOf, intentIdOf, resultStatusOf, runStatusOf, TEST_ATTRIBUTES } from '../src/adapters/playwright/otel.ts';

/** Keeps its spans past the reporter's shutdown, so the test can read them. */
class KeptSpans extends InMemorySpanExporter {
  override shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

type Annotation = { type: string; description?: string };

function fakeTest(title: string, annotations: Annotation[] = [], describes: string[] = []): TestCase {
  return { title, annotations, tags: [], titlePath: () => ['', 'chromium', 'shop.spec.ts', ...describes, title] } as unknown as TestCase;
}

function fakeResult(fields: Partial<TestResult> = {}): TestResult {
  return { retry: 0, status: 'passed', errors: [], attachments: [], steps: [], duration: 25, startTime: new Date('2026-11-23T10:00:00Z'), parallelIndex: 0, workerIndex: 0, stdout: [], stderr: [], annotations: [], ...fields } as TestResult;
}

async function report(runs: [TestCase, TestResult][], status: FullResult['status'] = 'passed'): Promise<ReadableSpan[]> {
  const exporter = new KeptSpans();
  const reporter = new CigeOtelReporter({ exporter, suiteName: 'shop' });
  reporter.onBegin({} as never, {} as never);
  for (const [test, result] of runs) reporter.onTestEnd(test, result);
  await reporter.onEnd({ status, startTime: new Date(), duration: 1 } as FullResult);
  return exporter.getFinishedSpans();
}

const intent = (id: string): Annotation => ({ type: 'intent', description: id });

describe('the OpenTelemetry reporter, on result shapes', () => {
  it('reads the intent id from the annotation, and sets none when the test declares none', async () => {
    const spans = await report([
      [fakeTest('applies the guest coupon', [intent('checkout.coupon.apply-guest')]), fakeResult()],
      [fakeTest('shows the home page'), fakeResult()],
    ]);
    const [declared, undeclared] = spans.filter((span) => span.attributes[TEST_ATTRIBUTES.caseName] !== undefined);
    expect(declared!.attributes).toEqual({
      [TEST_ATTRIBUTES.caseName]: 'shop.spec.ts > applies the guest coupon',
      [TEST_ATTRIBUTES.caseResultStatus]: 'pass',
      [TEST_ATTRIBUTES.caseIntentId]: 'checkout.coupon.apply-guest',
    });
    expect(undeclared!.attributes).not.toHaveProperty(TEST_ATTRIBUTES.caseIntentId);
  });

  it('keeps one intent id across a rename and across retries', async () => {
    const before = fakeTest('test_coupon_guest', [intent('checkout.coupon.apply-guest')]);
    const after = fakeTest('applies discount for guest', [intent('checkout.coupon.apply-guest')], ['checkout']);
    const spans = await report([
      [before, fakeResult()],
      [after, fakeResult({ status: 'failed', errors: [{ message: '\u001b[31mexpected 45\u001b[39m' }] })],
      [after, fakeResult({ retry: 1 })],
    ]);
    const tests = spans.filter((span) => span.attributes[TEST_ATTRIBUTES.caseName] !== undefined);
    expect(new Set(tests.map((span) => span.attributes[TEST_ATTRIBUTES.caseName]))).toEqual(new Set(['shop.spec.ts > test_coupon_guest', 'shop.spec.ts > checkout > applies discount for guest']));
    expect(tests.map((span) => span.attributes[TEST_ATTRIBUTES.caseIntentId])).toEqual(['checkout.coupon.apply-guest', 'checkout.coupon.apply-guest', 'checkout.coupon.apply-guest']);
    expect(tests.map((span) => span.attributes[TEST_ATTRIBUTES.caseResultStatus])).toEqual(['pass', 'fail', 'pass']);
    expect(tests[1]!.status).toEqual({ code: 2, message: 'expected 45' });
  });

  it('puts every test span under one run span with the suite name and how the run ended', async () => {
    const spans = await report([[fakeTest('a', [intent('a')]), fakeResult({ status: 'failed' })]], 'failed');
    const run = spans.find((span) => span.attributes[TEST_ATTRIBUTES.suiteName] !== undefined)!;
    expect(run.attributes).toEqual({ [TEST_ATTRIBUTES.suiteName]: 'shop', [TEST_ATTRIBUTES.suiteRunStatus]: 'failure' });
    const test = spans.find((span) => span !== run)!;
    expect(test.parentSpanContext?.spanId).toBe(run.spanContext().spanId);
    expect(test.spanContext().traceId).toBe(run.spanContext().traceId);
  });

  it('times a test span from its attempt', async () => {
    const [test] = await report([[fakeTest('a'), fakeResult({ startTime: new Date('2026-11-23T10:00:00Z'), duration: 1500 })]]);
    expect(test!.startTime).toEqual([Date.parse('2026-11-23T10:00:00Z') / 1000, 0]);
    expect(test!.duration).toEqual([1, 500_000_000]);
  });

  it('maps statuses: an attempt that did not run to an end has no result', () => {
    expect(['passed', 'failed', 'timedOut', 'skipped', 'interrupted'].map((status) => resultStatusOf(fakeResult({ status: status as TestResult['status'] })))).toEqual(['pass', 'fail', 'fail', undefined, undefined]);
    expect(['passed', 'failed', 'timedout', 'interrupted'].map((status) => runStatusOf({ status } as FullResult))).toEqual(['success', 'failure', 'timed_out', 'aborted']);
  });

  it('reads a runtime annotation, an empty one as none, and another annotation type when told to', () => {
    expect(intentIdOf(fakeTest('a'), fakeResult({ annotations: [intent('from-runtime')] }))).toBe('from-runtime');
    expect(intentIdOf(fakeTest('a', [intent('')]), fakeResult())).toBeUndefined();
    expect(intentIdOf(fakeTest('a', [{ type: 'testrail', description: 'C1234' }, intent('x')]), fakeResult(), 'testrail')).toBe('C1234');
    expect(caseNameOf(fakeTest('a', [], ['outer', 'inner']))).toBe('shop.spec.ts > outer > inner > a');
  });
});

const PROJECT = fileURLToPath(new URL('./tmp-projects/playwright-otel/', import.meta.url));
// Playwright resolves a reporter from the config's directory, which the package's self-reference doesn't reach.
const OTEL = fileURLToPath(new URL('../dist/adapters/playwright/otel.js', import.meta.url));
const PLAYWRIGHT = fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url));
const SPANS = path.join(PROJECT, 'spans.jsonl');

const PLAYWRIGHT_CONFIG = `import { appendFileSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

/** Writes each span as one JSON line, so the test reads what the reporter exported. */
const fileExporter = {
  export(spans, done) {
    for (const span of spans) {
      appendFileSync(${JSON.stringify(SPANS)}, JSON.stringify({ name: span.name, attributes: span.attributes, spanId: span.spanContext().spanId, parent: span.parentSpanContext?.spanId }) + '\\n');
    }
    done({ code: 0 });
  },
  shutdown: async () => {},
};

export default defineConfig({
  testDir: 'tests',
  outputDir: 'test-results',
  workers: 1,
  timeout: 20_000,
  reporter: [['list'], [${JSON.stringify(OTEL)}, { exporter: fileExporter, suiteName: 'otel-live' }]],
});
`;

const CIGE_CONFIG = `import { defineCige } from 'e2e-cige/core';
import { playwrightRunner } from 'e2e-cige/playwright';

export default defineCige({
  cases: 'tests/*.cige.json',
  root: new URL('.', import.meta.url),
  hooks: { holds: async () => true },
  runners: { playwright: playwrightRunner() },
  runner: 'playwright',
});
`;

const CASE = {
  id: 'guest-coupon',
  Context: { system: 'Shop' },
  Intent: { statement: 'A guest gets 10% off with SAVE10', judge: false, evidence: [{ id: 'held', hook: 'holds' }] },
  Execution: [{ id: 'e1', step: 'apply {code}' }],
  Variants: [{ id: 'upper', params: { code: 'SAVE10' } }, { id: 'lower', params: { code: 'save10' } }],
};

const CIGE_SPEC = `import { cigeTest } from 'e2e-cige/playwright';
import config from '../cige.config.ts';

cigeTest(config, 'guest-coupon', { e1: async () => {} });
`;

const PLAIN_SPEC = `import { expect, test } from '@playwright/test';

test('test_coupon_guest', { annotation: { type: 'intent', description: 'checkout.coupon.apply-guest' } }, () => {});

test.describe('checkout', () => {
  test('applies discount for guest', { annotation: { type: 'intent', description: 'checkout.coupon.apply-guest' } }, () => {
    expect(test.info().retry, 'fails once, then passes').toBeGreaterThan(0);
  });
});

test('shows the home page', () => {});
`;

interface Exported {
  readonly name: string;
  readonly attributes: Record<string, unknown>;
  readonly spanId: string;
  readonly parent?: string;
}

describe('the OpenTelemetry reporter, on real Playwright Test', () => {
  let spans: Exported[] = [];
  let run: ReturnType<typeof spawnSync>;

  beforeAll(() => {
    rmSync(PROJECT, { recursive: true, force: true });
    mkdirSync(path.join(PROJECT, 'tests'), { recursive: true });
    writeFileSync(path.join(PROJECT, 'playwright.config.ts'), PLAYWRIGHT_CONFIG);
    writeFileSync(path.join(PROJECT, 'cige.config.ts'), CIGE_CONFIG);
    writeFileSync(path.join(PROJECT, 'tests', 'guest-coupon.cige.json'), JSON.stringify(CASE));
    writeFileSync(path.join(PROJECT, 'tests', 'guest-coupon.cige.spec.ts'), CIGE_SPEC);
    writeFileSync(path.join(PROJECT, 'tests', 'plain.spec.ts'), PLAIN_SPEC);
    run = spawnSync(process.execPath, [PLAYWRIGHT, 'test', '--retries', '1'], { cwd: PROJECT, encoding: 'utf8', env: { ...process.env, E2E_TELEMETRY_DISABLED: '1', FORCE_COLOR: '0' } });
    spans = readFileSync(SPANS, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Exported);
  });

  afterAll(() => {
    rmSync(PROJECT, { recursive: true, force: true });
  });

  const byName = (name: string) => spans.filter((span) => span.attributes[TEST_ATTRIBUTES.caseName] === name);

  it('runs, and passes on the retry', () => {
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  });

  it('gives a plain test the intent id it declares, through a rename and a retry', () => {
    const renamed = byName('plain.spec.ts > checkout > applies discount for guest');
    expect(renamed.map((span) => span.attributes[TEST_ATTRIBUTES.caseResultStatus])).toEqual(['fail', 'pass']);
    expect([...byName('plain.spec.ts > test_coupon_guest'), ...renamed].map((span) => span.attributes[TEST_ATTRIBUTES.caseIntentId])).toEqual(['checkout.coupon.apply-guest', 'checkout.coupon.apply-guest', 'checkout.coupon.apply-guest']);
  });

  it('sets no intent id on a test that declares none', () => {
    const [home] = byName('plain.spec.ts > shows the home page');
    expect(home!.attributes).not.toHaveProperty(TEST_ATTRIBUTES.caseIntentId);
  });

  it("gives every variant of a CIGE case the case's id", () => {
    const cige = spans.filter((span) => String(span.attributes[TEST_ATTRIBUTES.caseName]).startsWith('guest-coupon.cige.spec.ts > '));
    expect(cige.map((span) => span.attributes[TEST_ATTRIBUTES.caseName]).sort()).toEqual(['guest-coupon.cige.spec.ts > A guest gets 10% off with SAVE10 [lower]', 'guest-coupon.cige.spec.ts > A guest gets 10% off with SAVE10 [upper]']);
    expect(cige.map((span) => span.attributes[TEST_ATTRIBUTES.caseIntentId])).toEqual(['guest-coupon', 'guest-coupon']);
  });

  it('puts every test under the run span', () => {
    const root = spans.filter((span) => span.parent === undefined);
    expect(root.map((span) => span.attributes)).toEqual([{ [TEST_ATTRIBUTES.suiteName]: 'otel-live', [TEST_ATTRIBUTES.suiteRunStatus]: 'success' }]);
    expect(spans.filter((span) => span.parent !== undefined).every((span) => span.parent === root[0]!.spanId)).toBe(true);
    expect(spans).toHaveLength(1 + 1 + 2 + 1 + 2);
  });
});
